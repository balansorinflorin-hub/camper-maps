// OpenStreetMap data through the Overpass API.
import { OVERPASS, CATEGORIES, categorize } from './config.js?v=20261222094649';
import { parseOsmNumber, distToSegment } from './util.js?v=20261222094649';
import { simplifyShape } from './routing.js?v=20261222094649';
import { TileSource } from './cache.js?v=20261222094649';

// ---------- Request queue ----------
// Public Overpass servers allow only a couple of parallel requests per user. Bulk map data may use two
// slots; what the user asked for, and the speed limit, never wait behind it.
const LIMIT = { bulk: 2, user: 3, high: 4 };
const ORDER = { high: 0, user: 1, bulk: 2 };
const PER_SERVER = 2;
let running = 0;
const waiting = [];
function pump() {
  while (waiting.length && running < LIMIT[waiting[0].priority]) {
    const w = waiting.shift();
    if (w.wanted && !w.wanted()) { w.bad(Object.assign(new Error('nu mai e nevoie'), { dropped: true })); continue; }
    running++;
    w.ok();
  }
}
function slot(priority, wanted) {
  return new Promise((ok, bad) => {
    let i = waiting.findIndex((w) => ORDER[w.priority] > ORDER[priority]);
    if (i < 0) i = waiting.length;
    waiting.splice(i, 0, { priority, wanted, ok, bad });
    pump();
  });
}
function release() {
  running--;
  pump();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A server that failed or said "too busy" is left alone for a while, longer each time.
const health = OVERPASS.map(() => ({ until: 0, fails: 0, busy: 0 }));
let lastGood = 0;
function coolDown(h, e) {
  if (e.status === 400) return; // the query, not the server
  h.fails++;
  h.network = !e.status && !e.serverRemark;
  const base = e.serverRemark ? 10000 : e.status === 429 ? 30000 : e.status >= 500 ? 20000 : 45000;
  h.until = Date.now() + Math.min(600000, base * 2 ** (h.fails - 1));
}
// Failures caused by our own lost connection say nothing about the servers.
globalThis.addEventListener?.('online', () => { for (const h of health) if (h.network) { h.until = 0; h.fails = 0; } });
/** Best server not tried yet: healthy, not already busy with our requests, last good one first. */
function pickServer(tried, force) {
  const now = Date.now();
  const all = OVERPASS.map((_, i) => (lastGood + i) % OVERPASS.length).filter((i) => !tried.has(i));
  const ok = all.filter((i) => health[i].until <= now);
  if (ok.length) return ok.find((i) => health[i].busy < PER_SERVER) ?? ok[0];
  if (force && all.length) return all.sort((a, b) => health[a].until - health[b].until)[0];
  return -1;
}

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

/**
 * Run an Overpass QL query: queued by priority, trying other servers on failure.
 * opts: timeout in ms, or { timeoutMs, priority: 'high' | 'user' | 'bulk', wanted, maxTries }.
 * `wanted()` returning false drops a request that has not been sent yet (error.dropped).
 * When every server is resting, 'bulk' fails at once with error.retryAt; the others still try one.
 */
export async function overpass(query, opts = 40000) {
  const { timeoutMs = 40000, priority = 'user', wanted = null, maxTries = OVERPASS.length } = typeof opts === 'number' ? { timeoutMs: opts } : opts;
  await slot(priority, wanted);
  try {
    let lastErr = null;
    const tried = new Set();
    const attempt = async (idx) => {
      const h = health[idx];
      tried.add(idx);
      h.busy++;
      try {
        const res = await overpassRequest(OVERPASS[idx], query, timeoutMs);
        // Overpass can answer 200 with a runtime error (e.g. timeout). Whatever elements came before it
        // are incomplete, and incomplete data would look like "nothing here".
        if (res.remark && /runtime error|timed out|out of memory/i.test(res.remark)) throw Object.assign(new Error(res.remark), { serverRemark: true });
        if (!Array.isArray(res.elements)) throw new Error('răspuns incomplet');
        h.fails = 0; h.until = 0;
        lastGood = idx;
        return res;
      } catch (e) {
        lastErr = e;
        if (globalThis.navigator?.onLine !== false) coolDown(h, e);
        return null;
      } finally {
        h.busy--;
      }
    };
    while (tried.size < maxTries) {
      if (globalThis.navigator?.onLine === false) { lastErr = Object.assign(new Error('fără internet'), { offline: true }); break; }
      const idx = pickServer(tried, priority !== 'bulk' && !tried.size);
      if (idx < 0) break;
      const res = await attempt(idx);
      if (res) return res;
    }
    // The user is waiting for this one: a last try, on the server expected back first.
    if (priority === 'user' && !lastErr?.offline) {
      await sleep(3000);
      const res = await attempt(pickServer(new Set(), true));
      if (res) return res;
    }
    const err = lastErr || new Error('toate serverele Overpass sunt ocupate');
    if (!err.offline) err.retryAt = Math.min(...health.map((h) => h.until));
    throw err;
  } finally {
    release();
  }
}

const elCenter = (el) => (el.type === 'node' ? [el.lat, el.lon] : el.center ? [el.center.lat, el.center.lon] : null);

// ---------- POIs, cached per zoom-10 tile ----------
const TILE_Z = 10;

export function lon2tile(lon) { return Math.floor(((lon + 180) / 360) * 2 ** TILE_Z); }
export function lat2tile(lat) {
  const r = (lat * Math.PI) / 180;
  return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** TILE_Z);
}
export function tile2lon(x) { return (x / 2 ** TILE_Z) * 360 - 180; }
export function tile2lat(y) {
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

// Skip selectors already covered by a wider one ([amenity=fuel] covers [amenity=fuel][lpg]).
const RAW_SELECTORS = [...new Set(CATEGORIES.flatMap((c) => c.q))];
export const ALL_SELECTORS = RAW_SELECTORS.filter((s) => !RAW_SELECTORS.some((o) => o !== s && s.startsWith(o + '[')));

function toPoi(type, id, lat, lon, tags) {
  const cat = categorize(tags);
  return cat && { id: `${type}/${id}`, type, osmId: id, lat, lon, cat, tags };
}

export const poiTiles = new TileSource({
  name: 'poi',
  sig: ALL_SELECTORS.join(),
  ttl: 7 * 86400000,
  isEmpty: (d) => !d.length,
  decode: (d) => d.map((r) => toPoi(...r)).filter(Boolean),
  async fetchTile(key, wanted) {
    const [x, y] = key.split('/').map(Number);
    const s = tile2lat(y + 1), n = tile2lat(y), w = tile2lon(x), e = tile2lon(x + 1);
    const q = `[out:json][timeout:60][bbox:${s},${w},${n},${e}];(${ALL_SELECTORS.map((sel) => sel + ';').join('')});out center tags;`;
    const res = await overpass(q, { timeoutMs: 65000, priority: 'bulk', wanted });
    const out = [];
    for (const el of res.elements) {
      const ll = elCenter(el);
      if (ll) out.push([el.type, el.id, ll[0], ll[1], el.tags || {}]);
    }
    return out;
  },
});

/** Load POIs of the given [x, y] tiles, saved copies first. See TileSource.load for the callbacks and result. */
export function loadPois(tiles, onTile, onCached) {
  return poiTiles.load(tiles.map(([x, y]) => `${x}/${y}`), onTile, onCached);
}

// ---------- Vehicle dimension restrictions ----------
/**
 * Find restrictions (maxheight/maxweight/maxwidth/maxlength/maxaxleload) in bbox that
 * the given vehicle would violate.
 */
export async function loadRestrictions(b, v) {
  const now = Date.now();
  if (!restrArea || now - restrArea.t > RESTR_TTL || !restrArea.b.contains(b)) {
    if (restrFail && now < restrFail) throw Object.assign(new Error('serverele sunt ocupate'), { retryAt: restrFail });
    // Ask for a margin around the screen, so small moves need no new request.
    const area = b.pad(b.getNorth() - b.getSouth() < 0.2 ? 0.5 : 0.1);
    const bbox = [area.getSouth(), area.getWest(), area.getNorth(), area.getEast()].map((x) => x.toFixed(5)).join(',');
    restrWanted = b;
    if (!restrInflight || !restrInflight.b.contains(b)) {
      const q = `[out:json][timeout:40][bbox:${bbox}];(
    nwr[maxheight];nwr["maxheight:physical"];nwr[maxweight];nwr[maxwidth];nwr["maxwidth:physical"];nwr[maxlength];
  );out center tags;`;
      const job = { b: area };
      job.p = overpass(q, { timeoutMs: 50000, wanted: () => area.contains(restrWanted) })
        .then((res) => { restrArea = { b: area, t: Date.now(), res }; restrFail = 0; })
        .catch((e) => { if (!e.dropped) restrFail = Math.max(Date.now() + 30000, e.retryAt || 0); throw e; })
        .finally(() => { if (restrInflight === job) restrInflight = null; });
      restrInflight = job;
    }
    const job = restrInflight;
    await job.p;
    if (!restrArea?.b.contains(b)) throw Object.assign(new Error('zona s-a schimbat'), { dropped: true });
  }
  return violations({ elements: restrArea.res.elements.filter((el) => { const c = elCenter(el); return c && b.contains(c); }) }, v);
}
const RESTR_TTL = 3600000;
let restrArea = null, restrInflight = null, restrWanted = null, restrFail = 0;

/**
 * Restrictions the vehicle violates that the route actually uses: a way whose nodes lie on the
 * route (not a road that merely crosses it), or a node (barrier, sign) on the route.
 */
export async function restrictionsOnRoute(points, shape, v) {
  // The server searches around a simplified line. The search radius includes how far that line may be
  // from the real route, so bends cannot hide a restriction. (`points`, evenly spaced, is not used:
  // straight lines between them cut hairpins by more than the radius.)
  const { pts: line, tol } = simplifyShape(shape, 8, 1600);
  const coords = line.map((p) => `${p[0].toFixed(5)},${p[1].toFixed(5)}`).join(',');
  const f = `[~"^max(height|weight|width|length)"~"."](around:${Math.ceil(17 + tol)},${coords})`;
  const q = `[out:json][timeout:120];(way${f};node${f};);out tags geom;`;
  const res = await overpass(q, 130000);
  const near = nearLine(shape, 15);
  const elements = res.elements.filter((el) => {
    if (el.type === 'node') return near([el.lat, el.lon], 12);
    const g = (el.geometry || []).map((p) => [p.lat, p.lon]);
    if (g.length < 2) return false;
    // Way used by the route: at least two of its nodes lie on the route (a crossing road has one).
    let on = 0, mid = null;
    for (const p of g) if (near(p, 15)) { on++; mid = mid || p; if (on >= 2) break; }
    if (mid) el.center = { lat: mid[0], lon: mid[1] };
    return on >= 2;
  });
  return violations({ elements }, v);
}

const M_PER_DEG = 111195;
/** Test "is p within tol metres of the line", through a grid of the line's segments (tol <= maxTol). */
export function nearLine(shape, maxTol) {
  const C = 0.004, grid = new Map();
  const cell = (la, lo) => la * 100000 + lo;
  for (let i = 1; i < shape.length; i++) {
    const a = shape[i - 1], b = shape[i];
    const mLat = (maxTol / M_PER_DEG) * 1.05;
    const mLon = mLat / Math.cos((Math.max(Math.abs(a[0]), Math.abs(b[0])) * Math.PI) / 180);
    const la1 = Math.floor((Math.max(a[0], b[0]) + mLat) / C), lo1 = Math.floor((Math.max(a[1], b[1]) + mLon) / C);
    for (let la = Math.floor((Math.min(a[0], b[0]) - mLat) / C); la <= la1; la++) {
      for (let lo = Math.floor((Math.min(a[1], b[1]) - mLon) / C); lo <= lo1; lo++) {
        const c = cell(la, lo), l = grid.get(c);
        if (l) l.push(i); else grid.set(c, [i]);
      }
    }
  }
  return (p, tol) => {
    const l = grid.get(cell(Math.floor(p[0] / C), Math.floor(p[1] / C)));
    return !!l && l.some((i) => distToSegment(p, shape[i - 1], shape[i]).d < tol);
  };
}

// maxheight=default together with maxheight:physical=2.5 still means 2.5 m.
const lowest = (...vals) => vals.map((x) => parseOsmNumber(x)).filter(Boolean).sort((a, b) => a - b)[0] ?? null;

function violations(res, v) {
  const out = [];
  for (const el of res.elements) {
    const t = el.tags || {};
    const ll = elCenter(el);
    if (!ll) continue;
    const probs = [];
    const h = lowest(t.maxheight, t['maxheight:physical']);
    const w = lowest(t.maxwidth, t['maxwidth:physical']);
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

// ---------- Roads around a position, for the speed limit ----------
export const ROAD_RE = '^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service|road|motorway_link|trunk_link|primary_link|secondary_link|tertiary_link|track)$';
const roadRe = new RegExp(ROAD_RE);
const LOOKUP = { timeoutMs: 12000, priority: 'high', maxTries: 3 };
const BUILDINGS = (p) => `way(around:120,${p[0].toFixed(6)},${p[1].toFixed(6)})[building];out count;`;
const counts = (res) => res.elements.filter((e) => e.type === 'count').map((e) => +(e.tags?.ways ?? e.tags?.total ?? NaN));

/**
 * All roads within `radius` m of `center` (whole geometry), national borders there, the country at
 * `pos` and the number of buildings within 120 m of it.
 */
export async function roadsAround(center, radius, pos) {
  const c = `${center[0].toFixed(6)},${center[1].toFixed(6)}`;
  const q = `[out:json][timeout:10];
way(around:${Math.round(radius)},${c})[highway~"${ROAD_RE}"];out tags geom;
way(around:${Math.round(radius)},${c})[boundary=administrative][admin_level=2];out tags geom;
${BUILDINGS(pos)}
is_in(${pos[0].toFixed(6)},${pos[1].toFixed(6)})->.a;area.a[admin_level=2]["ISO3166-1"];out tags;`;
  const res = await overpass(q, LOOKUP);
  const ways = [], borders = [];
  for (const el of res.elements) {
    if (el.type !== 'way' || !el.geometry) continue;
    const w = { id: el.id, tags: el.tags || {}, geom: el.geometry.map((p) => [p.lat, p.lon]) };
    if (roadRe.test(w.tags.highway || '')) ways.push(w);
    if (w.tags.boundary === 'administrative' && w.tags.admin_level === '2') borders.push(w.geom);
  }
  const country = res.elements.find((e) => e.type === 'area' && e.tags?.['ISO3166-1'])?.tags['ISO3166-1'] || null;
  return { ways, borders, country, buildings: counts(res)[0] };
}

/** Number of buildings within 120 m of each point (NaN where the server gave none). */
export async function buildingsNear(points) {
  const n = counts(await overpass(`[out:json][timeout:10];${points.map(BUILDINGS).join('')}`, LOOKUP));
  if (n.length !== points.length) throw new Error('răspuns incomplet');
  return n;
}

// ---------- Hiking routes ----------
export async function hikingRoutesNear(lat, lon, radius = 60) {
  const q = `[out:json][timeout:20];way(around:${radius},${lat},${lon})->.w;rel(bw.w)[route~"^(hiking|foot)$"];out tags;`;
  const res = await overpass(q, 25000);
  return (res.elements).map((r) => ({ id: r.id, tags: r.tags || {} }));
}

export async function hikingRouteGeometry(id) {
  const q = `[out:json][timeout:30];rel(${id});out tags;way(r);out tags geom;`;
  const res = await overpass(q, 35000);
  const els = res.elements;
  return {
    tags: els.find((e) => e.type === 'relation')?.tags || {},
    ways: els.filter((w) => w.type === 'way' && w.geometry).map((w) => ({ tags: w.tags || {}, geom: w.geometry.map((p) => [p.lat, p.lon]) })),
  };
}

// ---------- POIs near a route ----------
/** The same answer from tiles already on the phone, or null if one of them is missing. */
async function savedAlongRoute(points, catIds, radius) {
  const keys = new Set(), dLat = radius / 111195;
  points.forEach((p, i) => {
    const q = points[i + 1] || p, dLon = dLat / Math.cos((p[0] * Math.PI) / 180);
    for (let x = lon2tile(Math.min(p[1], q[1]) - dLon); x <= lon2tile(Math.max(p[1], q[1]) + dLon); x++)
      for (let y = lat2tile(Math.max(p[0], q[0]) + dLat); y <= lat2tile(Math.min(p[0], q[0]) - dLat); y++) keys.add(`${x}/${y}`);
  });
  const out = new Map();
  for (const key of keys) {
    const tile = await poiTiles.cached(key);
    if (!tile) return null;
    for (const p of tile.data) {
      if (catIds.includes(p.cat) && points.some((a, i) => i && distToSegment([p.lat, p.lon], points[i - 1], a).d < radius)) out.set(p.id, p);
    }
  }
  return [...out.values()];
}
/** POIs from chosen categories within `radius` m of a simplified route polyline. */
export async function poisAlongRoute(points, catIds, radius = 1500) {
  const cats = CATEGORIES.filter((c) => catIds.includes(c.id));
  if (!cats.length || points.length < 2) return [];
  const saved = await savedAlongRoute(points, catIds, radius);
  if (saved) return saved;
  const coords = points.map((p) => `${p[0].toFixed(5)},${p[1].toFixed(5)}`).join(',');
  const sels = cats.flatMap((c) => c.q).map((s) => `${s}(around:${radius},${coords});`).join('');
  const res = await overpass(`[out:json][timeout:90];(${sels});out center tags;`, 100000);
  const out = [];
  for (const el of res.elements) {
    const tags = el.tags || {};
    const cat = categorize(tags);
    const ll = elCenter(el);
    if (!cat || !ll || !catIds.includes(cat)) continue;
    out.push({ id: `${el.type}/${el.id}`, type: el.type, osmId: el.id, lat: ll[0], lon: ll[1], cat, tags });
  }
  return out;
}
