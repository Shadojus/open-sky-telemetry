import { satellitePosition, groundTrack, nextPasses, lookAngles } from './lib/orbit.mjs';
import { terminator, ephemeris } from './lib/ephemeris.mjs';
import { auroraOval, kpToGScale, auroraVisibility, parseKpRows } from './lib/spaceweather.mjs';

const $ = (id) => document.getElementById(id);
const NS = 'http://www.w3.org/2000/svg';
const GROUPS = ['all', 'stations', 'science', 'weather', 'starlink'];
const MIN = 60000;

const state = {
  sats: [], kp: 3, kpTime: null, selected: null, group: 'all',
  lat: 48.14, lng: 11.58, offsetMs: 0, playing: false, live: false,
  passes: [], passKey: '', passT: 0, liveNote: 'SEED',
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
const dl = (rows) => rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');

/** Split a [[lat,lng]] polyline at antimeridian jumps and return an SVG path string. */
function pathFromLatLng(pts) {
  let d = '';
  let prev = null;
  for (const [lat, lng] of pts) {
    const jump = prev !== null && Math.abs(lng - prev) > 180;
    d += (prev === null || jump ? 'M' : 'L') + X(lng).toFixed(2) + ' ' + Y(lat).toFixed(2);
    prev = lng;
  }
  return d;
}

/* ---------- map scaffolding ---------- */
const map = $('map');
const layers = {};
function initMap() {
  const defs = el('defs', {}, map);
  const cp = el('clipPath', { id: 'clip' }, defs);
  el('rect', { x: 0, y: 0, width: 360, height: 180 }, cp);
  const g = el('g', { 'clip-path': 'url(#clip)' }, map);
  layers.grat = el('g', { stroke: '#1c2a3a', 'stroke-width': 0.3, fill: 'none' }, g);
  layers.land = el('g', { fill: '#101a26', stroke: '#2a5a72', 'stroke-width': 0.35, 'stroke-linejoin': 'round' }, g);
  layers.night = el('g', {}, g);
  layers.aur = el('g', { fill: 'none', stroke: '#4dffa6', 'stroke-width': 0.9, 'stroke-opacity': 0.85, 'stroke-linejoin': 'round' }, g);
  layers.track = el('g', { fill: 'none', 'stroke-width': 0.7 }, g);
  layers.sats = el('g', {}, g);
  layers.obs = el('g', {}, g);
  layers.sun = el('g', {}, g);
  let d = '';
  for (let lng = -180; lng <= 180; lng += 30) d += `M${X(lng)} 0V180`;
  for (let lat = -60; lat <= 60; lat += 30) d += `M0 ${Y(lat)}H360`;
  el('path', { d, 'vector-effect': 'non-scaling-stroke' }, layers.grat);
  el('path', { d: 'M0 90H360', stroke: '#2a5a72', 'stroke-dasharray': '2 2', 'stroke-width': 0.35 }, layers.grat);
  for (let lng = -150; lng <= 150; lng += 60) {
    const t = el('text', { x: X(lng) + 1, y: 177, fill: '#4a6a7e', 'font-size': 4, 'font-family': 'monospace' }, layers.grat);
    t.textContent = lng + '°';
  }
}

async function loadLand() {
  try {
    const rings = await (await fetch('./data/land.json')).json();
    let d = '';
    for (const r of rings) {
      for (let i = 0; i < r.length; i += 2) d += (i ? 'L' : 'M') + (r[i] + 180) + ' ' + (90 - r[i + 1]);
      d += 'Z';
    }
    el('path', { d }, layers.land);
  } catch { /* land is optional */ }
}

/* ---------- rendering ---------- */
function sunlitColor(s) { return s ? '#ffb22e' : '#5b6d7d'; }

function renderTerminator(t) {
  layers.night.textContent = '';
  const bands = [[0, 0.35], [-6, 0.2], [-12, 0.2], [-18, 0.2]];
  for (const [alt, op] of bands) {
    const tm = terminator(t, { steps: 180, altitudeDeg: alt });
    if (!tm.points.length) continue;
    const pts = tm.points.slice().sort((a, b) => a[1] - b[1]);
    const poleY = tm.nightPole === 'north' ? 0 : 180;
    let d = pts.map(([lat, lng], i) => (i ? 'L' : 'M') + X(lng).toFixed(2) + ' ' + Y(lat).toFixed(2)).join('');
    d += `L${X(pts[pts.length - 1][1])} ${poleY}L${X(pts[0][1])} ${poleY}Z`;
    el('path', { d, fill: '#000', 'fill-opacity': op }, layers.night);
    el('path', { d: d.split('L' + X(pts[pts.length - 1][1]) + ' ' + poleY)[0], fill: 'none', stroke: alt === 0 ? '#38e1ff' : '#3a5aa0', 'stroke-width': alt === 0 ? 0.6 : 0.35, 'stroke-dasharray': alt === 0 ? '' : '1.5 1' }, layers.night);
    if (alt === 0) state.subsolar = tm.subsolar;
  }
}

function renderAuroraMap() {
  layers.aur.textContent = '';
  const o = auroraOval(state.kp);
  for (const ring of [o.north, o.south]) el('path', { d: pathFromLatLng(ring) }, layers.aur);
}

function currentSats() {
  return state.sats.filter((s) => state.group === 'all' || s.group === state.group);
}

function renderSats(t) {
  layers.sats.textContent = '';
  for (const s of currentSats()) {
    let p;
    try { p = satellitePosition(s.omm, t); } catch { continue; }
    if (!Number.isFinite(p.lat)) continue;
    s.pos = p;
    const sel = s === state.selected;
    const c = el('circle', { cx: X(p.lng), cy: Y(p.lat), r: sel ? 1.7 : 1.1, fill: sunlitColor(p.sunlit), stroke: sel ? '#38e1ff' : 'none', 'stroke-width': 0.6, class: 'sat', 'data-id': s.noradId }, layers.sats);
    const ti = el('title', {}, c);
    ti.textContent = `${s.name} (${s.group}) ${num(p.lat)}°, ${num(p.lng)}° alt ${num(p.altitudeKm, 0)} km ${p.sunlit ? 'sunlit' : 'eclipsed'}`;
  }
  const s = state.selected;
  if (s && s.pos) {
    const tx = el('text', { x: X(s.pos.lng) + 3, y: Y(s.pos.lat) - 2, fill: '#38e1ff', 'font-size': 4, 'font-family': 'monospace', 'pointer-events': 'none' }, layers.sats);
    tx.textContent = s.name;
  }
}

function renderTrack(t) {
  layers.track.textContent = '';
  const s = state.selected;
  if (!s) return;
  const mm = Number(s.omm.MEAN_MOTION);
  const period = mm > 0 ? 1440 / mm : 95;
  let pts;
  try { pts = groundTrack(s.omm, { start: t - period * MIN, minutes: period * 2, stepSec: 60 }); } catch { return; }
  const split = (arr, cls) => {
    let d = '';
    let prev = null;
    for (const p of arr) {
      const jump = prev !== null && Math.abs(p.lng - prev) > 180;
      d += (prev === null || jump ? 'M' : 'L') + X(p.lng).toFixed(2) + ' ' + Y(p.lat).toFixed(2);
      prev = p.lng;
    }
    return d;
  };
  const past = pts.filter((p) => Date.parse(p.timestamp) <= t);
  const fut = pts.filter((p) => Date.parse(p.timestamp) >= t);
  el('path', { d: split(past), stroke: '#38e1ff', 'stroke-opacity': 0.45, 'stroke-dasharray': '1.5 1.2' }, layers.track);
  el('path', { d: split(fut), stroke: '#38e1ff' }, layers.track);
  // sunlit/eclipsed ticks along the track
  pts.forEach((p, i) => {
    if (i % 6) return;
    el('circle', { cx: X(p.lng), cy: Y(p.lat), r: 0.4, fill: sunlitColor(p.sunlit) }, layers.track);
  });
}

function renderOverlayMarkers() {
  layers.obs.textContent = '';
  const cx = X(state.lng), cy = Y(state.lat);
  el('path', { d: `M${cx} ${cy - 2.6}L${cx + 2.6} ${cy}L${cx} ${cy + 2.6}L${cx - 2.6} ${cy}Z`, fill: 'none', stroke: '#4dffa6', 'stroke-width': 0.7 }, layers.obs);
  layers.sun.textContent = '';
  const ss = state.subsolar;
  if (ss) {
    const sx = X(ss.lng), sy = Y(ss.lat);
    el('circle', { cx: sx, cy: sy, r: 2.4, fill: '#ffb22e' }, layers.sun);
    el('circle', { cx: sx, cy: sy, r: 4, fill: 'none', stroke: '#ffb22e', 'stroke-width': 0.4 }, layers.sun);
    const tt = el('title', {}, layers.sun);
    tt.textContent = `Subsolar point ${num(ss.lat)}°, ${num(ss.lng)}°`;
  }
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
  if (age > 7) { w.hidden = false; w.textContent = `Element set for ${s.name} is ${num(age, 1)} days from the selected time (> 7 d): positions may be inaccurate.`; }
  else w.hidden = true;
}

function renderObserver(t) {
  let e;
  try { e = ephemeris(state.lat, state.lng, t); } catch { return; }
  const sun = e.sun, moon = e.moon;
  const g = sun.goldenHour || {};
  const gh = (o) => (o && o.start ? `${fmtT(o.start)}–${fmtT(o.end)}` : '--');
  $('obsInfo').innerHTML = dl([
    ['Light', e.lightPhase], ['Sun alt/az', `${num(sun.altitudeDeg)}° / ${num(sun.azimuthDeg)}°`],
    ['Sunrise', fmtT(sun.sunrise)], ['Sunset', fmtT(sun.sunset)],
    ['Civil', `${fmtT(sun.civilDawn)} / ${fmtT(sun.civilDusk)}`],
    ['Nautical', `${fmtT(sun.nauticalDawn)} / ${fmtT(sun.nauticalDusk)}`],
    ['Astronomical', `${fmtT(sun.astronomicalDawn)} / ${fmtT(sun.astronomicalDusk)}`],
    ['Golden hr', `${gh(g.morning)} · ${gh(g.evening)}`], ['Day length', sun.dayLengthMin != null ? `${num(sun.dayLengthMin / 60, 2)} h` : sun.polar || '--'],
    ['Moon alt/az', `${num(moon.altitudeDeg)}° / ${num(moon.azimuthDeg)}°`], ['Moonrise/set', `${fmtT(moon.moonrise)} / ${fmtT(moon.moonset)}`],
  ]);
  $('moonTxt').innerHTML = `${moon.phaseName}<br>${num(moon.illumination * 100, 0)}% lit<br>age ${num(moon.ageDays, 1)} d`;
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
  const R = (lat) => (90 - lat) / 70 * 92;
  const P = (lat, lng) => { const r = R(Math.max(lat, 20)); const a = lng * Math.PI / 180; return [r * Math.sin(a), -r * Math.cos(a)]; };
  for (const lat of [30, 50, 70]) el('circle', { r: R(lat), fill: 'none', stroke: '#1c2a3a', 'stroke-width': 0.8 }, svg);
  el('path', { d: 'M-92 0H92M0 -92V92', stroke: '#1c2a3a', 'stroke-width': 0.8 }, svg);
  for (let lat of [30, 50, 70]) { const tx = el('text', { x: 2, y: -R(lat) - 1, fill: '#4a6a7e', 'font-size': 6, 'font-family': 'monospace' }, svg); tx.textContent = lat + '°'; }
  // Kp gauge: 9 segments
  const kp = state.kp;
  for (let i = 0; i < 9; i++) {
    const a0 = (i * 40 + 2) * Math.PI / 180, a1 = ((i + 1) * 40 - 2) * Math.PI / 180, r = 103;
    const d = `M${r * Math.sin(a0)} ${-r * Math.cos(a0)}A${r} ${r} 0 0 1 ${r * Math.sin(a1)} ${-r * Math.cos(a1)}`;
    const on = kp >= i + 1 - 0.34;
    el('path', { d, fill: 'none', 'stroke-width': 5, stroke: on ? (i >= 4 ? '#ff5a6a' : i >= 2 ? '#ffb22e' : '#4dffa6') : '#1c2a3a' }, svg);
  }
  const o = auroraOval(kp);
  const pts = o.north.map(([la, ln]) => P(la, ln));
  el('path', { d: pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join('') + 'Z', fill: '#4dffa6', 'fill-opacity': 0.08, stroke: '#4dffa6', 'stroke-width': 1.2 }, svg);
  if (state.lat > 20) {
    const [ox, oy] = P(state.lat, state.lng);
    el('path', { d: `M${ox} ${oy - 4}L${ox + 4} ${oy}L${ox} ${oy + 4}L${ox - 4} ${oy}Z`, fill: '#07090E', stroke: '#ffb22e', 'stroke-width': 1.3 }, svg);
  }
  const c = el('text', { x: 0, y: 4, 'text-anchor': 'middle', fill: '#38e1ff', 'font-size': 14, 'font-family': 'monospace' }, svg);
  c.textContent = 'Kp ' + num(kp, 1);
  const g = el('text', { x: 0, y: 16, 'text-anchor': 'middle', fill: '#ffb22e', 'font-size': 8, 'font-family': 'monospace' }, svg);
  g.textContent = kpToGScale(kp) || 'below G1';
  $('kpTxt').textContent = `Kp ${num(kp, 1)} · ${kpToGScale(kp) || 'no storm'} · ${state.kpTime ? String(state.kpTime).slice(0, 16) : ''}`;
  const v = auroraVisibility(state.lat, state.lng, kp);
  const vt = $('aurVerdict');
  vt.textContent = `Observer: ${v.likelihood} (geomag lat ${num(v.geomagLat)}°, boundary ${num(v.boundaryGeomagLatDeg)}°, margin ${num(v.marginDeg)}°)`;
  vt.className = 'verdict mono' + (v.likelihood === 'unlikely' || v.likelihood === 'none' ? ' no' : '');
}

/* ---------- passes ---------- */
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
    try { state.passes = nextPasses(s.omm, state.lat, state.lng, { start: state.passT, hours: 24 }); } catch { state.passes = []; }
    renderPasses();
  }, 250);
}
function renderPasses() {
  const tb = $('passes').tBodies[0];
  const s = state.selected;
  $('passInfo').textContent = s ? `${s.name} @ ${num(state.lat, 2)}°, ${num(state.lng, 2)}° · min el 10°` : '';
  tb.innerHTML = state.passes.length
    ? state.passes.map((p) => `<tr><td>${String(p.aos).slice(5, 10)} ${fmtT(p.aos)}</td><td>${fmtT(p.tca)}</td><td>${fmtT(p.los)}</td><td>${num(p.maxElevationDeg)}°</td><td>${num(p.aosAzimuthDeg, 0)}°</td><td>${num(p.losAzimuthDeg, 0)}°</td><td class="${p.visible ? 'y' : ''}">${p.visible ? 'yes' : 'no'}</td></tr>`).join('')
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
  renderSats(t);
  renderTrack(t);
  renderOverlayMarkers();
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
  state.selected = sat;
  if (sat) $('satSel').value = String(sat.noradId);
  state.passKey = '';
  render();
}

function buildSelect() {
  const list = currentSats();
  $('satSel').innerHTML = list.map((s) => `<option value="${s.noradId}">${s.name} · ${s.group}</option>`).join('');
  if (!list.includes(state.selected)) state.selected = list[0] || null;
  if (state.selected) $('satSel').value = String(state.selected.noradId);
}

/* ---------- live data ---------- */
async function getJSON(url) {
  const ac = new AbortController();
  const to = setTimeout(() => ac.abort(), 8000);
  try {
    const r = await fetch(url, { signal: ac.signal });
    if (!r.ok) throw new Error(r.status);
    return await r.json();
  } finally { clearTimeout(to); }
}
async function goLive() {
  const parts = [];
  try {
    const rows = parseKpRows(await getJSON('https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json'));
    const last = rows[rows.length - 1];
    if (last && Number.isFinite(last.kp)) { state.kp = last.kp; state.kpTime = last.time; parts.push('kp'); }
  } catch { /* fall back to seed */ }
  try {
    const gp = await getJSON('https://celestrak.org/NORAD/elements/gp.php?GROUP=stations&FORMAT=json');
    let n = 0;
    for (const omm of gp) {
      const s = state.sats.find((x) => x.noradId === Number(omm.NORAD_CAT_ID));
      if (s && omm.MEAN_MOTION) { s.omm = omm; n++; }
    }
    if (n) parts.push('tle');
  } catch { /* fall back to seed */ }
  if (!state.live) return;
  setLiveStatus(parts.length ? 'LIVE ' + parts.join('+') : 'SEED');
  renderStatic();
  render();
}
function setLiveStatus(s) { $('liveStatus').textContent = s; }

/* ---------- wiring ---------- */
async function main() {
  initMap();
  loadLand();
  const seed = await (await fetch('./data/seed.json')).json();
  state.sats = seed.satellites;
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
    if (state.live) { setLiveStatus('LOADING'); goLive(); } else { setLiveStatus('SEED'); location.reload(); }
  });
  const onCoord = () => { const a = parseFloat($('lat').value), b = parseFloat($('lng').value); if (Number.isFinite(a) && Number.isFinite(b)) setObserver(a, b); };
  $('lat').addEventListener('change', onCoord);
  $('lng').addEventListener('change', onCoord);
  $('btnGeo').addEventListener('click', () => {
    if (!navigator.geolocation) return;
    navigator.geolocation.getCurrentPosition((p) => setObserver(p.coords.latitude, p.coords.longitude), () => {}, { timeout: 8000 });
  });
  map.addEventListener('click', (e) => {
    const id = e.target.getAttribute && e.target.getAttribute('data-id');
    if (id) { select(state.sats.find((s) => String(s.noradId) === id)); return; }
    const pt = map.createSVGPoint();
    pt.x = e.clientX; pt.y = e.clientY;
    const q = pt.matrixTransform(map.getScreenCTM().inverse());
    setObserver(90 - q.y, q.x - 180);
  });

  renderStatic();
  render();
  setInterval(() => {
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
