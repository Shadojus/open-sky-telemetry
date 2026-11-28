// @shadojus/open-sky-telemetry — public API. Zero dependencies.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ephemeris, toMillis } from './ephemeris.mjs';
import { normalizeElements, classifyOrbit, satellitePosition, lookAngles, nextPasses, groundTrack, parseTLEText } from './orbit.mjs';
import { parseKpRows, parseSolarWindSummary, kpToGScale, auroraBoundaryLatitude, auroraVisibility, auroraOval } from './spaceweather.mjs';

export * from './ephemeris.mjs';
export * from './orbit.mjs';
export * from './spaceweather.mjs';

export const VERSION = '1.0.0';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const SEED_PATH = join(ROOT, 'data', 'seed.json');
export const SOURCES_PATH = join(ROOT, 'data', 'SOURCES.json');
export const ALLOWED_HOSTS = Object.freeze(['celestrak.org', 'services.swpc.noaa.gov']);
export const GROUPS = Object.freeze(['stations', 'science', 'weather', 'starlink']);
export const CELESTRAK_GROUPS = Object.freeze(['stations', 'visual', 'weather', 'noaa', 'goes', 'resource', 'science', 'geo', 'active', 'starlink', 'oneweb', 'gnss', 'amateur', 'cubesat', 'last-30-days']);
export const UPSTREAM = Object.freeze({
  celestrakGp: (group) => `https://celestrak.org/NORAD/elements/gp.php?GROUP=${encodeURIComponent(group)}&FORMAT=json`,
  kp: 'https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json',
  windSpeed: 'https://services.swpc.noaa.gov/products/summary/solar-wind-speed.json',
  windMag: 'https://services.swpc.noaa.gov/products/summary/solar-wind-mag-field.json',
});

let seedCache, sourcesCache;
export function loadSeed() { return (seedCache ??= JSON.parse(readFileSync(SEED_PATH, 'utf8'))); }
export function loadSources() { return (sourcesCache ??= JSON.parse(readFileSync(SOURCES_PATH, 'utf8'))); }

/** Throw unless `url` is https:// on an allow-listed host (no credentials, default port). */
export function assertAllowedUrl(url) {
  let u;
  try { u = new URL(url); } catch { throw new Error(`blocked: invalid URL ${url}`); }
  if (u.protocol !== 'https:') throw new Error(`blocked: only https is allowed (${u.protocol})`);
  if (u.username || u.password) throw new Error('blocked: credentials in URL');
  if (u.port && u.port !== '443') throw new Error('blocked: non-default port');
  if (!ALLOWED_HOSTS.includes(u.hostname.toLowerCase())) throw new Error(`blocked: host ${u.hostname} is not allow-listed`);
  return u.toString();
}

/** Allow-listed JSON GET with timeout + size cap. */
export async function fetchJson(url, { fetchImpl = globalThis.fetch, timeoutMs = 15000, maxBytes = 8_000_000 } = {}) {
  const safe = assertAllowedUrl(url);
  const res = await fetchImpl(safe, { headers: { accept: 'application/json', 'user-agent': `open-sky-telemetry/${VERSION}` }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`upstream ${new URL(safe).hostname} HTTP ${res.status}`);
  const text = await res.text();
  if (text.length > maxBytes) throw new Error('upstream payload too large');
  return JSON.parse(text);
}

/** Live CelesTrak GP group -> validated OMM records. */
export async function fetchCelesTrakGP(group = 'stations', opts = {}) {
  if (!CELESTRAK_GROUPS.includes(group)) throw new RangeError(`unsupported CelesTrak group: ${group}`);
  const rows = await fetchJson(UPSTREAM.celestrakGp(group), opts);
  if (!Array.isArray(rows)) throw new Error('CelesTrak response is not an array');
  const out = [];
  for (const r of rows) { try { normalizeElements(r); out.push(r); } catch { /* skip invalid record */ } }
  return out;
}

/** Live NOAA SWPC planetary Kp (last 7 days, 3-hourly). */
export async function fetchKpIndex(opts = {}) {
  const rows = parseKpRows(await fetchJson(UPSTREAM.kp, opts));
  if (!rows.length) throw new Error('SWPC Kp payload contained no valid rows');
  return rows;
}

/** Live NOAA SWPC solar wind summary (speed, Bt, Bz). */
export async function fetchSolarWind(opts = {}) {
  const [s, m] = await Promise.all([fetchJson(UPSTREAM.windSpeed, opts), fetchJson(UPSTREAM.windMag, opts)]);
  return parseSolarWindSummary(s, m);
}

const num = (v, name, lo, hi) => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < lo || n > hi) throw new RangeError(`${name} must be a number in [${lo}, ${hi}]`);
  return n;
};

/** Catalogue + engines bound together. Deterministic for a given seed + timestamp. */
export class SkyTelemetry {
  constructor({ seed = loadSeed(), fetchImpl = globalThis.fetch, cacheMs = 2 * 3600 * 1000 } = {}) {
    this.fetchImpl = fetchImpl;
    this.cacheMs = cacheMs;
    this._live = new Map();
    this.setSeed(seed);
  }

  setSeed(seed) {
    this.seed = seed;
    this.sats = new Map();
    for (const s of seed.satellites ?? []) this._add(s.omm, s.group ?? 'other', s.sourceId ?? 'celestrak-gp');
  }

  _add(omm, group, sourceId) {
    const el = normalizeElements(omm);
    this.sats.set(el.noradId, { noradId: el.noradId, name: el.name, group, sourceId, orbitClass: classifyOrbit(el), omm, el });
    return el;
  }

  static summary(s) {
    const e = s.el;
    return {
      noradId: s.noradId, name: s.name, group: s.group, orbitClass: s.orbitClass, intlDesignator: e.intlDesignator,
      epoch: e.epoch, inclinationDeg: e.inclinationDeg, eccentricity: e.eccentricity,
      periodMin: Math.round(e.periodMin * 100) / 100, perigeeKm: Math.round(e.perigeeKm * 10) / 10, apogeeKm: Math.round(e.apogeeKm * 10) / 10,
      sourceId: s.sourceId,
    };
  }

  /** Resolve by NORAD id (number/string) or case-insensitive name/substring. */
  resolve(id) {
    if (id === undefined || id === null || id === '') throw new RangeError('satellite id is required');
    const n = Number(id);
    if (Number.isInteger(n) && this.sats.has(n)) return this.sats.get(n);
    const q = String(id).trim().toLowerCase();
    let hit;
    for (const s of this.sats.values()) { const nm = s.name.toLowerCase(); if (nm === q) return s; if (!hit && nm.includes(q)) hit = s; }
    if (!hit && (q === 'iss' || q === 'tiangong' || q === 'hubble')) return this.resolve({ iss: 25544, tiangong: 48274, hubble: 20580 }[q]);
    if (!hit) { const err = new RangeError(`unknown satellite: ${id}`); err.code = 'NOT_FOUND'; throw err; }
    return hit;
  }

  listSatellites({ group, q, limit = 100 } = {}) {
    if (group && !GROUPS.includes(group) && ![...this.sats.values()].some((s) => s.group === group)) throw new RangeError(`unknown group: ${group}`);
    const ql = q ? String(q).toLowerCase() : null;
    const out = [];
    for (const s of this.sats.values()) {
      if (group && s.group !== group) continue;
      if (ql && !s.name.toLowerCase().includes(ql) && String(s.noradId) !== ql) continue;
      out.push(SkyTelemetry.summary(s));
    }
    return out.slice(0, Math.max(1, Math.min(500, limit)));
  }

  getSatellite(id) { const s = this.resolve(id); return { ...SkyTelemetry.summary(s), omm: s.omm }; }

  position(id, timestamp) { const s = this.resolve(id); return { ...satellitePosition(s.el, timestamp), group: s.group }; }

  look(id, lat, lng, { timestamp, heightM = 0 } = {}) {
    const s = this.resolve(id);
    return lookAngles(s.el, num(lat, 'lat', -90, 90), num(lng, 'lng', -180, 180), timestamp, { heightM });
  }

  groundTrack(id, opts = {}) { return groundTrack(this.resolve(id).el, opts); }

  /** Satellites above `minElevationDeg` for an observer, highest first. */
  overhead(lat, lng, { timestamp, minElevationDeg = 0, group, limit = 25, heightM = 0 } = {}) {
    lat = num(lat, 'lat', -90, 90); lng = num(lng, 'lng', -180, 180);
    const ms = toMillis(timestamp);
    const out = [];
    for (const s of this.sats.values()) {
      if (group && s.group !== group) continue;
      try {
        const la = lookAngles(s.el, lat, lng, ms, { heightM });
        if (la.elevationDeg >= minElevationDeg) out.push({ ...la, group: s.group, orbitClass: s.orbitClass });
      } catch { /* diverged element set */ }
    }
    out.sort((a, b) => b.elevationDeg - a.elevationDeg);
    return { lat, lng, timestamp: new Date(ms).toISOString(), minElevationDeg, count: out.length, satellites: out.slice(0, Math.max(1, Math.min(500, limit))) };
  }

  nextPasses(id, lat, lng, { hours = 24, start, minElevationDeg = 10, heightM = 0 } = {}) {
    const s = this.resolve(id);
    return nextPasses(s.el, num(lat, 'lat', -90, 90), num(lng, 'lng', -180, 180), { hours: num(hours, 'hours', 0.01, 240), start, minElevationDeg, heightM });
  }

  ephemeris(lat, lng, timestamp) { return ephemeris(num(lat, 'lat', -90, 90), num(lng, 'lng', -180, 180), timestamp); }

  /** Seed (or live) Kp + solar wind, with optional observer aurora verdict. */
  async spaceWeather({ lat, lng, live = false } = {}) {
    let kpSeries, solarWind, source = 'seed';
    const snap = this.seed.spaceWeather;
    if (live) {
      const cached = this._live.get('sw');
      if (cached && Date.now() - cached.at < Math.min(this.cacheMs, 15 * 60000)) ({ kpSeries, solarWind } = cached.v);
      else {
        kpSeries = await fetchKpIndex({ fetchImpl: this.fetchImpl });
        solarWind = await fetchSolarWind({ fetchImpl: this.fetchImpl }).catch(() => snap.solarWind);
        this._live.set('sw', { at: Date.now(), v: { kpSeries, solarWind } });
      }
      source = 'live';
    } else {
      kpSeries = snap.kpSeries;
      solarWind = snap.solarWind;
    }
    const latest = kpSeries[kpSeries.length - 1];
    const kp = latest.kp;
    const result = {
      source,
      kp: { time: latest.time, value: kp, gScale: kpToGScale(kp), auroraBoundaryGeomagLatDeg: auroraBoundaryLatitude(kp) },
      kpMax24h: Math.max(...kpSeries.slice(-8).map((r) => r.kp)),
      kpSeries: kpSeries.slice(-24),
      solarWind,
      attribution: 'NOAA Space Weather Prediction Center',
    };
    if (lat !== undefined && lng !== undefined && lat !== null && lng !== null) {
      result.aurora = auroraVisibility(num(lat, 'lat', -90, 90), num(lng, 'lng', -180, 180), kp);
    }
    return result;
  }

  auroraOval(kp) { return auroraOval(num(kp, 'kp', 0, 9)); }

  /** Replace/merge elements from a live CelesTrak group (cached >= 2 h per group). */
  async refreshFromCelesTrak(group = 'stations', { as } = {}) {
    const key = `gp:${group}`;
    const cached = this._live.get(key);
    if (cached && Date.now() - cached.at < this.cacheMs) return { group, updated: 0, cached: true };
    const rows = await fetchCelesTrakGP(group, { fetchImpl: this.fetchImpl });
    let updated = 0;
    const localGroup = as ?? (group === 'visual' ? 'science' : group);
    for (const r of rows) {
      const existing = this.sats.get(Number(r.NORAD_CAT_ID));
      if (existing || localGroup === 'stations') { this._add(r, existing?.group ?? localGroup, 'celestrak-gp'); updated++; }
    }
    this._live.set(key, { at: Date.now() });
    return { group, updated, cached: false };
  }

  /** Load extra satellites from TLE text. */
  addTLE(text, group = 'custom') {
    const els = parseTLEText(text);
    for (const e of els) {
      const omm = { OBJECT_NAME: e.name, OBJECT_ID: e.intlDesignator, EPOCH: e.epoch, MEAN_MOTION: e.meanMotionRevPerDay, ECCENTRICITY: e.eccentricity, INCLINATION: e.inclinationDeg, RA_OF_ASC_NODE: e.raanDeg, ARG_OF_PERICENTER: e.argPerigeeDeg, MEAN_ANOMALY: e.meanAnomalyDeg, NORAD_CAT_ID: e.noradId, BSTAR: e.bstar, MEAN_MOTION_DOT: e.meanMotionDot };
      this._add(omm, group, 'user-tle');
    }
    return els.length;
  }

  sources() { return loadSources(); }

  health() {
    const now = Date.now();
    const ages = [...this.sats.values()].map((s) => (now - s.el.epochMs) / 86400000);
    return { status: 'ok', version: VERSION, satellites: this.sats.size, seedGeneratedAt: this.seed.generatedAt, oldestElementAgeDays: Math.round(Math.max(...ages) * 100) / 100, newestElementAgeDays: Math.round(Math.min(...ages) * 100) / 100 };
  }
}
