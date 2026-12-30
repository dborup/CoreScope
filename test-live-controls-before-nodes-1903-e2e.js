#!/usr/bin/env node
/* Issue #1903 — Live's controls work while the node list is still loading.
 *
 * The node list request (/api/nodes) is held by the test, so every check
 * runs while init() is still waiting for it, with no fixed wait. Then the
 * request is let through and the test checks that what the visitor did
 * still holds once the nodes are in.
 *
 *   A. Saved state is applied before the nodes arrive: a hidden legend
 *      (desktop), an open controls panel (phone).
 *   B. Fullscreen button, F key, settings button and node filter work
 *      while the nodes load; on the desktop also the legend button, the
 *      feed's hide and corner buttons (a phone hides legend and feed).
 *      All of it still holds once the nodes are in.
 *   C. A node reload started while the first one is still loading wins:
 *      the first one's late answer adds no markers.
 *   D. Leaving Live while it loads leaves no window/document listener
 *      behind, also once the held request is answered; also with every
 *      other API answer 600 ms late, so the region list arrives after
 *      the page was left (review F2).
 *   E. A region change during the first load: init() waits for the newer
 *      load, so the heat map (on by default) is drawn once its nodes are
 *      in, also when the first, superseded load answers first (review F1).
 *      1280x800 (click "Only SJC") and 375x560 touch (untick MRY).
 *
 * Runs at 1280x800 and at 375x560 with touch.
 * Run: BASE_URL=http://localhost:13581 node test-live-controls-before-nodes-1903-e2e.js
 */
'use strict';

const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SELF = 'test-live-controls-before-nodes-1903-e2e.js';

let passes = 0, failures = 0;
async function step(name, fn) {
  try { await fn(); passes++; console.log('  PASS: ' + name); }
  catch (e) { failures++; console.error('  FAIL: ' + name + ' — ' + e.message.split('\n')[0]); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const isNodeList = (u) => new URL(u).pathname === '/api/nodes';

// Holds every /api/nodes request until release(); after that they pass.
async function holdNodes(page) {
  const held = [];
  let waiters = [];
  let open = false;
  await page.route(isNodeList, (route) => {
    if (open) return route.continue();
    held.push(route);
    waiters.splice(0).forEach((w) => w());
  });
  return {
    held,
    waitHeld: (n) => waitFor(() => held.length >= n, (r) => waiters.push(r), `${n} held node request(s)`),
    async release() {
      open = true;
      for (const r of held.splice(0)) await r.continue().catch(() => {});
    },
  };
}

// Resolves once ok() holds; arm(fn) calls fn on each change. Fails after 15 s.
async function waitFor(ok, arm, what) {
  const deadline = Date.now() + 15000;
  while (!ok()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for ' + what);
    await Promise.race([new Promise((r) => arm(r)), new Promise((r) => setTimeout(r, 500))]);
  }
}

// A click for the desktop, a tap for the touch phone.
async function press(page, touch, selector) {
  const loc = page.locator(selector).first();
  if (touch) await loc.tap(); else await loc.click();
}

async function scenario(browser, vp) {
  const touch = !!vp.hasTouch;
  const ctx = await browser.newContext({ viewport: vp.viewport, hasTouch: touch, isMobile: touch });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror', (e) => console.error('  [pageerror] ' + e.message));
  await page.addInitScript(() => {
    if (sessionStorage.getItem('t1903-seeded')) return;
    sessionStorage.setItem('t1903-seeded', '1');
    localStorage.clear();
    localStorage.setItem('live-legend-hidden', 'true');
    if (matchMedia('(max-width: 640px)').matches) localStorage.setItem('live-controls-expanded', 'true');
  });
  const gate = await holdNodes(page);
  console.log(`\n── ${vp.name}`);

  await page.goto(`${BASE}/#/live`, { waitUntil: 'domcontentloaded' });
  await gate.waitHeld(1);
  await page.waitForSelector('#liveFullscreenToggle');

  await step(`${vp.name} A: saved state is applied while the nodes load`, async () => {
    assert(gate.held.length >= 1, 'node list should still be held');
    const s = await page.evaluate(() => ({
      legendHidden: document.getElementById('liveLegend').classList.contains('hidden'),
      controls: document.getElementById('liveControls').classList.contains('is-expanded'),
    }));
    assert(s.legendHidden, '#liveLegend should carry .hidden from live-legend-hidden=true');
    if (touch) assert(s.controls, '#liveControls should be open from live-controls-expanded=true');
  });

  await step(`${vp.name} B: fullscreen button and F key work while the nodes load`, async () => {
    await press(page, touch, '#liveFullscreenToggle');
    assert(await page.evaluate(() => document.body.classList.contains('live-fullscreen')), 'button did not enter fullscreen');
    await page.keyboard.press('Escape');
    assert(!(await page.evaluate(() => document.body.classList.contains('live-fullscreen'))), 'Escape did not leave fullscreen');
    await page.keyboard.press('f');
    assert(await page.evaluate(() => document.body.classList.contains('live-fullscreen')), 'F did not enter fullscreen');
    await press(page, touch, '#liveFullscreenToggle');
    assert(!(await page.evaluate(() => document.body.classList.contains('live-fullscreen'))), 'button did not leave fullscreen');
  });

  if (!touch) await step(`${vp.name} B: legend button shows the legend while the nodes load`, async () => {
    await press(page, touch, '#legendToggleBtn');
    const s = await page.evaluate(() => ({
      hidden: document.getElementById('liveLegend').classList.contains('hidden'),
      saved: localStorage.getItem('live-legend-hidden'),
    }));
    assert(!s.hidden && s.saved === 'false', `legend hidden=${s.hidden} saved=${s.saved}`);
  });

  await step(`${vp.name} B: settings button opens the controls while the nodes load`, async () => {
    const isOpen = () => page.evaluate(() => document.getElementById('liveControls').classList.contains('is-expanded'));
    if (touch) { // open from the saved state: close it first
      await press(page, touch, '#liveControlsToggle');
      assert(!(await isOpen()), '#liveControls did not close');
    }
    await press(page, touch, '#liveControlsToggle');
    assert(await page.evaluate(() => document.getElementById('liveControls').classList.contains('is-expanded')),
      '#liveControls not expanded');
  });

  await step(`${vp.name} B: node filter applies while the nodes load`, async () => {
    await page.fill('#liveNodeFilterInput', 'zz1903');
    await page.waitForFunction(() => localStorage.getItem('live-node-filter') === 'zz1903');
  });

  if (!touch) {
    await step(`${vp.name} B: corner button moves the feed while the nodes load`, async () => {
      const before = await page.evaluate(() => document.getElementById('liveFeed').getAttribute('data-position'));
      await press(page, touch, '#liveFeed .panel-corner-btn');
      const after = await page.evaluate(() => document.getElementById('liveFeed').getAttribute('data-position'));
      assert(after && after !== before, `data-position ${before} -> ${after}`);
    });

    await step(`${vp.name} B: feed hide button works while the nodes load`, async () => {
      await press(page, touch, '#feedHideBtn');
      assert(await page.evaluate(() => document.getElementById('liveFeed').classList.contains('hidden')), 'feed not hidden');
    });
  }

  // Let the node list through and wait until init() has drawn it.
  const loaded = page.waitForResponse((r) => isNodeList(r.url()));
  await gate.release();
  await loaded;
  await page.waitForFunction(() => Number(document.getElementById('liveNodeCount').textContent) > 0);

  await step(`${vp.name} B: everything the visitor did still holds once the nodes are in`, async () => {
    const s = await page.evaluate(() => ({
      legendHidden: document.getElementById('liveLegend').classList.contains('hidden'),
      controls: document.getElementById('liveControls').classList.contains('is-expanded'),
      feedHidden: document.getElementById('liveFeed').classList.contains('hidden'),
      filter: document.getElementById('liveNodeFilterInput').value,
      fullscreen: document.body.classList.contains('live-fullscreen'),
    }));
    const want = touch
      ? { legendHidden: true, controls: true, feedHidden: false, filter: 'zz1903', fullscreen: false }
      : { legendHidden: false, controls: true, feedHidden: true, filter: 'zz1903', fullscreen: false };
    assert(JSON.stringify(s) === JSON.stringify(want), 'got ' + JSON.stringify(s) + ', want ' + JSON.stringify(want));
  });

  await ctx.close();
}

// C: with a saved region, the first load asks for that region's nodes; the
// "Show all nodes" box then reloads them without it while the first waits.
// (A reload with the same URL would share the first one's request.)
async function supersede(browser) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  await page.addInitScript(() => {
    try {
      localStorage.clear();
      localStorage.setItem('live-controls-expanded', 'true');
      localStorage.setItem('meshcore-region-filter', '["SJC"]');
    } catch (_) {}
  });
  const held = [];
  let waiters = [];
  await page.route(isNodeList, (route) => { held.push(route); waiters.splice(0).forEach((w) => w()); });
  const waitHeld = (n) => waitFor(() => held.length >= n, (r) => waiters.push(r), `${n} held node request(s)`);
  console.log('\n── 1280x800 reload while loading');

  await page.goto(`${BASE}/#/live`, { waitUntil: 'domcontentloaded' });
  await waitHeld(1);
  await step('C: a second node load started during the first one wins', async () => {
    await page.click('#liveShowAllRegionNodes');
    await waitHeld(2);
    assert(/region=SJC/.test(held[0].request().url()) && !/region=/.test(held[1].request().url()),
      'want a region load, then one without: ' + held.map((r) => r.request().url()).join(' , '));
    const real = await held[1].fetch();
    const all = await real.json();
    const geo = (all.nodes || []).filter((n) => n.lat != null && n.lon != null && !(n.lat === 0 && n.lon === 0));
    assert(geo.length >= 2, `fixture needs 2 placed nodes, has ${geo.length}`);
    const one = Object.assign({}, all, { nodes: [geo[0]], total: 1 });
    await held[1].fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(one) });
    await page.waitForFunction(() => document.getElementById('liveNodeCount').textContent === '1');
    // The first load's answer comes last; it must not add its nodes.
    const late = page.waitForResponse((r) => isNodeList(r.url()));
    await held[0].fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(all) });
    await late;
    // Its continuation runs in the same task as the response; two frames
    // later any marker it would add is in the count.
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const count = await page.evaluate(() => document.getElementById('liveNodeCount').textContent);
    assert(count === '1', `the superseded load drew its nodes too: count ${count}`);
  });
  await ctx.close();
}

// D: leave Live while the nodes are held; nothing of the mount stays bound.
async function leaveWhileLoading(browser, delayMs) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  await page.addInitScript(() => { try { localStorage.clear(); } catch (_) {} });
  if (delayMs) await delayApi(page, delayMs);
  const gate = await holdNodes(page);
  const cdp = await ctx.newCDPSession(page);
  async function listenerCount() {
    let total = 0;
    for (const expr of ['window', 'document']) {
      const { result } = await cdp.send('Runtime.evaluate', { expression: expr });
      const { listeners } = await cdp.send('DOMDebugger.getEventListeners', { objectId: result.objectId });
      total += listeners.length;
    }
    return total;
  }
  const label = delayMs ? ` (API +${delayMs} ms)` : '';
  console.log('\n── 1280x800 leave while loading' + label);

  await page.goto(`${BASE}/#/tools`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelector('#app') && document.querySelector('#app').children.length > 0);
  const baseline = await listenerCount();
  await page.evaluate(() => { location.hash = '#/live'; });
  await gate.waitHeld(1);
  await page.waitForSelector('#liveFullscreenToggle');
  await page.evaluate(() => { location.hash = '#/tools'; });
  await page.waitForFunction(() => !document.querySelector('.live-page'));

  await step('D: leaving while the nodes load leaves no listener behind' + label, async () => {
    const loaded = page.waitForResponse((r) => isNodeList(r.url()));
    await gate.release();
    await loaded;
    // Every delayed request the mount started has answered too.
    if (delayMs) await page.waitForTimeout(delayMs * 3);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const s = await page.evaluate(() => ({ mql: window.__liveMQLBindCount, page: !!document.querySelector('.live-page') }));
    const after = await listenerCount();
    assert(!s.page, 'a .live-page came back');
    assert(!s.mql, `__liveMQLBindCount ${s.mql}, want 0`);
    assert(after <= baseline, `window+document listeners ${baseline} before Live, ${after} after leaving it`);
  });
  await ctx.close();
}

// Every /api/* answer comes delayMs late, as on a slow server. Routes
// added later (holdNodes) are asked first.
async function delayApi(page, delayMs) {
  await page.route((u) => new URL(u).pathname.startsWith('/api/'), (route) => {
    setTimeout(() => route.fallback().catch(() => {}), delayMs);
  });
}

// E: the heat map after a region change during the first node load. The
// first load (all regions) is held; the change starts a second one, also
// held. The first answers first, then the second.
async function regionChangeWhileLoading(browser, vp) {
  const touch = !!vp.hasTouch;
  const ctx = await browser.newContext({ viewport: vp.viewport, hasTouch: touch, isMobile: touch });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(() => {
    if (sessionStorage.getItem('t1903e-seeded')) return;
    sessionStorage.setItem('t1903e-seeded', '1');
    localStorage.clear();
    localStorage.setItem('live-controls-expanded', 'true');
  });
  const held = [];
  let waiters = [];
  await page.route(isNodeList, (route) => { held.push(route); waiters.splice(0).forEach((w) => w()); });
  const waitHeld = (n) => waitFor(() => held.length >= n, (r) => waiters.push(r), `${n} held node request(s)`);
  console.log(`\n── ${vp.name} region change while loading`);

  await page.goto(`${BASE}/#/live`, { waitUntil: 'domcontentloaded' });
  await waitHeld(1);
  await step(`${vp.name} E: heat map drawn after a region change during the first load`, async () => {
    await page.waitForSelector('#liveRegionFilter .region-dropdown-trigger');
    await press(page, touch, '#liveRegionFilter .region-dropdown-trigger');
    if (touch) await press(page, touch, '#liveRegionFilter input[data-region="MRY"]');
    else await press(page, touch, '#liveRegionFilter [data-region-only="SJC"]');
    await waitHeld(2);
    assert(!/region=/.test(held[0].request().url()) && /region=/.test(held[1].request().url()),
      'want a load without region, then one with: ' + held.map((r) => r.request().url()).join(' , '));
    // The superseded load answers first: init() must not go on yet.
    const first = page.waitForResponse((r) => r.request() === held[0].request());
    await held[0].continue();
    await first;
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const early = await page.evaluate(() => ({
      nodes: document.getElementById('liveNodeCount').textContent,
      heat: document.querySelectorAll('canvas.leaflet-heatmap-layer').length,
    }));
    assert(early.heat === 0, 'heat layer before the newer load answered: ' + JSON.stringify(early));
    await held[1].continue();
    await page.waitForFunction(() => Number(document.getElementById('liveNodeCount').textContent) > 0);
    await page.waitForFunction(() => document.querySelectorAll('canvas.leaflet-heatmap-layer').length === 1, null, { timeout: 5000 })
      .catch(() => {});
    const s = await page.evaluate(() => ({
      nodes: Number(document.getElementById('liveNodeCount').textContent),
      heatOn: document.getElementById('liveHeatToggle') ? document.getElementById('liveHeatToggle').checked : null,
      heat: document.querySelectorAll('canvas.leaflet-heatmap-layer').length,
    }));
    assert(s.heatOn === true, 'Heat should be on by default: ' + JSON.stringify(s));
    assert(s.heat === 1, 'want 1 heat canvas once the newer load drew its nodes: ' + JSON.stringify(s));
    assert(!errors.length, 'page errors: ' + errors.join(' | '));
  });
  await ctx.close();
}

(async () => {
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    });
  } catch (err) {
    if (process.env.CHROMIUM_REQUIRE === '1') {
      console.error(`${SELF}: FAIL — Chromium required but unavailable: ${err.message}`);
      process.exit(1);
    }
    console.log(`${SELF}: SKIP (Chromium unavailable: ${err.message.split('\n')[0]})`);
    process.exit(0);
  }
  console.log(`=== #1903 Live controls before the node list, against ${BASE} ===`);
  try {
    await scenario(browser, { name: '1280x800', viewport: { width: 1280, height: 800 } });
    await scenario(browser, { name: '375x560 touch', viewport: { width: 375, height: 560 }, hasTouch: true });
    await supersede(browser);
    await leaveWhileLoading(browser);
    await leaveWhileLoading(browser, 600);
    await regionChangeWhileLoading(browser, { name: '1280x800', viewport: { width: 1280, height: 800 } });
    await regionChangeWhileLoading(browser, { name: '375x560 touch', viewport: { width: 375, height: 560 }, hasTouch: true });
  } catch (e) {
    failures++;
    console.error('  FAIL: ' + e.message.split('\n')[0]);
  } finally {
    await browser.close();
  }
  console.log(`\n${SELF}: ${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
})();
