/**
 * E2E (#1300 M1): the battery field asks for Wh, and a number that looks
 * like mAh gets a suggestion with a "Use … Wh" button, in a real browser.
 *
 * The CI server runs with antenna claims off, so the claim routes and
 * GET /api/nodes/{pk}/station are answered by Playwright in the shapes of
 * cmd/server/antenna_claims.go (as in test-issue-1017-m2-e2e.js); nothing is
 * written. GET /api/hardware is the real server's.
 *
 * Asserts:
 *   1. the hint "Wh, not mAh …" sits under the battery input;
 *   2. 13400: Save shows today's range error, and the suggestion "13400
 *      looks like mAh. At 3.6 V that is about 48.2 Wh." stays under the
 *      field; Use 48.2 Wh fills the field and hides the suggestion; Save
 *      then sends batteryWh 48.2;
 *   3. 48.2 shows no suggestion; 1280 shows the soft note and saves as
 *      typed; "13400 mAh" is treated like 13400;
 *   3b. review PR#1323: "13.400" and "13,400" get a note that Save takes
 *      13.4 Wh, with Use 48.2 Wh (N1); "2 000" is a warning, like the range
 *      error Save gives it (N2); the range error leaves the status line
 *      once the battery input changes or Use fills it (N3);
 *   4. desktop 1280x800 in light and dark, and a phone 375x560 in light
 *      and dark from a cold start on Home with real taps (Claim this node,
 *      then Set the details, #1306): the Use button
 *      is at least 44 px, nothing scrolls sideways, no page error.
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-issue-1300-1302-battery-e2e.js
 *   E2E_SHOTS=/some/dir … also writes screenshots for browser validation.
 */
'use strict';
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOTS = process.env.E2E_SHOTS || '';
const REQ_ID = 'abcdef0123456789';
const CODE = '7KX9QM';
const SECTION = '[data-testid="antenna-claim"]';
const BATTERY = '[data-testid="ac-batteryWh"]';
const BOX = '[data-testid="ac-power-battery"]';
const MAH = '[data-testid="ac-battery-mah"]';
const USE = '[data-testid="ac-battery-mah-use"]';
const SUBMIT = '[data-testid="ac-submit"]';
const NEXT = '[data-testid="ac-next"]';
const STATUS = '[data-testid="ac-form-status"]';
const RANGE = 'Battery capacity must be 0.1 to 5000 Wh, in steps of 0.1.';
const HINT = 'Wh, not mAh. For Li-ion: mAh × 3.6 V ÷ 1000 ≈ Wh (13400 mAh ≈ 48.2 Wh).';
const BLOCK_TEXT = '13400 looks like mAh. At 3.6 V that is about 48.2 Wh.';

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
  console.log(`\n=== #1300 M1 battery Wh hint and mAh suggestion against ${BASE} ===\n`);

  const nodes = await (await fetch(BASE + '/api/nodes?limit=500')).json();
  const list = nodes.nodes || [];
  const repeater = list.find(n => n.role === 'repeater' && n.lat && n.lon && n.name);
  assert(repeater, 'fixture needs a positioned repeater');
  const PK = repeater.public_key;
  const positioned = new Set(list.filter(n => (n.role === 'repeater' || n.role === 'room') && n.lat && n.lon).map(n => n.public_key));

  async function newCtx(o) {
    o = o || {};
    const ctx = await browser.newContext({
      viewport: o.viewport || { width: 1280, height: 800 },
      hasTouch: !!o.touch, isMobile: !!o.touch,
    });
    const rec = { posts: [] };
    await ctx.route(u => pathOf(u) === '/api/antenna-claims/config', r => r.fulfill(json({ enabled: true, detailsEnabled: true })));
    await ctx.route(u => /^\/api\/nodes\/[0-9a-f]{64}\/antenna$/.test(pathOf(u)), r =>
      r.fulfill(json({ antennaM: 18.5, antennaSource: 'owner', assumed: false })));
    await ctx.route(u => /^\/api\/nodes\/[0-9a-f]{64}\/station$/.test(pathOf(u)), r => r.fulfill(json({ details: null })));
    await ctx.route(u => /^\/api\/observers\/[^/]+$/.test(pathOf(u)), r => r.fulfill(json({ error: 'Observer not found' }, 404)));
    await ctx.route(u => /^\/api\/nodes\/[0-9a-f]{64}\/antenna-claims$/.test(pathOf(u)), r => {
      rec.posts.push(JSON.parse(r.request().postData() || 'null'));
      return r.fulfill(json({ requestId: REQ_ID, code: CODE, expiresAt: Date.now() + 86400000, nameBudgetBytes: 23, suggestedName: 'Roof ' + CODE }, 202));
    });
    await ctx.route(u => /^\/api\/antenna-claims\/requests\//.test(pathOf(u)), r => r.fulfill(json({ status: 'pending' })));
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

  // #1306: on a node with no owner the claim is folded behind "Claim this
  // node"; tap (a phone's finger) or click it open: step 1 of the stepper
  // (#1306 M4), with the details fields (accounts are off here).
  async function openClaimForm(page, tap) {
    const sel = SECTION + ' [data-testid="ac-claim-open"]';
    await page.waitForSelector(sel);
    await (tap ? tap(sel) : page.click(sel));
    await page.waitForSelector(SECTION + ' ' + NEXT + ':visible');
  }
  // getCode is the stepper's Next (step 1 → 2) and Get code (step 2).
  async function getCode(page, tap) {
    const click = tap || ((sel) => page.click(sel));
    await click(NEXT);
    await page.waitForSelector(SECTION + ' ' + SUBMIT + ':visible');
    await click(SUBMIT);
  }
  async function openBattery(page) {
    await page.goto(BASE + '/#/nodes/' + PK, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#nodeFullBody .node-full-card', { timeout: 15000 });
    await page.waitForSelector(SECTION + ':visible', { timeout: 15000 });
    await openClaimForm(page);
    await page.check(BOX);
    await page.waitForSelector(BATTERY + ':visible', { timeout: 10000 });
  }
  async function shot(page, name) {
    if (!SHOTS) return;
    await page.waitForFunction(() => document.getAnimations().every(a => a.playState !== 'running'));
    await page.locator(BATTERY).scrollIntoViewIfNeeded();
    await page.screenshot({ path: require('path').join(SHOTS, name + '.png') });
  }
  const mahText = (page) => page.$eval(MAH + ' .ac-mah-text', e => e.textContent);
  const shown = (page, sel) => page.locator(sel + ':visible').count();
  const sideways = (page) => page.evaluate(() => document.scrollingElement.scrollWidth - window.innerWidth);
  async function useBox(page, vpWidth) {
    const b = await page.locator(USE).boundingBox();
    assert(b, 'Use not visible');
    assert(b.height >= 44 && b.width >= 44 && b.x >= 0 && b.x + b.width <= vpWidth + 0.5, 'Use ' + JSON.stringify(b));
  }

  // ── 1–2. The hint, the range error and the suggestion, desktop ──────────
  for (const theme of ['light', 'dark']) {
    await step('desktop 1280x800 ' + theme + ': hint under the field; 13400 keeps the range error, Use 48.2 Wh fills and saves', async () => {
      const vp = { width: 1280, height: 800 };
      const { ctx, page, rec, errors } = await newCtx({ viewport: vp, theme });
      await openBattery(page);
      const hint = await page.evaluate((sel) => {
        const inp = document.querySelector(sel);
        const h = inp.closest('.ac-row').querySelector('.ac-field-hint');
        return { text: h && h.textContent, after: !!(h && (inp.compareDocumentPosition(h) & Node.DOCUMENT_POSITION_FOLLOWING)),
          described: (inp.getAttribute('aria-describedby') || '').split(/\s+/).indexOf(h && h.id) >= 0 };
      }, BATTERY);
      assert(hint.text === HINT, 'hint ' + JSON.stringify(hint.text));
      assert(hint.after, 'the hint is not under the input');
      assert(hint.described, 'the input is not described by the hint');
      assert(await shown(page, MAH) === 0, 'a suggestion on an empty field');
      await page.fill(BATTERY, '13400');
      await page.waitForSelector(MAH + ':visible');
      assert(await mahText(page) === BLOCK_TEXT, 'suggestion ' + JSON.stringify(await mahText(page)));
      assert(await page.textContent(USE) === 'Use 48.2 Wh', 'button ' + await page.textContent(USE));
      assert(await page.getAttribute(MAH, 'data-kind') === 'warn', 'not shown as a warning');
      await page.click(NEXT);
      await page.waitForFunction((s) => (document.querySelector(s) || {}).getAttribute('data-kind') === 'error', STATUS);
      assert(await page.textContent(STATUS) === RANGE, 'status ' + JSON.stringify(await page.textContent(STATUS)));
      assert(await shown(page, MAH) === 1, 'the suggestion left with the error');
      assert(rec.posts.length === 0, 'posted 13400');
      await useBox(page, vp.width);
      assert(await sideways(page) <= 0, 'the node page scrolls sideways');
      await shot(page, 'battery-1280-' + theme + '-mah');
      await page.click(USE);
      assert(await page.inputValue(BATTERY) === '48.2', 'Use filled ' + await page.inputValue(BATTERY));
      assert(await shown(page, MAH) === 0, 'the suggestion stayed after Use');
      assert(await page.textContent(STATUS) === '', 'the range error stayed after Use: ' + JSON.stringify(await page.textContent(STATUS)));
      await getCode(page);
      await page.waitForSelector('[data-testid="ac-code"]', { timeout: 10000 });
      assert(JSON.stringify(rec.posts) === '[{"details":{"power":["battery"],"batteryWh":48.2}}]', JSON.stringify(rec.posts));
      assert(errors.length === 0, errors.join('; '));
      await ctx.close();
    });
  }

  // ── 3. Wh values, the soft note and a unit ──────────────────────────────
  await step('48.2 shows nothing; 1280 gets the soft note and saves as typed', async () => {
    const { ctx, page, rec, errors } = await newCtx();
    await openBattery(page);
    await page.fill(BATTERY, '48.2');
    assert(await shown(page, MAH) === 0, 'a suggestion for 48.2 Wh');
    await page.fill(BATTERY, '1280');
    await page.waitForSelector(MAH + ':visible');
    assert(await mahText(page) === 'If 1280 is mAh, that is about 4.6 Wh.', JSON.stringify(await mahText(page)));
    assert(await page.textContent(USE) === 'Use 4.6 Wh', await page.textContent(USE));
    assert(await page.getAttribute(MAH, 'data-kind') === 'info', 'the soft note looks like a warning');
    await shot(page, 'battery-1280-light-soft');
    await getCode(page);
    await page.waitForSelector('[data-testid="ac-code"]', { timeout: 10000 });
    assert(JSON.stringify(rec.posts) === '[{"details":{"power":["battery"],"batteryWh":1280}}]', JSON.stringify(rec.posts));
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  await step('"13400 mAh" is read like 13400 and the unit is never sent', async () => {
    const { ctx, page, rec, errors } = await newCtx();
    await openBattery(page);
    await page.fill(BATTERY, '13400 mAh');
    await page.waitForSelector(MAH + ':visible');
    assert(await mahText(page) === BLOCK_TEXT, JSON.stringify(await mahText(page)));
    await page.click(USE);
    await getCode(page);
    await page.waitForSelector('[data-testid="ac-code"]', { timeout: 10000 });
    assert(JSON.stringify(rec.posts) === '[{"details":{"power":["battery"],"batteryWh":48.2}}]', JSON.stringify(rec.posts));
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  // ── 3b. Review PR#1323 N1–N3 ────────────────────────────────────────────
  await step('13.400 and 13,400 say Save takes 13.4 Wh; 2 000 warns like Save; a typed change clears the range error', async () => {
    const { ctx, page, rec, errors } = await newCtx();
    await openBattery(page);
    for (const raw of ['13.400', '13,400']) {
      await page.fill(BATTERY, raw);
      await page.waitForSelector(MAH + ':visible');
      assert(await mahText(page) === 'Saves as 13.4 Wh. If you meant 13400 mAh, that is about 48.2 Wh.', raw + ' ' + JSON.stringify(await mahText(page)));
      assert(await page.textContent(USE) === 'Use 48.2 Wh', raw + ' ' + await page.textContent(USE));
    }
    await page.fill(BATTERY, '2 000');
    await page.waitForSelector(MAH + ':visible');
    assert(await mahText(page) === '2000 looks like mAh. At 3.6 V that is about 7.2 Wh.', JSON.stringify(await mahText(page)));
    assert(await page.getAttribute(MAH, 'data-kind') === 'warn', '2 000 is not shown as a warning');
    await page.click(NEXT);
    await page.waitForFunction((s) => (document.querySelector(s) || {}).getAttribute('data-kind') === 'error', STATUS);
    assert(await page.textContent(STATUS) === RANGE, 'status ' + JSON.stringify(await page.textContent(STATUS)));
    await page.fill(BATTERY, '48.2');
    assert(await page.textContent(STATUS) === '', 'the range error stayed after a typed change: ' + JSON.stringify(await page.textContent(STATUS)));
    // 13.400 saves as the 13.4 Wh the note names, when the owner keeps it.
    await page.fill(BATTERY, '13.400');
    await getCode(page);
    await page.waitForSelector('[data-testid="ac-code"]', { timeout: 10000 });
    assert(JSON.stringify(rec.posts) === '[{"details":{"power":["battery"],"batteryWh":13.4}}]', JSON.stringify(rec.posts));
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  // ── 4. Phone, cold start, real taps ─────────────────────────────────────
  for (const theme of ['light', 'dark']) {
    await step('phone 375x560 ' + theme + ', cold start on Home, real taps: 13400, Use 48.2 Wh, Save', async () => {
      const vp = { width: 375, height: 560 };
      const { ctx, page, rec, errors } = await newCtx({ viewport: vp, touch: true, theme });
      // tapWhenSettled refuses a control under 44 px or wider than the screen.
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
      await openClaimForm(page, (sel) => tap(sel));
      await tap('label:has(' + BOX + ')');
      await page.waitForSelector(BATTERY + ':visible');
      await tap(BATTERY);
      await page.keyboard.type('13400');
      await page.waitForSelector(MAH + ':visible');
      assert(await mahText(page) === BLOCK_TEXT, JSON.stringify(await mahText(page)));
      await useBox(page, vp.width);
      const side = await sideways(page);
      assert(side <= 0, 'the node page scrolls sideways by ' + side + ' px');
      await shot(page, 'battery-375-' + theme + '-mah');
      await tap(USE);
      assert(await page.inputValue(BATTERY) === '48.2', 'Use filled ' + await page.inputValue(BATTERY));
      assert(await shown(page, MAH) === 0, 'the suggestion stayed after Use');
      await getCode(page, (sel) => tap(sel));
      await page.waitForSelector('[data-testid="ac-code"]', { timeout: 10000 });
      assert(JSON.stringify(rec.posts) === '[{"details":{"power":["battery"],"batteryWh":48.2}}]', JSON.stringify(rec.posts));
      assert(errors.length === 0, errors.join('; '));
      await ctx.close();
    });
  }

  await browser.close();
  console.log(`\n#1300 M1 E2E: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
