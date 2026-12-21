'use strict';

// Test the gate, not a copy of it. All navigation/API traffic is intercepted
// locally; no real CoreScope instance or external services are used.
const assert = require('assert');
const http = require('http');
const { chromium } = require('playwright');
let BASE;
const defer = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

async function main() {
  // Only this one synthetic response uses real HTTP: send headers and part of
  // its JSON now, hold the rest, proving requestfinished (not response) matters.
  const stream = { started: defer(), release: defer() };
  const sockets = new Set();
  const server = http.createServer(async (req, res) => {
    if (req.url !== '/api/stream') { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{"name":'); stream.started.resolve();
    await stream.release.promise;
    res.end('"Body complete"}');
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  BASE = `http://127.0.0.1:${server.address().port}`;
  process.env.BASE_URL = BASE;
  const { prepareRoute, runRoute } = require('./test-a11y-axe-1668');
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined })
    .catch(err => { server.close(); throw err; });
  let passed = 0;
  async function check(name, fn) {
    let timer;
    try {
      await Promise.race([fn(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Probe deadline exceeded: ${name}`)), 15000);
      })]);
      passed++; console.log(`PASS ${name}`);
    } finally { clearTimeout(timer); }
  }
  async function pageFor(html, api) {
    const page = await browser.newPage();
    await page.route('**/*', route => {
      if (new URL(route.request().url()).pathname.startsWith('/api/')) return api(route);
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
    });
    return page;
  }
  const shell = '<html data-theme="dark"><body><main id="app"><h1>Ready</h1></main></body></html>';
  try {
    await check('received headers do not complete readiness before the response body', async () => {
      const page = await pageFor(shell + '<script>fetch("/api/stream").then(r=>r.json()).then(d=>document.querySelector("h1").textContent=d.name)</script>', route => route.continue());
      const headers = page.waitForResponse(res => new URL(res.url()).pathname === '/api/stream');
      let prepared = false;
      const run = prepareRoute(page, '/nodes', 'dark').then(() => { prepared = true; });
      await stream.started.promise; await headers;
      await page.waitForTimeout(1800); // Also exceeds the old fixed 1500ms pause.
      assert.strictEqual(prepared, false, 'headers alone must not permit scanning');
      stream.release.resolve(); await run;
      assert.strictEqual(await page.locator('h1').innerText(), 'Body complete');
      assert.strictEqual(await page.evaluate(() => window.__axeReadyObserver), undefined);
      await page.close();
    });
    await check('a response held after mount prevents scanning until its data renders', async () => {
      const requested = defer(), release = defer();
      const page = await pageFor(shell + '<script>fetch("/api/data").then(r=>r.json()).then(d=>document.querySelector("main").innerHTML="<h1>"+d.name+"</h1>")</script>', async route => {
        requested.resolve(); await release.promise;
        await route.fulfill({ contentType: 'application/json', body: '{"name":"Actual data"}' });
      });
      let scanned = false;
      class Axe {
        constructor() {} withRules() { return this; }
        async analyze() { scanned = true; assert.strictEqual(await page.locator('h1').innerText(), 'Actual data'); return { violations: [] }; }
      }
      const run = runRoute(page, '/nodes', 'dark', ['image-alt'], Axe);
      await requested.promise;
      // The page can be inspected while its API is blocked; readiness must
      // remain pending even though a valid heading and route already exist.
      await page.locator('h1').waitFor();
      // Deliberately exceed the 450ms readiness quiet window while the
      // response is held. Removing pending-request tracking must fail here.
      await page.waitForTimeout(600);
      assert.strictEqual(scanned, false);
      release.resolve(); await run;
      assert.strictEqual(scanned, true);
      assert.strictEqual(page.listenerCount('requestfinished'), 0);
      await page.close();
    });
    await check('loading UI survives network completion until real content mounts', async () => {
      const page = await pageFor(shell.replace('<h1>Ready</h1>', '<div>Loading…</div>'), () => {});
      let prepared = false;
      const run = prepareRoute(page, '/nodes', 'dark').then(() => { prepared = true; });
      await page.locator('main').waitFor();
      await page.waitForTimeout(600); // Regression probe, not production readiness.
      assert.strictEqual(prepared, false, 'loading placeholder must not be scanned');
      await page.evaluate(() => { document.querySelector('main').innerHTML = '<h1>Loaded</h1>'; });
      await run; await page.close();
    });
    for (const [name, html, route] of [
      ['empty mount', '<main id="app"></main>', '/nodes'],
      ['missing main', '<div>Only the shell</div>', '/nodes'],
      ['wrong analytics tab', '<main id="app"><button class="tab-btn active" data-tab="overview">Wrong</button></main>', '/analytics?tab=rf'],
      ['perpetual loading', '<main id="app"><div>Loading…</div></main>', '/nodes'],
      ['analytics retry placeholder', '<main id="app"><div role="status">Analytics are still loading on the server after a restart.<div>Retrying in 5s.</div></div></main>', '/nodes'],
      ['distance index placeholder', '<main id="app"><div id="distanceBuilding" role="status">Building the distance index…<div>Retrying in 5s.</div></div></main>', '/nodes'],
    ]) await check(`${name} fails closed`, async () => {
      const page = await pageFor(html, () => {});
      await assert.rejects(prepareRoute(page, route, 'dark', 600), /render readiness timed out/);
      assert.strictEqual(page.listenerCount('requestfinished'), 0);
      await page.close();
    });
    for (const networkError of [false, true]) await check(networkError ? 'failed API cannot produce a clean scan' : 'HTTP 503 cannot produce a clean scan', async () => {
      const page = await pageFor(shell + '<script>fetch("/api/data").catch(()=>{})</script>', route => networkError
        ? route.abort('failed') : route.fulfill({ status: 503, body: '{}' }));
      await assert.rejects(prepareRoute(page, '/nodes', 'dark', 2000), /API readiness failed/);
      assert.strictEqual(page.listenerCount('requestfailed'), 0);
      assert.strictEqual(await page.evaluate(() => window.__axeReadyObserver), undefined);
      await page.close();
    });
    await check('an open WebSocket does not block readiness', async () => {
      const page = await pageFor(shell + '<script>window.socket = new WebSocket("' + BASE.replace(/^http/, 'ws') + '/ws")</script>', () => {});
      await page.routeWebSocket('**/ws', () => {});
      await prepareRoute(page, '/nodes', 'dark', 2000);
      assert.strictEqual(await page.evaluate(() => socket.readyState), 1);
      await page.close();
    });
    await check('a paint-triggered API request is rechecked before scanning', async () => {
      const requested = defer(), release = defer();
      const html = shell + '<script>const nativeRAF=requestAnimationFrame;let frames=0;window.requestAnimationFrame=fn=>nativeRAF(t=>{if(++frames===2)fetch("/api/paint").then(r=>r.json()).then(()=>document.querySelector("h1").textContent="Painted data");fn(t)})</script>';
      const page = await pageFor(html, async route => { requested.resolve(); await release.promise; await route.fulfill({ contentType: 'application/json', body: '{}' }); });
      let prepared = false;
      const run = prepareRoute(page, '/nodes', 'dark').then(() => { prepared = true; });
      await requested.promise;
      await page.waitForTimeout(600);
      assert.strictEqual(prepared, false);
      release.resolve(); await run;
      assert.strictEqual(await page.locator('h1').innerText(), 'Painted data');
      await page.close();
    });
    await check('a debounced theme-refresh re-render finishes before scanning', async () => {
      // app.js: theme-changed starts a 300 ms timer; its theme-refresh then
      // re-renders the page. Nothing mutates or loads in between.
      const page = await pageFor(shell + '<script>setTimeout(()=>{document.querySelector("h1").textContent="Refreshed"},300)</script>', () => {});
      await prepareRoute(page, '/nodes', 'dark', 5000);
      assert.strictEqual(await page.locator('h1').innerText(), 'Refreshed');
      await page.close();
    });
    await check('theme is corrected before scanning and axe errors propagate', async () => {
      const page = await pageFor(shell, () => {});
      class Axe {
        withRules() { return this; }
        async analyze() {
          assert.strictEqual(await page.getAttribute('html', 'data-theme'), 'light');
          throw new Error('injected axe failure');
        }
      }
      await assert.rejects(runRoute(page, '/nodes', 'light', ['image-alt'], Axe), /injected axe failure/);
      await page.close();
    });
    await check('stalled animation frames fail within the readiness budget', async () => {
      const page = await pageFor(shell + '<script>window.requestAnimationFrame=()=>0</script>', () => {});
      await assert.rejects(prepareRoute(page, '/nodes', 'dark', 2000), /paint readiness timed out/);
      assert.strictEqual(page.listenerCount('requestfinished'), 0);
      assert.strictEqual(await page.evaluate(() => window.__axeReadyObserver), undefined);
      await page.close();
    });
  } finally {
    stream.release.resolve();
    await browser.close();
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  }
  console.log(`PASS axe readiness: ${passed} checks`);
}
main().catch(err => { console.error(err); process.exitCode = 1; });
