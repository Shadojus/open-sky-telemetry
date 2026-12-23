import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { unwrap, linePath, areaPath, circleRing, footprintDeg, clampView, zoomAt } from '../docs/mapgeo.mjs';
import { auroraOval } from '../docs/lib/spaceweather.mjs';
import { groundTrack } from '../docs/lib/orbit.mjs';

const subpaths = (d) => d.split('M').slice(1).map((s) => s.replace('Z', '').split('L').map((p) => p.split(' ').map(Number)));
const maxStep = (d) => Math.max(...subpaths(d).flatMap((s) => s.slice(1).map((p, i) => Math.abs(p[0] - s[i][0]))));

test('explorer: tracks reach both map edges instead of stopping short of the antimeridian', () => {
  const d = linePath([[0, 170], [5, 178], [10, -174]]);
  const xs = subpaths(d).map((s) => s.map((p) => p[0]));
  assert.equal(xs.length, 2);
  assert.ok(xs.some((x) => Math.max(...x) > 360) && xs.some((x) => Math.min(...x) < 0));
  assert.deepEqual(unwrap([[0, 170], [0, -170], [0, 170]]).map((p) => p[1]), [170, 190, 170]);
});

test('explorer: a real two-orbit ISS ground track never draws a line across the map', () => {
  const seed = JSON.parse(readFileSync(new URL('../docs/data/seed.json', import.meta.url), 'utf8'));
  const iss = seed.satellites.find((s) => s.noradId === 25544);
  const pts = groundTrack(iss.omm, { start: Date.parse(iss.omm.EPOCH + 'Z'), minutes: 186, stepSec: 60 }).map((p) => [p.lat, p.lng]);
  assert.ok(maxStep(linePath(pts)) < 20);
});

test('explorer: rings around a pole close along the pole edge, others stay local', () => {
  const north = areaPath(circleRing(80, 20, 25));
  assert.match(north, / 0\.00/);
  assert.doesNotMatch(north, / 180\.00/);
  assert.match(areaPath(circleRing(-80, 20, 25)), / 180\.00/);
  const local = subpaths(areaPath(circleRing(10, 20, 15)));
  assert.equal(local.length, 1);
  assert.ok(Math.max(...local[0].map((p) => p[0])) < 220);
  assert.equal(subpaths(areaPath(circleRing(0, 179, 15))).length, 2);
  for (const kp of [0, 5, 9]) assert.match(areaPath(auroraOval(kp).north), / 0\.00/);
});

test('explorer: view stays inside the world and zoom keeps the anchor point', () => {
  assert.deepEqual(clampView({ x: -50, y: 400, w: 900 }, 1000, 500), { x: 0, y: 0, w: 360, h: 180 });
  const v = clampView({ x: 100, y: 50, w: 120 }, 1000, 500);
  const z = zoomAt(v, 160, 80, 2, 1000, 500);
  assert.ok(Math.abs((160 - v.x) / v.w - (160 - z.x) / z.w) < 1e-9);
  const phone = clampView({ x: 0, y: 0, w: 360 }, 340, 300);
  assert.equal(phone.h, 180);
  assert.ok(Math.abs(footprintDeg(420) - 20.26) < 0.2);
});

test('explorer: page policy allows only its own files and the two documented upstreams', () => {
  const html = readFileSync(new URL('../docs/index.html', import.meta.url), 'utf8');
  const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1] ?? '';
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /connect-src 'self' https:\/\/celestrak\.org https:\/\/services\.swpc\.noaa\.gov(;|$)/);
  assert.doesNotMatch(csp, /unsafe/);
  assert.doesNotMatch(html, /<script(?![^>]*src=)|\son\w+=|style="/);
});
