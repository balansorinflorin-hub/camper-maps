// Current speed (GPS) and legal speed limit estimation for Romania and Moldova.
import { roadsAround, buildingsNear } from './overpass.js?v=20261222123214';
import { distToSegment, bearing, haversine } from './util.js?v=20261222123214';

/**
 * General limits, km/h. heavy = vehicle over 3.5 t (category C / C1 rules).
 * Romania: OUG 195/2002 art. 49-50 (motorway 130, expressway 120, European roads 100,
 * other national roads 90, localities 50; >3.5 t: 110/100/90/80).
 * Moldova: localities 50, outside 90 (>3.5 t: 70).
 */
const LIMITS = {
  RO: { urban: 50, motorway: 130, expressway: 120, european: 100, rural: 90, living: 20 },
  RO_heavy: { urban: 50, motorway: 110, expressway: 100, european: 90, rural: 80, living: 20 },
  MD: { urban: 50, motorway: 110, expressway: 90, european: 90, rural: 90, living: 20 },
  MD_heavy: { urban: 50, motorway: 90, expressway: 70, european: 70, rural: 70, living: 20 },
};

/** Parse a maxspeed tag value. Returns km/h, or a zone keyword. */
function parseMaxspeed(v) {
  if (!v) return null;
  const s = String(v).trim().toLowerCase();
  const n = s.match(/^(\d+)\s*(mph)?$/);
  if (n) return { kmh: n[2] ? Math.round(+n[1] * 1.609) : +n[1] };
  const z = s.match(/^(ro|md):(\w+)/);
  if (z) return /^\d+$/.test(z[2]) ? { kmh: +z[2] } : { zone: z[2] };
  if (s === 'walk') return { kmh: 10 };
  return null;
}

function zoneLimit(zone, table) {
  if (zone === 'urban' || zone === 'zone30') return zone === 'zone30' ? 30 : table.urban;
  if (zone === 'motorway') return table.motorway;
  if (zone === 'trunk' || zone === 'expressway') return table.expressway;
  if (zone === 'rural') return table.rural;
  if (zone === 'living_street') return table.living;
  return null;
}

const M_PER_DEG = 111195;
const angle = (a, b) => Math.abs(((a - b + 540) % 360) - 180); // 0..180
const NEAR = 30; // a road farther than this is not the one we are on

/** Point `m` metres from `p` in direction `deg`. */
function offset(p, deg, m) {
  const r = (deg * Math.PI) / 180;
  return [p[0] + (Math.cos(r) * m) / M_PER_DEG, p[1] + (Math.sin(r) * m) / (M_PER_DEG * Math.cos((p[0] * Math.PI) / 180))];
}

function withBox(w) {
  if (!w.box) {
    const la = w.geom.map((p) => p[0]), lo = w.geom.map((p) => p[1]);
    const dLat = (NEAR / M_PER_DEG) * 1.1, dLon = dLat / Math.cos((la[0] * Math.PI) / 180);
    w.box = [Math.min(...la) - dLat, Math.min(...lo) - dLon, Math.max(...la) + dLat, Math.max(...lo) + dLon];
  }
  return w.box;
}

/**
 * Choose the most likely road we're on, given position and heading. Returns {way, i, d, diff, forward}:
 * segment index, distance, angle to the road (0..90) and whether we drive along the way's direction.
 */
export function pickWay(ways, pos, heading) {
  let best = null, bestScore = Infinity;
  for (const way of ways) {
    const b = withBox(way), g = way.geom;
    if (pos[0] < b[0] || pos[1] < b[1] || pos[0] > b[2] || pos[1] > b[3]) continue;
    for (let i = 1; i < g.length; i++) {
      const { d } = distToSegment(pos, g[i - 1], g[i]);
      if (d > NEAR || d >= bestScore) continue;
      let diff = null, forward = null;
      if (heading != null && haversine(g[i - 1], g[i]) > 3) {
        const a = angle(heading, bearing(g[i - 1], g[i]));
        diff = Math.min(a, 180 - a); // either direction
        forward = a < 90;
      }
      const score = d + (diff || 0) * 0.4; // penalty in "meters"
      if (score < bestScore) { bestScore = score; best = { way, i, d, diff, forward }; }
    }
  }
  return best;
}

/** Tag value for our driving direction: key:forward / key:backward win over the plain key. */
function directed(t, key, forward) {
  const f = t[key + ':forward'], b = t[key + ':backward'];
  if (forward == null) return t[key] || (f && b ? (parseInt(f) <= parseInt(b) ? f : b) : null);
  return (forward ? f : b) || t[key];
}

/** Legal limit from the tags of a road. country: 'RO', 'MD', another code, or null when unknown. */
export function limitFor(t, { forward = null, urban, country, heavy }) {
  const table = LIMITS[country + (heavy ? '_heavy' : '')]; // no general limits outside RO and MD
  const hgv = heavy && directed(t, 'maxspeed:hgv', forward);
  const ms = parseMaxspeed(hgv || directed(t, 'maxspeed', forward));
  const zone = parseMaxspeed(t['zone:maxspeed'] || t['source:maxspeed']);
  let limit = ms?.kmh || null;
  if (!limit && table) limit = zoneLimit(ms?.zone, table) || zoneLimit(zone?.zone, table) || (!ms ? zone?.kmh : null) || null;
  if (!table) return { limit, exact: !!limit };
  // Default limit for this road class (used when untagged, and to cap heavy vehicles).
  const hw = t.highway;
  let classLimit;
  if (hw === 'living_street') classLimit = table.living;
  else if (hw === 'motorway') classLimit = table.motorway;
  else if (t.motorroad === 'yes' || t.expressway === 'yes') classLimit = table.expressway;
  else if (urban || hw === 'residential') classLimit = table.urban;
  else if (/(^|;)E ?\d/.test(t.int_ref || '') || hw === 'trunk') classLimit = table.european;
  else classLimit = table.rural;
  if (!limit) return { limit: classLimit, exact: false };
  // Heavy vehicles: the general limit still applies below a higher sign, unless there is a sign for them.
  if (heavy && !hgv && classLimit > table.urban && classLimit < limit) return { limit: classLimit, exact: false };
  return { limit, exact: true };
}
/** Does the limit of this road depend on being inside a locality? */
function needsUrban(t, o) {
  return limitFor(t, { ...o, urban: true }).limit !== limitFor(t, { ...o, urban: false }).limit;
}

/** Do segments ab and cd cross? (for national borders) */
function cross(a, b, c, d) {
  const s = (p, q, r) => Math.sign((q[1] - p[1]) * (r[0] - p[0]) - (q[0] - p[0]) * (r[1] - p[1]));
  return s(a, b, c) !== s(a, b, d) && s(c, d, a) !== s(c, d, b);
}
const crossesBorder = (area, pos) => area.borders.some((g) => g.some((p, i) => i && cross(area.origin, pos, g[i - 1], p)));

/** Positions every `step` m along the road ahead, continuing on the straightest connected road. */
function ahead(ways, m, pos, heading, step, n) {
  const out = [{ p: pos, m }];
  let { way, i } = m, fwd = m.forward ?? true, at = pos, left = step;
  for (let hop = 0; out.length < n && hop < 12; hop++) {
    const g = way.geom;
    let k = fwd ? i : i - 1;
    while (g[k] && out.length < n) {
      const d = haversine(at, g[k]);
      if (d < left) { left -= d; at = g[k]; k += fwd ? 1 : -1; continue; }
      const f = left / d;
      at = [at[0] + (g[k][0] - at[0]) * f, at[1] + (g[k][1] - at[1]) * f];
      out.push({ p: at, m: { way, forward: fwd } });
      left = step;
    }
    if (out.length >= n) break;
    const end = fwd ? g[g.length - 1] : g[0], dir = fwd ? bearing(g[g.length - 2], end) : bearing(g[1], end);
    let next = null, bestTurn = 60;
    for (const w of ways) {
      if (w === way) continue;
      for (const f of [true, false]) {
        const h = f ? w.geom : [w.geom[w.geom.length - 1], w.geom[w.geom.length - 2]];
        if (!h[1] || h[0][0] !== end[0] || h[0][1] !== end[1]) continue;
        const turn = angle(dir, bearing(h[0], h[1]));
        if (turn < bestTurn) { bestTurn = turn; next = { w, f }; }
      }
    }
    if (!next) break;
    way = next.w; fwd = next.f; i = fwd ? 1 : way.geom.length - 1; at = end;
  }
  return out;
}

const URBAN_BUILDINGS = 8; // within 120 m
const FIX_TIMEOUT = 15000; // without a new GPS fix the speed and the limit are no longer current
const MAX_ACCURACY = 50; // m; with a worse fix the road cannot be told

/**
 * Watches GPS speed + legal limit. cb({speed, limit, exact, name, over})
 *
 * Roads are downloaded for an area ahead of us and the limit is worked out again at every fix from
 * the road under us, so it changes where the road changes. Where no road data has been
 * downloaded (servers busy), the limit is unknown, never the previous one.
 */
export class SpeedWatcher {
  constructor(getHeavy, cb) {
    this.getHeavy = getHeavy;
    this.cb = cb;
    this.last = null; // {pos, t}
    this.anchor = null; // position from which the heading is measured
    this.heading = null;
    this.areas = []; // newest first: {center, radius, origin, ways, borders, country}; country is the one at origin
    this.samples = []; // newest first: {p, n} number of buildings around p
    this.held = null; // last road matched, usable a little beyond the downloaded area
    this.busy = { roads: false, urban: false };
    this.nextAt = 0;
    this.fails = 0;
    this.info = null;
  }

  /** Feed a GeolocationPosition. */
  update(gp) {
    const c = gp.coords, pos = [c.latitude, c.longitude];
    let speed = c.speed; // m/s, null or NaN
    const dt = this.last ? (gp.timestamp - this.last.t) / 1000 : Infinity;
    if (!Number.isFinite(speed)) speed = dt > 0.5 && dt < 15 ? haversine(this.last.pos, pos) / dt : null;
    if (dt > 60) { this.anchor = null; this.heading = null; }
    if (Number.isFinite(c.heading) && speed !== 0) { this.heading = c.heading; this.anchor = pos; }
    else if (!this.anchor) this.anchor = pos;
    else if (haversine(this.anchor, pos) > 8) { this.heading = bearing(this.anchor, pos); this.anchor = pos; }
    this.last = { pos, t: gp.timestamp };
    if (speed != null) this.kmh = Math.max(0, speed * 3.6);
    else if (dt >= 15) this.kmh = undefined;
    this.vague = c.accuracy > MAX_ACCURACY;

    clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.kmh = undefined; this.info = null; this.emit(); }, FIX_TIMEOUT);

    this.refresh();
    this.emit();
    this.lookup();
  }

  areaAt(p) { return this.areas.find((a) => haversine(a.center, p) <= a.radius - NEAR && !crossesBorder(a, p)); }

  buildingsAt(p) {
    let best = null, d = 130;
    for (const s of this.samples) { const x = haversine(s.p, p); if (x < d) { d = x; best = s; } }
    return best && { n: best.n, near: d <= 60 };
  }

  countryAt(area) {
    if (area.country) { this.known = { cc: area.country, p: area.origin }; return area.country; }
    if (this.known && haversine(this.known.p, area.origin) < 20000) return this.known.cc;
    const [la, lo] = area.origin; // some servers have no country data: only this box is surely Romania
    return la > 44.1 && la < 47.6 && lo > 23 && lo < 26.5 ? 'RO' : null;
  }

  /** Work out the limit at the current position from downloaded data only. */
  refresh() {
    const { pos } = this.last;
    this.info = null;
    this.match = null;
    if (this.vague) return;
    const area = this.areaAt(pos);
    let m, country;
    if (area) {
      m = pickWay(area.ways, pos, this.heading);
      country = this.countryAt(area);
      this.held = m && { way: m.way, country, area };
    } else if (this.held) {
      // The whole geometry of the last road is known, also outside the area: keep to it only while clearly on it.
      const h = this.held;
      m = pickWay([h.way], pos, this.heading);
      if (!m || m.d > 12 || m.diff == null || m.diff > 25 || haversine(h.area.center, pos) > h.area.radius + 2000 || crossesBorder(h.area, pos)) { this.held = null; return; }
      country = h.country;
    }
    if (!m) return;
    this.match = { m, country };
    const t = m.way.tags, o = { forward: m.forward, country, heavy: this.getHeavy() };
    const name = t.name || t.ref || '';
    const b = this.buildingsAt(pos);
    if (!b && needsUrban(t, o)) { this.info = { limit: null, exact: false, name }; return; }
    this.info = { ...limitFor(t, { ...o, urban: b?.n >= URBAN_BUILDINGS }), name };
  }

  /** Download what will be needed soon. */
  lookup() {
    const now = Date.now();
    if (now < this.nextAt || this.vague) return;
    const { pos } = this.last, v = (this.kmh || 0) / 3.6, moving = v > 5 && this.heading != null;
    const job = (kind, p, done) => {
      this.busy[kind] = true;
      this.nextAt = now + 5000;
      p.then((res) => { this.fails = 0; done(res); this.refresh(); this.emit(); })
        .catch(() => { this.nextAt = Date.now() + Math.min(60000, 5000 * 2 ** this.fails++); })
        .finally(() => { this.busy[kind] = false; });
    };
    if (!this.busy.roads && !(this.areaAt(pos) && (!moving || this.areaAt(offset(pos, this.heading, v * 12))))) {
      const radius = Math.max(300, Math.min(1200, v * 40));
      const center = moving ? offset(pos, this.heading, radius * 0.6) : pos;
      job('roads', roadsAround(center, radius, pos), (a) => {
        this.areas = [{ ...a, center, radius, origin: pos }, ...this.areas].slice(0, 4);
        if (a.buildings >= 0) this.addSamples([pos], [a.buildings]);
      });
      return;
    }
    if (this.busy.urban || !this.match) return;
    const { m, country } = this.match, heavy = this.getHeavy();
    const pts = ahead(this.areaAt(pos)?.ways || [m.way], m, pos, this.heading, 100, moving ? Math.min(10, Math.ceil(v * 0.6) + 1) : 1);
    const lacks = pts.map((x) => needsUrban(x.m.way.tags, { forward: x.m.forward, country, heavy }) && !this.buildingsAt(x.p)?.near);
    if (!lacks.some((l, i) => l && i * 100 <= v * 8)) return;
    const ask = pts.filter((_, i) => lacks[i]).map((x) => x.p);
    job('urban', buildingsNear(ask), (n) => this.addSamples(ask, n));
  }

  addSamples(points, n) {
    this.samples = [...points.map((p, i) => ({ p, n: n[i] })).filter((s) => s.n >= 0), ...this.samples].slice(0, 80);
  }

  emit() {
    const li = this.info;
    const over = !!li?.limit && this.kmh != null && this.kmh > li.limit + 3;
    this.cb({ speed: this.kmh, limit: li?.limit, exact: li?.exact, name: li?.name, over });
  }
}
