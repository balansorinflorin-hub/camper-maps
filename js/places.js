// Search-as-you-type over the list of real OpenStreetMap places shipped with the app (data/places.json,
// built by tools/places.mjs). Works instantly and without a connection. Street addresses are not in it.
import { haversine } from './util.js?v=20261222141559';

/** Lower case, without diacritics or punctuation: "Târgu-Mureș" and "targu mures" are the same. */
export const fold = (s) => String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

export const PLACE_ICONS = {
  oraș: '🏙', sat: '🏘', cătun: '🏘', cartier: '🏘', vârf: '⛰', 'pas montan': '🛣', peșteră: '🕳', plajă: '🏖', cascadă: '💧', lac: '🌊',
  mănăstire: '⛪', castel: '🏰', palat: '🏰', cetate: '🏰', ruine: '🏛', cabană: '🏠', refugiu: '🏠', camping: '⛺', 'loc pentru autorulote': '🚐', muzeu: '🏛',
  belvedere: '👁', 'grădină zoologică': '🦁', 'parc de distracții': '🎡', atracție: '📷', aeroport: '✈', gară: '🚆', mall: '🛍',
};
// Lower comes first. Localities with a known population move up by its size.
const KIND_COST = { oraș: 1, sat: 2, cătun: 3.5, cartier: 3, ruine: 3.5, gară: 3, atracție: 2.5, muzeu: 2.5 };

const PREFIX = /^(varful|castelul|palatul|cetatea|manastirea|muzeul|lacul|cabana|refugiul|pestera|cascada|pasul|camping|campingul) /;

/** Adds the folded search keys. */
export function indexPlaces(data) {
  return data.items.map(([name, kind, lat, lon, c, pop = 0]) => {
    const [county, cc] = data.counties[c];
    const key = fold(name);
    // "Rîșcani" is also typed "Râșcani".
    // "Vârful Omu" is also found as "omu", as good as a place with that name.
    const alt = name.includes('î') ? fold(name.replace(/î/g, 'â')) : key.replace(PREFIX, '');
    return { name, kind, ll: [lat, lon], county, cc, pop, key, alt, all: ` ${key} ${alt} ${fold(county)} ${kind === 'camping' ? 'camping' : ''}` };
  });
}

let loading = null;
/** The place list; asked again at the next search if it could not be read. */
export function loadPlaces() {
  loading ??= fetch('data/places.json').then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); }).then(indexPlaces)
    .catch((e) => { loading = null; throw e; });
  return loading;
}

function matchCost(p, q, words) {
  if (p.key === q || p.alt === q) return -2;
  if (p.key.startsWith(q) || (p.alt && p.alt.startsWith(q))) return 0;
  if (p.all.includes(' ' + q) && ` ${p.key}`.includes(' ' + q)) return 1.5;
  // Every word typed starts a word of the name or of the county: "poiana brasov", "valea mare cluj".
  return words.every((w) => p.all.includes(' ' + w)) && words.some((w) => ` ${p.key} ${p.alt}`.includes(' ' + w)) ? 2.5 : null;
}

/** Best matches for what was typed so far, closer places first when otherwise equal. */
export function searchPlaces(list, text, near = null, limit = 6) {
  const q = fold(text).replace(/^(vf|varf) (?=.)/, 'varful ');
  if (q.length < 2) return [];
  const words = q.split(' ');
  const out = [];
  for (const p of list) {
    const m = matchCost(p, q, words);
    if (m == null) continue;
    const dist = near ? haversine(near, p.ll) : null;
    out.push({ p, dist, cost: m + (KIND_COST[p.kind] ?? 2) - 0.8 * Math.log10(p.pop + 1) + (near ? Math.min(dist / 1e5, 4) * 0.5 : 0) });
  }
  return out.sort((a, b) => a.cost - b.cost).slice(0, limit).map(({ p, dist }) => ({ ...p, dist }));
}

/** "45.6427, 25.5887" -> [45.6427, 25.5887], otherwise null. */
export function parseCoords(text) {
  const m = String(text).trim().match(/^(-?\d{1,2}[.,]\d+)\s*[,; ]\s*(-?\d{1,3}[.,]\d+)$/);
  if (!m) return null;
  const ll = [m[1], m[2]].map((x) => parseFloat(x.replace(',', '.')));
  return Math.abs(ll[0]) <= 90 && Math.abs(ll[1]) <= 180 ? ll : null;
}
