// Browser smoke test: node tests/smoke.cjs   (needs Playwright; exits nonzero on failure)
// Starts its own server and answers every external service itself. All places, trails and
// limits below are synthetic. SHOTS=/some/dir saves screenshots.
const http = require('http'), fs = require('fs'), path = require('path');
const { chromium } = require('playwright');

const ROOT = process.env.APP_ROOT || path.join(__dirname, '..');
const SAT = 'Satelit cu drumuri și nume';
const A = [45.5, 25.5]; // start of the synthetic road
const N = 1 / 111195, E = N / Math.cos((A[0] * Math.PI) / 180);
const at = (north, east = 0) => [A[0] + north * N, A[1] + east * E];
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

const failures = [];
let passed = 0;
const ok = (cond, name, extra = '') => { if (cond) passed++; else { failures.push(name); console.log(`  ✗ ${name} ${extra}`); } };

function encode(points) {
  let out = '', pl = 0, po = 0;
  const num = (v) => { let s = '', n = v < 0 ? ~(v << 1) : v << 1; while (n >= 0x20) { s += String.fromCharCode((0x20 | (n & 0x1f)) + 63); n >>= 5; } return s + String.fromCharCode(n + 63); };
  for (const [a, b] of points) { const la = Math.round(a * 1e6), lo = Math.round(b * 1e6); out += num(la - pl) + num(lo - po); pl = la; po = lo; }
  return out;
}
function valhalla(req) {
  // M.variants: the fast road winds, the short one is slow, the easy one is long and straight.
  const o = Object.values(req.costing_options)[0];
  const kind = o.shortest ? 'short' : o.maneuver_penalty ? 'easy' : 'fast';
  const sum = !M.variants ? [2, 120] : { fast: [2, 120], short: [1.5, 180], easy: [2.4, 150] }[kind];
  const wind = M.variants && kind !== 'easy' ? 0.002 : 0;
  const trip = () => {
    const legs = [];
    for (let i = 1; i < req.locations.length; i++) {
      const a = req.locations[i - 1], b = req.locations[i], n = 40;
      const pts = Array.from({ length: n + 1 }, (_, k) => [a.lat + ((b.lat - a.lat) * k) / n, a.lon + ((b.lon - a.lon) * k) / n + (k > 0 && k < n ? (k % 2 ? wind : -wind) : 0)]);
      legs.push({ shape: encode(pts), maneuvers: [
        { type: 1, instruction: 'Porniți pe Strada Test.', begin_shape_index: 0, end_shape_index: 20, length: 1, time: 60 },
        { type: 10, instruction: 'Faceți dreapta pe Strada Test Foarte Lungă cu Nume Inventat.', verbal_transition_alert_instruction: 'Faceți dreapta.', verbal_pre_transition_instruction: 'Faceți dreapta.', begin_shape_index: 20, end_shape_index: n, length: 1, time: 60 },
        { type: 4, instruction: 'Ați ajuns la destinație.', begin_shape_index: n, end_shape_index: n, length: 0, time: 0 }] });
    }
    return { legs, summary: { length: sum[0], time: sum[1] * legs.length, has_toll: false, has_highway: false } };
  };
  return { trip: trip(), alternates: req.alternates ? [{ trip: trip() }] : [] };
}
const M = { data: {}, overpassDown: false, variants: false, restrictionDelay: 0, routeFail: null, routes: [], slowPhotos: false, restr: [], geocoded: 0 };
const way = (id, tags, geom) => ({ type: 'way', id, tags, geometry: geom.map(([lat, lon]) => ({ lat, lon })) });
function overpass(q) {
  if (/is_in\(/.test(q) || /way\(around:\d+,[^)]*\)\[highway/.test(q)) {
    return [way(900, { highway: 'residential', name: 'Strada Test', maxspeed: '50' }, [at(-3000), at(5000)]),
      { type: 'count', id: 0, tags: { ways: '20', total: '20' } }, { type: 'area', id: 1, tags: { 'ISO3166-1': 'RO' } }];
  }
  if (/max\(?(height|weight)|\[maxheight/.test(q)) return M.restr;
  if (/rel\[route/.test(q)) {
    return [{ type: 'relation', id: 700, tags: { name: 'TEST Traseu', 'osmc:symbol': 'blue:white:blue_stripe', route: 'hiking' }, members: [{ type: 'way', ref: 701 }] },
      way(701, { highway: 'path', sac_scale: 'mountain_hiking' }, [at(-600, 300), at(0, 300), at(600, 300)])];
  }
  if (/rel\(\s*(id:)?700/.test(q)) return [{ type: 'relation', id: 700, tags: { name: 'TEST Traseu' } }, way(701, { highway: 'path' }, [at(-600, 300), at(600, 300)])];
  const [la, lo] = at(200, -150), [la2, lo2] = at(-250, -200);
  return [{ type: 'node', id: 1, lat: la, lon: lo, tags: { amenity: 'drinking_water', name: 'TEST Apă', description: '<img src=x onerror="window.__xss=1">' } },
    { type: 'node', id: 2, lat: la2, lon: lo2, tags: { tourism: 'camp_site', name: 'TEST Camping' } }];
}

function stub() {
  // Controllable GPS, voice, wake lock and clock.
  const subs = [];
  window.__skew = 0; window.__said = []; window.__locks = 0;
  const now = Date.now.bind(Date);
  Date.now = () => now() + window.__skew;
  Object.defineProperty(navigator, 'geolocation', { configurable: true, value: {
    watchPosition: (cb) => subs.push(cb), clearWatch: (i) => { subs[i - 1] = null; }, getCurrentPosition() {} } });
  window.__gps = (lat, lon, speed = null, accuracy = 5, heading = null) => subs.forEach((f) => f?.({ timestamp: Date.now(), coords: { latitude: lat, longitude: lon, speed, accuracy, heading } }));
  Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: { request: async () => {
    window.__locks++;
    return (window.__lock = { released: false, async release() { this.released = true; } }); } } });
  Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: { getVoices: () => [], speak: (u) => window.__said.push(u.text), cancel() {} } });
}

(async () => {
  const server = http.createServer((q, r) => {
    // The real snapshot must not mix with the synthetic places: serve only what a test puts in M.data.
    const d = q.url.match(/^\/data\/([^?]+)/);
    if (d) { r.writeHead(200, { 'Content-Type': 'application/json' }); return r.end(JSON.stringify(M.data[d[1]] || {})); }
    const f = path.join(ROOT, decodeURIComponent(q.url.split('?')[0]).replace(/\/$/, '/index.html'));
    if (!f.startsWith(path.resolve(ROOT)) || !fs.existsSync(f)) { r.writeHead(404); return r.end(); }
    r.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream' }); fs.createReadStream(f).pipe(r);
  });
  let port = 8110;
  for (; port < 8199; port++) if (await new Promise((res) => { server.once('error', () => res(false)); server.listen(port, '127.0.0.1', () => res(true)); })) break;
  const URL0 = `http://localhost:${port}/`;
  const browser = await chromium.launch();
  const errors = [], unknown = new Set(), tiles = new Set();

  async function open({ expectErrors = false, view = { c: A, z: 15 }, saved = {}, viewport = { width: 360, height: 740 }, scheme = 'light' } = {}) {
    const ctx = await browser.newContext({ viewport, hasTouch: true, isMobile: true, deviceScaleFactor: 1, colorScheme: scheme, locale: 'ro-RO', serviceWorkers: 'block' });
    await ctx.addInitScript(stub);
    await ctx.addInitScript((s) => { if (!localStorage.getItem('seeded')) { localStorage.setItem('seeded', '1'); for (const k in s) localStorage.setItem('cm.' + k, JSON.stringify(s[k])); } }, { view, ...saved });
    await ctx.route((u) => u.hostname !== 'localhost', async (rt) => {
      const u = new URL(rt.request().url());
      const json = (body, status = 200) => rt.fulfill({ status, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(body) });
      if (/arcgisonline|tile\.openstreetmap|opentopomap|waymarkedtrails/.test(u.hostname)) { tiles.add(u.hostname + u.pathname.replace(/\/\d+\/\d+\/\d+.*/, '')); return rt.fulfill({ contentType: 'image/png', body: PNG }); }
      if (/interpreter/.test(u.pathname)) {
        if (M.overpassDown) return json({}, 504);
        const q = u.searchParams.get('data') || new URLSearchParams(rt.request().postData()).get('data') || '';
        if (/\bmax/.test(q) && M.restrictionDelay) await new Promise((r) => setTimeout(r, M.restrictionDelay));
        return json({ elements: overpass(q) });
      }
      if (/valhalla/.test(u.hostname)) {
        const req = JSON.parse(u.searchParams.get('json')); M.routes.push(req);
        return M.routeFail ? json(M.routeFail, 400) : json(valhalla(req));
      }
      if (/nominatim/.test(u.hostname)) {
        M.geocoded++;
        const q = u.searchParams.get('q');
        if (q === 'lent') await new Promise((r) => setTimeout(r, 900));
        return json([{ lat: String(at(400)[0]), lon: String(A[1]), name: `TEST ${q}`, display_name: `TEST ${q}, <b>inventat</b>` }]);
      }
      if (/commons/.test(u.hostname)) {
        if (u.pathname !== '/w/api.php') return rt.fulfill({ contentType: 'image/png', body: PNG });
        const first = M.slowPhotos && u.searchParams.get('ggscoord').startsWith(at(200)[0].toFixed(3));
        if (first) await new Promise((r) => setTimeout(r, 700));
        return json({ query: { pages: first ? { 1: { title: 'File:TEST.jpg', imageinfo: [{ thumburl: 'https://upload.commons.test/TEST-APA.png', descriptionurl: 'https://commons.wikimedia.org/' }] } } : {} } });
      }
      if (/open-meteo/.test(u.hostname)) {
        if (/elevation/.test(u.pathname)) return json({ elevation: u.searchParams.get('latitude').split(',').map((_, i) => 500 + i) });
        const h = new Date(Date.now()).toISOString().slice(0, 13) + ':00';
        return json({ utc_offset_seconds: 0, current: { temperature_2m: 12, weather_code: 0, wind_speed_10m: 10, wind_gusts_10m: 70 }, hourly: { time: [h], temperature_2m: [12], wind_gusts_10m: [30], precipitation_probability: [5] }, daily: { sunrise: [h], sunset: [h], temperature_2m_min: [3], temperature_2m_max: [14] } });
      }
      unknown.add(u.href); return rt.abort();
    });
    const page = await ctx.newPage();
    page.expectErrors = expectErrors;
    page.setDefaultTimeout(5000);
    page.on('console', (m) => { if (m.type() === 'error' && !page.expectErrors) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(URL0);
    await page.waitForSelector('.leaflet-tile-loaded');
    return page;
  }
  const back = (p) => p.evaluate(() => window.camperBack());
  const txt = (p, s) => p.locator(s).innerText();
  const stored = (p, k) => p.evaluate((x) => JSON.parse(localStorage.getItem('cm.' + x)), k);
  const shot = (p, n) => process.env.SHOTS && p.screenshot({ path: path.join(process.env.SHOTS, n + '.png') });
  const gps = (p, ll, speed = 12, acc = 5) => p.evaluate(([la, lo, s, a]) => window.__gps(la, lo, s, a, 0), [...ll, speed, acc]);
  const pin = (p, title) => p.locator(`.leaflet-marker-icon[title="${title}"]`);
  /** Switch something on or off in the map panel. */
  const toggle = async (p, id) => { await p.click('[data-panel=layers]'); await p.click(id); await back(p); };
  const longPress = (p, x, y) => p.mouse.click(x, y, { button: 'right' });
  const step = async (name, fn) => {
    const t = Date.now(), before = failures.length;
    try { await fn(); } catch (e) { failures.push(name); console.log(`  ✗ ${name}: ${e.message.split('\n').slice(0, 9).join(' ')}`); }
    console.log(`${failures.length === before ? '✓' : '✗'} ${name} (${Date.now() - t} ms)`);
  };
  /** Buttons inside the screen, big enough for a finger, and panels that don't cover each other. */
  const layout = (p, sels) => p.evaluate((list) => {
    const out = [], box = (e) => e.getBoundingClientRect();
    const vis = (e) => { const r = box(e); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
    for (const b of document.querySelectorAll('#bar button, #float button, #navbar button, #search > button')) {
      if (!vis(b) || getComputedStyle(b).visibility === 'hidden') continue;
      const r = box(b), min = b.matches('a') ? 40 : 44;
      if (r.left < 0 || r.top < 0 || r.right > innerWidth + 0.5 || r.bottom > innerHeight + 0.5) out.push(`ieșit din ecran: ${b.id || b.innerText}`);
      if (r.width < min - 0.5 || r.height < min - 0.5) out.push(`prea mic: ${b.id || b.innerText} ${r.width}x${r.height}`);
    }
    const els = list.flatMap((s) => [...document.querySelectorAll(s)]).filter(vis);
    els.forEach((a, i) => els.slice(i + 1).forEach((b) => {
      const x = box(a), y = box(b);
      if (Math.min(x.right, y.right) - Math.max(x.left, y.left) > 1 && Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top) > 1) out.push(`suprapuse: ${a.id || a.className} / ${b.id || b.className}`);
    }));
    if (document.documentElement.scrollWidth > innerWidth) out.push('scroll orizontal');
    return out;
  }, sels);
  const PANELS = ['#search', '#navbar', '#bar', '#fab-locate', '#fab-menu', '#speedo', '#status', '.leaflet-control-attribution', '.leaflet-control-scale'];

  let p;
  await step('pornește pe satelit cu drumuri și nume', async () => {
    p = await open();
    ok(await stored(p, 'base') === SAT, 'harta implicită e satelit');
    const t = [...tiles].join(' ');
    ok(/World_Imagery/.test(t) && /World_Transportation/.test(t) && /World_Boundaries_and_Places/.test(t), 'imagini, drumuri și nume cerute', t);
    ok(!/tile\.openstreetmap/.test(t), 'harta veche nu se încarcă');
    ok(/OpenStreetMap/.test(await txt(p, '.leaflet-control-attribution')) && /Esri/.test(await txt(p, '.leaflet-control-attribution')), 'atribuire vizibilă');
    ok(await back(p) === false, 'înapoi fără nimic deschis = false');
    const l = await layout(p, PANELS); ok(!l.length, 'aranjare 360x740', l.join('; '));
    await shot(p, 'start');
  });

  await step('puncte de interes și detalii', async () => {
    await pin(p, 'TEST Apă').waitFor();
    M.slowPhotos = true;
    await pin(p, 'TEST Apă').click();
    ok(/TEST Apă/.test(await txt(p, '#sheet h2')), 'detalii deschise');
    await shot(p, 'detalii');
    await p.click('[data-act=weather]');
    await p.waitForSelector('.alert.bad');
    ok(/70 km\/h \(acum\)/.test(await txt(p, '.alert.bad')), 'alertă la rafala curentă');
    await p.click('[data-act=fav]');
    ok((await stored(p, 'favs')).length === 1, 'favorit salvat');
    ok(await back(p) === true && !(await p.isVisible('#sheet')), 'înapoi închide panoul');
    // Photos of the first place must not land in the panel of the second one.
    await pin(p, 'TEST Apă').click();
    await back(p);
    await pin(p, 'TEST Camping').click();
    await p.waitForTimeout(900);
    ok(!(await p.innerHTML('#d-photos')).includes('TEST-APA'), 'pozele rămân la locul lor');
    M.slowPhotos = false;
    await back(p);
    await p.click('[data-panel=filters]'); await p.click('#f-near');
    await p.locator('#sheet li', { hasText: 'TEST Camping' }).last().click();
    await p.waitForTimeout(500);
    const seen = await p.evaluate(() => { const m = document.querySelector('.leaflet-marker-icon[title="TEST Camping"]').getBoundingClientRect(), s = document.querySelector('#sheet').getBoundingClientRect(); return m.bottom <= s.top; });
    ok(seen, 'locul ales rămâne vizibil deasupra panoului');
    ok(await p.evaluate(() => !window.__xss), 'fără HTML din datele OSM');
    await back(p);
  });

  await step('lista de locuri apare în timp ce scrii', async () => {
    M.data = { 'places.json': { t: 0, counties: [['TEST Județ', 'RO']], items: [['TESTâreni', 'oraș', ...at(900), 0, 5000], ['TESTurești', 'sat', ...at(500), 0], ['Altceva', 'sat', ...at(100), 0]] } };
    const q = await open(), asked = () => M.geocoded, n = asked();
    await q.click('#q');
    await q.type('#q', 'testar');
    await q.waitForSelector('#results li[data-s="0"]');
    ok(/^.*TESTâreni\s+oraș, TEST Județ/s.test(await txt(q, '#results li >> nth=0')) && !/TESTurești/.test(await txt(q, '#results')), 'potrivire fără diacritice, cu județul', await txt(q, '#results'));
    ok(asked() === n, 'nicio cerere la Nominatim în timp ce scrii');
    await shot(q, 'sugestii');
    ok(await q.isVisible('#bar'), 'meniul rămâne când tastatura e închisă');
    await q.setViewportSize({ width: 360, height: 420 });
    await q.waitForFunction(() => document.body.classList.contains('typing'));
    ok(!(await q.isVisible('#bar')), 'meniul face loc tastaturii');
    await q.setViewportSize({ width: 360, height: 740 });
    await q.waitForSelector('#bar');
    await q.tap('#results li[data-s="0"]');
    await q.waitForSelector('.popup-actions');
    ok(/TESTâreni/.test(await txt(q, '.popup-actions')) && !(await q.isVisible('#results')), 'o atingere alege locul');
    await back(q); await q.waitForTimeout(400);
    await q.click('#q');
    ok(/TESTâreni/.test(await txt(q, '#results')), 'căutarea recentă e oferită din nou');
    await back(q);
    await q.click('[data-panel=route]');
    await q.locator('form[data-target=stop] input').tap();
    await q.keyboard.type('testur');
    await q.tap('form[data-target=stop] li[data-s="0"]');
    await q.waitForFunction(() => /TESTurești/.test(document.querySelector('.wps').innerText));
    ok(true, 'aceeași listă în panoul Traseu');
    await q.context().close(); M.data = {};
  });

  await step('căutare și meniul punctului', async () => {
    await p.fill('#q', 'lent'); await p.press('#q', 'Enter');
    await p.fill('#q', 'rapid'); await p.press('#q', 'Enter');
    await p.waitForSelector('#results li[data-s="0"]');
    await p.waitForTimeout(1000);
    ok(/TEST rapid/.test(await txt(p, '#results')), 'rămâne ultima căutare');
    ok(await back(p) === true && !(await p.isVisible('#results')), 'înapoi închide rezultatele');
    await p.press('#q', 'Enter');
    await p.locator('#results li[data-s="0"]').click();
    await p.waitForSelector('.popup-actions');
    ok(/TEST rapid/.test(await txt(p, '.popup-actions')), 'meniu pentru locul găsit');
    await p.waitForTimeout(400);
    await shot(p, 'cautare');
    ok(await back(p) === true, 'înapoi închide meniul');
    await p.waitForSelector('.popup-actions', { state: 'detached' });
    ok(await back(p) === false, 'apoi nu mai e nimic de închis');
  });

  await step('alegerea hărții se ține minte', async () => {
    const q = await open({ saved: { base: 'Hartă rutieră' } });
    ok(await stored(q, 'base') === SAT, 'alegerea veche trece o dată pe satelit');
    await q.click('[data-panel=layers]');
    await q.check('input[value="Relief / munte"]');
    await q.reload(); await q.waitForSelector('.leaflet-tile-loaded');
    ok(await stored(q, 'base') === 'Relief / munte', 'alegerea nouă rămâne');
    ok(/OpenTopoMap/.test(await txt(q, '.leaflet-control-attribution')), 'și e cea afișată');
    await q.context().close();
  });

  await step('vehicul: valorile greșite nu ajung la rutare', async () => {
    await p.click('[data-panel=more]'); await p.click('#m-veh');
    await p.fill('#v-height', ''); await p.locator('#v-height').blur();
    ok((await stored(p, 'vehicle'))?.height !== 0, 'înălțime goală refuzată');
    ok(await p.inputValue('#v-height') === '3', 'valoarea veche revine');
    await p.fill('#v-height', '3.1'); await p.locator('#v-height').blur();
    ok((await stored(p, 'vehicle')).height === 3.1, 'înălțime bună salvată');
    await back(p);
  });

  await step('traseu: calcul, verificare gabarit, invalidare', async () => {
    await p.evaluate(() => document.querySelector('#fab-locate').click());
    await gps(p, at(0), 0);
    M.restrictionDelay = 1200;
    await p.fill('#q', 'capăt'); await p.press('#q', 'Enter');
    await p.locator('#results li[data-s="0"]').click();
    await p.click('[data-a=nav]');
    await p.waitForSelector('#r-go');
    ok(M.routes.at(-1).costing_options.auto.height === 3.1, 'înălțimea ajunge la server');
    await p.click('#r-edit summary'); await p.fill('form[data-target=stop] input', 'în lucru');
    await p.waitForSelector('#r-status .alert.ok');
    ok(await p.inputValue('form[data-target=stop] input') === 'în lucru', 'textul scris nu se pierde la verificare');
    ok(/marcată în OpenStreetMap/.test(await txt(p, '#r-status')), 'verificarea spune ce acoperă');
    M.restrictionDelay = 0;
    await shot(p, 'traseu');
    await p.click('[data-panel=more]'); await p.click('#m-veh');
    await p.fill('#v-height', '3.3'); await p.locator('#v-height').blur();
    await p.evaluate(() => document.querySelector('[data-panel=route]').click());
    ok(!(await p.isVisible('#r-go')), 'traseul vechi nu rămâne după schimbarea vehiculului');
    M.routeFail = { error_code: 442, error: 'No path could be found for input' };
    p.expectErrors = true;
    await p.click('#r-calc');
    await p.waitForFunction(() => /Nu există un traseu/.test(document.querySelector('#toast').textContent));
    M.routeFail = null; p.expectErrors = false;
    ok(true, 'eroare de rutare explicată');
  });

  await step('servere picate: datele livrate cu aplicația', async () => {
    const t = Date.now() - 10 * 86400000, x = 584, y = 366;
    M.data = { 'index.json': { poi: { sig: await p.evaluate(async (v) => (await import('./js/overpass.js' + v)).ALL_SELECTORS.join(), new URL(await p.evaluate(() => document.querySelector('script[type=module]').src)).search), t, x: [x - 3, x + 3], y: [y - 3, y + 3], tiles: [`${x}/${y}`] } },
      [`poi/${x}-${y}.json`]: [['node', 9, at(300, 100)[0], at(300, 100)[1], { amenity: 'drinking_water', name: 'TEST Livrat' }]] };
    M.overpassDown = true;
    const q = await open({ expectErrors: true });
    await q.waitForSelector('.pm');
    await q.waitForFunction(() => /Puncte salvate de acum 10 zile/.test(document.querySelector('#status').textContent), null, { timeout: 15000 });
    ok(true, 'punctele livrate apar, cu vechimea lor');
    await q.context().close();
    M.data = {}; M.overpassDown = false;
  });

  await step('cel mai rapid, cel mai scurt, cel mai ușor', async () => {
    M.variants = true;
    await p.click('#r-calc');
    await p.waitForSelector('#r-go');
    const cards = await p.locator('#r-status .rt').allInnerTexts();
    ok(cards.length === 3 && /Cel mai rapid/.test(cards[0]) && /Cel mai scurt/.test(cards[1]) && /Cel mai ușor/.test(cards[2]), 'trei variante', JSON.stringify(cards));
    ok(/mai puține viraje/.test(cards[2]), 'spune de ce e mai ușor');
    const sent = M.routes.slice(-3).map((r) => r.costing_options.auto);
    ok(sent.every((a) => a.height === 3.3 && a.length === 6.5 && a.weight === 3.5), 'gabaritul se aplică la toate variantele', JSON.stringify(sent));
    await shot(p, 'variante');
    await p.locator('#r-status .rt').nth(2).click();
    ok(await stored(p, 'routePref') === 'easy', 'alegerea se ține minte');
    await p.click('#r-calc');
    await p.waitForSelector('#r-go');
    ok(/Cel mai ușor/.test(await txt(p, '#r-status .rt.sel')), 'varianta preferată e aleasă data viitoare');
    M.variants = false;
  });

  await step('navigație: oprire, abatere, revenire, sosire', async () => {
    await p.click('#r-calc');
    await p.waitForSelector('#r-go');
    // A stop halfway goes before the destination.
    await back(p);
    await p.waitForTimeout(500);
    await p.click('[data-panel=more]'); await p.click('#m-near');
    await p.locator('#sheet li', { hasText: 'TEST Apă' }).last().click();
    await p.click('[data-act=stop]');
    await p.waitForSelector('#r-go');
    ok(M.routes.at(-1).locations.length === 3 && Math.abs(M.routes.at(-1).locations[1].lat - at(200)[0]) < 1e-5, 'oprirea intră înaintea destinației');
    await p.click('#r-go');
    ok(await p.isVisible('#navbar') && !(await p.isVisible('#sheet')), 'bara de navigație');
    ok(/sosire \d\d:\d\d/.test(await txt(p, '#nb-remaining')), 'ora sosirii în navigație');
    ok(/Faceți dreapta/.test(await txt(p, '#nb-text')), 'prima indicație', await txt(p, '#nb-text'));
    const l = await layout(p, PANELS); ok(!l.length, 'aranjare în navigație 360x740', l.join('; '));
    await shot(p, 'navigatie');
    const lk = await p.evaluate(async () => { const n = window.__locks; window.__lock.released = true; document.dispatchEvent(new Event('visibilitychange')); await new Promise((r) => setTimeout(r, 50)); return [n, window.__locks]; });
    ok(lk[0] >= 1 && lk[1] === lk[0] + 1, 'ecranul rămâne aprins și după revenirea în aplicație', lk.join());
    for (let k = 0; k <= 10; k++) await gps(p, at(20 * k, -15 * k));
    ok(/Oprire atinsă: TEST Apă/.test(await txt(p, '#toast')), 'oprire atinsă');
    ok((await p.evaluate(() => window.__said)).every((s) => s !== 'Ați ajuns la destinație.'), 'nu anunță destinația la oprire');
    // Planning during navigation does not change what is navigated.
    ok(!(await p.isVisible('#bar')), 'meniul e ascuns în navigație');
    await p.click('#fab-menu'); await p.click('[data-panel=route]');
    await p.click('#r-clear');
    await back(p);
    const before = M.routes.length;
    M.routeFail = { error_code: 442, error: 'x' }; p.expectErrors = true;
    for (let k = 0; k < 3; k++) await gps(p, at(200, 500 + 10 * k));
    await p.waitForFunction(() => /Rămâi pe traseul vechi/.test(document.querySelector('#toast').textContent));
    ok(/afara traseului/.test(await txt(p, '#nb-text')), 'spune că ești în afara traseului');
    M.routeFail = null; p.expectErrors = false;
    await p.evaluate(() => { window.__skew += 15000; });
    for (let k = 0; k < 3; k++) await gps(p, at(200, 530 + 10 * k));
    await p.waitForFunction(() => !document.querySelector('#navbar').classList.contains('off'));
    const last = M.routes.at(-1);
    ok(M.routes.length === before + 2 && last.costing_options.auto.maneuver_penalty && last.locations.length === 2 && Math.abs(last.locations[1].lat - at(400)[0]) < 1e-5, 'recalculare spre destinație, fără oprirea deja atinsă');
    for (let k = 1; k <= 11; k++) await gps(p, at(200 + 18.2 * k, 550 - 50 * k));
    ok(/Ați ajuns la destinație/.test(await txt(p, '#nb-text')), 'sosire', await txt(p, '#nb-text'));
    ok((await p.evaluate(() => window.__said)).filter((s) => s === 'Ați ajuns la destinație.').length === 1, 'sosirea anunțată o dată');
    ok(await p.evaluate(() => window.__lock.released), 'ecranul se poate stinge după sosire');
    await p.click('#nb-stop');
    ok(!(await p.isVisible('#navbar')), 'oprire navigație');
  });

  await step('vitezometru', async () => {
    await p.evaluate(() => { window.__skew += 60000; });
    await toggle(p, '#l-speed');
    await gps(p, at(0), 20);
    await p.waitForFunction(() => document.querySelector('#sp-limit').textContent === '50');
    ok(await txt(p, '#sp-val') === '72', 'viteza în km/h', await txt(p, '#sp-val'));
    ok(await p.evaluate(() => document.querySelector('#speedo').classList.contains('over')), 'depășire semnalată');
    await shot(p, 'viteza');
    await p.evaluate(() => { window.__skew += 11000; });
    await p.waitForFunction(() => document.querySelector('#sp-val').textContent === '–', null, { timeout: 4000 });
    ok(!(await p.evaluate(() => document.querySelector('#speedo').classList.contains('over'))), 'fără semnal nu arată viteza veche');
    await toggle(p, '#l-speed');
  });

  await step('trasee turistice', async () => {
    await toggle(p, '#l-hike');
    await p.waitForFunction(() => document.querySelectorAll('.leaflet-overlay-pane path').length >= 3);
    ok(true, 'trasee desenate');
    await toggle(p, '#l-hike');
    await p.context().close();
  });

  await step('peisaj, ecran mic și temă întunecată', async () => {
    const far = await open({ viewport: { width: 320, height: 640 }, view: { c: A, z: 8 } });
    await far.waitForSelector('#status');
    const bad = [...await layout(far, PANELS), ...await far.evaluate(() => { const e = document.querySelector('#status'); return e.scrollWidth > e.clientWidth ? ['mesaj tăiat'] : []; })];
    ok(!bad.length, 'mesajul de stare încape', bad.join('; '));
    await far.context().close();
    for (const [name, viewport, scheme] of [['peisaj', { width: 740, height: 360 }, 'dark'], ['mic', { width: 320, height: 640 }, 'dark']]) {
      const q = await open({ viewport, scheme, saved: { gps: true } });
      await gps(q, at(0), 12);
      let l = await layout(q, PANELS); ok(!l.length, `aranjare ${name}`, l.join('; '));
      await longPress(q, 150, viewport.height / 2);
      await q.click('[data-a=nav]');
      await q.waitForSelector('#r-go');
      await q.waitForTimeout(400);
      await shot(q, `traseu-${name}`);
      await q.locator('#r-go').click();
      l = await layout(q, PANELS); ok(!l.length, `aranjare navigație ${name}`, l.join('; '));
      await shot(q, `navigatie-${name}`);
      await q.context().close();
    }
  });

  ok(!errors.length, 'fără erori în consolă', errors.join(' | '));
  ok(!unknown.size, 'fără servicii neașteptate', [...unknown].join(' '));
  await browser.close();
  server.close();
  console.log(`\n${passed} verificări trecute, ${failures.length} eșuate`);
  process.exit(failures.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
