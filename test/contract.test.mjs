// Contract tests: node --test test/*.test.mjs  (zero dependencies, offline)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as sky from '../src/index.mjs';
import { createApp, RateLimiter, OPENAPI } from '../src/server.mjs';
import { createHandler, TOOLS, PROTOCOL_VERSION, PROTOCOL_VERSIONS } from '../src/mcp.mjs';
import { createServer } from 'node:http';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const T = '2026-11-28T12:00:00Z';
const seed = JSON.parse(readFileSync(join(ROOT, 'data/seed.json'), 'utf8'));
const omm = (id) => seed.satellites.find((s) => s.noradId === id).omm;
const minutesApart = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / 60000;
const ISS_L1 = '1 25544U 98067A   26332.04031741  .00004674  00000+0  90938-4 0  9999';
const ISS_L2 = '2 25544  51.6312 209.2135 0007395  72.8625 287.3173 15.49639368597158';

// ---------------- repository contract ----------------
test('package: zero dependencies, ESM, exports, required files', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, '@shadojus/open-sky-telemetry');
  assert.deepEqual(pkg.dependencies, {});
  assert.equal(pkg.devDependencies, undefined);
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.license, 'MIT');
  for (const f of ['src/index.mjs', 'src/index.d.ts', 'src/server.mjs', 'src/cli.mjs', 'src/mcp.mjs', 'src/ephemeris.mjs', 'src/orbit.mjs', 'src/spaceweather.mjs', 'tools/build-data.mjs', 'data/SOURCES.json', 'data/seed.json', 'LICENSE', 'README.md']) {
    assert.ok(existsSync(join(ROOT, f)), `${f} missing`);
  }
  const lic = readFileSync(join(ROOT, 'LICENSE'), 'utf8');
  assert.match(lic, /^MIT License/);
});

test('browser-safe core modules import nothing from node:*', () => {
  for (const f of ['ephemeris.mjs', 'orbit.mjs', 'spaceweather.mjs']) {
    const src = readFileSync(join(ROOT, 'src', f), 'utf8');
    assert.doesNotMatch(src, /from ['"]node:/, `${f} must stay browser-safe`);
  }
});

test('docs/ and python/ mirrors are in sync with data/ and src/', () => {
  const r = spawnSync(process.execPath, [join(ROOT, 'tools/build-data.mjs'), '--check'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

test('seed: ~40 real GP records with required groups and valid elements', () => {
  assert.ok(seed.satellites.length >= 40 && seed.satellites.length <= 60);
  const ids = seed.satellites.map((s) => s.noradId);
  assert.equal(new Set(ids).size, ids.length, 'duplicate NORAD ids');
  for (const id of [25544, 48274, 20580, 43013, 54234]) assert.ok(ids.includes(id), `NORAD ${id} missing`);
  const names = seed.satellites.map((s) => s.name).join('|');
  assert.match(names, /METEOR/);
  assert.match(names, /STARLINK/);
  assert.match(names, /TIANHE/);
  const groups = new Set(seed.satellites.map((s) => s.group));
  for (const g of sky.GROUPS) assert.ok(groups.has(g), `group ${g} empty`);
  const srcIds = new Set(sky.loadSources().sources.map((s) => s.id));
  for (const s of seed.satellites) {
    assert.ok(srcIds.has(s.sourceId));
    assert.equal(s.omm.NORAD_CAT_ID, s.noradId);
    const el = sky.normalizeElements(s.omm);
    assert.ok(el.periodMin > 80 && el.periodMin < 1500, `${s.name} period`);
  }
  for (const id of seed.spaceWeather.sourceIds) assert.ok(srcIds.has(id));
  const kp = seed.spaceWeather.kp;
  assert.ok(kp.value >= 0 && kp.value <= 9);
  assert.equal(kp.gScale, sky.kpToGScale(kp.value));
  assert.ok(seed.spaceWeather.kpSeries.length >= 8);
  assert.ok(seed.spaceWeather.solarWind.speedKms > 200 && seed.spaceWeather.solarWind.speedKms < 1500);
});

test('SOURCES: allow-list, attribution and licence for every source', () => {
  const s = sky.loadSources();
  assert.deepEqual(s.allowedHosts, [...sky.ALLOWED_HOSTS]);
  for (const src of s.sources) {
    for (const k of ['id', 'name', 'operator', 'kind', 'url', 'license', 'attribution']) assert.ok(src[k], `${src.id}.${k}`);
    if (src.kind !== 'algorithm' && src.kind !== 'basemap') assert.ok(sky.ALLOWED_HOSTS.includes(new URL(src.url).hostname), src.url);
  }
  assert.ok(s.sources.find((x) => x.url === 'https://celestrak.org/NORAD/elements/gp.php?GROUP=stations&FORMAT=json'));
  assert.ok(s.sources.find((x) => x.url === 'https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json'));
});

// ---------------- ephemeris ----------------
test('sun: Berlin June solstice sunrise/sunset/noon within 2 min of almanac', () => {
  const t = sky.sunTimes(52.52, 13.405, '2024-06-21T12:00:00Z');
  assert.ok(minutesApart(t.sunrise, '2024-06-21T02:43:00Z') < 2, t.sunrise);
  assert.ok(minutesApart(t.sunset, '2024-06-21T19:33:00Z') < 2, t.sunset);
  assert.ok(minutesApart(t.solarNoon, '2024-06-21T11:08:00Z') < 2, t.solarNoon);
  assert.equal(t.astronomicalDawn, null, 'no astronomical night in Berlin at midsummer');
  assert.ok(Math.abs(t.solarNoonAltitudeDeg - (90 - 52.52 + 23.44)) < 0.1);
  // ordering
  const order = [t.nauticalDawn, t.civilDawn, t.goldenHour.morning.start, t.sunrise, t.goldenHour.morning.end, t.solarNoon, t.goldenHour.evening.start, t.sunset, t.goldenHour.evening.end, t.civilDusk, t.nauticalDusk];
  for (let i = 1; i < order.length; i++) assert.ok(Date.parse(order[i]) > Date.parse(order[i - 1]), `order at ${i}`);
});

test('sun: equation of time, equinox declination, subsolar point', () => {
  const noon = sky.sunTimes(51.4769, 0, '2024-02-11T12:00:00Z').solarNoon; // EoT ~ -14.2 min
  assert.ok(minutesApart(noon, '2024-02-11T12:14:13Z') < 1, noon);
  const eq = sky.sunPosition(0, 0, '2024-03-20T03:06:00Z');
  assert.ok(Math.abs(eq.declinationDeg) < 0.02);
  const ss = sky.subsolarPoint('2024-06-20T20:51:00Z');
  assert.ok(Math.abs(ss.lat - 23.44) < 0.02);
  const p = sky.sunPosition(ss.lat, ss.lng, '2024-06-20T20:51:00Z');
  assert.ok(p.trueAltitudeDeg > 89.9, 'sun at zenith over the subsolar point');
});

test('sun: polar night, midnight sun, equator and southern summer', () => {
  assert.equal(sky.sunTimes(69.65, 18.96, '2024-12-21T12:00:00Z').polar, 'polar-night');
  assert.equal(sky.sunTimes(69.65, 18.96, '2024-12-21T12:00:00Z').sunrise, null);
  const ms = sky.sunTimes(69.65, 18.96, '2024-06-21T12:00:00Z');
  assert.equal(ms.polar, 'midnight-sun');
  assert.equal(ms.dayLengthMin, 1440);
  const quito = sky.sunTimes(-0.18, -78.47, '2024-09-01T12:00:00Z');
  assert.ok(Math.abs(quito.dayLengthMin - 727) < 5, String(quito.dayLengthMin));
  const syd = sky.sunTimes(-33.87, 151.21, '2024-12-21T02:00:00Z');
  assert.ok(syd.dayLengthMin > 860 && syd.dayLengthMin < 880, String(syd.dayLengthMin));
});

test('sun: azimuth conventions (north = 0, clockwise)', () => {
  const s = sky.sunPosition(52.52, 13.405, '2024-06-21T11:08:00Z');
  assert.ok(Math.abs(s.azimuthDeg - 180) < 1, 'south at local noon (northern hemisphere)');
  const syd = sky.sunPosition(-33.87, 151.21, '2024-12-21T01:50:00Z');
  assert.ok(syd.azimuthDeg < 10 || syd.azimuthDeg > 350, 'north at local noon (southern hemisphere)');
  const m = sky.sunPosition(52.52, 13.405, '2024-03-20T05:00:00Z');
  assert.ok(m.azimuthDeg > 80 && m.azimuthDeg < 100, 'east at equinox sunrise');
});

test('moon: principal phases at published instants (2024)', () => {
  const nm = sky.moonPhase('2024-04-08T18:21:00Z');
  assert.ok(nm.phase < 0.01 || nm.phase > 0.99);
  assert.ok(nm.illumination < 0.005);
  assert.equal(nm.phaseName, 'New Moon');
  const fq = sky.moonPhase('2024-04-15T19:13:00Z');
  assert.ok(Math.abs(fq.phase - 0.25) < 0.01);
  assert.ok(Math.abs(fq.illumination - 0.5) < 0.02);
  assert.equal(fq.phaseName, 'First Quarter');
  const fm = sky.moonPhase('2024-04-23T23:49:00Z');
  assert.ok(Math.abs(fm.phase - 0.5) < 0.01);
  assert.ok(fm.illumination > 0.995);
  assert.equal(fm.phaseName, 'Full Moon');
  assert.ok(Math.abs(fm.ageDays - 14.77) < 0.3);
  const lq = sky.moonPhase('2024-05-01T11:27:00Z');
  assert.equal(lq.phaseName, 'Last Quarter');
  assert.equal(sky.moonPhase('2024-04-11T12:00:00Z').phaseName, 'Waxing Crescent');
  assert.equal(sky.moonPhase('2024-04-19T12:00:00Z').phaseName, 'Waxing Gibbous');
  assert.equal(sky.moonPhase('2024-04-27T12:00:00Z').phaseName, 'Waning Gibbous');
  assert.equal(sky.moonPhase('2024-05-04T12:00:00Z').phaseName, 'Waning Crescent');
});

test('moon: position, distance and rise/set sanity', () => {
  const m = sky.moonPosition(52.52, 13.405, T);
  assert.ok(m.distanceKm > 356000 && m.distanceKm < 407000);
  assert.ok(m.azimuthDeg >= 0 && m.azimuthDeg < 360);
  const mt = sky.moonTimes(52.52, 13.405, T);
  assert.ok(mt.moonrise || mt.moonset);
  // the Moon is above the horizon just after moonrise
  if (mt.moonrise) assert.ok(sky.moonPosition(52.52, 13.405, Date.parse(mt.moonrise) + 600000).altitudeDeg > 0);
});

test('ephemeris(): deterministic full payload with light phase', () => {
  const a = sky.ephemeris(52.52, 13.405, T), b = sky.ephemeris(52.52, 13.405, Date.parse(T));
  assert.deepEqual(a, b);
  for (const k of ['sunrise', 'solarNoon', 'sunset', 'civilDawn', 'nauticalDusk', 'astronomicalDawn', 'goldenHour', 'altitudeDeg', 'azimuthDeg']) assert.ok(k in a.sun, k);
  for (const k of ['phase', 'illumination', 'ageDays', 'phaseName', 'moonrise', 'altitudeDeg']) assert.ok(k in a.moon, k);
  assert.equal(a.lightPhase, 'day');
  assert.equal(sky.ephemeris(52.52, 13.405, '2026-11-28T23:00:00Z').lightPhase, 'night');
  assert.throws(() => sky.ephemeris(91, 0, T), RangeError);
  assert.throws(() => sky.ephemeris(0, 181, T), RangeError);
  assert.throws(() => sky.ephemeris(0, 0, 'not-a-date'), RangeError);
});

test('terminator: points are 90 deg from the subsolar point', () => {
  const tm = sky.terminator('2024-06-21T12:00:00Z', { steps: 36 });
  assert.equal(tm.points.length, 37);
  assert.equal(tm.nightPole, 'south');
  for (const [lat, lng] of tm.points) {
    const alt = sky.sunPosition(lat, lng, '2024-06-21T12:00:00Z').trueAltitudeDeg;
    assert.ok(Math.abs(alt) < 0.05, `alt ${alt} at ${lat},${lng}`);
  }
  const civil = sky.terminator('2024-06-21T12:00:00Z', { steps: 12, altitudeDeg: -6 });
  for (const [lat, lng] of civil.points) assert.ok(Math.abs(sky.sunPosition(lat, lng, '2024-06-21T12:00:00Z').trueAltitudeDeg + 6) < 0.1);
});

// ---------------- orbit ----------------
test('TLE: parse ISS, checksum, Alpha-5, and OMM equivalence', () => {
  const el = sky.parseTLE(ISS_L1, ISS_L2, 'ISS (ZARYA)');
  assert.equal(el.noradId, 25544);
  assert.equal(el.intlDesignator, '1998-067A');
  assert.ok(Math.abs(el.epochMs - Date.parse('2026-11-28T00:58:03.424Z')) < 5);
  assert.equal(el.inclinationDeg, 51.6312);
  assert.equal(el.eccentricity, 0.0007395);
  assert.ok(Math.abs(el.bstar - 9.0938e-5) < 1e-9);
  assert.throws(() => sky.parseTLE(ISS_L1.slice(0, 68) + '0', ISS_L2), /checksum/);
  assert.throws(() => sky.parseTLE('garbage', ISS_L2), SyntaxError);
  assert.equal(sky.decodeCatalogNumber('A0001'), 100001);
  assert.equal(sky.decodeCatalogNumber('Z9999'), 339999);
  assert.equal(sky.decodeCatalogNumber('25544'), 25544);
  const a = sky.satellitePosition(el, T), b = sky.satellitePosition(omm(25544), T);
  assert.ok(Math.hypot(a.eci.x - b.eci.x, a.eci.y - b.eci.y, a.eci.z - b.eci.z) < 1, 'TLE and OMM give the same state');
  const many = sky.parseTLEText(`ISS (ZARYA)\n${ISS_L1}\n${ISS_L2}\n`);
  assert.equal(many.length, 1);
  assert.equal(many[0].name, 'ISS (ZARYA)');
});

test('normalizeElements rejects invalid records', () => {
  const good = omm(25544);
  assert.throws(() => sky.normalizeElements({ ...good, ECCENTRICITY: 1.2 }), RangeError);
  assert.throws(() => sky.normalizeElements({ ...good, MEAN_MOTION: -1 }), RangeError);
  assert.throws(() => sky.normalizeElements({ ...good, EPOCH: 'nope' }), RangeError);
  assert.throws(() => sky.normalizeElements({ ...good, NORAD_CAT_ID: 'x' }), RangeError);
  assert.throws(() => sky.normalizeElements(null), TypeError);
});

test('propagator: within 30 km of reference SGP4 out to +72 h', () => {
  const ref = JSON.parse(readFileSync(join(ROOT, 'test/fixtures/sgp4-reference.json'), 'utf8'));
  let worst = 0;
  for (const r of ref.rows) {
    const p = sky.propagateEci(omm(r.noradId), r.timestamp).position;
    const d = Math.hypot(p.x - r.r[0], p.y - r.r[1], p.z - r.r[2]);
    worst = Math.max(worst, d);
    assert.ok(d < 30, `NORAD ${r.noradId} @ ${r.timestamp}: ${d.toFixed(1)} km`);
  }
  assert.ok(worst > 0);
});

test('ISS: altitude, speed, inclination bound and period', () => {
  const el = sky.normalizeElements(omm(25544));
  assert.ok(Math.abs(el.periodMin - 92.9) < 0.3);
  const track = sky.groundTrack(omm(25544), { start: T, minutes: 93, stepSec: 60 });
  assert.equal(track.length, 94);
  let maxLat = 0;
  for (const p of track) {
    assert.ok(p.altitudeKm > 400 && p.altitudeKm < 440, `alt ${p.altitudeKm}`);
    maxLat = Math.max(maxLat, Math.abs(p.lat));
  }
  assert.ok(maxLat > 50 && maxLat < 52.2, `max |lat| ${maxLat}`);
  const pos = sky.satellitePosition(omm(25544), T);
  assert.ok(pos.velocityKms > 7.6 && pos.velocityKms < 7.72);
  assert.ok(track.some((p) => !p.sunlit) && track.some((p) => p.sunlit), 'an orbit has day and eclipse');
});

test('GEO weather satellites hold their published slots', () => {
  const near = (id, lng) => { const p = sky.satellitePosition(omm(id), T); assert.ok(Math.abs(p.lat) < 0.5 && Math.abs(p.lng - lng) < 1, `${p.name} at ${p.lat},${p.lng}`); assert.ok(Math.abs(p.altitudeKm - 35786) < 60); };
  near(60133, -75.2); // GOES-19 (GOES-East)
  near(41836, 140.7); // Himawari-9
  assert.equal(sky.classifyOrbit(sky.normalizeElements(omm(60133))), 'GEO');
  const passes = sky.nextPasses(omm(60133), 40.7, -74.0, { start: T, hours: 6 });
  assert.equal(passes.length, 1);
  assert.equal(passes[0].continuous, true);
});

test('nextPasses: ISS over Berlin — ordered, bounded, consistent with look angles', () => {
  const passes = sky.nextPasses(omm(25544), 52.52, 13.405, { start: T, hours: 24 });
  assert.ok(passes.length >= 3 && passes.length <= 8, `${passes.length} passes`);
  for (const p of passes) {
    assert.ok(Date.parse(p.aos) < Date.parse(p.tca) && Date.parse(p.tca) < Date.parse(p.los));
    assert.ok(p.durationSec > 60 && p.durationSec < 900);
    assert.ok(p.maxElevationDeg >= 10 && p.maxElevationDeg <= 90);
    const la = sky.lookAngles(omm(25544), 52.52, 13.405, p.tca);
    assert.ok(Math.abs(la.elevationDeg - p.maxElevationDeg) < 0.01);
    assert.ok(Math.abs(sky.lookAngles(omm(25544), 52.52, 13.405, p.aos).elevationDeg) < 0.1);
  }
  for (let i = 1; i < passes.length; i++) assert.ok(Date.parse(passes[i].aos) > Date.parse(passes[i - 1].los));
  assert.ok(passes.some((p) => p.visible), 'at least one naked-eye (sunlit, dark sky) pass');
  assert.deepEqual(sky.nextPasses(omm(20580), 52.52, 13.405, { start: T, hours: 24 }), [], 'HST (i=28.5) never rises at 52.5N');
  assert.throws(() => sky.nextPasses(omm(25544), 52.52, 13.405, { start: T, hours: 0 }), RangeError);
});

// ---------------- space weather ----------------
test('Kp parsing (current object rows and legacy arrays), G-scale and boundary', () => {
  const obj = sky.parseKpRows([{ time_tag: '2026-11-21T03:00:00', Kp: 0.33 }, { time_tag: '2026-11-21T00:00:00', Kp: 2.67 }, { time_tag: 'bad', Kp: 1 }, { time_tag: '2026-11-21T06:00:00', Kp: 12 }]);
  assert.deepEqual(obj, [{ time: '2026-11-21T00:00:00Z', kp: 2.67 }, { time: '2026-11-21T03:00:00Z', kp: 0.33 }]);
  const legacy = sky.parseKpRows([['time_tag', 'Kp', 'a_running', 'station_count'], ['2024-05-10 21:00:00.000', '9.00', '400', '8']]);
  assert.deepEqual(legacy, [{ time: '2024-05-10T21:00:00Z', kp: 9 }]);
  assert.throws(() => sky.parseKpRows({}), TypeError);
  assert.deepEqual([0, 4.67, 5, 6, 7, 8, 9].map(sky.kpToGScale), ['G0', 'G0', 'G1', 'G2', 'G3', 'G4', 'G5']);
  assert.equal(sky.auroraBoundaryLatitude(0), 66.5);
  assert.ok(Math.abs(sky.auroraBoundaryLatitude(9) - 48.14) < 0.01);
  assert.throws(() => sky.auroraBoundaryLatitude(10), RangeError);
});

test('aurora visibility: Tromso, Berlin, Madrid, southern hemisphere; dipole roundtrip', () => {
  assert.equal(sky.auroraVisibility(69.65, 18.96, 3).likelihood, 'overhead');
  assert.equal(sky.auroraVisibility(52.52, 13.405, 2).likelihood, 'unlikely');
  assert.notEqual(sky.auroraVisibility(52.52, 13.405, 9).likelihood, 'unlikely', 'May-2024-class storm reaches Berlin');
  assert.equal(sky.auroraVisibility(40.42, -3.7, 5).likelihood, 'unlikely');
  const hob = sky.auroraVisibility(-42.88, 147.33, 6.5);
  assert.equal(hob.hemisphere, 'south');
  assert.equal(hob.gScale, 'G2');
  assert.notEqual(hob.likelihood, 'unlikely', 'Tasmania sees aurora australis at upper G2 (Kp 6.5)');
  for (const [lat, lng] of [[52.52, 13.4], [-33.9, 151.2], [64.1, -21.9]]) {
    const g = sky.geomagneticCoordinates(lat, lng);
    const back = sky.geomagneticToGeographic(g.geomagLat, g.geomagLng);
    assert.ok(Math.abs(back.lat - lat) < 0.01 && Math.abs(back.lng - lng) < 0.01, JSON.stringify(back));
  }
  const oval = sky.auroraOval(5, { steps: 24 });
  assert.equal(oval.north.length, 25);
  for (const [lat, lng] of oval.north) assert.ok(Math.abs(sky.geomagneticCoordinates(lat, lng).geomagLat - oval.boundaryGeomagLatDeg) < 0.01);
});

// ---------------- live adapters (mocked; no network) ----------------
const mockFetch = (routes, calls = []) => async (url, init) => {
  calls.push({ url, init });
  const body = routes[url];
  if (body === undefined) return new Response('nope', { status: 404 });
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
};

test('allow-list: only https on celestrak.org / services.swpc.noaa.gov', async () => {
  assert.equal(sky.assertAllowedUrl('https://celestrak.org/NORAD/elements/gp.php?GROUP=stations&FORMAT=json'), 'https://celestrak.org/NORAD/elements/gp.php?GROUP=stations&FORMAT=json');
  for (const bad of ['http://celestrak.org/x', 'https://evil.example/x', 'https://celestrak.org.evil.example/x', 'https://user:pw@celestrak.org/x', 'https://celestrak.org:8443/x', 'file:///etc/passwd', 'not a url', 'https://169.254.169.254/latest']) {
    assert.throws(() => sky.assertAllowedUrl(bad), /blocked/, bad);
  }
  await assert.rejects(sky.fetchJson('https://example.com/', { fetchImpl: async () => { throw new Error('must not be called'); } }), /blocked/);
  await assert.rejects(sky.fetchCelesTrakGP('../../etc', { fetchImpl: mockFetch({}) }), RangeError);
});

test('live CelesTrak + SWPC adapters (mocked) feed SkyTelemetry', async () => {
  const fresh = { ...omm(25544), EPOCH: '2026-11-28T10:00:00.000000', MEAN_ANOMALY: 12.3 };
  const calls = [];
  const fetchImpl = mockFetch({
    'https://celestrak.org/NORAD/elements/gp.php?GROUP=stations&FORMAT=json': [fresh, { OBJECT_NAME: 'BROKEN', NORAD_CAT_ID: 1 }],
    'https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json': [{ time_tag: '2026-11-28T06:00:00', Kp: 4.0 }, { time_tag: '2026-11-28T09:00:00', Kp: 6.33 }],
    'https://services.swpc.noaa.gov/products/summary/solar-wind-speed.json': [{ proton_speed: 650, time_tag: '2026-11-28T11:25:00Z' }],
    'https://services.swpc.noaa.gov/products/summary/solar-wind-mag-field.json': [{ bt: 12, bz_gsm: -9, time_tag: '2026-11-28T11:25:00Z' }],
  }, calls);
  const rows = await sky.fetchCelesTrakGP('stations', { fetchImpl });
  assert.equal(rows.length, 1, 'invalid records are dropped');
  const t = new sky.SkyTelemetry({ fetchImpl });
  const r = await t.refreshFromCelesTrak('stations');
  assert.equal(r.updated, 1);
  assert.equal(t.getSatellite(25544).omm.MEAN_ANOMALY, 12.3);
  assert.equal((await t.refreshFromCelesTrak('stations')).cached, true, 'CelesTrak group cached >= 2 h');
  const sw = await t.spaceWeather({ live: true, lat: 52.52, lng: 13.405 });
  assert.equal(sw.source, 'live');
  assert.equal(sw.kp.value, 6.33);
  assert.equal(sw.kp.gScale, 'G2');
  assert.equal(sw.solarWind.speedKms, 650);
  assert.equal(sw.solarWind.bzNt, -9);
  assert.ok(sw.aurora);
  for (const c of calls) { assert.equal(c.init.redirect, 'error'); assert.ok(sky.ALLOWED_HOSTS.includes(new URL(c.url).hostname)); }
});

test('SkyTelemetry: resolve, list, overhead, seed space weather', async () => {
  const t = new sky.SkyTelemetry();
  assert.equal(t.resolve('iss').noradId, 25544);
  assert.equal(t.resolve('25544').noradId, 25544);
  assert.equal(t.resolve('hubble').noradId, 20580);
  assert.equal(t.resolve('tianhe').noradId, 48274);
  assert.throws(() => t.resolve('no-such-sat'), /unknown satellite/);
  assert.equal(t.listSatellites({ group: 'starlink' }).length, 8);
  assert.throws(() => t.listSatellites({ group: 'nope' }), RangeError);
  const o = t.overhead(52.52, 13.405, { timestamp: '2026-11-28T13:42:30Z', minElevationDeg: 0 });
  assert.ok(o.satellites.some((s) => s.noradId === 25544), 'ISS overhead at TCA');
  for (let i = 1; i < o.satellites.length; i++) assert.ok(o.satellites[i - 1].elevationDeg >= o.satellites[i].elevationDeg);
  const sw = await t.spaceWeather({ lat: 69.65, lng: 18.96 });
  assert.equal(sw.source, 'seed');
  assert.equal(sw.kp.value, seed.spaceWeather.kp.value);
  assert.ok(['overhead', 'polar-cap', 'horizon', 'unlikely'].includes(sw.aurora.likelihood));
  assert.equal(t.addTLE(`MY SAT\n${ISS_L1.replace('25544U', '99999U').slice(0, 68)}${tleSum(ISS_L1.replace('25544U', '99999U'))}\n${ISS_L2.replace(' 25544 ', ' 99999 ').slice(0, 68)}${tleSum(ISS_L2.replace(' 25544 ', ' 99999 '))}`), 1);
  assert.equal(t.resolve(99999).group, 'custom');
});

function tleSum(line) { let s = 0; for (const ch of line.slice(0, 68)) { if (ch >= '0' && ch <= '9') s += +ch; else if (ch === '-') s += 1; } return s % 10; }

// ---------------- HTTP ----------------
async function withServer(opts, fn) {
  const server = createServer(createApp(opts));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await fn(base); } finally { server.close(); }
}

test('HTTP: health, OpenAPI 3.1.0, all /v1 routes, ETag 304, errors', async () => {
  await withServer({}, async (base) => {
    const j = async (p, init) => { const r = await fetch(base + p, init); return { r, b: r.status === 304 ? null : await r.json() }; };
    let { r, b } = await j('/health');
    assert.equal(r.status, 200); assert.equal(b.status, 'ok'); assert.ok(b.satellites >= 40);
    ({ b } = await j('/openapi.json'));
    assert.equal(b.openapi, '3.1.0');
    for (const p of ['/health', '/openapi.json', '/v1/ephemeris', '/v1/satellites', '/v1/satellites/overhead', '/v1/space-weather', '/v1/sources']) assert.ok(b.paths[p], p);
    ({ r, b } = await j(`/v1/ephemeris?lat=52.52&lng=13.405&t=${T}`));
    assert.equal(r.status, 200); assert.equal(b.sun.sunrise, '2026-11-28T06:49:50Z');
    const etag = r.headers.get('etag');
    assert.ok(etag);
    assert.equal(r.headers.get('access-control-allow-origin'), '*');
    ({ r } = await j(`/v1/ephemeris?lat=52.52&lng=13.405&t=${T}`, { headers: { 'if-none-match': etag } }));
    assert.equal(r.status, 304);
    ({ r, b } = await j('/v1/satellites?group=weather'));
    assert.equal(r.status, 200); assert.equal(b.count, 16);
    ({ r, b } = await j(`/v1/satellites?id=25544&lat=52.52&lng=13.405&passes=1&t=${T}`));
    assert.equal(r.status, 200); assert.equal(b.noradId, 25544); assert.ok(b.position.altitudeKm > 400); assert.ok(b.passes.length >= 3); assert.ok('look' in b);
    ({ r, b } = await j(`/v1/satellites/overhead?lat=52.52&lng=13.405&t=2026-11-28T13:42:30Z&minElevation=10`));
    assert.equal(r.status, 200); assert.ok(b.satellites.find((s) => s.noradId === 25544));
    ({ r, b } = await j('/v1/space-weather?lat=69.65&lng=18.96&oval=1'));
    assert.equal(r.status, 200); assert.equal(b.source, 'seed'); assert.ok(b.aurora); assert.ok(b.oval.north.length > 10);
    ({ r, b } = await j('/v1/sources'));
    assert.equal(r.status, 200); assert.ok(b.sources.length >= 3);
    ({ r, b } = await j('/v1/ephemeris?lat=999&lng=0')); assert.equal(r.status, 400); assert.match(b.error, /lat/);
    ({ r } = await j('/v1/ephemeris?lng=0')); assert.equal(r.status, 400);
    ({ r } = await j('/v1/satellites?id=does-not-exist')); assert.equal(r.status, 404);
    ({ r } = await j('/v1/nope')); assert.equal(r.status, 404);
    ({ r } = await j('/v1/sources', { method: 'POST' })); assert.equal(r.status, 405);
  });
});

test('HTTP: rate limiter returns 429 and groups IPv6 by /64', async () => {
  assert.equal(RateLimiter.key('2001:db8:abcd:12:1::1'), '2001:0db8:abcd:0012::/64');
  assert.equal(RateLimiter.key('2001:db8:abcd:12:ffff::9'), RateLimiter.key('2001:db8:abcd:12::1'));
  assert.equal(RateLimiter.key('::ffff:10.0.0.1'), '10.0.0.1');
  await withServer({ limiter: new RateLimiter({ limit: 2, windowMs: 60000 }) }, async (base) => {
    assert.equal((await fetch(base + '/health')).status, 200);
    assert.equal((await fetch(base + '/health')).status, 200);
    const r = await fetch(base + '/health');
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers.get('retry-after')) > 0);
  });
  assert.equal(OPENAPI.openapi, '3.1.0');
});

// ---------------- MCP ----------------
test('MCP handler: initialize, tools/list, all four tools, errors', async () => {
  const h = createHandler();
  const init = await h({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  assert.equal(init.result.protocolVersion, '2024-11-05', 'a revision the client asks for and we speak is echoed');
  for (const v of PROTOCOL_VERSIONS) assert.equal((await h({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: v } })).result.protocolVersion, v);
  assert.equal((await h({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } })).result.protocolVersion, PROTOCOL_VERSION, 'unknown revision: offer our newest');
  assert.equal(init.result.serverInfo.name, 'open-sky-telemetry');
  const list = await h({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(list.result.tools.map((t) => t.name).sort(), ['find_satellites_overhead', 'get_space_weather_aurora', 'get_sun_moon_ephemeris', 'list_tracked_satellites']);
  assert.equal(TOOLS.length, 4);
  const call = async (name, args) => JSON.parse((await h({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name, arguments: args } })).result.content[0].text);
  assert.equal((await call('get_sun_moon_ephemeris', { lat: 52.52, lng: 13.405, timestamp: T })).sun.sunset, '2026-11-28T14:58:23Z');
  assert.ok((await call('find_satellites_overhead', { lat: 52.52, lng: 13.405, timestamp: '2026-11-28T13:42:30Z' })).satellites.length >= 1);
  assert.ok((await call('find_satellites_overhead', { lat: 52.52, lng: 13.405, timestamp: T, satellite: 'ISS' })).passes.length >= 3);
  assert.ok((await call('get_space_weather_aurora', { lat: 69.65, lng: 18.96 })).aurora);
  const listed = await call('list_tracked_satellites', { group: 'stations' });
  assert.equal(listed.count, 9);
  assert.equal(listed.satellites.length, 9);
  assert.equal(listed.isLive, false);
  assert.ok(TOOLS.every((t) => t.annotations.readOnlyHint === true));
  assert.equal((await h({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'list_tracked_satellites', arguments: 'nonsense' } })).result.isError, undefined, 'non-object arguments are treated as none');
  const bad = await h({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_sun_moon_ephemeris', arguments: { lat: 200, lng: 0 } } });
  assert.equal(bad.result.isError, true);
  assert.equal((await h({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'nope' } })).error.code, -32602);
  assert.equal((await h({ jsonrpc: '2.0', id: 6, method: 'nope' })).error.code, -32601);
  assert.equal(await h({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal((await h({ id: 7 })).error.code, -32600);
});

test('MCP stdio + CLI end-to-end (child processes)', async () => {
  const child = spawn(process.execPath, [join(ROOT, 'src/cli.mjs'), 'mcp'], { stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = '';
  const lines = [];
  child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
  child.stdin.write('this is not json\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
  const until = Date.now() + 10000;
  while (lines.length < 3 && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
  child.kill();
  assert.equal(lines.find((l) => l.id === 1).result.protocolVersion, PROTOCOL_VERSION);
  assert.equal(lines.find((l) => l.id === null).error.code, -32700);
  assert.equal(lines.find((l) => l.id === 2).result.tools.length, 4);

  const run = (...a) => spawnSync(process.execPath, [join(ROOT, 'src/cli.mjs'), ...a], { encoding: 'utf8' });
  const e = run('ephemeris', '--lat', '52.52', '--lng', '13.405', '--time', T, '--json');
  assert.equal(e.status, 0, e.stderr);
  assert.equal(JSON.parse(e.stdout).sun.sunrise, '2026-11-28T06:49:50Z');
  const p = run('passes', 'ISS', '--lat', '52.52', '--lng', '13.405', '--time', T);
  assert.equal(p.status, 0, p.stderr);
  assert.match(p.stdout, /max \d+\.\d°/);
  const sw = run('space-weather', '--json');
  assert.equal(JSON.parse(sw.stdout).source, 'seed');
  const bad = run('ephemeris', '--lat', 'x', '--lng', '0');
  assert.equal(bad.status, 2);
  assert.match(run('--help').stdout, /Usage/);
});

test('remediation regressions: live refresh across SDK/REST/MCP/CLI, CLI coords & boolean flags, HTTP 400 & ETag', async () => {
  // 1. Docs .nojekyll & workflow_dispatch-only workflows
  assert.ok(existsSync(join(ROOT, 'docs/.nojekyll')), 'docs/.nojekyll must exist');
  for (const wf of ['.github/workflows/ci.yml', '.github/workflows/pages.yml']) {
    const yml = readFileSync(join(ROOT, wf), 'utf8');
    assert.match(yml, /workflow_dispatch:/);
    assert.doesNotMatch(yml, /\bpush:|\bpull_request:/);
  }

  // 2. SDK live: true with 2-hour element cache + graceful seed fallback
  const fresh = { ...omm(25544), EPOCH: '2026-11-28T11:30:00.000000', MEAN_ANOMALY: 77.7 };
  let gpHits = 0;
  const okSky = new sky.SkyTelemetry({
    fetchImpl: async (url) => {
      if (/GROUP=stations/.test(url)) gpHits++;
      const id = /CATNR=(\d+)/.exec(url);
      return new Response(JSON.stringify(id ? [omm(Number(id[1]))] : [fresh]), { status: 200 });
    },
  });
  assert.equal(okSky.cacheMs, 2 * 60 * 60 * 1000, 'CelesTrak asks for at most one fetch per group every two hours');
  const satsLive = await okSky.listSatellites({ group: 'stations', live: true });
  assert.equal(satsLive.isLive, true);
  assert.equal(satsLive.fallback, false);
  assert.equal(gpHits, 1);
  const posLive = await okSky.position('ISS', T, { live: true });
  assert.equal(posLive.isLive, true);
  assert.equal(posLive.fallback, false);
  assert.equal(gpHits, 1, 'the element cache prevents a second CelesTrak fetch');
  const overLive = await okSky.overhead(52.52, 13.405, { timestamp: T, live: true });
  assert.equal(overLive.isLive, true);
  assert.equal(overLive.fallback, false);
  const passesLive = await okSky.nextPasses('ISS', 52.52, 13.405, { start: T, hours: 12, live: true });
  assert.equal(passesLive.isLive, true);
  assert.equal(passesLive.fallback, false);
  assert.ok(passesLive.length >= 1);

  const failSky = new sky.SkyTelemetry({
    fetchImpl: async () => { throw new Error('network down'); },
  });
  const fbOver = await failSky.overhead(52.52, 13.405, { timestamp: T, live: true });
  assert.equal(fbOver.isLive, false);
  assert.equal(fbOver.fallback, true);
  assert.match(fbOver.liveError, /network down/);
  const fbSw = await failSky.spaceWeather({ lat: 52.52, lng: 13.405, live: true });
  assert.equal(fbSw.source, 'seed');
  assert.equal(fbSw.isLive, false);
  assert.equal(fbSw.fallback, true);

  // 3. REST: ?live=1, HTTP 400 on invalid limit / partial lat, whole-second default ETag 304 on overhead
  await withServer({ sky: okSky, now: () => Math.floor(Date.parse(T) / 1000) * 1000 }, async (base) => {
    const rSat = await fetch(`${base}/v1/satellites?group=stations&live=1`);
    assert.equal(rSat.status, 200);
    const bSat = await rSat.json();
    assert.equal(bSat.isLive, true);
    assert.equal(bSat.fallback, false);

    const rOver = await fetch(`${base}/v1/satellites/overhead?lat=52.52&lng=13.405`);
    assert.equal(rOver.status, 200);
    const etag = rOver.headers.get('etag');
    assert.ok(etag);
    const rOver304 = await fetch(`${base}/v1/satellites/overhead?lat=52.52&lng=13.405`, { headers: { 'if-none-match': etag } });
    assert.equal(rOver304.status, 304);

    assert.equal((await fetch(`${base}/v1/satellites?limit=abc`)).status, 400);
    assert.equal((await fetch(`${base}/v1/satellites/overhead?lat=52.52&lng=13.405&limit=abc`)).status, 400);
    assert.equal((await fetch(`${base}/v1/space-weather?lat=52.52`)).status, 400);
    assert.equal((await fetch(`${base}/v1/space-weather?lng=13.405`)).status, 400);
    assert.equal((await fetch(`${base}/v1/satellites?id=25544&lat=52.52`)).status, 400);
  });

  // 4. MCP: live: true on list_tracked_satellites and find_satellites_overhead
  const h = createHandler({ sky: okSky });
  const call = async (name, args) => JSON.parse((await h({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: args } })).result.content[0].text);
  const mcpList = await call('list_tracked_satellites', { group: 'stations', live: true });
  assert.equal(mcpList.isLive, true);
  assert.equal(mcpList.fallback, false);
  assert.ok(Array.isArray(mcpList.satellites));
  const mcpOver = await call('find_satellites_overhead', { lat: 52.52, lng: 13.405, timestamp: T, live: true });
  assert.equal(mcpOver.isLive, true);
  const mcpPass = await call('find_satellites_overhead', { lat: 52.52, lng: 13.405, timestamp: T, satellite: 'ISS', live: true });
  assert.equal(mcpPass.isLive, true);
  assert.ok(Array.isArray(mcpPass.passes));

  // 5. CLI: comma and space positional coords + boolean flags before positional args
  const run = (...a) => spawnSync(process.execPath, [join(ROOT, 'src/cli.mjs'), ...a], { encoding: 'utf8' });
  const eComma = run('ephemeris', '48.14,11.58', '--time', T, '--json');
  assert.equal(eComma.status, 0, eComma.stderr);
  const eSpace = run('ephemeris', '48.14', '11.58', '--time', T, '--json');
  assert.equal(eSpace.status, 0, eSpace.stderr);
  assert.deepEqual(JSON.parse(eComma.stdout), JSON.parse(eSpace.stdout));

  const oComma = run('overhead', '48.14,11.58', '--time', T, '--json');
  assert.equal(oComma.status, 0, oComma.stderr);
  const oSpace = run('overhead', '48.14', '11.58', '--time', T, '--json');
  assert.equal(oSpace.status, 0, oSpace.stderr);
  assert.equal(JSON.parse(oComma.stdout).count, JSON.parse(oSpace.stdout).count);

  const pComma = run('passes', 'ISS', '48.14,11.58', '--time', T, '--json');
  assert.equal(pComma.status, 0, pComma.stderr);
  const pSpace = run('passes', 'ISS', '48.14', '11.58', '--time', T, '--json');
  assert.equal(pSpace.status, 0, pSpace.stderr);
  assert.equal(JSON.parse(pComma.stdout).count, JSON.parse(pSpace.stdout).count);

  const posJsonFirst = run('position', '--json', 'ISS', '--time', T);
  assert.equal(posJsonFirst.status, 0, posJsonFirst.stderr);
  assert.equal(JSON.parse(posJsonFirst.stdout).noradId, 25544);
});

// ---------------- hardening ----------------
test('timestamps outside the Date range are rejected before any computation', () => {
  for (const t of ['10000000000000000000000', '1'.repeat(400), 8.64e15 + 2, -1e300]) {
    assert.throws(() => sky.toMillis(t), RangeError, String(t).slice(0, 20));
    assert.throws(() => new sky.SkyTelemetry().nextPasses(25544, 48, 11, { start: t }), RangeError);
  }
});

test('upstream names lose control characters and are capped', () => {
  const el = sky.normalizeElements({ ...omm(25544), OBJECT_NAME: `\u001b[31mISS\u0007\u202e\n(ZARYA)${'x'.repeat(500)}`, OBJECT_ID: '1998-067A\u001b' });
  assert.match(el.name, /^\[31mISS\(ZARYA\)x+$/);
  assert.equal(el.name.length, 64);
  assert.equal(el.intlDesignator, '1998-067A');
});

test('fetchJson stops reading an oversized body and never follows redirects', async () => {
  let pulled = 0, init;
  const endless = async (_url, i) => {
    init = i;
    return new Response(new ReadableStream({ pull(c) { pulled++; c.enqueue(new Uint8Array(1024)); } }), { status: 200 });
  };
  await assert.rejects(sky.fetchJson('https://celestrak.org/x', { fetchImpl: endless, maxBytes: 10_000 }), /too large/);
  assert.ok(pulled < 20, `pulled ${pulled} chunks`);
  assert.equal(init.redirect, 'error');
});

test('live refresh: concurrent callers share one upstream request, failures are not hammered', async () => {
  let hits = 0;
  const ok = new sky.SkyTelemetry({ fetchImpl: async () => { hits++; return new Response(JSON.stringify([omm(25544)]), { status: 200 }); } });
  const metas = await Promise.all(Array.from({ length: 20 }, () => ok.ensureLive('stations')));
  assert.ok(metas.every((m) => m.isLive));
  assert.equal(hits, 1);

  let fails = 0;
  const down = new sky.SkyTelemetry({ fetchImpl: async () => { fails++; throw new Error('network down'); } });
  for (let i = 0; i < 10; i++) assert.equal((await down.ensureLive('stations')).fallback, true);
  assert.equal(fails, 1);
});

test('rate limiter: pass windows cost more, tracked clients are bounded', async () => {
  const limiter = new RateLimiter({ limit: 5, maxKeys: 100 });
  for (let i = 0; i < 1000; i++) limiter.take(`10.0.${i >> 8}.${i & 255}`);
  assert.ok(limiter.hits.size <= 100);
  await withServer({ limiter: new RateLimiter({ limit: 12 }) }, async (base) => {
    const url = `${base}/v1/satellites?id=25544&lat=48&lng=11&passes=1&hours=240`;
    assert.equal((await fetch(url)).status, 200);
    assert.equal((await fetch(url)).status, 429);
  });
});

test('workflows pin every action to a commit', () => {
  for (const wf of ['ci.yml', 'pages.yml']) {
    const uses = readFileSync(join(ROOT, '.github/workflows', wf), 'utf8').match(/uses: .*/g);
    for (const u of uses) assert.match(u, /@[0-9a-f]{40}( |$)/, u);
  }
});

// ---------------- consistency across surfaces ----------------
/** Fake CelesTrak: answers every group and every CATNR with the seed's own records, and logs the URLs. */
const fakeCelesTrak = (log, { fail } = {}) => async (url) => {
  log.push(url);
  if (fail && fail.test(url)) throw new Error('network down');
  const id = /CATNR=(\d+)/.exec(url);
  const rows = id ? [omm(Number(id[1]))] : seed.satellites.map((x) => x.omm);
  return new Response(JSON.stringify(rows), { status: 200 });
};

test('live refresh fetches the group that is asked for, not just the stations', async () => {
  const log = [];
  const t = new sky.SkyTelemetry({ fetchImpl: fakeCelesTrak(log) });
  const noaa = await t.position('NOAA 20', T, { live: true });
  assert.equal(noaa.isLive, true);
  assert.deepEqual(log.map((u) => /GROUP=(\w+)/.exec(u)?.[1]), ['weather'], 'a weather satellite refreshes the weather group');

  log.length = 0;
  const hubble = await t.nextPasses('hubble', 52.52, 13.405, { start: T, hours: 6, live: true });
  assert.equal(hubble.isLive, true);
  assert.deepEqual(log.map((u) => /GROUP=(\w+)/.exec(u)?.[1]), ['visual', 'science']);

  log.length = 0;
  const sl = await t.listSatellites({ group: 'starlink', live: true });
  assert.equal(sl.isLive, true);
  assert.equal(log.length, 8, 'the Starlink sample is fetched one object at a time');
  assert.ok(log.every((u) => /CATNR=\d+&FORMAT=json$/.test(u)), 'never the whole Starlink group');

  log.length = 0;
  const all = await t.overhead(52.52, 13.405, { timestamp: T, live: true });
  assert.equal(all.isLive, true);
  assert.deepEqual(log.map((u) => /GROUP=(\w+)/.exec(u)?.[1]), ['stations'], 'everything else is already cached');
});

test('live refresh: a partial outage is reported as fallback and stops at the first failure', async () => {
  const log = [];
  const t = new sky.SkyTelemetry({ fetchImpl: fakeCelesTrak(log, { fail: /GROUP=visual/ }) });
  const r = await t.overhead(52.52, 13.405, { timestamp: T, live: true });
  assert.equal(r.isLive, false);
  assert.equal(r.fallback, true);
  assert.match(r.liveError, /network down/);
  assert.deepEqual(log.map((u) => /GROUP=(\w+)/.exec(u)?.[1]), ['stations', 'visual']);
  assert.equal((await t.overhead(52.52, 13.405, { timestamp: T, group: 'stations', live: true })).isLive, true, 'the part that worked is live');

  const own = new sky.SkyTelemetry({ fetchImpl: fakeCelesTrak([]) });
  own.addTLE(`MY SAT\n${ISS_L1.replace('25544U', '99001U').slice(0, 68)}\n${ISS_L2.replace('25544 ', '99001 ').slice(0, 68)}`, 'mine');
  const mine = await own.listSatellites({ group: 'mine', live: true });
  assert.equal(mine.length, 1);
  assert.equal(mine.isLive, false, 'hand-loaded elements have no upstream');
  assert.equal(mine.fallback, false);
});

test('refreshFromCelesTrak: `as` files unknown objects under that group', async () => {
  const t = new sky.SkyTelemetry({ seed: { ...seed, satellites: seed.satellites.filter((x) => x.group === 'stations') }, fetchImpl: fakeCelesTrak([]) });
  assert.equal((await t.refreshFromCelesTrak('weather')).updated, 9, 'without `as`, only known satellites are updated');
  assert.equal((await t.refreshFromCelesTrak('gnss', { as: 'gnss' })).updated, seed.satellites.length);
  assert.equal(t.listSatellites({ group: 'gnss', limit: 500 }).length, seed.satellites.length - 9);
  await assert.rejects(t.refreshFromCelesTrak('nope'), RangeError);
});

test('geostationary satellites respect the minimum elevation', () => {
  const t = new sky.SkyTelemetry();
  const el = t.look('METEOSAT-11', 52.52, 13.405, { timestamp: T }).elevationDeg;
  assert.ok(el > 25 && el < 35);
  const [p] = t.nextPasses('METEOSAT-11', 52.52, 13.405, { start: T, hours: 24, minElevationDeg: 10 });
  assert.equal(p.continuous, true);
  assert.equal(p.durationSec, 86400);
  assert.equal(typeof p.tcaRangeKm, 'number');
  assert.equal(typeof p.sunlit, 'boolean');
  assert.equal(t.nextPasses('METEOSAT-11', 52.52, 13.405, { start: T, hours: 24, minElevationDeg: 40 }).length, 0);
  assert.equal(t.nextPasses('GOES 19', 52.52, 13.405, { start: T, hours: 24 }).length, 0, 'below the horizon from Berlin');
});

test('world catalogue: bundled, selectable and a superset of the curated stations', () => {
  const w = sky.loadWorldSatellites();
  assert.equal(w.count, w.satellites.length);
  assert.ok(w.count > 400);
  const t = new sky.SkyTelemetry({ catalog: 'world' });
  assert.equal(t.sats.size, w.count);
  assert.equal(t.health().catalog, 'world');
  assert.equal(t.resolve('iss').noradId, 25544);
  assert.ok(t.listSatellites({ group: 'gnss', limit: 500 }).length > 100);
  assert.equal(new sky.SkyTelemetry().health().catalog, 'seed');
  assert.throws(() => new sky.SkyTelemetry({ catalog: 'galaxy' }), RangeError);
  assert.deepEqual(readFileSync(join(ROOT, 'data/satellites-world.json.gz')), readFileSync(join(ROOT, 'python/shadojus_sky_telemetry/data/satellites-world.json.gz')));
});

test('CLI: the JSON shape does not depend on --live', () => {
  const run = (...a) => spawnSync(process.execPath, [join(ROOT, 'src/cli.mjs'), ...a], { encoding: 'utf8' });
  const sats = JSON.parse(run('satellites', '--group', 'weather', '--json').stdout);
  assert.deepEqual(Object.keys(sats), ['count', 'isLive', 'fallback', 'satellites']);
  assert.equal(sats.count, 16);
  const passes = JSON.parse(run('passes', 'ISS', '52.52,13.405', '--time', T, '--json').stdout);
  assert.deepEqual(Object.keys(passes), ['satellite', 'noradId', 'lat', 'lng', 'count', 'isLive', 'fallback', 'passes']);
  assert.equal(passes.count, passes.passes.length);
  const world = JSON.parse(run('satellites', '--catalog', 'world', '--group', 'gnss', '--json').stdout);
  assert.ok(world.count > 100);
  assert.equal(run('satellites', '--catalog', 'galaxy').status, 2);
  assert.match(run('passes', 'METEOSAT-11', '52.52,13.405', '--time', T).stdout, /geostationary/);
  assert.deepEqual(JSON.parse(run('passes', 'ISS', '--lat', '52.52', '--lon', '13.405', '--time', T, '--json').stdout), passes, '--lon is accepted like --lng');
});

test('HTTP: conditional requests, uncached errors, pass elevation and a complete OpenAPI document', async () => {
  await withServer({ now: () => Date.parse(T) }, async (base) => {
    const first = await fetch(`${base}/v1/ephemeris?lat=52.52&lng=13.405`);
    const etag = first.headers.get('etag');
    assert.equal(first.headers.get('cache-control'), 'public, max-age=30');
    for (const inm of [etag, `W/${etag}`, `"other", ${etag}`, '*']) {
      assert.equal((await fetch(`${base}/v1/ephemeris?lat=52.52&lng=13.405`, { headers: { 'if-none-match': inm } })).status, 304, inm);
    }
    assert.equal((await fetch(`${base}/v1/ephemeris?lat=52.52&lng=13.405`, { headers: { 'if-none-match': '"other"' } })).status, 200);
    for (const bad of ['/v1/ephemeris?lat=999&lng=0', '/v1/satellites?id=nope', '/nope']) {
      const r = await fetch(base + bad);
      assert.ok(r.status >= 400);
      assert.equal(r.headers.get('cache-control'), 'no-store', bad);
      assert.equal(r.headers.get('etag'), null, bad);
    }
    const low = await (await fetch(`${base}/v1/satellites?id=25544&lat=52.52&lng=13.405&passes=1&minElevation=0`)).json();
    const high = await (await fetch(`${base}/v1/satellites?id=25544&lat=52.52&lng=13.405&passes=1&minElevation=40`)).json();
    assert.ok(low.passes.length > high.passes.length);
    assert.ok(high.passes.every((p) => p.maxElevationDeg >= 40));
    assert.equal((await fetch(`${base}/v1/satellites?id=25544&lat=52.52&lng=13.405&passes=1&minElevation=x`)).status, 400);
  });
  const refs = JSON.stringify(OPENAPI).match(/#\/components\/(schemas|responses)\/\w+/g);
  for (const r of refs) { const [, , kind, name] = r.split('/'); assert.ok(OPENAPI.components[kind][name], r); }
  for (const [path, item] of Object.entries(OPENAPI.paths)) {
    if (path.startsWith('/v1/') && path !== '/v1/sources') assert.doesNotMatch(JSON.stringify(item.get.responses[200]), /"schema":\{"type":"object"\}/, `${path} describes its response`);
  }
});

test('one version everywhere', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(sky.VERSION, pkg.version);
  assert.equal(OPENAPI.info.version, pkg.version);
  assert.match(readFileSync(join(ROOT, 'python/pyproject.toml'), 'utf8'), new RegExp(`^version = "${pkg.version}"$`, 'm'));
  assert.match(readFileSync(join(ROOT, 'python/shadojus_sky_telemetry/client.py'), 'utf8'), new RegExp(`^VERSION = "${pkg.version}"$`, 'm'));
});

test('spaceweather parsers handle malformed time_tag and explicit timezone offsets', () => {
  assert.deepEqual(sky.parseSolarWindSummary({ time_tag: 'not-a-date', proton_speed: 450 }, null), {
    time: null, speedKms: 450, btNt: null, bzNt: null,
  });
  assert.equal(sky.parseSolarWindSummary({ time_tag: '2026-11-28T11:25:00+00:00', proton_speed: 450 }, null).time, '2026-11-28T11:25:00Z');
  assert.equal(sky.parseSolarWindSummary({ time_tag: '2026-11-28T13:25:00+02:00', proton_speed: 450 }, null).time, '2026-11-28T11:25:00Z');
  assert.deepEqual(sky.parseKpRows([{ time_tag: '2026-11-28T13:25:00+02:00', Kp: 3 }]), [{ time: '2026-11-28T11:25:00Z', kp: 3 }]);
});
