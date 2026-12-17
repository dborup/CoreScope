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
 *   5. #1302 M2 (kits in the catalogue, data only): the real /api/hardware
 *      serves the SenseCAP Solar Node P1's kits (p1: 5 W; p1-pro: 48.2 Wh,
 *      5 W) and no other entry has kits; picking the P1 still fills
 *      nothing (the fill is M3); battery and solar go out only on Save and
 *      exactly as the owner left them, also over values /station
 *      pre-filled; at 1280x800 and 375x560 touch, light and dark.
 *   6. #1302 M3 (the form fills from the kit): the P1 shows a Kit row with
 *      nothing chosen; the P1-Pro kit fills 48.2 Wh and 5.0 W with a note
 *      each, ticks Battery and Solar, and Save sends power solar+battery,
 *      48.2 and 5; a switch to the P1 kit clears the battery and its box;
 *      30 Wh typed first stays, only solar fills; Heltec V3 has no Kit
 *      row; the observer's "Use" offers the row and fills nothing, also
 *      for a one-kit entry (review I1 on PR #1353); a
 *      /station pre-fill shows the row and is never overwritten; the search
 *      "P1-Pro" lands on the P1 with the kit chosen; the signed-in owner's
 *      Edit (#1306, account routes answered by Playwright; since #1348 the
 *      station card's Edit, a bottom sheet on a phone) fills and saves the
 *      same; after a Save the owner's Edit waits for the new /station
 *      answer (review N1 on PR #1353); at 1280x800 light and dark, and at
 *      375x560 touch light and dark from a cold start with real taps (the
 *      owner's sheet also at 360x640): 44 px kit rows, the note in
 *      --text-muted, no sideways scroll, no page error.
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
// #1302 M2
const P1 = 'seeed-sensecap-solar-p1';
const P1_LABEL = 'Seeed Studio SenseCAP Solar Node P1 · nRF52840 · SX1262';
const PICKER = '[data-testid="ac-hardware-row"]';
const HW_SELECT = '[data-testid="ac-hardware"]';
const HW_SEARCH = '[data-testid="ac-hardware-search"]';
const SOLAR = '[data-testid="ac-solarW"]';
const SOLAR_BOX = '[data-testid="ac-power-solar"]';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
function pathOf(url) { return new URL(url).pathname; }
// waitFor polls a Node-side condition (a recorded request) for up to 10 s.
async function waitFor(fn, what) {
  for (const end = Date.now() + 10000; !fn();) {
    if (Date.now() > end) throw new Error('timed out waiting for ' + what);
    await new Promise(r => setTimeout(r, 50));
  }
}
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
    const rec = { posts: [], owner: [], stationGets: 0, held: [] };
    const stationBody = (d) => json(d ? { details: d, approvedAt: Date.UTC(2026, 11, 1) } : { details: null });
    // o.holdStationAfter: the /station GETs after that many wait for
    // rec.releaseStation(details) (review N1 on PR #1353: a late answer).
    rec.releaseStation = (d) => { rec.held.splice(0).forEach(r => r.fulfill(stationBody(d))); };
    await ctx.route(u => pathOf(u) === '/api/antenna-claims/config', r => r.fulfill(json({ enabled: true, detailsEnabled: true })));
    await ctx.route(u => /^\/api\/nodes\/[0-9a-f]{64}\/antenna$/.test(pathOf(u)), r =>
      r.fulfill(json({ antennaM: 18.5, antennaSource: 'owner', assumed: false })));
    await ctx.route(u => /^\/api\/nodes\/[0-9a-f]{64}\/station$/.test(pathOf(u)), r => {
      rec.stationGets++;
      if (o.holdStationAfter != null && rec.stationGets > o.holdStationAfter) { rec.held.push(r); return; }
      return r.fulfill(stationBody(o.station));
    });
    if (o.extraHardware) {
      // Test-only catalogue entries next to the served ones (never in the
      // real catalogue).
      await ctx.route(u => pathOf(u) === '/api/hardware', async r => {
        const res = await r.fetch();
        const cat = await res.json();
        cat.entries = cat.entries.concat(o.extraHardware);
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(cat) });
      });
    }
    await ctx.route(u => /^\/api\/observers\/[^/]+$/.test(pathOf(u)), r =>
      r.fulfill(o.observer ? json(Object.assign({ id: PK.toUpperCase() }, o.observer)) : json({ error: 'Observer not found' }, 404)));
    if (o.owner) {
      // #1302 M3: the signed-in owner's Edit (#1306) in the shapes of
      // cmd/server/accounts.go; the save is applied at once.
      await ctx.route(u => pathOf(u) === '/api/account/config', r => r.fulfill(json({ enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200 })));
      await ctx.route(u => pathOf(u) === '/api/account', r => r.fulfill(json({
        showNamePublic: false, identityPrefix: 'ab12cd34', identities: [], signedInAt: Date.now(), myNodes: [], limits: { maxMyNodes: 200 },
        links: [{ pubkey: PK, name: repeater.name, role: 'repeater', linkId: 'l1', tier: 'verified', method: 'advert', linkedAt: Date.now(), showPublic: false, showPublicConsent: 0 }],
        notices: [], unreadNotices: 0 })));
      await ctx.route(u => /^\/api\/account\/nodes\/[0-9a-f]{64}\/history$/.test(pathOf(u)), r => r.fulfill(json({ entries: [], review: '' })));
      await ctx.route(u => /^\/api\/account\/nodes\/[0-9a-f]{64}\/station$/.test(pathOf(u)), r => {
        rec.owner.push(JSON.parse(r.request().postData() || 'null'));
        return r.fulfill(json({ requestId: 'req-' + rec.owner.length, review: '' }, 202));
      });
      await ctx.route(u => /^\/api\/account\/requests\//.test(pathOf(u)), r => r.fulfill(json({ status: 'done' })));
    }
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

  // ── 5. #1302 M2: the kits in the served catalogue; the form unchanged ──
  // canon compares a POST body without depending on the key order.
  const canon = (v) => JSON.stringify(v, (k, x) => x && typeof x === 'object' && !Array.isArray(x)
    ? Object.keys(x).sort().reduce((o, key) => (o[key] = x[key], o), {}) : x);
  const WANT_POST = canon([{ details: { power: ['solar', 'battery'], hardware: P1, batteryWh: 30, solarW: 6 } }]);
  async function servedP1Kits(page) {
    const cat = await page.evaluate(() => fetch('/api/hardware').then(r => r.json()));
    const withKits = cat.entries.filter(e => e.kits).map(e => e.key);
    assert(JSON.stringify(withKits) === JSON.stringify([P1]), 'entries with kits ' + JSON.stringify(withKits));
    const kits = cat.entries.find(e => e.key === P1).kits;
    // JSON.stringify writes the p1 kit's missing batteryWh as null.
    const got = JSON.stringify(kits.map(k => [k.id, k.batteryWh, k.solarW]));
    assert(got === '[["p1",null,5],["p1-pro",48.2,5]]', 'P1 kits ' + got);
  }
  async function pickP1(page, tap) {
    await page.waitForSelector(PICKER + ':visible', { timeout: 10000 });
    await (tap ? tap(HW_SEARCH) : page.click(HW_SEARCH));
    await page.keyboard.type('Solar Node P1');
    await page.waitForFunction((s) => !document.querySelector(s + ' option[value="heltec-v3"]') && !!document.querySelector(s + ' option[value="seeed-sensecap-solar-p1"]'), HW_SELECT);
    if (tap) await tap(HW_SELECT); // a finger on the native select; its OS picker is not drivable
    await page.selectOption(HW_SELECT, P1);
    const label = await page.$eval(HW_SELECT, s => s.options[s.selectedIndex].textContent);
    assert(label === P1_LABEL, 'option ' + JSON.stringify(label));
  }
  // M2 fills nothing: the P1 leaves both fields and both boxes as they were.
  async function nothingFilled(page) {
    const st = await page.evaluate(([b, bb, sb, so]) => ({
      battery: document.querySelector(b).value, solar: document.querySelector(so).value,
      batteryBox: document.querySelector(bb).checked, solarBox: document.querySelector(sb).checked,
    }), [BATTERY, BOX, SOLAR_BOX, SOLAR]);
    assert(JSON.stringify(st) === '{"battery":"","solar":"","batteryBox":false,"solarBox":false}', 'after picking the P1 ' + JSON.stringify(st));
  }

  for (const theme of ['light', 'dark']) {
    await step('#1302 M2 desktop 1280x800 ' + theme + ': /api/hardware serves the P1 kits; the P1 fills nothing; typed values go out only on Save', async () => {
      const vp = { width: 1280, height: 800 };
      const { ctx, page, rec, errors } = await newCtx({ viewport: vp, theme });
      await page.goto(BASE + '/#/nodes/' + PK, { waitUntil: 'domcontentloaded' });
      await servedP1Kits(page);
      await page.waitForSelector('#nodeFullBody .node-full-card', { timeout: 15000 });
      await page.waitForSelector(SECTION + ':visible', { timeout: 15000 });
      await openClaimForm(page);
      await page.check('[data-testid="ac-details-set"]');
      await pickP1(page);
      await nothingFilled(page);
      await page.check(SOLAR_BOX);
      await page.check(BOX);
      await page.fill(BATTERY, '30');
      await page.fill(SOLAR, '6');
      assert(rec.posts.length === 0, 'sent before Save: ' + JSON.stringify(rec.posts));
      assert(await sideways(page) <= 0, 'the node page scrolls sideways');
      await shot(page, 'kits-m2-1280-' + theme);
      await page.click(SUBMIT);
      await page.waitForSelector('[data-testid="ac-code"]', { timeout: 10000 });
      assert(canon(rec.posts) === WANT_POST, JSON.stringify(rec.posts));
      assert(errors.length === 0, errors.join('; '));
      await ctx.close();
    });
  }

  await step('#1302 M2: a P1 station\'s 48.2 Wh and 5 W pre-fill; the owner overwrites both, a hardware change keeps them, only Save sends', async () => {
    const { ctx, page, rec, errors } = await newCtx({ station: { hardware: P1, power: ['solar', 'battery'], batteryWh: 48.2, solarW: 5 } });
    await page.goto(BASE + '/#/nodes/' + PK, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(SECTION + ':visible', { timeout: 15000 });
    await openClaimForm(page);
    await page.check('[data-testid="ac-details-set"]');
    await page.waitForFunction((s) => document.querySelector(s).value === 'seeed-sensecap-solar-p1', HW_SELECT, { timeout: 10000 });
    assert(await page.inputValue(BATTERY) === '48.2' && await page.inputValue(SOLAR) === '5.0',
      'pre-fill ' + await page.inputValue(BATTERY) + ' / ' + await page.inputValue(SOLAR));
    await page.fill(BATTERY, '30');
    await page.fill(SOLAR, '6');
    await page.selectOption(HW_SELECT, 'heltec-v3');
    await page.selectOption(HW_SELECT, P1);
    assert(await page.inputValue(BATTERY) === '30' && await page.inputValue(SOLAR) === '6',
      'a hardware change replaced the owner values: ' + await page.inputValue(BATTERY) + ' / ' + await page.inputValue(SOLAR));
    assert(rec.posts.length === 0, 'sent before Save: ' + JSON.stringify(rec.posts));
    await page.click(SUBMIT);
    await page.waitForSelector('[data-testid="ac-code"]', { timeout: 10000 });
    assert(canon(rec.posts) === WANT_POST, JSON.stringify(rec.posts));
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  for (const theme of ['light', 'dark']) {
    await step('#1302 M2 phone 375x560 ' + theme + ', cold start on Home, real taps: the P1 fills nothing; the typed values go out on Save', async () => {
      const vp = { width: 375, height: 560 };
      const { ctx, page, rec, errors } = await newCtx({ viewport: vp, touch: true, theme });
      const tap = (sel, minH) => tapWhenSettled(page, sel, { minHeight: minH });
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      await servedP1Kits(page);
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
      await tap('label:has([data-testid="ac-details-set"])');
      await pickP1(page, (sel) => tap(sel));
      await nothingFilled(page);
      await tap('label:has(' + SOLAR_BOX + ')');
      await tap('label:has(' + BOX + ')');
      await tap(BATTERY);
      await page.keyboard.type('30');
      await tap(SOLAR);
      await page.keyboard.type('6');
      assert(rec.posts.length === 0, 'sent before Save: ' + JSON.stringify(rec.posts));
      const side = await sideways(page);
      assert(side <= 0, 'the node page scrolls sideways by ' + side + ' px');
      await shot(page, 'kits-m2-375-' + theme);
      await tap(SUBMIT);
      await page.waitForSelector('[data-testid="ac-code"]', { timeout: 10000 });
      assert(canon(rec.posts) === WANT_POST, JSON.stringify(rec.posts));
      assert(errors.length === 0, errors.join('; '));
      await ctx.close();
    });
  }

  // ── 6. #1302 M3: the form fills battery and solar from the kit ──────────
  const KIT_ROW = '[data-testid="ac-kit-row"]';
  const KIT = (id) => '[data-testid="ac-kit-' + id + '"]';
  const NOTE_BAT = '[data-testid="ac-kit-note-batteryWh"]';
  const NOTE_SOL = '[data-testid="ac-kit-note-solarW"]';
  const PRO_BAT_NOTE = 'Filled in from the P1-Pro spec (4 × 3350 mAh at 3.6 V). Change it if you modified the node.';
  const PRO_SOL_NOTE = 'Filled in from the P1-Pro spec (5 W panel). Change it if you modified the node.';
  const WANT_PRO = canon([{ details: { power: ['solar', 'battery'], hardware: P1, batteryWh: 48.2, solarW: 5 } }]);
  // Review N2 on PR #1353: the Kit row says what the kit filled in.
  const SUMMARY = '[data-testid="ac-kit-summary"]';
  const PRO_SUMMARY = 'Battery 48.2 Wh and solar panel 5.0 W filled in below from the P1-Pro spec.';
  const P1_SUMMARY = 'Solar panel 5.0 W filled in below from the P1 spec.';
  // summaryShown waits until the summary reads text and lies inside the
  // viewport, its centre on itself (not under the top bar or bottom nav).
  async function summaryShown(page, text) {
    try {
      await page.waitForFunction(([s, t]) => {
        const e = document.querySelector(s);
        if (!e || e.hidden || e.textContent !== t) return false;
        const r = e.getBoundingClientRect();
        if (r.top < 0 || r.bottom > window.innerHeight || r.height === 0) return false;
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return !!hit && (hit === e || e.contains(hit));
      }, [SUMMARY, text], { timeout: 5000 });
    } catch (_) {
      const got = await page.$eval(SUMMARY, (e) => {
        const r = e.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return { hidden: e.hidden, text: e.textContent, top: r.top, bottom: r.bottom, vh: window.innerHeight, hit: hit ? hit.className || hit.tagName : null };
      });
      throw new Error('kit summary not shown: ' + JSON.stringify(got));
    }
  }
  // formState is what the owner sees of the kit and the two fields.
  const formState = (page) => page.evaluate(([b, bb, so, sb, nb, ns, row]) => {
    const q = (s) => document.querySelector(s);
    const vis = (s) => !!q(s) && !q(s).hidden && q(s).getClientRects().length > 0;
    const kit = q(row + ' input[name="acKit"]:checked');
    return {
      row: vis(row), kits: Array.from(document.querySelectorAll(row + ' input[name="acKit"]')).map(r => r.value), kit: kit ? kit.value : null,
      battery: q(b).value, solar: q(so).value, batteryBox: q(bb).checked, solarBox: q(sb).checked,
      batteryNote: vis(nb) ? q(nb).textContent : '', solarNote: vis(ns) ? q(ns).textContent : '',
    };
  }, [BATTERY, BOX, SOLAR, SOLAR_BOX, NOTE_BAT, NOTE_SOL, KIT_ROW]);
  const st = async (page) => JSON.stringify(await formState(page));
  // kitLooks: each kit row a 44 px target inside the viewport, the note in
  // --text-muted.
  async function kitLooks(page, vpWidth) {
    const boxes = await page.$$eval(KIT_ROW + ' label.ac-mode', ls => ls.map(l => { const r = l.getBoundingClientRect(); return { h: r.height, w: r.width, x: r.x }; }));
    assert(boxes.length === 3, 'kit rows ' + boxes.length);
    for (const b of boxes) assert(b.h >= 44 && b.w >= 44 && b.x >= 0 && b.x + b.w <= vpWidth + 0.5, 'kit row ' + JSON.stringify(b));
    const c = await page.$eval(NOTE_BAT, (n) => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--text-muted)';
      n.parentNode.appendChild(probe);
      const want = getComputedStyle(probe).color;
      probe.remove();
      return { got: getComputedStyle(n).color, want };
    });
    assert(c.got === c.want, 'note colour ' + JSON.stringify(c));
  }
  // #1306 M2 / #1348: the owner sees the station card first; Edit opens
  // the owner's form (its hint line) in place, a bottom sheet on a phone.
  // It has the details fields at once: no Keep/Set choice.
  async function openOwnerEdit(page, tapFn) {
    const edit = '[data-testid="station-card-edit"]';
    await page.waitForSelector(edit + ':visible', { timeout: 15000 });
    if (tapFn) await tapFn(edit); else await page.click(edit);
    await page.waitForSelector(SECTION + ' [data-testid="acst-owner-hint"]', { timeout: 15000 });
  }
  async function openDetails(page, o) {
    await page.goto(BASE + '/#/nodes/' + PK, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(SECTION + ':visible', { timeout: 15000 });
    if (o && o.owner) await openOwnerEdit(page);
    else {
      await openClaimForm(page);
      await page.check('[data-testid="ac-details-set"]');
    }
    await page.waitForSelector(PICKER + ':visible', { timeout: 10000 });
  }

  for (const theme of ['light', 'dark']) {
    await step('#1302 M3 desktop 1280x800 ' + theme + ': the P1 offers its kits, the P1-Pro fills 48.2 and 5 with the note, the P1 clears the battery, Save sends them', async () => {
      const vp = { width: 1280, height: 800 };
      const { ctx, page, rec, errors } = await newCtx({ viewport: vp, theme });
      await openDetails(page);
      assert(!(await formState(page)).row, 'a Kit row before any hardware');
      await pickP1(page);
      let s = await st(page);
      assert(s === '{"row":true,"kits":["p1","p1-pro",""],"kit":null,"battery":"","solar":"","batteryBox":false,"solarBox":false,"batteryNote":"","solarNote":""}', 'P1 ' + s);
      const names = await page.$$eval(KIT_ROW + ' label.ac-mode', ls => ls.map(l => l.textContent.trim()));
      assert(JSON.stringify(names) === JSON.stringify(['P1 (panel only, bring your own cells)', 'P1-Pro (4 × 18650 included)', 'Neither / modified']), 'kit names ' + JSON.stringify(names));
      await page.check(KIT('p1-pro'));
      s = await st(page);
      assert(s === JSON.stringify({ row: true, kits: ['p1', 'p1-pro', ''], kit: 'p1-pro', battery: '48.2', solar: '5.0', batteryBox: true, solarBox: true, batteryNote: PRO_BAT_NOTE, solarNote: PRO_SOL_NOTE }), 'P1-Pro ' + s);
      await kitLooks(page, vp.width);
      await summaryShown(page, PRO_SUMMARY);
      // The P1 has no battery in the box: the auto battery and its box go.
      await page.check(KIT('p1'));
      await summaryShown(page, P1_SUMMARY);
      s = await formState(page);
      assert(s.battery === '' && !s.batteryBox && s.solar === '5.0' && s.solarBox && s.batteryNote === '' && /^Filled in from the P1 spec \(5 W panel\)/.test(s.solarNote), 'P1 kit ' + JSON.stringify(s));
      await page.check(KIT('p1-pro'));
      assert(await page.inputValue(BATTERY) === '48.2', 'back to the P1-Pro');
      assert(await sideways(page) <= 0, 'the node page scrolls sideways');
      await shot(page, 'kits-m3-1280-' + theme);
      assert(rec.posts.length === 0, 'sent before Save');
      await page.click(SUBMIT);
      await page.waitForSelector('[data-testid="ac-code"]', { timeout: 10000 });
      assert(canon(rec.posts) === WANT_PRO, JSON.stringify(rec.posts));
      assert(errors.length === 0, errors.join('; '));
      await ctx.close();
    });
  }

  await step('#1302 M3: 30 Wh typed first stays, only solar fills; Neither / modified clears only the auto solar; Heltec V3 has no Kit row', async () => {
    const { ctx, page, rec, errors } = await newCtx({});
    await openDetails(page);
    await page.check(BOX);
    await page.fill(BATTERY, '30');
    await pickP1(page);
    await page.check(KIT('p1-pro'));
    let s = await formState(page);
    // The owner touched the power row: the kit ticks nothing, the solar
    // value waits behind its box.
    assert(s.battery === '30' && s.batteryNote === '' && s.batteryBox && !s.solarBox && s.solar === '5.0', '30 first ' + JSON.stringify(s));
    // Nothing filled is shown yet (the solar row waits behind its box).
    assert(await page.$eval(SUMMARY, e => e.hidden && e.textContent === ''), 'a summary for a hidden value');
    await page.check(SOLAR_BOX);
    s = await formState(page);
    assert(s.solarNote === PRO_SOL_NOTE, 'solar note ' + JSON.stringify(s));
    await summaryShown(page, 'Solar panel 5.0 W filled in below from the P1-Pro spec.');
    await page.check(KIT('none'));
    s = await formState(page);
    assert(s.battery === '30' && s.solar === '' && s.solarNote === '', 'Neither ' + JSON.stringify(s));
    assert(await page.$eval(SUMMARY, e => e.hidden), 'a summary after Neither / modified');
    await page.check(KIT('p1-pro'));
    await page.fill(HW_SEARCH, '');
    await page.waitForSelector(HW_SELECT + ' option[value="heltec-v3"]', { state: 'attached' });
    assert(await page.isChecked(KIT('p1-pro')), 'clearing the search changed the kit');
    await page.selectOption(HW_SELECT, 'heltec-v3');
    s = await formState(page);
    assert(!s.row && s.kits.length === 0 && s.battery === '30' && s.solar === '', 'Heltec V3 ' + JSON.stringify(s));
    await page.click(SUBMIT);
    await page.waitForSelector('[data-testid="ac-code"]', { timeout: 10000 });
    assert(canon(rec.posts) === canon([{ details: { power: ['solar', 'battery'], hardware: 'heltec-v3', batteryWh: 30 } }]), JSON.stringify(rec.posts));
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  await step('#1302 M3: the observer\'s Use offers the Kit row and fills nothing; a /station pre-fill is never overwritten', async () => {
    let { ctx, page, errors } = await newCtx({ observer: { hardware: P1, model: 'SenseCAP Solar' } });
    await openDetails(page);
    await page.waitForSelector('[data-testid="ac-hardware-use"]:visible', { timeout: 10000 });
    await page.click('[data-testid="ac-hardware-use"]');
    let s = await st(page);
    assert(s === '{"row":true,"kits":["p1","p1-pro",""],"kit":null,"battery":"","solar":"","batteryBox":false,"solarBox":false,"batteryNote":"","solarNote":""}', 'Use ' + s);
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
    ({ ctx, page, errors } = await newCtx({ station: { hardware: P1, power: ['solar', 'battery'], batteryWh: 100, solarW: 20 } }));
    await openDetails(page);
    await page.waitForFunction((x) => document.querySelector(x).value === '100.0', BATTERY, { timeout: 10000 });
    s = await formState(page);
    assert(s.row && s.kit === null && s.solar === '20.0', 'pre-fill ' + JSON.stringify(s));
    await page.check(KIT('p1-pro'));
    s = await formState(page);
    assert(s.battery === '100.0' && s.solar === '20.0' && s.batteryNote === '' && s.solarNote === '', 'P1-Pro over the pre-fill ' + JSON.stringify(s));
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  await step('#1302 M3: the signed-in owner\'s Edit (#1306) fills from the P1-Pro and saves through the account', async () => {
    const { ctx, page, rec, errors } = await newCtx({ owner: true });
    await openDetails(page, { owner: true });
    await pickP1(page);
    await page.check(KIT('p1-pro'));
    const s = await formState(page);
    assert(s.battery === '48.2' && s.solar === '5.0' && s.batteryBox && s.solarBox && s.batteryNote === PRO_BAT_NOTE, 'owner ' + JSON.stringify(s));
    await page.click(SUBMIT);
    await page.waitForFunction(() => /Saved/.test((document.querySelector('[data-testid="ac-form-status"]') || {}).textContent || ''), null, { timeout: 15000 });
    assert(rec.posts.length === 0, 'the owner got a code: ' + JSON.stringify(rec.posts));
    assert(canon(rec.owner.map(b => ({ details: b.details }))) === WANT_PRO, JSON.stringify(rec.owner));
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  for (const theme of ['light', 'dark']) {
    await step('#1302 M3 phone 375x560 ' + theme + ', cold start on Home, real taps: the search "P1-Pro" lands on the P1 with the kit chosen; 44 px rows; Save sends 48.2 and 5', async () => {
      const vp = { width: 375, height: 560 };
      const { ctx, page, rec, errors } = await newCtx({ viewport: vp, touch: true, theme });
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
      await tap('label:has([data-testid="ac-details-set"])');
      await page.waitForSelector(PICKER + ':visible', { timeout: 10000 });
      await tap(HW_SEARCH);
      await page.keyboard.type('P1-Pro');
      await page.waitForFunction(([s, k]) => document.querySelector(s).value === 'seeed-sensecap-solar-p1' && !!document.querySelector(k + ':checked'), [HW_SELECT, KIT('p1-pro')], { timeout: 10000 });
      let s = await st(page);
      assert(s === JSON.stringify({ row: true, kits: ['p1', 'p1-pro', ''], kit: 'p1-pro', battery: '48.2', solar: '5.0', batteryBox: true, solarBox: true, batteryNote: PRO_BAT_NOTE, solarNote: PRO_SOL_NOTE }), 'search ' + s);
      await kitLooks(page, vp.width);
      // Neither / modified, then typing on in the same search: the search
      // does not choose the P1-Pro a second time.
      await tap('label:has(' + KIT('none') + ')');
      await tap(HW_SEARCH);
      await page.keyboard.type(' ');
      await page.waitForTimeout(400); // past the 100 ms search debounce
      assert(await page.isChecked(KIT('none')) && await page.inputValue(BATTERY) === '', 'the search chose the kit again');
      // A real tap on the P1 row and back.
      await tap('label:has(' + KIT('p1') + ')');
      assert(await page.inputValue(BATTERY) === '' && !(await page.isChecked(BOX)), 'the P1 tap kept the battery');
      await summaryShown(page, P1_SUMMARY);
      await tap('label:has(' + KIT('p1-pro') + ')');
      assert(await page.inputValue(BATTERY) === '48.2', 'the P1-Pro tap');
      await summaryShown(page, PRO_SUMMARY);
      const side = await sideways(page);
      assert(side <= 0, 'the node page scrolls sideways by ' + side + ' px');
      if (SHOTS) {
        await page.locator(KIT_ROW).scrollIntoViewIfNeeded();
        await page.screenshot({ path: require('path').join(SHOTS, 'kits-m3-375-row-' + theme + '.png') });
      }
      await shot(page, 'kits-m3-375-' + theme);
      assert(rec.posts.length === 0, 'sent before Save');
      await tap(SUBMIT);
      await page.waitForSelector('[data-testid="ac-code"]', { timeout: 10000 });
      assert(canon(rec.posts) === WANT_PRO, JSON.stringify(rec.posts));
      assert(errors.length === 0, errors.join('; '));
      await ctx.close();
    });
  }

  // Review N2 on PR #1353: on a phone the Kit row says what the tapped kit
  // filled in, in view, for the claim form and the owner's Edit (#1306).
  // tapLow scrolls a row to just above what covers the bottom of the
  // screen and taps its middle there with a finger, once the summary under
  // it is out of view. On the page that is the bottom nav; in the owner's
  // Edit sheet (#1306 M2) it is the sheet's sticky Save/Cancel bar, and the
  // sheet is what scrolls. A sheet already scrolled to its top cannot put
  // the row any lower (360x640: the rows and the summary fit above the
  // bar); the tap then goes where the row is.
  async function tapLow(page, sel) {
    const at = await page.$eval(sel, (l, s) => {
      const sheet = l.closest('dialog');
      const nav = sheet ? sheet.querySelector('.ac-edit-actions') : document.querySelector('.bottom-nav');
      const cover = () => (nav && nav.getClientRects().length ? nav.getBoundingClientRect().top : window.innerHeight);
      l.scrollIntoView({ block: 'end', behavior: 'instant' });
      (sheet || window).scrollBy({ top: l.getBoundingClientRect().bottom - (cover() - 4), behavior: 'instant' });
      const navTop = cover();
      const r = l.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
      const hit = document.elementFromPoint(x, y);
      const sum = document.querySelector(s).getBoundingClientRect();
      const atTop = !!sheet && sheet.scrollTop === 0;
      return { sheet: !!sheet, atTop, x, y, onRow: !!hit && l.contains(hit), rowBottom: r.bottom, navTop, summaryTop: sum.top };
    }, SUMMARY);
    assert(at.onRow && at.rowBottom <= at.navTop && (at.summaryTop >= at.navTop || at.atTop), 'tapLow precondition ' + JSON.stringify(at));
    await page.waitForTimeout(600); // apart from the previous tap (double-tap window)
    await page.touchscreen.tap(at.x, at.y);
  }
  for (const c of [
    { vp: { width: 360, height: 640 }, owner: false, theme: 'light' },
    { vp: { width: 375, height: 560 }, owner: true, theme: 'light' },
    { vp: { width: 375, height: 560 }, owner: true, theme: 'dark' },
    { vp: { width: 360, height: 640 }, owner: true, theme: 'light' },
    { vp: { width: 360, height: 640 }, owner: true, theme: 'dark' },
  ]) {
    const what = c.owner ? 'the owner\'s Edit' : 'the claim form';
    await step('#1302 M3 phone ' + c.vp.width + 'x' + c.vp.height + ' ' + c.theme + ', ' + what + ', real taps: the Kit row shows what the kit filled in, in view; Battery and its note filled', async () => {
      const { ctx, page, rec, errors } = await newCtx({ viewport: c.vp, touch: true, theme: c.theme, owner: c.owner });
      const tap = (sel, minH) => tapWhenSettled(page, sel, { minHeight: minH });
      await page.goto(BASE + '/#/nodes/' + PK, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(SECTION + ':visible', { timeout: 15000 });
      if (c.owner) {
        await openOwnerEdit(page, (sel) => tap(sel));
        assert(await page.locator('[data-testid="station-edit-sheet"][open] ' + PICKER).count() === 1, 'the owner\'s Edit is not the phone sheet');
      } else {
        await openClaimForm(page, (sel) => tap(sel));
        await tap('label:has([data-testid="ac-details-set"])');
      }
      await pickP1(page, (sel) => tap(sel));
      await tap('label:has(' + KIT('p1-pro') + ')');
      await summaryShown(page, PRO_SUMMARY);
      let s = await st(page);
      assert(s === JSON.stringify({ row: true, kits: ['p1', 'p1-pro', ''], kit: 'p1-pro', battery: '48.2', solar: '5.0', batteryBox: true, solarBox: true, batteryNote: PRO_BAT_NOTE, solarNote: PRO_SOL_NOTE }), 'P1-Pro ' + s);
      await tap('label:has(' + KIT('p1') + ')');
      await summaryShown(page, P1_SUMMARY);
      // The P1-Pro row tapped just above the bottom nav: the summary under
      // the rows starts below the fold and is scrolled into view.
      await tapLow(page, 'label:has(' + KIT('p1-pro') + ')');
      await summaryShown(page, PRO_SUMMARY);
      // An edited value is the owner's: it leaves the summary. (Typed
      // without a tap: after a tap on a field, Chromium's touch emulation
      // scrolls it back into view later, under the next tap.)
      await page.fill(BATTERY, '48.20');
      await page.$eval(BATTERY, e => e.blur());
      assert(await page.$eval(SUMMARY, e => e.textContent) === 'Solar panel 5.0 W filled in below from the P1-Pro spec.', 'summary after an edit');
      assert(await sideways(page) <= 0, 'the node page scrolls sideways');
      if (SHOTS) {
        await page.locator(KIT_ROW).scrollIntoViewIfNeeded();
        await page.screenshot({ path: require('path').join(SHOTS, 'kits-n2-' + c.vp.width + 'x' + c.vp.height + (c.owner ? '-owner' : '') + '-' + c.theme + '.png') });
      }
      await tap(SUBMIT);
      if (c.owner) {
        await page.waitForFunction(() => /Saved/.test((document.querySelector('[data-testid="ac-form-status"]') || {}).textContent || ''), null, { timeout: 15000 });
        assert(canon(rec.owner.map(b => ({ details: b.details }))) === WANT_PRO, JSON.stringify(rec.owner));
      } else {
        await page.waitForSelector('[data-testid="ac-code"]', { timeout: 10000 });
        assert(canon(rec.posts) === WANT_PRO, JSON.stringify(rec.posts));
      }
      assert(errors.length === 0, errors.join('; '));
      await ctx.close();
    });
  }

  // Review N1 on PR #1353: a /station answer that comes after a kit was
  // chosen must keep the kit's values and ticks (detailsFields' prefill
  // skips kitAuto / powerAuto). Since #1348 no form reaches that window:
  // the section shows only once the first /station has answered, and the
  // owner's Edit is on the station card, drawn again after a Save only once
  // the new /station GET (view.station is cleared) has answered. Pinned
  // here: no Edit while that GET is out.
  const LATE = { hardware: P1, power: ['solar'], batteryWh: 100, solarW: 20 };
  await step('#1302 M3: after an owner Save, Edit waits for the new /station answer; then the P1-Pro keeps its pre-fill', async () => {
    const { ctx, page, rec, errors } = await newCtx({ owner: true, holdStationAfter: 1 });
    await page.goto(BASE + '/#/nodes/' + PK, { waitUntil: 'domcontentloaded' });
    await openOwnerEdit(page);
    // A first Save (a new height) draws the section again.
    await page.fill('[data-testid="ac-height"]', '20');
    await page.click(SUBMIT);
    await waitFor(() => rec.owner.length === 1, 'the first Save');
    await waitFor(() => rec.held.length >= 1, 'a /station GET after the Save');
    await page.waitForSelector(STATUS + ':has-text("Saved")', { timeout: 10000 });
    await page.waitForTimeout(300);
    assert(await page.locator('[data-testid="station-card-edit"]').count() === 0, 'Edit is there before /station answered');
    assert(await page.locator(PICKER).count() === 0, 'an edit form before /station answered');
    rec.releaseStation(LATE);
    await openOwnerEdit(page);
    await page.waitForFunction((x) => document.querySelector(x).value === '20.0', SOLAR, { timeout: 10000 });
    await page.check(KIT('p1-pro'));
    const f = await formState(page);
    assert(f.kit === 'p1-pro' && f.solar === '20.0' && f.solarBox && f.solarNote === '', 'P1-Pro over the pre-fill ' + JSON.stringify(f));
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  // Review N3 on PR #1353: an entry with exactly one kit chooses it with the
  // entry (plan D4). The entry is the test's own, served next to the real
  // catalogue; no real entry has one kit.
  const ONE_KIT = {
    key: 'test-one-kit-board', name: 'Test One Kit Board', maker: 'Test', group: 'esp', mcu: 'esp32-s3', radio: 'SX1262', repeaterCapable: true,
    kits: [{ id: 'only', name: 'Only (2 × 18650 included)', batteryWh: 25.9, solarW: 3,
      battery: { cells: 2, cellMah: 3600, cellV: 3.6, cellVSource: 'test fixture' }, source: 'test fixture' }],
  };
  await step('#1302 M3: hardware with exactly one kit chooses it with the entry; Neither / modified clears it', async () => {
    const { ctx, page, rec, errors } = await newCtx({ extraHardware: [ONE_KIT] });
    await openDetails(page);
    await page.fill(HW_SEARCH, 'Test One Kit');
    await page.waitForSelector(HW_SELECT + ' option[value="test-one-kit-board"]', { state: 'attached', timeout: 10000 });
    await page.selectOption(HW_SELECT, 'test-one-kit-board');
    let s = await st(page);
    assert(s === JSON.stringify({ row: true, kits: ['only', ''], kit: 'only', battery: '25.9', solar: '3.0', batteryBox: true, solarBox: true,
      batteryNote: 'Filled in from the Only spec (2 × 3600 mAh at 3.6 V). Change it if you modified the node.',
      solarNote: 'Filled in from the Only spec (3 W panel). Change it if you modified the node.' }), 'one kit ' + s);
    await summaryShown(page, 'Battery 25.9 Wh and solar panel 3.0 W filled in below from the Only spec.');
    await page.check(KIT('none'));
    s = await formState(page);
    assert(s.kit === '' && s.battery === '' && s.solar === '' && !s.batteryBox && !s.solarBox, 'Neither ' + JSON.stringify(s));
    await page.check(KIT('only'));
    await page.click(SUBMIT);
    await page.waitForSelector('[data-testid="ac-code"]', { timeout: 10000 });
    assert(canon(rec.posts) === canon([{ details: { power: ['solar', 'battery'], hardware: 'test-one-kit-board', batteryWh: 25.9, solarW: 3 } }]), JSON.stringify(rec.posts));
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  // Review I1 on PR #1353 (plan M3 on #1300): the observer's "Use" offers
  // the Kit row and never fills by itself, also for a one-kit entry.
  await step('#1302 M3: the observer\'s Use on a one-kit entry leaves the kit unchosen and the fields empty', async () => {
    const { ctx, page, rec, errors } = await newCtx({ extraHardware: [ONE_KIT], observer: { hardware: ONE_KIT.key, model: 'One Kit' } });
    await openDetails(page);
    await page.waitForSelector('[data-testid="ac-hardware-use"]:visible', { timeout: 10000 });
    await page.click('[data-testid="ac-hardware-use"]');
    assert(await page.inputValue(HW_SELECT) === ONE_KIT.key, 'Use did not select the entry');
    const s = await st(page);
    assert(s === JSON.stringify({ row: true, kits: ['only', ''], kit: null, battery: '', solar: '', batteryBox: false, solarBox: false, batteryNote: '', solarNote: '' }), 'Use ' + s);
    assert(await page.$eval(SUMMARY, e => e.hidden), 'a summary after Use');
    await page.click(SUBMIT);
    await page.waitForSelector('[data-testid="ac-code"]', { timeout: 10000 });
    assert(canon(rec.posts) === canon([{ details: { hardware: ONE_KIT.key } }]), JSON.stringify(rec.posts));
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  await browser.close();
  console.log(`\n#1300 M1 / #1302 M2 / M3 E2E: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
