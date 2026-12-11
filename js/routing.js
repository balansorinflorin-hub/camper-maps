// Routing through the public Valhalla server (FOSSGIS), no API key needed.
import { VALHALLA } from './config.js?v=20261211223622';
import { fetchJSON, decodePolyline, haversine } from './util.js?v=20261211223622';

/**
 * @param {Array<[lat,lon]>} points  start, stops..., destination
 * @param {'vehicle'|'foot'} mode
 * @param {{height,width,length,weight}} v vehicle
 * @param {{avoidTolls,avoidHighways,avoidUnpaved}} opts
 */
export async function route(points, mode, v, opts = {}) {
  const locations = points.map((p, i) => ({ lat: p[0], lon: p[1], type: i === 0 || i === points.length - 1 ? 'break' : 'break' }));
  let costing, costing_options;
  if (mode === 'foot') {
    costing = 'pedestrian';
    costing_options = { pedestrian: { use_hills: 0.5, max_hiking_difficulty: 6 } };
  } else {
    // Vehicle dimensions are hard restrictions in Valhalla (maxheight/maxwidth/maxlength/maxweight in OSM).
    const common = {
      height: v.height, width: v.width, length: v.length, weight: v.weight,
      use_tolls: opts.avoidTolls ? 0 : 0.5,
      use_highways: opts.avoidHighways ? 0 : 1,
      exclude_unpaved: !!opts.avoidUnpaved,
    };
    if (v.weight > 3.5) {
      costing = 'truck';
      costing_options = {
        truck: {
          ...common, axle_load: Math.max(2, v.weight / 2),
          axle_count: 2, hazmat: false,
          // A motorhome is not a lorry: don't punish small roads as much as for a truck.
          low_class_penalty: 5, hgv_no_access_penalty: 300,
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
    alternates: points.length === 2 && mode !== 'foot' ? 1 : 0,
  };
  const res = await fetchJSON(`${VALHALLA}/route?json=${encodeURIComponent(JSON.stringify(body))}`, {}, 40000);
  return [res.trip, ...(res.alternates || []).map((a) => a.trip)].map(normalizeTrip);
}

/** Flatten legs into one shape and a maneuver list with global shape indexes. */
function normalizeTrip(trip) {
  const shape = [];
  const maneuvers = [];
  for (const leg of trip.legs) {
    const pts = decodePolyline(leg.shape, 6);
    const offset = shape.length ? shape.length - 1 : 0;
    if (shape.length) pts.shift();
    shape.push(...pts);
    for (const m of leg.maneuvers) {
      // Drop intermediate "arrive" maneuvers except the last leg's.
      maneuvers.push({ ...m, begin: m.begin_shape_index + offset, end: m.end_shape_index + offset });
    }
  }
  // Cumulative distance along shape (meters), used by navigation.
  const cum = [0];
  for (let i = 1; i < shape.length; i++) cum.push(cum[i - 1] + haversine(shape[i - 1], shape[i]));
  return {
    shape, cum, maneuvers,
    lengthKm: trip.summary.length, timeS: trip.summary.time,
    hasToll: trip.summary.has_toll, hasHighway: trip.summary.has_highway,
    warnings: (trip.warnings || []).map((w) => w.text || w.description).filter(Boolean),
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
  return Array.from({ length: max }, (_, i) => out[Math.floor(i * k)]);
}

/** Simple arrow glyph for a Valhalla maneuver type. */
export function maneuverGlyph(type) {
  const map = {
    1: '⬆', 2: '⬆', 3: '⬆', 4: '🏁', 5: '🏁', 6: '🏁', 7: '⬆', 8: '⬆',
    9: '↗', 10: '➡', 11: '↘', 12: '↩', 13: '↩', 14: '↙', 15: '⬅', 16: '↖',
    17: '⬆', 18: '↗', 19: '↖', 20: '↗', 21: '↖', 22: '⬆', 23: '↗', 24: '↖',
    25: '⤨', 26: '⟳', 27: '⟳', 28: '⛴', 29: '⛴',
  };
  return map[type] || '⬆';
}
