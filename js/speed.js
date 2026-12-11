// Current speed (GPS) and legal speed limit estimation for Romania and Moldova.
import { roadsAt } from './overpass.js?v=20261211223758';
import { distToSegment, bearing, haversine } from './util.js?v=20261211223758';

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
  if (z) return { zone: z[2] };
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

/**
 * Choose the most likely road we're on, from nearby ways, given position and heading.
 */
function pickWay(ways, pos, heading) {
  let best = null, bestScore = Infinity;
  for (const w of ways) {
    const g = w.geometry?.map((p) => [p.lat, p.lon]) || [];
    for (let i = 1; i < g.length; i++) {
      const { d } = distToSegment(pos, g[i - 1], g[i]);
      let score = d;
      if (heading != null && haversine(g[i - 1], g[i]) > 3) {
        const b = bearing(g[i - 1], g[i]);
        let diff = Math.abs(((heading - b + 540) % 360) - 180); // 0..180
        diff = Math.min(diff, 180 - diff); // either direction
        score += diff * 0.4; // penalty in "meters"
      }
      if (score < bestScore) { bestScore = score; best = w; }
    }
  }
  return best;
}

export async function speedLimitAt(pos, heading, heavy) {
  const { ways, buildings, country } = await roadsAt(pos[0], pos[1]);
  const cc = country === 'MD' ? 'MD' : 'RO';
  const table = LIMITS[cc + (heavy ? '_heavy' : '')];
  const w = pickWay(ways, pos, heading);
  if (!w) return null;
  const t = w.tags || {};
  const name = t.name || t.ref || '';
  // Heavy vehicles: prefer maxspeed:hgv when present.
  const raw = (heavy && (t['maxspeed:hgv'] || t['maxspeed:hgv:forward'])) || t.maxspeed || t['maxspeed:forward'];
  const ms = parseMaxspeed(raw);
  const zone = parseMaxspeed(t['zone:maxspeed'] || t['source:maxspeed']);
  let limit = null, exact = false;
  if (ms?.kmh) { limit = ms.kmh; exact = true; }
  else if (ms?.zone) { limit = zoneLimit(ms.zone, table); exact = true; }
  else if (zone?.zone) { limit = zoneLimit(zone.zone, table); exact = true; }
  // Default limit for this road class (used when untagged, and to cap heavy vehicles).
  const hw = t.highway;
  const urban = buildings >= 8;
  let classLimit;
  if (hw === 'living_street') classLimit = table.living;
  else if (hw === 'motorway') classLimit = table.motorway;
  else if (t.motorroad === 'yes' || t.expressway === 'yes') classLimit = table.expressway;
  else if (urban || hw === 'residential') classLimit = table.urban;
  else if (/(^|;)E ?\d/.test(t.int_ref || '') || hw === 'trunk') classLimit = table.european;
  else classLimit = table.rural;
  if (!limit) limit = classLimit;
  else if (heavy && !t['maxspeed:hgv'] && classLimit > table.urban) limit = Math.min(limit, classLimit);
  return { limit, exact, name, country: cc };
}

/** Watches GPS speed + legal limit. cb({speed, limit, exact, name, over}) */
export class SpeedWatcher {
  constructor(getHeavy, cb) {
    this.getHeavy = getHeavy;
    this.cb = cb;
    this.last = null;
    this.lastQueryPos = null;
    this.lastQueryAt = 0;
    this.limitInfo = null;
    this.busy = false;
  }

  /** Feed a GeolocationPosition. */
  update(gp) {
    const pos = [gp.coords.latitude, gp.coords.longitude];
    let speed = gp.coords.speed; // m/s or null
    if ((speed == null || isNaN(speed)) && this.last) {
      const dt = (gp.timestamp - this.last.t) / 1000;
      if (dt > 0.5) speed = haversine(this.last.pos, pos) / dt;
    }
    const heading = gp.coords.heading ?? (this.last && haversine(this.last.pos, pos) > 5 ? bearing(this.last.pos, pos) : null);
    this.last = { pos, t: gp.timestamp };
    const kmh = speed != null ? Math.max(0, speed * 3.6) : null;

    const now = Date.now();
    const moved = this.lastQueryPos ? haversine(this.lastQueryPos, pos) : Infinity;
    if (!this.busy && (moved > 120 || now - this.lastQueryAt > 20000) && now - this.lastQueryAt > 5000) {
      this.busy = true;
      this.lastQueryAt = now;
      this.lastQueryPos = pos;
      speedLimitAt(pos, heading, this.getHeavy())
        .then((info) => { this.limitInfo = info; this.emit(kmh); })
        .catch(() => {})
        .finally(() => (this.busy = false));
    }
    this.emit(kmh);
  }

  emit(kmh) {
    if (kmh != null) this.kmh = kmh;
    const li = this.limitInfo;
    const over = li?.limit && this.kmh != null && this.kmh > li.limit + 3;
    this.cb({ speed: this.kmh, limit: li?.limit, exact: li?.exact, name: li?.name, over });
  }
}
