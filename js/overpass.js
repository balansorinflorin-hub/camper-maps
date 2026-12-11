// OpenStreetMap data through the Overpass API.
import { OVERPASS, CATEGORIES, categorize } from './config.js?v=20261211223758';
import { fetchJSON, parseOsmNumber, distToSegment } from './util.js?v=20261211223758';

let endpointIdx = 0;

// Public Overpass servers allow only a couple of parallel requests per user, so queue them.
const MAX_PARALLEL = 2;
let running = 0;
const waiting = [];
async function slot() {
  if (running >= MAX_PARALLEL) await new Promise((r) => waiting.push(r));
  running++;
}
function release() {
  running--;
  waiting.shift()?.();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * One request to one Overpass server. Short queries go by GET (survives redirects, which turn a POST
 * into an empty query answered in XML); long ones by POST. A non-JSON answer becomes a readable error.
 */
export async function overpassRequest(url, query, timeoutMs = 40000) {
  const enc = encodeURIComponent(query);
  const opts = enc.length < 6000 ? {} : { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'data=' + enc };
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(opts.method ? url : `${url}?data=${enc}`, { ...opts, signal: ctrl.signal });
    const text = await r.text();
    if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status} ${errText(text)}`), { status: r.status });
    try { return JSON.parse(text); } catch { throw new Error(`răspuns ne-JSON: ${errText(text)}`); }
  } finally {
    clearTimeout(t);
  }
}
const errText = (t) => (t.match(/<remark>([^<]+)/)?.[1] || t.match(/<p><strong[^>]*>[^<]*<\/strong>([^<]+)/)?.[1] || t.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, 160);

/** Run an Overpass QL query: queued, rotating endpoints on failure, one retry round after a pause. */
export async function overpass(query, timeoutMs = 40000) {
  await slot();
  try {
    let lastErr;
    for (let round = 0; round < 2; round++) {
      if (round) await sleep(3000);
      for (let i = 0; i < OVERPASS.length; i++) {
        const idx = (endpointIdx + i) % OVERPASS.length;
        try {
          const res = await overpassRequest(OVERPASS[idx], query, timeoutMs);
          // Overpass can answer 200 with a runtime error (e.g. timeout) and no data.
          if (res.remark && /runtime error|timed out|out of memory/i.test(res.remark) && !(res.elements || []).length) {
            throw new Error(res.remark);
          }
          endpointIdx = idx;
          return res;
        } catch (e) {
          lastErr = e;
        }
      }
    }
    throw lastErr;
  } finally {
    release();
  }
}

const elCenter = (el) => (el.type === 'node' ? [el.lat, el.lon] : el.center ? [el.center.lat, el.center.lon] : null);

// ---------- POIs, cached per zoom-10 tile ----------
const TILE_Z = 10;
const tileCache = new Map(); // key -> Promise<poi[]>

function lon2tile(lon) { return Math.floor(((lon + 180) / 360) * 2 ** TILE_Z); }
function lat2tile(lat) {
  const r = (lat * Math.PI) / 180;
  return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** TILE_Z);
}
function tile2lon(x) { return (x / 2 ** TILE_Z) * 360 - 180; }
function tile2lat(y) {
  const n = Math.PI - (2 * Math.PI * y) / 2 ** TILE_Z;
  return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}

export function tilesForBounds(b) {
  const x0 = lon2tile(b.getWest()), x1 = lon2tile(b.getEast());
  const y0 = lat2tile(b.getNorth()), y1 = lat2tile(b.getSouth());
  const out = [];
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) out.push([x, y]);
  return out;
}

const ALL_SELECTORS = CATEGORIES.flatMap((c) => c.q);

async function loadTile(x, y) {
  const s = tile2lat(y + 1), n = tile2lat(y), w = tile2lon(x), e = tile2lon(x + 1);
  const q = `[out:json][timeout:60][bbox:${s},${w},${n},${e}];(${ALL_SELECTORS.map((sel) => sel + ';').join('')});out center tags;`;
  const res = await overpass(q, 70000);
  const pois = [];
  for (const el of res.elements || []) {
    const tags = el.tags || {};
    const cat = categorize(tags);
    const ll = elCenter(el);
    if (!cat || !ll) continue;
    pois.push({ id: `${el.type}/${el.id}`, type: el.type, osmId: el.id, lat: ll[0], lon: ll[1], cat, tags });
  }
  return pois;
}

/** Returns POIs for the given tiles. Calls onTile(pois) as each tile arrives. */
export async function loadPois(tiles, onTile) {
  // Load sequentially-ish (2 at a time) to be polite to Overpass.
  const queue = [...tiles];
  const worker = async () => {
    while (queue.length) {
      const [x, y] = queue.shift();
      const key = `${x}/${y}`;
      if (!tileCache.has(key)) {
        const p = loadTile(x, y).catch((e) => {
          tileCache.delete(key);
          throw e;
        });
        tileCache.set(key, p);
      }
      onTile(await tileCache.get(key), key);
    }
  };
  await Promise.all([worker(), worker()]);
}

// ---------- Vehicle dimension restrictions ----------
/**
 * Find restrictions (maxheight/maxweight/maxwidth/maxlength/maxaxleload) in bbox that
 * the given vehicle would violate.
 */
export async function loadRestrictions(b, v) {
  const bbox = `${b.getSouth()},${b.getWest()},${b.getNorth()},${b.getEast()}`;
  const q = `[out:json][timeout:40][bbox:${bbox}];(
    nwr[maxheight];nwr["maxheight:physical"];nwr[maxweight];nwr[maxwidth];nwr["maxwidth:physical"];nwr[maxlength];nwr[maxaxleload];
  );out center tags;`;
  return violations(await overpass(q, 50000), v);
}

/**
 * Restrictions the vehicle violates that the route actually uses: a way whose nodes lie on the
 * route (not a road that merely crosses it), or a node (barrier, sign) on the route.
 */
export async function restrictionsOnRoute(points, shape, v) {
  const coords = points.map((p) => `${p[0].toFixed(5)},${p[1].toFixed(5)}`).join(',');
  const f = `[~"^max(height|weight|width|length)"~"."](around:25,${coords})`;
  const q = `[out:json][timeout:120];(way${f};node${f};);out tags geom;`;
  const res = await overpass(q, 130000);
  const near = (p, tol) => {
    for (let i = 1; i < shape.length; i++) if (distToSegment(p, shape[i - 1], shape[i]).d < tol) return true;
    return false;
  };
  res.elements = (res.elements || []).filter((el) => {
    if (el.type === 'node') return near([el.lat, el.lon], 12);
    const g = (el.geometry || []).map((p) => [p.lat, p.lon]);
    if (g.length < 2) return false;
    // Way used by the route: at least two of its nodes lie on the route (a crossing road has one).
    let on = 0, mid = null;
    for (const p of g) if (near(p, 15)) { on++; mid = mid || p; if (on >= 2) break; }
    if (mid) el.center = { lat: mid[0], lon: mid[1] };
    return on >= 2;
  });
  return violations(res, v);
}

function violations(res, v) {
  const out = [];
  for (const el of res.elements || []) {
    const t = el.tags || {};
    const ll = elCenter(el);
    if (!ll) continue;
    const probs = [];
    const h = parseOsmNumber(t.maxheight ?? t['maxheight:physical']);
    const w = parseOsmNumber(t.maxwidth ?? t['maxwidth:physical']);
    const l = parseOsmNumber(t.maxlength);
    const wt = parseOsmNumber(t.maxweight, 't');
    if (h && h < v.height + 0.05) probs.push(`înălțime max ${h.toFixed(2)} m`);
    if (w && w < v.width + 0.05) probs.push(`lățime max ${w.toFixed(2)} m`);
    if (l && l < v.length) probs.push(`lungime max ${l.toFixed(1)} m`);
    if (wt && wt < v.weight) probs.push(`greutate max ${wt} t`);
    if (probs.length) out.push({ id: `${el.type}/${el.id}`, lat: ll[0], lon: ll[1], probs, name: t.name || t.ref || '' });
  }
  return out;
}

// ---------- Road + speed limit at a position ----------
const ROAD_RE = '^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service|road|motorway_link|trunk_link|primary_link|secondary_link|tertiary_link|track)$';

export async function roadsAt(lat, lon) {
  const q = `[out:json][timeout:10];
way(around:30,${lat},${lon})[highway~"${ROAD_RE}"];out tags geom;
way(around:120,${lat},${lon})[building];out count;
is_in(${lat},${lon})->.a;area.a[admin_level=2]["ISO3166-1"];out tags;`;
  const res = await overpass(q, 12000);
  const ways = [], areas = [];
  let buildings = 0;
  for (const el of res.elements || []) {
    if (el.type === 'way') ways.push(el);
    else if (el.type === 'count') buildings = +el.tags?.ways || +el.tags?.total || 0;
    else if (el.type === 'area') areas.push(el);
  }
  const country = areas.find((a) => a.tags?.['ISO3166-1'])?.tags['ISO3166-1'] || null;
  return { ways, buildings, country };
}

// ---------- Hiking routes ----------
export async function hikingRoutesNear(lat, lon, radius = 60) {
  const q = `[out:json][timeout:20];way(around:${radius},${lat},${lon})->.w;rel(bw.w)[route~"^(hiking|foot)$"];out tags;`;
  const res = await overpass(q, 25000);
  return (res.elements || []).map((r) => ({ id: r.id, tags: r.tags || {} }));
}

export async function hikingRouteGeometry(id) {
  const q = `[out:json][timeout:30];rel(${id});out tags;way(r);out tags geom;`;
  const res = await overpass(q, 35000);
  const els = res.elements || [];
  return {
    tags: els.find((e) => e.type === 'relation')?.tags || {},
    ways: els.filter((w) => w.type === 'way' && w.geometry).map((w) => ({ tags: w.tags || {}, geom: w.geometry.map((p) => [p.lat, p.lon]) })),
  };
}

// ---------- POIs near a route ----------
/** POIs from chosen categories within `radius` m of a simplified route polyline. */
export async function poisAlongRoute(points, catIds, radius = 1500) {
  const cats = CATEGORIES.filter((c) => catIds.includes(c.id));
  if (!cats.length || points.length < 2) return [];
  const coords = points.map((p) => `${p[0].toFixed(5)},${p[1].toFixed(5)}`).join(',');
  const sels = cats.flatMap((c) => c.q).map((s) => `${s}(around:${radius},${coords});`).join('');
  const res = await overpass(`[out:json][timeout:90];(${sels});out center tags;`, 100000);
  const out = [];
  for (const el of res.elements || []) {
    const tags = el.tags || {};
    const cat = categorize(tags);
    const ll = elCenter(el);
    if (!cat || !ll || !catIds.includes(cat)) continue;
    out.push({ id: `${el.type}/${el.id}`, type: el.type, osmId: el.id, lat: ll[0], lon: ll[1], cat, tags });
  }
  return out;
}
