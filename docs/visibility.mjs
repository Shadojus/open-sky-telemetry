// What an observer can really see: naked-eye part of a pass, dark hours, and the Kp that matters for them.
import { lookAngles } from './lib/orbit.mjs';
import { sunPosition } from './lib/ephemeris.mjs';

const MIN = 60000;
const HOUR = 60 * MIN;
const ms = (t) => (typeof t === 'number' ? t : Date.parse(t));
const sunAlt = (lat, lng, t) => sunPosition(lat, lng, t).altitudeDeg;

/** Objects bright enough for the naked eye: ISS, Tiangong, Hubble, Envisat, Ajisai. */
export const BRIGHT = new Set([25544, 48274, 20580, 27386, 16908]);
export const STATIONS = [25544, 48274];

/**
 * Part of a pass visible to the naked eye: satellite sunlit and at least 10 deg up, Sun below -6 deg.
 * Returns { start, end } in ms, or { reason }: 'faint' | 'daylight' | 'shadow'.
 */
export function visibleWindow(omm, lat, lng, pass, bright = true) {
  if (pass.continuous || !bright) return { reason: 'faint' };
  const a = ms(pass.aos), b = ms(pass.los), step = Math.max(10000, (b - a) / 120);
  let best = null, cur = null, dark = false;
  for (let t = a; t <= b; t += step) {
    const la = lookAngles(omm, lat, lng, t);
    const night = sunAlt(lat, lng, t) < -6;
    if (la.elevationDeg >= 10 && night) dark = true;
    if (la.elevationDeg >= 10 && night && la.sunlit) {
      cur = cur || { start: t, end: t };
      cur.end = t;
      if (!best || cur.end - cur.start > best.end - best.start) best = cur;
    } else cur = null;
  }
  return best && best.end - best.start >= 20000 ? { start: best.start, end: best.end } : { reason: dark ? 'shadow' : 'daylight' };
}

/** Next stretch with the Sun below -8 deg (dark enough for aurora) within 24 h, or null. */
export function nextDark(lat, lng, t0) {
  let from = null, t = t0;
  for (; t <= t0 + 24 * HOUR; t += 10 * MIN) {
    const dark = sunAlt(lat, lng, t) < -8;
    if (dark && from === null) from = t;
    if (!dark && from !== null) break;
  }
  return from === null ? null : { from, to: Math.min(t, t0 + 24 * HOUR) };
}

const stamp = (s) => Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(s) ? s : String(s).replace(' ', 'T') + 'Z');

/** NOAA Kp forecast rows, as objects or as a header plus arrays, to [{ t, kp }] of 3-hour blocks. */
export function parseForecast(rows) {
  if (!Array.isArray(rows)) return [];
  const out = [];
  for (const r of rows) {
    const t = stamp(Array.isArray(r) ? r[0] : r && r.time_tag), kp = Number(Array.isArray(r) ? r[1] : r && r.kp);
    if (Number.isFinite(t) && kp >= 0 && kp <= 9) out.push({ t, kp });
  }
  return out;
}

/** Highest forecast Kp whose 3-hour block overlaps the dark hours, or null when nothing covers them. */
export function peakKp(forecast, dark) {
  const hit = dark ? forecast.filter((f) => f.t < dark.to && f.t + 3 * HOUR > dark.from) : [];
  return hit.length ? hit.reduce((m, f) => (f.kp > m.kp ? f : m)) : null;
}
