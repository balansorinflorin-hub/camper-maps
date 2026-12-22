// Tile cache, Overpass queue and restriction matching, with a fake network and SYNTHETIC data.
//   node --test tests/cache.test.mjs
import test, { mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const V = fs.readFileSync(new URL('../js/app.js', import.meta.url), 'utf8').match(/\?v=\w+/)[0];
const DAY = 86400000;
mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1.7e12 });
const { TileSource, useBackend, ageText } = await import('../js/cache.js' + V);
const { overpass, restrictionsOnRoute, nearLine, loadRestrictions, poiTiles } = await import('../js/overpass.js' + V);
const { distToSegment } = await import('../js/util.js' + V);

const disk = new Map();
useBackend({ get: async (k) => disk.get(k) || null, set: async (k, v) => { disk.set(k, structuredClone(v)); } });
const flush = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };
/** Let fake time pass until the promise settles. */
async function run(p, maxS = 900) {
  let done = false; p.then(() => { done = true; }, () => { done = true; });
  for (let i = 0; i < maxS && !done; i++) { await flush(); if (!done) mock.timers.tick(1000); }
  return p;
}
let net;
const query = (u, o) => (o?.body ? decodeURIComponent(o.body.slice(5)) : new URL(u).searchParams.get('data'));
globalThis.fetch = async (u, o) => {
  const e = { host: new URL(u).host, q: query(u, o) };
  net.log.push(e);
  await new Promise((r) => setTimeout(r, 500));
  const a = net.answer(e);
  return a.status ? new Response('<p>busy</p>', { status: a.status }) : new Response(JSON.stringify(a));
};
beforeEach(() => { disk.clear(); net = { log: [], answer: () => ({ elements: [] }) }; mock.timers.tick(DAY); });

const source = (fetchTile, o = {}) => new TileSource({ name: 't', ttl: 7 * DAY, isEmpty: (d) => !d.length, fetchTile, ...o });

test('saved tile is shown at once; an old one is refreshed; on failure its age is reported', async () => {
  let n = 0, fail = false;
  const f = async () => { n++; if (fail) throw new Error('busy'); return ['v' + n]; };
  await source(f).load(['1/1'], () => {});
  assert.equal(n, 1);
  let seen = [];
  await source(f).load(['1/1'], (d) => seen.push(d[0])); // app reopened
  assert.deepEqual([n, seen], [1, ['v1']]);
  const saved = Date.now();
  mock.timers.tick(8 * DAY);
  fail = true; seen = [];
  const s = source(f);
  let r = await s.load(['1/1', '2/2'], (d, k, m) => seen.push([d[0], m.fresh]));
  assert.deepEqual(seen, [['v1', false]]);
  assert.equal(r.missing, 1, 'the tile without data is reported, not silently empty');
  assert.ok(Math.abs(r.oldest - saved) < 1000 && r.retryAt > Date.now());
  assert.equal(n, 3);
  r = await s.load(['1/1', '2/2'], () => {}); // map moved right after: no new request, same report
  assert.deepEqual([n, r.missing], [3, 1]);
  mock.timers.tick(31000);
  fail = false; seen = [];
  r = await s.load(['1/1'], (d) => seen.push(d[0]));
  assert.deepEqual([seen, r.missing, r.oldest], [['v1', 'v4'], 0, null]);
});

test('an empty answer does not replace known data; other categories invalidate the copy', async () => {
  await source(async () => ['a']).load(['1/1'], () => {});
  mock.timers.tick(8 * DAY);
  const seen = [];
  const r = await source(async () => []).load(['1/1'], (d) => seen.push(d));
  assert.deepEqual([seen, r.oldest != null], [[['a']], true]);
  const other = [];
  await source(async () => ['b'], { sig: 'x' }).load(['1/1'], (d) => other.push(d[0]));
  assert.deepEqual(other, ['b']);
});

test('requests waiting for tiles no longer visible are dropped, and are not failures', async () => {
  net.answer = () => ({ elements: [{ type: 'node', id: 1, lat: 45, lon: 25, tags: { amenity: 'fuel' } }] });
  const first = poiTiles.load(['1/1', '1/2', '1/3', '1/4'], () => {});
  await flush();
  assert.equal(net.log.length, 2);
  const second = poiTiles.load(['9/9'], () => {});
  await run(Promise.all([first, second]));
  assert.equal(net.log.length, 3);
  assert.equal(poiTiles.fails.size, 0);
});

test('speed limit requests go before bulk loads', async () => {
  const bulk = [1, 2, 3, 4].map((i) => overpass('bulk' + i, { priority: 'bulk' }));
  const high = overpass('limit', { priority: 'high' });
  await flush();
  assert.deepEqual(net.log.map((e) => e.q), ['bulk1', 'bulk2', 'limit']);
  await run(Promise.all([...bulk, high]));
});

test('a server that answers 429 is left alone; when all fail, bulk stops asking', async () => {
  const bad = new Set();
  net.answer = ({ host }) => (bad.has(host) ? { status: 429 } : { elements: [] });
  await run(overpass('q'));
  bad.add(net.log[0].host);
  await run(overpass('q', { priority: 'bulk' }));
  assert.equal(net.log.length, 3);
  await run(overpass('q', { priority: 'bulk' }));
  assert.ok(!bad.has(net.log.at(-1).host) && net.log.length === 4);
  net.answer = () => ({ status: 504 });
  await assert.rejects(run(overpass('q', { priority: 'bulk' })));
  const n = net.log.length;
  await assert.rejects(run(overpass('q', { priority: 'bulk' })), (e) => e.retryAt > Date.now());
  assert.equal(net.log.length, n);
});

test('partial data with a runtime error is a failure', async () => {
  net.answer = () => ({ remark: 'runtime error: Query timed out', elements: [{ type: 'node', id: 1 }] });
  await assert.rejects(run(overpass('q', { priority: 'bulk' })), /timed out/);
});

test('grid search along the route gives the same answer as checking every segment', () => {
  let s = 9; const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  const shape = [[45, 25]];
  for (let i = 0; i < 1500; i++) { const [a, b] = shape.at(-1), k = i % 200 ? 0.0004 : 0.03; shape.push([a + (rnd() - 0.4) * k, b + (rnd() - 0.4) * k]); }
  const near = nearLine(shape, 15);
  let hits = 0;
  for (let i = 0; i < 4000; i++) {
    const q = shape[Math.floor(rnd() * shape.length)], p = [q[0] + (rnd() - 0.5) * 0.0008, q[1] + (rnd() - 0.5) * 0.0008];
    const slow = shape.some((_, j) => j && distToSegment(p, shape[j - 1], shape[j]).d < 15);
    assert.equal(near(p, 15), slow);
    hits += slow;
  }
  assert.ok(hits > 100);
});

test('a low bridge in a hairpin is inside the searched area and is reported', async () => {
  // Synthetic mountain road: 3000 points, bends of about 40 m radius.
  const shape = Array.from({ length: 3000 }, (_, i) => [45 + i * 0.00005, 25 + 0.0006 * Math.sin(i / 6)]);
  const top = shape.findIndex((p, i) => i > 1500 && p[1] > 25.00059);
  const geometry = shape.slice(top - 1, top + 2).map(([lat, lon]) => ({ lat, lon }));
  net.answer = ({ q }) => {
    const [, r, c] = q.match(/around:(\d+),([\d.,]+)\)/), n = c.split(',').map(Number), line = [];
    for (let i = 0; i < n.length; i += 2) line.push([n[i], n[i + 1]]);
    assert.ok(line.length <= 1600);
    const inside = line.some((p, i) => i && distToSegment(shape[top], line[i - 1], p).d <= +r);
    return { elements: inside ? [{ type: 'way', id: 7, tags: { maxheight: 'default', 'maxheight:physical': '2.5' }, geometry }] : [] };
  };
  const res = await run(restrictionsOnRoute([], shape, { height: 3, width: 2, length: 6, weight: 3 }));
  assert.deepEqual(res.map((x) => x.id), ['way/7']);
});

test('restrictions: small map moves need no new request; failures wait', async () => {
  const B = (s, w, n, e) => ({ getSouth: () => s, getWest: () => w, getNorth: () => n, getEast: () => e,
    pad: (f) => B(s - (n - s) * f, w - (e - w) * f, n + (n - s) * f, e + (e - w) * f),
    contains: (o) => (Array.isArray(o) ? o[0] >= s && o[0] <= n && o[1] >= w && o[1] <= e : o.getSouth() >= s && o.getNorth() <= n && o.getWest() >= w && o.getEast() <= e) });
  const v = { height: 3, width: 2, length: 6, weight: 3 };
  net.answer = () => ({ elements: [{ type: 'node', id: 1, lat: 45.05, lon: 25.05, tags: { maxheight: '2.2' } }] });
  assert.equal((await run(loadRestrictions(B(45, 25, 45.1, 25.1), v))).length, 1);
  for (let i = 1; i <= 4; i++) assert.equal((await run(loadRestrictions(B(45 + i / 100, 25, 45.1 + i / 100, 25.1), v))).length, 1);
  assert.equal((await run(loadRestrictions(B(45, 25, 45.1, 25.1), { ...v, height: 2 }))).length, 0);
  assert.equal(net.log.length, 1);
  net.answer = () => ({ status: 504 });
  await assert.rejects(run(loadRestrictions(B(46, 25, 46.1, 25.1), v)));
  const n = net.log.length;
  await assert.rejects(run(loadRestrictions(B(46, 25, 46.1, 25.1), v)), (e) => e.retryAt > Date.now());
  assert.equal(net.log.length, n);
});

test('age in Romanian', () => {
  assert.deepEqual([0.5, 1, 5, 21, 30, 24 * 12, 24 * 45].map((h) => ageText(0, h * 3600000)),
    ['de sub o oră', 'de acum o oră', 'de acum 5 ore', 'de acum 21 de ore', 'de ieri', 'de acum 12 zile', 'de acum 45 de zile']);
});
