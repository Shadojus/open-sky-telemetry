// @shadojus/open-sky-telemetry — public API. Zero dependencies.
import dns from 'node:dns';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, lstatSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import zlib from 'node:zlib';
try { dns.setDefaultResultOrder('ipv4first'); } catch { /* ignore */ }
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ephemeris, toMillis } from './ephemeris.mjs';
import { normalizeElements, classifyOrbit, satellitePosition, lookAngles, nextPasses, groundTrack, parseTLEText } from './orbit.mjs';
import { parseKpRows, parseSolarWindSummary, kpToGScale, auroraBoundaryLatitude, auroraVisibility, auroraOval } from './spaceweather.mjs';

export * from './ephemeris.mjs';
export * from './orbit.mjs';
export * from './spaceweather.mjs';

export const VERSION = '1.1.0';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const SEED_PATH = join(ROOT, 'data', 'seed.json');
export const WORLD_SATELLITES_PATH = join(ROOT, 'data', 'satellites-world.json.gz');
export const SOURCES_PATH = join(ROOT, 'data', 'SOURCES.json');

let worldSatCache;
/** Larger bundled catalogue (about 530 objects: stations, visual, weather, science, GNSS, amateur). */
export function loadWorldSatellites() {
  return (worldSatCache ??= JSON.parse(zlib.gunzipSync(readFileSync(WORLD_SATELLITES_PATH)).toString('utf8')));
}
export const ALLOWED_HOSTS = Object.freeze(['celestrak.org', 'services.swpc.noaa.gov']);
export const GROUPS = Object.freeze(['stations', 'science', 'weather', 'starlink']);
export const CELESTRAK_GROUPS = Object.freeze(['stations', 'visual', 'weather', 'noaa', 'goes', 'resource', 'science', 'geo', 'active', 'starlink', 'oneweb', 'gnss', 'amateur', 'cubesat', 'last-30-days']);
export const UPSTREAM = Object.freeze({
  celestrakGp: (group) => `https://celestrak.org/NORAD/elements/gp.php?GROUP=${encodeURIComponent(group)}&FORMAT=json`,
  celestrakGpById: (noradId) => `https://celestrak.org/NORAD/elements/gp.php?CATNR=${encodeURIComponent(noradId)}&FORMAT=json`,
  kp: 'https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json',
  windSpeed: 'https://services.swpc.noaa.gov/products/summary/solar-wind-speed.json',
  windMag: 'https://services.swpc.noaa.gov/products/summary/solar-wind-mag-field.json',
});

/**
 * CelesTrak groups that refresh each bundled group. The Starlink group has thousands
 * of objects, so its few sampled satellites are fetched one by one instead.
 */
export const LIVE_SOURCES = Object.freeze({ stations: Object.freeze(['stations']), science: Object.freeze(['visual', 'science']), weather: Object.freeze(['weather']), starlink: 'by-id' });
/** CelesTrak updates GP data about every two hours and asks clients not to fetch a group more often. */
export const GP_CACHE_MS = 2 * 60 * 60 * 1000;
export const SPACE_WEATHER_CACHE_MS = 5 * 60 * 1000;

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

/** Read a body up to `maxBytes`, cancelling the transfer as soon as the cap is exceeded. */
async function readBounded(res, maxBytes) {
  if (!res.body) return '';
  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.byteLength;
    if (total > maxBytes) throw new Error('upstream payload too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

/**
 * Per-user cache directory (0700). Returns null when the path is a link or belongs
 * to someone else, so a shared temp folder can neither redirect writes nor feed data.
 */
function privateCacheDir() {
  try {
    const { uid } = userInfo();
    const dir = join(tmpdir(), `open-sky-telemetry-${uid >= 0 ? uid : 'user'}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir);
    if (!st.isDirectory()) return null;
    if (uid >= 0 && (st.uid !== uid || (st.mode & 0o077) !== 0)) return null;
    return dir;
  } catch { return null; }
}

/** Allow-listed JSON GET with timeout + size cap (1 transient retry on default fetch). */
export async function fetchJson(url, { fetchImpl = globalThis.fetch, timeoutMs = 15000, maxBytes = 8_000_000 } = {}) {
  const safe = assertAllowedUrl(url);
  const attempts = fetchImpl === globalThis.fetch ? 2 : 1;
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetchImpl(safe, { headers: { accept: 'application/json', 'user-agent': `open-sky-telemetry/${VERSION}` }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`upstream ${new URL(safe).hostname} HTTP ${res.status}`);
      return JSON.parse(await readBounded(res, maxBytes));
    } catch (err) {
      lastErr = err;
      if (i + 1 < attempts) await new Promise((r) => setTimeout(r, 350));
    }
  }
  throw lastErr;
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

/** Live CelesTrak GP record(s) for one catalogue number. */
export async function fetchCelesTrakById(noradId, opts = {}) {
  const id = Number(noradId);
  if (!Number.isInteger(id) || id <= 0) throw new RangeError('noradId must be a positive integer');
  const rows = await fetchJson(UPSTREAM.celestrakGpById(id), opts);
  if (!Array.isArray(rows)) throw new Error('CelesTrak response is not an array');
  return rows.filter((r) => { try { return normalizeElements(r).noradId === id; } catch { return false; } });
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

const FAILURE_TTL_MS = 30_000;

const num = (v, name, lo, hi) => {
  if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) throw new RangeError(`${name} must be a number in [${lo}, ${hi}]`);
  const n = typeof v === 'string' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < lo || n > hi) throw new RangeError(`${name} must be a number in [${lo}, ${hi}]`);
  return n;
};

const attachArrayMeta = (arr, meta, aliasKey) => {
  Object.defineProperties(arr, {
    isLive: { value: meta.isLive, enumerable: false, configurable: true },
    fallback: { value: meta.fallback, enumerable: false, configurable: true },
    [aliasKey]: { value: arr, enumerable: false, configurable: true },
    ...(meta.liveError ? { liveError: { value: meta.liveError, enumerable: false, configurable: true } } : {}),
  });
  return arr;
};

/** Catalogue + engines bound together. Deterministic for a given seed + timestamp. */
export class SkyTelemetry {
  /**
   * `catalog: 'world'` swaps the 42 curated satellites for the larger bundled catalogue.
   * `cacheMs` is how long live orbital elements are kept (space weather: at most 5 minutes).
   */
  constructor({ seed, catalog = 'seed', fetchImpl = globalThis.fetch, cacheMs = GP_CACHE_MS } = {}) {
    if (catalog !== 'seed' && catalog !== 'world') throw new RangeError("catalog must be 'seed' or 'world'");
    if (!seed) {
      seed = loadSeed();
      if (catalog === 'world') { const w = loadWorldSatellites(); seed = { ...seed, generatedAt: w.builtAt ?? seed.generatedAt, satellites: w.satellites }; }
    }
    this.catalog = catalog;
    this.fetchImpl = fetchImpl;
    this.cacheMs = cacheMs;
    this._live = new Map();
    this._pending = new Map();
    this._failed = new Map();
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

  /** One upstream refresh per key at a time; a failure is remembered briefly so outages are not hammered. */
  _once(key, load) {
    const failed = this._failed.get(key);
    if (failed && Date.now() - failed.at < Math.min(FAILURE_TTL_MS, this.cacheMs)) return Promise.reject(failed.err);
    let task = this._pending.get(key);
    if (!task) {
      task = Promise.resolve().then(load)
        .then((v) => { this._failed.delete(key); return v; }, (err) => { this._failed.set(key, { at: Date.now(), err }); throw err; })
        .finally(() => this._pending.delete(key));
      this._pending.set(key, task);
    }
    return task;
  }

  /** Refresh one CelesTrak group (cached for `cacheMs`, 2 hours by default) with graceful seed fallback. */
  async ensureLive(group = 'stations') {
    try {
      await this._once(`gp:${group}`, () => this.refreshFromCelesTrak(group));
      return { isLive: true, fallback: false };
    } catch (err) {
      return { isLive: false, fallback: true, liveError: err?.message ?? String(err) };
    }
  }

  /**
   * Refresh the elements a query uses: one catalogue group, or every group when none is given.
   * `isLive` is true only when all of them are live; the first failure stops the run, so an
   * outage costs one attempt. Satellites added by hand (`addTLE`) have no upstream and stay as they are.
   */
  async ensureLiveFor(group) {
    const groups = group ? [group] : [...new Set([...this.sats.values()].map((s) => s.group))];
    let any = false;
    try {
      for (const g of groups) {
        const src = LIVE_SOURCES[g] ?? (CELESTRAK_GROUPS.includes(g) ? [g] : null);
        if (src === 'by-id') {
          const ids = [...this.sats.values()].filter((s) => s.group === g).map((s) => s.noradId);
          if (!ids.length) continue;
          await this._once(`gp:${g}-sample`, () => this._refresh(`gp:${g}-sample`, async () => {
            const rows = [];
            for (const id of ids) {
              // A decayed object answers with plain text; anything else (timeout, HTTP error) ends the run.
              try { rows.push(...await fetchCelesTrakById(id, { fetchImpl: this.fetchImpl })); } catch (err) { if (!(err instanceof SyntaxError)) throw err; }
            }
            if (!rows.length) throw new Error(`upstream celestrak.org returned no elements for ${g}`);
            return rows;
          }, (existing) => existing?.group));
          any = true;
        } else if (src) {
          for (const s of src) await this._once(`gp:${s}`, () => this.refreshFromCelesTrak(s));
          any = true;
        }
      }
      return { isLive: any, fallback: false };
    } catch (err) {
      return { isLive: false, fallback: true, liveError: err?.message ?? String(err) };
    }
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

  _listSatellitesSync({ group, q, limit = 100 } = {}) {
    if (group && !GROUPS.includes(group) && ![...this.sats.values()].some((s) => s.group === group)) throw new RangeError(`unknown group: ${group}`);
    const lim = num(limit, 'limit', 1, 500);
    const ql = q ? String(q).toLowerCase() : null;
    const out = [];
    for (const s of this.sats.values()) {
      if (group && s.group !== group) continue;
      if (ql && !s.name.toLowerCase().includes(ql) && String(s.noradId) !== ql) continue;
      out.push(SkyTelemetry.summary(s));
    }
    return out.slice(0, Math.max(1, Math.min(500, Math.trunc(lim))));
  }

  listSatellites({ group, q, limit = 100, live = false } = {}) {
    if (!live) {
      return attachArrayMeta(this._listSatellitesSync({ group, q, limit }), { isLive: false, fallback: false }, 'satellites');
    }
    return this.ensureLiveFor(group).then((meta) => attachArrayMeta(this._listSatellitesSync({ group, q, limit }), meta, 'satellites'));
  }

  getSatellite(id) { const s = this.resolve(id); return { ...SkyTelemetry.summary(s), omm: s.omm }; }

  position(id, timestamp, { live = false } = {}) {
    let ts = timestamp;
    if (timestamp && typeof timestamp === 'object' && !(timestamp instanceof Date)) {
      live = Boolean(timestamp.live ?? live);
      ts = timestamp.timestamp;
    }
    if (!live) {
      const s = this.resolve(id);
      return { ...satellitePosition(s.el, ts), group: s.group, isLive: false, fallback: false };
    }
    return this.ensureLiveFor(this.resolve(id).group).then((meta) => {
      const s = this.resolve(id);
      return { ...satellitePosition(s.el, ts), group: s.group, ...meta };
    });
  }

  look(id, lat, lng, { timestamp, heightM = 0 } = {}) {
    const s = this.resolve(id);
    return lookAngles(s.el, num(lat, 'lat', -90, 90), num(lng, 'lng', -180, 180), timestamp, { heightM });
  }

  groundTrack(id, opts = {}) { return groundTrack(this.resolve(id).el, opts); }

  _overheadSync(lat, lng, { timestamp, minElevationDeg = 0, group, limit = 25, heightM = 0 } = {}) {
    lat = num(lat, 'lat', -90, 90); lng = num(lng, 'lng', -180, 180);
    minElevationDeg = num(minElevationDeg, 'minElevationDeg', -90, 90);
    limit = num(limit, 'limit', 1, 500);
    if (group && !GROUPS.includes(group) && ![...this.sats.values()].some((s) => s.group === group)) throw new RangeError(`unknown group: ${group}`);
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
    return { lat, lng, timestamp: new Date(ms).toISOString(), minElevationDeg, count: out.length, satellites: out.slice(0, Math.max(1, Math.min(500, Math.trunc(limit)))) };
  }

  /** Satellites above `minElevationDeg` for an observer, highest first. */
  overhead(lat, lng, { timestamp, minElevationDeg = 0, group, limit = 25, heightM = 0, live = false } = {}) {
    lat = num(lat, 'lat', -90, 90); lng = num(lng, 'lng', -180, 180);
    const run = (meta) => {
      const { satellites, ...head } = this._overheadSync(lat, lng, { timestamp, minElevationDeg, group, limit, heightM });
      return { ...head, ...meta, satellites };
    };
    if (!live) return run({ isLive: false, fallback: false });
    if (group && !GROUPS.includes(group) && ![...this.sats.values()].some((s) => s.group === group)) throw new RangeError(`unknown group: ${group}`);
    return this.ensureLiveFor(group).then(run);
  }

  nextPasses(id, lat, lng, { hours = 24, start, minElevationDeg = 10, heightM = 0, live = false } = {}) {
    lat = num(lat, 'lat', -90, 90); lng = num(lng, 'lng', -180, 180);
    hours = num(hours, 'hours', 0.01, 240);
    minElevationDeg = num(minElevationDeg, 'minElevationDeg', -90, 90);
    if (!live) {
      const s = this.resolve(id);
      return attachArrayMeta(nextPasses(s.el, lat, lng, { hours, start, minElevationDeg, heightM }), { isLive: false, fallback: false }, 'passes');
    }
    return this.ensureLiveFor(this.resolve(id).group).then((meta) => {
      const s = this.resolve(id);
      return attachArrayMeta(nextPasses(s.el, lat, lng, { hours, start, minElevationDeg, heightM }), meta, 'passes');
    });
  }

  ephemeris(lat, lng, timestamp) { return ephemeris(num(lat, 'lat', -90, 90), num(lng, 'lng', -180, 180), timestamp); }

  /** Seed (or live) Kp + solar wind, with optional observer aurora verdict. */
  async spaceWeather({ lat, lng, live = false } = {}) {
    const hasLat = lat !== undefined && lat !== null;
    const hasLng = lng !== undefined && lng !== null;
    if (hasLat !== hasLng) throw new RangeError('both lat and lng are required when either is provided');
    const validLat = hasLat ? num(lat, 'lat', -90, 90) : undefined;
    const validLng = hasLng ? num(lng, 'lng', -180, 180) : undefined;

    let kpSeries, solarWind, source = 'seed', isLive = false, fallback = false, liveError;
    const snap = this.seed.spaceWeather;
    if (live) {
      try {
        const cached = this._live.get('sw');
        if (cached && Date.now() - cached.at < Math.min(this.cacheMs, SPACE_WEATHER_CACHE_MS)) ({ kpSeries, solarWind } = cached.v);
        else {
          ({ kpSeries, solarWind } = await this._once('sw', async () => {
            const v = {
              kpSeries: await fetchKpIndex({ fetchImpl: this.fetchImpl }),
              solarWind: await fetchSolarWind({ fetchImpl: this.fetchImpl }).catch(() => snap.solarWind),
            };
            this._live.set('sw', { at: Date.now(), v });
            return v;
          }));
        }
        source = 'live';
        isLive = true;
      } catch (err) {
        kpSeries = snap.kpSeries;
        solarWind = snap.solarWind;
        source = 'seed';
        isLive = false;
        fallback = true;
        liveError = err?.message ?? String(err);
      }
    } else {
      kpSeries = snap.kpSeries;
      solarWind = snap.solarWind;
    }
    const latest = kpSeries[kpSeries.length - 1];
    const kp = latest.kp;
    const result = {
      source,
      isLive,
      fallback,
      ...(liveError ? { liveError } : {}),
      kp: { time: latest.time, value: kp, gScale: kpToGScale(kp), auroraBoundaryGeomagLatDeg: auroraBoundaryLatitude(kp) },
      kpMax24h: Math.max(...kpSeries.slice(-8).map((r) => r.kp)),
      kpSeries: kpSeries.slice(-24),
      solarWind,
      attribution: 'NOAA Space Weather Prediction Center',
    };
    if (hasLat && hasLng) {
      result.aurora = auroraVisibility(validLat, validLng, kp);
    }
    return result;
  }

  auroraOval(kp) { return auroraOval(num(kp, 'kp', 0, 9)); }

  /**
   * Merge a live CelesTrak group into the catalogue (kept for `cacheMs` per group).
   * Known satellites are updated in place and keep their group. Objects the catalogue
   * does not know are added only for `stations` (new crew and cargo vehicles) or when
   * `as` names the group to file them under.
   */
  async refreshFromCelesTrak(group = 'stations', { as } = {}) {
    if (!CELESTRAK_GROUPS.includes(group)) throw new RangeError(`unsupported CelesTrak group: ${group}`);
    const addAs = as ?? (group === 'stations' ? 'stations' : null);
    const r = await this._refresh(`gp:${group}`, () => fetchCelesTrakGP(group, { fetchImpl: this.fetchImpl }), (existing) => existing?.group ?? addAs);
    return { group, ...r };
  }

  /** Load rows once per `cacheMs` (memory, then the per-user disk cache, then upstream) and merge them. */
  async _refresh(key, load, groupFor) {
    const mem = this._live.get(key);
    if (mem && Date.now() - mem.at < this.cacheMs) return { updated: 0, cached: true };
    const cacheDir = this.fetchImpl === globalThis.fetch && this.cacheMs > 0 ? privateCacheDir() : null;
    const diskPath = cacheDir ? join(cacheDir, `${key.replace(/[^a-z0-9-]/g, '-')}.json`) : null;
    let rows = null, at = Date.now(), fromDisk = false;
    if (diskPath) {
      try {
        const parsed = JSON.parse(readFileSync(diskPath, 'utf8'));
        const age = at - parsed?.at;
        if (Array.isArray(parsed?.rows) && age >= 0 && age < this.cacheMs) { rows = parsed.rows; at = parsed.at; fromDisk = true; }
      } catch { /* missing, stale or corrupt cache file */ }
    }
    if (!rows) {
      rows = await load();
      if (diskPath) {
        const part = `${diskPath}.${randomUUID()}`;
        try {
          writeFileSync(part, JSON.stringify({ at, rows }), { flag: 'wx', mode: 0o600 });
          renameSync(part, diskPath);
        } catch { try { unlinkSync(part); } catch { /* ignore */ } }
      }
    }
    let updated = 0;
    for (const r of rows) {
      const g = groupFor(this.sats.get(Number(r?.NORAD_CAT_ID)));
      if (!g) continue;
      try { this._add(r, g, 'celestrak-gp'); updated++; } catch { /* invalid record */ }
    }
    this._live.set(key, { at });
    return { updated, cached: fromDisk };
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
    const r2 = (x) => (ages.length ? Math.round(x * 100) / 100 : null);
    return { status: 'ok', version: VERSION, catalog: this.catalog, satellites: this.sats.size, seedGeneratedAt: this.seed.generatedAt, oldestElementAgeDays: r2(Math.max(...ages)), newestElementAgeDays: r2(Math.min(...ages)) };
  }
}
