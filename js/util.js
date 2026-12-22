// Small shared helpers.

export const $ = (s, r = document) => r.querySelector(s);
export const $$ = (s, r = document) => [...r.querySelectorAll(s)];

export const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const R = 6371000;
const rad = (d) => (d * Math.PI) / 180;

/** Distance in meters between [lat, lon] pairs. */
export function haversine(a, b) {
  const dLat = rad(b[0] - a[0]);
  const dLon = rad(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Bearing in degrees from a to b. */
export function bearing(a, b) {
  const y = Math.sin(rad(b[1] - a[1])) * Math.cos(rad(b[0]));
  const x = Math.cos(rad(a[0])) * Math.sin(rad(b[0])) - Math.sin(rad(a[0])) * Math.cos(rad(b[0])) * Math.cos(rad(b[1] - a[1]));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/**
 * Distance (m) from point p to segment ab, all [lat, lon], plus the fraction t along ab.
 * Uses a local equirectangular projection, fine for short segments.
 */
export function distToSegment(p, a, b) {
  const k = Math.cos(rad(p[0]));
  const ax = (a[1] - p[1]) * k, ay = a[0] - p[0];
  const bx = (b[1] - p[1]) * k, by = b[0] - p[0];
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? -(ax * dx + ay * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const x = ax + t * dx, y = ay + t * dy;
  return { d: Math.sqrt(x * x + y * y) * (Math.PI / 180) * R, t };
}

/** Decode a Google-style encoded polyline (Valhalla uses precision 6). */
export function decodePolyline(str, precision = 6) {
  const f = 10 ** precision;
  const out = [];
  let i = 0, lat = 0, lon = 0;
  while (i < str.length) {
    for (const which of [0, 1]) {
      let shift = 0, result = 0, b;
      do {
        b = str.charCodeAt(i++) - 63;
        result |= (b & 0x1f) << shift;
        shift += 5;
      } while (b >= 0x20);
      const v = result & 1 ? ~(result >> 1) : result >> 1;
      if (which === 0) lat += v; else lon += v;
    }
    out.push([lat / f, lon / f]);
  }
  return out;
}

export const store = {
  get(k, d) {
    try {
      const v = localStorage.getItem('cm.' + k);
      return v == null ? d : JSON.parse(v);
    } catch {
      return d;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem('cm.' + k, JSON.stringify(v));
    } catch {}
  },
};

export function fmtDist(m) {
  if (m == null || isNaN(m)) return '';
  if (m < 950) return `${Math.round(m / 10) * 10} m`;
  if (m < 9950) return `${(m / 1000).toFixed(1).replace('.', ',')} km`;
  return `${Math.round(m / 1000)} km`;
}

export function fmtTime(s) {
  const total = Math.max(0, Math.round(s / 60)); // round first, so 119.8 min is 2 h, not "1 h 60 min"
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h ? `${h} h ${m} min` : `${m} min`;
}

/** Clock time `s` seconds from now, e.g. "15:40"; another day is said, not left to guess. */
export function fmtArrival(s, now = Date.now()) {
  const d = new Date(now + s * 1000), n = new Date(now);
  const days = Math.round((new Date(d).setHours(12, 0, 0, 0) - new Date(n).setHours(12, 0, 0, 0)) / 86400000);
  const two = (x) => String(x).padStart(2, '0');
  return `${two(d.getHours())}:${two(d.getMinutes())}${days === 1 ? ' mâine' : days > 1 ? ` peste ${days} zile` : ''}`;
}

/** A Capacitor plugin when running as the Android app and the plugin is installed, otherwise null. */
export function nativePlugin(name) {
  const cap = globalThis.Capacitor;
  return cap?.isNativePlatform?.() && cap.isPluginAvailable?.(name) ? cap.Plugins?.[name] || null : null;
}

/**
 * Saved base map name. `rev` is raised when the default changes: the new default then replaces the
 * older saved choice exactly once, and anything chosen afterwards is remembered.
 */
export function initialBase(st, names, def, rev) {
  if (st.get('baseRev', 0) < rev) {
    st.set('baseRev', rev);
    st.set('base', def);
  }
  const saved = st.get('base', def);
  return names.includes(saved) ? saved : def;
}

/** Allowed vehicle values; anything else (empty field, 0, typo) must never reach the routing. */
export const VEHICLE_RANGE = { height: [1, 5], width: [1, 3], length: [2, 20], weight: [0.5, 20], speed: [40, 130] };
export function validDimension(key, value) {
  const n = typeof value === 'string' ? parseFloat(value.replace(',', '.')) : value;
  const [min, max] = VEHICLE_RANGE[key];
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

let toastTimer;
export function toast(msg, ms = 3500) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), ms);
}

/** fetch with timeout that throws on non-2xx. */
export async function fetchJSON(url, opts = {}, timeoutMs = 25000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { ...opts, signal: ctrl.signal });
    if (!r.ok) {
      let body = '';
      try { body = await r.text(); } catch {}
      const err = new Error(`HTTP ${r.status}`);
      err.status = r.status;
      err.body = body;
      throw err;
    }
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

/** Parse an OSM dimension value ("3.5", "3.5 m", "12'6\"", "3,5") into meters / tonnes. */
export function parseOsmNumber(v, kind = 'm') {
  if (v == null) return null;
  const s = String(v).trim().toLowerCase().replace(',', '.');
  const ft = s.match(/^(\d+(?:\.\d+)?)\s*'\s*(?:(\d+(?:\.\d+)?)\s*")?$/);
  if (ft) return +ft[1] * 0.3048 + (ft[2] ? +ft[2] * 0.0254 : 0);
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(m|t|kg|st|lbs|ft)?$/);
  if (!m) return null;
  let n = +m[1];
  if (m[2] === 'kg') n /= 1000;
  if (m[2] === 'lbs') n *= 0.000453592;
  if (m[2] === 'st') n *= 0.907;
  if (m[2] === 'ft') n *= 0.3048;
  return kind && n ? n : n || null;
}
