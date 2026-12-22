// Browser benchmark. All map data below is SYNTHETIC (names start with "SINTETIC") and is served by
// request interception; no live service is contacted.
//   node tests/perf/bench.cjs [app root] [poi|trails|drive|route|outage|checks ...]
// `checks` asserts behaviour (trail taps, old saved data) and makes the exit code 1 on failure.
// Prints one JSON line per scenario. Chromium, phone viewport, CPU throttled 4x.
const { chromium } = require('playwright');
const http = require('http'), fs = require('fs'), path = require('path');
const root = path.resolve(process.argv[2] || path.join(__dirname, '../..'));
const want = process.argv.slice(3);
const PORT = 8200 + Math.floor(Math.random() * 100);
const CPU = 4;
const MIME = { html: 'text/html', js: 'text/javascript', css: 'text/css', png: 'image/png', webmanifest: 'application/json' };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const V = fs.readFileSync(path.join(root, 'js/app.js'), 'utf8').match(/\?v=\w+/)[0];

function rng(seed) { let s = seed >>> 0 || 1; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }
const hash = (t) => [...t].reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 7);
const KINDS = [{ amenity: 'fuel' }, { amenity: 'drinking_water' }, { tourism: 'camp_site' }, { amenity: 'parking', fee: 'no' }, { amenity: 'toilets' }, { shop: 'supermarket' }, { tourism: 'viewpoint' }, { amenity: 'charging_station' }];
const kind = (q) => /caravan_site/.test(q) && /bbox/.test(q) ? 'poi' : /way\(r\.r\)/.test(q) ? 'trails' : /\[highway~/.test(q) ? 'roads' : /building/.test(q) ? 'buildings'
  : /max\(height/.test(q) ? 'routeRestr' : /maxheight/.test(q) ? 'restr' : 'other';
const PER_TILE = 800, WAYS_PER_TILE = 500;
function answer(q) {
  const k = kind(q), r = rng(hash(q)), elements = [];
  const bb = q.match(/bbox:([-\d.,]+)/)?.[1].split(',').map(Number);
  if (k === 'poi') for (let i = 0; i < PER_TILE; i++) {
    elements.push({ type: 'node', id: Math.floor(r() * 1e12), lat: bb[0] + r() * (bb[2] - bb[0]), lon: bb[1] + r() * (bb[3] - bb[1]), tags: { ...KINDS[i % KINDS.length], name: 'SINTETIC ' + i, opening_hours: '24/7' } });
  }
  if (k === 'trails') {
    const colors = ['red', 'blue', 'yellow'], base = Math.floor(r() * 1e9);
    for (let j = 0; j < 20; j++) elements.push({ type: 'relation', id: base + j, tags: { route: 'hiking', name: 'SINTETIC traseu ' + j, 'osmc:symbol': `${colors[j % 3]}:white:${colors[j % 3]}_stripe` }, members: [] });
    for (let i = 0; i < WAYS_PER_TILE; i++) {
      let lat = bb[0] + r() * (bb[2] - bb[0]), lon = bb[1] + r() * (bb[3] - bb[1]);
      const geometry = Array.from({ length: 40 }, () => ({ lat: (lat += (r() - 0.4) * 0.0004), lon: (lon += (r() - 0.4) * 0.0005) }));
      elements.push({ type: 'way', id: base + 1000 + i, tags: { highway: 'path', sac_scale: i % 3 ? 'hiking' : undefined }, geometry });
      for (const j of [i % 20, (i * 7) % 20]) elements[j].members.push({ type: 'way', ref: base + 1000 + i });
    }
  }
  if (k === 'roads') elements.push(
    { type: 'way', id: 1, tags: { highway: 'primary', ref: 'SINTETIC DN', maxspeed: '90' }, geometry: Array.from({ length: 60 }, (_, i) => ({ lat: 45.6, lon: 25.5 + i * 0.005 })) },
    { type: 'count', id: 0, tags: { ways: '0', total: '0' } }, { type: 'area', id: 3600090689, tags: { 'ISO3166-1': 'RO' } });
  return { elements };
}

(async () => {
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/data/')) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{}'); } // synthetic data only
    const f = path.join(root, decodeURIComponent(req.url.split('?')[0]).replace(/\/$/, '/index.html'));
    fs.readFile(f, (e, b) => { res.writeHead(e ? 404 : 200, { 'Content-Type': MIME[f.split('.').pop()] || 'text/plain' }); res.end(e ? '' : b); });
  }).listen(PORT);
  const browser = await chromium.launch();
  const net = { down: false, log: [], bytes: 0 };

  async function open(ls = {}, ctx0) {
    const ctx = ctx0 || await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, serviceWorkers: 'block' });
    if (!ctx0) {
      await ctx.route((u) => u.port !== String(PORT), async (rt) => {
        const rq = rt.request(), u = rq.url();
        if (!/interpreter/.test(u)) return rt.fulfill({ contentType: 'image/png', body: PNG });
        const q = rq.postData() ? decodeURIComponent(rq.postData().slice(5)) : new URL(u).searchParams.get('data');
        net.log.push(kind(q));
        await new Promise((r) => setTimeout(r, 150));
        if (net.down) return rt.fulfill({ status: 504, headers: { 'access-control-allow-origin': '*' }, contentType: 'text/html', body: '<p>SINTETIC busy</p>' });
        return rt.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(answer(q)) });
      });
      await ctx.addInitScript(() => { window.__toggle = (id) => { document.querySelector('[data-panel=layers]').click(); document.querySelector(id).click(); document.querySelector('#sheet-close').click(); }; });
      await ctx.addInitScript((ls) => {
        for (const [k, v] of Object.entries(ls)) if (localStorage.getItem('cm.' + k) == null) localStorage.setItem('cm.' + k, JSON.stringify(v));
        window.__lt = [];
        new PerformanceObserver((l) => l.getEntries().forEach((e) => window.__lt.push(e.duration))).observe({ type: 'longtask' });
        navigator.geolocation.watchPosition = (cb) => { window.__fix = (lat, lon, h, s) => cb({ timestamp: Date.now(), coords: { latitude: lat, longitude: lon, heading: h, speed: s, accuracy: 8 } }); return 1; };
      }, ls);
    }
    const page = await ctx.newPage();
    page.on('pageerror', (e) => console.error('PAGEERROR', e.message));
    const cdp = await ctx.newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU });
    await page.goto(`http://localhost:${PORT}/index.html`);
    return { ctx, page };
  }
  const settle = async (page, ms = 1500) => { await page.waitForTimeout(700); await page.waitForFunction(() => document.querySelector('#status').hidden || !/ncarc/.test(document.querySelector('#status').textContent), null, { timeout: 30000 }); await page.waitForTimeout(ms); };
  const tasks = (page) => page.evaluate(() => { const t = window.__lt.splice(0); return { blockedMs: Math.round(t.reduce((a, d) => a + d - 50, 0)), longestMs: Math.round(Math.max(0, ...t)) }; });
  const drag = async (page, dx, dy) => { await page.mouse.move(195, 420); await page.mouse.down(); for (let i = 1; i <= 10; i++) { await page.mouse.move(195 + dx * i / 10, 420 + dy * i / 10); await page.waitForTimeout(16); } await page.mouse.up(); };
  const count = (k) => net.log.filter((x) => x === k).length;
  const out = (name, o) => console.log(JSON.stringify({ scenario: name, ...o }));

  const S = {
    async poi() {
      const { ctx, page } = await open({ view: { c: [45.6, 25.6], z: 11 } });
      await settle(page, 3000);
      const load = await tasks(page);
      const nodes = await page.evaluate(() => document.querySelectorAll('.leaflet-marker-pane > *').length);
      await page.click('[data-panel=filters]'); await page.waitForTimeout(600); await tasks(page);
      await page.evaluate(() => document.querySelector('#f-all').click()); await page.waitForTimeout(4000);
      const all = await tasks(page);
      await page.evaluate(() => document.querySelector('.cat input[value=viewpoint]').click()); await page.waitForTimeout(3000);
      const toggle = await tasks(page);
      out('poi', { pois: count('poi') * PER_TILE, markerNodes: nodes, load, showAll: all, toggleOneCategory: toggle });
      await ctx.close();
    },
    async trails() {
      const { ctx, page } = await open({ view: { c: [45.45, 25.45], z: 14 }, cats: [] });
      await settle(page); await tasks(page);
      await page.evaluate(() => window.__toggle('#l-hike'));
      await settle(page, 2500);
      const load = await tasks(page);
      const nodes = await page.evaluate(() => document.querySelectorAll('#map *').length);
      for (const [x, y] of [[60, 40], [-60, -40], [40, -60], [-40, 60]]) { await drag(page, x, y); await page.waitForTimeout(800); }
      const pan = await tasks(page);
      await page.evaluate(() => document.querySelector('.leaflet-control-zoom-out').click()); await settle(page);
      await page.evaluate(() => document.querySelector('.leaflet-control-zoom-in').click()); await settle(page);
      out('trails', { ways: count('trails') * WAYS_PER_TILE, domNodesInMap: nodes, load, pan4: pan, zoomOutIn: await tasks(page) });
      await ctx.close();
    },
    async drive() { // 40 fixes, one per second, 25 m/s, restrictions and speedometer on, map following
      const { ctx, page } = await open({ view: { c: [45.6, 25.6], z: 14 }, cats: [] });
      await settle(page, 300);
      await page.evaluate(() => { window.__toggle('#l-speed'); document.querySelector('#fab-locate').click(); window.__fix(45.6, 25.6, 90, 25); document.querySelector('#fab-locate').click(); window.__toggle('#l-restr'); });
      await page.waitForTimeout(1500); await tasks(page); net.log.length = 0;
      await page.evaluate(() => { window.__mut = 0; new MutationObserver((l) => l.forEach((m) => (window.__mut += m.addedNodes.length))).observe(document.querySelector('.leaflet-marker-pane'), { childList: true, subtree: true }); });
      for (let i = 1; i <= 40; i++) { await page.evaluate((i) => window.__fix(45.6, 25.6 + i * 25 / 77900, 90, 25), i); await page.waitForTimeout(1000); }
      out('drive40s', { restrictionRequests: count('restr'), speedLimitRequests: count('roads') + count('buildings'), markerPaneNodesCreated: await page.evaluate(() => window.__mut), ...(await tasks(page)), limitShown: await page.textContent('#sp-limit') });
      await ctx.close();
    },
    async route() { // 600 km synthetic route, 20 000 shape points, 900 candidate roads of 15 nodes
      const { ctx, page } = await open({ cats: [] });
      await page.waitForTimeout(800);
      const r = await page.evaluate(async (V) => {
        const m = await import(`./js/overpass.js${V}`);
        const shape = Array.from({ length: 20000 }, (_, i) => [44 + i * 0.0002 + 0.01 * Math.sin(i / 90), 21 + i * 0.0003]);
        const elements = Array.from({ length: 900 }, (_, i) => ({ type: 'way', id: i, tags: { maxheight: '2' }, geometry: Array.from({ length: 15 }, (_, j) => i % 3 ? { lat: shape[i * 22][0] + 0.0002 * j + 0.0004, lon: shape[i * 22][1] - 0.0004 } : { lat: shape[i * 22 + j][0], lon: shape[i * 22 + j][1] }) }));
        window.fetch = async () => new Response(JSON.stringify({ elements }));
        const t = performance.now();
        const res = await m.restrictionsOnRoute(shape.filter((_, i) => i % 15 === 0), shape, { height: 3, width: 2, length: 6, weight: 3 });
        return { ms: Math.round(performance.now() - t), found: res.length };
      }, V);
      out('restrictionsOnRoute', r);
      await ctx.close();
    },
    async outage() { // all servers answer 504: five map moves; then recovery, then reopening during an outage
      const { ctx, page } = await open({ view: { c: [45.6, 25.6], z: 12 } });
      await settle(page, 500);
      const markersOnline = await page.evaluate(() => document.querySelectorAll('.leaflet-marker-pane > *').length);
      await page.close(); net.down = true; net.log.length = 0;
      const again = await open({}, ctx);
      await again.page.waitForTimeout(1500);
      for (let i = 0; i < 5; i++) { await drag(again.page, 30, 20); await again.page.waitForTimeout(1500); }
      const reopened = await again.page.evaluate(() => ({ markers: document.querySelectorAll('.leaflet-marker-pane > *').length, status: document.querySelector('#status').textContent, toast: document.querySelector('#toast').textContent }));
      const req = net.log.length;
      await ctx.close();
      const c = await open({ view: { c: [45.6, 25.6], z: 12 } }); net.log.length = 0;
      await c.page.waitForTimeout(1500);
      for (let i = 0; i < 5; i++) { await drag(c.page, 30, 20); await c.page.waitForTimeout(3000); }
      const st = await c.page.evaluate(() => document.querySelector('#status').textContent);
      net.down = false;
      out('outage', { markersOnline, reopenedDuringOutage: reopened, requestsReopened: req, requestsFirstVisitFiveMoves: net.log.length, statusFirstVisit: st });
      await c.ctx.close();
    },
    async checks() {
      const bad = [], ok = (c, m) => { if (!c) bad.push(m); };
      const { ctx, page } = await open({ view: { c: [45.45, 25.45], z: 14 }, cats: ['fuel'] });
      await settle(page);
      await page.evaluate(() => window.__toggle('#l-hike'));
      await settle(page);
      if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
      // A pixel of a trail (red mark) and one far from every trail, in the free middle of the screen.
      const px = await page.evaluate(() => {
        const c = document.querySelector('canvas'); if (!c) return null;
        const r = c.getBoundingClientRect(), k = c.width / r.width, g = c.getContext('2d');
        const at = (x, y) => g.getImageData(Math.round((x - r.left) * k), Math.round((y - r.top) * k), 1, 1).data;
        let on = null, off = null;
        for (let y = 300; y < 640; y += 3) for (let x = 40; x < 280; x += 3) {
          const d = at(x, y);
          if (!on && d[3] > 250 && d[0] > 200 && d[1] < 60) on = [x, y];
          if (!off) { let free = true; for (let a = -14; a <= 14 && free; a += 2) for (let b = -14; b <= 14; b += 2) if (at(x + a, y + b)[3]) { free = false; break; } if (free && !document.elementFromPoint(x, y).closest('.leaflet-marker-icon')) off = [x, y]; }
        }
        return { on, off };
      });
      ok(px?.on && px?.off, 'no trail pixels found');
      if (px?.on && px?.off) {
        await page.mouse.click(...px.off); await page.waitForTimeout(400);
        ok(!await page.locator('.trail-pop').count(), 'popup away from a trail');
        await page.mouse.click(...px.off, { button: 'right' }); await page.waitForTimeout(400);
        ok(/Navighează aici/.test(await page.locator('.leaflet-popup').textContent().catch(() => '')), 'long press on the map');
        await page.evaluate(() => document.querySelector('.leaflet-popup-close-button')?.click()); await settle(page, 300);
      }
      ok(await page.evaluate(() => document.querySelectorAll('.tsym').length) > 0, 'no trail marks');
      // Tap the trail on a fresh page state (the popup may have moved the map).
      const goto = (z) => page.evaluate((z) => { localStorage.setItem('cm.view', JSON.stringify({ c: [45.45, 25.45], z })); localStorage.removeItem('cm.cats'); }, z);
      await goto(14); await page.reload(); await settle(page); await page.evaluate(() => window.__toggle('#l-hike')); await settle(page);
      if (px?.on) { await page.mouse.click(...px.on); await page.waitForTimeout(500); ok(await page.locator('.trail-pop').count(), 'tap on a trail opens its section'); }
      await page.evaluate(() => window.__toggle('#l-hike'));
      // Saved data 10 days old, servers down.
      await page.evaluate(() => new Promise((done) => { const r = indexedDB.open('camper-maps'); r.onsuccess = () => { const t = r.result.transaction('tiles', 'readwrite'); t.objectStore('tiles').openCursor().onsuccess = (e) => { const c = e.target.result; if (c) { c.update({ ...c.value, t: c.value.t - 10 * 86400000 }); c.continue(); } }; t.oncomplete = () => { r.result.close(); done(); }; }; }));
      await goto(12); await page.close(); net.down = true;
      const again = (await open({}, ctx)).page;
      await settle(again, 2500);
      const st = await again.evaluate(() => ({ status: document.querySelector('#status').textContent, box: document.querySelector('#status').getBoundingClientRect().toJSON(), markers: document.querySelectorAll('.leaflet-marker-pane > *').length }));
      if (process.env.SHOT) await again.screenshot({ path: process.env.SHOT.replace('.png', '-old.png') });
      ok(st.markers > 0 && st.status === 'Puncte salvate de acum 10 zile (server ocupat)', JSON.stringify(st));
      ok(st.box.left >= 0 && st.box.right <= 390, 'status wider than the screen');
      net.down = false;
      // Nobody touches the map: it must ask again by itself.
      ok(await again.waitForFunction(() => document.querySelector('#status').hidden, null, { timeout: 45000 }).catch(() => false), 'no recovery by itself');
      out('checks', { failed: bad });
      if (bad.length) process.exitCode = 1;
      await ctx.close();
    },
  };
  for (const n of want.length ? want : Object.keys(S)) { net.log.length = 0; net.down = false; try { await S[n](); } catch (e) { out(n, { error: e.message.slice(0, 300) }); process.exitCode = 1; } }
  await browser.close(); server.close();
})();
