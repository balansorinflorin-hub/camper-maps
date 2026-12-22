// Routing through the public Valhalla server (FOSSGIS), no API key needed.
import { VALHALLA } from './config.js?v=20261222141559';
import { fetchJSON, decodePolyline, haversine, distToSegment, bearing } from './util.js?v=20261222141559';

/**
 * @param {Array<[lat,lon]>} points  start, stops..., destination
 * @param {'vehicle'|'foot'} mode
 * @param {{height,width,length,weight}} v vehicle
 * @param {{avoidTolls,avoidHighways,avoidUnpaved}} opts
 * @param {'fast'|'short'|'easy'} kind what the server should favour (vehicle only)
 * `v.speed` is the highest speed the vehicle is driven at; times are recalculated for it.
 * `opts.single` leaves out the alternative routes.
 */
export async function route(points, mode, v, opts = {}, kind = 'fast') {
  const locations = points.map((p) => ({ lat: p[0], lon: p[1], type: 'break' }));
  let costing, costing_options;
  if (mode === 'foot') {
    costing = 'pedestrian';
    // Never send walkers onto sections marked T4 or harder (hands and alpine equipment needed).
    costing_options = { pedestrian: { use_hills: 0.5, max_hiking_difficulty: 3 } };
  } else {
    // Vehicle dimensions are hard restrictions in Valhalla (maxheight/maxwidth/maxlength/maxweight in OSM).
    const common = {
      height: v.height, width: v.width, length: v.length, weight: v.weight,
      use_tolls: opts.avoidTolls ? 0 : 0.5,
      use_highways: opts.avoidHighways ? 0 : 1,
      exclude_unpaved: !!opts.avoidUnpaved,
    };
    if (kind === 'short') common.shortest = true;
    // Easy to drive: few turns, no tracks, lanes between houses, access roads or unpaved roads.
    if (kind === 'easy') Object.assign(common, { maneuver_penalty: 40, use_tracks: 0, use_living_streets: 0, service_penalty: 120, exclude_unpaved: true });
    if (v.weight > 3.5) {
      costing = 'truck';
      costing_options = {
        truck: {
          ...common, axle_load: Math.max(2, v.weight / 2),
          axle_count: 2, hazmat: false,
          // A motorhome is not a lorry: don't punish small roads as much as for a truck.
          low_class_penalty: kind === 'easy' ? 60 : 5, hgv_no_access_penalty: 300,
        },
      };
    } else {
      costing = 'auto';
      costing_options = { auto: common };
    }
  }
  const body = {
    locations, costing, costing_options,
    units: 'kilometers', language: 'ro-RO', directions_type: 'instructions',
    alternates: points.length === 2 && mode !== 'foot' && kind === 'fast' && !opts.single ? 2 : 0,
  };
  const res = await fetchJSON(`${VALHALLA}/route?json=${encodeURIComponent(JSON.stringify(body))}`, {}, 40000);
  const trips = [res.trip, ...(res.alternates || []).map((a) => a.trip)];
  if (mode !== 'foot' && v.speed) for (const t of trips) await capSpeed(t, v.speed, costing);
  return trips.map((trip) => normalizeTrip(trip, points, mode, res.warnings));
}

/**
 * Make the times of a trip true for a vehicle that never goes faster than `cap` km/h, also on motorways.
 * The server's own `top_speed` option is not used: it also avoids every faster road, so it sends
 * București–Constanța over side roads (279 min) instead of the motorway at 85 km/h (201 min).
 */
export async function capSpeed(trip, cap, costing = 'auto') {
  for (const leg of trip.legs) {
    let edges = null;
    // On a motorway trip one maneuver mixes slow and fast parts, so read the speed of every road piece.
    if (trip.summary.has_highway && leg.maneuvers.some((m) => m.time && (m.length / m.time) * 3600 > cap * 0.7)) {
      try {
        edges = (await fetchJSON(`${VALHALLA}/trace_attributes`, { method: 'POST', body: JSON.stringify({
          encoded_polyline: leg.shape, costing, shape_match: 'edge_walk',
          filters: { attributes: ['edge.length', 'edge.speed', 'edge.begin_shape_index'], action: 'include' },
        }) }, 12000)).edges;
      } catch {} // the average speed of each maneuver is used instead
    }
    trip.summary.time += capLeg(leg, cap, edges);
  }
}
/** Lengthens the maneuver times of a leg and returns the seconds added. */
export function capLeg(leg, cap, edges) {
  let added = 0;
  for (const m of leg.maneuvers) {
    if (!m.length || !m.time) continue;
    const extra = edges
      ? edges.reduce((s, e) => (e.speed > cap && e.begin_shape_index >= m.begin_shape_index && e.begin_shape_index < m.end_shape_index
        ? s + e.length * 3600 * (1 / cap - 1 / e.speed) : s), 0)
      : 0;
    // Never faster on average than the cap, whatever the road data says.
    const time = Math.max(m.time + extra, (m.length / cap) * 3600);
    added += time - m.time;
    m.time = time;
  }
  return added;
}

export const ROUTE_KINDS = { fast: 'Cel mai rapid', short: 'Cel mai scurt', easy: 'Cel mai ușor' };

/**
 * How demanding a route is to drive with a large vehicle: degrees of steering along the road (measured
 * every ~25 m), plus turns at junctions and unpaved stretches. Only for comparing routes of one trip.
 */
export function drivingEffort(r) {
  const pts = [r.shape[0]];
  for (const p of r.shape) if (haversine(pts[pts.length - 1], p) >= 25) pts.push(p);
  let turn = 0;
  for (let i = 2; i < pts.length; i++) turn += Math.abs(((bearing(pts[i - 1], pts[i]) - bearing(pts[i - 2], pts[i - 1]) + 540) % 360) - 180);
  const roughKm = r.maneuvers.reduce((s, m) => s + (m.rough ? m.length || 0 : 0), 0);
  return turn + 90 * r.maneuvers.length + 500 * roughKm;
}

/**
 * From all routes received, the fastest, the shortest and the easiest one (not more than 60% slower than
 * the fastest). Practically identical choices become one route carrying several labels in `kinds`.
 */
export function pickChoices(all) {
  for (const r of all) r.effort = drivingEffort(r);
  const min = (list, f) => list.reduce((a, b) => (f(b) < f(a) ? b : a));
  const fast = min(all, (r) => r.timeS);
  const picks = {
    fast,
    short: min(all, (r) => r.lengthKm),
    easy: min(all.filter((r) => r.timeS <= fast.timeS * 1.6), (r) => r.effort),
  };
  const close = (a, b, tol) => Math.abs(a - b) <= tol * Math.max(a, b);
  const out = [];
  for (const [kind, r] of Object.entries(picks)) {
    const same = out.find((o) => o === r || (close(o.lengthKm, r.lengthKm, 0.005) && close(o.timeS, r.timeS, 0.02) && close(o.effort, r.effort, 0.05)));
    if (same) same.kinds.push(kind);
    else { r.kinds = [kind]; out.push(r); }
  }
  return out;
}

/**
 * The choices offered for a trip. For a vehicle: fastest, shortest, easiest, all respecting its size.
 * `failed` on the result lists the kinds the server gave no answer for.
 */
export async function routeChoices(points, mode, v, opts) {
  const all = await route(points, mode, v, opts);
  if (mode === 'foot') return all;
  const failed = [];
  for (const kind of ['short', 'easy']) { // one at a time: it is a shared public server
    try { all.push(...await route(points, mode, v, opts, kind)); } catch { failed.push(kind); }
  }
  const out = pickChoices(all);
  // Without the server's answer for a kind, do not claim that another route is the best of that kind.
  for (const r of out) r.kinds = r.kinds.filter((k) => !failed.includes(k));
  return Object.assign(out.filter((r) => r.kinds.length), { failed });
}

/** Readable Romanian message for a failed route() call. */
export function routeErrorText(e) {
  let code = 0;
  try { code = JSON.parse(e.body || '{}').error_code; } catch {}
  if (code === 442) return 'Nu există un traseu posibil între aceste puncte pentru modul și vehiculul ales.';
  if (code === 171) return 'Un punct ales e prea departe de un drum cunoscut. Alege un loc mai aproape de drum.';
  if (code === 154) return 'Traseul e prea lung pentru serverul de rutare.';
  if (e.status === 429) return 'Prea multe cereri la serverul de rutare. Încearcă din nou peste un minut.';
  if (e.status) return `Serverul de rutare a refuzat cererea (cod ${code || e.status}).`;
  if (e.name === 'AbortError') return 'Serverul de rutare răspunde prea greu. Încearcă din nou.';
  return 'Nu am putut calcula traseul. Verifică conexiunea la internet.';
}

/** Flatten legs into one shape and a maneuver list with global shape indexes. */
export function normalizeTrip(trip, points = [], mode = 'vehicle', extraWarnings = []) {
  const shape = [];
  const waypoints = []; // intermediate stops: index in shape + the place the user asked for
  const maneuvers = [];
  trip.legs.forEach((leg, li) => {
    const lastLeg = li === trip.legs.length - 1;
    const pts = decodePolyline(leg.shape, 6);
    const offset = shape.length ? shape.length - 1 : 0;
    if (shape.length) pts.shift();
    shape.push(...pts);
    for (const m of leg.maneuvers) {
      const mv = { ...m, begin: m.begin_shape_index + offset, end: m.end_shape_index + offset };
      if (!lastLeg && isArrival(m.type)) {
        // Every leg ends with "you have arrived at your destination": say which stop it is instead.
        mv.waypoint = li + 1;
        mv.instruction = `Ajungeți la oprirea ${li + 1}.`;
      }
      maneuvers.push(mv);
    }
    if (!lastLeg) waypoints.push({ index: shape.length - 1, ll: points[li + 1] || shape[shape.length - 1] });
  });
  // Cumulative distance along shape (meters), used by navigation.
  const cum = [0];
  for (let i = 1; i < shape.length; i++) cum.push(cum[i - 1] + haversine(shape[i - 1], shape[i]));
  return {
    shape, cum, maneuvers, waypoints, mode,
    lengthKm: trip.summary.length, timeS: trip.summary.time,
    hasToll: trip.summary.has_toll, hasHighway: trip.summary.has_highway,
    warnings: [...(trip.warnings || []), ...(extraWarnings || [])].map((w) => w.text || w.description).filter(Boolean),
  };
}

/** Pick ~every `stepM` meters along a shape (for Overpass around: queries). */
export function sampleShape(shape, stepM = 2000, max = 200) {
  const out = [shape[0]];
  let acc = 0;
  for (let i = 1; i < shape.length; i++) {
    acc += haversine(shape[i - 1], shape[i]);
    if (acc >= stepM) { out.push(shape[i]); acc = 0; }
  }
  out.push(shape[shape.length - 1]);
  if (out.length <= max) return out;
  const k = out.length / max;
  const thin = Array.from({ length: max }, (_, i) => out[Math.floor(i * k)]);
  thin[max - 1] = out[out.length - 1]; // always keep the destination
  return thin;
}

/**
 * Fewer points than the shape, never further than the returned tolerance (m) from the real road
 * (Douglas-Peucker). The tolerance grows only if more than `max` points would remain.
 */
export function simplifyShape(shape, tolM = 8, max = 1600) {
  for (let tol = tolM; ; tol *= 1.6) {
    const keep = new Uint8Array(shape.length);
    keep[0] = keep[shape.length - 1] = 1;
    const stack = [[0, shape.length - 1]];
    while (stack.length) {
      const [a, b] = stack.pop();
      let far = -1, fd = tol;
      for (let i = a + 1; i < b; i++) {
        const { d } = distToSegment(shape[i], shape[a], shape[b]);
        if (d > fd) { fd = d; far = i; }
      }
      if (far > 0) { keep[far] = 1; stack.push([a, far], [far, b]); }
    }
    const pts = shape.filter((_, i) => keep[i]);
    if (pts.length <= max) return { pts, tol };
  }
}

/** Maneuver types 4, 5, 6: destination (ahead, right, left). */
export const isArrival = (type) => type === 4 || type === 5 || type === 6;

/** Where to insert a stop among `stops` (always before the last one, the destination) for the shortest detour. */
export function bestStopIndex(from, stops, ll) {
  let best = 0, cost = Infinity;
  stops.forEach((next, i) => {
    const prev = i ? stops[i - 1] : from;
    const c = haversine(ll, next) + (prev ? haversine(prev, ll) - haversine(prev, next) : 0);
    if (c < cost) { cost = c; best = i; }
  });
  return best;
}

/** Simple arrow glyph for a Valhalla maneuver type. */
export function maneuverGlyph(type) {
  const map = {
    1: '⬆', 2: '⬆', 3: '⬆', 4: '🏁', 5: '🏁', 6: '🏁', 7: '⬆', 8: '⬆',
    9: '↗', 10: '➡', 11: '↘', 12: '↩', 13: '↩', 14: '↙', 15: '⬅', 16: '↖',
    17: '⬆', 18: '↗', 19: '↖', 20: '↗', 21: '↖', 22: '⬆', 23: '↗', 24: '↖',
    25: '⤨', 26: '⟳', 27: '⟳', 28: '⛴', 29: '⛴', 37: '⤨', 38: '⤨',
  };
  return map[type] || '⬆';
}
