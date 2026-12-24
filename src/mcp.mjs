#!/usr/bin/env node
// Zero-dependency MCP server: JSON-RPC 2.0 over stdio (newline-delimited), protocol revisions 2024-11-05 to 2025-11-25.
import { createInterface } from 'node:readline';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { SkyTelemetry, VERSION, GROUPS } from './index.mjs';

/** Revisions this server speaks; it only offers tools, which all of them define the same way. */
export const PROTOCOL_VERSIONS = Object.freeze(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
export const PROTOCOL_VERSION = PROTOCOL_VERSIONS[0];
/** Nothing here writes anything; `live` reaches out to CelesTrak / NOAA SWPC. */
const readOnly = (openWorld) => ({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: openWorld });
const latlng = { lat: { type: 'number', minimum: -90, maximum: 90 }, lng: { type: 'number', minimum: -180, maximum: 180 } };
const ts = { timestamp: { type: 'string', description: 'ISO-8601 UTC (default: now)' } };

export const TOOLS = [
  { name: 'get_sun_moon_ephemeris', description: 'Offline Sun & Moon ephemeris for a location and time: solar altitude/azimuth, sunrise, solar noon, sunset, civil/nautical/astronomical twilight, golden & blue hour, moon position, phase (0..1), illumination, age, phase name, moonrise/moonset. All times are UTC.', annotations: readOnly(false), inputSchema: { type: 'object', properties: { ...latlng, ...ts }, required: ['lat', 'lng'] } },
  { name: 'find_satellites_overhead', description: 'Satellites currently above an observer (azimuth, elevation, range, sunlit), highest first; or, with `satellite`, its next passes (AOS/TCA/LOS in UTC, `visible` = sunlit while the observer is in darkness). The bundled orbital elements age within days: pass live=true for real predictions (refreshes from CelesTrak, cached 2 h, falls back to the bundled snapshot; check isLive / fallback).', annotations: readOnly(true), inputSchema: { type: 'object', properties: { ...latlng, ...ts, min_elevation_deg: { type: 'number', description: 'Default 0 for the overhead list, 10 for passes' }, group: { type: 'string', description: `Catalogue group: ${GROUPS.join(', ')}` }, limit: { type: 'integer', default: 15 }, satellite: { type: 'string', description: 'NORAD id or name: return next passes for this satellite instead' }, hours: { type: 'number', default: 24, maximum: 240 }, live: { type: 'boolean', default: false } }, required: ['lat', 'lng'] } },
  { name: 'get_space_weather_aurora', description: 'NOAA SWPC planetary Kp, G-scale, solar wind and aurora visibility for an optional location (bundled snapshot by default; live=true fetches current SWPC data, cached 5 min).', annotations: readOnly(true), inputSchema: { type: 'object', properties: { ...latlng, live: { type: 'boolean', default: false } } } },
  { name: 'list_tracked_satellites', description: 'List tracked satellites (NORAD id, name, group, orbit class, epoch, period, perigee/apogee; live=true refreshes from CelesTrak, cached 2 h, with fallback to the bundled snapshot).', annotations: readOnly(true), inputSchema: { type: 'object', properties: { group: { type: 'string', description: `Catalogue group: ${GROUPS.join(', ')}` }, q: { type: 'string' }, limit: { type: 'integer', default: 50 }, live: { type: 'boolean', default: false } } } },
];

export function createHandler({ sky = new SkyTelemetry() } = {}) {
  const text = (obj, isError = false) => ({ content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }], ...(isError ? { isError: true } : {}) });
  const meta = (x) => ({ isLive: x.isLive, fallback: x.fallback, ...(x.liveError ? { liveError: x.liveError } : {}) });
  const callTool = async (name, a = {}) => {
    try {
      switch (name) {
        case 'get_sun_moon_ephemeris': return text(sky.ephemeris(a.lat, a.lng, a.timestamp));
        case 'find_satellites_overhead': {
          const live = a.live === true;
          if (a.satellite !== undefined && a.satellite !== '') {
            const passes = await sky.nextPasses(a.satellite, a.lat, a.lng, { start: a.timestamp, hours: a.hours ?? 24, minElevationDeg: a.min_elevation_deg ?? 10, live });
            const sat = sky.getSatellite(a.satellite);
            return text({ satellite: sat.name, noradId: sat.noradId, position: sky.position(a.satellite, a.timestamp), ...meta(passes), count: passes.length, passes });
          }
          return text(await sky.overhead(a.lat, a.lng, { timestamp: a.timestamp, minElevationDeg: a.min_elevation_deg ?? 0, group: a.group, limit: Math.min(100, a.limit ?? 15), live }));
        }
        case 'get_space_weather_aurora': return text(await sky.spaceWeather({ lat: a.lat, lng: a.lng, live: a.live === true }));
        case 'list_tracked_satellites': {
          const list = await sky.listSatellites({ group: a.group, q: a.q, limit: a.limit ?? 50, live: a.live === true });
          return text({ count: list.length, ...meta(list), satellites: list });
        }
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
      // Answer in the client's revision when we speak it, otherwise offer our newest.
      case 'initialize': return ok({ protocolVersion: PROTOCOL_VERSIONS.includes(msg.params?.protocolVersion) ? msg.params.protocolVersion : PROTOCOL_VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name: 'open-sky-telemetry', version: VERSION } });
      case 'ping': return ok({});
      case 'tools/list': return ok({ tools: TOOLS });
      case 'tools/call': {
        const args = msg.params?.arguments;
        const r = await callTool(msg.params?.name, args && typeof args === 'object' && !Array.isArray(args) ? args : {});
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

const isMain = (() => {
  if (!process.argv[1]) return false;
  try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; }
  catch { return false; }
})();

if (isMain) serveStdio();
