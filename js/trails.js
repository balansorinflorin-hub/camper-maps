// Marked hiking trails drawn from OpenStreetMap route relations (route=hiking|foot),
// using their real trail marking (osmc:symbol) and the per-section difficulty (sac_scale).
import { overpass } from './overpass.js?v=20261222123214';
import { TileSource } from './cache.js?v=20261222123214';
import { decodePolyline, esc, fmtDist, haversine, fetchJSON } from './util.js?v=20261222123214';
import { OPEN_METEO_ELEV, VALHALLA } from './config.js?v=20261222123214';

const Z = 11;
const lon2t = (lon) => Math.floor(((lon + 180) / 360) * 2 ** Z);
const lat2t = (lat) => { const r = (lat * Math.PI) / 180; return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** Z); };
const t2lon = (x) => (x / 2 ** Z) * 360 - 180;
const t2lat = (y) => { const n = Math.PI - (2 * Math.PI * y) / 2 ** Z; return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n))); };

export const COLORS = {
  red: '#d32f2f', blue: '#1565c0', yellow: '#f9a825', green: '#2e7d32', white: '#ffffff', black: '#212121',
  orange: '#ef6c00', purple: '#7b1fa2', brown: '#6d4c41',
};
const COLOR_RO = { red: 'roșu', blue: 'albastru', yellow: 'galben', green: 'verde', white: 'alb', black: 'negru', orange: 'portocaliu', purple: 'mov', brown: 'maro' };
const COLOR_RO_F = { red: 'roșie', blue: 'albastră', yellow: 'galbenă', green: 'verde', white: 'albă', black: 'neagră', orange: 'portocalie', purple: 'mov', brown: 'maro' };
const FEM = new Set(['bandă', 'cruce']);
const SHAPE_RO = { stripe: 'bandă', bar: 'bandă', cross: 'cruce', x: 'cruce', triangle: 'triunghi', dot: 'punct', circle: 'cerc', rectangle: 'dreptunghi', diamond: 'romb', lower: 'bandă', corner: 'colț', turned_T: 'T' };

export const SAC = {
  hiking: { t: 'T1', ro: 'Drumeție ușoară', c: '#43a047' },
  mountain_hiking: { t: 'T2', ro: 'Drumeție montană', c: '#fbc02d' },
  demanding_mountain_hiking: { t: 'T3', ro: 'Drumeție montană dificilă', c: '#fb8c00' },
  alpine_hiking: { t: 'T4', ro: 'Traseu alpin', c: '#e53935' },
  demanding_alpine_hiking: { t: 'T5', ro: 'Traseu alpin dificil', c: '#8e24aa' },
  difficult_alpine_hiking: { t: 'T6', ro: 'Traseu alpin foarte dificil', c: '#212121' },
};

/** Parse osmc:symbol "waycolor:background[:foreground][:foreground2][:text:textcolor]". */
export function parseOsmc(sym) {
  if (!sym) return null;
  const parts = sym.split(':');
  const way = parts[0]?.trim();
  const bg = parts[1]?.trim();
  const fg = parts[2]?.trim() || '';
  const m = fg.match(/^([a-z]+)_([a-z_]+)$/);
  const fgColor = m ? m[1] : way;
  const shape = m ? m[2] : null;
  return { way, bg, fgColor, shape, raw: sym };
}

export function osmcLabel(o) {
  if (!o) return '';
  const shape = o.shape ? (SHAPE_RO[o.shape.replace(/_.*/, '')] || SHAPE_RO[o.shape] || o.shape) : 'marcaj';
  return `${shape} ${(FEM.has(shape) ? COLOR_RO_F : COLOR_RO)[o.fgColor] || o.fgColor}`;
}

/** Small SVG of the trail mark (white square with colored shape). */
export function osmcSvg(o, size = 22) {
  if (!o) return '';
  // Free text from OSM goes into an SVG attribute: allow plain colour names only.
  const c = COLORS[o.fgColor] || (/^[a-z]+$/.test(o.fgColor || '') ? o.fgColor : '#555');
  const bg = o.bg === 'white' || !o.bg ? '#fff' : COLORS[o.bg.replace(/_.*/, '')] || '#fff';
  const s = (o.shape || '').replace(/_line$/, '');
  let shape;
  if (/^(stripe|bar|lower)/.test(s)) shape = `<rect x="2" y="8" width="18" height="6" fill="${c}"/>`;
  else if (/cross|^x/.test(s)) shape = `<path d="M5 5L17 17M17 5L5 17" stroke="${c}" stroke-width="4"/>`;
  else if (/triangle/.test(s)) shape = `<path d="M11 4L19 18H3Z" fill="${c}"/>`;
  else if (/dot|circle/.test(s)) shape = `<circle cx="11" cy="11" r="6" fill="${c}"/>`;
  else if (/diamond/.test(s)) shape = `<path d="M11 3L19 11L11 19L3 11Z" fill="${c}"/>`;
  else shape = `<rect x="4" y="4" width="14" height="14" fill="${c}"/>`;
  return `<svg width="${size}" height="${size}" viewBox="0 0 22 22" style="display:block"><rect x="0.5" y="0.5" width="21" height="21" rx="3" fill="${bg}" stroke="#555"/>${shape}</svg>`;
}

const relations = new Map(); // id -> {id, tags, osmc}
const ways = new Map(); // id -> {id, tags, geom, rels:Set}

/** Stored form of a tile: {rels: [{id, tags, ways: [ids in this tile]}], ways: [{id, tags, geom}]}. */
export const trailTiles = new TileSource({
  name: 'trail',
  sig: 1,
  ttl: 14 * 86400000,
  isEmpty: (d) => !d.ways.length,
  emptyData: { rels: [], ways: [] },
  // The shipped snapshot stores lines as encoded polylines.
  decode: (d) => ({ rels: d.rels, ways: d.ways.map((w) => (typeof w.geom === 'string' ? { ...w, geom: decodePolyline(w.geom, 5) } : w)) }),
  async fetchTile(key, wanted) {
    const [x, y] = key.split('/').map(Number);
    const s = t2lat(y + 1), n = t2lat(y), w = t2lon(x), e = t2lon(x + 1);
    const q = `[out:json][timeout:90][bbox:${s},${w},${n},${e}];rel[route~"^(hiking|foot)$"]->.r;.r out body;way(r.r);out tags geom;`;
    const res = await overpass(q, { timeoutMs: 95000, priority: 'bulk', wanted });
    const out = { rels: [], ways: [] };
    for (const el of res.elements) if (el.type === 'way' && el.geometry) out.ways.push({ id: el.id, tags: el.tags || {}, geom: el.geometry.map((p) => [p.lat, p.lon]) });
    const here = new Set(out.ways.map((el) => el.id));
    for (const el of res.elements) if (el.type === 'relation') out.rels.push({ id: el.id, tags: el.tags || {}, ways: (el.members || []).filter((m) => m.type === 'way' && here.has(m.ref)).map((m) => m.ref) });
    return out;
  },
});

const added = new Map(); // tile key -> data already merged
/** Merge a tile. Returns {list: ways to draw, changed: true if a newer copy replaced an older one}. */
function addTile(key, d) {
  const old = added.get(key);
  if (old === d) return { list: [], changed: false };
  added.set(key, d);
  if (old) {
    // Newer copy: drop what this tile had, unless another tile still has it.
    const keep = new Set();
    for (const [k, o] of added) if (k !== key) for (const w of o.ways) keep.add(w.id);
    for (const w of old.ways) if (!keep.has(w.id)) ways.delete(w.id); else ways.get(w.id)?.rels.clear();
    for (const [, o] of added) for (const r of o.rels) for (const id of r.ways) ways.get(id)?.rels.add(r.id);
  }
  const list = [];
  for (const r of d.rels) if (old || !relations.has(r.id)) relations.set(r.id, { id: r.id, tags: r.tags, osmc: parseOsmc(r.tags['osmc:symbol']) });
  for (const w of d.ways) {
    if (old || !ways.has(w.id)) ways.set(w.id, { ...w, rels: ways.get(w.id)?.rels || new Set() });
    list.push(ways.get(w.id));
  }
  for (const r of d.rels) for (const id of r.ways) ways.get(id)?.rels.add(r.id);
  return { list, changed: !!old };
}

/**
 * Load the trails of the visible area, saved copies first. onNew(ways, changed) runs per tile;
 * `changed` means earlier ways may have been replaced or removed, so everything must be redrawn.
 * Returns false when the area is too large, else the result of TileSource.load.
 */
export async function loadTrailsFor(bounds, onNew, onCached) {
  const cx = (lon2t(bounds.getWest()) + lon2t(bounds.getEast())) / 2, cy = (lat2t(bounds.getNorth()) + lat2t(bounds.getSouth())) / 2;
  const tiles = [];
  for (let x = lon2t(bounds.getWest()); x <= lon2t(bounds.getEast()); x++)
    for (let y = lat2t(bounds.getNorth()); y <= lat2t(bounds.getSouth()); y++) tiles.push([x, y]);
  if (tiles.length > 6) return false;
  tiles.sort((a, b) => Math.hypot(a[0] - cx, a[1] - cy) - Math.hypot(b[0] - cx, b[1] - cy));
  return trailTiles.load(tiles.map((t) => t.join('/')), (data, key) => {
    const { list, changed } = addTile(key, data);
    if (list.length || changed) onNew(list, changed);
  }, onCached);
}

export const getRel = (id) => relations.get(id);
export const allWays = () => ways.values();

export function wayLength(w) {
  let d = 0;
  for (let i = 1; i < w.geom.length; i++) d += haversine(w.geom[i - 1], w.geom[i]);
  return d;
}

/**
 * Walking time estimate (DIN 33466, as used by alpine clubs):
 * horizontal 4 km/h, ascent 300 m/h, descent 500 m/h; total = max + min/2.
 */
export function estimateHours(distM, upM, downM) {
  const h = distM / 4000;
  const v = upM / 300 + downM / 500;
  return Math.max(h, v) + Math.min(h, v) / 2;
}
export function fmtHours(hh) {
  const h = Math.floor(hh), m = Math.round((hh - h) * 60 / 5) * 5;
  return h ? `${h} h${m ? ' ' + m + ' min' : ''}` : `${m || 5} min`;
}

export function sectionPopupHTML(w) {
  const t = w.tags;
  const sac = SAC[t.sac_scale];
  const rels = [...w.rels].map(getRel).filter(Boolean);
  const vis = { excellent: 'excelentă', good: 'bună', intermediate: 'medie', bad: 'slabă', horrible: 'foarte slabă', no: 'fără potecă vizibilă' };
  return `<div class="trail-pop">
    ${rels.map((r) => `<div class="trow">${osmcSvg(r.osmc)}<div><b>${esc(r.tags.name || r.tags.ref || 'Traseu fără nume')}</b><br><span class="muted small">${esc(osmcLabel(r.osmc) || 'marcaj necunoscut')}${r.tags.duration ? ' · durată traseu ' + esc(r.tags.duration) : ''}</span></div></div>`).join('')}
    <table class="tags">
      <tr><th>Dificultate porțiune</th><td>${sac ? `<span class="sac" style="background:${sac.c}"></span>${sac.t} ${sac.ro}` : 'necunoscută (nemarcată în OSM)'}</td></tr>
      <tr><th>Lungime porțiune</th><td>${fmtDist(wayLength(w))}</td></tr>
      <tr><th>Durată porțiune</th><td id="sec-dur">${t.duration ? esc(t.duration) : '<span class="muted">se calculează…</span>'}</td></tr>
      ${t.trail_visibility ? `<tr><th>Vizibilitate potecă</th><td>${esc(vis[t.trail_visibility] || t.trail_visibility)}</td></tr>` : ''}
      ${t.surface ? `<tr><th>Suprafață</th><td>${esc(t.surface)}</td></tr>` : ''}
    </table>
    <div class="popup-actions">${rels.map((r) => `<button class="btn small" data-rel="${r.id}">Tot traseul: ${esc(r.tags.name || r.tags.ref || r.id)}</button>`).join('')}</div>
  </div>`;
}

// ---------- Elevation (Open-Meteo, Copernicus 90 m DEM) ----------

/** Resample a polyline every ~stepM meters (always keeps ends). */
function resample(geom, stepM) {
  const out = [geom[0]];
  let acc = 0;
  for (let i = 1; i < geom.length; i++) {
    acc += haversine(geom[i - 1], geom[i]);
    if (acc >= stepM) { out.push(geom[i]); acc = 0; }
  }
  if (out[out.length - 1] !== geom[geom.length - 1]) out.push(geom[geom.length - 1]);
  return out;
}

async function openMeteo(points) {
  const out = [];
  for (let i = 0; i < points.length; i += 100) {
    const chunk = points.slice(i, i + 100);
    const r = await fetchJSON(`${OPEN_METEO_ELEV}?latitude=${chunk.map((p) => p[0].toFixed(5)).join(',')}&longitude=${chunk.map((p) => p[1].toFixed(5)).join(',')}`, {}, 15000);
    out.push(...r.elevation);
  }
  return out;
}
/** Open-Meteo first; when it is down or over its daily limit, the elevation service of the routing server. */
async function elevations(points) {
  try { return await openMeteo(points); } catch {}
  const shape = points.map((p) => ({ lat: +p[0].toFixed(5), lon: +p[1].toFixed(5) }));
  const r = await fetchJSON(`${VALHALLA}/height`, { method: 'POST', body: JSON.stringify({ shape }) }, 20000);
  if (r.height?.length !== points.length || r.height.some((h) => h == null)) throw new Error('altitudine lipsă');
  return r.height;
}

function upDown(el) {
  let up = 0, down = 0, ref = el[0];
  for (const e of el.slice(1)) {
    const d = e - ref;
    if (Math.abs(d) >= 3) { if (d > 0) up += d; else down -= d; ref = e; }
  }
  return { up: Math.round(up), down: Math.round(down) };
}
const lineLen = (g) => g.reduce((d, p, i) => (i ? d + haversine(g[i - 1], p) : 0), 0);

/** Estimated duration of one section, both directions. */
export async function sectionEstimate(w) {
  const len = lineLen(w.geom);
  const pts = resample(w.geom, Math.max(40, len / 100)).slice(0, 100);
  const el = await elevations(pts);
  const { up, down } = upDown(el);
  return { len, up, down, there: estimateHours(len, up, down), back: estimateHours(len, down, up) };
}

/** Estimated duration for a whole trail from its sections (direction unknown: average of both). */
export async function trailEstimate(lines) {
  lines = lines.filter((g) => g.length > 1);
  const lens = lines.map(lineLen);
  const total = lens.reduce((a, b) => a + b, 0);
  const step = Math.max(40, total / 900);
  const samples = lines.map((g) => resample(g, step));
  const el = await elevations(samples.flat());
  let k = 0, up = 0, down = 0, hours = 0;
  samples.forEach((pts, i) => {
    const e = el.slice(k, k + pts.length);
    k += pts.length;
    const c = upDown(e);
    up += c.up; down += c.down;
    hours += (estimateHours(lens[i], c.up, c.down) + estimateHours(lens[i], c.down, c.up)) / 2;
  });
  return { len: total, up, down, hours, min: Math.round(Math.min(...el)), max: Math.round(Math.max(...el)) };
}
