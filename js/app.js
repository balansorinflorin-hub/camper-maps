// Camper Maps: main UI.
import { REGION, CATEGORIES, CAT_BY_ID, BASE_LAYERS, HIKING_OVERLAY, VEHICLE_PRESETS, NOMINATIM } from './config.js?v=20261212222011';
import { $, $$, esc, haversine, store, fmtDist, fmtTime, toast, fetchJSON } from './util.js?v=20261212222011';
import { tilesForBounds, loadPois, loadRestrictions, restrictionsOnRoute, hikingRoutesNear, hikingRouteGeometry, poisAlongRoute } from './overpass.js?v=20261212222011';
import { route as calcRoute, sampleShape, maneuverGlyph } from './routing.js?v=20261212222011';
import { Navigator, unlockAudio, beep, speak } from './nav.js?v=20261212222011';
import { SpeedWatcher } from './speed.js?v=20261212222011';
import { runDiagnostics } from './diag.js?v=20261212222011';
import { loadTrailsFor, getRel, allWays, wayLength, sectionPopupHTML, sectionEstimate, trailEstimate, osmcSvg, osmcLabel, parseOsmc, fmtHours, SAC, COLORS } from './trails.js?v=20261212222011';
import { detailsHTML, findPhotos, photosHTML, weatherHTML, poiTitle } from './details.js?v=20261212222011';

// ---------------- State ----------------
const S = {
  vehicle: store.get('vehicle', { preset: 'microcamper', ...VEHICLE_PRESETS.microcamper }),
  cats: store.get('cats', CATEGORIES.filter((c) => c.on).map((c) => c.id)),
  radiusKm: store.get('radiusKm', 0),
  routeOpts: store.get('routeOpts', { avoidTolls: false, avoidHighways: false, avoidUnpaved: false }),
  base: store.get('base', 'Hartă rutieră'),
  favs: store.get('favs', []),
  speedOn: store.get('speedOn', false),
  overSound: store.get('overSound', true),
  pos: null, acc: null, heading: null, speedMs: null,
  following: false,
  start: null, // {ll,label} or null for "my location"
  stops: [], // [{ll,label}]
  mode: 'vehicle',
  routes: [], sel: 0,
  nav: null, rerouting: false, lastReroute: 0,
  restrOn: false, hikeOn: false,
};
const pois = new Map();
const isHeavy = () => S.vehicle.weight > 3.5;

// ---------------- Map ----------------
const map = L.map('map', {
  zoomControl: false,
  maxBounds: L.latLngBounds(REGION.bounds).pad(0.15),
  minZoom: 6,
}).setView(store.get('view', { c: REGION.center }).c, store.get('view', { z: REGION.zoom }).z);
L.control.zoom({ position: 'bottomright' }).addTo(map);
L.control.scale({ imperial: false, position: 'bottomright' }).addTo(map);

const baseLayers = Object.fromEntries(Object.entries(BASE_LAYERS).map(([k, v]) => [k,
  v.overlays ? L.layerGroup([L.tileLayer(v.url, v.opts), ...v.overlays.map((u) => L.tileLayer(u, { maxZoom: 19 }))]) : L.tileLayer(v.url, v.opts)]));
(baseLayers[S.base] || baseLayers['Hartă rutieră']).addTo(map);
const hikingLayer = L.tileLayer(HIKING_OVERLAY.url, HIKING_OVERLAY.opts);

const cluster = L.markerClusterGroup({ maxClusterRadius: 45, disableClusteringAtZoom: 15, chunkedLoading: true, showCoverageOnHover: false });
map.addLayer(cluster);
const routeLayer = L.layerGroup().addTo(map);
const wpLayer = L.layerGroup().addTo(map);
const restrLayer = L.layerGroup().addTo(map);
const hikeSelLayer = L.layerGroup().addTo(map);
const tempLayer = L.layerGroup().addTo(map);

const iconCache = {};
function catIcon(cat) {
  if (!iconCache[cat]) {
    const c = CAT_BY_ID[cat];
    iconCache[cat] = L.divIcon({ className: '', html: `<div class="pm" style="background:${c.color}">${c.icon}</div>`, iconSize: [30, 30], iconAnchor: [15, 15] });
  }
  return iconCache[cat];
}

// ---------------- POIs ----------------
const markers = new Map(); // id -> marker
function refPoint() { return S.pos || [map.getCenter().lat, map.getCenter().lng]; }
function passes(p) {
  if (!S.cats.includes(p.cat)) return false;
  if (S.radiusKm && haversine(refPoint(), [p.lat, p.lon]) > S.radiusKm * 1000) return false;
  return true;
}
function markerFor(p) {
  let m = markers.get(p.id);
  if (!m) {
    m = L.marker([p.lat, p.lon], { icon: catIcon(p.cat), title: poiTitle(p) });
    m.on('click', () => showDetails(p));
    markers.set(p.id, m);
  }
  return m;
}
function renderMarkers() {
  cluster.clearLayers();
  const list = [];
  for (const p of pois.values()) if (passes(p)) list.push(markerFor(p));
  cluster.addLayers(list);
}
function addPois(list) {
  const fresh = [];
  for (const p of list) {
    if (pois.has(p.id)) continue;
    pois.set(p.id, p);
    if (passes(p)) fresh.push(markerFor(p));
  }
  if (fresh.length) cluster.addLayers(fresh);
}

let loadTimer, loadSeq = 0;
function status(msg) {
  const el = $('#status');
  el.textContent = msg || '';
  el.hidden = !msg;
}
function scheduleLoad() {
  clearTimeout(loadTimer);
  loadTimer = setTimeout(loadVisible, 450);
}
async function loadVisible() {
  store.set('view', { c: [map.getCenter().lat, map.getCenter().lng], z: map.getZoom() });
  if (S.restrOn) loadRestr();
  if (map.getZoom() < 10) { status('Apropie harta ca să vezi punctele de interes'); return; }
  const tiles = tilesForBounds(map.getBounds());
  if (tiles.length > 6) { status('Apropie harta ca să vezi punctele de interes'); return; }
  const seq = ++loadSeq;
  status('Încarc punctele de interes…');
  try {
    await loadPois(tiles, (list) => addPois(list));
    if (seq === loadSeq) status('');
  } catch (e) {
    if (seq === loadSeq) status('');
    toast('Serverul OpenStreetMap (Overpass) e ocupat. Reîncerc la următoarea mișcare a hărții.');
  }
}
map.on('moveend', scheduleLoad);

// ---------------- Bottom sheet ----------------
let sheetCtx = null;
function openSheet(html, ctx = null) {
  $('#sheet-body').innerHTML = html;
  $('#sheet').hidden = false;
  $('#sheet').scrollTop = 0;
  document.body.classList.add('sheet-open');
  sheetCtx = ctx;
  $$('#fabs [data-panel]').forEach((b) => b.classList.toggle('on', b.dataset.panel === ctx));
}
function closeSheet() {
  $('#sheet').hidden = true;
  document.body.classList.remove('sheet-open');
  sheetCtx = null;
  $$('#fabs [data-panel]').forEach((b) => b.classList.remove('on'));
}
$('#sheet-close').onclick = closeSheet;
$$('#fabs [data-panel]').forEach((b) =>
  b.addEventListener('click', () => (sheetCtx === b.dataset.panel ? closeSheet() : panels[b.dataset.panel]())));

// ---------------- Panels ----------------
const panels = {
  filters() {
    openSheet(`
      <h2>Puncte de interes</h2>
      <div class="row"><button class="btn small" id="f-ess">Doar esențiale</button><button class="btn small" id="f-all">Toate</button><button class="btn small" id="f-none">Niciunul</button></div>
      <div class="cats">${CATEGORIES.map((c) => `
        <label class="cat"><input type="checkbox" value="${c.id}" ${S.cats.includes(c.id) ? 'checked' : ''}>
        <span class="dot" style="background:${c.color}">${c.icon}</span>${esc(c.label)}</label>`).join('')}</div>
      <label class="field">Arată doar în raza de
        <select id="f-rad">${[0, 5, 10, 20, 50, 100].map((r) => `<option value="${r}" ${r === S.radiusKm ? 'selected' : ''}>${r ? r + ' km' : 'oricât'}</option>`).join('')}</select>
      </label>
      <p class="muted small">Raza se măsoară de la locația ta (sau de la centrul hărții dacă GPS-ul e oprit). Datele vin din OpenStreetMap.</p>`, 'filters');
    const apply = () => { store.set('cats', S.cats); renderMarkers(); };
    $$('#sheet .cat input').forEach((i) => i.addEventListener('change', () => {
      S.cats = $$('#sheet .cat input').filter((x) => x.checked).map((x) => x.value);
      apply();
    }));
    const setAll = (ids) => { S.cats = ids; $$('#sheet .cat input').forEach((x) => (x.checked = ids.includes(x.value))); apply(); };
    $('#f-ess').onclick = () => setAll(['water', 'dump', 'fuel', 'lpg', 'parking_free', 'camper_area', 'campsite']);
    $('#f-all').onclick = () => setAll(CATEGORIES.map((c) => c.id));
    $('#f-none').onclick = () => setAll([]);
    $('#f-rad').onchange = (e) => { S.radiusKm = +e.target.value; store.set('radiusKm', S.radiusKm); renderMarkers(); };
  },

  nearby() {
    const ref = refPoint();
    const list = [...pois.values()].filter(passes)
      .map((p) => ({ p, d: haversine(ref, [p.lat, p.lon]) }))
      .sort((a, b) => a.d - b.d).slice(0, 60);
    const favs = S.favs.map((p) => ({ p, d: haversine(ref, [p.lat, p.lon]) })).sort((a, b) => a.d - b.d);
    const li = ({ p, d }) => {
      const c = CAT_BY_ID[p.cat];
      return `<li data-id="${esc(p.id)}"><span class="d-ico" style="background:${c.color};width:34px;height:34px;font-size:16px">${c.icon}</span>
        <div class="grow"><div class="t">${esc(poiTitle(p))}</div><div class="muted small">${esc(c.label)}</div></div><span class="d">${fmtDist(d)}</span></li>`;
    };
    openSheet(`
      <h2>${S.pos ? 'Lângă mine' : 'Lângă centrul hărții'}</h2>
      ${favs.length ? `<h3>Favorite</h3><ul class="list" id="favlist">${favs.map(li).join('')}</ul><h3>Cele mai apropiate</h3>` : ''}
      ${list.length ? `<ul class="list" id="nearlist">${list.map(li).join('')}</ul>` : '<p class="muted">Niciun punct încărcat aici. Apropie harta (zoom) sau activează alte categorii din POI.</p>'}`, 'nearby');
    $$('#sheet li[data-id]').forEach((el) => el.addEventListener('click', () => {
      const p = pois.get(el.dataset.id) || S.favs.find((f) => f.id === el.dataset.id);
      map.setView([p.lat, p.lon], Math.max(map.getZoom(), 15));
      showDetails(p);
    }));
  },

  layers() {
    openSheet(`
      <h2>Hartă</h2>
      ${Object.keys(BASE_LAYERS).map((k) => `<label class="chk"><input type="radio" name="base" value="${esc(k)}" ${k === S.base ? 'checked' : ''}> ${esc(k)}</label>`).join('')}
      <h3>Straturi</h3>
      <label class="chk"><input type="checkbox" id="l-hike" ${S.hikeOn ? 'checked' : ''}> Trasee turistice marcate (pe jos)</label>
      <label class="field">Colorează traseele după
        <select id="l-tmode"><option value="marking" ${S.trailMode === 'marking' ? 'selected' : ''}>marcaj (culoarea de pe teren)</option><option value="difficulty" ${S.trailMode === 'difficulty' ? 'selected' : ''}>dificultate (T1–T6)</option></select></label>
      <div class="muted small">${Object.values(SAC).map((x) => `<span class="sac" style="background:${x.c}"></span>${x.t} ${x.ro}`).join('<br>')}<br><span class="sac" style="background:#9e9e9e"></span>linie punctată = dificultate nemarcată</div>
      <label class="chk"><input type="checkbox" id="l-restr" ${S.restrOn ? 'checked' : ''}> Restricții de gabarit pentru vehiculul meu</label>`, 'layers');
    $$('#sheet input[name=base]').forEach((r) => r.addEventListener('change', () => setBase(r.value)));
    $('#l-hike').onchange = (e) => setHike(e.target.checked);
    $('#l-restr').onchange = (e) => setRestr(e.target.checked);
    $('#l-tmode').onchange = (e) => { S.trailMode = e.target.value; store.set('trailMode', S.trailMode); redrawTrails(); };
  },

  settings() {
    const v = S.vehicle;
    openSheet(`
      <h2>Vehiculul meu</h2>
      <label class="field">Tip
        <select id="v-preset">${Object.entries(VEHICLE_PRESETS).map(([k, p]) => `<option value="${k}" ${k === v.preset ? 'selected' : ''}>${esc(p.label)}</option>`).join('')}<option value="custom" ${v.preset === 'custom' ? 'selected' : ''}>Personalizat</option></select>
      </label>
      <div class="grid2">
        <label class="field">Înălțime (m, cu cortul/portbagajul)<input id="v-height" type="number" step="0.05" min="1" max="5" value="${v.height}"></label>
        <label class="field">Lățime (m, fără oglinzi)<input id="v-width" type="number" step="0.05" min="1" max="3" value="${v.width}"></label>
        <label class="field">Lungime (m)<input id="v-length" type="number" step="0.1" min="2" max="20" value="${v.length}"></label>
        <label class="field">Masă maximă (t)<input id="v-weight" type="number" step="0.1" min="0.5" max="20" value="${v.weight}"></label>
      </div>
      <p class="muted small">Traseele ocolesc podurile joase, drumurile înguste și limitele de tonaj din OpenStreetMap. Peste 3,5 t se aplică limitele de viteză pentru categoria C.</p>
      <h3>Avertizare viteză</h3>
      <label class="chk"><input type="checkbox" id="s-sound" ${S.overSound ? 'checked' : ''}> Sunet când depășesc limita legală</label>
      <p class="muted small">Limita vine din OpenStreetMap când e marcată. Altfel e estimată după tipul drumului (localitate 50, drum național 90, drum european 100, drum expres 120, autostradă 130; în Moldova 50/90). Cercul punctat înseamnă limită estimată. Verifică mereu indicatoarele.</p>
      <h3>Servicii externe</h3>
      <p class="muted small">Verifică de pe telefonul tău că toate sursele de date răspund (hărți, puncte de interes, rutare, căutare, vreme, poze).</p>
      <button class="btn" id="s-diag" type="button">Verifică serviciile</button>
      <div id="diagbox"></div>`, 'settings');
    $('#s-diag').onclick = () => runDiagnostics($('#diagbox'));
    const save = () => {
      S.vehicle = {
        preset: $('#v-preset').value,
        height: +$('#v-height').value, width: +$('#v-width').value, length: +$('#v-length').value, weight: +$('#v-weight').value,
      };
      store.set('vehicle', S.vehicle);
      if (S.restrOn) loadRestr();
    };
    $('#v-preset').onchange = (e) => {
      const p = VEHICLE_PRESETS[e.target.value];
      if (p) for (const k of ['height', 'width', 'length', 'weight']) $('#v-' + k).value = p[k];
      save();
    };
    ['height', 'width', 'length', 'weight'].forEach((k) => $('#v-' + k).addEventListener('change', () => { $('#v-preset').value = 'custom'; save(); }));
    $('#s-sound').onchange = (e) => { S.overSound = e.target.checked; store.set('overSound', S.overSound); };
  },

  route() { renderRoutePanel(); },
};

function setBase(name) {
  for (const l of Object.values(baseLayers)) map.removeLayer(l);
  baseLayers[name].addTo(map);
  S.base = name;
  store.set('base', name);
}

// ---------------- POI details ----------------
function isFav(p) { return S.favs.some((f) => f.id === p.id); }
function showDetails(p) {
  openSheet(detailsHTML(p, S.pos, isFav(p)), 'details');
  const body = $('#sheet-body');
  body.querySelector('[data-act=nav]').onclick = () => { S.stops = [{ ll: [p.lat, p.lon], label: poiTitle(p) }]; computeRoute(); };
  body.querySelector('[data-act=stop]').onclick = () => { addStop([p.lat, p.lon], poiTitle(p)); };
  body.querySelector('[data-act=fav]').onclick = (e) => {
    if (isFav(p)) S.favs = S.favs.filter((f) => f.id !== p.id);
    else S.favs.push({ id: p.id, type: p.type, osmId: p.osmId, lat: p.lat, lon: p.lon, cat: p.cat, tags: p.tags });
    store.set('favs', S.favs);
    e.target.textContent = isFav(p) ? '★ Salvat' : '☆ Favorit';
  };
  body.querySelector('[data-act=weather]').onclick = (e) => showWeather(p.lat, p.lon, $('#d-weather'), e.target);
  findPhotos(p).then((ph) => { const el = $('#d-photos'); if (el) el.innerHTML = photosHTML(ph); });
}

async function showWeather(lat, lon, target, btn) {
  if (btn) btn.disabled = true;
  target.innerHTML = '<p class="muted small">Încarc vremea…</p>';
  try { target.innerHTML = await weatherHTML(lat, lon); }
  catch { target.innerHTML = '<p class="muted small">Nu am putut încărca vremea.</p>'; }
  if (btn) btn.disabled = false;
}

// ---------------- Long press / search result actions ----------------
function placeActions(ll, label) {
  const html = `<div class="popup-actions"><b>${esc(label || 'Punct ales')}</b>
    <button class="btn small primary" data-a="nav">Navighează aici</button>
    <button class="btn small" data-a="stop">Adaugă ca oprire</button>
    <button class="btn small" data-a="start">Pornește de aici</button>
    <button class="btn small" data-a="wx">Vremea aici</button>
    ${S.hikeOn ? '<button class="btn small" data-a="hike">Trasee pe aici</button>' : ''}</div>`;
  tempLayer.clearLayers();
  const pop = L.popup({ closeButton: true }).setLatLng(ll).setContent(html).openOn(map);
  const el = pop.getElement();
  const lbl = label || `${ll[0].toFixed(5)}, ${ll[1].toFixed(5)}`;
  el.querySelector('[data-a=nav]').onclick = () => { map.closePopup(); S.stops = [{ ll, label: lbl }]; computeRoute(); };
  el.querySelector('[data-a=stop]').onclick = () => { map.closePopup(); addStop(ll, lbl); };
  el.querySelector('[data-a=start]').onclick = () => { map.closePopup(); S.start = { ll, label: lbl }; renderWaypoints(); renderRoutePanel(); };
  el.querySelector('[data-a=wx]').onclick = () => {
    map.closePopup();
    openSheet(`<h2>${esc(lbl)}</h2><div id="wxbox"></div>`, 'weather');
    showWeather(ll[0], ll[1], $('#wxbox'));
  };
  const hb = el.querySelector('[data-a=hike]');
  if (hb) hb.onclick = () => { map.closePopup(); findTrails(ll); };
}
map.on('contextmenu', (e) => placeActions([e.latlng.lat, e.latlng.lng]));

// ---------------- Search ----------------
async function geocode(q) {
  const vb = REGION.bounds;
  return fetchJSON(`${NOMINATIM}/search?format=jsonv2&limit=8&accept-language=ro&countrycodes=${REGION.countries}&viewbox=${vb[0][1]},${vb[1][0]},${vb[1][1]},${vb[0][0]}&q=${encodeURIComponent(q)}`, {}, 12000);
}
const shortName = (r) => r.name || r.display_name.split(',')[0];
$('#search').addEventListener('submit', async (e) => {
  e.preventDefault();
  const q = $('#q').value.trim();
  const ul = $('#results');
  if (!q) { ul.hidden = true; return; }
  ul.innerHTML = '<li class="muted">Caut…</li>';
  ul.hidden = false;
  try {
    const res = await geocode(q);
    if (!res.length) { ul.innerHTML = '<li class="muted">Nimic găsit în România sau Moldova.</li>'; return; }
    ul.innerHTML = res.map((r, i) => `<li data-i="${i}">${esc(r.display_name)}</li>`).join('');
    $$('#results li[data-i]').forEach((li) => li.addEventListener('click', () => {
      const r = res[+li.dataset.i];
      const ll = [+r.lat, +r.lon];
      ul.hidden = true;
      $('#q').blur();
      S.following = false; updateLocateBtn();
      map.setView(ll, 14);
      placeActions(ll, r.name || r.display_name.split(',')[0]);
    }));
  } catch {
    ul.innerHTML = '<li class="muted">Căutarea nu a mers. Încearcă din nou.</li>';
  }
});
map.on('click', () => { $('#results').hidden = true; });

// ---------------- GPS ----------------
let watchId = null, meMarker = null, accCircle = null;
const meIcon = () => L.divIcon({ className: '', html: `<div class="me">${S.heading != null ? `<i style="transform:rotate(${S.heading}deg);transform-origin:6px 23px"></i>` : ''}</div>`, iconSize: [20, 20], iconAnchor: [10, 10] });

function startGPS() {
  if (watchId != null) return;
  if (!('geolocation' in navigator)) { toast('Telefonul nu oferă localizare GPS.'); return; }
  watchId = navigator.geolocation.watchPosition(onPos, (err) => {
    if (err.code === 1) { toast('Permite accesul la locație pentru această aplicație.'); stopGPS(); }
  }, { enableHighAccuracy: true, maximumAge: 1000, timeout: 30000 });
  store.set('gps', true);
}
function stopGPS() {
  if (watchId != null) navigator.geolocation.clearWatch(watchId);
  watchId = null;
  store.set('gps', false);
}

const speedWatcher = new SpeedWatcher(isHeavy, renderSpeed);
let firstFix = true;
function onPos(gp) {
  const ll = [gp.coords.latitude, gp.coords.longitude];
  if (S.pos && haversine(S.pos, ll) > 4 && gp.coords.heading == null) {
    const y = Math.sin((ll[1] - S.pos[1]) * Math.PI / 180) * Math.cos(ll[0] * Math.PI / 180);
    const x = Math.cos(S.pos[0] * Math.PI / 180) * Math.sin(ll[0] * Math.PI / 180) - Math.sin(S.pos[0] * Math.PI / 180) * Math.cos(ll[0] * Math.PI / 180) * Math.cos((ll[1] - S.pos[1]) * Math.PI / 180);
    S.heading = (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  } else if (gp.coords.heading != null && !isNaN(gp.coords.heading)) S.heading = gp.coords.heading;
  S.pos = ll;
  S.acc = gp.coords.accuracy;
  S.speedMs = gp.coords.speed;
  if (!meMarker) {
    meMarker = L.marker(ll, { icon: meIcon(), interactive: false, zIndexOffset: 1000 }).addTo(map);
    accCircle = L.circle(ll, { radius: S.acc, stroke: false, fillOpacity: 0.12, interactive: false }).addTo(map);
  } else {
    meMarker.setLatLng(ll).setIcon(meIcon());
    accCircle.setLatLng(ll).setRadius(S.acc);
  }
  if (firstFix) { firstFix = false; if (S.following) map.setView(ll, Math.max(map.getZoom(), 14)); }
  else if (S.following) map.panTo(ll, { animate: true, duration: 0.5 });
  if (S.speedOn || S.nav) speedWatcher.update(gp);
  if (S.nav) navTick(gp);
}

function updateLocateBtn() { $('#fab-locate').classList.toggle('on', S.following); }
$('#fab-locate').onclick = () => {
  if (watchId == null) { S.following = true; firstFix = true; startGPS(); }
  else if (S.pos) { S.following = true; map.setView(S.pos, Math.max(map.getZoom(), 15)); }
  updateLocateBtn();
};
map.on('dragstart', () => { S.following = false; updateLocateBtn(); });

// ---------------- Speedometer ----------------
let lastBeep = 0;
function renderSpeed({ speed, limit, exact, name, over }) {
  $('#sp-val').textContent = speed != null ? Math.round(speed) : '–';
  const lim = $('#sp-limit');
  lim.textContent = limit || '–';
  lim.classList.toggle('est', !!limit && !exact);
  lim.title = limit ? (exact ? 'Limită din OpenStreetMap' : 'Limită estimată după tipul drumului') : 'Limită necunoscută';
  $('#sp-road').textContent = name || '';
  $('#speedo').classList.toggle('over', !!over);
  if (over && S.overSound && Date.now() - lastBeep > 8000) {
    lastBeep = Date.now();
    beep();
    try { navigator.vibrate?.([200, 100, 200]); } catch {}
  }
}
function setSpeedo(on) {
  S.speedOn = on;
  store.set('speedOn', on);
  $('#speedo').hidden = !(on || S.nav);
  $('#fab-speed').classList.toggle('on', on);
  if (on) { unlockAudio(); startGPS(); }
}
$('#fab-speed').onclick = () => setSpeedo(!S.speedOn);

// ---------------- Restrictions ----------------
let restrSeq = 0;
async function loadRestr() {
  restrLayer.clearLayers();
  if (!S.restrOn) return;
  if (map.getZoom() < 11) { toast('Apropie harta ca să vezi restricțiile de gabarit.'); return; }
  const seq = ++restrSeq;
  try {
    const list = await loadRestrictions(map.getBounds(), S.vehicle);
    if (seq !== restrSeq || !S.restrOn) return;
    for (const r of list) {
      L.marker([r.lat, r.lon], { icon: L.divIcon({ className: '', html: '<div class="rm">!</div>', iconSize: [30, 30], iconAnchor: [15, 15] }) })
        .bindPopup(`<b>Nu trece vehiculul tău</b><br>${r.probs.map(esc).join('<br>')}${r.name ? '<br><span class="muted">' + esc(r.name) + '</span>' : ''}`)
        .addTo(restrLayer);
    }
    if (!list.length) toast('Nicio restricție pentru vehiculul tău în zona vizibilă.');
  } catch { toast('Nu am putut încărca restricțiile acum.'); }
}
function setRestr(on) {
  S.restrOn = on;
  $('#fab-restr').classList.toggle('on', on);
  loadRestr();
}
$('#fab-restr').onclick = () => setRestr(!S.restrOn);

// ---------------- Hiking ----------------
// Below zoom 12: Waymarked Trails tiles. From zoom 12: trails drawn from OSM with their real marking.
const trailLayer = L.layerGroup().addTo(map);
const trailSymLayer = L.layerGroup();
const drawnWays = new Set();
S.trailMode = store.get('trailMode', 'marking'); // 'marking' | 'difficulty'

function drawWay(w) {
  if (drawnWays.has(w.id)) return;
  const rels = [...w.rels].map(getRel).filter(Boolean);
  if (!rels.length) return;
  drawnWays.add(w.id);
  const sac = SAC[w.tags.sac_scale];
  if (S.trailMode === 'difficulty') {
    L.polyline(w.geom, { color: '#fff', weight: 8, opacity: 0.9, interactive: false }).addTo(trailLayer);
    L.polyline(w.geom, { color: sac?.c || '#9e9e9e', weight: 5, dashArray: sac ? null : '6 6', interactive: false }).addTo(trailLayer);
  } else {
    L.polyline(w.geom, { color: '#fff', weight: 8, opacity: 0.85, interactive: false }).addTo(trailLayer);
    const n = rels.length, seg = 14;
    rels.forEach((r, k) => L.polyline(w.geom, {
      color: COLORS[r.osmc?.way] || COLORS[r.osmc?.fgColor] || '#c62828', weight: 4.5, interactive: false,
      dashArray: n > 1 ? `${seg} ${seg * (n - 1)}` : null, dashOffset: String(k * seg),
    }).addTo(trailLayer));
  }
  L.polyline(w.geom, { weight: 20, opacity: 0, bubblingMouseEvents: false })
    .on('click', (e) => openSection(w, e.latlng)).addTo(trailLayer);
  // Trail marks along longer sections.
  if (wayLength(w) > 250) {
    const mid = w.geom[Math.floor(w.geom.length / 2)];
    const html = `<div class="tsym">${rels.slice(0, 4).map((r) => osmcSvg(r.osmc, 18)).join('')}</div>`;
    L.marker(mid, { icon: L.divIcon({ className: '', html, iconSize: [rels.slice(0, 4).length * 20, 20], iconAnchor: [rels.slice(0, 4).length * 10, 10] }), interactive: false }).addTo(trailSymLayer);
  }
}
function redrawTrails() {
  trailLayer.clearLayers(); trailSymLayer.clearLayers(); drawnWays.clear();
  for (const w of allWays()) drawWay(w);
}
function updateTrailLayers() {
  const z = map.getZoom();
  const vector = S.hikeOn && z >= 12;
  if (S.hikeOn && !vector) hikingLayer.addTo(map); else map.removeLayer(hikingLayer);
  if (vector) trailLayer.addTo(map); else map.removeLayer(trailLayer);
  if (vector && z >= 14) trailSymLayer.addTo(map); else map.removeLayer(trailSymLayer);
}
let trailSeq = 0;
async function loadTrails() {
  updateTrailLayers();
  if (!S.hikeOn || map.getZoom() < 12) return;
  const seq = ++trailSeq;
  status('Încarc traseele marcate…');
  try {
    const ok = await loadTrailsFor(map.getBounds(), (list) => list.forEach(drawWay));
    if (seq === trailSeq) status('');
    if (!ok) status('');
  } catch {
    if (seq === trailSeq) status('');
    toast('Nu am putut încărca traseele acum (server ocupat).');
  }
}
map.on('moveend', () => { if (S.hikeOn) loadTrails(); });
map.on('zoomend', updateTrailLayers);

function setHike(on) {
  S.hikeOn = on;
  $('#fab-hike').classList.toggle('on', on);
  if (on) {
    toast(map.getZoom() >= 12 ? 'Atinge un traseu ca să vezi dificultatea și durata.' : 'Apropie harta ca să vezi marcajele și dificultatea pe porțiuni.');
    loadTrails();
  } else {
    hikeSelLayer.clearLayers();
    updateTrailLayers();
  }
}
$('#fab-hike').onclick = () => setHike(!S.hikeOn);
map.on('click', (e) => { if (S.hikeOn && !S.nav && map.getZoom() < 12) findTrails([e.latlng.lat, e.latlng.lng]); });

function openSection(w, latlng) {
  const el = document.createElement('div');
  el.innerHTML = sectionPopupHTML(w);
  const pop = L.popup({ maxWidth: 320 }).setLatLng(latlng).setContent(el).openOn(map);
  el.querySelectorAll('[data-rel]').forEach((b) => b.addEventListener('click', () => {
    map.closePopup();
    const r = getRel(+b.dataset.rel);
    showTrail({ id: r.id, tags: r.tags });
  }));
  if (!w.tags.duration) {
    sectionEstimate(w).then((c) => {
      const td = el.querySelector('#sec-dur');
      if (!td) return;
      td.innerHTML = c.up + c.down < 15
        ? `≈ ${fmtHours(c.there)} <span class="muted">(estimat)</span>`
        : `≈ ${fmtHours(c.there)} / ${fmtHours(c.back)} <span class="muted">(estimat, dus / întors; ↑${c.up} m ↓${c.down} m)</span>`;
      pop.update();
    }).catch(() => { const td = el.querySelector('#sec-dur'); if (td) td.textContent = 'necunoscută (altitudinea nu a putut fi citită)'; });
  }
}

async function findTrails(ll) {
  openSheet('<h2>Trasee turistice</h2><p class="muted">Caut trasee marcate în jurul punctului…</p>', 'hike');
  try {
    const rad = map.getZoom() >= 11 ? 150 : 400;
    const list = await hikingRoutesNear(ll[0], ll[1], rad);
    if (sheetCtx !== 'hike') return;
    if (!list.length) { $('#sheet-body').innerHTML = '<h2>Trasee turistice</h2><p class="muted">Niciun traseu marcat chiar aici. Apropie harta (de la zoom mare traseele se desenează cu marcajul lor) sau atinge exact linia colorată.</p>'; return; }
    $('#sheet-body').innerHTML = `<h2>Trasee turistice</h2><ul class="list">${list.map((r) => {
      const o = parseOsmc(r.tags['osmc:symbol']);
      return `<li data-id="${r.id}">${osmcSvg(o, 26)}<div class="grow"><div class="t">${esc(r.tags.name || r.tags.ref || 'Traseu fără nume')}</div><div class="muted small">${esc(osmcLabel(o) || 'marcaj necunoscut')}${r.tags.distance ? ' · ' + esc(r.tags.distance) + ' km' : ''}</div></div></li>`;
    }).join('')}</ul>`;
    $$('#sheet li[data-id]').forEach((li) => li.addEventListener('click', () => showTrail(list.find((r) => r.id === +li.dataset.id))));
  } catch {
    if (sheetCtx === 'hike') $('#sheet-body').innerHTML = '<h2>Trasee turistice</h2><p class="muted">Serverul nu răspunde acum. Încearcă din nou.</p>';
  }
}

async function showTrail(r) {
  openSheet(`<h2>${esc(r.tags.name || r.tags.ref || 'Traseu')}</h2><p class="muted">Încarc traseul…</p>`, 'trail');
  try {
    const { tags, ways: tw } = await hikingRouteGeometry(r.id);
    const t = { ...r.tags, ...tags };
    const o = parseOsmc(t['osmc:symbol']);
    const lines = tw.map((w) => w.geom);
    hikeSelLayer.clearLayers();
    let len = 0;
    const bySac = {};
    for (const w of tw) {
      let d = 0;
      for (let i = 1; i < w.geom.length; i++) d += haversine(w.geom[i - 1], w.geom[i]);
      len += d;
      const k = w.tags.sac_scale && SAC[w.tags.sac_scale] ? w.tags.sac_scale : 'unknown';
      bySac[k] = (bySac[k] || 0) + d;
    }
    L.polyline(lines, { color: '#000', weight: 11, opacity: 0.35, interactive: false }).addTo(hikeSelLayer);
    const pl = L.polyline(lines, { color: COLORS[o?.way] || '#e65100', weight: 7, opacity: 0.95, interactive: false }).addTo(hikeSelLayer);
    map.fitBounds(pl.getBounds(), { padding: [30, 30] });
    const ref = refPoint();
    let near = lines[0][0], nd = Infinity;
    for (const l of lines) for (const p of l) { const d = haversine(ref, p); if (d < nd) { nd = d; near = p; } }
    const sacRows = [...Object.keys(SAC), 'unknown'].filter((k) => bySac[k]).map((k) => {
      const s = SAC[k];
      const pct = Math.round((bySac[k] / len) * 100);
      return `<div class="sacrow"><span class="sac" style="background:${s ? s.c : '#9e9e9e'}"></span><span class="grow">${s ? s.t + ' ' + s.ro : 'Nemarcat în OSM'}</span><span class="muted small">${fmtDist(bySac[k])} · ${pct}%</span></div>`;
    }).join('');
    const rows = [
      ['Marcaj', o ? osmcLabel(o) : ''],
      ['Lungime', t.distance ? `${t.distance} km (oficial)` : fmtDist(len)],
      ['De la', t.from], ['Până la', t.to],
      ['Durată', t.duration ? `${t.duration} (din OSM)` : null],
      ['Administrator', t.operator], ['Notă', t.description || t.note],
    ].filter(([, v]) => v);
    $('#sheet-body').innerHTML = `<div class="d-head">${osmcSvg(o, 40)}<div><h2>${esc(t.name || t.ref || 'Traseu')}</h2><div class="muted">${esc(t.network === 'lwn' ? 'traseu local' : t.network === 'rwn' ? 'traseu regional' : t.network === 'nwn' ? 'traseu național' : t.network === 'iwn' ? 'traseu internațional' : '')}</div></div></div>
      <table class="tags">${rows.map(([k, v]) => `<tr><th>${k}</th><td>${esc(v)}</td></tr>`).join('')}
        ${t.duration ? '' : '<tr><th>Durată</th><td id="tr-dur"><span class="muted">se calculează…</span></td></tr>'}
        <tr><th>Altitudine</th><td id="tr-alt"><span class="muted">se calculează…</span></td></tr></table>
      <h3>Dificultate pe porțiuni</h3>${sacRows}
      <p class="muted small">Atinge o porțiune pe hartă ca să vezi dificultatea și durata ei. Durata estimată folosește regula standard de drumeție: 4 km/h pe plat, 300 m/h la urcare, 500 m/h la coborâre.</p>
      <div class="d-actions">
        <button class="btn primary" id="tr-go">Du-mă la cel mai apropiat punct</button>
        <button class="btn" id="tr-wx">Vremea</button>
      </div>
      <div id="tr-wxbox"></div>
      <div class="d-links"><a href="https://hiking.waymarkedtrails.org/#route?id=${r.id}" target="_blank" rel="noopener">Profil de altitudine pe Waymarked Trails</a>
      <a href="https://www.openstreetmap.org/relation/${r.id}" target="_blank" rel="noopener">Vezi în OpenStreetMap</a></div>`;
    $('#tr-go').onclick = () => { S.stops = [{ ll: near, label: 'Început traseu: ' + (t.name || t.ref || '') }]; computeRoute(); };
    $('#tr-wx').onclick = (e) => showWeather(near[0], near[1], $('#tr-wxbox'), e.target);
    trailEstimate(lines).then((c) => {
      const d = $('#tr-dur');
      if (d) d.innerHTML = `≈ ${fmtHours(c.hours)} <span class="muted">(estimat, fără pauze)</span>`;
      const a = $('#tr-alt');
      if (a) a.textContent = `${c.min}–${c.max} m · urcare totală ${c.up} m, coborâre ${c.down} m`;
    }).catch(() => {
      const d = $('#tr-dur'); if (d) d.textContent = 'necunoscută';
      const a = $('#tr-alt'); if (a) a.textContent = 'nu a putut fi citită';
    });
  } catch {
    $('#sheet-body').innerHTML = '<p class="muted">Nu am putut încărca traseul.</p>';
  }
}

// ---------------- Route planning ----------------
function addStop(ll, label) {
  S.stops.push({ ll, label });
  renderWaypoints();
  renderRoutePanel();
  toast(`Adăugat: ${label}`);
}
function renderWaypoints() {
  wpLayer.clearLayers();
  if (S.start) L.marker(S.start.ll, { icon: L.divIcon({ className: '', html: '<div class="wp">S</div>', iconSize: [26, 26], iconAnchor: [13, 13] }) }).addTo(wpLayer);
  S.stops.forEach((s, i) => {
    const last = i === S.stops.length - 1;
    L.marker(s.ll, { icon: L.divIcon({ className: '', html: `<div class="wp">${last ? '★' : i + 1}</div>`, iconSize: [26, 26], iconAnchor: [13, 13] }) }).addTo(wpLayer);
  });
}

function renderRoutePanel() {
  const r = S.routes[S.sel];
  const rows = [
    `<div class="wprow"><span class="wp">S</span><span class="grow">${esc(S.start ? S.start.label : 'Locația mea')}</span>${S.start ? '<button class="btn small" data-rm="start">✕</button>' : ''}</div>`,
    ...S.stops.map((s, i) => `<div class="wprow"><span class="wp">${i === S.stops.length - 1 ? '★' : i + 1}</span><span class="grow">${esc(s.label)}</span>
      ${i > 0 ? `<button class="btn small" data-up="${i}" title="Mută mai sus">↑</button>` : ''}<button class="btn small" data-rm="${i}">✕</button></div>`),
  ].join('');
  openSheet(`
    <h2>Traseu</h2>
    <div class="seg"><button data-mode="vehicle" class="${S.mode === 'vehicle' ? 'on' : ''}">Cu vehiculul</button><button data-mode="foot" class="${S.mode === 'foot' ? 'on' : ''}">Pe jos</button></div>
    <div class="wps">${rows}</div>
    <form class="rsearch" data-target="start"><input type="search" placeholder="De la: oraș, adresă (gol = locația mea)" aria-label="De la"><button class="btn" type="submit">Caută</button><ul class="list rres" hidden></ul></form>
    <form class="rsearch" data-target="stop"><input type="search" placeholder="${S.stops.length ? 'Adaugă încă o oprire / destinație' : 'Până la: oraș, adresă, loc'}" aria-label="Până la"><button class="btn" type="submit">Caută</button><ul class="list rres" hidden></ul></form>
    ${S.start && S.stops.length ? '<button class="btn small" id="r-swap" type="button">⇅ Inversează start și destinație</button>' : ''}
    ${S.stops.length ? '' : '<p class="muted small">Poți alege și apăsând lung pe hartă („Pornește de aici” / „Navighează aici”) sau dintr-un punct de interes.</p>'}
    ${S.mode === 'vehicle' ? `
      <label class="chk"><input type="checkbox" id="o-toll" ${S.routeOpts.avoidTolls ? 'checked' : ''}> Evită drumurile cu taxă</label>
      <label class="chk"><input type="checkbox" id="o-hw" ${S.routeOpts.avoidHighways ? 'checked' : ''}> Evită autostrăzile</label>
      <label class="chk"><input type="checkbox" id="o-unp" ${S.routeOpts.avoidUnpaved ? 'checked' : ''}> Evită drumurile nepavate</label>
      <p class="muted small">Gabarit: ${S.vehicle.height} m înălțime, ${S.vehicle.width} m lățime, ${S.vehicle.length} m lungime, ${S.vehicle.weight} t. Schimbă din „Vehicul”.</p>` : ''}
    <div class="row">
      <button class="btn primary" id="r-calc" ${S.stops.length ? '' : 'disabled'}>Calculează traseul</button>
      ${S.stops.length || S.routes.length ? '<button class="btn" id="r-clear">Șterge tot</button>' : ''}
    </div>
    ${r ? `
      <div class="routes">${S.routes.map((x, i) => `<div class="rt ${i === S.sel ? 'sel' : ''}" data-r="${i}"><b>${fmtTime(x.timeS)}</b> · ${x.lengthKm.toFixed(1).replace('.', ',')} km
        <span class="muted small">${i ? 'alternativă' : 'recomandat'}${x.hasToll ? ' · cu taxă' : ''}${x.hasHighway ? ' · autostradă' : ''}${Array.isArray(x.restr) ? (x.restr.length ? ' · ⚠ restricții gabarit' : ' · ✓ gabarit') : ''}</span></div>`).join('')}</div>
      ${restrHTML(r)}
      ${r.warnings.length ? `<div class="alert warn">${r.warnings.map(esc).join('<br>')}</div>` : ''}
      <div class="row">
        <button class="btn primary" id="r-go">Pornește navigația</button>
        <button class="btn" id="r-along">Apă, deversare, benzină pe traseu</button>
      </div>
      <h3>Indicații</h3>
      <ol class="man">${r.maneuvers.map((m) => `<li><span class="g">${maneuverGlyph(m.type)}</span><span>${esc(m.instruction)}</span><span class="l">${m.length ? fmtDist(m.length * 1000) : ''}</span></li>`).join('')}</ol>` : ''}`, 'route');

  $$('#sheet [data-mode]').forEach((b) => b.addEventListener('click', () => { S.mode = b.dataset.mode; S.routes = []; routeLayer.clearLayers(); renderRoutePanel(); }));
  $$('#sheet [data-rm]').forEach((b) => b.addEventListener('click', () => {
    if (b.dataset.rm === 'start') S.start = null; else S.stops.splice(+b.dataset.rm, 1);
    renderWaypoints(); renderRoutePanel();
  }));
  $$('#sheet [data-up]').forEach((b) => b.addEventListener('click', () => {
    const i = +b.dataset.up;
    [S.stops[i - 1], S.stops[i]] = [S.stops[i], S.stops[i - 1]];
    renderWaypoints(); renderRoutePanel();
  }));
  const opt = (id, key) => { const el = $(id); if (el) el.onchange = () => { S.routeOpts[key] = el.checked; store.set('routeOpts', S.routeOpts); }; };
  opt('#o-toll', 'avoidTolls'); opt('#o-hw', 'avoidHighways'); opt('#o-unp', 'avoidUnpaved');
  $('#r-calc').onclick = computeRoute;
  $$('#sheet form.rsearch').forEach((f) => f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = f.querySelector('input').value.trim();
    const ul = f.querySelector('ul');
    if (!q) { if (f.dataset.target === 'start') { S.start = null; renderWaypoints(); renderRoutePanel(); } return; }
    ul.hidden = false;
    ul.innerHTML = '<li class="muted">Caut…</li>';
    try {
      const res = await geocode(q);
      if (!res.length) { ul.innerHTML = '<li class="muted">Nimic găsit în România sau Moldova.</li>'; return; }
      ul.innerHTML = res.map((r, i) => `<li data-i="${i}"><span class="grow">${esc(r.display_name)}</span></li>`).join('');
      ul.querySelectorAll('li[data-i]').forEach((li) => li.addEventListener('click', () => {
        const r = res[+li.dataset.i];
        const pt = { ll: [+r.lat, +r.lon], label: shortName(r) };
        if (f.dataset.target === 'start') S.start = pt; else S.stops.push(pt);
        S.routes = []; routeLayer.clearLayers();
        renderWaypoints();
        if (S.start && S.stops.length) computeRoute(); else renderRoutePanel();
      }));
    } catch { ul.innerHTML = '<li class="muted">Căutarea nu a mers. Încearcă din nou.</li>'; }
  }));
  const swap = $('#r-swap');
  if (swap) swap.onclick = () => {
    const all = [S.start, ...S.stops].reverse();
    S.start = all[0];
    S.stops = all.slice(1);
    renderWaypoints(); computeRoute();
  };
  const clr = $('#r-clear');
  if (clr) clr.onclick = () => { S.stops = []; S.start = null; S.routes = []; routeLayer.clearLayers(); renderWaypoints(); renderRoutePanel(); };
  $$('#sheet [data-r]').forEach((d) => d.addEventListener('click', () => { S.sel = +d.dataset.r; drawRoutes(); renderRoutePanel(); }));
  $$('#sheet [data-rx]').forEach((li) => li.addEventListener('click', () => {
    const x = S.routes[S.sel].restr[+li.dataset.rx];
    map.setView([x.lat, x.lon], 17);
    L.popup().setLatLng([x.lat, x.lon]).setContent(`<b>Restricție</b><br>${x.probs.map(esc).join('<br>')}`).openOn(map);
  }));
  const go = $('#r-go');
  if (go) go.onclick = startNav;
  const along = $('#r-along');
  if (along) along.onclick = () => showAlongRoute(along);
}

function startPoint() {
  if (S.start) return S.start.ll;
  return S.pos;
}

async function computeRoute() {
  let from = startPoint();
  if (!from) {
    startGPS();
    toast('Aștept locația GPS…');
    for (let i = 0; i < 20 && !S.pos; i++) await new Promise((r) => setTimeout(r, 500));
    from = startPoint();
    if (!from) { toast('Nu am locația ta. Alege un punct de start: apasă lung pe hartă → „Pornește de aici”.'); renderRoutePanel(); return; }
  }
  renderWaypoints();
  openSheet('<h2>Traseu</h2><p class="muted">Calculez traseul…</p>', 'route');
  try {
    S.routes = await calcRoute([from, ...S.stops.map((s) => s.ll)], S.mode, S.vehicle, S.routeOpts);
    S.sel = 0;
    drawRoutes(true);
    if (S.mode === 'vehicle') S.routes.forEach(checkRouteRestrictions);
  } catch (e) {
    S.routes = [];
    let msg = 'Nu am putut calcula traseul.';
    try { const b = JSON.parse(e.body || '{}'); if (b.error) msg += ' ' + b.error; } catch {}
    toast(msg, 6000);
  }
  renderRoutePanel();
}

function drawRoutes(fit) {
  routeLayer.clearLayers();
  S.routes.forEach((r, i) => {
    if (i === S.sel) return;
    L.polyline(r.shape, { color: '#7d8a82', weight: 6, opacity: 0.7 })
      .on('click', () => { S.sel = i; drawRoutes(); renderRoutePanel(); }).addTo(routeLayer);
  });
  const r = S.routes[S.sel];
  if (!r) return;
  L.polyline(r.shape, { color: '#0d47a1', weight: 9, opacity: 0.35 }).addTo(routeLayer);
  const main = L.polyline(r.shape, { color: S.mode === 'foot' ? '#e65100' : '#1e88e5', weight: 5, opacity: 0.95 }).addTo(routeLayer);
  if (fit) map.fitBounds(main.getBounds(), { padding: [40, 40] });
}

/** Double-check the computed route against OSM size/weight limits for this vehicle. */
async function checkRouteRestrictions(r) {
  r.restr = 'checking';
  const v = { ...S.vehicle };
  try {
    const pts = sampleShape(r.shape, Math.max(150, (r.lengthKm * 1000) / 1500), 1600);
    r.restr = await restrictionsOnRoute(pts, r.shape, v);
  } catch { r.restr = 'error'; }
  if (sheetCtx === 'route' && S.routes.includes(r)) renderRoutePanel();
  if (Array.isArray(r.restr) && r.restr.length && r === S.routes[S.sel]) toast('Atenție: pe traseu există restricții de gabarit pentru vehiculul tău. Vezi detaliile la Traseu.', 7000);
}
function restrHTML(r) {
  if (S.mode !== 'vehicle' || !r.restr) return '';
  if (r.restr === 'checking') return '<p class="muted small">Verific restricțiile de gabarit de pe traseu…</p>';
  if (r.restr === 'error') return '<p class="muted small">Nu am putut verifica restricțiile de pe traseu (server ocupat). Traseul a fost calculat oricum ținând cont de gabarit.</p>';
  if (!r.restr.length) return `<div class="alert ok">Fără restricții de gabarit pe traseu pentru ${S.vehicle.height} m × ${S.vehicle.width} m × ${S.vehicle.length} m, ${S.vehicle.weight} t (verificat în OpenStreetMap).</div>`;
  return `<div class="alert bad">Traseul trece prin ${r.restr.length} ${r.restr.length === 1 ? 'loc' : 'locuri'} unde vehiculul tău nu are voie sau nu încape. Probabil nu există altă cale. Atinge pentru a vedea locul:
    <ul class="list">${r.restr.map((x, i) => `<li data-rx="${i}"><span class="grow">${x.probs.map(esc).join(', ')}${x.name ? ' · ' + esc(x.name) : ''}</span></li>`).join('')}</ul></div>`;
}

async function showAlongRoute(btn) {
  const r = S.routes[S.sel];
  btn.disabled = true;
  btn.textContent = 'Caut de-a lungul traseului…';
  try {
    const want = ['water', 'dump', 'fuel', 'lpg', 'camper_area', 'parking_free', 'campsite'];
    const pts = sampleShape(r.shape, Math.max(1500, r.lengthKm * 1000 / 150));
    const list = await poisAlongRoute(pts, want, 1500);
    addPois(list);
    // Make sure these categories are visible.
    let changed = false;
    for (const c of want) if (!S.cats.includes(c)) { S.cats.push(c); changed = true; }
    if (changed) { store.set('cats', S.cats); renderMarkers(); }
    // Order by position along the route.
    const idxOf = (p) => { let bi = 0, bd = Infinity; for (let i = 0; i < r.shape.length; i += 3) { const d = haversine(r.shape[i], [p.lat, p.lon]); if (d < bd) { bd = d; bi = i; } } return bi; };
    const sorted = list.map((p) => ({ p, i: idxOf(p) })).sort((a, b) => a.i - b.i);
    openSheet(`<h2>Pe traseu (până la 1,5 km)</h2>
      ${sorted.length ? `<ul class="list">${sorted.map(({ p, i }) => {
        const c = CAT_BY_ID[p.cat];
        return `<li data-id="${esc(p.id)}"><span class="d-ico" style="background:${c.color};width:34px;height:34px;font-size:16px">${c.icon}</span>
          <div class="grow"><div class="t">${esc(poiTitle(p))}</div><div class="muted small">${esc(c.label)}</div></div><span class="d">km ${(r.cum[i] / 1000).toFixed(0)}</span></li>`;
      }).join('')}</ul>` : '<p class="muted">Nimic găsit lângă traseu.</p>'}
      <button class="btn" id="back-route">Înapoi la traseu</button>`, 'along');
    $$('#sheet li[data-id]').forEach((el) => el.addEventListener('click', () => {
      const p = pois.get(el.dataset.id);
      map.setView([p.lat, p.lon], 15);
      showDetails(p);
    }));
    $('#back-route').onclick = renderRoutePanel;
  } catch {
    toast('Căutarea pe traseu a eșuat (server ocupat). Încearcă din nou.');
    btn.disabled = false;
    btn.textContent = 'Apă, deversare, benzină pe traseu';
  }
}

// ---------------- Navigation ----------------
let wakeLock = null;
async function startNav() {
  const r = S.routes[S.sel];
  if (!r) return;
  unlockAudio();
  startGPS();
  if (S.start && S.pos && haversine(S.start.ll, S.pos) > 300) toast('Traseul pornește din alt punct decât locația ta. Recalculez când ajungi pe traseu.');
  S.nav = new Navigator(r, {
    onUpdate: renderNav,
    onOffRoute: reroute,
    onArrive: () => toast('Ai ajuns la destinație!', 6000),
  });
  S.following = true;
  updateLocateBtn();
  document.body.classList.add('navigating');
  $('#navbar').hidden = false;
  $('#speedo').hidden = false;
  closeSheet();
  if (S.pos) map.setView(S.pos, 17);
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch {}
  speak('Pornim.');
}
function stopNav() {
  S.nav = null;
  document.body.classList.remove('navigating');
  $('#navbar').hidden = true;
  $('#speedo').hidden = !S.speedOn;
  try { wakeLock?.release(); } catch {}
  wakeLock = null;
  try { speechSynthesis.cancel(); } catch {}
}
$('#nb-stop').onclick = stopNav;
$('#nb-mute').onclick = (e) => {
  if (!S.nav) return;
  S.nav.muted = !S.nav.muted;
  e.target.textContent = S.nav.muted ? 'Fără sunet' : 'Sunet';
};
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible' && S.nav && !wakeLock) { try { wakeLock = await navigator.wakeLock?.request('screen'); } catch {} }
});

function navTick(gp) {
  // Drop stops we've reached (all but the final destination).
  while (S.stops.length > 1 && haversine(S.pos, S.stops[0].ll) < 60) { S.stops.shift(); renderWaypoints(); }
  S.nav.update(S.pos, gp.coords.speed);
}
function renderNav(st) {
  $('#nb-glyph').textContent = st.glyph;
  $('#nb-dist').textContent = fmtDist(st.distToNext);
  $('#nb-text').textContent = st.instruction;
  $('#nb-remaining').textContent = `${fmtDist(st.remaining)} · ${fmtTime(st.remainingS)}`;
  $('#navbar').classList.toggle('off', st.offRoute);
}
async function reroute(pos) {
  if (S.rerouting || Date.now() - S.lastReroute < 12000) return;
  S.rerouting = true;
  S.lastReroute = Date.now();
  try {
    toast('Recalculez traseul…', 2000);
    const routes = await calcRoute([pos, ...S.stops.map((s) => s.ll)], S.mode, S.vehicle, S.routeOpts);
    S.routes = routes.slice(0, 1);
    S.sel = 0;
    S.start = null;
    drawRoutes(false);
    const muted = S.nav?.muted;
    if (S.nav) {
      S.nav = new Navigator(S.routes[0], { onUpdate: renderNav, onOffRoute: reroute, onArrive: () => toast('Ai ajuns la destinație!', 6000) });
      S.nav.muted = muted;
    }
  } catch {} finally { S.rerouting = false; }
}

// ---------------- Startup ----------------
if (store.get('gps', false)) startGPS();
if (S.speedOn) setSpeedo(true);
scheduleLoad();

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => {});
