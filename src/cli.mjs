#!/usr/bin/env node
// open-sky-telemetry CLI. Zero dependencies.
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { SkyTelemetry, VERSION, loadSources } from './index.mjs';

const HELP = `open-sky-telemetry ${VERSION}

Usage:
  open-sky-telemetry ephemeris (<lat>,<lng> | <lat> <lng> | --lat <deg> --lng <deg>) [--time <iso>]
  open-sky-telemetry satellites [--group stations|science|weather|starlink] [--q <text>] [--limit 100] [--live]
  open-sky-telemetry position <id|name> [--time <iso>] [--live]
  open-sky-telemetry overhead (<lat>,<lng> | <lat> <lng> | --lat <deg> --lng <deg>) [--time <iso>] [--min-elevation 10] [--group g] [--live]
  open-sky-telemetry passes <id|name> (<lat>,<lng> | <lat> <lng> | --lat <deg> --lng <deg>) [--hours 24] [--time <iso>] [--min-elevation 10] [--live]
  open-sky-telemetry space-weather [<lat>,<lng> | <lat> <lng> | --lat <deg> --lng <deg>] [--live]
  open-sky-telemetry sources
  open-sky-telemetry serve [--port 8787] [--host 127.0.0.1]
  open-sky-telemetry mcp            (or --mcp) MCP stdio server

Options: --json (machine output), --live (CelesTrak/SWPC live refresh), --help, --version`;

const BOOL_FLAGS = new Set(['json', 'live', 'help', 'version', 'mcp']);

export function parse(argv) {
  const pos = [], opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h') { opt.help = true; continue; }
    if (a === '-v') { opt.version = true; continue; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const k = eq >= 0 ? a.slice(2, eq) : a.slice(2);
      const v = eq >= 0 ? a.slice(eq + 1) : undefined;
      if (BOOL_FLAGS.has(k)) {
        opt[k] = v === undefined ? true : (v !== 'false' && v !== '0');
      } else if (v !== undefined) {
        opt[k] = v;
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        opt[k] = argv[++i];
      } else {
        opt[k] = true;
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, opt };
}

const n = (v, name) => {
  if (v === undefined || v === null || v === true || String(v).trim() === '') {
    throw new RangeError(`--${name} <number> is required`);
  }
  const x = Number(v);
  if (!Number.isFinite(x)) throw new RangeError(`--${name} <number> must be finite`);
  return x;
};

function parseCoords(opt, restPos, optional = false) {
  if (opt.lat !== undefined || opt.lng !== undefined) {
    return [n(opt.lat, 'lat'), n(opt.lng, 'lng')];
  }
  if (restPos.length >= 1 && String(restPos[0]).includes(',')) {
    const parts = String(restPos[0]).split(',').map((s) => s.trim());
    if (parts.length !== 2 || parts[0] === '' || parts[1] === '') {
      throw new RangeError('coordinates must be <lat>,<lng>');
    }
    return [n(parts[0], 'lat'), n(parts[1], 'lng')];
  }
  if (restPos.length >= 2) {
    return [n(restPos[0], 'lat'), n(restPos[1], 'lng')];
  }
  if (optional && restPos.length === 0) {
    return [undefined, undefined];
  }
  throw new RangeError('--lat <number> and --lng <number> (or <lat>,<lng> / <lat> <lng>) are required');
}

const out = (obj, json, pretty) => process.stdout.write((json || !pretty ? JSON.stringify(obj, null, 2) : pretty(obj)) + '\n');
const loc = (iso) => (iso ? iso.replace('T', ' ').replace(/\.\d+Z$|Z$/, ' UTC') : '—');

export async function main(argv = process.argv.slice(2)) {
  const { pos, opt } = parse(argv);
  const cmd = opt.mcp ? 'mcp' : pos[0];
  if (opt.version) return void console.log(VERSION);
  if (!cmd || opt.help || cmd === 'help') return void console.log(HELP);
  const json = Boolean(opt.json);
  const live = Boolean(opt.live);
  const sky = new SkyTelemetry();
  const t = opt.time;
  switch (cmd) {
    case 'ephemeris': {
      const [lat, lng] = parseCoords(opt, pos.slice(1));
      const e = sky.ephemeris(lat, lng, t);
      return out(e, json, (x) => [
        `Location ${x.lat}, ${x.lng} @ ${loc(x.timestamp)} — ${x.lightPhase}`,
        `Sun   alt ${x.sun.altitudeDeg.toFixed(2)}°  az ${x.sun.azimuthDeg.toFixed(2)}°`,
        `      rise ${loc(x.sun.sunrise)}  noon ${loc(x.sun.solarNoon)}  set ${loc(x.sun.sunset)}${x.sun.polar ? `  (${x.sun.polar})` : ''}`,
        `      civil ${loc(x.sun.civilDawn)} → ${loc(x.sun.civilDusk)}`,
        `      golden ${loc(x.sun.goldenHour.morning.start)}–${loc(x.sun.goldenHour.morning.end)} / ${loc(x.sun.goldenHour.evening.start)}–${loc(x.sun.goldenHour.evening.end)}`,
        `Moon  alt ${x.moon.altitudeDeg.toFixed(2)}°  az ${x.moon.azimuthDeg.toFixed(2)}°  ${x.moon.phaseName} ${(x.moon.illumination * 100).toFixed(1)}% (age ${x.moon.ageDays} d)`,
        `      rise ${loc(x.moon.moonrise)}  set ${loc(x.moon.moonset)}`,
      ].join('\n'));
    }
    case 'satellites': {
      const limit = opt.limit !== undefined ? n(opt.limit, 'limit') : 500;
      if (live) {
        const meta = await sky.ensureLive('stations');
        const list = sky.listSatellites({ group: opt.group, q: opt.q, limit });
        const payload = { count: list.length, ...meta, satellites: list };
        return out(payload, json, (x) => [
          `[${x.isLive ? 'live' : 'seed-fallback'}] ${x.count} satellite(s)`,
          ...x.satellites.map((s) => `${String(s.noradId).padStart(6)}  ${s.name.padEnd(24)} ${s.group.padEnd(9)} ${s.orbitClass}  ${s.perigeeKm}×${s.apogeeKm} km  i=${s.inclinationDeg}°`),
        ].join('\n'));
      }
      const l = sky.listSatellites({ group: opt.group, q: opt.q, limit });
      return out(l, json, (x) => x.map((s) => `${String(s.noradId).padStart(6)}  ${s.name.padEnd(24)} ${s.group.padEnd(9)} ${s.orbitClass}  ${s.perigeeKm}×${s.apogeeKm} km  i=${s.inclinationDeg}°`).join('\n'));
    }
    case 'position': {
      const p = await sky.position(pos[1], t, { live });
      return out(p, json, (x) => `${x.name}: ${x.lat}°, ${x.lng}°  alt ${x.altitudeKm} km  v ${x.velocityKms} km/s  ${x.sunlit ? 'sunlit' : 'eclipsed'}  (elements ${x.epochAgeDays} d old)${live ? ` [${x.isLive ? 'live' : 'seed-fallback'}]` : ''}`);
    }
    case 'overhead': {
      const [lat, lng] = parseCoords(opt, pos.slice(1));
      const minElevationDeg = opt['min-elevation'] !== undefined ? n(opt['min-elevation'], 'min-elevation') : 0;
      const limit = opt.limit !== undefined ? n(opt.limit, 'limit') : 25;
      const o = await sky.overhead(lat, lng, { timestamp: t, minElevationDeg, group: opt.group, limit, live });
      return out(o, json, (x) => [`${x.count} satellite(s) above ${x.minElevationDeg}° at ${loc(x.timestamp)}${live ? ` [${x.isLive ? 'live' : 'seed-fallback'}]` : ''}`, ...x.satellites.map((s) => `  ${s.name.padEnd(24)} el ${s.elevationDeg.toFixed(1).padStart(5)}°  az ${s.azimuthDeg.toFixed(1).padStart(5)}°  ${s.rangeKm.toFixed(0)} km  ${s.sunlit ? 'sunlit' : 'eclipsed'}`)].join('\n'));
    }
    case 'passes': {
      if (!pos[1]) throw new RangeError('satellite id or name is required');
      const [lat, lng] = parseCoords(opt, pos.slice(2));
      const hours = opt.hours !== undefined ? n(opt.hours, 'hours') : 24;
      const minElevationDeg = opt['min-elevation'] !== undefined ? n(opt['min-elevation'], 'min-elevation') : 10;
      if (live) {
        const meta = await sky.ensureLive('stations');
        const p = sky.nextPasses(pos[1], lat, lng, { start: t, hours, minElevationDeg });
        const payload = { satellite: sky.getSatellite(pos[1]).name, lat, lng, count: p.length, ...meta, passes: p };
        return out(payload, json, (x) => (x.passes.length ? x.passes.map((q) => `${loc(q.aos)} → ${loc(q.los)}  max ${q.maxElevationDeg.toFixed(1)}° at ${loc(q.tca)}  az ${q.aosAzimuthDeg.toFixed(0)}°→${q.losAzimuthDeg.toFixed(0)}°${q.visible ? '  VISIBLE' : ''}`).join('\n') : 'no passes in window'));
      }
      const p = sky.nextPasses(pos[1], lat, lng, { start: t, hours, minElevationDeg });
      return out(p, json, (x) => (x.length ? x.map((q) => `${loc(q.aos)} → ${loc(q.los)}  max ${q.maxElevationDeg.toFixed(1)}° at ${loc(q.tca)}  az ${q.aosAzimuthDeg.toFixed(0)}°→${q.losAzimuthDeg.toFixed(0)}°${q.visible ? '  VISIBLE' : ''}`).join('\n') : 'no passes in window'));
    }
    case 'space-weather': {
      const [lat, lng] = parseCoords(opt, pos.slice(1), true);
      const s = await sky.spaceWeather({ lat, lng, live });
      return out(s, json, (x) => [`Kp ${x.kp.value} (${x.kp.gScale}) @ ${loc(x.kp.time)} [${x.source}]  aurora boundary ~${x.kp.auroraBoundaryGeomagLatDeg}° geomagnetic`,
        `Solar wind ${x.solarWind?.speedKms ?? '?'} km/s  Bt ${x.solarWind?.btNt ?? '?'} nT  Bz ${x.solarWind?.bzNt ?? '?'} nT`,
        ...(x.aurora ? [`Aurora at your location: ${x.aurora.likelihood} (geomagnetic lat ${x.aurora.geomagLat}°)`] : [])].join('\n'));
    }
    case 'sources': return out(loadSources(), true);
    case 'serve': {
      const { startServer } = await import('./server.mjs');
      const port = opt.port !== undefined ? n(opt.port, 'port') : Number(process.env.PORT ?? 8787);
      const s = await startServer({ port, host: opt.host ?? '127.0.0.1' });
      const a = s.address();
      console.error(`open-sky-telemetry listening on http://${a.address}:${a.port}`);
      return;
    }
    case 'mcp': { const { serveStdio } = await import('./mcp.mjs'); serveStdio(); return; }
    default: throw new RangeError(`unknown command: ${cmd}\n\n${HELP}`);
  }
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; }
  catch { return false; }
})();

if (isMain) {
  main().catch((err) => { console.error(`error: ${err.message}`); process.exitCode = err instanceof RangeError ? 2 : 1; });
}
