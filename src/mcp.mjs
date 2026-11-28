// Zero-dependency MCP server: JSON-RPC 2.0 over stdio (newline-delimited), protocol 2024-11-05.
import { createInterface } from 'node:readline';
import { SkyTelemetry, VERSION, GROUPS } from './index.mjs';

export const PROTOCOL_VERSION = '2024-11-05';
const latlng = { lat: { type: 'number', minimum: -90, maximum: 90 }, lng: { type: 'number', minimum: -180, maximum: 180 } };
const ts = { timestamp: { type: 'string', description: 'ISO-8601 UTC (default: now)' } };

export const TOOLS = [
  { name: 'get_sun_moon_ephemeris', description: 'Offline Sun & Moon ephemeris for a location and time: solar altitude/azimuth, sunrise, solar noon, sunset, civil/nautical/astronomical twilight, golden & blue hour, moon position, phase (0..1), illumination, age, phase name, moonrise/moonset.', inputSchema: { type: 'object', properties: { ...latlng, ...ts }, required: ['lat', 'lng'] } },
  { name: 'find_satellites_overhead', description: 'Satellites currently above an observer (azimuth, elevation, range, sunlit), highest first; optionally next passes for one satellite.', inputSchema: { type: 'object', properties: { ...latlng, ...ts, min_elevation_deg: { type: 'number', default: 0 }, group: { type: 'string', enum: GROUPS }, limit: { type: 'integer', default: 15 }, satellite: { type: 'string', description: 'NORAD id or name: return next passes for this satellite instead' }, hours: { type: 'number', default: 24, maximum: 240 } }, required: ['lat', 'lng'] } },
  { name: 'get_space_weather_aurora', description: 'NOAA SWPC planetary Kp, G-scale, solar wind and aurora visibility for an optional location (seed snapshot by default, live=true fetches SWPC).', inputSchema: { type: 'object', properties: { ...latlng, live: { type: 'boolean', default: false } } } },
  { name: 'list_tracked_satellites', description: 'List tracked satellites (NORAD id, name, group, orbit class, epoch, period, perigee/apogee).', inputSchema: { type: 'object', properties: { group: { type: 'string', enum: GROUPS }, q: { type: 'string' }, limit: { type: 'integer', default: 50 } } } },
];

export function createHandler({ sky = new SkyTelemetry() } = {}) {
  const text = (obj, isError = false) => ({ content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }], ...(isError ? { isError: true } : {}) });
  const callTool = async (name, a = {}) => {
    try {
      switch (name) {
        case 'get_sun_moon_ephemeris': return text(sky.ephemeris(a.lat, a.lng, a.timestamp));
        case 'find_satellites_overhead':
          if (a.satellite !== undefined && a.satellite !== '') {
            return text({ satellite: sky.getSatellite(a.satellite).name, passes: sky.nextPasses(a.satellite, a.lat, a.lng, { start: a.timestamp, hours: a.hours ?? 24, minElevationDeg: a.min_elevation_deg ?? 10 }) });
          }
          return text(sky.overhead(a.lat, a.lng, { timestamp: a.timestamp, minElevationDeg: a.min_elevation_deg ?? 0, group: a.group, limit: Math.min(100, a.limit ?? 15) }));
        case 'get_space_weather_aurora': return text(await sky.spaceWeather({ lat: a.lat, lng: a.lng, live: a.live === true }));
        case 'list_tracked_satellites': return text(sky.listSatellites({ group: a.group, q: a.q, limit: a.limit ?? 50 }));
        default: return null;
      }
    } catch (err) {
      return text({ error: err.message }, true);
    }
  };
  return async function handle(msg) {
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid Request' } };
    const isNote = msg.id === undefined || msg.id === null;
    const ok = (result) => (isNote ? null : { jsonrpc: '2.0', id: msg.id, result });
    const fail = (code, message) => (isNote ? null : { jsonrpc: '2.0', id: msg.id, error: { code, message } });
    switch (msg.method) {
      case 'initialize': return ok({ protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: 'open-sky-telemetry', version: VERSION } });
      case 'ping': return ok({});
      case 'tools/list': return ok({ tools: TOOLS });
      case 'tools/call': {
        const r = await callTool(msg.params?.name, msg.params?.arguments ?? {});
        return r ? ok(r) : fail(-32602, `Unknown tool: ${msg.params?.name}`);
      }
      default: return msg.method.startsWith('notifications/') ? null : fail(-32601, `Method not found: ${msg.method}`);
    }
  };
}

export function serveStdio({ input = process.stdin, output = process.stdout, ...opts } = {}) {
  const handle = createHandler(opts);
  const rl = createInterface({ input });
  const send = (o) => output.write(JSON.stringify(o) + '\n');
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
    try { const r = await handle(msg); if (r) send(r); } catch { send({ jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32603, message: 'Internal error' } }); }
  });
  return rl;
}

if (process.argv[1]?.endsWith('mcp.mjs')) serveStdio();
