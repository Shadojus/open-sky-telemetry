#!/usr/bin/env node
// Rebuild data/seed.json from the live allow-listed upstreams and mirror the
// browser-safe core + seed into docs/ and python/. Zero dependencies.
//
//   node tools/build-data.mjs            # fetch CelesTrak + NOAA SWPC, write seed, sync mirrors
//   node tools/build-data.mjs --sync     # offline: only mirror existing seed/core into docs/ + python/
//   node tools/build-data.mjs --check    # offline: exit 1 if mirrors drift from data/ + src/
//   SKY_CACHE_DIR=/tmp/x node tools/build-data.mjs   # reuse <group>.json / kp.json etc. from a cache dir
import { readFileSync, writeFileSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Curated selection: NORAD id -> group. Real objects, all on CelesTrak GP. */
export const SELECTION = {
  stations: { source: 'stations', ids: [25544, 49044, 48274, 53239, 54216, 100882, 101457, 101512, 69049] },
  science: { source: 'visual', ids: [20580, 25994, 27424, 57800, 16908, 27386, 59588, 61047, 63772] },
  weather: { source: 'weather', ids: [43013, 54234, 37849, 40069, 44387, 57166, 59051, 38771, 43689, 65159, 43010, 41335, 60133, 51850, 41836, 40732] },
  starlink: { source: 'starlink', sample: 8 },
};

const UPSTREAM = {
  gp: (group) => `https://celestrak.org/NORAD/elements/gp.php?GROUP=${group}&FORMAT=json`,
  kp: 'https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json',
  windSpeed: 'https://services.swpc.noaa.gov/products/summary/solar-wind-speed.json',
  windMag: 'https://services.swpc.noaa.gov/products/summary/solar-wind-mag-field.json',
  rtswWind: 'https://services.swpc.noaa.gov/json/rtsw/rtsw_wind_1m.json',
};
const OMM_KEYS = ['OBJECT_NAME', 'OBJECT_ID', 'EPOCH', 'MEAN_MOTION', 'ECCENTRICITY', 'INCLINATION', 'RA_OF_ASC_NODE', 'ARG_OF_PERICENTER', 'MEAN_ANOMALY', 'EPHEMERIS_TYPE', 'CLASSIFICATION_TYPE', 'NORAD_CAT_ID', 'ELEMENT_SET_NO', 'REV_AT_EPOCH', 'BSTAR', 'MEAN_MOTION_DOT', 'MEAN_MOTION_DDOT'];

async function getJson(name, url) {
  const cache = process.env.SKY_CACHE_DIR;
  if (cache && existsSync(join(cache, `${name}.json`))) return JSON.parse(readFileSync(join(cache, `${name}.json`), 'utf8').replace(/^\uFEFF/, ''));
  const res = await fetch(url, { headers: { 'user-agent': 'open-sky-telemetry-build/1.0 (+https://github.com/shadojus/open-sky-telemetry)' }, signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.json();
}

export async function buildSeed() {
  const { normalizeElements, classifyOrbit } = await import('../src/orbit.mjs');
  const { parseKpRows, parseSolarWindSummary, auroraBoundaryLatitude, kpToGScale } = await import('../src/spaceweather.mjs');
  const satellites = [];
  for (const [group, sel] of Object.entries(SELECTION)) {
    const rows = await getJson(sel.source, UPSTREAM.gp(sel.source));
    let picked;
    if (sel.ids) {
      picked = sel.ids.map((id) => { const r = rows.find((o) => o.NORAD_CAT_ID === id); if (!r) throw new Error(`NORAD ${id} missing from ${sel.source}`); return r; });
    } else {
      const sorted = [...rows].sort((a, b) => a.NORAD_CAT_ID - b.NORAD_CAT_ID);
      picked = Array.from({ length: sel.sample }, (_, k) => sorted[Math.floor((k * sorted.length) / sel.sample)]);
    }
    for (const r of picked) {
      const omm = Object.fromEntries(OMM_KEYS.filter((k) => k in r).map((k) => [k, r[k]]));
      const el = normalizeElements(omm);
      satellites.push({ noradId: el.noradId, name: el.name, group, orbitClass: classifyOrbit(el), sourceId: 'celestrak-gp', omm });
    }
  }
  const kpRows = parseKpRows(await getJson('kp', UPSTREAM.kp));
  const latest = kpRows[kpRows.length - 1];
  let wind = parseSolarWindSummary(await getJson('windSpeed', UPSTREAM.windSpeed), await getJson('windMag', UPSTREAM.windMag));
  try {
    const rt = await getJson('rtswWind', UPSTREAM.rtswWind);
    const a = rt.find((r) => r.active && r.proton_density !== null) ?? rt[0];
    wind = { ...wind, densityPcm3: a?.proton_density ?? null, temperatureK: a?.proton_temperature ?? null };
  } catch { /* optional */ }
  return {
    generatedAt: new Date().toISOString(),
    note: 'Offline baseline snapshot. GP elements age quickly (re-run tools/build-data.mjs or use live mode); predictions are most accurate within a few days of each EPOCH.',
    satellites,
    spaceWeather: {
      sourceIds: ['noaa-swpc-kp', 'noaa-swpc-solar-wind'],
      kp: { time: latest.time, value: latest.kp, gScale: kpToGScale(latest.kp), auroraBoundaryGeomagLatDeg: auroraBoundaryLatitude(latest.kp) },
      kpSeries: kpRows.slice(-24),
      solarWind: wind,
    },
  };
}

const MIRRORS = [
  ['src/ephemeris.mjs', 'docs/lib/ephemeris.mjs'],
  ['src/orbit.mjs', 'docs/lib/orbit.mjs'],
  ['src/spaceweather.mjs', 'docs/lib/spaceweather.mjs'],
  ['data/seed.json', 'docs/data/seed.json'],
  ['data/seed.json', 'python/shadojus_sky_telemetry/data/seed.json'],
  ['data/SOURCES.json', 'python/shadojus_sky_telemetry/data/SOURCES.json'],
  ['data/satellites-world.json.gz', 'python/shadojus_sky_telemetry/data/satellites-world.json.gz'],
];

export function syncMirrors(check) {
  let drift = 0;
  for (const [from, to] of MIRRORS) {
    const src = readFileSync(join(ROOT, from));
    const dst = join(ROOT, to);
    if (existsSync(dst) && readFileSync(dst).equals(src)) continue;
    if (check) { console.error(`drift: ${to} differs from ${from}`); drift++; continue; }
    mkdirSync(dirname(dst), { recursive: true });
    writeFileSync(dst, src);
    console.log(`synced ${to}`);
  }
  return drift;
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; }
  catch { return false; }
})();

if (isMain) {
  const args = new Set(process.argv.slice(2));
  if (args.has('--check')) {
    process.exit(syncMirrors(true) ? 1 : 0);
  } else {
    if (!args.has('--sync')) {
      const seed = await buildSeed();
      writeFileSync(join(ROOT, 'data/seed.json'), JSON.stringify(seed, null, 1) + '\n');
      console.log(`seed.json: ${seed.satellites.length} satellites, Kp ${seed.spaceWeather.kp.value} @ ${seed.spaceWeather.kp.time}`);
    }
    syncMirrors(false);
  }
}
