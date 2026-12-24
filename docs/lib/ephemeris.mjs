// Deterministic, offline Sun & Moon ephemeris. Pure ESM, no imports: runs in
// Node, Deno, Bun and browsers. Sun: NOAA Solar Calculator / Meeus (ch. 25)
// formulation (~0.01 deg, events ~1 min). Moon: Astronomical Almanac low-precision
// series (~0.3 deg in longitude, phase timing ~ +-2 h, illumination ~ +-1 %).

export const RAD = Math.PI / 180;
export const DEG = 180 / Math.PI;
export const SYNODIC_MONTH_DAYS = 29.530588853;
export const AU_KM = 149597870.7;
export const EARTH_RADIUS_KM = 6378.137;

/** Thresholds (geometric altitude of the Sun's centre, degrees). */
export const SUN_ALTITUDES = Object.freeze({
  sunrise: -0.833, // refraction 34' + semi-diameter 16'
  civil: -6,
  nautical: -12,
  astronomical: -18,
  goldenHigh: 6,
  goldenLow: -4,
});

const norm360 = (x) => ((x % 360) + 360) % 360;
const norm180 = (x) => { const v = norm360(x); return v > 180 ? v - 360 : v; };
const sind = (x) => Math.sin(x * RAD);
const cosd = (x) => Math.cos(x * RAD);

/** Parse ms | Date | ISO string | undefined(now) into epoch milliseconds. */
export function toMillis(t) {
  const ms = parseMillis(t);
  if (!(Math.abs(ms) <= 8.64e15)) throw new RangeError('timestamp out of range');
  return ms;
}
function parseMillis(t) {
  if (t === undefined || t === null || t === '') return Date.now();
  if (t instanceof Date) return t.getTime();
  if (typeof t === 'number') {
    if (!Number.isFinite(t)) throw new RangeError('timestamp must be finite');
    return t < 1e11 ? t * 1000 : t; // accept unix seconds
  }
  if (typeof t === 'string' && /^-?\d+(\.\d+)?$/.test(t.trim())) return parseMillis(Number(t));
  const ms = Date.parse(t);
  if (Number.isNaN(ms)) throw new RangeError(`invalid timestamp: ${t}`);
  return ms;
}

export const julianDate = (ms) => ms / 86400000 + 2440587.5;
export const julianCenturies = (ms) => (julianDate(ms) - 2451545.0) / 36525;

/** Greenwich mean sidereal time in degrees (IAU 1982). */
export function gmstDeg(ms) {
  const jd = julianDate(ms);
  const T = (jd - 2451545.0) / 36525;
  return norm360(280.46061837 + 360.98564736629 * (jd - 2451545.0) + 0.000387933 * T * T - (T * T * T) / 38710000);
}

/** Mean obliquity + nutation correction (degrees). */
function obliquity(T) {
  const eps0 = 23 + (26 + (21.448 - T * (46.815 + T * (0.00059 - T * 0.001813))) / 60) / 60;
  const omega = 125.04 - 1934.136 * T;
  return eps0 + 0.00256 * cosd(omega);
}

/** Geocentric apparent solar coordinates. */
export function solarCoordinates(ms) {
  const T = julianCenturies(ms);
  const L0 = norm360(280.46646 + T * (36000.76983 + T * 0.0003032));
  const M = 357.52911 + T * (35999.05029 - 0.0001537 * T);
  const e = 0.016708634 - T * (0.000042037 + 0.0000001267 * T);
  const C = sind(M) * (1.914602 - T * (0.004817 + 0.000014 * T)) + sind(2 * M) * (0.019993 - 0.000101 * T) + sind(3 * M) * 0.000289;
  const trueLong = L0 + C;
  const v = M + C;
  const R = (1.000001018 * (1 - e * e)) / (1 + e * cosd(v));
  const omega = 125.04 - 1934.136 * T;
  const lambda = trueLong - 0.00569 - 0.00478 * sind(omega);
  const eps = obliquity(T);
  const decl = Math.asin(sind(eps) * sind(lambda)) * DEG;
  const ra = norm360(Math.atan2(cosd(eps) * sind(lambda), cosd(lambda)) * DEG);
  const y = Math.tan((eps / 2) * RAD) ** 2;
  const eotRad = y * Math.sin(2 * L0 * RAD) - 2 * e * Math.sin(M * RAD) + 4 * e * y * Math.sin(M * RAD) * Math.cos(2 * L0 * RAD)
    - 0.5 * y * y * Math.sin(4 * L0 * RAD) - 1.25 * e * e * Math.sin(2 * M * RAD);
  return { eclipticLongitudeDeg: norm360(lambda), declinationDeg: decl, rightAscensionDeg: ra, distanceAu: R, obliquityDeg: eps, equationOfTimeMin: 4 * eotRad * DEG };
}

/** Atmospheric refraction (degrees) to add to a geometric altitude (Saemundsson). */
export function refractionDeg(altDeg) {
  if (altDeg < -1.9) return 0;
  const h = Math.max(altDeg, -1.9);
  return (1.02 / Math.tan((h + 10.3 / (h + 5.11)) * RAD)) / 60;
}

/** Equatorial (RA/Dec, deg) to horizontal for an observer. Azimuth from north, clockwise. */
export function equatorialToHorizontal(raDeg, decDeg, lat, lng, ms) {
  const H = norm360(gmstDeg(ms) + lng - raDeg);
  const sinAlt = sind(lat) * sind(decDeg) + cosd(lat) * cosd(decDeg) * cosd(H);
  const alt = Math.asin(Math.max(-1, Math.min(1, sinAlt))) * DEG;
  const az = norm360(Math.atan2(-cosd(decDeg) * sind(H), sind(decDeg) * cosd(lat) - cosd(decDeg) * cosd(H) * sind(lat)) * DEG);
  return { altitudeDeg: alt, azimuthDeg: az, hourAngleDeg: norm180(H) };
}

function checkLatLng(lat, lng) {
  if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90) throw new RangeError('lat must be a number in [-90, 90]');
  if (typeof lng !== 'number' || !Number.isFinite(lng) || lng < -180 || lng > 180) throw new RangeError('lng must be a number in [-180, 180]');
}

/** Sun position for an observer at a timestamp. */
export function sunPosition(lat, lng, timestamp) {
  checkLatLng(lat, lng);
  const ms = toMillis(timestamp);
  const s = solarCoordinates(ms);
  const h = equatorialToHorizontal(s.rightAscensionDeg, s.declinationDeg, lat, lng, ms);
  const sub = subsolarPoint(ms);
  return {
    altitudeDeg: round(h.altitudeDeg + refractionDeg(h.altitudeDeg), 4),
    trueAltitudeDeg: round(h.altitudeDeg, 4),
    azimuthDeg: round(h.azimuthDeg, 4),
    hourAngleDeg: round(h.hourAngleDeg, 4),
    declinationDeg: round(s.declinationDeg, 4),
    rightAscensionDeg: round(s.rightAscensionDeg, 4),
    eclipticLongitudeDeg: round(s.eclipticLongitudeDeg, 4),
    distanceAu: round(s.distanceAu, 6),
    equationOfTimeMin: round(s.equationOfTimeMin, 3),
    subsolarLat: round(sub.lat, 4),
    subsolarLng: round(sub.lng, 4),
  };
}

/** Geographic point where the Sun is at the zenith. */
export function subsolarPoint(timestamp) {
  const ms = toMillis(timestamp);
  const s = solarCoordinates(ms);
  return { lat: s.declinationDeg, lng: norm180(s.rightAscensionDeg - gmstDeg(ms)) };
}

/**
 * Day/night terminator as [lat, lng] points (lng -180..180) for a given Sun altitude
 * (0 = geometric terminator, -6/-12/-18 twilight bands).
 */
export function terminator(timestamp, { steps = 180, altitudeDeg = 0 } = {}) {
  const ms = toMillis(timestamp);
  const { lat: sLat, lng: sLng } = subsolarPoint(ms);
  const pts = [];
  const dec = sLat === 0 ? 1e-9 : sLat;
  for (let i = 0; i <= steps; i++) {
    const lng = -180 + (360 * i) / steps;
    const H = (lng - sLng) * RAD;
    // Solve sin(alt) = sin(lat) sin(dec) + cos(lat) cos(dec) cos(H) for lat.
    const A = Math.sin(dec * RAD), B = Math.cos(dec * RAD) * Math.cos(H), S = Math.sin(altitudeDeg * RAD);
    const Rr = Math.hypot(A, B);
    const alpha = Math.atan2(B, A) * DEG; // A sin(lat) + B cos(lat) = Rr sin(lat + alpha)
    const as = Math.asin(Math.max(-1, Math.min(1, S / Rr))) * DEG;
    const c1 = norm180(as - alpha), c2 = norm180(180 - as - alpha);
    const lat = Math.abs(c1) <= 90 ? c1 : c2;
    pts.push([round(Math.max(-90, Math.min(90, lat)), 4), round(lng, 4)]);
  }
  return { subsolar: { lat: round(sLat, 4), lng: round(sLng, 4) }, altitudeDeg, nightPole: sLat >= 0 ? 'south' : 'north', points: pts };
}

const iso = (ms) => (ms === null ? null : new Date(Math.round(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z'));
const round = (x, d = 3) => (x === null || x === undefined ? x : Math.round(x * 10 ** d) / 10 ** d);

/** UTC midnight (ms) of the observer's local mean solar date containing `ms`. */
function localDayStartUtc(ms, lng) {
  const localMs = ms + (lng / 15) * 3600000;
  return Math.floor(localMs / 86400000) * 86400000;
}

/** Time (ms) when the Sun's centre crosses `h0` (deg) on the given UTC day; rising=true for morning. */
function solarEvent(dayUtc, lat, lng, h0, rising) {
  let t = dayUtc + 43200000 - (lng / 15) * 3600000;
  for (let i = 0; i < 5; i++) {
    const s = solarCoordinates(t);
    const cosH = (sind(h0) - sind(lat) * sind(s.declinationDeg)) / (cosd(lat) * cosd(s.declinationDeg));
    if (cosH > 1) return { ms: null, state: 'below' };
    if (cosH < -1) return { ms: null, state: 'above' };
    const H = Math.acos(cosH) * DEG;
    const minutes = 720 - 4 * lng - s.equationOfTimeMin + (rising ? -4 * H : 4 * H);
    t = dayUtc + minutes * 60000;
  }
  return { ms: t, state: 'cross' };
}

function solarNoon(dayUtc, lng) {
  let t = dayUtc + 43200000 - (lng / 15) * 3600000;
  for (let i = 0; i < 3; i++) t = dayUtc + (720 - 4 * lng - solarCoordinates(t).equationOfTimeMin) * 60000;
  return t;
}

/**
 * Rise/set/twilight/golden-hour times for the observer's local solar date that
 * contains `timestamp`. Times are ISO-8601 UTC strings or null when the
 * threshold is not crossed (polar day/night).
 */
export function sunTimes(lat, lng, timestamp) {
  checkLatLng(lat, lng);
  const ms = toMillis(timestamp);
  const day = localDayStartUtc(ms, lng);
  const ev = (h0, rising) => solarEvent(day, lat, lng, h0, rising);
  const rise = ev(SUN_ALTITUDES.sunrise, true), set = ev(SUN_ALTITUDES.sunrise, false);
  const noon = solarNoon(day, lng);
  const noonAlt = equatorialToHorizontal(solarCoordinates(noon).rightAscensionDeg, solarCoordinates(noon).declinationDeg, lat, lng, noon).altitudeDeg;
  const pair = (h0) => [iso(ev(h0, true).ms), iso(ev(h0, false).ms)];
  const [civilDawn, civilDusk] = pair(SUN_ALTITUDES.civil);
  const [nauticalDawn, nauticalDusk] = pair(SUN_ALTITUDES.nautical);
  const [astronomicalDawn, astronomicalDusk] = pair(SUN_ALTITUDES.astronomical);
  const [goldenHighRise, goldenHighSet] = pair(SUN_ALTITUDES.goldenHigh);
  const [goldenLowRise, goldenLowSet] = pair(SUN_ALTITUDES.goldenLow);
  let polar = null;
  if (rise.state === 'below') polar = 'polar-night';
  else if (rise.state === 'above') polar = 'midnight-sun';
  const dayLengthMin = rise.ms !== null && set.ms !== null ? round((set.ms - rise.ms) / 60000, 1) : polar === 'midnight-sun' ? 1440 : 0;
  return {
    date: new Date(day).toISOString().slice(0, 10),
    sunrise: iso(rise.ms),
    solarNoon: iso(noon),
    sunset: iso(set.ms),
    solarNoonAltitudeDeg: round(noonAlt, 3),
    dayLengthMin,
    polar,
    civilDawn, civilDusk, nauticalDawn, nauticalDusk, astronomicalDawn, astronomicalDusk,
    goldenHour: {
      morning: { start: goldenLowRise, end: goldenHighRise },
      evening: { start: goldenHighSet, end: goldenLowSet },
    },
    blueHour: {
      morning: { start: civilDawn, end: goldenLowRise },
      evening: { start: goldenLowSet, end: civilDusk },
    },
  };
}

/** Geocentric Moon coordinates (Astronomical Almanac low-precision series). */
export function lunarCoordinates(ms) {
  const T = julianCenturies(ms);
  const lambda = norm360(218.32 + 481267.881 * T
    + 6.29 * sind(135.0 + 477198.87 * T) - 1.27 * sind(259.3 - 413335.36 * T)
    + 0.66 * sind(235.7 + 890534.22 * T) + 0.21 * sind(269.9 + 954397.74 * T)
    - 0.19 * sind(357.5 + 35999.05 * T) - 0.11 * sind(186.5 + 966404.03 * T));
  const beta = 5.13 * sind(93.3 + 483202.02 * T) + 0.28 * sind(228.2 + 960400.89 * T)
    - 0.28 * sind(318.3 + 6003.15 * T) - 0.17 * sind(217.6 - 407332.21 * T);
  const parallax = 0.9508 + 0.0518 * cosd(135.0 + 477198.87 * T) + 0.0095 * cosd(259.3 - 413335.36 * T)
    + 0.0078 * cosd(235.7 + 890534.22 * T) + 0.0028 * cosd(269.9 + 954397.74 * T);
  const eps = obliquity(T);
  const ra = norm360(Math.atan2(sind(lambda) * cosd(eps) - Math.tan(beta * RAD) * sind(eps), cosd(lambda)) * DEG);
  const dec = Math.asin(sind(beta) * cosd(eps) + cosd(beta) * sind(eps) * sind(lambda)) * DEG;
  return { eclipticLongitudeDeg: lambda, eclipticLatitudeDeg: beta, parallaxDeg: parallax, distanceKm: EARTH_RADIUS_KM / sind(parallax), rightAscensionDeg: ra, declinationDeg: dec };
}

export const MOON_PHASE_NAMES = Object.freeze(['New Moon', 'Waxing Crescent', 'First Quarter', 'Waxing Gibbous', 'Full Moon', 'Waning Gibbous', 'Last Quarter', 'Waning Crescent']);

/** Name for a phase fraction 0..1 (0 new, 0.25 first quarter, 0.5 full, 0.75 last quarter). */
export function phaseName(phase) {
  const w = 1 / SYNODIC_MONTH_DAYS; // +-1 day window around principal phases
  const p = ((phase % 1) + 1) % 1;
  if (p < w || p > 1 - w) return MOON_PHASE_NAMES[0];
  if (Math.abs(p - 0.25) < w) return MOON_PHASE_NAMES[2];
  if (Math.abs(p - 0.5) < w) return MOON_PHASE_NAMES[4];
  if (Math.abs(p - 0.75) < w) return MOON_PHASE_NAMES[6];
  if (p < 0.25) return MOON_PHASE_NAMES[1];
  if (p < 0.5) return MOON_PHASE_NAMES[3];
  if (p < 0.75) return MOON_PHASE_NAMES[5];
  return MOON_PHASE_NAMES[7];
}

/** Lunar phase (0..1), illuminated fraction, age in days and phase name. */
export function moonPhase(timestamp) {
  const ms = toMillis(timestamp);
  const sun = solarCoordinates(ms);
  const moon = lunarCoordinates(ms);
  const elong = norm360(moon.eclipticLongitudeDeg - sun.eclipticLongitudeDeg);
  const phase = elong / 360;
  const cosPsi = cosd(moon.eclipticLatitudeDeg) * cosd(moon.eclipticLongitudeDeg - sun.eclipticLongitudeDeg);
  const psi = Math.acos(Math.max(-1, Math.min(1, cosPsi)));
  const Rkm = sun.distanceAu * AU_KM;
  const i = Math.atan2(Rkm * Math.sin(psi), moon.distanceKm - Rkm * Math.cos(psi));
  const illumination = (1 + Math.cos(i)) / 2;
  return {
    phase: round(phase, 4),
    illumination: round(illumination, 4),
    ageDays: round(phase * SYNODIC_MONTH_DAYS, 2),
    phaseName: phaseName(phase),
    elongationDeg: round(psi * DEG, 3),
    waxing: phase < 0.5,
  };
}

/** Moon topocentric position for an observer. */
export function moonPosition(lat, lng, timestamp) {
  checkLatLng(lat, lng);
  const ms = toMillis(timestamp);
  const m = lunarCoordinates(ms);
  const h = equatorialToHorizontal(m.rightAscensionDeg, m.declinationDeg, lat, lng, ms);
  const topoAlt = h.altitudeDeg - m.parallaxDeg * cosd(h.altitudeDeg); // parallax in altitude
  return {
    altitudeDeg: round(topoAlt + refractionDeg(topoAlt), 4),
    trueAltitudeDeg: round(topoAlt, 4),
    azimuthDeg: round(h.azimuthDeg, 4),
    distanceKm: round(m.distanceKm, 1),
    rightAscensionDeg: round(m.rightAscensionDeg, 4),
    declinationDeg: round(m.declinationDeg, 4),
    eclipticLongitudeDeg: round(m.eclipticLongitudeDeg, 4),
    eclipticLatitudeDeg: round(m.eclipticLatitudeDeg, 4),
  };
}

/** Moonrise / moonset during the observer's local solar date (10-min scan + bisection). */
export function moonTimes(lat, lng, timestamp) {
  checkLatLng(lat, lng);
  const ms = toMillis(timestamp);
  const day = localDayStartUtc(ms, lng) - (lng / 15) * 3600000; // local mean midnight in UTC
  // g(t) > 0 means the Moon's upper limb is above the apparent horizon
  // (Meeus: h0 = 0.7275 * parallax - 34' refraction, about +0.125 deg).
  const g = (t) => {
    const m = lunarCoordinates(t);
    const h = equatorialToHorizontal(m.rightAscensionDeg, m.declinationDeg, lat, lng, t).altitudeDeg;
    return h - (0.7275 * m.parallaxDeg - 0.5667);
  };
  let rise = null, set = null;
  const step = 600000;
  let t0 = day, v0 = g(t0);
  const aboveAtStart = v0 > 0;
  let anyCross = false;
  for (let t1 = day + step; t1 <= day + 86400000; t1 += step) {
    const v1 = g(t1);
    if ((v0 <= 0 && v1 > 0) || (v0 > 0 && v1 <= 0)) {
      let a = t0, b = t1, va = v0;
      for (let k = 0; k < 25; k++) { const m = (a + b) / 2, vm = g(m); if ((va <= 0) === (vm <= 0)) { a = m; va = vm; } else b = m; }
      const tc = (a + b) / 2;
      if (v0 <= 0 && rise === null) rise = tc;
      if (v0 > 0 && set === null) set = tc;
      anyCross = true;
    }
    t0 = t1; v0 = v1;
  }
  return { moonrise: iso(rise), moonset: iso(set), alwaysUp: !anyCross && aboveAtStart, alwaysDown: !anyCross && !aboveAtStart };
}

/** Full Sun + Moon ephemeris for (lat, lng, timestamp). */
export function ephemeris(lat, lng, timestamp) {
  checkLatLng(lat, lng);
  const ms = toMillis(timestamp);
  const sun = sunPosition(lat, lng, ms);
  const isDay = sun.trueAltitudeDeg > SUN_ALTITUDES.sunrise;
  let lightPhase = 'night';
  if (isDay) lightPhase = sun.trueAltitudeDeg < SUN_ALTITUDES.goldenHigh ? 'golden-hour' : 'day';
  else if (sun.trueAltitudeDeg > SUN_ALTITUDES.civil) lightPhase = 'civil-twilight';
  else if (sun.trueAltitudeDeg > SUN_ALTITUDES.nautical) lightPhase = 'nautical-twilight';
  else if (sun.trueAltitudeDeg > SUN_ALTITUDES.astronomical) lightPhase = 'astronomical-twilight';
  return {
    lat, lng, timestamp: new Date(ms).toISOString(),
    lightPhase,
    sun: { ...sun, ...sunTimes(lat, lng, ms) },
    moon: { ...moonPosition(lat, lng, ms), ...moonPhase(ms), ...moonTimes(lat, lng, ms) },
  };
}
