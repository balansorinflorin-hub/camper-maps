// The Android build in Chromium with Capacitor's real JavaScript bridge and simulated plugins:
//   cd mobile && npm install && npm run sync && cd .. && node tests/native.cjs
// Checks what only exists in the app: Back button, voice, screen kept on, no service worker.
const http = require('http'), fs = require('fs'), path = require('path');
const { chromium } = require('playwright');
const www = path.join(__dirname, '../mobile/www');
const bridge = fs.readFileSync(path.join(__dirname, '../mobile/node_modules/@capacitor/android/capacitor/src/main/assets/native-bridge.js'), 'utf8');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.json': 'application/json' };
let bad = 0;
const ok = (c, n) => { console.log(c ? '✓' : '✗', n); if (!c) bad++; };

/** The same shape that Capacitor's JSExport.java injects. */
const plugins = (list) => `window.Capacitor.Plugins = window.Capacitor.Plugins || {};` + Object.entries(list).map(([id, ms]) => `(function(w){var t=(w.Capacitor.Plugins['${id}']={});
t.addListener=function(e,cb){return w.Capacitor.addListener('${id}',e,cb);};${ms.map((m) => `t['${m}']=function(o){return w.Capacitor.nativePromise('${id}','${m}',o);};`).join('')}})(window);`).join('');

(async () => {
  const server = http.createServer((q, r) => {
    const f = path.join(www, decodeURIComponent(q.url.split('?')[0]).replace(/\/$/, '/index.html'));
    fs.readFile(f, (e, b) => { r.writeHead(e ? 404 : 200, { 'Content-Type': TYPES[path.extname(f)] || 'text/plain' }); r.end(e ? '' : b); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const browser = await chromium.launch();
  // Screen of a Xiaomi 14T Pro: 1220 x 2712 at density 3.
  const ctx = await browser.newContext({ viewport: { width: 407, height: 904 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, geolocation: { latitude: 45.5, longitude: 25.5 }, permissions: ['geolocation'] });
  await ctx.addInitScript(`window.calls = []; window.listeners = {};
    window.androidBridge = { postMessage(s) { const m = JSON.parse(s); calls.push(m.pluginId + '.' + m.methodName + (m.options && m.options.text ? ':' + m.options.text : ''));
      if (m.methodName === 'addListener') { listeners[m.options.eventName] = m; return; }
      setTimeout(() => window.Capacitor.fromNative({ callbackId: m.callbackId, pluginId: m.pluginId, methodName: m.methodName, success: true, data: {} }), 0); } };
    window.pressBack = () => { const m = listeners.backButton; window.Capacitor.fromNative({ callbackId: m.callbackId, pluginId: 'App', methodName: 'addListener', success: true, save: true, data: { canGoBack: false } }); };`);
  await ctx.addInitScript('window.Capacitor = { DEBUG: false, isLoggingEnabled: false, Plugins: {} };');
  await ctx.addInitScript(bridge);
  await ctx.addInitScript(plugins({ App: ['minimizeApp', 'exitApp'], TextToSpeech: ['speak', 'stop'], KeepAwake: ['keepAwake', 'allowSleep'] }));
  await ctx.route((u) => u.hostname !== '127.0.0.1', (r) => r.abort());
  const p = await ctx.newPage();
  const errors = [];
  p.on('pageerror', (e) => errors.push(String(e)));
  await p.goto(`http://127.0.0.1:${server.address().port}/`);
  await p.waitForFunction(() => window.listeners.backButton);
  const has = (s) => p.evaluate((x) => calls.includes(x), s);
  await p.click('[data-panel=layers]');
  ok(await p.isChecked('input[value="Satelit cu drumuri și nume"]'), 'pornește pe satelit');
  await p.evaluate(() => pressBack());
  ok(!(await p.isVisible('#sheet')) && !(await has('App.minimizeApp')), 'Înapoi închide panoul');
  await p.evaluate(() => pressBack());
  ok(await has('App.minimizeApp'), 'Înapoi pe ecranul principal trimite aplicația în fundal');
  await p.click('[data-panel=layers]'); await p.click('#l-speed'); await p.click('#sheet-close');
  await p.waitForTimeout(200);
  ok(await has('KeepAwake.keepAwake'), 'ecranul rămâne aprins cu vitezometrul pornit');
  await p.evaluate(async () => { const src = document.querySelector('script[type=module]').src; (await import(src.replace('app.js', 'nav.js'))).speak('Probă'); });
  ok(await has('TextToSpeech.speak:Probă'), 'vocea folosește motorul Android');
  ok(!(await p.evaluate(() => navigator.serviceWorker.getRegistration())), 'fără service worker');
  ok(!errors.length, 'fără erori ' + errors.join('; '));
  await browser.close(); server.close();
  process.exit(bad ? 1 : 0);
})();
