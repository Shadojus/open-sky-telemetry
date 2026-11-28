#!/usr/bin/env node
// open-sky-telemetry CLI. Zero dependencies.
import { SkyTelemetry, VERSION, loadSources } from './index.mjs';

const HELP = `open-sky-telemetry ${VERSION}

Usage:
  open-sky-telemetry ephemeris --lat <deg> --lng <deg> [--time <iso>]
  open-sky-telemetry satellites [--group stations|science|weather|starlink] [--q <text>]
  open-sky-telemetry position <id|name> [--time <iso>]
  open-sky-telemetry overhead --lat <deg> --lng <deg> [--time <iso>] [--min-elevation 10] [--group g]
  open-sky-telemetry passes <id|name> --lat <deg> --lng <deg> [--hours 24] [--time <iso>] [--min-elevation 10]
  open-sky-telemetry space-weather [--lat <deg> --lng <deg>] [--live]
  open-sky-telemetry sources
  open-sky-telemetry serve [--port 8787] [--host 127.0.0.1]
  open-sky-telemetry mcp            (or --mcp) MCP stdio server

Options: --json (machine output), --help, --version`;

function parse(argv) {
  const pos = [], opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=', 2);
      if (v !== undefined) opt[k] = v;
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) opt[k] = argv[++i];
      else opt[k] = true;
    } else pos.push(a);
  }
  return { pos, opt };
}

const n = (v, name) => { const x = Number(v); if (v === undefined || v === true || !Number.isFinite(x)) throw new RangeError(`--${name} <number> is required`); return x; };
const out = (obj, json, pretty) => process.stdout.write((json || !pretty ? JSON.stringify(obj, null, 2) : pretty(obj)) + '\n');
const loc = (iso) => (iso ? iso.replace('T', ' ').replace(/\.\d+Z$|Z$/, ' UTC') : '—');

export async function main(argv = process.argv.slice(2)) {
  const { pos, opt } = parse(argv);
  const cmd = opt.mcp ? 'mcp' : pos[0];
  if (opt.version) return void console.log(VERSION);
  if (!cmd || opt.help || cmd === 'help') return void console.log(HELP);
  const json = Boolean(opt.json);
  const sky = new SkyTelemetry();
  const t = opt.time;
  switch (cmd) {
    case 'ephemeris': {
      const e = sky.ephemeris(n(opt.lat, 'lat'), n(opt.lng, 'lng'), t);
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
      const l = sky.listSatellites({ group: opt.group, q: opt.q, limit: Number(opt.limit ?? 500) });
      return out(l, json, (x) => x.map((s) => `${String(s.noradId).padStart(6)}  ${s.name.padEnd(24)} ${s.group.padEnd(9)} ${s.orbitClass}  ${s.perigeeKm}×${s.apogeeKm} km  i=${s.inclinationDeg}°`).join('\n'));
    }
    case 'position': {
      const p = sky.position(pos[1], t);
      return out(p, json, (x) => `${x.name}: ${x.lat}°, ${x.lng}°  alt ${x.altitudeKm} km  v ${x.velocityKms} km/s  ${x.sunlit ? 'sunlit' : 'eclipsed'}  (elements ${x.epochAgeDays} d old)`);
    }
    case 'overhead': {
      const o = sky.overhead(n(opt.lat, 'lat'), n(opt.lng, 'lng'), { timestamp: t, minElevationDeg: Number(opt['min-elevation'] ?? 0), group: opt.group, limit: Number(opt.limit ?? 25) });
      return out(o, json, (x) => [`${x.count} satellite(s) above ${x.minElevationDeg}° at ${loc(x.timestamp)}`, ...x.satellites.map((s) => `  ${s.name.padEnd(24)} el ${s.elevationDeg.toFixed(1).padStart(5)}°  az ${s.azimuthDeg.toFixed(1).padStart(5)}°  ${s.rangeKm.toFixed(0)} km  ${s.sunlit ? 'sunlit' : 'eclipsed'}`)].join('\n'));
    }
    case 'passes': {
      const p = sky.nextPasses(pos[1], n(opt.lat, 'lat'), n(opt.lng, 'lng'), { start: t, hours: Number(opt.hours ?? 24), minElevationDeg: Number(opt['min-elevation'] ?? 10) });
      return out(p, json, (x) => (x.length ? x.map((q) => `${loc(q.aos)} → ${loc(q.los)}  max ${q.maxElevationDeg.toFixed(1)}° at ${loc(q.tca)}  az ${q.aosAzimuthDeg.toFixed(0)}°→${q.losAzimuthDeg.toFixed(0)}°${q.visible ? '  VISIBLE' : ''}`).join('\n') : 'no passes in window'));
    }
    case 'space-weather': {
      const lat = opt.lat !== undefined ? n(opt.lat, 'lat') : undefined, lng = opt.lng !== undefined ? n(opt.lng, 'lng') : undefined;
      const s = await sky.spaceWeather({ lat, lng, live: Boolean(opt.live) });
      return out(s, json, (x) => [`Kp ${x.kp.value} (${x.kp.gScale}) @ ${loc(x.kp.time)} [${x.source}]  aurora boundary ~${x.kp.auroraBoundaryGeomagLatDeg}° geomagnetic`,
        `Solar wind ${x.solarWind?.speedKms ?? '?'} km/s  Bt ${x.solarWind?.btNt ?? '?'} nT  Bz ${x.solarWind?.bzNt ?? '?'} nT`,
        ...(x.aurora ? [`Aurora at your location: ${x.aurora.likelihood} (geomagnetic lat ${x.aurora.geomagLat}°)`] : [])].join('\n'));
    }
    case 'sources': return out(loadSources(), true);
    case 'serve': {
      const { startServer } = await import('./server.mjs');
      const s = await startServer({ port: Number(opt.port ?? process.env.PORT ?? 8787), host: opt.host ?? '127.0.0.1' });
      const a = s.address();
      console.error(`open-sky-telemetry listening on http://${a.address}:${a.port}`);
      return;
    }
    case 'mcp': { const { serveStdio } = await import('./mcp.mjs'); serveStdio(); return; }
    default: throw new RangeError(`unknown command: ${cmd}\n\n${HELP}`);
  }
}

if (process.argv[1]?.endsWith('cli.mjs') || process.argv[1]?.endsWith('open-sky-telemetry')) {
  main().catch((err) => { console.error(`error: ${err.message}`); process.exitCode = err instanceof RangeError ? 2 : 1; });
}
