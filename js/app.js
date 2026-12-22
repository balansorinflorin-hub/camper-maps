// Camper Maps: main UI.
import { REGION, CATEGORIES, CAT_BY_ID, BASE_LAYERS, DEFAULT_BASE, DEFAULT_BASE_REV, HIKING_OVERLAY, VEHICLE_PRESETS, VEHICLE_REV, DEFAULT_VEHICLE, NOMINATIM } from './config.js?v=20261222141559';
import { $, $$, esc, haversine, store, fmtDist, fmtTime, fmtArrival, toast, fetchJSON, initialBase, nativePlugin, validDimension, VEHICLE_RANGE } from './util.js?v=20261222141559';
import { tilesForBounds, loadPois, poiTiles, loadRestrictions, restrictionsOnRoute, hikingRoutesNear, hikingRouteGeometry, poisAlongRoute } from './overpass.js?v=20261222141559';
import { route as calcRoute, routeChoices, ROUTE_KINDS, routeErrorText, sampleShape, bestStopIndex, maneuverGlyph } from './routing.js?v=20261222141559';
import { Navigator, unlockAudio, beep, speak, stopSpeaking, canSpeak } from './nav.js?v=20261222141559';
import { SpeedWatcher } from './speed.js?v=20261222141559';
import { loadPlaces, searchPlaces, fold, parseCoords, PLACE_ICONS } from './places.js?v=20261222141559';
import { ageText } from './cache.js?v=20261222141559';
import { runDiagnostics } from './diag.js?v=20261222141559';
import { loadTrailsFor, trailTiles, getRel, allWays, wayLength, sectionPopupHTML, sectionEstimate, trailEstimate, osmcSvg, osmcLabel, parseOsmc, fmtHours, SAC, COLORS } from './trails.js?v=20261222141559';
import { detailsHTML, findPhotos, photosHTML, weatherHTML, poiTitle, UNKNOWN_CAT } from './details.js?v=20261222141559';

// ---------------- State ----------------
/** Saved vehicle; an unusable saved value (0, empty) falls back to the preset instead of disabling the checks. */
function savedVehicle() {
  if (store.get('vehicleRev', 0) < VEHICLE_REV) {
    store.set('vehicleRev', VEHICLE_REV);
    store.set('vehicle', { preset: DEFAULT_VEHICLE, ...VEHICLE_PRESETS[DEFAULT_VEHICLE] });
  }
  const v = store.get('vehicle', null) || { preset: DEFAULT_VEHICLE };
  const base = VEHICLE_PRESETS[v.preset] || VEHICLE_PRESETS.motorhome;
  const out = { preset: v.preset };
  for (const k of Object.keys(VEHICLE_RANGE)) out[k] = validDimension(k, v[k]) ?? base[k];
  // Saved before the speed existed, with own sizes: the owner's speed.
  if (v.preset === 'custom' && v.speed == null) out.speed = VEHICLE_PRESETS[DEFAULT_VEHICLE].speed;
  return out;
}
const S = {
  vehicle: savedVehicle(),
  cats: store.get('cats', CATEGORIES.filter((c) => c.on).map((c) => c.id)),
  radiusKm: store.get('radiusKm', 0),
  routeOpts: store.get('routeOpts', { avoidTolls: false, avoidHighways: false, avoidUnpaved: false }),
  base: initialBase(store, Object.keys(BASE_LAYERS), DEFAULT_BASE, DEFAULT_BASE_REV),
  favs: store.get('favs', []),
  speedOn: store.get('speedOn', false),
  overSound: store.get('overSound', true),
  pos: null, acc: null, heading: null, speedMs: null,
  following: false,
  start: null, // {ll,label} or null for "my location"
  stops: [], // [{ll,label}]
  mode: 'vehicle',
  routePref: store.get('routePref', 'fast'), // 'fast' | 'short' | 'easy'
  routes: [], sel: 0,
  nav: null, rerouting: false, lastReroute: 0, muted: false,
  navCtx: null, // {stops, mode} being navigated, separate from what is planned in the panel
  restrOn: false, hikeOn: false, optsOpen: false,
};
const pois = new Map();
const isHeavy = () => S.vehicle.weight > 3.5;

// ---------------- Map ----------------
const map = L.map('map', {
  zoomControl: false,
  // Wide enough to show a place at the edge of the region above an open panel.
  maxBounds: L.latLngBounds(REGION.bounds).pad(0.8),
  minZoom: 6,
}).setView(store.get('view', { c: REGION.center }).c, store.get('view', { z: REGION.zoom }).z);
// Points, trails and routes come from OpenStreetMap whatever the base map is.
map.attributionControl.setPrefix(false).addAttribution('&copy; OpenStreetMap');
// Fingers zoom by pinching; the buttons are only for a mouse.
if (!matchMedia('(pointer: coarse)').matches) L.control.zoom({ position: 'bottomright' }).addTo(map);
L.control.scale({ imperial: false, position: 'bottomright' }).addTo(map);

const baseLayers = Object.fromEntries(Object.entries(BASE_LAYERS).map(([k, v]) => [k,
  v.overlays ? L.layerGroup([L.tileLayer(v.url, v.opts), ...v.overlays.map((u) => L.tileLayer(u, { maxZoom: 19, zIndex: 2 }))]) : L.tileLayer(v.url, v.opts)]));
baseLayers[S.base].addTo(map);
const hikingLayer = L.tileLayer(HIKING_OVERLAY.url, HIKING_OVERLAY.opts);

const cluster = L.markerClusterGroup({ maxClusterRadius: 45, disableClusteringAtZoom: 15, chunkedLoading: true, showCoverageOnHover: false });
map.addLayer(cluster);
cluster.on('clusterclick', () => setFollow(false));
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
cluster.options.chunkedLoading = false; // its delayed chunks bring back markers filtered out meanwhile
let renderSeq = 0, renderRef = null;
function renderMarkers() {
  const seq = ++renderSeq;
  renderRef = refPoint();
  cluster.clearLayers();
  const list = [];
  for (const p of pois.values()) if (passes(p)) list.push(markerFor(p));
  const next = (i) => {
    if (seq !== renderSeq) return;
    cluster.addLayers(list.slice(i, i + 1500).filter((m) => m.onMap !== false));
    if (i + 1500 < list.length) setTimeout(next, 30, i + 1500);
  };
  next(0);
}
const poiTileData = new Map(); // tile key -> list shown for it
/** Show POIs; with a tile key, the list replaces what that tile showed before. */
function addPois(list, key = null) {
  const old = key && poiTileData.get(key);
  if (key && old === list) return;
  if (key) poiTileData.set(key, list);
  if (old) {
    // A newer copy of the tile: remove what is gone or changed.
    const now = new Map(list.map((p) => [p.id, p]));
    const others = new Set();
    for (const [k, l] of poiTileData) if (k !== key) for (const p of l) others.add(p.id);
    const gone = [];
    for (const p of old) {
      const n = now.get(p.id);
      if (n ? n.lat === p.lat && n.lon === p.lon && JSON.stringify(n.tags) === JSON.stringify(p.tags) : others.has(p.id)) continue;
      pois.delete(p.id);
      const m = markers.get(p.id);
      if (m) { m.onMap = false; gone.push(m); markers.delete(p.id); }
    }
    if (gone.length) cluster.removeLayers(gone);
  }
  const fresh = [];
  for (const p of list) {
    if (pois.has(p.id)) continue;
    pois.set(p.id, p);
    if (passes(p)) fresh.push(markerFor(p));
  }
  if (fresh.length) cluster.addLayers(fresh);
}

let loadTimer, loadSeq = 0;
// One line per layer that is loading, failed, or showing old saved data.
const statusLines = {};
function status(msg, key = 'poi') {
  statusLines[key] = msg;
  const el = $('#status');
  const text = Object.values(statusLines).filter(Boolean).join('\n');
  if (el.textContent !== text) el.textContent = text;
  el.hidden = !text;
  document.body.classList.toggle('restr-msg', !!statusLines.restr);
}
/** What to tell the user after loading tiles. what: 'Puncte' | 'Trasee' */
function loadedText(what, r, total) {
  const why = navigator.onLine === false ? 'fără internet' : 'server ocupat';
  if (r.missing) return `${what} ${r.missing === total ? 'neîncărcate' : 'încărcate parțial'}: ${why}, reîncerc`;
  if (r.oldest) return `${what} salvate ${ageText(r.oldest)} (${why})`;
  return '';
}
const retryTimers = {};
/** Ask again by itself when the servers may be free; `at` null cancels. */
function retryAt(key, at, fn) {
  clearTimeout(retryTimers[key]);
  if (at) retryTimers[key] = setTimeout(() => { if (!document.hidden) fn(); }, Math.max(1000, at - Date.now() + 500));
}
function scheduleLoad() {
  clearTimeout(loadTimer);
  loadTimer = setTimeout(loadVisible, 450);
}
async function loadVisible() {
  const c = map.getCenter(), z = map.getZoom();
  store.set('view', { c: [c.lat, c.lng], z });
  if (S.restrOn) loadRestr();
  if (S.radiusKm && renderRef && haversine(renderRef, refPoint()) > S.radiusKm * 50) renderMarkers();
  const seq = ++loadSeq;
  retryAt('poi', null);
  const tiles = z < 10 ? [] : tilesForBounds(map.getBounds());
  if (!tiles.length || tiles.length > 6) { status('Apropie harta ca să vezi punctele de interes'); return; }
  // Middle of the screen first.
  const mid = tilesForBounds(L.latLngBounds(c, c))[0];
  const far = (t) => Math.hypot(t[0] - mid[0], t[1] - mid[1]);
  tiles.sort((a, b) => far(a) - far(b));
  const r = await loadPois(tiles, addPois, (missing) => { if (seq === loadSeq) status(missing ? 'Încarc punctele de interes…' : ''); });
  if (seq !== loadSeq) return;
  status(loadedText('Puncte', r, tiles.length));
  retryAt('poi', r.retryAt, loadVisible);
}
map.on('moveend', scheduleLoad);
const reload = () => { scheduleLoad(); if (S.hikeOn) loadTrails(); };
window.addEventListener('online', () => { poiTiles.retryNow(); trailTiles.retryNow(); reload(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) reload(); });

// ---------------- Bottom sheet ----------------
let sheetCtx = null;
function openSheet(html, ctx = null) {
  $('#sheet-body').innerHTML = html;
  $('#sheet').hidden = false;
  $('#sheet').scrollTop = 0;
  document.body.classList.add('sheet-open');
  sheetCtx = ctx;
  if (ctx === 'trail') setFollow(false); // the map is about to show the whole trail
  const tab = { nearby: 'filters', settings: 'more', favs: 'more', along: 'route' }[ctx] || ctx;
  $$('#bar [data-panel]').forEach((b) => b.classList.toggle('on', b.dataset.panel === tab));
}
function closeSheet() {
  $('#sheet').hidden = true;
  document.body.classList.remove('sheet-open');
  sheetCtx = null;
  $$('#bar [data-panel]').forEach((b) => b.classList.remove('on'));
  if (S.nav) { showNavRoute(); setMenu(false); }
}
/** Part of the map hidden by the sheet, in pixels (bottom sheet, or side panel on wide screens). */
function sheetCover() {
  const el = $('#sheet');
  if (el.hidden) return { left: 0, bottom: 0 };
  const r = el.getBoundingClientRect();
  return r.width < innerWidth * 0.8 ? { left: r.right, bottom: 0 } : { left: 0, bottom: Math.min(innerHeight - r.top, innerHeight - 200) };
}
/** Show a place in the middle of the part of the map that stays visible, and stop following the GPS. */
function viewAt(ll, zoom) {
  setFollow(false);
  const c = sheetCover();
  map.setView(map.unproject(map.project(ll, zoom).add([-c.left / 2, c.bottom / 2]), zoom), zoom);
}
$('#sheet-close').onclick = closeSheet;
/** During navigation the menu bar is hidden until asked for. */
function setMenu(on) {
  document.body.classList.toggle('menu-open', on);
  $('#fab-menu').setAttribute('aria-expanded', on);
}
$('#fab-menu').onclick = () => setMenu(!document.body.classList.contains('menu-open'));
// With the keyboard open there is no room for the bar. The keyboard is recognised by the height it takes,
// not by the focus: Android's Back closes it and leaves the field focused. The bar comes back a little
// later, so that a tap that closes the keyboard still lands on the row under the finger.
let typingTimer, fullHeight = { w: 0, h: 0 };
function checkKeyboard() {
  const h = window.visualViewport?.height ?? innerHeight, w = innerWidth;
  if (w !== fullHeight.w || h > fullHeight.h) fullHeight = { w, h };
  clearTimeout(typingTimer);
  if (document.activeElement?.matches?.('input') && h < fullHeight.h * 0.8) document.body.classList.add('typing');
  else typingTimer = setTimeout(() => document.body.classList.remove('typing'), 300);
}
checkKeyboard();
(window.visualViewport || window).addEventListener('resize', checkKeyboard);
$$('#bar [data-panel]').forEach((b) =>
  b.addEventListener('click', () => (sheetCtx === b.dataset.panel ? closeSheet() : panels[b.dataset.panel]())));

// Closes the topmost temporary thing; used by the Android back button and by Escape.
let openPopup = null;
map.on('popupopen', (e) => { openPopup = e.popup; });
map.on('popupclose', (e) => { if (openPopup === e.popup) openPopup = null; });
window.camperBack = () => {
  if (openPopup) { map.closePopup(openPopup); return true; }
  if (!$('#results').hidden) { $('#results').hidden = true; return true; }
  if (!$('#sheet').hidden) { closeSheet(); return true; }
  if (S.nav && document.body.classList.contains('menu-open')) { setMenu(false); return true; }
  return false;
};
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') window.camperBack();
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('li[role=button], .rt')) { e.preventDefault(); e.target.click(); }
});
// Tappable rows can also be reached and read by keyboard and screen readers.
const rowObserver = new MutationObserver((ms) => ms.forEach((m) => m.target.querySelectorAll?.('li[data-id], li[data-i], li[data-rx], li[data-s], .rt').forEach((el) => {
  el.setAttribute('role', 'button');
  el.tabIndex = 0;
})));
rowObserver.observe($('#sheet-body'), { childList: true, subtree: true });
rowObserver.observe($('#results'), { childList: true });

// ---------------- Panels ----------------
const panels = {
  filters() {
    openSheet(`
      <h2>Puncte de interes</h2>
      <button class="btn primary" id="f-near" type="button">Lista celor mai apropiate</button>
      <div class="row" style="margin-top:10px"><button class="btn small" id="f-ess">Doar esențiale</button><button class="btn small" id="f-all">Toate</button><button class="btn small" id="f-none">Niciunul</button></div>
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
    $('#f-near').onclick = () => panels.nearby();
    $('#f-ess').onclick = () => setAll(['water', 'dump', 'fuel', 'lpg', 'parking_free', 'camper_area', 'campsite']);
    $('#f-all').onclick = () => setAll(CATEGORIES.map((c) => c.id));
    $('#f-none').onclick = () => setAll([]);
    $('#f-rad').onchange = (e) => { S.radiusKm = +e.target.value; store.set('radiusKm', S.radiusKm); renderMarkers(); };
  },

  more() {
    const row = (id, icon, t, sub) => `<button type="button" id="${id}"><span class="mi">${icon}</span><span><span class="t">${t}</span><br><span class="muted small">${sub}</span></span></button>`;
    const v = S.vehicle;
    openSheet(`
      <h2>Mai mult</h2>
      <div class="menu">
        ${row('m-near', '📍', 'Cele mai apropiate puncte', S.pos ? 'De la locația mea' : 'De la centrul hărții')}
        ${row('m-fav', '★', 'Favorite', S.favs.length ? `${S.favs.length} ${S.favs.length === 1 ? 'loc salvat' : 'locuri salvate'}` : 'Niciun loc salvat încă')}
        ${row('m-veh', '🚐', 'Vehiculul meu', `${[v.height, v.width, v.length].map((n) => String(n).replace('.', ',')).join(' × ')} m, ${String(v.weight).replace('.', ',')} t, maximum ${v.speed} km/h`)}
        ${row('m-check', '✓', 'Verifică serviciile', 'Hărți, rutare, căutare, vreme, poze')}
      </div>`, 'more');
    $('#m-near').onclick = () => panels.nearby();
    $('#m-fav').onclick = () => panels.favs();
    $('#m-veh').onclick = () => panels.settings();
    $('#m-check').onclick = () => { panels.settings(); $('#s-diag').scrollIntoView(); $('#s-diag').click(); };
  },

  favs() { panels.nearby(true); },

  nearby(onlyFavs = false) {
    const ref = refPoint();
    const list = [...pois.values()].filter(passes)
      .map((p) => ({ p, d: haversine(ref, [p.lat, p.lon]) }))
      .sort((a, b) => a.d - b.d).slice(0, 60);
    const favs = S.favs.map((p) => ({ p, d: haversine(ref, [p.lat, p.lon]) })).sort((a, b) => a.d - b.d);
    const li = ({ p, d }) => {
      const c = CAT_BY_ID[p.cat] || UNKNOWN_CAT;
      return `<li data-id="${esc(p.id)}"><span class="d-ico" style="background:${c.color};width:34px;height:34px;font-size:16px">${c.icon}</span>
        <div class="grow"><div class="t">${esc(poiTitle(p))}</div><div class="muted small">${esc(c.label)}</div></div><span class="d">${fmtDist(d)}</span></li>`;
    };
    openSheet(`
      <h2>${onlyFavs ? 'Favorite' : S.pos ? 'Lângă mine' : 'Lângă centrul hărții'}</h2>
      ${onlyFavs ? (favs.length ? `<ul class="list" id="favlist">${favs.map(li).join('')}</ul>` : '<p class="muted">Atinge un punct de pe hartă și apoi „☆ Favorit”. Locurile salvate apar aici și când cauți.</p>') : `${favs.length ? `<h3>Favorite</h3><ul class="list" id="favlist">${favs.map(li).join('')}</ul><h3>Cele mai apropiate</h3>` : ''}
      ${list.length ? `<ul class="list" id="nearlist">${list.map(li).join('')}</ul>` : `<p class="muted">${esc(statusLines.poi || 'Niciun punct încărcat aici. Apropie harta (zoom) sau activează alte categorii din „Puncte”.')}</p>`}`}`, onlyFavs ? 'favs' : 'nearby');
    $$('#sheet li[data-id]').forEach((el) => el.addEventListener('click', () => {
      const { p } = [...list, ...favs].find((x) => x.p.id === el.dataset.id);
      showDetails(p);
      viewAt([p.lat, p.lon], Math.max(map.getZoom(), 15));
    }));
  },

  layers() {
    openSheet(`
      <h2>Hartă</h2>
      <label class="chk"><input type="checkbox" id="l-hike" ${S.hikeOn ? 'checked' : ''}> Trasee turistice marcate (pe jos)</label>
      <label class="chk"><input type="checkbox" id="l-restr" ${S.restrOn ? 'checked' : ''}> Locuri pe unde nu încape vehiculul meu</label>
      <label class="chk"><input type="checkbox" id="l-speed" ${S.speedOn ? 'checked' : ''}> Vitezometru cu limita de viteză</label>
      <h3>Fundal</h3>
      ${Object.keys(BASE_LAYERS).map((k) => `<label class="chk"><input type="radio" name="base" value="${esc(k)}" ${k === S.base ? 'checked' : ''}> ${esc(k)}</label>`).join('')}
      <details class="box"><summary>Culorile traseelor turistice</summary>
        <label class="field">Colorează traseele după
          <select id="l-tmode"><option value="marking" ${S.trailMode === 'marking' ? 'selected' : ''}>marcaj (culoarea de pe teren)</option><option value="difficulty" ${S.trailMode === 'difficulty' ? 'selected' : ''}>dificultate (T1–T6)</option></select></label>
        <p class="muted small">${Object.values(SAC).map((x) => `<span class="sac" style="background:${x.c}"></span>${x.t} ${x.ro}`).join('<br>')}<br><span class="sac" style="background:#9e9e9e"></span>linie punctată = dificultate nemarcată</p></details>`, 'layers');
    $$('#sheet input[name=base]').forEach((r) => r.addEventListener('change', () => setBase(r.value)));
    $('#l-hike').onchange = (e) => setHike(e.target.checked);
    $('#l-speed').onchange = (e) => setSpeedo(e.target.checked);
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
      <label class="field">Viteza maximă cu care mergi (km/h)<input id="v-speed" type="number" step="5" min="40" max="130" inputmode="numeric" value="${v.speed}"></label>
      <p class="muted small">Duratele și ora sosirii se calculează cu această viteză, și pe autostradă.</p>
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
      const next = { preset: $('#v-preset').value };
      for (const [k, [min, max]] of Object.entries(VEHICLE_RANGE)) {
        const el = $('#v-' + k);
        next[k] = validDimension(k, el.value);
        if (next[k] == null) {
          next[k] = S.vehicle[k];
          el.value = S.vehicle[k];
          toast(`Valoare nepotrivită (între ${min} și ${max}). Am păstrat ${String(S.vehicle[k]).replace('.', ',')}.`, 5000);
        }
      }
      S.vehicle = next;
      store.set('vehicle', S.vehicle);
      invalidateRoutes(); // they were calculated and checked for the previous size
      if (S.restrOn) loadRestr();
    };
    $('#v-preset').onchange = (e) => {
      const p = VEHICLE_PRESETS[e.target.value];
      if (p) for (const k of Object.keys(VEHICLE_RANGE)) $('#v-' + k).value = p[k];
      save();
    };
    ['height', 'width', 'length', 'weight'].forEach((k) => $('#v-' + k).addEventListener('change', () => { $('#v-preset').value = 'custom'; save(); }));
    $('#v-speed').addEventListener('change', save);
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
  const photos = $('#d-photos'); // this panel's own box: another place may be open when the answer comes
  findPhotos(p).catch(() => []).then((ph) => { photos.innerHTML = photosHTML(ph); });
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
  setFollow(false);
  const pop = L.popup({ closeButton: true, autoPanPaddingTopLeft: [10, 72], autoPanPaddingBottomRight: [20, 80] }).setLatLng(ll).setContent(html).openOn(map);
  const el = pop.getElement();
  const lbl = label || `${ll[0].toFixed(5)}, ${ll[1].toFixed(5)}`;
  el.querySelector('[data-a=nav]').onclick = () => { map.closePopup(); S.stops = [{ ll, label: lbl }]; computeRoute(); };
  el.querySelector('[data-a=stop]').onclick = () => { map.closePopup(); addStop(ll, lbl); };
  el.querySelector('[data-a=start]').onclick = () => { map.closePopup(); S.start = { ll, label: lbl }; invalidateRoutes(); renderWaypoints(); renderRoutePanel(); };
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
/** Places picked lately, offered again before anything is typed. */
function remember(x) {
  const old = store.get('recent', []).filter((r) => r.label !== x.label || haversine(r.ll, x.ll) > 200);
  store.set('recent', [{ ll: x.ll, label: x.label, sub: x.sub, icon: x.icon }, ...old].slice(0, 8));
}
/**
 * A search field whose list appears while typing; a tap on a row chooses the place.
 * Places come from the list inside the app. Street addresses are asked from Nominatim only on request
 * (the last row or the keyboard's search key): its rules forbid a request at every letter.
 */
function attachSearch(form, input, ul, onPick) {
  let seq = 0, rows = [];
  const place = (p) => ({ ll: p.ll, label: p.name, sub: `${p.kind}, ${p.county}${p.cc === 'MD' ? ' (Republica Moldova)' : ''}`, icon: PLACE_ICONS[p.kind] || '📍', dist: p.dist });
  const near = () => S.pos || [map.getCenter().lat, map.getCenter().lng];
  /** Saved places: those matching the text, or the first few when nothing is typed yet. */
  const favRows = (q) => {
    const list = S.favs.map((p) => { const name = poiTitle(p); return { name, kind: 'favorit', ll: [p.lat, p.lon], pop: 0, key: fold(name), alt: '', all: ` ${fold(name)} ` }; });
    return (q ? searchPlaces(list, q, near(), 3) : list.slice(0, 5)).map((p) => ({ ll: p.ll, label: p.name, sub: 'favorit', icon: '★', dist: haversine(near(), p.ll) }));
  };
  const draw = (list, note = '', q = '') => {
    rows = list;
    ul.innerHTML = list.map((r, i) => `<li data-s="${i}"><span class="si">${r.icon}</span><span class="grow"><span class="t">${esc(r.label)}</span>${r.sub ? `<br><span class="muted small">${esc(r.sub)}</span>` : ''}</span><span class="d">${r.dist != null ? fmtDist(r.dist) : ''}</span></li>`).join('')
      + (note ? `<li class="muted">${esc(note)}</li>` : '')
      + (q ? `<li data-s="more" class="more"><span class="si">⌕</span><span class="grow"><span class="t">Caută adresa „${esc(q)}”</span></span></li>` : '');
    ul.hidden = !ul.innerHTML;
  };
  const suggest = async () => {
    const my = ++seq;
    const q = input.value.trim();
    if (q.length < 2) { draw(q ? [] : [...favRows(''), ...store.get('recent', [])].slice(0, 8)); return; }
    const ll = parseCoords(q);
    if (ll) { draw([{ ll, label: q, sub: 'coordonate', icon: '📍' }]); return; }
    let found = [];
    try { found = searchPlaces(await loadPlaces(), q, near()).map(place); } catch {}
    if (my === seq) draw([...favRows(q), ...found], '', q);
  };
  const address = async () => {
    const my = ++seq;
    const q = input.value.trim();
    if (!q) { ul.hidden = true; return; }
    const before = rows;
    draw(before, 'Caut adresa…');
    try {
      const res = await geocode(q);
      if (my !== seq) return; // something else was typed meanwhile
      const list = res.map((r) => ({ ll: [+r.lat, +r.lon], label: shortName(r), sub: r.display_name.split(', ').slice(1, 5).join(', '), icon: '📍', dist: haversine(near(), [+r.lat, +r.lon]) }));
      draw(list.length ? list : before, list.length ? '' : 'Nicio adresă găsită în România sau Moldova.');
    } catch { if (my === seq) draw(before, 'Căutarea adresei nu a mers. Verifică internetul și încearcă din nou.'); }
  };
  input.addEventListener('input', suggest);
  input.addEventListener('focus', () => { loadPlaces().catch(() => {}); suggest(); });
  form.addEventListener('submit', (e) => { e.preventDefault(); if (input.value.trim()) address(); else input.focus(); });
  ul.addEventListener('click', (e) => {
    const li = e.target.closest('li[data-s]');
    if (!li) return;
    if (li.dataset.s === 'more') { address(); return; }
    const r = rows[+li.dataset.s];
    seq++;
    ul.hidden = true;
    input.blur();
    remember(r);
    onPick(r);
  });
}
$('#results').classList.add('sug');
attachSearch($('#search'), $('#q'), $('#results'), (r) => {
  $('#q').value = '';
  closeSheet();
  viewAt(r.ll, 14);
  placeActions(r.ll, r.label);
});
map.on('click', () => { $('#results').hidden = true; });

// ---------------- GPS ----------------
let watchId = null, meMarker = null, accCircle = null;
const meIcon = () => L.divIcon({ className: '', html: '<div class="me"><i style="display:none;transform-origin:6px 23px"></i></div>', iconSize: [20, 20], iconAnchor: [10, 10] });
/** Turn the arrow of the position marker, without rebuilding the marker at every GPS fix. */
function turnMe() {
  const i = meMarker.getElement()?.querySelector('i');
  if (!i || S.heading == null) return;
  i.style.display = '';
  i.style.transform = `rotate(${S.heading}deg)`;
}

function startGPS() {
  if (watchId != null) return;
  if (!('geolocation' in navigator)) { toast('Telefonul nu oferă localizare GPS.'); return; }
  watchId = navigator.geolocation.watchPosition(onPos, (err) => {
    if (err.code === 1) { toast('Permite accesul la locație pentru această aplicație.', 6000); stopGPS(); setFollow(false); if (S.nav && !S.pos) $('#nb-text').textContent = 'Fără acces la locație.'; }
  }, { enableHighAccuracy: true, maximumAge: 1000, timeout: 30000 });
  store.set('gps', true);
}
// GPS rests while the app is hidden, except during navigation.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) { if (store.get('gps', false)) startGPS(); return; }
  if (watchId == null || S.nav) return;
  navigator.geolocation.clearWatch(watchId);
  watchId = null;
});
function stopGPS() {
  if (watchId != null) navigator.geolocation.clearWatch(watchId);
  watchId = null;
  store.set('gps', false);
}

const speedWatcher = new SpeedWatcher(isHeavy, renderSpeed);
let firstFix = true, lastFixAt = 0;
function onPos(gp) {
  const ll = [gp.coords.latitude, gp.coords.longitude];
  if (S.pos && haversine(S.pos, ll) > 4 && gp.coords.heading == null) {
    const y = Math.sin((ll[1] - S.pos[1]) * Math.PI / 180) * Math.cos(ll[0] * Math.PI / 180);
    const x = Math.cos(S.pos[0] * Math.PI / 180) * Math.sin(ll[0] * Math.PI / 180) - Math.sin(S.pos[0] * Math.PI / 180) * Math.cos(ll[0] * Math.PI / 180) * Math.cos((ll[1] - S.pos[1]) * Math.PI / 180);
    S.heading = (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  } else if (gp.coords.heading != null && !isNaN(gp.coords.heading)) S.heading = gp.coords.heading;
  S.pos = ll;
  lastFixAt = Date.now();
  S.acc = gp.coords.accuracy;
  S.speedMs = gp.coords.speed;
  if (!meMarker) {
    meMarker = L.marker(ll, { icon: meIcon(), interactive: false, zIndexOffset: 1000 }).addTo(map);
    accCircle = L.circle(ll, { radius: S.acc, stroke: false, fillOpacity: 0.12, interactive: false }).addTo(map);
  } else {
    meMarker.setLatLng(ll);
    accCircle.setLatLng(ll).setRadius(S.acc);
  }
  turnMe();
  if (firstFix) { firstFix = false; if (S.following) map.setView(ll, S.nav ? 17 : Math.max(map.getZoom(), 14)); }
  else if (S.following) map.panTo(ll, { animate: true, duration: 0.5 });
  if (S.speedOn || S.nav) speedWatcher.update(gp);
  if (S.nav) navTick(gp);
}

// Old speed must not look like the current one (tunnel, lost signal).
setInterval(() => {
  if (!lastFixAt || !(S.nav || S.speedOn) || Date.now() - lastFixAt < 10000) return;
  renderSpeed({});
  if (S.nav && !S.nav.arrived) $('#nb-remaining').textContent = 'Fără semnal GPS';
}, 2000);

function updateLocateBtn() { $('#fab-locate').classList.toggle('on', S.following); $('#fab-locate').setAttribute('aria-pressed', S.following); }
function setFollow(on) { S.following = on; updateLocateBtn(); }
$('#fab-locate').onclick = () => {
  if (watchId == null) { S.following = true; firstFix = true; startGPS(); }
  else if (S.pos) { S.following = true; map.setView(S.pos, S.nav ? 17 : Math.max(map.getZoom(), 15)); }
  updateLocateBtn();
};
map.on('dragstart', () => setFollow(false));

// ---------------- Speedometer ----------------
let lastBeep = 0;
function renderSpeed({ speed, limit, exact, name, over }) {
  $('#sp-val').textContent = Number.isFinite(speed) ? Math.round(speed) : '–';
  const lim = $('#sp-limit');
  lim.textContent = limit || '–';
  lim.classList.toggle('est', !!limit && !exact);
  lim.title = limit ? (exact ? 'Limită din OpenStreetMap' : 'Limită estimată după tipul drumului') : 'Limită necunoscută';
  lim.setAttribute('aria-label', limit ? `${lim.title}: ${limit} km/h` : lim.title);
  $('#sp-road').textContent = [name, limit && !exact ? 'limită estimată' : ''].filter(Boolean).join(' · ');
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
  if (on) { unlockAudio(); startGPS(); }
  keepAwake();
}
// Browsers allow sound only after a touch, also when the speedometer was already on at startup.
document.addEventListener('pointerdown', () => { if (S.speedOn || S.nav) unlockAudio(); });

// ---------------- Restrictions ----------------
let restrSeq = 0, restrEmpty = false;
const restrMarkers = new Map(); // id + problems -> marker
function showRestr(list) {
  const now = new Map(list.map((r) => [`${r.id}|${r.probs.join()}`, r]));
  for (const [k, m] of restrMarkers) if (!now.has(k)) { restrLayer.removeLayer(m); restrMarkers.delete(k); }
  for (const [k, r] of now) {
    if (restrMarkers.has(k)) continue;
    restrMarkers.set(k, L.marker([r.lat, r.lon], { icon: L.divIcon({ className: '', html: '<div class="rm">!</div>', iconSize: [30, 30], iconAnchor: [15, 15] }) })
      .bindPopup(`<b>Nu trece vehiculul tău</b><br>${r.probs.map(esc).join('<br>')}${r.name ? '<br><span class="muted">' + esc(r.name) + '</span>' : ''}`)
      .addTo(restrLayer));
  }
}
async function loadRestr() {
  const seq = ++restrSeq;
  retryAt('restr', null);
  if (!S.restrOn || map.getZoom() < 11) {
    showRestr([]);
    status('', 'restr');
    restrEmpty = false;
    if (S.restrOn) toast('Apropie harta ca să vezi restricțiile de gabarit.');
    return;
  }
  try {
    const list = await loadRestrictions(map.getBounds(), S.vehicle);
    if (seq !== restrSeq) return;
    showRestr(list);
    status('', 'restr');
    if (!list.length && !restrEmpty) toast('Nicio restricție pentru vehiculul tău în zona vizibilă.');
    restrEmpty = !list.length;
  } catch (e) {
    if (seq !== restrSeq) return;
    showRestr([]);
    restrEmpty = false;
    status('Restricții de gabarit neîncărcate, reîncerc', 'restr');
    retryAt('restr', e.retryAt || Date.now() + 30000, loadRestr);
  }
}
function setRestr(on) {
  S.restrOn = on;
  loadRestr();
}

// ---------------- Hiking ----------------
// Below zoom 12: Waymarked Trails tiles. From zoom 12: trails drawn from OSM with their real marking.
const trailLayer = L.layerGroup().addTo(map);
const trailSymLayer = L.layerGroup();
const drawnWays = new Set();
const trailSyms = new Map(); // way id -> {ll, icon, marker}
S.trailMode = store.get('trailMode', 'marking'); // 'marking' | 'difficulty'

// Drawn on one canvas under the routes: thousands of sections are too heavy as separate page elements.
map.createPane('trails').style.zIndex = 390;
const trailRenderer = L.canvas({ pane: 'trails', padding: 0.2 });
/** One layer per section: white edge plus its colours. `weight` is the width of the tap target. */
const TrailLine = L.Polyline.extend({
  options: { renderer: trailRenderer, weight: 20, bubblingMouseEvents: false },
  _updatePath() {
    const r = this._renderer, ctx = r._ctx;
    if (!r._drawing || !this._parts.length) return;
    ctx.beginPath();
    for (const part of this._parts) part.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
    ctx.lineCap = ctx.lineJoin = 'round';
    for (const s of this.strokes) {
      ctx.globalAlpha = s.alpha || 1;
      ctx.strokeStyle = s.color;
      ctx.lineWidth = s.width;
      ctx.setLineDash(s.dash || []);
      ctx.lineDashOffset = s.offset || 0;
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    ctx.setLineDash([]);
    ctx.lineDashOffset = 0;
  },
});

function drawWay(w) {
  if (drawnWays.has(w.id)) return;
  const rels = [...w.rels].map(getRel).filter(Boolean);
  if (!rels.length) return;
  drawnWays.add(w.id);
  const sac = SAC[w.tags.sac_scale];
  const line = new TrailLine(w.geom);
  if (S.trailMode === 'difficulty') {
    line.strokes = [{ color: '#fff', width: 8, alpha: 0.9 }, { color: sac?.c || '#9e9e9e', width: 5, dash: sac ? null : [6, 6] }];
  } else {
    const n = rels.length, seg = 14;
    line.strokes = [{ color: '#fff', width: 8, alpha: 0.85 }, ...rels.map((r, k) => ({
      color: COLORS[r.osmc?.way] || COLORS[r.osmc?.fgColor] || '#c62828', width: 4.5,
      dash: n > 1 ? [seg, seg * (n - 1)] : null, offset: k * seg,
    }))];
  }
  line.on('click', (e) => openSection(w, e.latlng)).addTo(trailLayer);
  // Trail marks along longer sections.
  if (wayLength(w) > 250) {
    const n = Math.min(4, rels.length);
    const html = `<div class="tsym">${rels.slice(0, 4).map((r) => osmcSvg(r.osmc, 18)).join('')}</div>`;
    trailSyms.set(w.id, { ll: L.latLng(w.geom[Math.floor(w.geom.length / 2)]), icon: L.divIcon({ className: '', html, iconSize: [n * 20, 20], iconAnchor: [n * 10, 10] }) });
  }
}
/** Trail marks are page elements: keep only those on the screen or close to it. */
function updateTrailSyms() {
  if (!map.hasLayer(trailSymLayer)) return;
  const b = map.getBounds().pad(0.3);
  for (const s of trailSyms.values()) {
    const show = b.contains(s.ll);
    if (show && !s.marker) s.marker = L.marker(s.ll, { icon: s.icon, interactive: false }).addTo(trailSymLayer);
    else if (!show && s.marker) { trailSymLayer.removeLayer(s.marker); s.marker = null; }
  }
}
function redrawTrails() {
  trailLayer.clearLayers(); trailSymLayer.clearLayers(); drawnWays.clear(); trailSyms.clear();
  for (const w of allWays()) drawWay(w);
  updateTrailSyms();
}
function updateTrailLayers() {
  const z = map.getZoom();
  const vector = S.hikeOn && z >= 12;
  if (S.hikeOn && !vector) hikingLayer.addTo(map); else map.removeLayer(hikingLayer);
  if (vector) trailLayer.addTo(map); else map.removeLayer(trailLayer);
  if (vector && z >= 14) trailSymLayer.addTo(map); else map.removeLayer(trailSymLayer);
  updateTrailSyms();
}
let trailSeq = 0;
async function loadTrails() {
  updateTrailLayers();
  const seq = ++trailSeq;
  retryAt('trails', null);
  if (!S.hikeOn || map.getZoom() < 12) { status('', 'trails'); return; }
  let total = 0;
  const r = await loadTrailsFor(map.getBounds(), (list, changed) => {
    if (changed) redrawTrails(); else { list.forEach(drawWay); updateTrailSyms(); }
  }, (missing, n) => { total = n; if (seq === trailSeq) status(missing ? 'Încarc traseele marcate…' : '', 'trails'); });
  if (seq !== trailSeq) return;
  status(r ? loadedText('Trasee', r, total) : '', 'trails');
  retryAt('trails', r?.retryAt, loadTrails);
}
map.on('moveend', () => { if (S.hikeOn) loadTrails(); });
map.on('zoomend', updateTrailLayers);

function setHike(on) {
  S.hikeOn = on;
  if (on) {
    toast(map.getZoom() >= 12 ? 'Atinge un traseu ca să vezi dificultatea și durata.' : 'Apropie harta ca să vezi marcajele și dificultatea pe porțiuni.');
    loadTrails();
  } else {
    hikeSelLayer.clearLayers();
    loadTrails(); // hides the trails and their status line
  }
}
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

let showSeq = 0;
async function showTrail(r) {
  const seq = ++showSeq;
  openSheet(`<h2>${esc(r.tags.name || r.tags.ref || 'Traseu')}</h2><p class="muted">Încarc traseul…</p>`, 'trail');
  try {
    const { tags, ways: tw } = await hikingRouteGeometry(r.id);
    if (seq !== showSeq || sheetCtx !== 'trail') return; // another panel was opened meanwhile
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
      if (seq !== showSeq) return;
      const d = $('#tr-dur');
      if (d) d.innerHTML = `≈ ${fmtHours(c.hours)} <span class="muted">(estimat, fără pauze)</span>`;
      const a = $('#tr-alt');
      if (a) a.textContent = `${c.min}–${c.max} m · urcare totală ${c.up} m, coborâre ${c.down} m`;
    }).catch(() => {
      if (seq !== showSeq) return;
      const d = $('#tr-dur'); if (d) d.textContent = 'necunoscută';
      const a = $('#tr-alt'); if (a) a.textContent = 'nu a putut fi citită';
    });
  } catch {
    if (seq !== showSeq || sheetCtx !== 'trail') return;
    $('#sheet-body').innerHTML = '<p class="muted">Nu am putut încărca traseul.</p>';
  }
}

// ---------------- Route planning ----------------
function addStop(ll, label) {
  const stop = { ll, label };
  if (S.nav) {
    // Add it to the navigation in progress and recalculate from here.
    const { stops } = S.navCtx;
    stops.splice(bestStopIndex(S.pos, stops.map((s) => s.ll), ll), 0, stop);
    closeSheet();
    toast(`Oprire adăugată: ${label}`);
    if (S.pos) reroute(S.pos, true);
    return;
  }
  if (S.routes.length) {
    // There is already a destination: a stop goes before it, where the detour is smallest.
    S.stops.splice(bestStopIndex(startPoint(), S.stops.map((s) => s.ll), ll), 0, stop);
    computeRoute();
  } else {
    S.stops.push(stop);
    renderWaypoints();
    renderRoutePanel();
  }
  toast(`Adăugat: ${label}`);
}
let routeSeq = 0;
/** Drop calculated routes that no longer match the chosen points, options or vehicle. */
function invalidateRoutes() {
  routeSeq++;
  S.routes = []; S.sel = 0;
  drawRoutes();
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
  const scroll = sheetCtx === 'route' ? $('#sheet').scrollTop : 0;
  const rows = [
    `<div class="wprow"><span class="wp">S</span><span class="grow">${esc(S.start ? S.start.label : 'Locația mea')}</span>${S.start ? '<button class="btn small" data-rm="start" aria-label="Șterge startul">✕</button>' : ''}</div>`,
    ...S.stops.map((s, i) => `<div class="wprow"><span class="wp">${i === S.stops.length - 1 ? '★' : i + 1}</span><span class="grow">${esc(s.label)}</span>
      ${i > 0 ? `<button class="btn small" data-up="${i}" title="Mută mai sus" aria-label="Mută mai sus">↑</button>` : ''}<button class="btn small" data-rm="${i}" aria-label="Șterge oprirea">✕</button></div>`),
  ].join('');
  const field = (target, hint, label) => `<form class="rsearch" data-target="${target}"><input type="search" enterkeyhint="search" autocomplete="off" placeholder="${hint}" aria-label="${label}"><ul class="list rres sug" hidden></ul></form>`;
  const fields = `
    ${field('start', 'De la: locația mea (sau scrie alt loc)', 'De la')}
    ${field('stop', S.stops.length ? 'Încă o oprire sau destinație' : 'Până la: oraș, sat, camping, vârf…', 'Până la')}
    ${S.start && S.stops.length ? '<button class="btn small" id="r-swap" type="button">⇅ Inversează plecarea cu destinația</button>' : ''}
    ${S.stops.length ? '' : '<p class="muted small">Poți alege și apăsând lung pe hartă sau dintr-un punct de interes.</p>'}`;
  const avoided = [S.routeOpts.avoidTolls && 'taxe', S.routeOpts.avoidHighways && 'autostrăzi', S.routeOpts.avoidUnpaved && 'drumuri nepavate'].filter(Boolean);
  openSheet(`
    <h2>Traseu</h2>
    <div class="seg"><button data-mode="vehicle" class="${S.mode === 'vehicle' ? 'on' : ''}">Cu vehiculul</button><button data-mode="foot" class="${S.mode === 'foot' ? 'on' : ''}">Pe jos</button></div>
    <div class="wps">${rows}</div>
    ${r ? `<details class="box" id="r-edit"><summary>Adaugă o oprire sau schimbă plecarea</summary>${fields}</details>` : fields}
    ${r ? `
      <div id="r-status"></div>
      ${r.warnings.length ? `<div class="alert warn">${r.warnings.map(esc).join('<br>')}</div>` : ''}
      <div class="row">
        <button class="btn primary" id="r-go">Pornește navigația</button>
        <button class="btn" id="r-along">Apă, deversare, benzină pe traseu</button>
      </div>` : ''}
    ${S.mode === 'vehicle' ? `
      <details class="box" id="r-opts" ${S.optsOpen ? 'open' : ''}><summary>Opțiuni${avoided.length ? `: fără ${avoided.join(', ')}` : ''}</summary>
      <label class="chk"><input type="checkbox" id="o-toll" ${S.routeOpts.avoidTolls ? 'checked' : ''}> Evită drumurile cu taxă</label>
      <label class="chk"><input type="checkbox" id="o-hw" ${S.routeOpts.avoidHighways ? 'checked' : ''}> Evită autostrăzile</label>
      <label class="chk"><input type="checkbox" id="o-unp" ${S.routeOpts.avoidUnpaved ? 'checked' : ''}> Evită drumurile nepavate</label></details>
      <p class="muted small">Calculat pentru ${S.vehicle.height} × ${S.vehicle.width} × ${S.vehicle.length} m, ${S.vehicle.weight} t și maximum ${S.vehicle.speed} km/h. <button class="link" id="r-veh" type="button">Schimbă</button></p>` : '<p class="muted small">Traseul pe jos evită potecile marcate cu dificultate peste T3. Potecile fără dificultate marcată în OpenStreetMap pot apărea pe traseu: verifică-le înainte.</p>'}
    <div class="row">
      <button class="btn ${r ? '' : 'primary'}" id="r-calc" ${S.stops.length ? '' : 'disabled'}>${r ? 'Recalculează' : 'Calculează traseul'}</button>
      ${S.stops.length || S.routes.length ? '<button class="btn" id="r-clear">Șterge tot</button>' : ''}
    </div>
    ${r ? `<details class="box"><summary>Indicații pas cu pas</summary>
      <ol class="man">${r.maneuvers.map((m) => `<li><span class="g">${m.waypoint ? '📍' : maneuverGlyph(m.type)}</span><span>${esc(m.instruction)}</span><span class="l">${m.length ? fmtDist(m.length * 1000) : ''}</span></li>`).join('')}</ol></details>` : ''}`, 'route');
  $('#sheet').scrollTop = scroll;
  renderRouteStatus();

  $$('#sheet [data-mode]').forEach((b) => b.addEventListener('click', () => { S.mode = b.dataset.mode; invalidateRoutes(); renderRoutePanel(); }));
  $$('#sheet [data-rm]').forEach((b) => b.addEventListener('click', () => {
    if (b.dataset.rm === 'start') S.start = null; else S.stops.splice(+b.dataset.rm, 1);
    invalidateRoutes(); renderWaypoints(); renderRoutePanel();
  }));
  $$('#sheet [data-up]').forEach((b) => b.addEventListener('click', () => {
    const i = +b.dataset.up;
    [S.stops[i - 1], S.stops[i]] = [S.stops[i], S.stops[i - 1]];
    invalidateRoutes(); renderWaypoints(); renderRoutePanel();
  }));
  const opt = (id, key) => { const el = $(id); if (el) el.onchange = () => { S.routeOpts[key] = el.checked; store.set('routeOpts', S.routeOpts); if (S.routes.length) { invalidateRoutes(); renderRoutePanel(); } }; };
  opt('#o-toll', 'avoidTolls'); opt('#o-hw', 'avoidHighways'); opt('#o-unp', 'avoidUnpaved');
  $('#r-calc').onclick = () => computeRoute();
  $('#r-opts')?.addEventListener('toggle', (e) => { S.optsOpen = e.target.open; });
  const veh = $('#r-veh');
  if (veh) veh.onclick = () => panels.settings();
  $$('#sheet form.rsearch').forEach((f) => attachSearch(f, f.querySelector('input'), f.querySelector('ul'), (x) => {
    const pt = { ll: x.ll, label: x.label };
    if (f.dataset.target === 'start') S.start = pt; else S.stops.push(pt);
    invalidateRoutes();
    renderWaypoints();
    // The destination is known: show the ways to get there without another tap.
    if (S.stops.length && (S.start || S.pos)) computeRoute(); else renderRoutePanel();
  }));
  const swap = $('#r-swap');
  if (swap) swap.onclick = () => {
    const all = [S.start, ...S.stops].reverse();
    S.start = all[0];
    S.stops = all.slice(1);
    renderWaypoints(); computeRoute();
  };
  const clr = $('#r-clear');
  if (clr) clr.onclick = () => { S.stops = []; S.start = null; invalidateRoutes(); renderWaypoints(); renderRoutePanel(); };
  const go = $('#r-go');
  if (go) go.onclick = startNav;
  const along = $('#r-along');
  if (along) along.onclick = () => showAlongRoute(along);
}
/** Choose a route and remember its kind for the next trips and for recalculating on the way. */
function selectRoute(i) {
  S.sel = i;
  const { kinds } = S.routes[i];
  if (kinds && !kinds.includes(S.routePref)) { S.routePref = kinds[0]; store.set('routePref', S.routePref); }
  drawRoutes(); renderRoutePanel();
}
/** "cu 35% mai puține viraje decât cel rapid" for the easiest route, when it is a different one. */
function easierText(x) {
  const fast = S.routes.find((r) => r.kinds?.includes('fast'));
  if (!fast || x === fast || !x.kinds?.includes('easy')) return '';
  const pct = Math.round((1 - x.effort / fast.effort) * 100);
  return pct >= 5 ? `cu ${pct}% mai puține viraje și intersecții decât cel rapid` : '';
}
/** Route choices and size check, refreshed on their own so that typing and scrolling are not disturbed. */
function renderRouteStatus() {
  const box = $('#r-status');
  if (!box) return;
  box.innerHTML = `<div class="routes">${S.routes.map((x, i) => `<div class="rt ${i === S.sel ? 'sel' : ''}" data-r="${i}" aria-pressed="${i === S.sel}">${x.kinds ? `<div class="rk">${x.kinds.map((k) => ROUTE_KINDS[k]).join(' · ')}</div>` : ''}<b>${fmtTime(x.timeS)}</b> · ${x.lengthKm.toFixed(1).replace('.', ',')} km · <span class="eta">ajungi la ${fmtArrival(x.timeS)}</span><br>
    <span class="muted small">${[x.kinds ? '' : i ? 'alternativă' : 'recomandat', easierText(x), x.hasToll && 'cu taxă', x.hasHighway && 'autostradă', Array.isArray(x.restr) && (x.restr.length ? '⚠ restricții gabarit' : '✓ gabarit')].filter(Boolean).join(' · ')}</span></div>`).join('')}</div>
    ${S.routes.failed?.length ? `<p class="muted small">Serverul nu a răspuns pentru: ${S.routes.failed.map((k) => ROUTE_KINDS[k].toLowerCase()).join(', ')}. Apasă „Recalculează”.</p>` : ''}
    ${S.routes.length > 1 && S.mode === 'vehicle' ? '<p class="muted small">„Cel mai ușor” înseamnă cele mai puține viraje și intersecții și fără drumuri nepavate cunoscute. Panta și lățimea reală a drumului nu sunt incluse.</p>' : ''}
    ${restrHTML(S.routes[S.sel])}`;
  $$('#r-status [data-r]').forEach((d) => d.addEventListener('click', () => selectRoute(+d.dataset.r)));
  $$('#r-status [data-rx]').forEach((li) => li.addEventListener('click', () => {
    const x = S.routes[S.sel].restr[+li.dataset.rx];
    viewAt([x.lat, x.lon], 17);
    L.popup({ autoPan: false }).setLatLng([x.lat, x.lon]).setContent(`<b>Restricție</b><br>${x.probs.map(esc).join('<br>')}`).openOn(map);
  }));
}

function startPoint() {
  if (S.start) return S.start.ll;
  return S.pos;
}

async function computeRoute() {
  const seq = ++routeSeq;
  let from = startPoint();
  if (!from) {
    startGPS();
    openSheet('<h2>Traseu</h2><p class="muted">Aștept locația GPS…</p>', 'route');
    for (let i = 0; i < 40 && !S.pos && watchId != null; i++) await new Promise((r) => setTimeout(r, 250));
    if (seq !== routeSeq) return;
    from = startPoint();
    if (!from) { toast('Nu am locația ta. Alege un punct de start: apasă lung pe hartă → „Pornește de aici”.'); renderRoutePanel(); return; }
  }
  renderWaypoints();
  openSheet('<h2>Traseu</h2><p class="muted">Calculez traseul…</p>', 'route');
  try {
    const routes = await routeChoices([from, ...S.stops.map((s) => s.ll)], S.mode, S.vehicle, S.routeOpts);
    if (seq !== routeSeq) return; // cancelled or replaced meanwhile
    S.routes = routes;
    S.sel = Math.max(0, routes.findIndex((r) => r.kinds?.includes(S.routePref)));
    drawRoutes();
    if (S.mode === 'vehicle') S.routes.forEach(checkRouteRestrictions);
  } catch (e) {
    if (seq !== routeSeq) return;
    S.routes = [];
    drawRoutes();
    toast(routeErrorText(e), 6000);
  }
  renderRoutePanel();
  fitRoute();
}
function fitRoute() {
  const r = S.routes[S.sel];
  if (!r) return;
  setFollow(false);
  const c = sheetCover();
  map.fitBounds(L.latLngBounds(r.shape), { paddingTopLeft: [c.left + 20, 112], paddingBottomRight: [20, Math.max(c.bottom, 60) + 20] });
}

function drawRoutes() {
  routeLayer.clearLayers();
  S.routes.forEach((r, i) => {
    if (i === S.sel) return;
    L.polyline(r.shape, { color: '#7d8a82', weight: 6, opacity: 0.7 })
      .on('click', () => selectRoute(i)).addTo(routeLayer);
  });
  const r = S.routes[S.sel] || S.nav?.route;
  if (!r) return;
  // White edge: visible over dark satellite imagery as well as over light maps.
  L.polyline(r.shape, { color: '#fff', weight: 10, opacity: 0.9, interactive: false }).addTo(routeLayer);
  L.polyline(r.shape, { color: r.mode === 'foot' ? '#e65100' : '#1565c0', weight: 6, opacity: 1, interactive: false }).addTo(routeLayer);
}

/** Double-check the computed route against OSM size/weight limits for this vehicle. */
async function checkRouteRestrictions(r) {
  r.restr = 'checking';
  const v = { ...S.vehicle };
  r.vehicle = v;
  try {
    r.restr = await restrictionsOnRoute(r.shape, r.shape, v);
  } catch { r.restr = 'error'; }
  if (sheetCtx === 'route' && S.routes.includes(r)) renderRouteStatus();
  if (Array.isArray(r.restr) && r.restr.length && (r === S.routes[S.sel] || r === S.nav?.route)) toast('Atenție: pe traseu există restricții de gabarit pentru vehiculul tău. Vezi detaliile la Traseu.', 7000);
}
function restrHTML(r) {
  if (r.mode !== 'vehicle' || !r.restr) return '';
  const v = r.vehicle;
  if (r.restr === 'checking') return '<p class="muted small">Verific restricțiile de gabarit de pe traseu…</p>';
  if (r.restr === 'error') return '<p class="muted small">Nu am putut verifica restricțiile de pe traseu (server ocupat). Traseul a fost calculat oricum ținând cont de gabarit.</p>';
  if (!r.restr.length) return `<div class="alert ok">Nicio restricție de gabarit marcată în OpenStreetMap pe traseu pentru ${v.height} m × ${v.width} m × ${v.length} m, ${v.weight} t. Urmărește indicatoarele: pot exista limite nemarcate pe hartă.</div>`;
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
    // Coarse pass over a long route, then refine around the best point.
    const nearest = (p, from, to, step) => { let bi = from, bd = Infinity; for (let i = from; i < to; i += step) { const d = haversine(r.shape[i], [p.lat, p.lon]); if (d < bd) { bd = d; bi = i; } } return bi; };
    const idxOf = (p) => { const n = r.shape.length, c = nearest(p, 0, n, 20); return nearest(p, Math.max(0, c - 20), Math.min(n, c + 21), 1); };
    const sorted = list.map((p) => ({ p, i: idxOf(p) })).sort((a, b) => a.i - b.i);
    openSheet(`<h2>Pe traseu (până la 1,5 km)</h2>
      ${sorted.length ? `<ul class="list">${sorted.map(({ p, i }) => {
        const c = CAT_BY_ID[p.cat] || UNKNOWN_CAT;
        return `<li data-id="${esc(p.id)}"><span class="d-ico" style="background:${c.color};width:34px;height:34px;font-size:16px">${c.icon}</span>
          <div class="grow"><div class="t">${esc(poiTitle(p))}</div><div class="muted small">${esc(c.label)}</div></div><span class="d">km ${(r.cum[i] / 1000).toFixed(0)}</span></li>`;
      }).join('')}</ul>` : '<p class="muted">Nimic găsit lângă traseu.</p>'}
      <button class="btn" id="back-route">Înapoi la traseu</button>`, 'along');
    $$('#sheet li[data-id]').forEach((el) => el.addEventListener('click', () => {
      const p = list.find((x) => x.id === el.dataset.id);
      showDetails(p);
      viewAt([p.lat, p.lon], 15);
    }));
    $('#back-route').onclick = renderRoutePanel;
  } catch {
    toast('Căutarea pe traseu a eșuat (server ocupat). Încearcă din nou.');
    btn.disabled = false;
    btn.textContent = 'Apă, deversare, benzină pe traseu';
  }
}

// ---------------- Navigation ----------------
let wakeLock = null, wakePending = false;
/** Keep the screen on while navigating or while the speedometer is shown. */
async function keepAwake() {
  const wanted = () => (!!S.nav && !S.nav.arrived) || S.speedOn;
  const native = nativePlugin('KeepAwake');
  if (native) { try { await (wanted() ? native.keepAwake() : native.allowSleep()); } catch {} return; }
  if (!wanted()) { const w = wakeLock; wakeLock = null; try { await w?.release(); } catch {} return; }
  // The browser releases the lock by itself whenever the app is hidden.
  if (wakePending || (wakeLock && !wakeLock.released) || document.visibilityState !== 'visible') return;
  wakePending = true;
  try { wakeLock = (await navigator.wakeLock?.request('screen')) || null; } catch {} finally { wakePending = false; }
  if (!wanted()) keepAwake();
}
function newNavigator(r) {
  const nav = new Navigator(r, {
    onUpdate: renderNav,
    onOffRoute: (pos) => reroute(pos),
    onWaypoint: () => {
      const done = S.navCtx.stops.shift();
      if (S.stops[0] === done) { S.stops.shift(); renderWaypoints(); }
      toast(`Oprire atinsă: ${done.label}`);
    },
    onArrive: () => { toast('Ai ajuns la destinație!', 6000); keepAwake(); },
  });
  nav.muted = S.muted;
  return nav;
}
/** Back to the route being navigated, after another one was looked at or planned and not started. */
function showNavRoute() {
  routeSeq++;
  S.routes = [S.nav.route]; S.sel = 0;
  S.stops = [...S.navCtx.stops]; S.start = null; S.mode = S.navCtx.mode;
  drawRoutes(); renderWaypoints();
}
function startNav() {
  const r = S.routes[S.sel];
  if (!r) return;
  unlockAudio();
  startGPS();
  if (S.start && S.pos && haversine(S.start.ll, S.pos) > 300) toast('Traseul pornește din alt punct decât locația ta, așa că îl recalculez de unde ești.', 5000);
  else if (!canSpeak() && !S.muted) toast('Telefonul nu oferă voce. Urmărește indicațiile de pe ecran.', 5000);
  const kind = !r.kinds || r.kinds.includes(S.routePref) ? S.routePref : r.kinds[0];
  S.navCtx = { stops: [...S.stops], mode: r.mode, kind };
  S.nav = newNavigator(r);
  setFollow(true);
  $('#nb-glyph').textContent = '⌛';
  $('#nb-dist').textContent = '';
  $('#nb-text').textContent = 'Aștept semnal GPS…';
  $('#nb-remaining').textContent = remainingText(r.lengthKm * 1000, r.timeS);
  $('#navbar').classList.remove('off');
  document.body.classList.add('navigating');
  setMenu(false);
  $('#navbar').hidden = false;
  $('#speedo').hidden = false;
  closeSheet();
  if (S.pos) {
    map.setView(S.pos, 17);
    if (Date.now() - lastFixAt < 10000) S.nav.update(S.pos, S.speedMs, S.acc);
  }
  keepAwake();
  if (!S.muted) speak('Pornim.');
}
function stopNav() {
  S.nav = null;
  document.body.classList.remove('navigating');
  $('#navbar').hidden = true;
  $('#speedo').hidden = !S.speedOn;
  S.navCtx = null;
  setMenu(false);
  keepAwake();
  stopSpeaking();
}
$('#nb-stop').onclick = stopNav;
$('#nb-mute').onclick = (e) => {
  S.muted = !S.muted;
  if (S.nav) S.nav.muted = S.muted;
  if (S.muted) stopSpeaking();
  e.target.textContent = S.muted ? 'Fără voce' : 'Voce';
  e.target.setAttribute('aria-pressed', !S.muted);
};
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') keepAwake(); });

function navTick(gp) {
  S.nav.update(S.pos, gp.coords.speed, gp.coords.accuracy);
}
const remainingText = (m, s) => `${fmtDist(m)} · ${fmtTime(s)} · sosire ${fmtArrival(s)}`;
function renderNav(st) {
  $('#nb-glyph').textContent = st.glyph;
  $('#nb-dist').textContent = fmtDist(st.distToNext);
  $('#nb-dist').hidden = st.distToNext == null;
  $('#nb-text').textContent = st.instruction;
  $('#nb-remaining').textContent = st.arrived ? '' : remainingText(st.remaining, st.remainingS);
  $('#navbar').classList.toggle('off', st.offRoute);
}
async function reroute(pos, force = false) {
  const nav = S.nav, ctx = S.navCtx;
  if (!nav || S.rerouting || (!force && Date.now() - S.lastReroute < 12000)) return;
  S.rerouting = true;
  S.lastReroute = Date.now();
  const stops = [...ctx.stops];
  const current = () => S.nav === nav && !nav.arrived;
  const sameStops = () => stops.length === ctx.stops.length && stops.every((s, i) => s === ctx.stops[i]);
  try {
    toast('Recalculez traseul…', 2000);
    const [r] = await calcRoute([pos, ...stops.map((s) => s.ll)], ctx.mode, S.vehicle, { ...S.routeOpts, single: true }, ctx.kind);
    if (!current() || !sameStops()) return;
    S.nav = newNavigator(r);
    // Leave alone what is being planned in the panel; closing it shows the navigated route again.
    if (sheetCtx !== 'route') showNavRoute();
    if (ctx.mode === 'vehicle') checkRouteRestrictions(r); // the new road needs the size check too
    if (S.pos && Date.now() - lastFixAt < 10000) S.nav.update(S.pos, S.speedMs, S.acc);
  } catch (e) {
    if (current()) toast(`${routeErrorText(e)} Rămâi pe traseul vechi.`, 6000);
  } finally {
    S.rerouting = false;
    if (current() && !sameStops() && S.pos) reroute(S.pos, true); // stops changed while waiting
  }
}

// ---------------- Startup ----------------
if (store.get('gps', false)) startGPS();
if (S.speedOn) setSpeedo(true);
scheduleLoad();

// Android back button: close what is open, otherwise leave the app running in the background.
const appPlugin = nativePlugin('App');
appPlugin?.addListener('backButton', () => { if (!window.camperBack()) appPlugin.minimizeApp(); });

// The Android app serves its own files; a service worker there would bypass them.
if ('serviceWorker' in navigator && !window.Capacitor?.isNativePlatform?.()) navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => {});
