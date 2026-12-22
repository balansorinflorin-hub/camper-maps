// Downloads the real OpenStreetMap points of interest and marked trails for the app's region into data/,
// one small file per map tile, in the form the app caches. Nothing is invented or guessed: coordinates
// are rounded to 5 decimals (about 1 m) and only the trail tags that the app shows are kept.
//   NODE_USE_ENV_PROXY=1 node tools/snapshot.mjs [poi|trail]
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REGION } from '../js/config.js';
import { ALL_SELECTORS, lon2tile, lat2tile, tile2lon, tile2lat } from '../js/overpass.js';

const SERVERS = ['https://ovp.dresel.systems/api/interpreter', 'https://maps.vk.com/osm/tools/overpass/api/interpreter'];
const BLOCK = 3; // zoom-10 tiles per side of one request
// Answers are kept for a day, so an interrupted run continues where it stopped.
const partial = join(tmpdir(), 'camper-snapshot');
mkdirSync(partial, { recursive: true });
const root = new URL('../data/', import.meta.url);
const kinds = process.argv[2] ? [process.argv[2]] : ['poi', 'trail'];
const r5 = (n) => Math.round(n * 1e5) / 1e5;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const pick = (t = {}) => Object.fromEntries(['sac_scale', 'trail_visibility', 'surface', 'duration'].filter((k) => t[k]).map((k) => [k, t[k]]));
/** Google polyline, 5 decimals: about a quarter of the size of plain coordinates. */
function encode(points) {
  let out = '', la = 0, lo = 0;
  const num = (d) => { let n = d < 0 ? ~(d << 1) : d << 1; for (; n >= 32; n >>= 5) out += String.fromCharCode((32 | (n & 31)) + 63); out += String.fromCharCode(n + 63); };
  for (const p of points) { const a = Math.round(p.lat * 1e5), o = Math.round(p.lon * 1e5); num(a - la); num(o - lo); la = a; lo = o; }
  return out;
}

async function ask(q) {
  let last;
  for (let i = 0; i < 5; i++) {
    try {
      const r = await fetch(SERVERS[i % 2], { method: 'POST', body: new URLSearchParams({ data: q }), headers: { 'User-Agent': 'CamperMaps/1.0 (snapshot)' }, signal: AbortSignal.timeout(200000) });
      const t = await r.text();
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = JSON.parse(t);
      if (j.remark || !Array.isArray(j.elements)) throw new Error(j.remark || 'incomplete');
      return j;
    } catch (e) { last = e; console.log('  retry:', String(e).slice(0, 150)); await sleep(5000 * (i + 1)); }
  }
  throw last;
}

const [[S, W], [N, E]] = REGION.bounds;
const x0 = lon2tile(W), x1 = lon2tile(E), y0 = lat2tile(N), y1 = lat2tile(S);

for (const kind of kinds) {
  const tiles = new Map(); // key -> data; every tile of the area gets a file entry, also when empty
  const f = kind === 'poi' ? 1 : 2; // trail tiles are zoom 11
  for (let x = x0 * f; x < (x1 + 1) * f; x++) for (let y = y0 * f; y < (y1 + 1) * f; y++) tiles.set(`${x}/${y}`, kind === 'poi' ? new Map() : { rels: new Map(), ways: new Map() });
  let oldest = null;
  for (let x = x0; x <= x1; x += BLOCK) for (let y = y0; y <= y1; y += BLOCK) {
    const xe = Math.min(x1, x + BLOCK - 1), ye = Math.min(y1, y + BLOCK - 1);
    const bbox = [tile2lat(ye + 1), tile2lon(x), tile2lat(y), tile2lon(xe + 1)].join(',');
    const q = kind === 'poi'
      ? `[out:json][timeout:180][bbox:${bbox}];(${ALL_SELECTORS.map((s) => s + ';').join('')});out center tags;`
      : `[out:json][timeout:180][bbox:${bbox}];rel[route~"^(hiking|foot)$"]->.r;.r out body;way(r.r);out tags geom;`;
    const saved = join(partial, `${kind}-${x}-${y}-${BLOCK}.json`);
    const have = existsSync(saved) && Date.now() - statSync(saved).mtimeMs < 86400000;
    const j = have ? JSON.parse(readFileSync(saved)) : await ask(q);
    if (!have) writeFileSync(saved, JSON.stringify(j));
    const base = j.osm3s?.timestamp_osm_base;
    if (base && (!oldest || base < oldest)) oldest = base;
    if (kind === 'poi') {
      for (const el of j.elements) {
        const lat = el.lat ?? el.center?.lat, lon = el.lon ?? el.center?.lon;
        if (lat == null) continue;
        tiles.get(`${lon2tile(lon)}/${lat2tile(lat)}`)?.set(`${el.type}/${el.id}`, [el.type, el.id, r5(lat), r5(lon), el.tags || {}]);
      }
    } else {
      const inTiles = new Map(); // way id -> tile keys
      for (const el of j.elements) {
        if (el.type !== 'way' || !el.geometry) continue;
        const way = { id: el.id, tags: pick(el.tags), geom: encode(el.geometry) };
        const keys = new Set(el.geometry.map((p) => `${Math.floor(((p.lon + 180) / 360) * 2048)}/${Math.floor(((1 - Math.asinh(Math.tan((p.lat * Math.PI) / 180)) / Math.PI) / 2) * 2048)}`));
        for (const k of keys) tiles.get(k)?.ways.set(el.id, way);
        inTiles.set(el.id, keys);
      }
      for (const el of j.elements) {
        if (el.type !== 'relation') continue;
        for (const m of el.members || []) for (const k of (m.type === 'way' && inTiles.get(m.ref)) || []) {
          const t = tiles.get(k);
          if (!t) continue;
          if (!t.rels.has(el.id)) t.rels.set(el.id, { id: el.id, tags: el.tags || {}, ways: new Set() });
          t.rels.get(el.id).ways.add(m.ref);
        }
      }
    }
    console.log(kind, x - x0, y - y0, j.elements.length, base);
    if (!have) await sleep(500);
  }
  rmSync(new URL(`${kind}/`, root), { recursive: true, force: true });
  mkdirSync(new URL(`${kind}/`, root), { recursive: true });
  const full = [];
  for (const [k, d] of tiles) {
    const data = kind === 'poi' ? [...d.values()] : { rels: [...d.rels.values()].map((r) => ({ ...r, ways: [...r.ways] })), ways: [...d.ways.values()] };
    if (!(kind === 'poi' ? data.length : data.ways.length)) continue;
    full.push(k);
    writeFileSync(new URL(`${kind}/${k.replace('/', '-')}.json`, root), JSON.stringify(data));
  }
  const meta = existsSync(new URL('index.json', root)) ? JSON.parse(readFileSync(new URL('index.json', root))) : {};
  meta[kind] = { sig: kind === 'poi' ? ALL_SELECTORS.join() : '1', t: Date.parse(oldest), x: [x0 * f, (x1 + 1) * f - 1], y: [y0 * f, (y1 + 1) * f - 1], tiles: full };
  writeFileSync(new URL('index.json', root), JSON.stringify(meta));
  console.log(kind, 'tiles with data', full.length, 'of', tiles.size);
}
