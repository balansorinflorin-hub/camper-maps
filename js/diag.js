// In-app check that every external service answers from this browser (incl. CORS).
import { OPEN_METEO_ELEV, OVERPASS, VALHALLA, NOMINATIM, OPEN_METEO, COMMONS_API, WIKIDATA_API, BASE_LAYERS, HIKING_OVERLAY } from './config.js?v=20261222141559';
import { fetchJSON, esc, distToSegment, fmtDist, fmtTime } from './util.js?v=20261222141559';
import { overpass, overpassRequest } from './overpass.js?v=20261222141559';
import { loadPlaces } from './places.js?v=20261222141559';
import { route } from './routing.js?v=20261222141559';

/**
 * Real-world proof that routing respects vehicle height: take a real low underpass from OSM
 * (Bucharest area), route along it with a low car and with a tall camper, and compare.
 */
async function heightRoutingCheck() {
  const res = await overpass('[out:json][timeout:40][bbox:44.36,25.98,44.52,26.25];way[highway~"^(primary|secondary|tertiary|residential|unclassified)$"][maxheight~"^[23](\\.[0-9]+)?$"][oneway!=yes];out tags geom 10;', 45000);
  const way = (res.elements || []).find((w) => w.geometry && w.geometry.length >= 2);
  if (!way) throw new Error('niciun pasaj jos găsit în OSM pentru test');
  const g = way.geometry.map((p) => [p.lat, p.lon]);
  const maxh = parseFloat(way.tags.maxheight);
  const mid = g[Math.floor(g.length / 2)];
  const uses = (shape) => shape.some((p, i) => i && distToSegment(mid, shape[i - 1], p).d < 12);
  const base = { width: 1.8, length: 4.5, weight: 1.8 };
  const pts = [g[0], g[g.length - 1]];
  const [low] = await route(pts, 'vehicle', { ...base, height: 1.6 }, {});
  const [high] = await route(pts, 'vehicle', { ...base, height: maxh + 0.8 }, {});
  const name = way.tags.name || way.tags.ref || 'drum fără nume';
  if (uses(high.shape)) throw new Error(`traseul pentru ${maxh + 0.8} m trece totuși pe ${name} (max ${maxh} m)`);
  return `${name}, max ${maxh} m: mașină 1,6 m ${uses(low.shape) ? 'trece pe acolo' : 'ocolește'} (${fmtDist(low.lengthKm * 1000)}); vehicul ${(maxh + 0.8).toFixed(1)} m ocolește (${fmtDist(high.lengthKm * 1000)})`;
}


const Q = '[out:json][timeout:25];nwr[amenity=sanitary_dump_station](45.5,25.4,45.8,25.8);out center tags;';
const routeUrl = (costing) => `${VALHALLA}/route?json=${encodeURIComponent(JSON.stringify({
  // On foot the server refuses very long routes: Poiana Brașov instead of Sibiu.
  locations: [{ lat: 45.6427, lon: 25.5887 }, costing === 'pedestrian' ? { lat: 45.595, lon: 25.553 } : { lat: 45.7983, lon: 24.1256 }],
  costing, costing_options: { [costing]: { height: 3.3, width: 2.4, length: 8.5, weight: 5 } },
  units: 'kilometers', language: 'ro-RO',
}))}`;

function tile(url) {
  return new Promise((ok, bad) => {
    const img = new Image();
    img.onload = () => ok('imagine primită');
    img.onerror = () => bad(new Error('nu s-a încărcat'));
    img.src = url;
    setTimeout(() => bad(new Error('timeout')), 15000);
  });
}
const tileUrl = (t) => t.url.replace('{s}', 'a').replace('{z}', '7').replace('{x}', '71').replace('{y}', '45');

const CHECKS = [
  ...OVERPASS.map((u) => [`Puncte de interes (${new URL(u).host})`, async () => {
    const r = await overpassRequest(u, '[out:json][timeout:25];(nwr[amenity=fuel](45.58,25.52,45.70,25.68);nwr[amenity=sanitary_dump_station](45.3,25.2,46.0,26.0););out tags;', 40000);
    const fuel = r.elements.filter((e) => e.tags?.amenity === 'fuel').length;
    const dump = r.elements.length - fuel;
    if (!fuel) throw new Error('0 benzinării în Brașov: serverul are date lipsă');
    return `${fuel} benzinării în Brașov, ${dump} puncte de deversare în județ${r.osm3s?.timestamp_osm_base ? ' · date din ' + r.osm3s.timestamp_osm_base.slice(0, 10) : ''}`;
  }]),
  ...['auto', 'truck', 'pedestrian'].map((c) => [`Rutare ${c === 'auto' ? 'mașină' : c === 'truck' ? 'peste 3,5 t' : 'pe jos'}`, async () => {
    const r = await fetchJSON(routeUrl(c), {}, 40000);
    return `Brașov → ${c === 'pedestrian' ? 'Poiana Brașov' : 'Sibiu'} ${r.trip.summary.length.toFixed(0)} km, „${r.trip.legs[0].maneuvers[0].instruction}”`;
  }]),
  ['Rutare ține cont de înălțime (test real)', heightRoutingCheck],
  ['Trasee marcate (OSM, zona Bucegi)', async () => {
    const r = await fetchJSON(OVERPASS[0], { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'data=' + encodeURIComponent('[out:json][timeout:40][bbox:45.35,25.40,45.50,25.55];rel[route~"^(hiking|foot)$"];out tags;') }, 45000);
    const withMark = r.elements.filter((e) => e.tags?.['osmc:symbol']).length;
    return `${r.elements.length} trasee, ${withMark} cu marcaj (osmc:symbol)`;
  }],
  ['Altitudine (Open-Meteo)', async () => {
    const r = await fetchJSON(`${OPEN_METEO_ELEV}?latitude=45.4453&longitude=25.4632`, {}, 15000);
    return `Vârful Omu: ${r.elevation[0]} m`;
  }],
  ['Lista de locuri din aplicație', async () => {
    const list = await loadPlaces();
    if (!list.length) throw new Error('lista e goală');
    return `${list.length} localități și locuri`;
  }],
  ['Durate la viteza ta (test pe autostradă)', async () => {
    const [r] = await route([[44.43, 26.02], [44.17, 28.6]], 'vehicle', { height: 3, width: 2.35, length: 6.5, weight: 3.5, speed: 85 }, { single: true });
    const avg = r.lengthKm / (r.timeS / 3600);
    if (avg > 85) throw new Error(`medie de ${avg.toFixed(0)} km/h, peste limita cerută`);
    return `București → Constanța ${r.lengthKm.toFixed(0)} km în ${fmtTime(r.timeS)}, maximum 85 km/h`;
  }],
  ['Căutare adrese (Nominatim)', async () => {
    const r = await fetchJSON(`${NOMINATIM}/search?format=jsonv2&limit=1&countrycodes=ro,md&q=Sibiu`, {}, 15000);
    return r[0]?.display_name || 'fără rezultat';
  }],
  ['Vremea (Open-Meteo)', async () => {
    const r = await fetchJSON(`${OPEN_METEO}?latitude=45.6&longitude=25.6&current=temperature_2m&timezone=auto`, {}, 15000);
    return `${r.current.temperature_2m}°C la Brașov`;
  }],
  ['Poze (Wikimedia Commons)', async () => {
    const r = await fetchJSON(`${COMMONS_API}?action=query&format=json&origin=*&generator=geosearch&ggsnamespace=6&ggsradius=300&ggslimit=5&ggscoord=45.6418|25.5886&prop=imageinfo&iiprop=url&iiurlwidth=200`, {}, 15000);
    return `${Object.keys(r.query?.pages || {}).length} poze lângă Piața Sfatului`;
  }],
  ['Poze (Wikidata)', async () => {
    const r = await fetchJSON(`${WIKIDATA_API}?action=wbgetclaims&entity=Q83404&property=P18&format=json&origin=*`, {}, 15000);
    return r.claims?.P18?.length ? 'imagine găsită' : 'fără imagine';
  }],
  ...Object.entries(BASE_LAYERS).map(([k, t]) => [`Hartă: ${k}`, () => tile(tileUrl(t))]),
  ['Hartă: etichete drumuri peste satelit', () => tile('https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/7/45/71')],
  ['Hartă: trasee turistice', () => tile(HIKING_OVERLAY.url.replace('{z}', '12').replace('{x}', '2338').replace('{y}', '1468'))],
];

export async function runDiagnostics(el) {
  el.innerHTML = `<ul class="list">${CHECKS.map(([n], i) => `<li id="dg${i}"><span class="grow"><b>${esc(n)}</b><br><span class="muted small">se verifică…</span></span></li>`).join('')}</ul>`;
  await Promise.all(CHECKS.map(async ([, fn], i) => {
    const li = el.querySelector('#dg' + i);
    const t0 = performance.now();
    try {
      const msg = await fn();
      li.querySelector('.small').textContent = `✅ ${msg} (${Math.round(performance.now() - t0)} ms)`;
    } catch (e) {
      li.querySelector('.small').textContent = `❌ ${e.message || 'eroare'}${/fetch|Load failed|NetworkError/i.test(e.message) ? ' (blocat CORS sau fără internet)' : e.name === 'AbortError' ? ' (prea lent)' : ''}`;
    }
  }));
}
