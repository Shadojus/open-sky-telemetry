import { satellitePosition, groundTrack, nextPasses, lookAngles } from './lib/orbit.mjs';
import { terminator, ephemeris } from './lib/ephemeris.mjs';
import { auroraOval, geomagneticToGeographic, kpToGScale, auroraVisibility, parseKpRows } from './lib/spaceweather.mjs';
import { linePath, areaPath, circleRing, footprintDeg, clampView, zoomAt } from './mapgeo.mjs';
import { BRIGHT, STATIONS, visibleWindow, nextDark, parseForecast, peakKp } from './visibility.mjs';

const $ = (id) => document.getElementById(id);
const NS = 'http://www.w3.org/2000/svg';
const GROUPS = ['all', 'stations', 'science', 'weather', 'starlink'];
const MIN = 60000;
const STALE_DAYS = 7;

const state = {
  sats: [], kp: 3, kpTime: null, forecast: [], selected: null, group: 'all',
  lat: 48.14, lng: 11.58, offsetMs: 0, playing: false, live: true,
  passes: [], passKey: '', passT: 0,
};

const fmtT = (iso) => (iso ? String(iso).slice(11, 16) : '--');
const fmtDT = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19) + 'Z';
const num = (v, d = 1) => (Number.isFinite(v) ? v.toFixed(d) : '--');
const X = (lng) => lng + 180;
const Y = (lat) => 90 - lat;
const now = () => Date.now() + state.offsetMs;
const el = (name, attrs = {}, parent) => {
  const e = document.createElementNS(NS, name);
  for (const k in attrs) e.setAttribute(k, attrs[k]);
  if (parent) parent.appendChild(e);
  return e;
};
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const dl = (rows) => rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('');
const ageDays = (s, t) => Math.abs(t - Date.parse(/Z$/.test(s.omm.EPOCH) ? s.omm.EPOCH : s.omm.EPOCH + 'Z')) / 86400000;

/* ---------- map scaffolding ---------- */
const map = $('map');
const layers = {};
let view = { x: 0, y: 0, w: 360, h: 180 };
const size = () => [map.clientWidth || 720, map.clientHeight || 360];
/** World units for a length in screen pixels, so marks keep their size at every zoom and width. */
const px = (n) => n * view.w / size()[0];

function initMap() {
  const line = { 'vector-effect': 'non-scaling-stroke' };
  layers.grat = el('g', { stroke: '#1c2a3a', fill: 'none' }, map);
  layers.land = el('g', { fill: '#13202e', stroke: '#2f6680', 'stroke-width': 0.9, 'stroke-linejoin': 'round' }, map);
  layers.night = el('g', { 'pointer-events': 'none' }, map);
  layers.aur = el('g', { 'pointer-events': 'none' }, map);
  layers.foot = el('g', { 'pointer-events': 'none' }, map);
  layers.track = el('g', { fill: 'none', 'pointer-events': 'none' }, map);
  layers.sun = el('g', {}, map);
  layers.obs = el('g', { 'pointer-events': 'none' }, map);
  layers.sats = el('g', {}, map);
  layers.text = el('g', { 'font-family': 'ui-monospace, Consolas, monospace', 'pointer-events': 'none' }, map);
  let d = '';
  for (let lng = -150; lng < 180; lng += 30) d += `M${X(lng)} 0V180`;
  for (let lat = -60; lat <= 60; lat += 30) d += `M0 ${Y(lat)}H360`;
  el('path', { d, ...line }, layers.grat);
  el('path', { d: 'M0 90H360', stroke: '#2a5a72', 'stroke-dasharray': '6 6', ...line }, layers.grat);
}

function setView(v) {
  const [cw, ch] = size();
  view = clampView(v, cw, ch);
  map.setAttribute('viewBox', `${view.x} ${view.y} ${view.w} ${view.h}`);
  $('btnOut').disabled = view.w >= Math.min(360, 180 * cw / ch) - 0.01;
}
function centerOn(lat, lng, w = view.w) {
  const [cw, ch] = size();
  const c = clampView({ x: 0, y: 0, w }, cw, ch);
  setView({ x: X(lng) - c.w / 2, y: Y(lat) - c.h / 2, w: c.w });
}
/** Whole world; on narrow screens, where it does not fit, centred on the selected satellite. */
function resetView() {
  const p = state.selected && state.selected.pos;
  centerOn(0, p ? p.lng : state.lng, 360);
  renderMarks();
}

async function loadLand() {
  try {
    const rings = await (await fetch('./data/land.json')).json();
    let d = '';
    for (const r of rings) {
      for (let i = 0; i < r.length; i += 2) d += (i ? 'L' : 'M') + (r[i] + 180) + ' ' + (90 - r[i + 1]);
      d += 'Z';
    }
    el('path', { d, 'vector-effect': 'non-scaling-stroke' }, layers.land);
  } catch { /* land is optional */ }
}

/* ---------- rendering ---------- */
function sunlitColor(s) { return s ? '#ffb22e' : '#5b6d7d'; }

function renderTerminator(t) {
  layers.night.textContent = '';
  const bands = [[0, 0.3], [-6, 0.16], [-12, 0.16], [-18, 0.16]];
  for (const [alt, op] of bands) {
    const tm = terminator(t, { steps: 180, altitudeDeg: alt });
    if (!tm.points.length) continue;
    const pts = tm.points.slice().sort((a, b) => a[1] - b[1]);
    const poleY = tm.nightPole === 'north' ? 0 : 180;
    let d = pts.map(([lat, lng], i) => (i ? 'L' : 'M') + X(lng).toFixed(2) + ' ' + Y(lat).toFixed(2)).join('');
    d += `L${X(pts[pts.length - 1][1])} ${poleY}L${X(pts[0][1])} ${poleY}Z`;
    el('path', { d, fill: '#000', 'fill-opacity': op }, layers.night);
    if (alt === 0) el('path', { d: linePath(pts), fill: 'none', stroke: '#6f93b8', 'stroke-width': 1, 'stroke-opacity': 0.7, 'vector-effect': 'non-scaling-stroke' }, layers.night);
    if (alt === 0) state.subsolar = tm.subsolar;
  }
}

function renderAuroraMap() {
  layers.aur.textContent = '';
  const o = auroraOval(state.kp);
  for (const [ring, sign] of [[o.north, 1], [o.south, -1]]) {
    // The band is about 6 deg wide; its outer edge is the modelled boundary.
    const inner = ring.map((_, i) => {
      const g = geomagneticToGeographic(sign * (o.boundaryGeomagLatDeg + 6), -180 + (360 * i) / (ring.length - 1));
      return [g.lat, g.lng];
    });
    el('path', { d: areaPath(ring.slice(0, -1)) + areaPath(inner.slice(0, -1)), fill: '#4dffa6', 'fill-opacity': 0.2, 'fill-rule': 'evenodd' }, layers.aur);
    el('path', { d: linePath(ring), fill: 'none', stroke: '#4dffa6', 'stroke-width': 1.6, 'stroke-opacity': 0.9, 'vector-effect': 'non-scaling-stroke' }, layers.aur);
  }
}

function currentSats() {
  return state.sats.filter((s) => state.group === 'all' || s.group === state.group);
}

function positionSats(t) {
  for (const s of state.sats) {
    s.pos = null;
    try {
      const p = satellitePosition(s.omm, t);
      if (Number.isFinite(p.lat) && Number.isFinite(p.lng)) { s.pos = p; s.stale = ageDays(s, t) > STALE_DAYS; }
    } catch { /* leave it off the map */ }
  }
}

function label(text, lat, lng, off, fill, taken) {
  const fs = px(12), w = text.length * fs * 0.62, x0 = X(lng), y0 = Y(lat);
  const x = x0 + off + w > view.x + view.w ? x0 - off - w : x0 + off;
  const box = [x, y0 - fs * 0.6, x + w, y0 + fs * 0.6];
  if (taken.some((b) => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1])) return;
  taken.push(box);
  const t = el('text', { x, y: y0 + fs * 0.35, 'font-size': fs, fill, stroke: '#07090E', 'stroke-width': px(3), 'paint-order': 'stroke', 'stroke-linejoin': 'round' }, layers.text);
  t.textContent = text;
}

/** Everything drawn in screen pixels: satellites, labels, observer, Sun. Re-run on every zoom step. */
function renderMarks() {
  const shown = new Set(currentSats());
  layers.text.textContent = '';
  for (const s of state.sats) {
    if (!s.pos || !shown.has(s)) { if (s.node) { s.node.remove(); s.node = null; } continue; }
    if (!s.node) { s.node = el('circle', { class: 'sat' }, layers.sats); el('title', {}, s.node); }
    const p = s.pos, sel = s === state.selected;
    const color = sunlitColor(p.sunlit);
    const a = { cx: X(p.lng), cy: Y(p.lat), r: px(sel ? 6.5 : 4), fill: s.stale ? '#0a1322' : color, stroke: sel ? '#38e1ff' : s.stale ? color : '#07090E', 'stroke-width': px(sel ? 2.5 : 1.2) };
    for (const k in a) s.node.setAttribute(k, a[k]);
    s.node.firstChild.textContent = `${s.name} (${s.group}) ${num(p.lat)}°, ${num(p.lng)}° alt ${num(p.altitudeKm, 0)} km ${p.sunlit ? 'sunlit' : 'eclipsed'}${s.stale ? ' · old elements, position approximate' : ''}`;
  }
  const taken = [];
  const sel = state.selected;
  if (sel && sel.pos) { layers.sats.appendChild(sel.node || layers.sats.lastChild); label(sel.name, sel.pos.lat, sel.pos.lng, px(11), '#38e1ff', taken); }
  label('Observer', state.lat, state.lng, px(10), '#4dffa6', taken);
  const inView = (p) => X(p.lng) > view.x && X(p.lng) < view.x + view.w && Y(p.lat) > view.y && Y(p.lat) < view.y + view.h;
  if (1 / px(1) > 5.5) for (const s of shown) if (s !== sel && s.pos && inView(s.pos)) label(s.name, s.pos.lat, s.pos.lng, px(8), '#9fb6c4', taken);

  layers.obs.textContent = '';
  const cx = X(state.lng), cy = Y(state.lat), o = px(6);
  el('path', { d: `M${cx} ${cy - o}L${cx + o} ${cy}L${cx} ${cy + o}L${cx - o} ${cy}Z`, fill: '#07090E', stroke: '#4dffa6', 'stroke-width': px(2) }, layers.obs);
  layers.sun.textContent = '';
  const ss = state.subsolar;
  if (ss) {
    const c = { cx: X(ss.lng), cy: Y(ss.lat) };
    el('circle', { ...c, r: px(6), fill: '#ffd98a' }, layers.sun);
    el('circle', { ...c, r: px(10), fill: 'none', stroke: '#ffd98a', 'stroke-width': px(1) }, layers.sun);
    el('title', {}, layers.sun).textContent = `Sun overhead at ${num(ss.lat)}°, ${num(ss.lng)}°`;
  }
}

function renderTrack(t) {
  layers.track.textContent = '';
  layers.foot.textContent = '';
  const s = state.selected;
  if (!s || !s.pos) return;
  const line = { 'vector-effect': 'non-scaling-stroke' };
  el('path', { d: areaPath(circleRing(s.pos.lat, s.pos.lng, footprintDeg(s.pos.altitudeKm))), fill: '#38e1ff', 'fill-opacity': 0.08, stroke: '#38e1ff', 'stroke-opacity': 0.45, 'stroke-width': 1, ...line }, layers.foot);
  const mm = Number(s.omm.MEAN_MOTION);
  const period = Math.min(mm > 0 ? 1440 / mm : 95, 1440);
  const step = Math.max(30, Math.round(period * 60 / 180));
  // Both halves start at the satellite itself, so the line always passes through its marker.
  const half = (start) => groundTrack(s.omm, { start, minutes: period, stepSec: step }).map((p) => [p.lat, p.lng]);
  let past, next;
  try { past = half(t - period * MIN); next = half(t); } catch { return; }
  past.push([s.pos.lat, s.pos.lng]);
  next.unshift([s.pos.lat, s.pos.lng]);
  el('path', { d: linePath(past), stroke: '#38e1ff', 'stroke-width': 1.3, 'stroke-opacity': 0.45, 'stroke-dasharray': '4 5', ...line }, layers.track);
  el('path', { d: linePath(next), stroke: '#38e1ff', 'stroke-width': 2, ...line }, layers.track);
}

function renderSky(t) {
  const svg = $('sky');
  svg.textContent = '';
  for (const el0 of [0, 30, 60]) el('circle', { cx: 0, cy: 0, r: (90 - el0) / 90 * 100, fill: 'none', stroke: '#1c2a3a', 'stroke-width': 0.8 }, svg);
  el('path', { d: 'M-100 0H100M0 -100V100', stroke: '#1c2a3a', 'stroke-width': 0.8 }, svg);
  [['N', 0, -103], ['E', 103, 4], ['S', 0, 108], ['W', -105, 4]].forEach(([l, x, y]) => {
    const tx = el('text', { x, y, fill: '#6f8797', 'font-size': 9, 'text-anchor': 'middle', 'font-family': 'monospace' }, svg);
    tx.textContent = l;
  });
  const s = state.selected;
  if (!s) return;
  const la = lookAngles(s.omm, state.lat, state.lng, t);
  const r = (90 - Math.max(la.elevationDeg, 0)) / 90 * 100;
  const a = la.azimuthDeg * Math.PI / 180;
  const up = la.elevationDeg > 0;
  el('circle', { cx: r * Math.sin(a), cy: -r * Math.cos(a), r: 5, fill: up ? '#38e1ff' : 'none', stroke: up ? 'none' : '#6f8797', 'stroke-dasharray': up ? '' : '2 2' }, svg);
  const tx = el('text', { x: 0, y: -2, fill: up ? '#38e1ff' : '#6f8797', 'font-size': 8, 'text-anchor': 'middle', 'font-family': 'monospace' }, svg);
  tx.textContent = up ? '' : 'below horizon';
  return la;
}

function renderSatInfo(t, la) {
  const s = state.selected;
  if (!s || !s.pos) { $('satInfo').innerHTML = ''; return; }
  const p = s.pos;
  $('satInfo').innerHTML = dl([
    ['NORAD', s.noradId], ['Group', s.group], ['Orbit', s.orbitClass || '--'],
    ['Sub-point', `${num(p.lat, 2)}°, ${num(p.lng, 2)}°`], ['Altitude', `${num(p.altitudeKm, 0)} km`],
    ['Speed', `${num(p.velocityKms, 2)} km/s`], ['Light', p.sunlit ? 'sunlit' : 'eclipsed'],
    ['Az / El', la ? `${num(la.azimuthDeg)}° / ${num(la.elevationDeg)}°` : '--'],
    ['Range', la ? `${num(la.rangeKm, 0)} km` : '--'], ['Element age', `${num(Math.abs(p.epochAgeDays), 1)} d`],
  ]);
  const w = $('warn');
  const age = Math.abs(p.epochAgeDays);
  if (age > STALE_DAYS && state.liveDone) { w.hidden = false; w.textContent = `Element set for ${s.name} is ${num(age, 1)} days from the selected time (> 7 d): positions may be inaccurate.`; }
  else w.hidden = true;
}

function renderObserver(t) {
  let e;
  try { e = ephemeris(state.lat, state.lng, t); } catch { return; }
  const sun = e.sun, moon = e.moon;
  const g = sun.goldenHour || {};
  const gh = (o) => (o && o.start ? `${fmtT(o.start)}–${fmtT(o.end)}` : '--');
  $('obsInfo').innerHTML = dl([
    ['Times', 'UTC'], ['Light', e.lightPhase], ['Sun alt/az', `${num(sun.altitudeDeg)}° / ${num(sun.azimuthDeg)}°`],
    ['Sunrise', fmtT(sun.sunrise)], ['Sunset', fmtT(sun.sunset)],
    ['Civil', `${fmtT(sun.civilDawn)} / ${fmtT(sun.civilDusk)}`],
    ['Nautical', `${fmtT(sun.nauticalDawn)} / ${fmtT(sun.nauticalDusk)}`],
    ['Astronomical', `${fmtT(sun.astronomicalDawn)} / ${fmtT(sun.astronomicalDusk)}`],
    ['Golden hr', `${gh(g.morning)} · ${gh(g.evening)}`], ['Day length', sun.dayLengthMin != null ? `${num(sun.dayLengthMin / 60, 2)} h` : sun.polar || '--'],
    ['Moon alt/az', `${num(moon.altitudeDeg)}° / ${num(moon.azimuthDeg)}°`], ['Moonrise/set', `${fmtT(moon.moonrise)} / ${fmtT(moon.moonset)}`],
  ]);
  $('moonTxt').innerHTML = `${esc(moon.phaseName)}<br>${num(moon.illumination * 100, 0)}% lit<br>age ${num(moon.ageDays, 1)} d`;
  drawMoon(moon.illumination, moon.waxing);
}

function drawMoon(k, waxing) {
  const svg = $('moon');
  svg.textContent = '';
  const R = 24;
  el('circle', { r: R, fill: '#0d1420', stroke: '#2a5a72', 'stroke-width': 1 }, svg);
  const rx = Math.abs(2 * k - 1) * R;
  const sweep = k > 0.5 ? 1 : 0;
  const d = `M0 ${-R}A${R} ${R} 0 0 1 0 ${R}A${rx.toFixed(2)} ${R} 0 0 ${sweep} 0 ${-R}Z`;
  el('path', { d, fill: '#e8dfc2', transform: waxing ? '' : 'scale(-1 1)' }, svg);
}

function renderAuroraRadar() {
  const svg = $('aurora');
  svg.textContent = '';
  // Seen from above the observer's own pole, drawn the way polar maps are: 90° E on the right,
  // Greenwich at the bottom in the north and at the top in the south.
  const south = state.lat < 0, sign = south ? -1 : 1;
  svg.setAttribute('aria-label', `Polar radar of the ${south ? 'southern' : 'northern'} aurora oval with Kp gauge`);
  const R = (lat) => (90 - lat) / 70 * 92;
  const P = (lat, lng) => { const r = R(Math.max(sign * lat, 20)); const a = lng * Math.PI / 180; return [r * Math.sin(a), sign * r * Math.cos(a)]; };
  for (const lat of [30, 50, 70]) el('circle', { r: R(lat), fill: 'none', stroke: '#1c2a3a', 'stroke-width': 0.8 }, svg);
  el('path', { d: 'M-92 0H92M0 -92V92', stroke: '#1c2a3a', 'stroke-width': 0.8 }, svg);
  for (const lat of [30, 50, 70]) { const tx = el('text', { x: 2, y: -R(lat) - 1, fill: '#4a6a7e', 'font-size': 6, 'font-family': 'monospace' }, svg); tx.textContent = lat + (south ? '° S' : '° N'); }
  for (const [txt, x, y, anchor] of [['0°', -3, sign * 90, 'end'], ['180°', -3, -sign * 84, 'end'], ['90° E', 90, -3, 'end'], ['90° W', -90, -3, 'start']]) {
    const tx = el('text', { x, y: y + 2, fill: '#4a6a7e', 'font-size': 6, 'font-family': 'monospace', 'text-anchor': anchor }, svg); tx.textContent = txt;
  }
  // Kp gauge: 9 segments
  const kp = state.kp;
  for (let i = 0; i < 9; i++) {
    const a0 = (i * 40 + 2) * Math.PI / 180, a1 = ((i + 1) * 40 - 2) * Math.PI / 180, r = 103;
    const d = `M${r * Math.sin(a0)} ${-r * Math.cos(a0)}A${r} ${r} 0 0 1 ${r * Math.sin(a1)} ${-r * Math.cos(a1)}`;
    const on = kp >= i + 1 - 0.34;
    el('path', { d, fill: 'none', 'stroke-width': 5, stroke: on ? (i >= 4 ? '#ff5a6a' : i >= 2 ? '#ffb22e' : '#4dffa6') : '#1c2a3a' }, svg);
  }
  const o = auroraOval(kp);
  const pts = (south ? o.south : o.north).map(([la, ln]) => P(la, ln));
  el('path', { d: pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join('') + 'Z', fill: '#4dffa6', 'fill-opacity': 0.08, stroke: '#4dffa6', 'stroke-width': 1.2 }, svg);
  if (Math.abs(state.lat) > 20) {
    const [ox, oy] = P(state.lat, state.lng);
    el('path', { d: `M${ox} ${oy - 4}L${ox + 4} ${oy}L${ox} ${oy + 4}L${ox - 4} ${oy}Z`, fill: '#07090E', stroke: '#ffb22e', 'stroke-width': 1.3 }, svg);
  }
  const c = el('text', { x: 0, y: 4, 'text-anchor': 'middle', fill: '#38e1ff', 'font-size': 14, 'font-family': 'monospace' }, svg);
  c.textContent = 'Kp ' + num(kp, 1);
  const g = el('text', { x: 0, y: 16, 'text-anchor': 'middle', fill: '#ffb22e', 'font-size': 8, 'font-family': 'monospace' }, svg);
  const gs = kpToGScale(kp), storm = gs === 'G0' ? 'no storm' : `${gs} storm`;
  g.textContent = storm;
  $('kpTxt').textContent = `Kp ${num(kp, 1)} · ${storm}${state.kpTime ? ` · ${String(state.kpTime).slice(0, 16).replace('T', ' ')} UTC` : ''}`;
  // What counts for the observer is the Kp while it is dark there, not the current daytime value.
  const dark = nextDark(state.lat, state.lng, Date.now());
  const peak = peakKp(state.forecast, dark);
  const v = auroraVisibility(state.lat, state.lng, peak ? peak.kp : kp);
  const vt = $('aurVerdict');
  if (!dark) {
    vt.textContent = 'Observer: none, the sky does not get dark here in the next 24 h.';
    vt.className = 'verdict mono no';
    return;
  }
  const hm = (ms) => new Date(ms).toISOString().slice(11, 16);
  const basis = `dark ${hm(dark.from)}–${hm(dark.to)} UTC, ${peak ? `forecast peak Kp ${num(peak.kp, 1)}` : `current Kp ${num(kp, 1)}`}`;
  vt.textContent = `Observer: ${v.likelihood} · ${basis} (geomag lat ${num(v.geomagLat)}°, boundary ${num(v.boundaryGeomagLatDeg)}°, margin ${num(v.marginDeg)}°)`;
  vt.className = 'verdict mono' + (v.likelihood === 'unlikely' || v.likelihood === 'none' ? ' no' : '');
}

/* ---------- passes ---------- */
/** Bright itself, or docked to a bright station (same place in the sky). */
function isBright(s, t) {
  if (BRIGHT.has(s.noradId)) return true;
  if (s.group !== 'stations') return false;
  try {
    const p = satellitePosition(s.omm, t);
    return STATIONS.some((id) => {
      const h = state.sats.find((x) => x.noradId === id);
      const q = h && satellitePosition(h.omm, t);
      return q && Math.abs(p.lat - q.lat) < 1 && Math.abs(p.lng - q.lng) < 1.5 && Math.abs(p.altitudeKm - q.altitudeKm) < 20;
    });
  } catch { return false; }
}
const WHY = { faint: 'too faint', daylight: 'daylight', shadow: 'in shadow' };
function visText(w) {
  const f = (ms) => new Date(ms).toISOString().slice(11, 16);
  return w.reason ? WHY[w.reason] : f(w.start) === f(w.end) ? f(w.start) : `${f(w.start)}–${f(w.end)}`;
}
let passTimer = 0;
function schedulePasses(force) {
  const s = state.selected;
  if (!s) return;
  const key = `${s.noradId}|${state.lat}|${state.lng}`;
  if (!force && key === state.passKey && Math.abs(now() - state.passT) < 30 * MIN) return;
  clearTimeout(passTimer);
  passTimer = setTimeout(() => {
    state.passKey = key;
    state.passT = now();
    try {
      state.passes = nextPasses(s.omm, state.lat, state.lng, { start: state.passT, hours: 24 });
      const bright = isBright(s, state.passT);
      for (const p of state.passes) p.window = visibleWindow(s.omm, state.lat, state.lng, p, bright);
    } catch { state.passes = []; }
    renderPasses();
  }, 250);
}
function renderPasses() {
  const tb = $('passes').tBodies[0];
  const s = state.selected;
  $('passInfo').textContent = s ? `${s.name} @ ${num(state.lat, 2)}°, ${num(state.lng, 2)}° · min el 10°` : '';
  tb.innerHTML = state.passes.length
    ? state.passes.map((p) => `<tr><td>${String(p.aos).slice(5, 10)} ${fmtT(p.aos)}</td><td>${fmtT(p.tca)}</td><td>${fmtT(p.los)}</td><td>${num(p.maxElevationDeg)}°</td><td>${num(p.aosAzimuthDeg, 0)}°</td><td>${num(p.losAzimuthDeg, 0)}°</td><td class="${p.window && p.window.start ? 'y' : ''}">${p.window ? visText(p.window) : '--'}</td></tr>`).join('')
    : '<tr><td colspan="7" class="dim">No passes above 10° in the next 24 h.</td></tr>';
}

/* ---------- main loop ---------- */
function render() {
  const t = now();
  $('utc').textContent = fmtDT(t);
  const off = state.offsetMs / 3600000;
  $('scrub').value = Math.round(state.offsetMs / MIN);
  $('scrubOut').textContent = `${off >= 0 ? '+' : ''}${off.toFixed(1)} h`;
  $('mode').textContent = state.playing ? 'PLAY' : state.offsetMs ? 'SCRUB' : 'NOW';
  renderTerminator(t);
  positionSats(t);
  renderTrack(t);
  renderMarks();
  const la = renderSky(t);
  renderSatInfo(t, la);
  renderObserver(t);
  const n = currentSats().length;
  $('mapInfo').textContent = `${n} satellites · subsolar ${state.subsolar ? num(state.subsolar.lat) + '°, ' + num(state.subsolar.lng) + '°' : ''}`;
  schedulePasses(false);
}

function renderStatic() {
  renderAuroraMap();
  renderAuroraRadar();
  renderPasses();
}

function setObserver(lat, lng) {
  state.lat = Math.max(-90, Math.min(90, lat));
  state.lng = ((lng + 540) % 360) - 180;
  $('lat').value = state.lat.toFixed(2);
  $('lng').value = state.lng.toFixed(2);
  renderAuroraRadar();
  render();
}

function select(sat) {
  if (!sat) return;
  state.selected = sat;
  $('satSel').value = String(sat.noradId);
  state.passKey = '';
  render();
}

function buildSelect() {
  const list = currentSats();
  $('satSel').innerHTML = list.map((s) => `<option value="${esc(s.noradId)}">${esc(s.name)} · ${esc(s.group)}</option>`).join('');
  if (!list.includes(state.selected)) state.selected = list[0] || null;
  if (state.selected) $('satSel').value = String(state.selected.noradId);
}

/* ---------- live data ---------- */
// CelesTrak refreshes GP data every two hours and blocks clients that ask more often.
const GP_TTL = 2 * 3600000;
const KP_TTL = 10 * MIN;
const GP_SOURCES = ['stations', 'visual', 'weather'];
const wanted = (omm) => state.sats.find((x) => x.noradId === Number(omm.NORAD_CAT_ID));

async function getJSON(url) {
  const ac = new AbortController();
  const to = setTimeout(() => ac.abort(), 12000);
  try {
    const r = await fetch(url, { signal: ac.signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally { clearTimeout(to); }
}
/** Fetch and reduce, at most once per TTL and browser; an older copy still beats the bundled snapshot. */
async function cached(key, ttl, load) {
  let old = null;
  try { old = JSON.parse(localStorage.getItem('ost:' + key)); } catch { /* storage may be blocked */ }
  if (old && Date.now() - old.at < ttl) return old.data;
  try {
    const data = await load();
    try { localStorage.setItem('ost:' + key, JSON.stringify({ at: Date.now(), data })); } catch { /* ignore */ }
    return data;
  } catch (err) {
    if (old) return old.data;
    throw err;
  }
}
const gpUrl = (q) => `https://celestrak.org/NORAD/elements/gp.php?${q}&FORMAT=json`;
const loadGroup = (g) => cached('gp:' + g, GP_TTL, async () => (await getJSON(gpUrl('GROUP=' + g))).filter(wanted));
/** The full Starlink group has thousands of rows, so the few sampled ones are fetched one by one, on demand. */
const loadStarlink = () => cached('gp:starlink', GP_TTL, async () => {
  const rows = [];
  for (const s of state.sats) if (s.group === 'starlink') { try { rows.push(...await getJSON(gpUrl('CATNR=' + s.noradId))); } catch { /* decayed or blocked */ } }
  if (!rows.length) throw new Error('no data');
  return rows;
});
function applyGP(rows) {
  let n = 0;
  for (const omm of rows) {
    const s = wanted(omm);
    if (!s || !omm.EPOCH) continue;
    try { satellitePosition(omm, Date.now()); } catch { continue; }
    s.omm = omm; n++;
  }
  return n;
}
let liveRun = 0;
async function goLive() {
  const run = ++liveRun;
  if (!state.liveDone) setLiveStatus('LOADING');
  const jobs = GP_SOURCES.map(loadGroup);
  if (state.group === 'starlink') jobs.push(loadStarlink());
  const [kp, fc, ...gp] = await Promise.allSettled([
    cached('kp', KP_TTL, async () => {
      const rows = parseKpRows(await getJSON('https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json'));
      const last = rows[rows.length - 1];
      if (!last || !Number.isFinite(last.kp)) throw new Error('no Kp');
      return { kp: last.kp, time: last.time };
    }),
    cached('kpf', KP_TTL * 6, async () => {
      const rows = parseForecast(await getJSON('https://services.swpc.noaa.gov/products/noaa-planetary-k-index-forecast.json'));
      if (!rows.length) throw new Error('no forecast');
      return rows;
    }),
    ...jobs,
  ]);
  if (!state.live || run !== liveRun) return;
  if (kp.status === 'fulfilled') { state.kp = kp.value.kp; state.kpTime = kp.value.time; }
  if (fc.status === 'fulfilled') state.forecast = fc.value;
  let n = 0;
  for (const g of gp) if (g.status === 'fulfilled') n += applyGP(g.value);
  state.liveDone = true;
  const all = kp.status === 'fulfilled' && gp.every((g) => g.status === 'fulfilled');
  setLiveStatus(all ? 'LIVE' : n || kp.status === 'fulfilled' ? 'PARTLY LIVE' : 'OFFLINE SNAPSHOT');
  state.passKey = '';
  renderAuroraMap();
  renderAuroraRadar();
  render();
}
function goSeed() {
  liveRun++;
  for (const s of state.sats) s.omm = s.seedOmm;
  state.forecast = [];
  if (state.seedKp) { state.kp = Number(state.seedKp.value); state.kpTime = state.seedKp.time; }
  state.liveDone = true;
  setLiveStatus('OFFLINE SNAPSHOT');
  state.passKey = '';
  renderAuroraMap();
  renderAuroraRadar();
  render();
}
function setLiveStatus(s) { $('liveStatus').textContent = s; }

/* ---------- map interaction ---------- */
function initInteraction() {
  const world = (e) => {
    const r = map.getBoundingClientRect();
    return [view.x + (e.clientX - r.left) / r.width * view.w, view.y + (e.clientY - r.top) / r.height * view.h];
  };
  const zoom = (f, x = view.x + view.w / 2, y = view.y + view.h / 2) => { const [cw, ch] = size(); setView(zoomAt(view, x, y, f, cw, ch)); renderMarks(); };
  const pan = (dx, dy) => { setView({ x: view.x + dx, y: view.y + dy, w: view.w }); renderMarks(); };
  const pts = new Map();
  let moved = false, gap = 0;

  map.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (!pts.size) moved = false;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY });
    if (pts.size === 2) { moved = true; const [a, b] = [...pts.values()]; gap = Math.hypot(a.x - b.x, a.y - b.y); }
  });
  map.addEventListener('pointermove', (e) => {
    const p = pts.get(e.pointerId);
    if (!p) return;
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    if (!moved && Math.hypot(e.clientX - p.x0, e.clientY - p.y0) < (e.pointerType === 'mouse' ? 4 : 10)) return;
    if (!moved) { moved = true; map.setPointerCapture(e.pointerId); map.classList.add('drag'); }
    p.x = e.clientX; p.y = e.clientY;
    if (pts.size === 1) { pan(-px(dx), -px(dy)); return; }
    const [a, b] = [...pts.values()];
    const g = Math.hypot(a.x - b.x, a.y - b.y);
    if (gap > 0 && g > 0) zoom(g / gap, ...world({ clientX: (a.x + b.x) / 2, clientY: (a.y + b.y) / 2 }));
    gap = g;
  });
  const end = (e) => {
    if (!pts.delete(e.pointerId)) return;
    if (!pts.size) map.classList.remove('drag');
    if (moved || pts.size || e.type !== 'pointerup') return;
    const [x, y] = world(e);
    let best = null, bd = px(e.pointerType === 'mouse' ? 12 : 22);
    for (const s of currentSats()) if (s.pos) { const d = Math.hypot(X(s.pos.lng) - x, Y(s.pos.lat) - y); if (d < bd) { bd = d; best = s; } }
    if (best) select(best); else setObserver(90 - y, x - 180);
  };
  map.addEventListener('pointerup', end);
  map.addEventListener('pointercancel', end);
  // Plain scrolling belongs to the page; Ctrl/Cmd + wheel and trackpad pinch zoom the map.
  map.addEventListener('wheel', (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    zoom(Math.exp(-Math.max(-60, Math.min(60, e.deltaY)) * 0.01), ...world(e));
  }, { passive: false });
  map.addEventListener('keydown', (e) => {
    const s = view.w / 8;
    const act = { ArrowLeft: () => pan(-s, 0), ArrowRight: () => pan(s, 0), ArrowUp: () => pan(0, -s), ArrowDown: () => pan(0, s), '+': () => zoom(1.5), '=': () => zoom(1.5), '-': () => zoom(1 / 1.5), 0: resetView }[e.key];
    if (!act || e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    act();
  });
  $('btnIn').addEventListener('click', () => zoom(1.6));
  $('btnOut').addEventListener('click', () => zoom(1 / 1.6));
  $('btnWorld').addEventListener('click', resetView);
  $('btnSat').addEventListener('click', () => { const s = state.selected; if (s && s.pos) { centerOn(s.pos.lat, s.pos.lng, Math.min(view.w, 120)); renderMarks(); } });
  let width = 0;
  new ResizeObserver(() => {
    const [cw] = size();
    if (Math.abs(cw - width) < 1) return;
    const first = !width; width = cw;
    if (first) resetView(); else { setView(view); renderMarks(); }
  }).observe(map);
}

/* ---------- wiring ---------- */
async function main() {
  initMap();
  loadLand();
  const seed = await (await fetch('./data/seed.json')).json();
  state.sats = seed.satellites;
  for (const s of state.sats) s.seedOmm = s.omm;
  state.seedKp = seed.spaceWeather && seed.spaceWeather.kp;
  if (state.seedKp) { state.kp = Number(state.seedKp.value); state.kpTime = state.seedKp.time; }
  state.selected = state.sats.find((s) => /ISS/.test(s.name)) || state.sats[0];

  $('filters').innerHTML = GROUPS.map((g) => `<button type="button" data-g="${g}" aria-pressed="${g === 'all'}">${g}</button>`).join('');
  $('filters').addEventListener('click', (e) => {
    const g = e.target.dataset && e.target.dataset.g;
    if (!g) return;
    state.group = g;
    for (const b of $('filters').children) b.setAttribute('aria-pressed', String(b.dataset.g === g));
    buildSelect();
    state.passKey = '';
    render();
    if (g === 'starlink' && state.live) goLive();
  });
  buildSelect();
  $('satSel').addEventListener('change', () => select(state.sats.find((s) => String(s.noradId) === $('satSel').value)));

  $('btnNow').addEventListener('click', () => { state.offsetMs = 0; render(); });
  $('scrub').addEventListener('input', (e) => { state.offsetMs = Number(e.target.value) * MIN; render(); });
  $('btnPlay').addEventListener('click', (e) => {
    state.playing = !state.playing;
    e.currentTarget.setAttribute('aria-pressed', String(state.playing));
    e.currentTarget.textContent = state.playing ? '❚❚ Pause' : '▶ Play';
    render();
  });
  $('live').addEventListener('change', (e) => {
    state.live = e.target.checked;
    state.liveDone = false;
    if (state.live) goLive(); else goSeed();
  });
  const onCoord = () => { const a = parseFloat($('lat').value), b = parseFloat($('lng').value); if (Number.isFinite(a) && Number.isFinite(b)) setObserver(a, b); };
  $('lat').addEventListener('change', onCoord);
  $('lng').addEventListener('change', onCoord);
  $('btnGeo').addEventListener('click', () => {
    const say = (m) => { $('geoMsg').textContent = m; };
    if (!navigator.geolocation) { say('This browser offers no location. Enter coordinates or click the map.'); return; }
    say('Locating…');
    navigator.geolocation.getCurrentPosition((p) => { say(''); setObserver(p.coords.latitude, p.coords.longitude); }, () => say('Location not available. Enter coordinates or click the map.'), { timeout: 8000 });
  });
  initInteraction();

  renderStatic();
  render();
  goLive();
  setInterval(() => { if (state.live && !document.hidden) goLive(); }, 15 * MIN);
  setInterval(() => {
    if (document.hidden) return;
    if (state.playing) {
      state.offsetMs += 5 * MIN;
      if (state.offsetMs > 720 * MIN) state.offsetMs = -720 * MIN;
      render();
    } else if (!state.offsetMs) render();
  }, 1000);
}

main().catch((err) => {
  const w = $('warn');
  w.hidden = false;
  w.textContent = 'Failed to start: ' + err.message + ' (serve docs/ over HTTP, file:// blocks module loading).';
});
