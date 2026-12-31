#!/usr/bin/env node
/* Issue #2023 — the Map's controls work while /api/config/map is still held.
 *
 * init() used to await /api/config/map before it made the map and bound the
 * controls panel, so on a slow server the gear button, the byte-size and the
 * status buttons were drawn but did nothing. The request is held by the test,
 * so every check runs while it is still open, with no fixed wait. Then the
 * answer is let through and the test checks what the visitor did still holds.
 *
 *   A. Config held: the map exists, the gear button opens/closes the panel and
 *      the byte-size and status buttons filter; all still holds once the
 *      answer is in.
 *   B. Untouched map: the configured centre and zoom are applied when the
 *      late answer comes, and are not stored as the visitor's own view.
 *   C. A visitor who moved the map keeps their view when the answer comes.
 *   D. A prompt answer: the map starts at the configured view, no jump.
 *
 * Runs at 1280x800 and at 375x560 with touch.
 * Run: BASE_URL=http://localhost:13581 node test-issue-2023-map-controls-before-config-e2e.js
 */
'use strict';

const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SELF = 'test-issue-2023-map-controls-before-config-e2e.js';
const CFG = { center: [55.5, 10.5], zoom: 8 };

let passes = 0, failures = 0;
async function step(name, fn) {
  try { await fn(); passes++; console.log('  PASS: ' + name); }
  catch (e) { failures++; console.error('  FAIL: ' + name + ' — ' + e.message.split('\n')[0]); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const isMapCfg = (u) => new URL(u).pathname === '/api/config/map';

// mode 'hold': every /api/config/map request waits for release(); 'pass': answered at once.
async function stubConfig(page, mode) {
  const held = [];
  let open = mode === 'pass';
  const body = JSON.stringify(CFG);
  await page.route(isMapCfg, (route) => {
    if (open) return route.fulfill({ status: 200, contentType: 'application/json', body });
    held.push(route);
  });
  return {
    held,
    async release() {
      open = true;
      for (const r of held.splice(0)) await r.fulfill({ status: 200, contentType: 'application/json', body }).catch(() => {});
    },
  };
}

async function press(page, touch, selector) {
  const loc = page.locator(selector).first();
  if (touch) await loc.tap(); else await loc.click();
}

async function open(browser, vp, mode) {
  const touch = !!vp.hasTouch;
  const ctx = await browser.newContext({ viewport: vp.viewport, hasTouch: touch, isMobile: touch });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(() => {
    if (sessionStorage.getItem('t2023-seeded')) return;
    sessionStorage.setItem('t2023-seeded', '1');
    localStorage.clear();
  });
  const gate = await stubConfig(page, mode);
  await page.goto(`${BASE}/#/map`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#mapControlsToggle');
  return { ctx, page, gate, touch, errors };
}

const center = (page) => page.evaluate(() => {
  const m = window.__mc_map;
  if (!m) return null;
  const c = m.getCenter();
  return { lat: c.lat, lng: c.lng, zoom: m.getZoom() };
});
const near = (c, lat, lng, zoom) => c && Math.abs(c.lat - lat) < 0.05 && Math.abs(c.lng - lng) < 0.05 && c.zoom === zoom;

async function scenarioHeld(browser, vp) {
  console.log(`\n── ${vp.name}: config held`);
  const { ctx, page, gate, touch, errors } = await open(browser, vp, 'hold');
  await step(`${vp.name} A: the map is drawn while the config is held`, async () => {
    await page.waitForFunction(() => !!window.__mc_map, null, { timeout: 5000 });
    assert(gate.held.length >= 1, 'config request should still be held');
  });
  const expanded = () => page.getAttribute('#mapControlsToggle', 'aria-expanded');
  await step(`${vp.name} A: the gear button opens and closes the panel while the config is held`, async () => {
    const start = await expanded();
    await press(page, touch, '#mapControlsToggle');
    const after = await expanded();
    assert(after !== start, `aria-expanded ${start} -> ${after} after a ${touch ? 'tap' : 'click'}`);
    await press(page, touch, '#mapControlsToggle');
    assert((await expanded()) === start, 'second press did not return the panel');
    if (start === 'false') await press(page, touch, '#mapControlsToggle'); // leave it open for the next steps
    assert((await expanded()) === 'true', 'panel should be open for the next steps');
  });
  await step(`${vp.name} A: byte-size and status buttons work while the config is held`, async () => {
    // On a phone the panel is an accordion: open the section a button is in.
    const inSection = async (sel) => {
      const legend = page.locator('fieldset.mc-section', { has: page.locator(sel) }).locator('legend.mc-label').first();
      if ((await legend.getAttribute('aria-expanded')) === 'false') await press(page, touch, 'fieldset.mc-section:has(' + sel + ') > legend.mc-label');
    };
    await inSection('#mcByteFilter');
    await press(page, touch, '#mcByteFilter .btn[data-byte="2"]');
    await inSection('#mcStatusFilter');
    await press(page, touch, '#mcStatusFilter .btn[data-status="active"]');
    const s = await page.evaluate(() => ({
      byte: document.querySelector('#mcByteFilter .btn.active')?.dataset.byte,
      status: document.querySelector('#mcStatusFilter .btn.active')?.dataset.status,
      savedByte: localStorage.getItem('meshcore-map-byte-filter'),
    }));
    assert(s.byte === '2' && s.status === 'active' && s.savedByte === '2', JSON.stringify(s));
  });
  await step(`${vp.name} B: the late answer centres an untouched map and keeps what the visitor did`, async () => {
    await gate.release();
    await page.waitForFunction((c) => {
      const m = window.__mc_map; if (!m) return false;
      const p = m.getCenter();
      return Math.abs(p.lat - c[0]) < 0.05 && Math.abs(p.lng - c[1]) < 0.05;
    }, CFG.center, { timeout: 5000 });
    const c = await center(page);
    assert(near(c, CFG.center[0], CFG.center[1], CFG.zoom), 'centre ' + JSON.stringify(c));
    const s = await page.evaluate(() => ({
      byte: document.querySelector('#mcByteFilter .btn.active')?.dataset.byte,
      status: document.querySelector('#mcStatusFilter .btn.active')?.dataset.status,
      open: document.getElementById('mapControlsToggle').getAttribute('aria-expanded'),
      savedView: localStorage.getItem('map-view'),
    }));
    assert(s.byte === '2' && s.status === 'active' && s.open === 'true', JSON.stringify(s));
    assert(s.savedView === null, 'the configured view must not be stored as the visitor\'s own: ' + s.savedView);
  });
  await step(`${vp.name}: no page errors`, async () => { assert(!errors.length, errors.join(' | ')); });
  await ctx.close();
}

async function scenarioMoved(browser, vp) {
  console.log(`\n── ${vp.name}: visitor moves the map before the config answers`);
  const { ctx, page, gate } = await open(browser, vp, 'hold');
  await page.waitForFunction(() => !!window.__mc_map, null, { timeout: 5000 });
  await step(`${vp.name} C: a late answer does not move a map the visitor moved`, async () => {
    const box = await page.locator('#leaflet-map').boundingBox();
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    await page.mouse.move(x, y); await page.mouse.down();
    await page.mouse.move(x - 80, y - 40, { steps: 6 }); await page.mouse.up();
    await page.waitForTimeout(300);
    const before = await center(page);
    await gate.release();
    await page.waitForTimeout(800);
    const after = await center(page);
    assert(before && after && Math.abs(before.lat - after.lat) < 1e-6 && Math.abs(before.lng - after.lng) < 1e-6 && before.zoom === after.zoom,
      `view moved ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
    assert(!near(after, CFG.center[0], CFG.center[1], CFG.zoom), 'view jumped to the configured one');
  });
  await ctx.close();
}

async function scenarioPrompt(browser, vp) {
  console.log(`\n── ${vp.name}: config answered at once`);
  const { ctx, page } = await open(browser, vp, 'pass');
  await step(`${vp.name} D: the first view is the configured one`, async () => {
    await page.waitForFunction(() => !!window.__mc_map, null, { timeout: 5000 });
    const c = await center(page);
    assert(near(c, CFG.center[0], CFG.center[1], CFG.zoom), 'centre ' + JSON.stringify(c));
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
  console.log(`=== #2023 Map controls before the map config, against ${BASE} ===`);
  const vps = [
    { name: '1280x800', viewport: { width: 1280, height: 800 } },
    { name: '375x560 touch', viewport: { width: 375, height: 560 }, hasTouch: true },
  ];
  try {
    for (const vp of vps) {
      await scenarioHeld(browser, vp);
      await scenarioMoved(browser, vp);
      await scenarioPrompt(browser, vp);
    }
  } catch (e) {
    failures++;
    console.error('  FAIL: ' + e.message.split('\n')[0]);
  } finally {
    await browser.close();
  }
  console.log(`\n${SELF}: ${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
})();
