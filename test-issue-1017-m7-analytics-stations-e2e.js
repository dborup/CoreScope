/**
 * E2E (#1017 M7): the Analytics Hardware and Power cut tabs against a
 * running server with the CI fixture.
 *
 * The fixture has no approved station claims (the CI server runs with
 * antenna claims off) and its observers report no model, so:
 *   - one case uses the REAL GET /api/analytics/stations and checks the
 *     page against it and against GET /api/observers;
 *   - the others answer /api/analytics/stations with Playwright in the
 *     server's shape (StationAnalyticsResponse, cmd/server/station_analytics.go),
 *     the mixed fixture of TestStationAnalytics1017_*. Which nodes are
 *     counted (hidden, blacklisted, stale, unpositioned, unknown and
 *     not-approved ones left out) is pinned on the server by those tests.
 *
 * Asserts:
 *   1. real endpoint: #/analytics?tab=hardware deep link, one request, the
 *      observer total equals the API and /api/observers, the claims section
 *      says there are none;
 *   2. desktop 1440x900 dark: role rows, bar segments whose colour is the
 *      --hw-* variable (a live override repaints), the device table, markup
 *      in a name stays text;
 *   3. deep links: tab=power restores the Power cut tab; tab taps write
 *      tab=hardware / tab=power; another tab drops it; one request serves
 *      both tabs (cached 30 s);
 *   4. a slow answer that lands after the user left the tab is dropped;
 *   5. phone 375x560 light and dark, cold start on Home with real taps:
 *      More → Analytics → Hardware → Power cut, every box inside the screen,
 *      no sideways scroll.
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-issue-1017-m7-analytics-stations-e2e.js
 *   E2E_SHOTS=/some/dir … also writes screenshots for browser validation.
 */
'use strict';
const path = require('path');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOTS = process.env.E2E_SHOTS || '';
const XSS = '<img src=x onerror="window.__xss=1">';
const PK_A = 'a'.repeat(64), PK_B = 'b'.repeat(64);

// The server's answer for the mixed fixture (station_analytics_1017_test.go).
const MIXED = {
  hardware: {
    claims: {
      total: 7,
      byRole: [
        { role: 'repeater', esp: 2, nrf: 2, other: 1, unknown: 0, total: 5 },
        { role: 'room', esp: 0, nrf: 0, other: 1, unknown: 0, total: 1 },
        { role: 'companion', esp: 0, nrf: 0, other: 0, unknown: 1, total: 1 },
      ],
      devices: [
        { key: 'heltec-v3', name: 'Heltec v3', group: 'esp', count: 2 },
        { key: 'rak-4631', name: 'RAK WisBlock / WisMesh (RAK 4631)', group: 'nrf', count: 2 },
        { key: 'other', name: 'Other / not listed ' + XSS, group: 'other', count: 1 },
        { key: 'rpi-pico-w-rp2040', name: 'RPI Pico W (rp2040) + WaveShare SX1262', group: 'other', count: 1 },
      ],
    },
    observers: {
      total: 3,
      byRole: [
        { role: 'repeater', esp: 1, nrf: 0, other: 0, unknown: 0, total: 1 },
        { role: 'unknown', esp: 0, nrf: 1, other: 0, unknown: 1, total: 2 },
      ],
      devices: [
        { key: 'heltec-v3', name: 'Heltec v3', group: 'esp', count: 1 },
        { key: 'seeed-wio-tracker-l1-pro', name: 'Seeed Studio Wio Tracker L1 Pro', group: 'nrf', count: 1 },
      ],
    },
  },
  power: {
    totals: { independent: 2, ridesThrough: 1, batteryOnly: 1, daylightOnly: 1, goesDown: 1, unknown: 1 },
    byRole: [
      { role: 'repeater', independent: 2, ridesThrough: 1, batteryOnly: 0, daylightOnly: 0, goesDown: 1, unknown: 1 },
      { role: 'room', independent: 0, ridesThrough: 0, batteryOnly: 1, daylightOnly: 0, goesDown: 0, unknown: 0 },
      { role: 'companion', independent: 0, ridesThrough: 0, batteryOnly: 0, daylightOnly: 1, goesDown: 0, unknown: 0 },
    ],
    total: 7,
    stations: [
      { pubkey: '1'.repeat(64), name: 'Mains G', role: 'repeater', class: 'independent' },
      { pubkey: PK_A, name: 'Roof A', role: 'repeater', class: 'independent', batteryWh: 33.3, solarW: 20 },
      { pubkey: PK_B, name: 'Hill-B-with-a-rather-long-unbroken-station-name', role: 'repeater', class: 'rides-through', batteryWh: 50 },
      { pubkey: 'd'.repeat(64), name: 'Room D', role: 'room', class: 'battery-only' },
      { pubkey: 'e'.repeat(64), name: 'Comp E', role: 'companion', class: 'daylight-only' },
      { pubkey: 'c'.repeat(64), name: 'Mast C', role: 'repeater', class: 'goes-down' },
      { pubkey: 'f'.repeat(64), name: 'Box F', role: 'repeater', class: 'unknown' },
    ],
    truncated: false,
  },
  generatedAt: '2026-12-03T00:00:00Z',
};

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
const pathOf = (url) => new URL(url).pathname;
const json = (body) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1017 M7 Analytics Hardware and Power cut against ${BASE} ===\n`);

  // o.answer: a routed /api/analytics/stations body (null: the real one);
  // o.delayMs: hold the routed answer back.
  async function newCtx(o) {
    o = o || {};
    const ctx = await browser.newContext({ viewport: o.viewport || { width: 1440, height: 900 }, hasTouch: !!o.touch, isMobile: !!o.touch });
    const rec = { stations: 0 };
    await ctx.route((u) => pathOf(u) === '/api/analytics/stations', async (r) => {
      rec.stations++;
      if (!o.answer) return r.continue();
      if (o.delayMs) await new Promise((res) => setTimeout(res, o.delayMs));
      return r.fulfill(json(o.answer)).catch(() => {});
    });
    await ctx.addInitScript((theme) => {
      try {
        localStorage.setItem('meshcore-theme', theme);
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      } catch (_) {}
      const apply = () => document.documentElement && document.documentElement.setAttribute('data-theme', theme);
      apply();
      document.addEventListener('DOMContentLoaded', apply);
    }, o.theme || 'light');
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    return { ctx, page, rec, errors };
  }
  const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png'), fullPage: true }); };
  const shown = (page, tab) => page.waitForSelector('.st-an[data-st-tab="' + tab + '"]', { state: 'visible', timeout: 15000 });
  const hash = (page) => page.evaluate(() => location.hash);
  // Against the viewport we asked for: on an emulated phone window.innerWidth
  // grows with content that overflows, which would hide the overflow.
  const vw = (page) => page.viewportSize().width;
  const sideways = (page) => page.evaluate((w) => document.scrollingElement.scrollWidth - w, vw(page));
  const outside = (page) => page.evaluate((w) => Array.from(document.querySelectorAll('.st-an .st-an-row, .st-an tr, .st-an-legend li, .st-an-title'))
    .map((e) => [e.className || e.tagName, e.getBoundingClientRect()]).filter(([, b]) => b.left < -0.5 || b.right > w + 0.5)
    .map(([c, b]) => c + ' ' + Math.round(b.left) + '..' + Math.round(b.right)), vw(page));

  // ── 1. The real endpoint ─────────────────────────────────────────────
  await step('real /api/analytics/stations: the hardware deep link shows its observer total and no claims', async () => {
    const api = await (await fetch(BASE + '/api/analytics/stations')).json();
    const obs = await (await fetch(BASE + '/api/observers')).json();
    assert(api.hardware.observers.total === (obs.observers || []).length, 'API observers ' + api.hardware.observers.total + ' vs /api/observers ' + (obs.observers || []).length);
    const { ctx, page, rec, errors } = await newCtx({ theme: 'dark' });
    await page.goto(BASE + '/#/analytics?tab=hardware', { waitUntil: 'domcontentloaded' });
    await shown(page, 'hardware');
    assert(await page.$eval('.tab-btn.active', (b) => b.dataset.tab) === 'hardware', 'the Hardware button is not active');
    const totals = await page.$$eval('.st-an-src', (ss) => ss.map((s) => [s.dataset.src, s.querySelector('.st-an-total').textContent]));
    assert(JSON.stringify(totals) === JSON.stringify([['claims', String(api.hardware.claims.total)], ['observers', String(api.hardware.observers.total)]]), JSON.stringify(totals));
    if (api.hardware.claims.total === 0) assert(await page.$('.st-an-src[data-src="claims"] .st-an-empty'), 'no empty note for claims');
    const roleSum = await page.$$eval('.st-an-src[data-src="observers"] .st-an-n', (ns) => ns.reduce((a, n) => a + Number(n.textContent), 0));
    assert(roleSum === api.hardware.observers.total, 'role rows sum ' + roleSum);
    assert(rec.stations === 1, rec.stations + ' requests');
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  // ── 2. Desktop: rows, colours, devices, text only ─────────────────────
  await step('desktop 1440x900 dark: role rows, bars on the --hw-* variables, devices, markup stays text', async () => {
    const { ctx, page, errors } = await newCtx({ answer: MIXED, theme: 'dark' });
    await page.goto(BASE + '/#/analytics?tab=hardware', { waitUntil: 'domcontentloaded' });
    await shown(page, 'hardware');
    const rows = await page.$$eval('.st-an-src[data-src="claims"] .st-an-row', (rs) => rs.map((r) => [r.dataset.role, r.querySelector('.st-an-role').textContent, r.querySelector('.st-an-n').textContent, r.querySelector('.st-an-counts').textContent]));
    assert(JSON.stringify(rows) === JSON.stringify([
      ['repeater', 'Repeaters', '5', 'ESP32 2 · nRF52 2 · Other 1'],
      ['room', 'Room servers', '1', 'Other 1'],
      ['companion', 'Companions', '1', 'Not given 1'],
    ]), JSON.stringify(rows));
    const obsRows = await page.$$eval('.st-an-src[data-src="observers"] .st-an-row', (rs) => rs.map((r) => r.querySelector('.st-an-role').textContent + '|' + r.querySelector('.st-an-counts').textContent));
    assert(JSON.stringify(obsRows) === JSON.stringify(['Repeaters|ESP32 1', 'Not a known node|nRF52 1 · Model not in the list 1']), JSON.stringify(obsRows));
    const seg = () => page.$eval('.st-an-src[data-src="claims"] .st-an-row[data-role="repeater"] .st-an-seg[data-key="esp"]', (s) => [getComputedStyle(s).backgroundColor, s.style.width]);
    const css = await page.evaluate(() => { const p = document.createElement('i'); p.style.color = 'var(--hw-esp)'; document.body.appendChild(p); const c = getComputedStyle(p).color; p.remove(); return c; });
    let [bg, w] = await seg();
    assert(bg === css && w === '40%', 'esp segment ' + bg + ' ' + w + ' vs --hw-esp ' + css);
    await page.evaluate(() => document.documentElement.style.setProperty('--hw-esp', 'rgb(1, 2, 3)'));
    [bg] = await seg();
    assert(bg === 'rgb(1, 2, 3)', 'a --hw-esp override does not repaint: ' + bg);
    const devs = await page.$$eval('.st-an-src[data-src="claims"] .st-an-devices tbody tr', (rs) => rs.map((r) => Array.from(r.cells).map((c) => c.textContent).join('|')));
    assert(devs[0] === 'Heltec v3|ESP32|2' && devs[1] === 'RAK WisBlock / WisMesh (RAK 4631)|nRF52|2' && devs.length === 4, JSON.stringify(devs));
    assert(devs[2] === 'Other / not listed ' + XSS + '|Other|1', 'markup not shown as text: ' + devs[2]);
    assert(await page.evaluate(() => !window.__xss && !document.querySelector('.st-an img')), 'markup in a name became an element');
    assert(await sideways(page) <= 0, 'sideways scroll');
    await shot(page, 'm7-hardware-desktop-dark');
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  // ── 3. Deep links ────────────────────────────────────────────────────
  await step('deep links: tab=power restores the Power cut tab; taps write tab=; another tab drops it; one request for both', async () => {
    const { ctx, page, rec, errors } = await newCtx({ answer: MIXED });
    await page.goto(BASE + '/#/analytics?tab=power', { waitUntil: 'domcontentloaded' });
    await shown(page, 'power');
    assert(await page.$eval('.tab-btn.active', (b) => b.dataset.tab) === 'power', 'Power cut is not the active tab');
    const legend = await page.$$eval('.st-an-legend li', (ls) => ls.map((l) => l.dataset.key + ':' + l.firstChild.nextSibling.textContent));
    assert(JSON.stringify(legend) === JSON.stringify(['independent:Independent 2', 'rides-through:Rides through 1', 'battery-only:Battery only 1',
      'daylight-only:Daylight only 1', 'goes-down:Goes down 1', 'unknown:Unknown 1']), JSON.stringify(legend));
    const list = await page.$$eval('.st-an-stations tbody tr', (rs) => rs.map((r) => [r.dataset.class, r.querySelector('a').getAttribute('href'), Array.from(r.cells).slice(1).map((c) => c.textContent).join('|')]));
    assert(list.length === 7 && list[1][0] === 'independent' && list[1][1] === '#/nodes/' + 'a'.repeat(64) && list[1][2] === 'Independent|33.3 Wh|20.0 W', JSON.stringify(list[1]));
    assert(list[2][2] === 'Rides through|50.0 Wh|—', JSON.stringify(list[2]));
    assert(/no runtime estimate/.test(await page.$eval('.st-an-intro', (p) => p.textContent)), 'no runtime note');
    await page.click('.tab-btn[data-tab="hardware"]');
    await shown(page, 'hardware');
    assert(/[?&]tab=hardware\b/.test(await hash(page)), 'hash ' + await hash(page));
    await page.click('.tab-btn[data-tab="power"]');
    await shown(page, 'power');
    assert(/[?&]tab=power\b/.test(await hash(page)), 'hash ' + await hash(page));
    assert(rec.stations === 1, rec.stations + ' requests for two tabs inside 30 s');
    await page.click('.tab-btn[data-tab="overview"]');
    await page.waitForFunction(() => !/tab=power/.test(location.hash));
    assert(!(await page.$('.st-an')), 'the power view survives the switch to Overview');
    // A node link goes to the node page.
    await page.click('.tab-btn[data-tab="power"]');
    await shown(page, 'power');
    await page.click('.st-an-stations a[href="#/nodes/' + PK_A + '"]');
    await page.waitForFunction((pk) => location.hash.indexOf('#/nodes/' + pk) === 0, PK_A);
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  // ── 4. A late answer ─────────────────────────────────────────────────
  await step('a slow answer that lands after the user left the tab is dropped', async () => {
    const { ctx, page, errors } = await newCtx({ answer: MIXED, delayMs: 1500 });
    await page.goto(BASE + '/#/analytics', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.tab-btn[data-tab="hardware"]');
    await page.click('.tab-btn[data-tab="hardware"]');
    await page.waitForSelector('.st-an-loading');
    await page.click('.tab-btn[data-tab="topology"]');
    await page.waitForTimeout(2200);
    assert(!(await page.$('.st-an')), 'the hardware view was drawn over another tab');
    assert(await page.$eval('.tab-btn.active', (b) => b.dataset.tab) === 'topology', 'the active tab changed');
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  // ── 5. Phone ─────────────────────────────────────────────────────────
  for (const theme of ['light', 'dark']) {
    await step('phone 375x560 ' + theme + ', cold start on Home, real taps: Hardware then Power cut fit the screen', async () => {
      const { ctx, page, errors } = await newCtx({ answer: MIXED, viewport: { width: 375, height: 560 }, touch: true, theme });
      const tap = (sel, minH) => tapWhenSettled(page, sel, { minHeight: minH });
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-bottom-nav-tab="more"]', { timeout: 15000 });
      await tap('[data-bottom-nav-tab="more"]');
      await tap('[data-bottom-nav-more-route="analytics"]');
      await page.waitForSelector('.tab-btn[data-tab="hardware"]', { state: 'attached', timeout: 15000 });
      await tap('.tab-btn[data-tab="hardware"]', 24);
      await shown(page, 'hardware');
      assert(/[?&]tab=hardware\b/.test(await hash(page)), 'hash ' + await hash(page));
      let out = await outside(page);
      assert(out.length === 0, 'boxes outside the screen: ' + JSON.stringify(out));
      assert(await sideways(page) <= 0, 'sideways scroll on Hardware');
      await shot(page, 'm7-hardware-375-' + theme);
      await tap('.tab-btn[data-tab="power"]', 24);
      await shown(page, 'power');
      assert(/[?&]tab=power\b/.test(await hash(page)), 'hash ' + await hash(page));
      out = await outside(page);
      assert(out.length === 0, 'boxes outside the screen: ' + JSON.stringify(out));
      assert(await sideways(page) <= 0, 'sideways scroll on Power cut');
      await shot(page, 'm7-power-375-' + theme);
      assert(errors.length === 0, errors.join('; '));
      await ctx.close();
    });
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
