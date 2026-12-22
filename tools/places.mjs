// Run tools/snapshot.mjs first.
// Builds data/places.json, the list behind search-as-you-type: real localities and natural
// places from OpenStreetMap and sights from Wikidata, each with its county. Nothing is added by hand.
//   NODE_USE_ENV_PROXY=1 node tools/places.mjs
import { readdirSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REGION } from '../js/config.js';

const SERVERS = ['https://ovp.dresel.systems/api/interpreter', 'https://maps.vk.com/osm/tools/overpass/api/interpreter'];
const partial = join(tmpdir(), 'camper-places'); // answers are kept for a day, so a rerun continues
mkdirSync(partial, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const [[S, W], [N, E]] = REGION.bounds;

async function ask(name, q) {
  const f = join(partial, name + '.json');
  if (existsSync(f) && Date.now() - statSync(f).mtimeMs < 86400000) return JSON.parse(readFileSync(f));
  let last;
  for (let i = 0; i < 6; i++) {
    try {
      const r = await fetch(SERVERS[i % 3 === 2 ? 1 : 0], { method: 'POST', body: new URLSearchParams({ data: q }), headers: { 'User-Agent': 'CamperMaps/1.1 (snapshot)' }, signal: AbortSignal.timeout(110000) });
      const j = JSON.parse(await r.text());
      if (j.remark || !Array.isArray(j.elements)) throw new Error(j.remark || 'incomplete');
      writeFileSync(f, JSON.stringify(j));
      console.log(name, j.elements.length);
      return j;
    } catch (e) { last = e; console.log(name, 'retry:', String(e).slice(0, 100)); await sleep(4000 * (i + 1)); }
  }
  throw last;
}

/** What a place is, as shown in the list; null = not listed. */
function kindOf(t) {
  if (t.place) return { city: 'oraș', town: 'oraș', village: 'sat', hamlet: 'cătun', suburb: 'cartier' }[t.place];
  if (t.natural === 'peak') return 'vârf';
  if (t.mountain_pass === 'yes') return 'pas montan';
  if (t.natural === 'cave_entrance') return 'peșteră';
  if (t.natural === 'beach') return 'plajă';
  if (t.waterway === 'waterfall') return 'cascadă';
  if (t.natural === 'water') return 'lac';
  if (t.amenity === 'monastery' || t.historic === 'monastery') return 'mănăstire';
  if (t.historic === 'castle') return 'castel';
  if (['fort', 'citywalls'].includes(t.historic)) return 'cetate';
  if (['ruins', 'archaeological_site'].includes(t.historic)) return 'ruine';
  if (['alpine_hut', 'wilderness_hut'].includes(t.tourism)) return t.tourism === 'alpine_hut' ? 'cabană' : 'refugiu';
  if (t.tourism === 'camp_site') return 'camping';
  if (t.tourism === 'caravan_site') return 'loc pentru autorulote';
  if (t.tourism === 'museum') return 'muzeu';
  if (t.tourism === 'viewpoint') return 'belvedere';
  if (t.tourism === 'zoo') return 'grădină zoologică';
  if (t.tourism === 'theme_park' || t.leisure === 'water_park') return 'parc de distracții';
  if (t.tourism === 'attraction') return 'atracție';
  if (t.aeroway === 'aerodrome') return 'aeroport';
  if (t.railway === 'station') return 'gară';
  if (t.shop === 'mall') return 'mall';
  return null;
}

const counties = (await ask('counties', `[out:json][timeout:170][bbox:${S},${W},${N},${E}];rel[boundary=administrative][admin_level=4][name]["ISO3166-2"~"^(RO|MD)-"];out geom;`))
  .elements.map((r) => {
    const seg = [];
    for (const m of r.members) if (m.type === 'way' && m.role !== 'inner' && m.geometry) for (let i = 1; i < m.geometry.length; i++) seg.push([m.geometry[i - 1], m.geometry[i]]);
    const lats = seg.flatMap(([a, b]) => [a.lat, b.lat]), lons = seg.flatMap(([a, b]) => [a.lon, b.lon]);
    const ext = (l, f) => l.reduce((p, q) => f(p, q));
    return { name: r.tags['name:ro'] || r.tags.name, cc: r.tags['ISO3166-2'].slice(0, 2), seg, s: ext(lats, Math.min), n: ext(lats, Math.max), w: ext(lons, Math.min), e: ext(lons, Math.max) };
  });
console.log('counties', counties.length, counties.map((c) => c.name).join(', '));
const inside = (c, la, lo) => {
  if (la < c.s || la > c.n || lo < c.w || lo > c.e) return false;
  let odd = false;
  for (const [a, b] of c.seg) if ((a.lat > la) !== (b.lat > la) && lo < a.lon + ((la - a.lat) / (b.lat - a.lat)) * (b.lon - a.lon)) odd = !odd;
  return odd;
};

// Small areas, only where Romania or Moldova is; localities and other places separately.
const jobs = [];
const grid = (name, nx, ny, body) => {
  for (let x = 0; x < nx; x++) for (let y = 0; y < ny; y++) {
    const s = S + ((N - S) * y) / ny, w = W + ((E - W) * x) / nx, n = S + ((N - S) * (y + 1)) / ny, e = W + ((E - W) * (x + 1)) / nx;
    if (!counties.some((c) => c.s < n && c.n > s && c.w < e && c.e > w)) continue;
    jobs.push([`${name}-${x}-${y}`, `[out:json][timeout:100][bbox:${[s, w, n, e].map((v) => v.toFixed(4)).join(',')}];${body}`]);
  }
};
grid('loc', 6, 4, 'node[place~"^(city|town|village|hamlet|suburb)$"][name];out;');
grid('nat', 6, 4, '(node[natural~"^(peak|cave_entrance|beach)$"][name];nwr[natural=water][wikidata][name];node[mountain_pass=yes][name];node[waterway=waterfall][name];);out tags center;');
// Castles, monasteries, museums and other sights come from Wikidata (CC0): the same search in
// OpenStreetMap over such an area is too heavy for the public servers.
const SIGHTS = { castel: ['Q23413', 'Q751876'], palat: ['Q16560'], cetate: ['Q57831', 'Q88291'], mănăstire: ['Q44613'], muzeu: ['Q33506'], 'grădină zoologică': ['Q43501'], aeroport: ['Q1248784'], atracție: ['Q570116'] };
async function sights(kind, types) {
  const f = join(partial, `wd-${types[0]}.json`);
  if (existsSync(f)) return JSON.parse(readFileSync(f));
  const q = `SELECT ?i ?ro ?en ?c (SAMPLE(?p) AS ?pt) WHERE { VALUES ?t { ${types.map((t) => 'wd:' + t).join(' ')} } VALUES ?land { wd:Q218 wd:Q217 }
    ?i wdt:P31/wdt:P279* ?t; wdt:P17 ?land; wdt:P625 ?p. FILTER NOT EXISTS { ?i wdt:P576 [] }
    OPTIONAL { ?i rdfs:label ?ro. FILTER(LANG(?ro) = "ro") } OPTIONAL { ?i rdfs:label ?en. FILTER(LANG(?en) = "en") } } GROUP BY ?i ?ro ?en ?c`;
  const r = await fetch('https://query.wikidata.org/sparql?format=json&query=' + encodeURIComponent(q), { headers: { 'User-Agent': 'CamperMaps/1.1 (snapshot)' }, signal: AbortSignal.timeout(70000) });
  if (!r.ok) throw new Error(`Wikidata ${kind}: HTTP ${r.status}`);
  const elements = (await r.json()).results.bindings.map((b) => {
    const [, lon, lat] = b.pt.value.match(/Point\(([-\d.]+) ([-\d.]+)\)/);
    return { lat: +lat, lon: +lon, kind, tags: { name: b.ro?.value || b.en?.value } };
  }).filter((e) => e.tags.name);
  console.log(kind, elements.length);
  writeFileSync(f, JSON.stringify({ elements }));
  return { elements };
}

const results = [];
// Campsites, huts and viewpoints are already in the points shipped with the app.
const poi = new URL('../data/poi/', import.meta.url);
results.push({ elements: readdirSync(poi).flatMap((f) => JSON.parse(readFileSync(new URL(f, poi)))).map(([, , lat, lon, tags]) => ({ lat, lon, tags })).filter((e) => e.tags.name && e.tags.tourism) });
for (const [kind, types] of Object.entries(SIGHTS)) { results.push(await sights(kind, types)); await sleep(1000); }
await Promise.all([0, 1].map(async (w) => { for (let i = w; i < jobs.length; i += 2) { results.push(await ask(...jobs[i])); await sleep(400); } }));
const seen = new Set(), items = [];
let oldest = null;
for (const j of results) {
  const base = j.osm3s?.timestamp_osm_base;
  if (base && (!oldest || base < oldest)) oldest = base;
  for (const el of j.elements) {
    const t = el.tags || {}, kind = el.kind || kindOf(t), lat = el.lat ?? el.center?.lat, lon = el.lon ?? el.center?.lon;
    const name = (t['name:ro'] || t.name || '').trim();
    if (!kind || lat == null || !name) continue;
    const c = counties.findIndex((x) => inside(x, lat, lon));
    if (c < 0) continue; // outside Romania and Moldova
    // The same thing is often mapped twice (a point and its building).
    const key = `${name}|${kind === 'palat' ? 'castel' : kind}|${lat.toFixed(2)}|${lon.toFixed(2)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const row = [name, kind, +lat.toFixed(5), +lon.toFixed(5), c];
    const pop = parseInt(String(t.population || '').replace(/[\s.,]/g, ''), 10);
    if (pop > 0) row.push(pop);
    items.push(row);
  }
}
items.sort((a, b) => (b[5] || 0) - (a[5] || 0) || a[0].localeCompare(b[0], 'ro'));
const out = { t: Date.parse(oldest), counties: counties.map((c) => [c.name, c.cc]), items };
writeFileSync(new URL('../data/places.json', import.meta.url), JSON.stringify(out));
const n = {};
for (const i of items) n[i[1]] = (n[i[1]] || 0) + 1;
console.log(items.length, n);
