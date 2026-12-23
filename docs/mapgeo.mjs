// Pure map geometry for the explorer (equirectangular, x = lng + 180, y = 90 - lat).
// No DOM access, so test/explorer.test.mjs can exercise it in Node.
const RAD = Math.PI / 180;
const DEG = 180 / Math.PI;
const EARTH_KM = 6371;
const f2 = (v) => v.toFixed(2);

/** Make longitudes continuous: neighbouring points never differ by more than 180 deg. */
export function unwrap(points) {
  const out = [];
  let prev = null;
  for (const [lat, lng] of points) {
    let l = lng;
    if (prev !== null) l += 360 * Math.round((prev - l) / 360);
    out.push([lat, l]);
    prev = l;
  }
  return out;
}

/** Whole-world shifts under which an unwrapped shape is visible in [-180, 180]. */
export function visibleShifts(pts) {
  let lo = Infinity, hi = -Infinity;
  for (const [, l] of pts) { if (l < lo) lo = l; if (l > hi) hi = l; }
  const out = [];
  if (!Number.isFinite(lo)) return out;
  for (let k = Math.ceil((-180 - hi) / 360); k <= Math.floor((180 - lo) / 360); k++) out.push(k * 360);
  return out;
}

const trace = (pts, shift) => pts.map(([lat, l], i) => (i ? 'L' : 'M') + f2(l + shift + 180) + ' ' + f2(90 - lat)).join('');

/** Open polyline as an SVG path that runs to the map edge on both sides of the antimeridian. */
export function linePath(points) {
  if (points.length < 2) return '';
  const pts = unwrap(points);
  return visibleShifts(pts).map((s) => trace(pts, s)).join('');
}

/** Closed spherical ring as a fillable SVG path; rings around a pole are closed along that pole's edge. */
export function areaPath(ring) {
  if (ring.length < 3) return '';
  const pts = unwrap([...ring, ring[0]]);
  const turn = pts[pts.length - 1][1] - pts[0][1];
  if (Math.abs(turn) > 180) {
    const pole = pts.reduce((a, p) => a + p[0], 0) >= 0 ? 90 : -90;
    pts.push([pole, pts[pts.length - 1][1]], [pole, pts[0][1]]);
  }
  return visibleShifts(pts).map((s) => trace(pts, s) + 'Z').join('');
}

/** Points at a constant great-circle distance (deg) from a centre. */
export function circleRing(lat0, lng0, radiusDeg, steps = 120) {
  const p = lat0 * RAD, d = radiusDeg * RAD;
  const out = [];
  for (let i = 0; i < steps; i++) {
    const b = (2 * Math.PI * i) / steps;
    const s = Math.sin(p) * Math.cos(d) + Math.cos(p) * Math.sin(d) * Math.cos(b);
    const lat = Math.asin(Math.max(-1, Math.min(1, s)));
    const lng = lng0 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p), Math.cos(d) - Math.sin(p) * s) * DEG;
    out.push([lat * DEG, ((lng + 540) % 360 + 360) % 360 - 180]);
  }
  return out;
}

/** Angular radius (deg) of the area that sees a satellite above the horizon. */
export function footprintDeg(altitudeKm) {
  return altitudeKm > 0 ? Math.acos(EARTH_KM / (EARTH_KM + altitudeKm)) * DEG : 0;
}

/** Keep a view {x, y, w} inside the 360 x 180 world for a viewport of cw x ch pixels. */
export function clampView(v, cw, ch) {
  const ratio = ch / cw;
  const w = Math.max(12, Math.min(v.w, 360, 180 / ratio));
  const h = w * ratio;
  return { x: Math.max(0, Math.min(360 - w, v.x)), y: Math.max(0, Math.min(180 - h, v.y)), w, h };
}

/** Zoom by `factor` (> 1 zooms in) while the world point (px, py) stays where it is on screen. */
export function zoomAt(v, px, py, factor, cw, ch) {
  const w = clampView({ ...v, w: v.w / factor }, cw, ch).w;
  const k = w / v.w;
  return clampView({ x: px - (px - v.x) * k, y: py - (py - v.y) * k, w }, cw, ch);
}
