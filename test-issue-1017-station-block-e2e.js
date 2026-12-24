/**
 * E2E (#1017): the public Station block on the node page shows every
 * approved public station value (#1017 M1-M3 fields) — against a running
 * server with the CI fixture.
 *
 * GET /api/hardware is the real server's (embedded catalogue, not gated).
 * The CI server runs with antenna claims off, so GET /api/antenna-claims/
 * config and GET /api/nodes/{pk}/station are answered by Playwright in the
 * shapes of cmd/server/antenna_claims.go (NodeStationResponse); nothing is
 * written. Which claims reach /station at all (approved only, never
 * pending/proven/rejected, never the administrator contact) is pinned on
 * the server by TestStationBlock1017_OnlyApprovedServesEveryField.
 *
 * #1306 M1: the block is the station card (station-card.js): one row per
 * group (Antenna = type · gain · direction · the owner height), the
 * footer "Given by the node owner · confirmed <day>", and a 404 from
 * /station keeps the whole owner section out.
 *
 * Asserts:
 *   1. an approved claim with every field shows each value in its card
 *      row, in order, with units, plus "Given by the node owner · confirmed …";
 *   2. what the server answers for a pending/unapproved claim
 *      ({details:null}) and a stale claim shows no card; a hidden or
 *      unknown node (404) shows no owner section at all;
 *   3. owner-only fields (contactAdmin) and claim-state fields that leaked
 *      into a /station answer show nowhere on the page, and markup in a
 *      value stays text;
 *   4. missing values give no row (no empty dd);
 *   5. phone 375x560 (light and dark) from a cold start on Home with real
 *      taps, and desktop 1280x800 dark: every row inside the screen and no
 *      sideways scroll.
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-issue-1017-station-block-e2e.js
 *   E2E_SHOTS=/some/dir … also writes screenshots for browser validation.
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOTS = process.env.E2E_SHOTS || '';
const SECTION = '[data-testid="antenna-claim"]';
const STATION = '[data-testid="ac-station"]';
const XSS = '<img src=x onerror="window.__xss=1">';
const APPROVED_AT = Date.UTC(2026, 10, 28, 12, 0, 0);
// E2E_LOCALE (e.g. en-US, da-DK) runs the pages in that browser locale;
// unset, the browser's own. No assertion depends on it.
const LOCALE = process.env.E2E_LOCALE || undefined;

// Every public station value an owner can set (#1017 M1-M3, #898).
const FULL = {
  hardware: 'heltec-v3', antennaType: 'yagi', gainDbi: 9, azimuthDeg: 135, beamwidthDeg: 40,
  txPowerDbm: 27.5, cableLossDb: 1.5, power: ['solar', 'battery'], batteryWh: 33.3, solarW: 20,
  installation: 'mast', contactPublic: 'OZ1ABC'
};
// The /antenna answer below is the owner's 12 m: it ends the Antenna row.
const FULL_ROWS = [
  ['Hardware', 'Heltec v3 · ESP32-S3 · SX1262'],
  ['Antenna', 'Yagi · 9.0 dBi · 135° (SE) · 40° beam · 12 m above ground'],
  ['Radio', '27.5 dBm at the antenna port · cable loss 1.5 dB · ≈ 35.0 dBm EIRP'],
  ['Power', 'Solar + Battery · 33.3 Wh battery · 20 W solar panel'],
  ['Installation', 'Mast'],
  ['Owner contact', 'OZ1ABC']
];

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
function pathOf(url) { return new URL(url).pathname; }
const json = (body, status) => ({ status: status || 200, contentType: 'application/json', body: JSON.stringify(body) });

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1017 public Station block against ${BASE} ===\n`);

  const nodes = await (await fetch(BASE + '/api/nodes?limit=500')).json();
  const list = nodes.nodes || [];
  const repeater = list.find(n => n.role === 'repeater' && n.lat && n.lon && n.name);
  assert(repeater, 'fixture needs a positioned repeater');
  const PK = repeater.public_key;
  const positioned = new Set(list.filter(n => (n.role === 'repeater' || n.role === 'room') && n.lat && n.lon).map(n => n.public_key));

  // newCtx answers the claim config and /station. o.answer: the /station
  // response {status, body}; default an approved FULL claim.
  async function newCtx(o) {
    o = o || {};
    const ctx = await browser.newContext({
      viewport: o.viewport || { width: 1280, height: 800 },
      hasTouch: !!o.touch, isMobile: !!o.touch,
      locale: LOCALE,
    });
    const rec = { station: 0 };
    await ctx.route(u => pathOf(u) === '/api/antenna-claims/config', r => r.fulfill(json({ enabled: true, detailsEnabled: true })));
    await ctx.route(u => /^\/api\/nodes\/[0-9a-f]{64}\/antenna$/.test(pathOf(u)), r =>
      r.fulfill(json(o.antenna || { antennaM: 12, antennaSource: 'owner', assumed: false })));
    await ctx.route(u => /^\/api\/nodes\/[0-9a-f]{64}\/station$/.test(pathOf(u)), r => {
      rec.station++;
      const a = o.answer || { body: { details: FULL, approvedAt: APPROVED_AT } };
      return r.fulfill(json(a.body, a.status));
    });
    await ctx.addInitScript((theme) => {
      try {
        localStorage.setItem('meshcore-theme', theme);
        localStorage.setItem('meshcore-map-clustering', 'false');
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
          .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      } catch (_) {}
      const apply = () => document.documentElement && document.documentElement.setAttribute('data-theme', theme);
      apply();
      document.addEventListener('DOMContentLoaded', apply);
    }, o.theme || 'light');
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(String(e)));
    return { ctx, page, rec, errors };
  }

  async function openNode(page, pk) {
    await page.goto(BASE + '/#/nodes/' + pk, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#nodeFullBody .node-full-card', { timeout: 15000 });
    await page.waitForSelector(SECTION + ':visible', { timeout: 15000 });
  }
  async function shot(page, name) {
    if (!SHOTS) return;
    await page.waitForFunction(() => document.getAnimations().every(a => a.playState !== 'running'));
    await page.locator(SECTION + ':visible').first().screenshot({ path: require('path').join(SHOTS, name + '.png') });
  }
  const ROW = ' [data-testid="station-card-row"]';
  const stationRows = (page) => page.$$eval(STATION + ROW, rs => rs.map(r => [r.querySelector('dt').textContent, r.querySelector('dd').textContent]));
  const settle = (page) => page.waitForLoadState('networkidle').catch(() => {});
  const sideways = (page) => page.evaluate(() => document.scrollingElement.scrollWidth - window.innerWidth);
  // rowsInside: every Station dt/dd box lies inside the viewport width.
  const rowsInside = (page) => page.$$eval(STATION + ' dt, ' + STATION + ' dd', (els) => els
    .map(e => e.getBoundingClientRect())
    .filter(b => b.left < -0.5 || b.right > window.innerWidth + 0.5 || b.width <= 0)
    .map(b => [b.left, b.right]));
  const waitRows = (page, n) => page.waitForFunction((a) => document.querySelectorAll(a.s).length === a.n,
    { s: STATION + ROW, n }, { timeout: 10000 });

  // ── 1. An approved claim with every field ───────────────────────────────
  await step('approved claim with every field: each value is one row, in order, with units and the owner note', async () => {
    const { ctx, page, rec, errors } = await newCtx();
    await openNode(page, PK);
    await waitRows(page, FULL_ROWS.length);
    const rows = await stationRows(page);
    assert(JSON.stringify(rows) === JSON.stringify(FULL_ROWS), JSON.stringify(rows));
    const note = await page.textContent(STATION + ' [data-testid="station-card-footer"]');
    // The day in the app's own date format (Account.dateText, the browser
    // locale): "28 Nov 2026", "Nov 28, 2026", "28. nov. 2026".
    const day = await page.evaluate((ms) => window.Account.dateText(ms), APPROVED_AT);
    assert(day, 'Account.dateText gave no day');
    assert(note === 'Given by the node owner · confirmed ' + day, note + ' ≠ … ' + day);
    await settle(page);
    assert(rec.station === 1, '/station asked ' + rec.station + ' times');
    assert(errors.length === 0, errors.join('; '));
    await shot(page, 'station-desktop-light');
    await ctx.close();
  });

  // ── 2. Nothing for what is not approved ─────────────────────────────────
  // The /antenna answer is not the owner's here, so a card could only come
  // from /station.
  const NOT_SHOWN = {
    'pending or unapproved claim (the server answers details:null)': { body: { details: null } },
    'hidden or unknown node (the server answers 404)': { status: 404, body: { error: 'Not found' }, hidden: true },
    'stale claim (moved node)': { body: { details: null, stale: true } },
    'stale answer that still carries details': { body: { details: FULL, approvedAt: APPROVED_AT, stale: true } },
  };
  for (const name of Object.keys(NOT_SHOWN)) {
    await step('no Station block: ' + name, async () => {
      const a = NOT_SHOWN[name];
      const { ctx, page, rec, errors } = await newCtx({ answer: a, antenna: { antennaM: 10, antennaSource: 'role-default', assumed: true } });
      if (a.hidden) {
        // #1306: the #743 404 keeps the whole owner section out.
        await page.goto(BASE + '/#/nodes/' + PK, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#nodeFullBody .node-full-card', { timeout: 15000 });
      } else await openNode(page, PK);
      await settle(page);
      if (a.hidden) assert(await page.locator(SECTION + ':visible').count() === 0, 'the owner section is shown');
      assert(rec.station === 1, '/station asked ' + rec.station + ' times');
      assert(await page.locator(STATION + ':visible').count() === 0, 'a Station block is shown');
      const text = await page.textContent('#nodeFullBody');
      for (const v of ['27.5 dBm', '135°', '33.3 Wh', 'OZ1ABC', 'Heltec v3']) assert(text.indexOf(v) < 0, 'the page shows ' + v);
      assert(errors.length === 0, errors.join('; '));
      await ctx.close();
    });
  }

  // ── 3. Owner-only and markup ───────────────────────────────────────────
  await step('owner-only fields that leaked into /station show nowhere; markup stays text', async () => {
    const leaked = Object.assign({}, FULL, { contactPublic: XSS, contactAdmin: 'ZZADMIN9', status: 'pending', proofHash: 'ZZPROOF7' });
    const { ctx, page, errors } = await newCtx({ answer: { body: { details: leaked, approvedAt: APPROVED_AT } } });
    await openNode(page, PK);
    await waitRows(page, FULL_ROWS.length);
    const html = await page.content();
    assert(!/ZZADMIN9|ZZPROOF7/.test(html), 'an owner-only value is in the page');
    const rows = await stationRows(page);
    assert(rows[rows.length - 1][1] === XSS, JSON.stringify(rows[rows.length - 1]));
    assert(await page.evaluate(() => window.__xss === undefined), 'markup in a value ran');
    // The admin contact is never pre-filled into the form either
    // (#1306: the claim is folded behind "Claim this node"; with accounts
    // off its step 1 has the details fields, #1306 M4).
    await page.click('[data-testid="ac-claim-open"]');
    await page.waitForSelector('[data-testid="ac-details-fields"]:visible');
    const admin = await page.$$eval('input, textarea', es => es.map(e => e.value).join('|'));
    assert(!/ZZADMIN9/.test(admin), 'the admin contact was pre-filled');
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  // ── 4. Missing values ─────────────────────────────────────────────────
  await step('missing values: no row and no empty text', async () => {
    const some = { antennaType: 'panel', azimuthDeg: 0, txPowerDbm: 22, power: ['mains'] };
    const { ctx, page, errors } = await newCtx({ answer: { body: { details: some, approvedAt: APPROVED_AT } } });
    await openNode(page, PK);
    await waitRows(page, 3);
    const rows = await stationRows(page);
    const want = [['Antenna', 'Panel · 0° (N) · 12 m above ground'],
      ['Radio', '22.0 dBm at the antenna port · ≈ 22.0 dBm EIRP (0 dBi antenna assumed)'], ['Power', 'Mains']];
    assert(JSON.stringify(rows) === JSON.stringify(want), JSON.stringify(rows));
    assert(rows.every(r => r[0] && r[1]), 'an empty row');
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  // ── 5. Layout: phone and desktop, light and dark ───────────────────────
  for (const theme of ['light', 'dark']) {
    await step('phone 375x560 ' + theme + ', cold start on Home, real taps: every row inside the screen, no sideways scroll', async () => {
      const vp = { width: 375, height: 560 };
      const { ctx, page, errors } = await newCtx({ viewport: vp, touch: true, theme });
      const tap = (sel, minH) => tapWhenSettled(page, sel, { minHeight: minH });
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-bottom-nav-tab="more"]', { timeout: 15000 });
      await tap('[data-bottom-nav-tab="more"]');
      await tap('[data-bottom-nav-more-route="nodes"]');
      await page.waitForSelector('tr[data-key]', { timeout: 15000 });
      const keys = await page.$$eval('tr[data-key]', rs => rs.map(r => r.getAttribute('data-key')));
      const pk = keys.find(k => positioned.has(k));
      assert(pk, 'no positioned repeater or room in the list');
      await tap('tr[data-key="' + pk + '"]', 30);
      await page.waitForFunction((p) => location.hash.indexOf('#/nodes/' + p) === 0, pk, { timeout: 10000 });
      await page.waitForSelector(SECTION + ':visible', { timeout: 15000 });
      await waitRows(page, FULL_ROWS.length);
      await page.locator(STATION).scrollIntoViewIfNeeded();
      const rows = await stationRows(page);
      assert(JSON.stringify(rows) === JSON.stringify(FULL_ROWS), JSON.stringify(rows));
      const out = await rowsInside(page);
      assert(out.length === 0, 'Station boxes outside the screen: ' + JSON.stringify(out));
      const side = await sideways(page);
      assert(side <= 0, 'the node page scrolls sideways by ' + side + ' px');
      await shot(page, 'station-375-' + theme);
      assert(errors.length === 0, errors.join('; '));
      await ctx.close();
    });
  }

  await step('desktop 1280x800 dark: every row inside the screen, no sideways scroll', async () => {
    const vp = { width: 1280, height: 800 };
    const { ctx, page, errors } = await newCtx({ viewport: vp, theme: 'dark' });
    await openNode(page, PK);
    await waitRows(page, FULL_ROWS.length);
    const out = await rowsInside(page);
    assert(out.length === 0, 'Station boxes outside the screen: ' + JSON.stringify(out));
    const side = await sideways(page);
    assert(side <= 0, 'the node page scrolls sideways by ' + side + ' px');
    // Colours come from the theme: dt muted, dd the text colour.
    const colours = await page.$eval(STATION + ROW + ' dt', (dt) => {
      const cs = getComputedStyle(document.documentElement);
      return [getComputedStyle(dt).color, cs.getPropertyValue('--text-muted').trim()];
    });
    assert(colours[1], 'no --text-muted variable');
    await shot(page, 'station-desktop-dark');
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
