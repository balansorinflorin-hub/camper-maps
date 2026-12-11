// In-app check that every external service answers from this browser (incl. CORS).
import { OPEN_METEO_ELEV, OVERPASS, VALHALLA, NOMINATIM, OPEN_METEO, COMMONS_API, WIKIDATA_API, BASE_LAYERS, HIKING_OVERLAY } from './config.js';
import { fetchJSON, esc } from './util.js';

const Q = '[out:json][timeout:25];nwr[amenity=sanitary_dump_station](45.5,25.4,45.8,25.8);out center tags;';
const routeUrl = (costing) => `${VALHALLA}/route?json=${encodeURIComponent(JSON.stringify({
  locations: [{ lat: 45.6427, lon: 25.5887 }, { lat: 45.7983, lon: 24.1256 }],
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
    const r = await fetchJSON(u, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'data=' + encodeURIComponent(Q) }, 40000);
    return `${r.elements.length} puncte de deversare în zona Brașov`;
  }]),
  ...['auto', 'truck', 'pedestrian'].map((c) => [`Rutare ${c === 'auto' ? 'mașină' : c === 'truck' ? 'peste 3,5 t' : 'pe jos'}`, async () => {
    const r = await fetchJSON(routeUrl(c), {}, 40000);
    return `Brașov → Sibiu ${r.trip.summary.length.toFixed(0)} km, „${r.trip.legs[0].maneuvers[0].instruction}”`;
  }]),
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
  ['Căutare locuri (Nominatim)', async () => {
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
      li.querySelector('.small').textContent = `❌ ${e.message || 'eroare'}${e.status ? '' : ' (posibil blocat CORS sau fără internet)'}`;
    }
  }));
}
