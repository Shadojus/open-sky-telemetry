// Zero-dependency REST server (node:http). OpenAPI 3.1.0 at /openapi.json.
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { SkyTelemetry, VERSION, GROUPS } from './index.mjs';

const latP = { name: 'lat', in: 'query', required: true, schema: { type: 'number', minimum: -90, maximum: 90 } };
const lngP = { name: 'lng', in: 'query', required: true, schema: { type: 'number', minimum: -180, maximum: 180 } };
const tP = { name: 't', in: 'query', required: false, description: 'ISO-8601 timestamp or unix seconds/ms (default: now, bucketed to whole seconds)', schema: { type: 'string' } };
const liveP = { name: 'live', in: 'query', required: false, description: 'Refresh from CelesTrak / NOAA SWPC (orbital elements cached 2 h, space weather 5 min; falls back to the bundled snapshot, see isLive / fallback in the response)', schema: { type: 'boolean', default: false } };
const groupP = { name: 'group', in: 'query', description: `Catalogue group, e.g. ${GROUPS.join(', ')}`, schema: { type: 'string' } };
const ok = (description, schema = 'object') => ({
  200: { description, content: { 'application/json': { schema: schema === 'object' ? { type: 'object' } : { $ref: `#/components/schemas/${schema}` } } } },
  400: { $ref: '#/components/responses/BadRequest' },
  429: { $ref: '#/components/responses/TooManyRequests' },
});
const obj = (properties, required = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}) });
const N = { type: 'number' }, S = { type: 'string' }, B = { type: 'boolean' }, T = { type: 'string', format: 'date-time' }, NT = { type: ['string', 'null'], format: 'date-time' };
const live = { isLive: B, fallback: B, liveError: S };
const lookProps = { noradId: { type: 'integer' }, name: S, timestamp: T, azimuthDeg: N, elevationDeg: N, rangeKm: N, sunlit: B, lat: N, lng: N, altitudeKm: N, velocityKms: N };
const SCHEMAS = {
  Error: obj({ error: S }, ['error']),
  Health: obj({ status: S, version: S, catalog: S, satellites: { type: 'integer' }, seedGeneratedAt: S, oldestElementAgeDays: { type: ['number', 'null'] }, newestElementAgeDays: { type: ['number', 'null'] } }, ['status', 'version', 'satellites']),
  Ephemeris: obj({
    lat: N, lng: N, timestamp: T,
    lightPhase: { type: 'string', enum: ['day', 'golden-hour', 'civil-twilight', 'nautical-twilight', 'astronomical-twilight', 'night'] },
    sun: { type: 'object', description: 'Position (altitudeDeg, azimuthDeg, ...) and UTC event times for the local solar date; times are null when the Sun does not cross that altitude', properties: { altitudeDeg: N, azimuthDeg: N, sunrise: NT, solarNoon: T, sunset: NT, dayLengthMin: N, polar: { type: ['string', 'null'], enum: ['polar-night', 'midnight-sun', null] } } },
    moon: { type: 'object', properties: { altitudeDeg: N, azimuthDeg: N, distanceKm: N, phase: { type: 'number', minimum: 0, maximum: 1 }, illumination: { type: 'number', minimum: 0, maximum: 1 }, ageDays: N, phaseName: S, waxing: B, moonrise: NT, moonset: NT } },
  }, ['lat', 'lng', 'timestamp', 'lightPhase', 'sun', 'moon']),
  SatelliteSummary: obj({ noradId: { type: 'integer' }, name: S, group: S, orbitClass: { type: 'string', enum: ['LEO', 'MEO', 'GEO', 'HEO'] }, intlDesignator: { type: ['string', 'null'] }, epoch: T, inclinationDeg: N, eccentricity: N, periodMin: N, perigeeKm: N, apogeeKm: N, sourceId: S }, ['noradId', 'name', 'group', 'orbitClass', 'epoch']),
  Position: obj({ noradId: { type: 'integer' }, name: S, timestamp: T, lat: N, lng: N, altitudeKm: N, velocityKms: N, sunlit: B, epochAgeDays: N, eci: obj({ x: N, y: N, z: N }), group: S }),
  LookAngles: obj(lookProps),
  Pass: obj({ noradId: { type: 'integer' }, name: S, aos: T, tca: T, los: T, durationSec: N, maxElevationDeg: N, aosAzimuthDeg: N, tcaAzimuthDeg: N, losAzimuthDeg: N, tcaRangeKm: N, sunlit: B, visible: { type: 'boolean', description: 'Sunlit at culmination while the observer is in darkness (Sun below -6 deg)' }, continuous: { type: 'boolean', description: 'Geostationary: above the horizon for the whole window' } }, ['noradId', 'name', 'aos', 'tca', 'los', 'maxElevationDeg', 'visible']),
  SatelliteList: obj({ count: { type: 'integer' }, ...live, satellites: { type: 'array', items: { $ref: '#/components/schemas/SatelliteSummary' } }, attribution: S }, ['count', 'isLive', 'fallback', 'satellites']),
  SatelliteDetail: { allOf: [{ $ref: '#/components/schemas/SatelliteSummary' }, obj({ ...live, omm: { type: 'object', description: 'CCSDS OMM element set as published by CelesTrak' }, position: { $ref: '#/components/schemas/Position' }, look: { $ref: '#/components/schemas/LookAngles' }, passes: { type: 'array', items: { $ref: '#/components/schemas/Pass' } } })] },
  Overhead: obj({ lat: N, lng: N, timestamp: T, minElevationDeg: N, count: { type: 'integer' }, ...live, satellites: { type: 'array', items: obj({ ...lookProps, group: S, orbitClass: S }) } }, ['lat', 'lng', 'timestamp', 'count', 'isLive', 'fallback', 'satellites']),
  SpaceWeather: obj({
    source: { type: 'string', enum: ['seed', 'live'] }, ...live,
    kp: obj({ time: T, value: { type: 'number', minimum: 0, maximum: 9 }, gScale: { type: 'string', enum: ['G0', 'G1', 'G2', 'G3', 'G4', 'G5'] }, auroraBoundaryGeomagLatDeg: N }),
    kpMax24h: N, kpSeries: { type: 'array', items: obj({ time: T, kp: N }) },
    solarWind: obj({ time: NT, speedKms: { type: ['number', 'null'] }, btNt: { type: ['number', 'null'] }, bzNt: { type: ['number', 'null'] } }),
    aurora: obj({ kp: N, gScale: S, geomagLat: N, hemisphere: { type: 'string', enum: ['north', 'south'] }, boundaryGeomagLatDeg: N, viewLineGeomagLatDeg: N, likelihood: { type: 'string', enum: ['polar-cap', 'overhead', 'horizon', 'unlikely'] }, marginDeg: N }),
    oval: obj({ kp: N, boundaryGeomagLatDeg: N, north: { type: 'array', items: { type: 'array', items: N } }, south: { type: 'array', items: { type: 'array', items: N } } }),
    attribution: S,
  }, ['source', 'isLive', 'fallback', 'kp', 'kpSeries']),
};

export const OPENAPI = {
  openapi: '3.1.0',
  info: { title: 'open-sky-telemetry', version: VERSION, description: 'Offline Sun/Moon ephemeris, Keplerian+J2 satellite passes and NOAA SWPC space weather / aurora.', license: { name: 'MIT', identifier: 'MIT' } },
  servers: [{ url: '/' }],
  paths: {
    '/health': { get: { operationId: 'health', summary: 'Liveness + element age', responses: ok('Health', 'Health') } },
    '/openapi.json': { get: { operationId: 'openapi', summary: 'This document', responses: ok('OpenAPI') } },
    '/v1/ephemeris': { get: { operationId: 'getEphemeris', summary: 'Sun & Moon position, rise/set, twilight, golden hour, lunar phase', parameters: [latP, lngP, tP], responses: ok('Ephemeris', 'Ephemeris') } },
    '/v1/satellites': { get: { operationId: 'listSatellites', summary: 'Tracked satellites, or one satellite with position/passes', parameters: [
      groupP,
      { name: 'q', in: 'query', description: 'Name fragment or exact NORAD id', schema: { type: 'string' } },
      { name: 'id', in: 'query', description: 'NORAD id or name; returns elements + current position', schema: { type: 'string' } },
      { name: 'passes', in: 'query', description: 'With id + lat/lng: include next passes', schema: { type: 'boolean' } },
      { name: 'lat', in: 'query', schema: { type: 'number' } }, { name: 'lng', in: 'query', schema: { type: 'number' } },
      { name: 'hours', in: 'query', description: 'Pass window; each started 24 h costs one extra rate-limit unit', schema: { type: 'number', default: 24, minimum: 0.01, maximum: 240 } },
      { name: 'minElevation', in: 'query', description: 'Lowest culmination a pass must reach', schema: { type: 'number', default: 10, minimum: -90, maximum: 90 } }, tP, liveP,
      { name: 'limit', in: 'query', schema: { type: 'integer', default: 100, minimum: 1, maximum: 500 } }], responses: { ...ok('A list without id, one satellite with id', 'object'), 200: { description: 'A list without id, one satellite with id', content: { 'application/json': { schema: { oneOf: [{ $ref: '#/components/schemas/SatelliteList' }, { $ref: '#/components/schemas/SatelliteDetail' }] } } } }, 404: { $ref: '#/components/responses/NotFound' } } } },
    '/v1/satellites/overhead': { get: { operationId: 'satellitesOverhead', summary: 'Satellites above the observer horizon, highest first', parameters: [latP, lngP, tP, liveP,
      { name: 'minElevation', in: 'query', schema: { type: 'number', default: 0, minimum: -90, maximum: 90 } },
      groupP,
      { name: 'limit', in: 'query', schema: { type: 'integer', default: 25, minimum: 1, maximum: 500 } }], responses: ok('Overhead satellites', 'Overhead') } },
    '/v1/space-weather': { get: { operationId: 'spaceWeather', summary: 'Kp, G-scale, solar wind and aurora verdict', parameters: [
      { name: 'lat', in: 'query', schema: { type: 'number' } }, { name: 'lng', in: 'query', schema: { type: 'number' } },
      liveP,
      { name: 'oval', in: 'query', description: 'Include auroral oval polylines', schema: { type: 'boolean' } }], responses: ok('Space weather', 'SpaceWeather') } },
    '/v1/sources': { get: { operationId: 'sources', summary: 'Upstream sources, licences, host allow-list', responses: ok('Sources') } },
  },
  components: {
    responses: {
      BadRequest: { description: 'Invalid parameters', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      NotFound: { description: 'Unknown resource', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      TooManyRequests: { description: 'Rate limit exceeded; see Retry-After', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
    schemas: SCHEMAS,
  },
};

/** Fixed-window limiter keyed by IPv4 address or IPv6 /64. */
export class RateLimiter {
  constructor({ limit = 120, windowMs = 60000, maxKeys = 50000 } = {}) { this.limit = limit; this.windowMs = windowMs; this.maxKeys = maxKeys; this.hits = new Map(); }
  static key(ip = '') {
    const a = ip.replace(/^::ffff:/, '');
    if (!a.includes(':')) return a;
    const parts = a.split('::');
    const head = parts[0] ? parts[0].split(':') : [];
    const tail = parts.length > 1 && parts[1] ? parts[1].split(':') : [];
    const full = [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail];
    return `${full.slice(0, 4).map((h) => h.toLowerCase().padStart(4, '0')).join(':')}::/64`;
  }
  take(ip, now = Date.now(), cost = 1) {
    const k = RateLimiter.key(ip);
    let e = this.hits.get(k);
    if (!e || now - e.start >= this.windowMs) { e = { start: now, n: 0 }; this.hits.set(k, e); }
    e.n += cost;
    if (this.hits.size > this.maxKeys) {
      for (const [kk, v] of this.hits) if (now - v.start >= this.windowMs) this.hits.delete(kk);
      for (const kk of this.hits.keys()) { if (this.hits.size <= this.maxKeys) break; if (kk !== k) this.hits.delete(kk); }
    }
    return { allowed: e.n <= this.limit, remaining: Math.max(0, this.limit - e.n), resetMs: e.start + this.windowMs - now };
  }
}

/** If-None-Match per RFC 9110: a list of tags, weak comparison, or "*". */
const etagMatches = (header, etag) => {
  if (typeof header !== 'string') return false;
  return header.split(',').some((t) => { const v = t.trim(); return v === '*' || v.replace(/^W\//, '') === etag; });
};

const bool = (v) => v === '1' || v === 'true' || v === 'yes';
const reqNum = (sp, k) => {
  const v = sp.get(k);
  if (v === null || v.trim() === '') throw new RangeError(`${k} is required`);
  const x = Number(v);
  if (!Number.isFinite(x)) throw new RangeError(`${k} must be a finite number`);
  return x;
};
const optNum = (sp, k, def, { min = -Infinity, max = Infinity, int = false } = {}) => {
  if (!sp.has(k)) return def;
  const v = sp.get(k);
  if (v === null || v.trim() === '') throw new RangeError(`${k} must not be empty`);
  const x = Number(v);
  if (!Number.isFinite(x) || (int && !Number.isInteger(x)) || x < min || x > max) {
    throw new RangeError(`${k} must be a ${int ? 'integer' : 'number'} in [${min}, ${max}]`);
  }
  return x;
};

/** Pass prediction is the only expensive route: one extra unit per started 24 h of the window. */
const requestCost = (path, sp) => {
  if (path !== '/v1/satellites' || !bool(sp.get('passes'))) return 1;
  const hours = Number(sp.get('hours') ?? 24);
  return hours > 0 && hours <= 240 ? 1 + Math.ceil(hours / 24) : 1;
};

export function createApp({ sky = new SkyTelemetry(), limiter = new RateLimiter(), now } = {}) {
  const defaultT = () => (now ? now() : Math.floor(Date.now() / 1000) * 1000);
  const routes = {
    '/health': () => sky.health(),
    '/openapi.json': () => OPENAPI,
    '/v1/sources': () => sky.sources(),
    '/v1/ephemeris': (sp) => sky.ephemeris(reqNum(sp, 'lat'), reqNum(sp, 'lng'), sp.get('t') ?? defaultT()),
    '/v1/satellites': async (sp) => {
      const live = bool(sp.get('live'));
      const id = sp.get('id');
      if (!id) {
        const limit = optNum(sp, 'limit', 100, { min: 1, max: 500, int: true });
        const list = await sky.listSatellites({ group: sp.get('group') || undefined, q: sp.get('q') || undefined, limit, live });
        return { count: list.length, isLive: list.isLive, fallback: list.fallback, ...(list.liveError ? { liveError: list.liveError } : {}), satellites: list, attribution: 'Orbital elements: CelesTrak' };
      }
      if (sp.has('lat') !== sp.has('lng')) throw new RangeError('both lat and lng are required when either is provided');
      const t = sp.get('t') ?? defaultT();
      const meta = live ? await sky.ensureLiveFor(sky.resolve(id).group) : { isLive: false, fallback: false };
      const sat = sky.getSatellite(id);
      const out = { ...sat, ...meta, position: sky.position(id, t) };
      if (sp.has('lat') && sp.has('lng')) {
        const lat = reqNum(sp, 'lat'), lng = reqNum(sp, 'lng');
        out.look = sky.look(id, lat, lng, { timestamp: t });
        if (bool(sp.get('passes'))) {
          const hours = optNum(sp, 'hours', 24, { min: 0.01, max: 240 });
          const minElevationDeg = optNum(sp, 'minElevation', 10, { min: -90, max: 90 });
          out.passes = sky.nextPasses(id, lat, lng, { start: t, hours, minElevationDeg });
        }
      }
      return out;
    },
    '/v1/satellites/overhead': async (sp) => {
      const lat = reqNum(sp, 'lat'), lng = reqNum(sp, 'lng');
      const minElevationDeg = optNum(sp, 'minElevation', 0, { min: -90, max: 90 });
      const limit = optNum(sp, 'limit', 25, { min: 1, max: 500, int: true });
      return sky.overhead(lat, lng, { timestamp: sp.get('t') ?? defaultT(), minElevationDeg, group: sp.get('group') || undefined, limit, live: bool(sp.get('live')) });
    },
    '/v1/space-weather': async (sp) => {
      if (sp.has('lat') !== sp.has('lng')) throw new RangeError('both lat and lng are required when either is provided');
      const lat = sp.has('lat') ? reqNum(sp, 'lat') : undefined, lng = sp.has('lng') ? reqNum(sp, 'lng') : undefined;
      const sw = await sky.spaceWeather({ lat, lng, live: bool(sp.get('live')) });
      if (bool(sp.get('oval'))) sw.oval = sky.auroraOval(sw.kp.value);
      return sw;
    },
  };

  return async function handler(req, res) {
    const send = (status, body, extra = {}) => {
      const json = JSON.stringify(body);
      const etag = `"${createHash('sha1').update(json).digest('base64url').slice(0, 27)}"`;
      // Only successful answers may be cached; an error must not outlive its cause.
      const headers = { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', 'access-control-expose-headers': 'etag, retry-after', 'x-content-type-options': 'nosniff', 'cache-control': status === 200 ? 'public, max-age=30' : 'no-store', ...(status === 200 ? { etag } : {}), ...extra };
      if (status === 200 && etagMatches(req.headers['if-none-match'], etag)) { res.writeHead(304, headers); return res.end(); }
      res.writeHead(status, headers);
      res.end(req.method === 'HEAD' ? undefined : json);
    };
    try {
      if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, HEAD, OPTIONS', 'access-control-allow-headers': 'content-type, if-none-match', 'access-control-max-age': '86400' }); return res.end(); }
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, { error: 'method not allowed' }, { allow: 'GET, HEAD, OPTIONS' });
      const url = URL.canParse(req.url, 'http://localhost') ? new URL(req.url, 'http://localhost') : null;
      const path = url && url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url?.pathname;
      const rl = limiter.take(req.socket?.remoteAddress ?? '', undefined, url ? requestCost(path, url.searchParams) : 1);
      if (!rl.allowed) return send(429, { error: 'rate limit exceeded' }, { 'retry-after': String(Math.ceil(rl.resetMs / 1000)) });
      if (!url) return send(400, { error: 'invalid request target' });
      if (path === '/') return send(200, { name: 'open-sky-telemetry', version: VERSION, docs: '/openapi.json', endpoints: Object.keys(routes) });
      const route = routes[path];
      if (!route) return send(404, { error: `no route ${path}` });
      return send(200, await route(url.searchParams));
    } catch (err) {
      if (err?.code === 'NOT_FOUND') return send(404, { error: err.message });
      if (err instanceof RangeError || err instanceof SyntaxError || err instanceof TypeError) return send(400, { error: err.message });
      if (/^blocked:|^upstream/.test(err?.message ?? '')) return send(502, { error: err.message });
      return send(500, { error: 'internal error' });
    }
  };
}

export function startServer({ port = Number(process.env.PORT ?? 8787), host = process.env.HOST ?? '127.0.0.1', ...opts } = {}) {
  const server = createServer({ maxHeaderSize: 8192, headersTimeout: 10_000, requestTimeout: 15_000 }, createApp(opts));
  server.maxHeadersCount = 64;
  return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; }
  catch { return false; }
})();

if (isMain) {
  const s = await startServer();
  const a = s.address();
  console.error(`open-sky-telemetry listening on http://${a.address}:${a.port}`);
}
