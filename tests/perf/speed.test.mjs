// Drives a SYNTHETIC road through the speed-limit code: no wrong limit, few requests, no stale limit.
//   node --test tests/perf/speed.test.mjs        (CAMPER_ROOT=<dir> runs it on another copy of the app)
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(process.env.CAMPER_ROOT || path.join(import.meta.dirname, '../..'));
const V = fs.readFileSync(path.join(root, 'js/app.js'), 'utf8').match(/\?v=\w+/)[0];
mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1.7e12 });
const mod = (f) => import(pathToFileURL(path.join(root, 'js', f)).href + V);
const { SpeedWatcher } = await mod('speed.js');
const { distToSegment, haversine } = await mod('util.js');

// ---------- Synthetic country: x, y in metres from a corner ----------
const LAT0 = 45, KX = 111195 * Math.cos((LAT0 * Math.PI) / 180);
const at = (x, y) => [LAT0 + y / 111195, 25 + x / KX];
const line = (x0, y0, x1, y1, step = 50) => { const n = Math.max(1, Math.round(Math.hypot(x1 - x0, y1 - y0) / step)); return Array.from({ length: n + 1 }, (_, i) => at(x0 + ((x1 - x0) * i) / n, y0 + ((y1 - y0) * i) / n)); };
const roads = [];
const road = (tags, geom) => roads.push({ type: 'way', id: roads.length + 1, tags, geometry: geom.map(([lat, lon]) => ({ lat, lon })), g: geom });
const seg = [['90', 0], [null, 2000], ['50', 3000], [null, 4000], ['70', 6000], ['90', 7000]];
seg.forEach(([ms, x], i) => road({ highway: 'primary', ref: 'DN-TEST', ...(ms ? { maxspeed: ms } : {}) }, line(x, 0, seg[i + 1]?.[1] ?? 12000, 0)));
for (let x = 250; x < 12000; x += 500) road({ highway: 'residential', maxspeed: '30', name: 'crossing' }, line(x, -300, x, 300));
road({ highway: 'service', maxspeed: '10', name: 'parallel' }, line(5000, 20, 11000, 20));
const buildings = [];
for (let x = 2500; x < 5000; x += 25) buildings.push(at(x, 45), at(x, -45)); // a village
const nB = (p) => buildings.filter((b) => haversine(p, b) < 120).length;
const truth = (x) => { const ms = seg.filter(([, s]) => s <= x).at(-1)[0]; return ms ? +ms : nB(at(x, 0)) >= 8 ? 50 : 90; };

const net = { down: false, log: [] };
globalThis.fetch = async (url, opts) => {
  const q = opts?.body ? decodeURIComponent(opts.body.slice(5)) : new URL(url).searchParams.get('data');
  net.log.push(q);
  await new Promise((r) => setTimeout(r, 900));
  if (net.down) return new Response('busy', { status: 504 });
  const elements = [];
  for (const st of q.split(';')) {
    const m = st.match(/^\s*way\(around:(\d+),([\d.]+),([\d.]+)\)/);
    if (!m) continue;
    const c = [+m[2], +m[3]];
    if (/highway/.test(st)) elements.push(...roads.filter((w) => w.g.some((p, i) => i && distToSegment(c, w.g[i - 1], p).d <= +m[1])).map(({ g, ...w }) => w));
    if (/building/.test(st)) elements.push({ type: 'count', id: 0, tags: { ways: String(nB(c)), total: String(nB(c)) } });
  }
  if (/is_in/.test(q)) elements.push({ type: 'area', id: 1, tags: { 'ISO3166-1': 'RO' } });
  return new Response(JSON.stringify({ elements }));
};
const flush = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };
let seed = 5; const noise = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296 - 0.5) * 8; // ±4 m

async function drive(w, x0, x1, v, onFix) {
  for (let x = x0; x < x1; x += v) {
    const [lat, lon] = at(x + noise(), noise());
    w.update({ timestamp: Date.now(), coords: { latitude: lat, longitude: lon, speed: v, heading: 90, accuracy: 6 } });
    await flush();
    onFix(x);
    mock.timers.tick(1000);
    await flush();
  }
}

test('12 km drive: every limit shown belongs to the road driven, with few requests', async () => {
  net.log.length = 0;
  let shown; const w = new SpeedWatcher(() => false, (s) => { shown = s; });
  const wrong = []; let unknown = 0, n = 0;
  await drive(w, 5, 11900, 22, (x) => {
    n++;
    if (shown.limit == null) { unknown++; return; }
    // At a sign, GPS noise allows either side; an estimated limit may change up to 130 m late or early.
    const ok = [-130, -60, 0, 60, 130].map((d) => (Math.abs(d) <= 10 || !shown.exact ? truth(Math.max(0, x + d)) : null)).concat(truth(Math.max(0, x - 15)), truth(x + 15));
    if (!ok.includes(shown.limit)) wrong.push([x, shown.limit, truth(x)]);
  });
  console.log(JSON.stringify({ sim: '12 km', fixes: n, requests: net.log.length, wrongFixes: wrong.length, unknownFixes: unknown }));
  assert.deepEqual(wrong, []);
  assert.ok(unknown < 6, `unknown at ${unknown} fixes`);
  assert.ok(net.log.length <= 25, `${net.log.length} requests`);
});

test('servers down: the limit becomes unknown instead of staying at the old value', async () => {
  let shown; const w = new SpeedWatcher(() => false, (s) => { shown = s; });
  await drive(w, 7000, 7100, 22, () => {});
  assert.equal(shown.limit, 90);
  net.down = true;
  await drive(w, 1200, 1900, 22, () => {}); // elsewhere, nothing downloaded there
  assert.equal(shown.limit, undefined);
  net.log.length = 0;
  await drive(w, 1200, 1900, 5, () => {});
  assert.ok(net.log.length <= 24, `${net.log.length} requests in 140 s of outage`);
  net.down = false;
});

test('no GPS fix for 15 s: speed and limit disappear', async () => {
  mock.timers.tick(700000);
  let shown; const w = new SpeedWatcher(() => false, (s) => { shown = s; });
  await drive(w, 7000, 7200, 22, () => {});
  assert.equal(shown.limit, 90);
  mock.timers.tick(16000);
  assert.equal(shown.speed, undefined);
  assert.equal(shown.limit, undefined);
});

if (!process.env.CAMPER_ROOT) test('limit from road tags', async () => {
  const { limitFor } = await mod('speed.js');
  const at = (t, o) => limitFor(t, { country: 'RO', heavy: false, urban: false, ...o });
  assert.deepEqual(at({ highway: 'primary', 'maxspeed:forward': '50', 'maxspeed:backward': '80' }, { forward: false }), { limit: 80, exact: true });
  assert.deepEqual(at({ highway: 'primary', maxspeed: 'RO:rural' }), { limit: 90, exact: true });
  assert.deepEqual(at({ highway: 'primary', maxspeed: 'signals' }), { limit: 90, exact: false });
  assert.deepEqual(at({ highway: 'primary', maxspeed: 'RO:something' }), { limit: 90, exact: false }, 'an unknown zone is an estimate, not "from OSM"');
  assert.deepEqual(at({ highway: 'primary' }, { country: 'HU' }), { limit: null, exact: false }, 'no Romanian rules abroad');
  assert.deepEqual(at({ highway: 'primary', maxspeed: '70' }, { country: null }), { limit: 70, exact: true });
  assert.deepEqual(at({ highway: 'motorway', maxspeed: '130' }, { heavy: true }), { limit: 110, exact: false });
  assert.deepEqual(at({ highway: 'motorway', maxspeed: '130', 'maxspeed:hgv': '90' }, { heavy: true }), { limit: 90, exact: true });
});
