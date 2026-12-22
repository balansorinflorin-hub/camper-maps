// Service worker: always fetch the app's own files fresh from the server (no stale versions),
// keeping a copy only as a fallback when there is no connection. Map tiles and data are not touched.
const VERSION = '20261222141559';
const CACHE = 'cm-' + VERSION;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  e.respondWith(
    (async () => {
      const net = fetch(e.request, { cache: 'no-cache' }).then((r) => {
        if (r.ok) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
        return r;
      });
      // On a weak signal, start from the saved copy instead of waiting.
      const slow = new Promise((ok) => setTimeout(ok, 2500)).then(() => caches.match(e.request)).then((c) => c || net);
      return Promise.race([net, slow]).catch(async () => (await caches.match(e.request)) || Response.error());
    })(),
  );
});
