// Keplerian + J2 secular-perturbation orbit propagator. Pure ESM, browser-safe.
// Inputs: CelesTrak/Space-Track GP (OMM JSON) records or classic 2/3-line TLEs
// (including Alpha-5 catalogue numbers). This is deliberately NOT SGP4: it keeps
// the J2 secular drift of the node, perigee and mean anomaly plus a first-order
// mean-motion decay term from MEAN_MOTION_DOT, and recovers the Brouwer mean
// motion from the Kozai value the same way SGP4 does. Expected along-track
// error for LEO is a few km to a few tens of km within +-1 day of epoch, growing
// with element age; use for pass prediction, ground tracks and visualisation,
// not for conjunction analysis.

import { solarCoordinates, gmstDeg, toMillis, AU_KM, RAD, DEG } from './ephemeris.mjs';

export const MU_KM3_S2 = 398600.8; // WGS-72 (consistent with GP element generation)
export const RE_KM = 6378.135; // WGS-72 equatorial radius used for elements
export const J2 = 0.001082616;
export const WGS84_A = 6378.137;
export const WGS84_F = 1 / 298.257223563;
const KE = 60 / Math.sqrt((RE_KM ** 3) / MU_KM3_S2); // sqrt(mu) in earth-radii^1.5 / min
const TWO_PI = 2 * Math.PI;
const MIN_PER_DAY = 1440;

const norm360 = (x) => ((x % 360) + 360) % 360;
const norm180 = (x) => { const v = norm360(x); return v > 180 ? v - 360 : v; };
const round = (x, d = 3) => Math.round(x * 10 ** d) / 10 ** d;
const isoSec = (ms) => new Date(Math.round(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');

/** Decode a TLE catalogue number field (supports Alpha-5, e.g. "A0001" = 100001). */
export function decodeCatalogNumber(field) {
  const s = field.trim();
  if (/^\d+$/.test(s)) return Number(s);
  const m = /^([A-HJ-NP-Z])(\d{4})$/.exec(s);
  if (!m) throw new SyntaxError(`invalid catalogue number: ${field}`);
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // I and O skipped
  return (10 + letters.indexOf(m[1])) * 10000 + Number(m[2]);
}

function tleChecksum(line) {
  let sum = 0;
  for (const ch of line.slice(0, 68)) { if (ch >= '0' && ch <= '9') sum += Number(ch); else if (ch === '-') sum += 1; }
  return sum % 10;
}

/** Parse an assumed-decimal TLE exponent field such as " 90938-4" or "-11606-4". */
function parseExpField(f) {
  const s = f.trim();
  if (!s || /^[+-]?0+[+-]?0*$/.test(s)) return 0;
  const m = /^([+-]?)(\d+)([+-]\d)$/.exec(s);
  if (!m) return Number(s) || 0;
  return Number(`${m[1]}0.${m[2]}e${m[3]}`);
}

/** Parse a two-line element set (optionally with a title line). */
export function parseTLE(line1, line2, name) {
  if (typeof line1 !== 'string' || typeof line2 !== 'string') throw new TypeError('TLE lines must be strings');
  const l1 = line1.trimEnd(), l2 = line2.trimEnd();
  if (l1[0] !== '1' || l2[0] !== '2' || l1.length < 68 || l2.length < 68) throw new SyntaxError('not a valid TLE line pair');
  if (l1.length >= 69 && Number(l1[68]) !== tleChecksum(l1)) throw new SyntaxError('TLE line 1 checksum mismatch');
  if (l2.length >= 69 && Number(l2[68]) !== tleChecksum(l2)) throw new SyntaxError('TLE line 2 checksum mismatch');
  const noradId = decodeCatalogNumber(l1.slice(2, 7));
  if (decodeCatalogNumber(l2.slice(2, 7)) !== noradId) throw new SyntaxError('TLE catalogue numbers differ between lines');
  const yy = Number(l1.slice(18, 20));
  const doy = Number(l1.slice(20, 32));
  const year = yy < 57 ? 2000 + yy : 1900 + yy;
  const epochMs = Date.UTC(year, 0, 1) + (doy - 1) * 86400000;
  const intl = l1.slice(9, 17).trim();
  const idYear = intl ? (Number(intl.slice(0, 2)) < 57 ? '20' : '19') + intl.slice(0, 2) : '';
  return normalizeElements({
    OBJECT_NAME: (name ?? `NORAD ${noradId}`).trim(),
    OBJECT_ID: intl ? `${idYear}-${intl.slice(2)}` : null,
    NORAD_CAT_ID: noradId,
    EPOCH: new Date(epochMs).toISOString(),
    MEAN_MOTION_DOT: Number(l1.slice(33, 43)),
    MEAN_MOTION_DDOT: parseExpField(l1.slice(44, 52)),
    BSTAR: parseExpField(l1.slice(53, 61)),
    INCLINATION: Number(l2.slice(8, 16)),
    RA_OF_ASC_NODE: Number(l2.slice(17, 25)),
    ECCENTRICITY: Number(`0.${l2.slice(26, 33).trim()}`),
    ARG_OF_PERICENTER: Number(l2.slice(34, 42)),
    MEAN_ANOMALY: Number(l2.slice(43, 51)),
    MEAN_MOTION: Number(l2.slice(52, 63)),
  });
}

/** Parse a block of 2-line or 3-line TLE text into element objects. */
export function parseTLEText(text) {
  const lines = String(text).split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim());
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i][0] === '1' && lines[i + 1]?.[0] === '2' && lines[i].length >= 68) {
      const prev = i > 0 && lines[i - 1][0] !== '1' && lines[i - 1][0] !== '2' ? lines[i - 1] : undefined;
      const title = prev?.replace(/^0 /, '');
      out.push(parseTLE(lines[i], lines[i + 1], title));
      i++;
    }
  }
  return out;
}

/**
 * Epoch string from OMM (may lack the trailing Z) to ms UTC. OMM epochs carry
 * microseconds; Date.parse drops everything below a millisecond (up to 7 m along
 * the track in low orbit), so the fraction is added back by hand.
 */
function parseEpoch(e) {
  if (typeof e === 'number') return e;
  const s = String(e).trim();
  const m = /^(.*T\d\d:\d\d:\d\d)\.(\d+)(.*)$/.exec(s);
  const base = m ? m[1] + m[3] : s;
  const ms = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(base) ? base : `${base}Z`);
  return m ? ms + Number(`0.${m[2]}`) * 1000 : ms;
}

/** Upstream text may reach terminals, logs and MCP clients: drop control/format characters, cap the length. */
const cleanText = (v, max) => String(v).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim().slice(0, max);

/**
 * Normalise a GP/OMM JSON record (CelesTrak FORMAT=json keys) into internal
 * elements with precomputed secular rates.
 */
export function normalizeElements(omm) {
  if (!omm || typeof omm !== 'object') throw new TypeError('element record must be an object');
  const num = (k) => { const v = Number(omm[k]); if (!Number.isFinite(v)) throw new RangeError(`${k} must be a finite number`); return v; };
  const epochMs = parseEpoch(omm.EPOCH);
  if (!Number.isFinite(epochMs)) throw new RangeError('EPOCH is not a valid timestamp');
  const n0 = num('MEAN_MOTION'), e0 = num('ECCENTRICITY'), i0 = num('INCLINATION');
  if (n0 <= 0 || n0 > 20) throw new RangeError('MEAN_MOTION out of range (rev/day)');
  if (e0 < 0 || e0 >= 1) throw new RangeError('ECCENTRICITY must be in [0, 1)');
  if (i0 < 0 || i0 > 180) throw new RangeError('INCLINATION must be in [0, 180]');
  const noradId = Number(omm.NORAD_CAT_ID);
  if (!Number.isInteger(noradId) || noradId <= 0) throw new RangeError('NORAD_CAT_ID must be a positive integer');

  // Recover Brouwer mean motion / semi-major axis from the Kozai mean motion (as SGP4 does).
  const nKozai = (n0 * TWO_PI) / MIN_PER_DAY; // rad/min
  const cosi = Math.cos(i0 * RAD);
  const k2 = 0.5 * J2;
  const beta0 = Math.sqrt(1 - e0 * e0);
  const a1 = (KE / nKozai) ** (2 / 3);
  const d1 = (1.5 * k2 * (3 * cosi * cosi - 1)) / (beta0 ** 3);
  const del1 = d1 / (a1 * a1);
  const a0 = a1 * (1 - del1 / 3 - del1 * del1 - (134 / 81) * del1 ** 3);
  const del0 = d1 / (a0 * a0);
  const nMean = nKozai / (1 + del0); // rad/min
  const aMeanKm = (a0 / (1 - del0)) * RE_KM;

  const p = aMeanKm * (1 - e0 * e0);
  const f = (RE_KM / p) ** 2 * J2;
  const raanDot = -1.5 * nMean * f * cosi; // rad/min
  const argpDot = 0.75 * nMean * f * (5 * cosi * cosi - 1);
  const mDot = nMean * (1 + 0.75 * f * beta0 * (3 * cosi * cosi - 1));

  return {
    noradId,
    name: cleanText(omm.OBJECT_NAME ?? `NORAD ${noradId}`, 64),
    intlDesignator: omm.OBJECT_ID == null ? null : cleanText(omm.OBJECT_ID, 16),
    epochMs,
    epoch: new Date(epochMs).toISOString(),
    meanMotionRevPerDay: n0,
    eccentricity: e0,
    inclinationDeg: i0,
    raanDeg: num('RA_OF_ASC_NODE'),
    argPerigeeDeg: num('ARG_OF_PERICENTER'),
    meanAnomalyDeg: num('MEAN_ANOMALY'),
    bstar: Number(omm.BSTAR ?? 0) || 0,
    meanMotionDot: Number(omm.MEAN_MOTION_DOT ?? 0) || 0, // rev/day^2 (this is ndot/2)
    semiMajorAxisKm: aMeanKm,
    periodMin: TWO_PI / nMean,
    perigeeKm: aMeanKm * (1 - e0) - RE_KM,
    apogeeKm: aMeanKm * (1 + e0) - RE_KM,
    _rates: { nMean, mDot, raanDot, argpDot },
  };
}

/** Accept internal elements, an OMM record, or {line1,line2,name}. */
export function toElements(src) {
  if (src && src._rates) return src;
  if (src && typeof src.line1 === 'string') return parseTLE(src.line1, src.line2, src.name);
  return normalizeElements(src);
}

export function classifyOrbit(el) {
  const p = el.periodMin;
  if (p >= 1400 && p <= 1480 && el.eccentricity < 0.05) return 'GEO';
  if (el.eccentricity >= 0.25) return 'HEO';
  if (p < 128) return 'LEO';
  return 'MEO';
}

function solveKepler(M, e) {
  let E = e < 0.8 ? M : Math.PI;
  for (let k = 0; k < 30; k++) {
    const d = (E - e * Math.sin(E) - M) / (1 - e * Math.cos(E));
    E -= d;
    if (Math.abs(d) < 1e-12) break;
  }
  return E;
}

/** ECI (TEME-like, true-equator mean-equinox) position/velocity in km, km/s. */
export function propagateEci(src, timestamp) {
  const el = toElements(src);
  const ms = toMillis(timestamp);
  const tMin = (ms - el.epochMs) / 60000;
  const tDay = tMin / MIN_PER_DAY;
  const { mDot, raanDot, argpDot, nMean } = el._rates;
  const e = el.eccentricity;
  // Drag: MEAN_MOTION_DOT = ndot/2 (rev/day^2) -> extra mean anomaly and a shrinking orbit.
  const nRevDay = el.meanMotionRevPerDay + 2 * el.meanMotionDot * tDay;
  if (nRevDay <= 0 || nRevDay > 20) throw new RangeError('propagation diverged (element set too old)');
  const a = el.semiMajorAxisKm * (el.meanMotionRevPerDay / nRevDay) ** (2 / 3);
  const M = el.meanAnomalyDeg * RAD + mDot * tMin + TWO_PI * el.meanMotionDot * tDay * tDay;
  const raan = el.raanDeg * RAD + raanDot * tMin;
  const argp = el.argPerigeeDeg * RAD + argpDot * tMin;
  const inc = el.inclinationDeg * RAD;
  const E = solveKepler(((M % TWO_PI) + TWO_PI) % TWO_PI, e);
  const cosE = Math.cos(E), sinE = Math.sin(E);
  const sqrt1e2 = Math.sqrt(1 - e * e);
  const xp = a * (cosE - e), yp = a * sqrt1e2 * sinE;
  const r = a * (1 - e * cosE);
  const nRadS = (nMean / 60) * (a > 0 ? (el.semiMajorAxisKm / a) ** 1.5 : 1);
  const vxp = (-a * nRadS * sinE * a) / r, vyp = (a * nRadS * sqrt1e2 * cosE * a) / r;
  const cO = Math.cos(raan), sO = Math.sin(raan), cw = Math.cos(argp), sw = Math.sin(argp), ci = Math.cos(inc), si = Math.sin(inc);
  const R11 = cO * cw - sO * sw * ci, R12 = -cO * sw - sO * cw * ci;
  const R21 = sO * cw + cO * sw * ci, R22 = -sO * sw + cO * cw * ci;
  const R31 = sw * si, R32 = cw * si;
  return {
    elements: el,
    ms,
    position: { x: R11 * xp + R12 * yp, y: R21 * xp + R22 * yp, z: R31 * xp + R32 * yp },
    velocity: { x: R11 * vxp + R12 * vyp, y: R21 * vxp + R22 * vyp, z: R31 * vxp + R32 * vyp },
  };
}

/** ECI -> ECEF by rotating through GMST. */
export function eciToEcef(p, ms) {
  const g = gmstDeg(ms) * RAD;
  const c = Math.cos(g), s = Math.sin(g);
  return { x: c * p.x + s * p.y, y: -s * p.x + c * p.y, z: p.z };
}

/** ECEF (km) -> WGS-84 geodetic (deg, km). */
export function ecefToGeodetic({ x, y, z }) {
  const a = WGS84_A, f = WGS84_F, e2 = f * (2 - f);
  const lng = Math.atan2(y, x);
  const p = Math.hypot(x, y);
  let lat = Math.atan2(z, p * (1 - e2));
  let h = 0;
  for (let i = 0; i < 8; i++) {
    const sl = Math.sin(lat);
    const N = a / Math.sqrt(1 - e2 * sl * sl);
    h = p / Math.cos(lat) - N;
    if (Math.abs(lat) > 1.5) h = z / sl - N * (1 - e2); // near the poles
    lat = Math.atan2(z, p * (1 - (e2 * N) / (N + h)));
  }
  return { lat: lat * DEG, lng: norm180(lng * DEG), altitudeKm: h };
}

/** WGS-84 geodetic (deg, metres) -> ECEF km. */
export function geodeticToEcef(lat, lng, heightM = 0) {
  const a = WGS84_A, f = WGS84_F, e2 = f * (2 - f);
  const sl = Math.sin(lat * RAD), cl = Math.cos(lat * RAD);
  const N = a / Math.sqrt(1 - e2 * sl * sl);
  const h = heightM / 1000;
  return { x: (N + h) * cl * Math.cos(lng * RAD), y: (N + h) * cl * Math.sin(lng * RAD), z: (N * (1 - e2) + h) * sl };
}

/** Sun direction in ECI (km). */
export function sunEci(ms) {
  const s = solarCoordinates(ms);
  const r = s.distanceAu * AU_KM;
  const ra = s.rightAscensionDeg * RAD, dec = s.declinationDeg * RAD;
  return { x: r * Math.cos(dec) * Math.cos(ra), y: r * Math.cos(dec) * Math.sin(ra), z: r * Math.sin(dec) };
}

/** True when the satellite is outside Earth's cylindrical shadow. */
export function isSunlit(posEci, ms) {
  const s = sunEci(ms);
  const sn = Math.hypot(s.x, s.y, s.z);
  const ux = s.x / sn, uy = s.y / sn, uz = s.z / sn;
  const d = posEci.x * ux + posEci.y * uy + posEci.z * uz;
  if (d >= 0) return true;
  const px = posEci.x - d * ux, py = posEci.y - d * uy, pz = posEci.z - d * uz;
  return Math.hypot(px, py, pz) > WGS84_A;
}

/** Sub-satellite point, altitude and inertial speed. */
export function satellitePosition(src, timestamp) {
  const st = propagateEci(src, timestamp);
  const ecef = eciToEcef(st.position, st.ms);
  const g = ecefToGeodetic(ecef);
  const v = st.velocity;
  return {
    noradId: st.elements.noradId,
    name: st.elements.name,
    timestamp: new Date(st.ms).toISOString(),
    lat: round(g.lat, 4),
    lng: round(g.lng, 4),
    altitudeKm: round(g.altitudeKm, 3),
    velocityKms: round(Math.hypot(v.x, v.y, v.z), 4),
    sunlit: isSunlit(st.position, st.ms),
    epochAgeDays: round((st.ms - st.elements.epochMs) / 86400000, 3),
    eci: { x: round(st.position.x, 3), y: round(st.position.y, 3), z: round(st.position.z, 3) },
  };
}

function checkObserver(lat, lng) {
  if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90) throw new RangeError('lat must be a number in [-90, 90]');
  if (typeof lng !== 'number' || !Number.isFinite(lng) || lng < -180 || lng > 180) throw new RangeError('lng must be a number in [-180, 180]');
}

function topocentric(posEci, ms, lat, lng, heightM) {
  const sat = eciToEcef(posEci, ms);
  const obs = geodeticToEcef(lat, lng, heightM);
  const dx = sat.x - obs.x, dy = sat.y - obs.y, dz = sat.z - obs.z;
  const sl = Math.sin(lat * RAD), cl = Math.cos(lat * RAD), so = Math.sin(lng * RAD), co = Math.cos(lng * RAD);
  const east = -so * dx + co * dy;
  const north = -sl * co * dx - sl * so * dy + cl * dz;
  const up = cl * co * dx + cl * so * dy + sl * dz;
  const range = Math.hypot(dx, dy, dz);
  return { azimuthDeg: norm360(Math.atan2(east, north) * DEG), elevationDeg: Math.asin(up / range) * DEG, rangeKm: range };
}

/** Observer look angles + sub-satellite state. */
export function lookAngles(src, lat, lng, timestamp, { heightM = 0 } = {}) {
  checkObserver(lat, lng);
  const st = propagateEci(src, timestamp);
  const t = topocentric(st.position, st.ms, lat, lng, heightM);
  const g = ecefToGeodetic(eciToEcef(st.position, st.ms));
  const v = st.velocity;
  return {
    noradId: st.elements.noradId,
    name: st.elements.name,
    timestamp: new Date(st.ms).toISOString(),
    azimuthDeg: round(t.azimuthDeg, 3),
    elevationDeg: round(t.elevationDeg, 3),
    rangeKm: round(t.rangeKm, 3),
    sunlit: isSunlit(st.position, st.ms),
    lat: round(g.lat, 4),
    lng: round(g.lng, 4),
    altitudeKm: round(g.altitudeKm, 3),
    velocityKms: round(Math.hypot(v.x, v.y, v.z), 4),
  };
}

function elevationAt(el, ms, lat, lng, heightM) {
  return topocentric(propagateEci(el, ms).position, ms, lat, lng, heightM).elevationDeg;
}

/** Ground track samples. */
export function groundTrack(src, { start, minutes, stepSec = 60 } = {}) {
  const el = toElements(src);
  const t0 = toMillis(start);
  const span = minutes ?? Math.min(1440, el.periodMin);
  const pts = [];
  for (let t = 0; t <= span * 60; t += stepSec) {
    const p = satellitePosition(el, t0 + t * 1000);
    pts.push({ timestamp: p.timestamp, lat: p.lat, lng: p.lng, altitudeKm: p.altitudeKm, sunlit: p.sunlit });
  }
  return pts;
}

/** Sun altitude at the observer (geometric, deg) — used for naked-eye visibility. */
function sunAltitude(lat, lng, ms) {
  const s = solarCoordinates(ms);
  const H = (gmstDeg(ms) + lng - s.rightAscensionDeg) * RAD;
  const d = s.declinationDeg * RAD, p = lat * RAD;
  return Math.asin(Math.sin(p) * Math.sin(d) + Math.cos(p) * Math.cos(d) * Math.cos(H)) * DEG;
}

/**
 * Predict passes over an observer within `hours` from `start`.
 * Horizon crossings (0 deg) define AOS/LOS; passes whose culmination is below
 * `minElevationDeg` are dropped. `visible` = satellite sunlit at culmination
 * while the observer's Sun is below -6 deg (civil twilight); it says nothing
 * about brightness. A geostationary satellite above `minElevationDeg` yields one
 * `continuous` entry spanning the whole window.
 */
export function nextPasses(src, lat, lng, { hours = 24, start, minElevationDeg = 10, heightM = 0, stepSec } = {}) {
  checkObserver(lat, lng);
  if (!(hours > 0 && hours <= 240)) throw new RangeError('hours must be in (0, 240]');
  const el = toElements(src);
  const t0 = toMillis(start);
  const tEnd = t0 + hours * 3600000;
  const step = (stepSec ?? Math.max(10, Math.min(120, el.periodMin * 60 / 60))) * 1000;
  const f = (ms) => elevationAt(el, ms, lat, lng, heightM);
  const refine = (a, b, fa) => { // bisection to 1 s
    let va = fa;
    while (b - a > 1000) { const m = (a + b) / 2, vm = f(m); if ((va > 0) === (vm > 0)) { a = m; va = vm; } else b = m; }
    return (a + b) / 2;
  };
  const passes = [];
  let prevT = t0, prevV = f(t0);
  if (prevV > 0 && classifyOrbit(el) === 'GEO') {
    // Geostationary: effectively continuous visibility.
    const la = lookAngles(el, lat, lng, t0, { heightM });
    if (la.elevationDeg < minElevationDeg) return [];
    return [{ noradId: el.noradId, name: el.name, continuous: true, aos: isoSec(t0), tca: isoSec(t0), los: isoSec(tEnd), durationSec: Math.round(hours * 3600), maxElevationDeg: la.elevationDeg, aosAzimuthDeg: la.azimuthDeg, tcaAzimuthDeg: la.azimuthDeg, losAzimuthDeg: la.azimuthDeg, tcaRangeKm: la.rangeKm, sunlit: la.sunlit, visible: false }];
  }
  let aos = prevV > 0 ? t0 : null;
  for (let t = t0 + step; t <= tEnd + step && passes.length < 200; t += step) {
    const tt = Math.min(t, tEnd);
    const v = f(tt);
    if (prevV <= 0 && v > 0) aos = refine(prevT, tt, prevV);
    if (aos !== null && ((prevV > 0 && v <= 0) || tt >= tEnd)) {
      const los = prevV > 0 && v <= 0 ? refine(prevT, tt, prevV) : tt;
      // Golden-section search for culmination.
      let a = aos, b = los;
      const gr = (Math.sqrt(5) - 1) / 2;
      let c = b - gr * (b - a), d = a + gr * (b - a), fc = f(c), fd = f(d);
      while (b - a > 1000) {
        if (fc > fd) { b = d; d = c; fd = fc; c = b - gr * (b - a); fc = f(c); } else { a = c; c = d; fc = fd; d = a + gr * (b - a); fd = f(d); }
      }
      const tca = (a + b) / 2;
      const at = lookAngles(el, lat, lng, aos, { heightM }), ac = lookAngles(el, lat, lng, tca, { heightM }), al = lookAngles(el, lat, lng, los, { heightM });
      if (ac.elevationDeg >= minElevationDeg) {
        passes.push({
          noradId: el.noradId, name: el.name,
          aos: isoSec(aos), tca: isoSec(tca), los: isoSec(los),
          durationSec: Math.round((los - aos) / 1000),
          maxElevationDeg: ac.elevationDeg, aosAzimuthDeg: at.azimuthDeg, tcaAzimuthDeg: ac.azimuthDeg, losAzimuthDeg: al.azimuthDeg,
          tcaRangeKm: ac.rangeKm,
          sunlit: ac.sunlit,
          visible: ac.sunlit && sunAltitude(lat, lng, tca) < -6,
        });
      }
      aos = null;
    }
    prevT = tt; prevV = v;
    if (tt >= tEnd) break;
  }
  return passes;
}
