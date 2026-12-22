// POI details: tags, photos (OSM image / Wikimedia Commons / Wikidata), review links, weather.
import { CAT_BY_ID, TAG_LABELS, VALUE_LABELS, COMMONS_API, WIKIDATA_API, OPEN_METEO } from './config.js?v=20261222094649';
import { esc, fetchJSON, fmtDist, haversine } from './util.js?v=20261222094649';

/** For favorites saved in a category that no longer exists. */
export const UNKNOWN_CAT = { label: 'Punct', icon: '📍', color: '#455a64' };

export function poiTitle(p) {
  const t = p.tags;
  return t.name || t['name:ro'] || t.brand || t.operator || CAT_BY_ID[p.cat]?.label || 'Punct';
}

function fmtValue(k, v) {
  if (/website|url/.test(k)) {
    const href = /^https?:\/\//.test(v) ? v : 'https://' + v;
    return `<a href="${esc(href)}" target="_blank" rel="noopener">${esc(v.replace(/^https?:\/\//, ''))}</a>`;
  }
  if (/phone/.test(k)) {
    return v.split(';').map((n) => n.trim()).filter(Boolean)
      .map((n) => `<a href="tel:${esc(n.replace(/[^\d+]/g, ''))}">${esc(n)}</a>`).join('<br>');
  }
  if (/email/.test(k)) return `<a href="mailto:${esc(v.trim())}">${esc(v)}</a>`;
  return esc(VALUE_LABELS[v] || v.replace(/;/g, ', '));
}

export function detailsHTML(p, userPos, isFav) {
  const c = CAT_BY_ID[p.cat] || UNKNOWN_CAT;
  const t = p.tags;
  const rows = Object.keys(TAG_LABELS)
    .filter((k) => t[k])
    .map((k) => `<tr><th>${esc(TAG_LABELS[k])}</th><td>${fmtValue(k, t[k])}</td></tr>`)
    .join('');
  const extra = Object.entries(t)
    .filter(([k]) => /^sanitary_dump_station:|grey_water|^water_point:|^fuel:/.test(k) && !TAG_LABELS[k])
    .map(([k, v]) => `<tr><th>${esc(k.replace(/^.*:/, ''))}</th><td>${esc(VALUE_LABELS[v] || v)}</td></tr>`)
    .join('');
  const dist = userPos ? fmtDist(haversine(userPos, [p.lat, p.lon])) : '';
  const name = poiTitle(p);
  const gq = encodeURIComponent(t.name ? `${t.name} ${p.lat},${p.lon}` : `${p.lat},${p.lon}`);
  return `
    <div class="d-head">
      <span class="d-ico" style="background:${c.color}">${c.icon}</span>
      <div><h2>${esc(name)}</h2><div class="muted">${esc(c.label)}${dist ? ' · ' + dist + ' de tine' : ''}</div></div>
    </div>
    <div class="d-actions">
      <button class="btn primary" data-act="nav">Navighează aici</button>
      <button class="btn" data-act="stop">Adaugă ca oprire</button>
      <button class="btn" data-act="fav">${isFav ? '★ Salvat' : '☆ Favorit'}</button>
      <button class="btn" data-act="weather">Vremea</button>
    </div>
    <div class="photos" id="d-photos"><span class="muted small">Caut poze…</span></div>
    ${rows || extra ? `<table class="tags">${rows}${extra}</table>` : '<p class="muted small">Nu există detalii suplimentare în OpenStreetMap.</p>'}
    <div id="d-weather"></div>
    <div class="d-links">
      <a href="https://www.google.com/maps/search/?api=1&query=${gq}" target="_blank" rel="noopener">Recenzii și poze pe Google Maps</a>
      <a href="https://www.openstreetmap.org/${esc(p.type)}/${esc(p.osmId)}" target="_blank" rel="noopener">Vezi în OpenStreetMap</a>
      <span class="muted small">${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}</span>
    </div>`;
}

// ---------- Photos ----------
const commonsThumb = (file, w = 480) =>
  `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(file.replace(/^File:/i, ''))}?width=${w}`;
const commonsPage = (file) => `https://commons.wikimedia.org/wiki/${encodeURIComponent('File:' + file.replace(/^File:/i, ''))}`;

// Some OSM values contain a stray % and would make decodeURIComponent throw.
const safeDecode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };

export async function findPhotos(p) {
  const t = p.tags;
  const out = [];
  const add = (src, href, credit) => { if (!out.some((o) => o.src === src)) out.push({ src, href, credit }); };

  if (t.image) {
    for (const img of t.image.split(';')) {
      const s = img.trim();
      const m = s.match(/commons\.wikimedia\.org\/wiki\/(File:.+)$/i);
      if (m) add(commonsThumb(safeDecode(m[1])), s, 'Wikimedia Commons');
      else if (/^File:/i.test(s)) add(commonsThumb(s), commonsPage(s), 'Wikimedia Commons');
      else if (/^https:\/\/.+\.(jpe?g|png|webp)(\?.*)?$/i.test(s)) add(s, s, 'OSM');
    }
  }
  if (t.wikimedia_commons && /^File:/i.test(t.wikimedia_commons)) {
    add(commonsThumb(t.wikimedia_commons), commonsPage(t.wikimedia_commons), 'Wikimedia Commons');
  }
  if (t.wikidata) {
    try {
      const r = await fetchJSON(`${WIKIDATA_API}?action=wbgetclaims&entity=${encodeURIComponent(t.wikidata)}&property=P18&format=json&origin=*`, {}, 8000);
      for (const c of r.claims?.P18 || []) {
        const f = c.mainsnak?.datavalue?.value;
        if (f) add(commonsThumb(f), commonsPage(f), 'Wikidata');
      }
    } catch {}
  }
  // Geotagged photos on Commons near the point.
  try {
    const radius = /camp_site|caravan_site|viewpoint|alpine_hut/.test(t.tourism || '') ? 250 : 120;
    const r = await fetchJSON(
      `${COMMONS_API}?action=query&format=json&origin=*&generator=geosearch&ggsnamespace=6&ggsradius=${radius}&ggslimit=8&ggscoord=${p.lat}|${p.lon}&prop=imageinfo&iiprop=url&iiurlwidth=480`,
      {}, 8000);
    for (const pg of Object.values(r.query?.pages || {})) {
      const ii = pg.imageinfo?.[0];
      if (ii?.thumburl && !/\.(svg|pdf|tif)$/i.test(pg.title)) add(ii.thumburl, ii.descriptionurl, 'Wikimedia Commons, în apropiere');
    }
  } catch {}
  return out.slice(0, 10);
}

export function photosHTML(photos) {
  if (!photos.length) return '<span class="muted small">Nicio poză publică găsită. Încearcă linkul Google Maps de mai jos.</span>';
  return photos
    .map((ph) => `<a href="${esc(ph.href)}" target="_blank" rel="noopener" title="${esc(ph.credit)}"><img loading="lazy" src="${esc(ph.src)}" alt="Poză"></a>`)
    .join('');
}

// ---------- Weather ----------
const WMO = {
  0: 'senin', 1: 'predominant senin', 2: 'parțial noros', 3: 'noros', 45: 'ceață', 48: 'ceață cu chiciură',
  51: 'burniță', 53: 'burniță', 55: 'burniță deasă', 61: 'ploaie slabă', 63: 'ploaie', 65: 'ploaie puternică',
  66: 'ploaie înghețată', 67: 'ploaie înghețată', 71: 'ninsoare slabă', 73: 'ninsoare', 75: 'ninsoare puternică',
  77: 'grăunțe de zăpadă', 80: 'averse', 81: 'averse', 82: 'averse puternice', 85: 'averse de ninsoare',
  86: 'averse de ninsoare', 95: 'furtună', 96: 'furtună cu grindină', 99: 'furtună cu grindină',
};

export async function weatherHTML(lat, lon) {
  const url = `${OPEN_METEO}?latitude=${lat}&longitude=${lon}&current=temperature_2m,weather_code,wind_speed_10m,wind_gusts_10m&hourly=temperature_2m,wind_gusts_10m,precipitation_probability&daily=sunrise,sunset,temperature_2m_min,temperature_2m_max&timezone=auto&forecast_days=2&wind_speed_unit=kmh`;
  const w = await fetchJSON(url, {}, 10000);
  return weatherView(w, Date.now());
}

export function weatherView(w, now) {
  const c = w.current;
  // Missing values are shown as unknown, never as 0.
  const num = (v) => (Number.isFinite(v) ? Math.round(v) : '–');
  const next24 = w.hourly.time
    .map((tm, i) => ({ tm, g: w.hourly.wind_gusts_10m[i], p: w.hourly.precipitation_probability[i] }))
    // Times are local to the place, not to the phone.
    .filter((h) => { const d = Date.parse(h.tm + 'Z') - (w.utc_offset_seconds || 0) * 1000; return d >= now - 3600e3 && d < now + 24 * 3600e3; });
  const gusts = [...next24.map((h) => h.g), c.wind_gusts_10m].filter(Number.isFinite);
  const maxGust = gusts.length ? Math.max(...gusts) : null;
  const gustAt = next24.find((h) => h.g === maxGust); // undefined when the strongest gust is the current one
  const rains = next24.map((h) => h.p).filter(Number.isFinite);
  const maxRain = rains.length ? Math.max(...rains) : null;
  const hhmm = (s) => (s ? s.slice(11, 16) : '–');
  const when = gustAt ? hhmm(gustAt.tm) : 'acum';
  let alert = '';
  if (maxGust >= 60) alert = `<div class="alert bad">Rafale de până la ${Math.round(maxGust)} km/h (${when}). Nu deschide cortul de plafon, caută loc adăpostit.</div>`;
  else if (maxGust >= 40) alert = `<div class="alert warn">Rafale de până la ${Math.round(maxGust)} km/h (${when}). Atenție la cortul de plafon și la marchiză.</div>`;
  return `
    <h3>Vremea aici</h3>
    ${alert}
    <div class="wx">
      <div><b>${num(c.temperature_2m)}°C</b><span>${esc(WMO[c.weather_code] || '')}</span></div>
      <div><b>${num(c.wind_speed_10m)} km/h</b><span>vânt, rafale ${num(c.wind_gusts_10m)}</span></div>
      <div><b>${num(w.daily.temperature_2m_min[0])}° / ${num(w.daily.temperature_2m_max[0])}°</b><span>min / max azi</span></div>
      <div><b>${maxRain == null ? '–' : maxRain + '%'}</b><span>șansă ploaie 24 h</span></div>
      <div><b>${hhmm(w.daily.sunrise[0])}</b><span>răsărit</span></div>
      <div><b>${hhmm(w.daily.sunset[0])}</b><span>apus</span></div>
    </div>
    <p class="muted small">Sursa: Open-Meteo</p>`;
}
