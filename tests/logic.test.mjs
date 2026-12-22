// Pure logic tests: node --test tests/logic.test.mjs
// All coordinates, names and routes here are synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fmtTime, initialBase, validDimension, haversine, distToSegment, parseOsmNumber, esc } from '../js/util.js';
import { normalizeTrip, simplifyShape, sampleShape, bestStopIndex, route, routeErrorText } from '../js/routing.js';
import { Navigator } from '../js/nav.js';
import { weatherView, detailsHTML, findPhotos } from '../js/details.js';
import { BASE_LAYERS, DEFAULT_BASE } from '../js/config.js';

const LAT = 45, LON = 25;
const N = 1 / 111195; // degrees latitude per meter
const E = N / Math.cos((LAT * Math.PI) / 180);
const pt = (north, east) => [LAT + north * N, LON + east * E];

function encode(points) {
  let out = '', pl = 0, po = 0;
  const num = (v) => { let s = '', n = v < 0 ? ~(v << 1) : v << 1; while (n >= 0x20) { s += String.fromCharCode((0x20 | (n & 0x1f)) + 63); n >>= 5; } return s + String.fromCharCode(n + 63); };
  for (const [a, b] of points) { const la = Math.round(a * 1e6), lo = Math.round(b * 1e6); out += num(la - pl) + num(lo - po); pl = la; po = lo; }
  return out;
}
/** Valhalla-like trip: one leg per array of points, a turn in the middle of each leg. */
function trip(legs) {
  return {
    summary: { length: 1, time: 60 * legs.length, has_toll: false, has_highway: false },
    legs: legs.map((pts) => {
      const mid = Math.floor((pts.length - 1) / 2), last = pts.length - 1;
      return { shape: encode(pts), maneuvers: [
        { type: 1, instruction: 'START', begin_shape_index: 0, end_shape_index: mid, time: 30, length: 0.5 },
        { type: 10, instruction: 'DREAPTA', verbal_transition_alert_instruction: 'ALERT', verbal_pre_transition_instruction: 'ACUM', begin_shape_index: mid, end_shape_index: last, time: 30, length: 0.5 },
        { type: 4, instruction: 'Ați ajuns la destinație.', verbal_pre_transition_instruction: 'Ați ajuns la destinație.', begin_shape_index: last, end_shape_index: last, time: 0, length: 0 },
      ] };
    }),
  };
}
const line = (from, to, step = 50) => { const o = []; for (let m = from; from < to ? m <= to : m >= to; m += from < to ? step : -step) o.push(pt(m, 0)); return o; };
function drive(r, positions, speed = 15, acc = 5) {
  const log = { updates: [], off: 0, arrived: 0, wps: [], said: [] };
  globalThis.SpeechSynthesisUtterance = class { constructor(t) { this.text = t; } };
  globalThis.speechSynthesis = { getVoices: () => [], speak: (u) => log.said.push(u.text), cancel() {} };
  const nav = new Navigator(r, { onUpdate: (s) => log.updates.push(s), onOffRoute: () => log.off++, onArrive: () => log.arrived++, onWaypoint: (i) => log.wps.push(i) });
  for (const p of positions) nav.update(p, speed, acc);
  return { nav, ...log, get last() { return log.updates.at(-1); }, log };
}

test('fmtTime never shows 60 minutes', () => {
  assert.equal(fmtTime(7190), '2 h 0 min');
  assert.equal(fmtTime(3599), '1 h 0 min');
  assert.equal(fmtTime(1500), '25 min');
});

test('satellite default replaces the old saved map once, later choices stay', () => {
  const names = Object.keys(BASE_LAYERS);
  assert.ok(names.includes(DEFAULT_BASE) && BASE_LAYERS[DEFAULT_BASE].overlays.length === 2);
  const mk = (o) => ({ o, get(k, d) { return k in o ? o[k] : d; }, set(k, v) { o[k] = v; } });
  const old = mk({ base: 'Hartă rutieră' });
  assert.equal(initialBase(old, names, DEFAULT_BASE, 1), DEFAULT_BASE);
  old.set('base', 'Relief / munte');
  assert.equal(initialBase(old, names, DEFAULT_BASE, 1), 'Relief / munte');
  assert.equal(initialBase(mk({}), names, DEFAULT_BASE, 1), DEFAULT_BASE);
  assert.equal(initialBase(mk({ base: 'nu există', baseRev: 1 }), names, DEFAULT_BASE, 1), DEFAULT_BASE);
});

test('vehicle sizes: empty, zero and absurd values are refused', () => {
  for (const bad of ['', '0', '-3', '33', 'abc', null, undefined, NaN]) assert.equal(validDimension('height', bad), null);
  assert.equal(validDimension('height', '3,2'), 3.2);
  assert.equal(validDimension('weight', 3.5), 3.5);
});

test('OSM numbers: unknown stays unknown', () => {
  assert.equal(parseOsmNumber('3,5 m'), 3.5);
  assert.equal(parseOsmNumber('7500 kg', 't'), 7.5);
  assert.equal(parseOsmNumber('default'), null);
  assert.ok(Math.abs(parseOsmNumber('12\'6"') - 3.81) < 0.01);
});

test('multi-stop trip: shape indexes, stop texts and warnings', () => {
  const stop = pt(1000, 5);
  const r = normalizeTrip(trip([line(0, 1000), line(1000, 2000)]), [pt(0, 0), stop, pt(2000, 0)], 'vehicle', [{ text: 'W' }]);
  assert.equal(r.shape.length, 41);
  assert.deepEqual(r.waypoints, [{ index: 20, ll: stop }]);
  const arrivals = r.maneuvers.filter((m) => m.type === 4);
  assert.equal(arrivals[0].instruction, 'Ajungeți la oprirea 1.');
  assert.equal(arrivals[1].instruction, 'Ați ajuns la destinație.');
  assert.deepEqual([arrivals[0].begin, arrivals[1].begin], [20, 40]);
  assert.deepEqual(r.warnings, ['W']);
});

test('navigation: stop, then destination, and "arrived" only said on arrival', () => {
  const r = normalizeTrip(trip([line(0, 1000), line(1000, 2000)]), [pt(0, 0), pt(1000, 0), pt(2000, 0)]);
  const half = drive(r, line(0, 1700, 15));
  assert.deepEqual(half.wps, [1]);
  assert.equal(half.arrived, 0);
  assert.equal(half.off, 0);
  assert.ok(!half.said.includes('Ați ajuns la destinație.'), half.said.join('|'));
  assert.ok(half.said.includes('Ați ajuns la oprirea 1.'));
  assert.ok(half.said.includes('ACUM'));
  const full = drive(r, line(0, 2000, 15));
  assert.equal(full.arrived, 1);
  assert.equal(full.said.filter((s) => s === 'Ați ajuns la destinație.').length, 1);
  assert.equal(full.last.arrived, true);
});

test('navigation: a stop next to the road counts as reached at the place itself', () => {
  const r = normalizeTrip(trip([line(0, 1000), line(1000, 2000)]), [pt(0, 0), pt(1000, 120), pt(2000, 0)]);
  const d = drive(r, [...line(0, 900, 15), pt(950, 90), pt(990, 110)]);
  assert.deepEqual(d.wps, [1]);
});

test('navigation: loop and out-and-back do not "arrive" at the start', () => {
  const out = [...line(0, 1000), ...line(950, 0)];
  const r = normalizeTrip(trip([out]), [pt(0, 0), pt(0, 0)]);
  // Noise a few meters to the sides, as from a real GPS.
  const noisy = line(0, 1000, 15).map((p, i) => [p[0], p[1] + (i % 2 ? 6 : -6) * E]);
  const d = drive(r, noisy);
  assert.equal(d.arrived, 0);
  assert.ok(Math.abs(d.last.remaining - 1000) < 60, String(d.last.remaining));
  const back = drive(r, [...noisy, ...line(985, 0, 15)]);
  assert.equal(back.arrived, 1);
});

test('navigation: beside the end but far from the road is off route, not arrival', () => {
  const r = normalizeTrip(trip([line(0, 1000)]), []);
  const d = drive(r, [...line(0, 500, 15), pt(1500, 900), pt(1520, 900), pt(1540, 900)]);
  assert.equal(d.arrived, 0);
  assert.equal(d.off, 1);
  assert.equal(d.last.offRoute, true);
  assert.equal(d.last.distToNext, null);
});

test('navigation: vague GPS is not off route; driving back asks for a new route', () => {
  const r = normalizeTrip(trip([line(0, 2000)]), []);
  assert.equal(drive(r, [pt(0, 0), pt(100, 90), pt(120, 90), pt(140, 90)], 15, 120).off, 0);
  assert.ok(drive(r, [...line(0, 1000, 15), ...line(985, 700, 15)]).off >= 1);
});

test('navigation: signal lost in a tunnel resumes further along', () => {
  const r = normalizeTrip(trip([line(0, 5000)]), []);
  const d = drive(r, [...line(0, 500, 15), pt(3500, 0)]);
  assert.ok(Math.abs(d.last.remaining - 1500) < 5);
});

test('walking prompts come close to the turn', () => {
  const r = normalizeTrip(trip([line(0, 1000)]), [], 'foot');
  assert.ok(!drive(r, line(0, 400, 5), 1.2).said.includes('ACUM'));
  assert.ok(drive(r, line(0, 490, 5), 1.2).said.includes('ACUM'));
});

test('simplified shape stays within its tolerance of every bend', () => {
  const zig = Array.from({ length: 3000 }, (_, i) => pt(i * 10, 80 * Math.sin(i / 5)));
  const { pts, tol } = simplifyShape(zig, 8, 1600);
  assert.ok(pts.length < zig.length && pts.length <= 1600);
  for (const p of zig) assert.ok(Math.min(...pts.slice(1).map((q, i) => distToSegment(p, pts[i], q).d)) <= tol + 0.1);
  assert.deepEqual(sampleShape(zig, 10, 50).at(-1), zig.at(-1));
});

test('a new stop goes where the detour is smallest, never after the destination', () => {
  assert.equal(bestStopIndex(pt(0, 0), [pt(5000, 0), pt(9000, 0)], pt(7000, 10)), 1);
  assert.equal(bestStopIndex(pt(0, 0), [pt(5000, 0)], pt(8000, 0)), 0);
  assert.equal(bestStopIndex(null, [pt(5000, 0)], pt(8000, 0)), 0);
});

test('Valhalla request: size limits, costing and readable errors', async () => {
  let sent;
  globalThis.fetch = async (u) => { sent = JSON.parse(new URL(u).searchParams.get('json')); return { ok: true, json: async () => ({ trip: trip([line(0, 1000)]) }) }; };
  const v = { height: 3.3, width: 2.4, length: 8.5, weight: 5 };
  await route([pt(0, 0), pt(1000, 0)], 'vehicle', v, { avoidTolls: true });
  assert.equal(sent.costing, 'truck');
  assert.equal(sent.costing_options.truck.height, 3.3);
  assert.equal(sent.costing_options.truck.use_tolls, 0);
  await route([pt(0, 0), pt(1000, 0)], 'vehicle', { ...v, weight: 3.5 }, {});
  assert.equal(sent.costing, 'auto');
  await route([pt(0, 0), pt(1000, 0)], 'foot', v, {});
  assert.ok(sent.costing_options.pedestrian.max_hiking_difficulty <= 3);
  assert.match(routeErrorText({ status: 400, body: '{"error_code":442,"error":"No path"}' }), /Nu există un traseu/);
  assert.match(routeErrorText(new TypeError('Failed to fetch')), /internet/);
});

const wx = (over = {}) => ({
  utc_offset_seconds: 7200,
  current: { temperature_2m: 10, weather_code: 0, wind_speed_10m: 20, wind_gusts_10m: 30, ...over.current },
  hourly: { time: ['2030-01-01T12:00', '2030-01-01T13:00', '2030-01-03T12:00'], wind_gusts_10m: [35, 45, 200], precipitation_probability: [10, 20, 90], ...over.hourly },
  daily: { sunrise: ['2030-01-01T07:50'], sunset: ['2030-01-01T16:40'], temperature_2m_min: [1], temperature_2m_max: [11] },
});
const NOW = Date.parse('2030-01-01T10:10:00Z');
test('weather: warning also when the strongest gust is the current one', () => {
  assert.match(weatherView(wx({ current: { wind_gusts_10m: 75 } }), NOW), /75 km\/h \(acum\)/);
  assert.match(weatherView(wx(), NOW), /45 km\/h \(13:00\)/);
});
test('weather: missing values are unknown, not zero', () => {
  const h = weatherView(wx({ current: { temperature_2m: null, wind_gusts_10m: null }, hourly: { wind_gusts_10m: [null, null, null], precipitation_probability: [null, null, null] } }), NOW);
  assert.match(h, /<b>–°C<\/b>/);
  assert.match(h, /<b>–<\/b><span>șansă ploaie/);
});

test('details: hostile tags are escaped, phones split, unknown category works', () => {
  const p = { id: 'node/1', type: 'node', osmId: 1, lat: LAT, lon: LON, cat: 'veche', tags: { name: '<img src=x onerror=alert(1)>', website: 'javascript:alert(1)', phone: '+40 000 000 001; +40 000 000 002' } };
  const h = detailsHTML(p, null, false);
  assert.ok(!h.includes('<img src=x'));
  assert.ok(!/href="javascript:/i.test(h));
  assert.match(h, /tel:\+40000000001"/);
  assert.match(h, /tel:\+40000000002"/);
  assert.equal(esc('"'), '&quot;');
});
test('photos: a malformed % in a link does not break the panel', async () => {
  globalThis.fetch = async () => { throw new TypeError('offline'); };
  const ph = await findPhotos({ lat: LAT, lon: LON, tags: { image: 'https://commons.wikimedia.org/wiki/File:TEST%ZZ.jpg' } });
  assert.equal(ph.length, 1);
});
test('distances are sane', () => assert.ok(Math.abs(haversine(pt(0, 0), pt(1000, 0)) - 1000) < 1));

test('un marcaj OSM răuvoitor nu poate ieși din atributul SVG', async () => {
  const { osmcSvg, parseOsmc } = await import('../js/trails.js');
  assert.ok(!osmcSvg(parseOsmc('"/><img src=x onerror=alert(1)>:white')).includes('<img'));
  assert.ok(osmcSvg(parseOsmc('red:white:red_stripe')).includes('#d32f2f'));
});

test('variante: identice se unesc, cel mai ușor nu e mult mai lent', async () => {
  const { pickChoices } = await import('../js/routing.js');
  const mk = (timeS, lengthKm, zig) => ({ timeS, lengthKm, maneuvers: [], shape: Array.from({ length: 40 }, (_, i) => [45 + i * 0.001, 25 + (i % 2) * zig]) });
  const one = pickChoices([mk(100, 10, 0), mk(101, 10.01, 0)]);
  assert.equal(one.length, 1);
  assert.deepEqual(one[0].kinds, ['fast', 'short', 'easy']);
  const r = pickChoices([mk(100, 10, 0.002), mk(150, 14, 0), mk(300, 30, 0), mk(140, 8, 0.004)]);
  assert.deepEqual(r.map((x) => [x.kinds[0], x.timeS]), [['fast', 100], ['short', 140], ['easy', 150]]);
});

test('durate: nicio porțiune mai rapidă decât viteza vehiculului', async () => {
  const { capLeg } = await import('../js/routing.js');
  // 10 km at 130 km/h and 5 km at 50 km/h in one maneuver, then 6 km at 60 km/h.
  const leg = () => ({ maneuvers: [{ length: 15, time: (10 / 130 + 5 / 50) * 3600, begin_shape_index: 0, end_shape_index: 9 }, { length: 6, time: 360, begin_shape_index: 9, end_shape_index: 12 }] });
  const edges = [{ length: 10, speed: 130, begin_shape_index: 0 }, { length: 5, speed: 50, begin_shape_index: 5 }, { length: 6, speed: 60, begin_shape_index: 9 }];
  const a = leg(), added = capLeg(a, 85, edges);
  assert.ok(Math.abs(a.maneuvers[0].time - (10 / 85 + 5 / 50) * 3600) < 0.01);
  assert.equal(a.maneuvers[1].time, 360);
  assert.ok(Math.abs(added - 10 * 3600 * (1 / 85 - 1 / 130)) < 0.01);
  const b = leg(); // without road data: at least the average is possible
  capLeg(b, 80, null);
  assert.ok(Math.abs(b.maneuvers[0].time - (15 / 80) * 3600) < 0.01);
});

test('căutare: diacritice, județ, mărime și distanță', async () => {
  const { indexPlaces, searchPlaces, parseCoords } = await import('../js/places.js');
  const list = indexPlaces({ counties: [['Aaa', 'RO'], ['Bbb', 'RO']], items: [['Testești', 'sat', 45, 25, 0], ['Testești', 'sat', 47, 27, 1], ['Târgu Test', 'oraș', 46, 26, 0, 90000], ['Rîtest', 'sat', 46, 26, 1]] });
  const names = (q, near) => searchPlaces(list, q, near).map((p) => p.name + '/' + p.county);
  assert.deepEqual(names('testesti', [47, 27]), ['Testești/Bbb', 'Testești/Aaa']);
  assert.deepEqual(names('testesti aaa', [47, 27]), ['Testești/Aaa']);
  assert.deepEqual(names('TARGU-TEST'), ['Târgu Test/Aaa']);
  assert.deepEqual(names('râtest'), ['Rîtest/Bbb']);
  assert.deepEqual(names('aaa'), []); // a county alone is not a place
  assert.deepEqual(names('t'), []);
  assert.deepEqual(parseCoords('45.6427, 25.5887'), [45.6427, 25.5887]);
  assert.equal(parseCoords('strada 5, 12'), null);
});

test('ora sosirii', async () => {
  const { fmtArrival } = await import('../js/util.js');
  const now = new Date(2026, 11, 22, 22, 30).getTime();
  assert.equal(fmtArrival(3600, now), '23:30');
  assert.equal(fmtArrival(2 * 3600, now), '00:30 mâine');
});
