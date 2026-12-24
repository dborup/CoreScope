/**
 * E2E (#1017 M2): the station hardware picker in the owner's claim form,
 * the Hardware row of the node page's Station block and the hardware label
 * in the admin queue — against a running server with the CI fixture.
 *
 * GET /api/hardware is the real server's (the catalogue is embedded in the
 * binary and the route is not gated). The CI server runs with antenna
 * claims off, so the claim routes, GET /api/nodes/{pk}/station and the
 * observer record GET /api/observers/{PK} (the fixture's observers report
 * no model) are answered by Playwright in the shapes of
 * cmd/server/antenna_claims.go and ObserverResp; nothing is written.
 *
 * Asserts:
 *   1. perf: a node page whose /station names no hardware asks neither the
 *      catalogue nor the observer (+0 requests) while "Claim this node" is
 *      folded; opening it (accounts are off here, so step 1 of the #1306 M4
 *      stepper has the details fields) asks each once;
 *   2. the Station block: "Heltec v3 · ESP32-S3 · SX1262" as its first row
 *      with one catalogue request; other + model reads "Other · <model>";
 *      an unknown key gives no row (and a hardware-only answer no block);
 *   3. the picker: the catalogue and the observer asked once each; at most
 *      61 offered options in the ESP32 / nRF52 / Other MCU / Other / not
 *      listed optgroups, no GUI-only device; the search filters only after
 *      the 100 ms debounce and keeps the selected option; Use fills an
 *      empty field only, and is not offered over a /station value; an
 *      observer 404 offers nothing;
 *   4. the `other` choice shows the model field and a listed device hides
 *      it again; the body carries exactly the visible fields (the model
 *      only under other); a bad model is refused before any request;
 *   5. the admin queue shows the hardware label;
 *   6. phone 375x560 from a cold start on Home, real taps, and desktop
 *      1280x800: no sideways scroll, every picker control at least 44 px,
 *      the model field appears and disappears, the body is the visible
 *      fields;
 *   7. #1017 M3: saving the form keeps the approved radio, direction and
 *      power values from /station, each only while its rule holds.
 *   8. #1017 M4 (M3 review nit 3) and #1018 M2d: typing before a slow
 *      /station answers still keeps those values: every input the owner
 *      has not touched is pre-filled, a touched one stays as typed.
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-issue-1017-m2-e2e.js
 *   E2E_SHOTS=/some/dir … also writes screenshots for browser validation.
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOTS = process.env.E2E_SHOTS || '';
const ADMIN_KEY = 'e2e-antenna-admin-key-0123456789';
const REQ_ID = 'abcdef0123456789';
const CODE = '7KX9QM';
const SECTION = '[data-testid="antenna-claim"]';
const STATION = '[data-testid="ac-station"]';
const PICKER = '[data-testid="ac-hardware-row"]';
const SELECT = '[data-testid="ac-hardware"]';
const SEARCH = '[data-testid="ac-hardware-search"]';
const MODEL = '[data-testid="ac-hardware-model"]';
const OFFER = '[data-testid="ac-hardware-offer"]';
const USE = '[data-testid="ac-hardware-use"]';
const XSS = '<img src=x onerror="window.__xss=1">';
const OBSERVER = { id: '', name: 'Roof', model: 'Heltec V4.3 OLED', hardware: 'heltec-v4' };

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
  console.log(`\n=== #1017 M2 hardware picker against ${BASE} ===\n`);

  const nodes = await (await fetch(BASE + '/api/nodes?limit=500')).json();
  const list = nodes.nodes || [];
  const repeater = list.find(n => n.role === 'repeater' && n.lat && n.lon && n.name);
  assert(repeater, 'fixture needs a positioned repeater');
  const PK = repeater.public_key;
  const positioned = new Set(list.filter(n => (n.role === 'repeater' || n.role === 'room') && n.lat && n.lon).map(n => n.public_key));
  const catalogue = await (await fetch(BASE + '/api/hardware')).json();
  const offered = catalogue.entries.filter(e => e.repeaterCapable && !e.retired);

  // newCtx answers the claim API. o.station: the /station details; o.observer:
  // the observer answer (null: 404); o.admin: the admin claims.
  async function newCtx(o) {
    o = o || {};
    const ctx = await browser.newContext({
      viewport: o.viewport || { width: 1280, height: 800 },
      hasTouch: !!o.touch, isMobile: !!o.touch,
    });
    const rec = { hardware: 0, observer: [], station: 0, posts: [] };
    await ctx.route(u => pathOf(u) === '/api/antenna-claims/config', r => r.fulfill(json({ enabled: true, detailsEnabled: true })));
    // A role default, not an owner height: the station card (#1306) then
    // shows only what /station gives.
    await ctx.route(u => /^\/api\/nodes\/[0-9a-f]{64}\/antenna$/.test(pathOf(u)), r =>
      r.fulfill(json({ antennaM: 10, antennaSource: 'role-default', assumed: true })));
    await ctx.route(u => /^\/api\/nodes\/[0-9a-f]{64}\/station$/.test(pathOf(u)), async r => {
      rec.station++;
      if (o.stationDelayMs) await new Promise(res => setTimeout(res, o.stationDelayMs));
      return r.fulfill(json(o.station === undefined ? { details: null } : { details: o.station, approvedAt: Date.UTC(2026, 10, 1) }));
    });
    await ctx.route(u => /^\/api\/observers\/[^/]+$/.test(pathOf(u)), r => {
      const id = pathOf(r.request().url()).split('/').pop();
      rec.observer.push(id);
      if (o.observer === null) return r.fulfill(json({ error: 'Observer not found' }, 404));
      return r.fulfill(json(Object.assign({}, o.observer || OBSERVER, { id })));
    });
    await ctx.route(u => /^\/api\/nodes\/[0-9a-f]{64}\/antenna-claims$/.test(pathOf(u)), r => {
      rec.posts.push(JSON.parse(r.request().postData() || 'null'));
      return r.fulfill(json({ requestId: REQ_ID, code: CODE, expiresAt: Date.now() + 86400000, nameBudgetBytes: 23, suggestedName: 'Roof ' + CODE }, 202));
    });
    await ctx.route(u => /^\/api\/antenna-claims\/requests\//.test(pathOf(u)), r => r.fulfill(json({ status: 'pending' })));
    if (o.admin) {
      await ctx.route(u => pathOf(u) === '/api/admin/antenna-claims', r => {
        if (r.request().headers()['x-api-key'] !== ADMIN_KEY) return r.fulfill(json({ error: 'unauthorized' }, 401));
        const st = new URL(r.request().url()).searchParams.get('status');
        return r.fulfill(json({ claims: o.admin.filter(c => c.status === st), enabled: true, autoApprove: false }));
      });
    }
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
    // The real /api/hardware route (not mocked): count what the page asks.
    page.on('request', q => { if (pathOf(q.url()) === '/api/hardware') rec.hardware++; });
    const errors = [];
    page.on('pageerror', e => errors.push(String(e)));
    return { ctx, page, rec, errors };
  }

  async function openNode(page, pk, folded) {
    await page.goto(BASE + '/#/nodes/' + pk, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#nodeFullBody .node-full-card', { timeout: 15000 });
    await page.waitForSelector(SECTION + ':visible', { timeout: 15000 });
    if (!folded) await openClaimForm(page);
  }
  // #1306: on a node with no owner the claim is folded behind "Claim this
  // node"; tap (a phone's finger) or click it open: step 1 of the stepper
  // (#1306 M4), with the details fields (accounts are off here).
  async function openClaimForm(page, tap) {
    const sel = SECTION + ' [data-testid="ac-claim-open"]';
    await page.waitForSelector(sel);
    await (tap ? tap(sel) : page.click(sel));
    await page.waitForSelector(SECTION + ' [data-testid="ac-next"]:visible');
  }
  // getCode is the stepper's Next (step 1 → 2) and Get code (step 2).
  async function getCode(page, tap) {
    const click = tap || ((sel) => page.click(sel));
    await click(SECTION + ' [data-testid="ac-next"]');
    await page.waitForSelector(SECTION + ' [data-testid="ac-submit"]:visible');
    await click(SECTION + ' [data-testid="ac-submit"]');
  }
  async function openPicker(page) {
    await page.waitForSelector(PICKER + ':visible', { timeout: 10000 });
  }
  async function shot(page, name) {
    if (!SHOTS) return;
    await page.waitForFunction(() => document.getAnimations().every(a => a.playState !== 'running'));
    await page.locator(SECTION + ':visible, .ac-admin').first().screenshot({ path: require('path').join(SHOTS, name + '.png') });
  }
  const optionKeys = (page) => page.$$eval(SELECT + ' option', os => os.map(o => o.value).filter(Boolean));
  const stationRows = (page) => page.$$eval(STATION + ' [data-testid="station-card-row"]', rs => rs.map(r => [r.querySelector('dt').textContent, r.querySelector('dd').textContent]));
  // settle waits out every pending request the page may still make.
  const settle = (page) => page.waitForLoadState('networkidle').catch(() => {});

  // ── 1. +0 requests without hardware ─────────────────────────────────────
  await step('perf: a node page without hardware and the folded claim ask neither the catalogue nor the observer', async () => {
    const { ctx, page, rec, errors } = await newCtx({ station: { antennaType: 'omni', installation: 'mast' } });
    await openNode(page, PK, true);
    await page.waitForSelector(STATION + ':visible');
    await settle(page);
    const rows = await stationRows(page);
    assert(JSON.stringify(rows) === '[["Antenna","Omni"],["Installation","Mast"]]', JSON.stringify(rows));
    assert(rec.hardware === 0, '/api/hardware asked ' + rec.hardware + ' times');
    assert(rec.observer.length === 0, 'observer asked ' + rec.observer.length + ' times');
    // Opening the claim shows the details fields (accounts off): one each.
    await openClaimForm(page);
    await openPicker(page);
    await settle(page);
    assert(rec.hardware === 1 && rec.observer.length === 1, 'asked on open: ' + JSON.stringify(rec));
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  // ── 2. The Station block ────────────────────────────────────────────────
  await step('Station block: the Hardware row first, from one catalogue request', async () => {
    const { ctx, page, rec, errors } = await newCtx({ station: { hardware: 'heltec-v3', antennaType: 'omni' } });
    // The node page alone: the claim stays folded (its step 1 has the
    // details fields here, which ask the observer when opened, #1306 M4).
    await openNode(page, PK, true);
    await page.waitForFunction((s) => /Hardware/.test((document.querySelector(s) || {}).textContent || ''), STATION, { timeout: 10000 });
    const rows = await stationRows(page);
    assert(JSON.stringify(rows) === '[["Hardware","Heltec v3 · ESP32-S3 · SX1262"],["Antenna","Omni"]]', JSON.stringify(rows));
    await settle(page);
    assert(rec.hardware === 1, '/api/hardware asked ' + rec.hardware + ' times');
    assert(rec.observer.length === 0, 'the node page alone asked the observer');
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  await step('Station block: other + model as text, an unknown key no row, hardware-only unknown no block', async () => {
    let { ctx, page } = await newCtx({ station: { hardware: 'other', hardwareModel: XSS } });
    await openNode(page, PK);
    await page.waitForSelector(STATION + ':visible');
    let rows = await stationRows(page);
    assert(JSON.stringify(rows) === JSON.stringify([['Hardware', 'Other · ' + XSS]]), JSON.stringify(rows));
    assert(await page.evaluate(() => window.__xss === undefined), 'markup in the model ran');
    await ctx.close();
    ({ ctx, page } = await newCtx({ station: { hardware: 'no-such-board', installation: 'roof' } }));
    await openNode(page, PK);
    await page.waitForSelector(STATION + ':visible');
    rows = await stationRows(page);
    assert(JSON.stringify(rows) === '[["Installation","Roof"]]', JSON.stringify(rows));
    await ctx.close();
    ({ ctx, page } = await newCtx({ station: { hardware: 'no-such-board' } }));
    await openNode(page, PK);
    await settle(page);
    assert(await page.locator(STATION + ':visible').count() === 0, 'a Station block with nothing to show');
    await ctx.close();
  });

  // ── 3. The picker ───────────────────────────────────────────────────────
  await step('picker: one catalogue and one observer request, ≤ 61 options in four optgroups, no GUI-only device', async () => {
    const { ctx, page, rec, errors } = await newCtx();
    await openNode(page, PK);
    await openPicker(page);
    await page.waitForSelector(OFFER + ':visible');
    const keys = await optionKeys(page);
    assert(keys.length === offered.length && keys.length <= 61, keys.length + ' options');
    assert(JSON.stringify(keys.slice().sort()) === JSON.stringify(offered.map(e => e.key).sort()), 'options are not the repeater-capable entries');
    assert(keys.indexOf('lilygo-t-deck-pro') < 0, 'a GUI-only device offered');
    const groups = await page.$$eval(SELECT + ' optgroup', gs => gs.map(g => g.label));
    assert(JSON.stringify(groups) === '["ESP32","nRF52","Other MCU","Other / not listed"]', JSON.stringify(groups));
    const first = await page.$eval(SELECT + ' option', o => [o.value, o.textContent]);
    assert(JSON.stringify(first) === '["","Not given"]', JSON.stringify(first));
    assert(await page.$eval(SELECT + ' option[value="heltec-v3"]', o => o.textContent) === 'Heltec v3 · ESP32-S3 · SX1262', 'option text');
    // Folding the claim (Cancel) and opening it again reuses both answers.
    await page.click(SECTION + ' [data-testid="ac-cancel"]');
    await openClaimForm(page);
    await openPicker(page);
    await settle(page);
    assert(rec.hardware === 1, '/api/hardware asked ' + rec.hardware + ' times');
    assert(JSON.stringify(rec.observer) === JSON.stringify([PK.toUpperCase()]), 'observer asks: ' + JSON.stringify(rec.observer));
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  await step('picker: the search waits 100 ms, matches aliases, keeps the selected option and always offers other', async () => {
    const { ctx, page } = await newCtx();
    await openNode(page, PK);
    await openPicker(page);
    await page.selectOption(SELECT, 'heltec-v3');
    const before = (await optionKeys(page)).length;
    // Within the debounce the list is untouched.
    const early = await page.evaluate(([s, o]) => new Promise((res) => {
      const i = document.querySelector(s);
      i.value = 'lr2021';
      i.dispatchEvent(new Event('input', { bubbles: true }));
      const now = document.querySelectorAll(o + ' option').length;
      setTimeout(() => res([now, document.querySelectorAll(o + ' option').length]), 40);
    }), [SEARCH, SELECT]);
    assert(early[0] === before + 1 && early[1] === before + 1, 'rebuilt inside the debounce: ' + JSON.stringify(early) + ' of ' + (before + 1));
    await page.waitForFunction((o) => document.querySelectorAll(o + ' option').length < 10, SELECT, { timeout: 5000 });
    let keys = await optionKeys(page);
    assert(JSON.stringify(keys) === '["heltec-v3","seeed-sensecap-meshtracker-x1","other"]', JSON.stringify(keys));
    assert(await page.inputValue(SELECT) === 'heltec-v3', 'the selection was lost');
    // An observer model string (alias) finds its board.
    await page.fill(SEARCH, 'v4.3 oled');
    await page.waitForFunction((o) => !document.querySelector(o + ' option[value="seeed-sensecap-meshtracker-x1"]'), SELECT);
    keys = await optionKeys(page);
    assert(JSON.stringify(keys) === '["heltec-v3","heltec-v4","other"]', JSON.stringify(keys));
    await page.fill(SEARCH, 'zzzz');
    await page.waitForFunction((o) => !document.querySelector(o + ' option[value="heltec-v4"]'), SELECT);
    keys = await optionKeys(page);
    assert(JSON.stringify(keys) === '["heltec-v3","other"]', JSON.stringify(keys));
    await page.fill(SEARCH, '');
    await page.waitForFunction(([o, n]) => document.querySelectorAll(o + ' option').length === n, [SELECT, before + 1]);
    await ctx.close();
  });

  await step('picker: Use fills an empty field only; a /station value is never replaced; a 404 offers nothing', async () => {
    let { ctx, page, rec, errors } = await newCtx();
    await openNode(page, PK);
    await openPicker(page);
    await page.waitForSelector(OFFER + ':visible');
    const offer = await page.textContent(OFFER);
    assert(offer === 'Reported by this node: “Heltec V4.3 OLED” → Heltec v4 · ESP32-S3 · SX1262Use', offer);
    // Picking another board hides the offer; back to Not given shows it again.
    await page.selectOption(SELECT, 'heltec-v3');
    assert(await page.locator(OFFER + ':visible').count() === 0, 'offer shown over a chosen value');
    await page.selectOption(SELECT, '');
    await page.waitForSelector(OFFER + ':visible');
    await page.fill(SEARCH, 'nrf');
    await page.waitForFunction((o) => !document.querySelector(o + ' option[value="heltec-v4"]'), SELECT);
    await page.click(USE);
    assert(await page.inputValue(SELECT) === 'heltec-v4', 'Use did not fill: ' + await page.inputValue(SELECT));
    assert(await page.inputValue(SEARCH) === '', 'Use left the search that hid the board');
    assert(await page.locator(OFFER + ':visible').count() === 0, 'offer still shown after Use');
    await shot(page, 'picker-desktop-light');
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();

    // /station already names hardware: it is pre-filled and Use is not offered.
    ({ ctx, page, rec } = await newCtx({ station: { hardware: 'heltec-v3' } }));
    await openNode(page, PK);
    await openPicker(page);
    await page.waitForFunction((s) => document.querySelector(s).value === 'heltec-v3', SELECT);
    await settle(page);
    assert(rec.observer.length === 1, 'observer asked ' + rec.observer.length);
    assert(await page.locator(OFFER + ':visible').count() === 0, 'Use offered over the owner value');
    assert(await page.inputValue(SELECT) === 'heltec-v3', 'the owner value was replaced');
    await ctx.close();

    // Not an observer.
    ({ ctx, page, rec, errors } = await newCtx({ observer: null }));
    await openNode(page, PK);
    await openPicker(page);
    await settle(page);
    assert(rec.observer.length === 1, 'observer asked ' + rec.observer.length);
    assert(await page.locator(OFFER + ':visible').count() === 0, 'an offer without an observer');
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  // ── 4. other + model and the body ───────────────────────────────────────
  await step('other shows the model field, a listed device hides it; the body is the visible fields', async () => {
    const { ctx, page, rec } = await newCtx({ observer: null });
    await openNode(page, PK);
    await openPicker(page);
    assert(await page.locator(MODEL + ':visible').count() === 0, 'model field shown before other');
    await page.selectOption(SELECT, 'other');
    await page.waitForSelector(MODEL + ':visible');
    await page.fill(MODEL, 'Heltec CT62');
    await page.selectOption(SELECT, 'heltec-v3');
    await page.waitForSelector(MODEL, { state: 'hidden' });
    await getCode(page);
    await page.waitForSelector('[data-testid="ac-code"]');
    assert(JSON.stringify(rec.posts) === '[{"details":{"hardware":"heltec-v3"}}]', JSON.stringify(rec.posts));
    await page.click('[data-testid="ac-new"]');
    await openPicker(page);
    await page.selectOption(SELECT, 'other');
    await page.fill(MODEL, 'Heltec: CT62');
    await page.click(SECTION + ' [data-testid="ac-next"]');
    await page.waitForFunction(() => /Model name/.test(document.querySelector('[data-testid="ac-form-status"]').textContent));
    assert(await page.evaluate((m) => document.activeElement === document.querySelector(m), MODEL), 'the bad model is not focused');
    assert(rec.posts.length === 1, 'a bad model was sent');
    await page.fill(MODEL, 'Heltec CT62');
    await getCode(page);
    await page.waitForSelector('[data-testid="ac-code"]');
    assert(JSON.stringify(rec.posts[1]) === '{"details":{"hardware":"other","hardwareModel":"Heltec CT62"}}', JSON.stringify(rec.posts));
    await ctx.close();
  });

  // ── 5. The admin queue ──────────────────────────────────────────────────
  await step('admin queue: the hardware label, and the free-text model as text', async () => {
    const admin = [
      { id: '1111111111111111', pubkey: PK, name: 'Roof', role: 'repeater', status: 'proven', createdAt: 1, heightM: null,
        detailsOp: 'set', details: { antennaType: 'omni', hardware: 'heltec-v3' } },
      { id: '2222222222222222', pubkey: PK, name: 'Mast', role: 'repeater', status: 'proven', createdAt: 1, heightM: null, needsReview: true,
        detailsOp: 'set', details: { hardware: 'other', hardwareModel: XSS } },
    ];
    const { ctx, page, rec, errors } = await newCtx({ admin });
    await page.goto(BASE + '/#/tools/antenna-claims', { waitUntil: 'domcontentloaded' });
    await page.fill('[data-testid="ac-admin-key"]', ADMIN_KEY);
    await page.keyboard.press('Enter');
    const row = (id) => '.ac-item[data-claim-id="' + id + '"]';
    await page.waitForSelector(row('1111111111111111'));
    const a = await page.textContent(row('1111111111111111') + ' [data-part="details"]');
    assert(a === 'Station details: Omni · hardware Heltec v3 · ESP32-S3 · SX1262', a);
    const b = await page.textContent(row('2222222222222222') + ' [data-part="details"]');
    assert(b === 'Station details: hardware Other · model ' + XSS, b);
    assert(await page.evaluate(() => window.__xss === undefined), 'markup in the model ran');
    assert(rec.hardware === 1, '/api/hardware asked ' + rec.hardware + ' times');
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  // ── 6. Phone from Home with real taps, and desktop ──────────────────────
  // box checks one visible control: at least 44 px tall (and wide, for a
  // button) and inside the viewport.
  async function box(page, sel, vpWidth) {
    const b = await page.locator(sel).boundingBox();
    assert(b, sel + ' not visible');
    assert(b.height >= 44 && b.x >= 0 && b.x + b.width <= vpWidth + 0.5, sel + ' ' + JSON.stringify(b));
    if (sel === USE) assert(b.width >= 44, sel + ' narrow ' + JSON.stringify(b));
  }
  const sideways = (page) => page.evaluate(() => document.scrollingElement.scrollWidth - window.innerWidth);

  for (const theme of ['light', 'dark']) {
    await step('phone 375x560 ' + theme + ', cold start on Home, real taps: Use, other + model, the code', async () => {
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
      assert(rec.hardware === 0 && rec.observer.length === 0, 'asked before the details opened: ' + JSON.stringify(rec));
      await openClaimForm(page, (sel) => tap(sel));
      await page.waitForSelector(OFFER + ':visible', { timeout: 10000 });
      await box(page, USE, vp.width);
      await tap(SEARCH);
      await page.keyboard.type('heltec');
      await page.waitForFunction((o) => !document.querySelector(o + ' option[value="rak-4631"]'), SELECT);
      await tap(USE);
      assert(await page.inputValue(SELECT) === 'heltec-v4', 'Use did not fill');
      assert(await page.locator(OFFER + ':visible').count() === 0, 'offer still shown after Use');
      // Headless Chromium cannot drive the OS picker of a native select:
      // the select is tapped like a finger, then its value is chosen.
      await tap(SELECT);
      await page.selectOption(SELECT, 'other');
      await page.waitForSelector(MODEL + ':visible');
      await tap(MODEL);
      await page.keyboard.type('Heltec CT62');
      await tap(SELECT);
      await page.selectOption(SELECT, 'heltec-v3');
      await page.waitForSelector(MODEL, { state: 'hidden' });
      await tap(SELECT);
      await page.selectOption(SELECT, 'other');
      await page.waitForSelector(MODEL + ':visible');
      assert(await page.inputValue(MODEL) === 'Heltec CT62', 'the typed model was lost');
      for (const sel of [SEARCH, SELECT, MODEL]) await box(page, sel, vp.width);
      await shot(page, 'picker-375-' + theme);
      const side = await sideways(page);
      assert(side <= 0, 'the node page scrolls sideways by ' + side + ' px');
      await getCode(page, (sel) => tap(sel));
      await page.waitForSelector('[data-testid="ac-code"]', { timeout: 10000 });
      assert(JSON.stringify(rec.posts) === '[{"details":{"hardware":"other","hardwareModel":"Heltec CT62"}}]', JSON.stringify(rec.posts));
      assert(rec.hardware === 1 && rec.observer.length === 1, 'requests ' + JSON.stringify({ hardware: rec.hardware, observer: rec.observer.length }));
      assert(errors.length === 0, errors.join('; '));
      await ctx.close();
    });
  }

  await step('desktop 1280x800: every picker control ≥ 44 px, no sideways scroll, the body is the visible fields', async () => {
    const vp = { width: 1280, height: 800 };
    const { ctx, page, rec, errors } = await newCtx({ viewport: vp, station: { hardware: 'other', hardwareModel: 'CT62', antennaType: 'omni' } });
    await openNode(page, PK);
    await openPicker(page);
    await page.waitForFunction((s) => document.querySelector(s).value === 'other', SELECT);
    assert(await page.inputValue(MODEL) === 'CT62', 'the model was not pre-filled');
    for (const sel of [SEARCH, SELECT, MODEL]) await box(page, sel, vp.width);
    await page.selectOption(SELECT, '');
    await page.waitForSelector(MODEL, { state: 'hidden' });
    await page.waitForSelector(OFFER + ':visible');
    await box(page, USE, vp.width);
    await page.selectOption(SELECT, 'other');
    await page.waitForSelector(MODEL + ':visible');
    assert(await page.inputValue(MODEL) === 'CT62', 'the model was lost');
    const side = await sideways(page);
    assert(side <= 0, 'the node page scrolls sideways by ' + side + ' px');
    await shot(page, 'picker-desktop-other');
    // The other pre-filled details go along (one details unit, #898).
    await getCode(page);
    await page.waitForSelector('[data-testid="ac-code"]');
    assert(JSON.stringify(rec.posts) === '[{"details":{"antennaType":"omni","hardware":"other","hardwareModel":"CT62"}}]', JSON.stringify(rec.posts));
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  // ── 7. #1017 M3: a details set replaces every field, so saving the
  // form keeps the approved radio, direction and power values (pre-filled
  // into their inputs since #1018 M2d), each only while its rule holds.
  await step('#1017 M3: saving the form keeps the approved radio, direction and power values while their rule holds', async () => {
    const station = { antennaType: 'yagi', power: ['solar', 'battery'], txPowerDbm: 27.5, cableLossDb: 0,
      azimuthDeg: 135, beamwidthDeg: 40, batteryWh: 33.3, solarW: 20 };
    const TYPE = '[data-testid="ac-antenna-type"]';
    const { ctx, page, rec, errors } = await newCtx({ observer: null, station });
    await openNode(page, PK);
    await openPicker(page);
    await page.waitForFunction((s) => document.querySelector(s).value === 'yagi', TYPE);
    // Untouched pre-filled details are not sent again (#1306 M4): choosing
    // the same antenna type touches them.
    await page.selectOption(TYPE, 'yagi');
    await getCode(page);
    await page.waitForSelector('[data-testid="ac-code"]');
    assert(JSON.stringify(rec.posts[0]) === '{"details":{"antennaType":"yagi","power":["solar","battery"],"txPowerDbm":27.5,"cableLossDb":0,' +
      '"azimuthDeg":135,"beamwidthDeg":40,"batteryWh":33.3,"solarW":20}}', JSON.stringify(rec.posts));
    // An omni antenna drops the direction; unticking battery drops the Wh.
    await page.click('[data-testid="ac-new"]');
    await openPicker(page);
    await page.waitForFunction((s) => document.querySelector(s).value === 'yagi', TYPE);
    await page.selectOption(TYPE, 'omni');
    await page.uncheck('[data-testid="ac-power-battery"]');
    await getCode(page);
    await page.waitForSelector('[data-testid="ac-code"]');
    assert(JSON.stringify(rec.posts[1]) === '{"details":{"antennaType":"omni","power":["solar"],"txPowerDbm":27.5,"cableLossDb":0,"solarW":20}}',
      JSON.stringify(rec.posts));
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  // ── 8. #1017 M4 (M3 review nit 3), #1018 M2d: an owner who starts
  // typing before /station answers keeps the approved values. Since M2d
  // the M3 values have inputs, so each input is pre-filled unless the owner
  // has touched it: the typed gain and TX power stay as typed, and the
  // antenna type, power and cable loss are filled from /station.
  await step('#1017 M4: typing before /station answers still keeps the approved radio values', async () => {
    const station = { antennaType: 'omni', power: ['mains'], txPowerDbm: 27.5, cableLossDb: 0 };
    const { ctx, page, rec, errors } = await newCtx({ observer: null, station, stationDelayMs: 1500 });
    // #1306: the owner section waits for /station before it shows (a 404
    // keeps it hidden), so on the first draw the answer is in before the
    // form opens; this pins the pre-fill and the typed values staying.
    // The node page's station card and the form share the one answer.
    await openNode(page, PK);
    await openPicker(page);
    await page.fill('[data-testid="ac-gain"]', '6.5');
    await page.fill('[data-testid="ac-txPowerDbm"]', '20');
    assert(rec.posts.length === 0, 'posted early');
    await page.waitForTimeout(2000); // past the delayed /station answer
    assert(rec.station > 0, '/station never asked');
    assert(await page.inputValue('[data-testid="ac-gain"]') === '6.5', 'the typed gain was overwritten');
    assert(await page.inputValue('[data-testid="ac-txPowerDbm"]') === '20', 'the typed TX power was overwritten');
    assert(await page.inputValue('[data-testid="ac-cableLossDb"]') === '0.0', 'the cable loss was not pre-filled');
    await getCode(page);
    await page.waitForSelector('[data-testid="ac-code"]');
    const body = JSON.stringify(rec.posts[0]);
    assert(body === '{"details":{"antennaType":"omni","gainDbi":6.5,"power":["mains"],"txPowerDbm":20,"cableLossDb":0}}', body);
    assert(errors.length === 0, errors.join('; '));
    await ctx.close();
  });

  await browser.close();
  console.log(`\n#1017 M2 E2E: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
