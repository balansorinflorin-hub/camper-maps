// Persistent copy of real OpenStreetMap answers, per map tile, so the map works on a weak connection
// and does not ask the public servers again for what the phone already has.
// Every entry keeps the time it was downloaded; callers must show the age of old data.

const DB = 'camper-maps';
const STORE = 'tiles';
const DAY = 86400000;
const MAX_ENTRIES = 500;
const MAX_AGE = 180 * DAY;

// ---------- IndexedDB (every failure degrades to "no cache", never to an error) ----------
let dbp = null;
function open() {
  if (!dbp) {
    dbp = new Promise((ok) => {
      if (typeof indexedDB === 'undefined') { ok(null); return; }
      const giveUp = setTimeout(() => ok(null), 3000); // a stuck database must not block the map
      const done = (db) => { clearTimeout(giveUp); ok(db); };
      try {
        const r = indexedDB.open(DB, 1);
        r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: 'k' }).createIndex('t', 't');
        r.onsuccess = () => {
          r.result.onversionchange = () => { r.result.close(); dbp = null; };
          r.result.onclose = () => { dbp = null; };
          done(r.result);
        };
        r.onerror = () => done(null);
      } catch { done(null); }
    });
  }
  return dbp;
}

async function tx(mode, fn) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const db = await open();
    if (!db) return null;
    try {
      return await new Promise((ok, bad) => {
        const t = db.transaction(STORE, mode);
        let out = null;
        t.oncomplete = () => ok(out);
        t.onerror = t.onabort = () => bad(t.error || new Error('idb'));
        fn(t.objectStore(STORE), (v) => { out = v; });
      });
    } catch (e) {
      if (e?.name === 'InvalidStateError') { dbp = null; continue; } // connection closed by the system
      if (e?.name === 'QuotaExceededError' && mode === 'readwrite') prune(MAX_ENTRIES / 4);
      return null;
    }
  }
  return null;
}

const idb = {
  get: (k) => tx('readonly', (s, set) => { s.get(k).onsuccess = (e) => set(e.target.result || null); }),
  set: (k, v) => tx('readwrite', (s) => { s.put({ ...v, k }); }),
};
let backend = idb;
/** Tests replace the storage with a plain object: {get(key), set(key, value)}. */
export function useBackend(b) { backend = b || idb; }

// ---------- OpenStreetMap snapshot shipped with the app (data/, made by tools/snapshot.mjs) ----------
let snapIndex = null;
const snapUrl = (f) => new URL(`../data/${f}`, import.meta.url);
/** The shipped copy of a tile as {t, data}, or null when the snapshot does not cover it. */
async function shipped(name, sig, key, emptyData) {
  if (typeof document === 'undefined') return null; // not in Node tests
  snapIndex = snapIndex || fetch(snapUrl('index.json'), { cache: 'no-cache' }).then((r) => (r.ok ? r.json() : null)).catch(() => { snapIndex = null; return null; });
  const s = (await snapIndex)?.[name];
  const [x, y] = key.split('/').map(Number);
  if (!s || s.sig !== sig || x < s.x[0] || x > s.x[1] || y < s.y[0] || y > s.y[1]) return null;
  s.set = s.set || new Set(s.tiles);
  if (!s.set.has(key)) return { t: s.t, data: emptyData };
  try {
    const r = await fetch(`${snapUrl(`${name}/${key.replace('/', '-')}.json`)}?t=${s.t}`);
    return r.ok ? { t: s.t, data: await r.json() } : null;
  } catch { return null; }
}

/** Remove entries older than MAX_AGE and, beyond `keep`, the oldest ones. */
export function prune(keep = MAX_ENTRIES) {
  return tx('readwrite', (s) => {
    s.count().onsuccess = (c) => {
      let extra = c.target.result - keep;
      s.index('t').openCursor().onsuccess = (e) => {
        const cur = e.target.result;
        if (!cur || (extra <= 0 && Date.now() - cur.value.t < MAX_AGE)) return;
        cur.delete(); extra--; cur.continue();
      };
    };
  });
}
if (typeof indexedDB !== 'undefined') setTimeout(() => prune(), 20000);

const RETRY_MIN = 30000, RETRY_MAX = 600000;

/**
 * Tiles with memory + persistent cache in front of the network.
 *  fetchTile(key, wanted) downloads one tile as plain storable data; `wanted()` turns false when the
 *    tile has left the screen, so a request still waiting in the queue can be dropped.
 *  decode(data) turns stored data into what the app uses.
 *  isEmpty(data) tells whether a tile has nothing in it.
 */
export class TileSource {
  constructor({ name, sig = '', ttl, fetchTile, decode = (d) => d, isEmpty = () => false, emptyData = [] }) {
    Object.assign(this, { name, sig: String(sig), ttl, fetchTile, decode, isEmpty, emptyData });
    this.mem = new Map(); // key -> {t, data, empty}
    this.fails = new Map(); // key -> {n, until}
    this.inflight = new Map(); // key -> Promise
    this.wanted = new Set();
  }

  remember(key, e) {
    this.mem.delete(key);
    this.mem.set(key, e);
    if (this.mem.size > 80) this.mem.delete(this.mem.keys().next().value);
    return e;
  }

  async cached(key) {
    const m = this.mem.get(key);
    if (m) return m;
    let c = await backend.get(`${this.name}:${key}`);
    // Another signature = saved with other categories: it could look like "nothing here", so ignore it.
    if (c && (c.sig !== this.sig || !(Date.now() - c.t < MAX_AGE))) c = null;
    if (!c || Date.now() - c.t > this.ttl) {
      const s = await shipped(this.name, this.sig, key, this.emptyData);
      if (s && (!c || s.t > c.t)) c = s;
    }
    if (this.mem.has(key)) return this.mem.get(key);
    if (!c) return null;
    try { return this.remember(key, { t: c.t, data: this.decode(c.data), empty: this.isEmpty(c.data) }); } catch { return null; }
  }

  // An empty answer may come from a server with missing data: check again sooner.
  isFresh(e) { return Math.abs(Date.now() - e.t) < (e.empty ? Math.min(this.ttl, DAY / 4) : this.ttl); }

  download(key) {
    if (!this.inflight.has(key)) {
      this.inflight.set(key, (async () => {
        try {
          const raw = await this.fetchTile(key, () => this.wanted.has(key));
          const empty = this.isEmpty(raw);
          const old = await this.cached(key);
          if (empty && old && !old.empty) throw new Error('răspuns gol pentru o zonă cu date cunoscute');
          const e = this.remember(key, { t: Date.now(), data: this.decode(raw), empty });
          this.fails.delete(key);
          Promise.resolve(backend.set(`${this.name}:${key}`, { t: e.t, sig: this.sig, data: raw })).catch(() => {});
          return e;
        } catch (err) {
          if (!err.dropped) {
            const n = (this.fails.get(key)?.n || 0) + 1;
            this.fails.set(key, { n, until: Math.max(Date.now() + Math.min(RETRY_MAX, RETRY_MIN * 2 ** (n - 1)), err.retryAt || 0) });
          }
          throw err;
        } finally {
          this.inflight.delete(key);
        }
      })());
    }
    return this.inflight.get(key);
  }

  /** Forget the retry delays (the connection came back). */
  retryNow() { this.fails.clear(); }

  /**
   * Load tiles; the newest call decides which tiles are still wanted.
   * onTile(data, key, {t, fresh}) runs for saved data at once and again when a newer copy arrives.
   * onCached(missing) runs after the saved copies were shown, with the number of tiles having none and of all.
   * Resolves to {missing, oldest, retryAt}: tiles with no data at all, download time of the oldest
   * outdated tile being shown (or null), and when a failed tile may be asked again (or null).
   */
  async load(keys, onTile, onCached = () => {}) {
    this.wanted = new Set(keys);
    const have = await Promise.all(keys.map(async (key) => {
      const e = await this.cached(key);
      if (e) onTile(e.data, key, { t: e.t, fresh: this.isFresh(e) });
      return e;
    }));
    onCached(have.filter((e) => !e).length, keys.length);
    let missing = 0, oldest = null, retryAt = null;
    await Promise.all(keys.map(async (key, i) => {
      if (have[i] && this.isFresh(have[i])) return;
      let failed = this.fails.get(key)?.until > Date.now();
      if (!failed) {
        try {
          const e = await this.download(key);
          onTile(e.data, key, { t: e.t, fresh: true });
        } catch { failed = true; }
      }
      if (!failed) return;
      if (have[i]) oldest = Math.min(oldest ?? Infinity, have[i].t); else missing++;
      const until = this.fails.get(key)?.until;
      if (until) retryAt = Math.min(retryAt ?? Infinity, until);
    }));
    return { missing, oldest, retryAt };
  }
}

/** "azi", "ieri", "acum 12 zile" for the download time of saved data. */
export function ageText(t, now = Date.now()) {
  const h = (now - t) / 3600000;
  if (h < 1) return 'de sub o oră';
  if (h < 24) return h < 2 ? 'de acum o oră' : `de acum ${Math.floor(h)}${Math.floor(h) >= 20 ? ' de' : ''} ore`;
  const d = Math.floor(h / 24);
  return d === 1 ? 'de ieri' : `de acum ${d}${d % 100 >= 20 || d % 100 === 0 ? ' de' : ''} zile`;
}
