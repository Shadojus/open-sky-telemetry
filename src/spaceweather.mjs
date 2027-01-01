// Space weather helpers: NOAA SWPC Kp parsing, NOAA G-scale, geomagnetic
// latitude (centred dipole) and a Kp-driven aurora oval / visibility model.
// Pure ESM, browser-safe, no imports.

const RAD = Math.PI / 180;
const DEG = 180 / Math.PI;

/** Geomagnetic north pole of the centred dipole (IGRF-14, epoch 2025.0, approx.). */
export const GEOMAG_POLE = Object.freeze({ lat: 80.8, lng: -72.8 });

function parseIsoSec(time) {
  if (time === null || time === undefined || time === '') return null;
  const s = String(time).trim().replace(' ', 'T').replace(/(\.\d+)(?=(?:[zZ]|[+-]\d\d:?\d\d)?$)/, '');
  const ms = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`);
  return Number.isFinite(ms) ? new Date(ms).toISOString().replace('.000Z', 'Z') : null;
}

/**
 * Normalise SWPC `noaa-planetary-k-index.json`. Accepts both the current
 * array-of-objects form ({time_tag, Kp, ...}) and the legacy array-of-arrays
 * form (header row + ["2024-05-10 21:00:00.000", "9.00", ...]).
 */
export function parseKpRows(rows) {
  if (!Array.isArray(rows)) throw new TypeError('Kp payload must be an array');
  const out = [];
  for (const r of rows) {
    let time, kp;
    if (Array.isArray(r)) {
      if (r[0] === 'time_tag') continue;
      [time, kp] = [r[0], r[1]];
    } else if (r && typeof r === 'object') {
      time = r.time_tag; kp = r.Kp ?? r.kp ?? r.kp_index;
    } else continue;
    const v = Number(kp);
    if (!time || !Number.isFinite(v) || v < 0 || v > 9) continue;
    const iso = parseIsoSec(time);
    if (!iso) continue;
    out.push({ time: iso, kp: Math.round(v * 100) / 100 });
  }
  out.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
  return out;
}

/** Merge SWPC summary products (solar-wind-speed.json + solar-wind-mag-field.json). */
export function parseSolarWindSummary(speed, mag) {
  const s = Array.isArray(speed) ? speed[0] : speed;
  const m = Array.isArray(mag) ? mag[0] : mag;
  const t = s?.time_tag ?? m?.time_tag ?? null;
  const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  return {
    time: parseIsoSec(t),
    speedKms: num(s?.proton_speed ?? s?.WindSpeed),
    btNt: num(m?.bt ?? m?.Bt),
    bzNt: num(m?.bz_gsm ?? m?.Bz),
  };
}

/** NOAA geomagnetic storm scale from Kp: G0 (none) .. G5 (extreme). */
export function kpToGScale(kp) {
  if (!Number.isFinite(kp)) throw new RangeError('kp must be finite');
  if (kp >= 9) return 'G5';
  if (kp >= 8) return 'G4';
  if (kp >= 7) return 'G3';
  if (kp >= 6) return 'G2';
  if (kp >= 5) return 'G1';
  return 'G0';
}

/**
 * Equatorward boundary of the auroral oval (geomagnetic latitude, deg) on the
 * night side for a given Kp. Linear fit to the classic Feldstein–Starkov /
 * NOAA "view line" relation: Kp 0 -> 66.5 deg, Kp 9 -> ~48.1 deg.
 */
export function auroraBoundaryLatitude(kp) {
  if (!Number.isFinite(kp) || kp < 0 || kp > 9) throw new RangeError('kp must be in [0, 9]');
  return Math.round((66.5 - 2.04 * kp) * 100) / 100;
}

/** Centred-dipole geomagnetic latitude/longitude (deg) of a geographic point. */
export function geomagneticCoordinates(lat, lng) {
  const p = lat * RAD, l = lng * RAD, pp = GEOMAG_POLE.lat * RAD, pl = GEOMAG_POLE.lng * RAD;
  const sinM = Math.sin(p) * Math.sin(pp) + Math.cos(p) * Math.cos(pp) * Math.cos(l - pl);
  const mlat = Math.asin(Math.max(-1, Math.min(1, sinM))) * DEG;
  const y = Math.cos(p) * Math.sin(l - pl);
  const x = Math.cos(pp) * Math.sin(p) - Math.sin(pp) * Math.cos(p) * Math.cos(l - pl);
  return { geomagLat: Math.round(mlat * 1000) / 1000, geomagLng: Math.round(Math.atan2(y, x) * DEG * 1000) / 1000 };
}

/**
 * Aurora chance for an observer from Kp. An aurora directly overhead needs the
 * observer poleward of the boundary; it can be seen low on the poleward horizon
 * up to ~ 4.5 deg (about 500 km) equatorward of it.
 */
export function auroraVisibility(lat, lng, kp) {
  if (typeof lat !== 'number' || !Number.isFinite(lat) || Math.abs(lat) > 90) throw new RangeError('lat must be a number in [-90, 90]');
  if (typeof lng !== 'number' || !Number.isFinite(lng) || Math.abs(lng) > 180) throw new RangeError('lng must be a number in [-180, 180]');
  const { geomagLat } = geomagneticCoordinates(lat, lng);
  const boundary = auroraBoundaryLatitude(kp);
  const viewLine = Math.round((boundary - 4.5) * 100) / 100;
  const absM = Math.abs(geomagLat);
  let likelihood;
  if (absM >= boundary + 12) likelihood = 'polar-cap';
  else if (absM >= boundary) likelihood = 'overhead';
  else if (absM >= viewLine) likelihood = 'horizon';
  else likelihood = 'unlikely';
  return {
    kp, gScale: kpToGScale(kp), geomagLat, hemisphere: geomagLat >= 0 ? 'north' : 'south',
    boundaryGeomagLatDeg: boundary, viewLineGeomagLatDeg: viewLine, likelihood,
    marginDeg: Math.round((absM - boundary) * 100) / 100,
  };
}

/** Convert geomagnetic (dipole) coordinates back to geographic (deg). */
export function geomagneticToGeographic(mlat, mlng) {
  const pp = GEOMAG_POLE.lat * RAD, pl = GEOMAG_POLE.lng * RAD, m = mlat * RAD, ml = mlng * RAD;
  const sinP = Math.sin(m) * Math.sin(pp) + Math.cos(m) * Math.cos(pp) * Math.cos(ml);
  const lat = Math.asin(Math.max(-1, Math.min(1, sinP)));
  const y = Math.cos(m) * Math.sin(ml);
  const x = Math.sin(pp) * Math.cos(m) * Math.cos(ml) - Math.cos(pp) * Math.sin(m);
  let lng = pl + Math.atan2(y, -x);
  lng = ((lng * DEG + 540) % 360) - 180;
  return { lat: lat * DEG, lng };
}

/**
 * Auroral oval equatorward boundary as geographic polylines for both
 * hemispheres: a ring of constant geomagnetic latitude (night-side boundary;
 * the real day-side oval sits a few degrees further poleward).
 */
export function auroraOval(kp, { steps = 120 } = {}) {
  const b = auroraBoundaryLatitude(kp);
  const ring = (sign) => {
    const pts = [];
    for (let i = 0; i <= steps; i++) {
      const mlng = -180 + (360 * i) / steps;
      const g = geomagneticToGeographic(sign * b, mlng);
      pts.push([Math.round(g.lat * 1000) / 1000, Math.round(g.lng * 1000) / 1000]);
    }
    return pts;
  };
  return { kp, boundaryGeomagLatDeg: b, north: ring(1), south: ring(-1) };
}
