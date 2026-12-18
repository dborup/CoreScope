#!/usr/bin/env node
/* #1303 M6 E2E: the My Mesh values in the customizer (AGENTS rule 8).
 *
 * Against a running server (BASE_URL, default http://localhost:13581) with
 * the summary, the observer list and the account stubbed. Real clicks and
 * taps from a cold #/home:
 *
 *   1. 1280x800, light and dark: Customize → Display → "My Mesh (Home)":
 *      axe on the block, 44 px controls. Changing the clock-skew floor, the
 *      default view, the trend windows and the map switch re-renders My
 *      Mesh at once (one rebuild for the floor and none for the rest, the
 *      List shows with only the hours-off clock marked and only its 24 h
 *      column, the map opens) with NO request to /api/ and no view= or map=
 *      written. A reload (cold) keeps all four. A link that names
 *      the other view and map=0 still wins, and a toggle back to the
 *      default drops the key from the URL. Export holds the section; Reset
 *      All brings the M2–M5 defaults back live (both clocks marked in the
 *      List again); importing the exported file restores them.
 *   1b. PR #1349 N4: at 1280x800 with K3 an observer, a change of the
 *      score floor alone (to just above its score, then just below it)
 *      marks and then unmarks K3's List row, one rebuild each, no request.
 *   2. 375x560 (touch), light and dark: More → Customize → Display by taps;
 *      the map switch and the floor apply live without a request (the floor
 *      only marks List rows, so on a phone it is a rebuild with nothing
 *      shown); the List default leaves a phone on the Overview; a reload
 *      keeps the values;
 *      no sideways scroll; 44 px controls.
 *   A markup-laden node name stays text throughout. The floors act on the
 *   List's status markers only: the overview's attention list was dropped
 *   (owner decision, 2026-12-16).
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1303-m6-customizer-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
const { AxeBuilder } = require('@axe-core/playwright');
const { summaryFor, postedKeys } = require('./tests/e2e-my-mesh-summary.js');

const BASE = process.env.BASE_URL || 'http://localhost:13581';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
function eq(a, b, m) {
  const x = JSON.stringify(a), y = JSON.stringify(b);
  if (x !== y) throw new Error((m || 'not equal') + ': got ' + x + ', want ' + y);
}
const pathOf = (u) => new URL(u).pathname;

const hex = (n) => n.toString(16).padStart(2, '0');
const K = (i) => hex(0xc0 + i).repeat(32);
const NOW = Date.now();
const iso = (agoMs) => new Date(NOW - agoMs).toISOString();
const XSS_NODE = '<img src=x onerror="window.__xss=1">Roof';
// 1x1 transparent PNG for map tiles.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

function entry(key, name, role, more) {
  const at = iso(60e3);
  return Object.assign({
    key, found: true, name, role, hasPosition: true, lat: 56.1, lon: 10.2,
    stats: { totalTransmissions: 5, totalObservations: 9, totalPackets: 5, packetsToday: 5, avgSnr: 4.5, lastHeard: at, lastAdvert: at, lastAdvertSource: 'window' },
    activity24h: null, days7: null, heard: { directCount: 0, relayCount: 0, top: [] },
    advertIntervals: null, clockSkew: null, station: null, battery: null,
  }, more || {});
}
// K1 owned, clock off by minutes (a medium item at the default floor);
// K2 watched, clock off by hours (high); K3 watched, fine.
const NODES = {
  [K(1)]: entry(K(1), XSS_NODE, 'repeater', { clockSkew: { severity: 'warning', skewSec: 400, sampleCount: 9 } }),
  [K(2)]: entry(K(2), 'Club room', 'room', { lat: 56.2, clockSkew: { severity: 'critical', skewSec: 7200, sampleCount: 9 } }),
  [K(3)]: entry(K(3), 'Hill', 'repeater', { lat: 56.3 }),
};
const KEYS = [1, 2, 3].map(K);
const LINKS = [{ pubkey: K(1), tier: 'verified' }];
const CHANGED = { defaultView: 'list', mapOpen: true, trends: '24h', skewFloor: 'critical' };
// PR #1349 N4: K3 as an observer, so it has a score (only with o.observer).
const OBSERVER = { id: K(3).toUpperCase(), name: 'Hill obs', last_seen: iso(30e3), first_seen: iso(30 * 86400e3), packet_count: 100, packetsLastHour: 3, lat: 56.3, lon: 10.2, hasPosition: true, nodeRole: 'repeater' };

async function newCtx(browser, o) {
  const touch = !!o.touch;
  const ctx = await browser.newContext({ viewport: o.viewport || { width: 1280, height: 800 }, hasTouch: touch, isMobile: touch, serviceWorkers: 'block' });
  await ctx.addInitScript(([theme]) => {
    try {
      if (!sessionStorage.getItem('e2e-init')) {
        sessionStorage.setItem('e2e-init', '1');
        localStorage.setItem('meshcore-theme', theme);
        localStorage.setItem('meshcore-user-level', 'experienced');
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      }
    } catch (_) {}
    const apply = () => document.documentElement && document.documentElement.setAttribute('data-theme', theme);
    apply();
    document.addEventListener('DOMContentLoaded', apply);
  }, [o.theme || 'light']);
  const rec = { api: [], summary: 0, health: 0, tiles: 0 };
  const json = (r, body) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  await ctx.route((u) => !String(u).startsWith(BASE), (r) => {
    if (r.request().resourceType() === 'image') { rec.tiles++; return r.fulfill({ status: 200, contentType: 'image/png', body: PNG }); }
    return r.continue();
  });
  await ctx.route((u) => String(u).startsWith(BASE) && pathOf(u).startsWith('/api/'), async (r) => {
    const req = r.request();
    const p = pathOf(req.url());
    rec.api.push(p);
    if (p === '/api/my-mesh/summary') { rec.summary++; return json(r, summaryFor(postedKeys(req), NODES)); }
    if (/^\/api\/nodes\/[^/]+\/health$/.test(p)) rec.health++;
    if (p === '/api/observers') return json(r, { observers: o.observer ? [OBSERVER] : [] });
    if (p === '/api/account/config') return json(r, { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200 });
    if (p === '/api/account') {
      return json(r, { identityPrefix: 'c1c1c1c1', identityName: 'Owner', signedInAt: NOW,
        myNodes: KEYS.map((k) => ({ pubkey: k, name: '', addedAt: 1 })), links: LINKS, limits: { maxMyNodes: 200 } });
    }
    return r.continue();
  });
  return { ctx, rec };
}
async function newPage(ctx) {
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|tile/i.test(m.text())) errors.push(m.text()); });
  page.on('dialog', (d) => d.accept());
  return { page, errors };
}
async function waitHome(page) {
  await page.waitForSelector('#myMeshOverview:not([hidden]) .mm-strip', { timeout: 15000 });
  // The account's links have arrived: the owned card has its badge.
  await page.waitForSelector('.my-node-card[data-key="' + K(1) + '"] .mnc-owner', { state: 'attached', timeout: 15000 });
}
async function openHome(page, hash) {
  await page.goto(BASE + '/' + (hash || '#/home'), { waitUntil: 'domcontentloaded' });
  await waitHome(page);
}
async function tap(page, loc, touch) {
  await loc.scrollIntoViewIfNeeded();
  if (touch) await loc.tap(); else await loc.click();
}
// The palette button, or on a phone the More sheet, then Customize; then a tab.
async function openTab(page, tab, touch) {
  if (!(await page.$('.cust-overlay:not(.hidden)'))) {
    if (touch) {
      await page.tap('[data-bottom-nav-tab="more"]');
      await page.waitForSelector('[data-mpa-mirror="customizeToggle"]', { state: 'visible', timeout: 5000 });
      await page.tap('[data-mpa-mirror="customizeToggle"]');
    } else await page.click('#customizeToggle');
    await page.waitForSelector('.cust-overlay:not(.hidden)', { timeout: 5000 });
  }
  await tap(page, page.locator('.cust-tab[data-tab="' + tab + '"]'), touch);
  await page.waitForSelector('.cust-panel[data-panel="' + tab + '"].active', { timeout: 4000 });
}
async function closeCustomizer(page, touch) {
  await tap(page, page.locator('.cust-close'), touch);
  await page.waitForFunction(() => !document.querySelector('.cust-overlay:not(.hidden)'), null, { timeout: 4000 });
}
const control = (page, key) => page.locator('[data-cv2-my-mesh="' + key + '"]');
async function pick(page, key, value, touch) {
  const c = control(page, key);
  await c.scrollIntoViewIfNeeded();
  if (touch) await c.tap(); else await c.click();
  await c.selectOption(value);
}
async function setBox(page, key, on, touch) {
  const c = control(page, key);
  if ((await c.isChecked()) !== on) await tap(page, c, touch);
}
// The List rows that carry an attention marker, by key (sorted).
const markedRows = (page) => page.$$eval('#myMeshList tr.mm-row', (rs) =>
  rs.filter((r) => r.querySelector('.mm-row-att')).map((r) => r.getAttribute('data-key')).sort());
// PR #1349 N2: count the full rebuilds (buildModel) the changes cause.
async function spyBuilds(page) {
  await page.evaluate(() => {
    const real = MyMeshOverview.buildModel;
    window.__mmBuilds = 0;
    MyMeshOverview.buildModel = function () { window.__mmBuilds++; return real.apply(this, arguments); };
  });
  return () => page.evaluate(() => window.__mmBuilds);
}
const hashOf = (page) => page.evaluate(() => location.hash);
const sideways = (page) => page.evaluate(() => document.scrollingElement.scrollWidth - document.scrollingElement.clientWidth);
const apiSince = (rec, mark) => rec.api.slice(mark);
const visible = (page, sel) => page.locator(sel).first().isVisible();

// Every control of the block is at least 44 px tall (the checkbox by its label row).
async function checkTargets(page) {
  const sizes = await page.$$eval('[data-cv2-my-mesh-section] select, [data-cv2-my-mesh-section] input[type="number"], [data-cv2-my-mesh-section] label[for="cv2-my-mesh-mapOpen"]',
    (els) => els.map((e) => [e.getAttribute('data-cv2-my-mesh') || e.getAttribute('for'), Math.round(e.getBoundingClientRect().height)]));
  eq(sizes.length, 5, 'controls');
  sizes.forEach(([k, h]) => assert(h >= 44, k + ' is ' + h + ' px tall'));
}
async function axe(page, theme) {
  const res = await new AxeBuilder({ page }).include('[data-cv2-my-mesh-section]').analyze();
  const bad = res.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  eq(bad.map((v) => v.id + ': ' + v.nodes.map((n) => n.target.join(' ')).join(', ')), [], 'axe (' + theme + ')');
}
async function exportJson(page, touch) {
  await openTab(page, 'export', touch);
  return JSON.parse(await page.$eval('#cv2ExportJson', (t) => t.value));
}

async function main() {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  const shots = process.env.SHOT_DIR || '';
  try {
    for (const theme of ['light', 'dark']) {
      await step('1280x800 ' + theme + ': live change without a request, reload, link wins, export, Reset All, import', async () => {
        const { ctx, rec } = await newCtx(browser, { theme });
        const { page, errors } = await newPage(ctx);
        await openHome(page);
        assert(!(await visible(page, '#myMeshMapBox')), 'the map starts closed');
        eq(rec.summary, 1, 'one summary request');
        // PR review: a map the viewer opened, whose URL write was lost (Safari
        // throttles replaceState), must survive a floor-only change.
        await tap(page, page.locator('[data-testid="my-mesh-map-toggle"]'), false);
        await page.waitForSelector('#myMeshMapBox', { state: 'visible', timeout: 5000 });
        await page.evaluate(() => history.replaceState(history.state, '', '#/home'));

        await openTab(page, 'display', false);
        await page.locator('[data-cv2-my-mesh-section]').scrollIntoViewIfNeeded();
        await checkTargets(page);
        await axe(page, theme);
        eq(await control(page, 'scoreFloor').inputValue(), '60');
        if (shots) await page.locator('[data-cv2-my-mesh-section]').screenshot({ path: shots + '/m6-customizer-1280-' + theme + '.png' });
        const mark = rec.api.length;
        const builds = await spyBuilds(page);

        await pick(page, 'skewFloor', 'critical', false);
        await page.waitForFunction(() => window.__mmBuilds >= 1, null, { timeout: 5000 });
        await page.waitForTimeout(500);
        assert(await visible(page, '#myMeshMapBox'), 'a floor change closed the map the viewer opened');
        eq(await builds(), 1, 'rebuilds for one floor change');
        await pick(page, 'defaultView', 'list', false);
        await page.waitForSelector('#myMeshList table.mm-list', { state: 'visible', timeout: 5000 });
        assert(!(await visible(page, '#myNodesGrid')), 'the cards gave way to the List');
        await page.waitForFunction(() => document.querySelectorAll('#myMeshList tr.mm-row').length === 3, null, { timeout: 5000 });
        eq(await markedRows(page), [K(2)], 'the critical floor reached the List: only the hours-off clock is marked');
        await pick(page, 'trends', '24h', false);
        await page.waitForSelector('#myMeshList table.mm-list.mm-hide-d7.mm-hide-snr', { timeout: 5000 });
        assert(await visible(page, '#myMeshList th.mm-col-h24'), '24 h column shown');
        assert(!(await visible(page, '#myMeshList th.mm-col-d7')), '7 d column hidden');
        assert(!(await visible(page, '#myMeshList th.mm-col-snr')), 'SNR column hidden');
        await setBox(page, 'mapOpen', true, false);
        await page.waitForSelector('#myMeshMapBox', { state: 'visible', timeout: 5000 });
        // The theme-refresh is debounced (300 ms): give a late request time to show.
        await page.waitForTimeout(800);
        eq(apiSince(rec, mark), [], 'API requests caused by the customizer changes');
        eq(await builds(), 1, 'rebuilds after view, trend and map changes (none of them reads the floors)');
        eq(await hashOf(page), '#/home', 'a default is not written to the URL');

        await closeCustomizer(page, false);
        if (shots) await page.screenshot({ path: shots + '/m6-home-list-1280-' + theme + '.png' });
        // A cold reload keeps every value.
        rec.summary = 0;
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#myMeshList table.mm-list.mm-hide-d7', { state: 'visible', timeout: 15000 });
        await page.waitForSelector('#myMeshMapBox', { state: 'visible', timeout: 15000 });
        await page.waitForSelector('#myMeshList tr.mm-row[data-key="' + K(1) + '"] .mm-owner, #myMeshList tr.mm-row[data-key="' + K(1) + '"] .mm-att-owner', { state: 'attached', timeout: 15000 });
        eq(await page.$$eval('#myMeshList tr.mm-row .mm-row-att', (ms) => ms.map((m) => m.closest('tr').getAttribute('data-key'))), [K(2)],
          'the critical floor after the reload: only the hours-off clock is marked');
        eq(rec.summary, 1, 'one summary request after the reload');
        eq(await hashOf(page), '#/home');

        // A link naming the other view and map=0 still wins; toggling back
        // to the viewer's default drops the key.
        await openHome(page, '#/home?view=overview&map=0');
        assert(await visible(page, '#myNodesGrid'), 'view=overview wins over the List default');
        assert(!(await visible(page, '#myMeshMapBox')), 'map=0 wins over the open default');
        await tap(page, page.locator('[data-testid="my-mesh-map-toggle"]'), false);
        await page.waitForFunction(() => !/map=/.test(location.hash));
        await tap(page, page.locator('.mm-view-btn[data-view="list"]'), false);
        await page.waitForFunction(() => !/view=/.test(location.hash));
        eq(await hashOf(page), '#/home', 'back at the defaults, the link is bare');

        // Export holds the section; Reset All brings the defaults back live;
        // importing the exported file restores the values.
        const exported = await exportJson(page, false);
        eq(exported.myMesh, CHANGED, 'exported myMesh');
        const mark2 = rec.api.length;
        await tap(page, page.locator('#cv2ResetAll'), false);
        await page.waitForSelector('#myNodesGrid', { state: 'visible', timeout: 5000 });
        await page.waitForSelector('#myMeshMapBox', { state: 'hidden', timeout: 5000 });
        // The default floor is back: both clocks are marked in the List.
        await tap(page, page.locator('.mm-view-btn[data-view="list"]'), false);
        await page.waitForFunction(() => document.querySelectorAll('#myMeshList tr.mm-row').length === 3, null, { timeout: 5000 });
        eq(await markedRows(page), [K(1), K(2)], 'both clocks marked at the default floor');
        const chooser = page.waitForEvent('filechooser');
        await page.click('#cv2ImportFile');
        await (await chooser).setFiles({ name: 'theme.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(exported)) });
        await page.waitForSelector('#myMeshList table.mm-list.mm-hide-d7', { state: 'visible', timeout: 5000 });
        await page.waitForSelector('#myMeshMapBox', { state: 'visible', timeout: 5000 });
        await page.waitForTimeout(800);
        eq(apiSince(rec, mark2).filter((p) => p.indexOf('/api/my-mesh') === 0 || p === '/api/observers' || p === '/api/stats'), [],
          'My Mesh data requests caused by Reset All and import');

        eq(rec.health, 0, '/health requests');
        assert(await page.evaluate(() => window.__xss === undefined), 'the markup-laden name ran');
        assert((await sideways(page)) <= 0, 'sideways scroll');
        eq(errors, [], 'page errors');
        await ctx.close();
      });
    }

    await step('1280x800: a score-floor change alone re-marks a List row (PR #1349 N4)', async () => {
      const { ctx, rec } = await newCtx(browser, { theme: 'light', observer: true });
      const { page, errors } = await newPage(ctx);
      await openHome(page);
      await tap(page, page.locator('.mm-view-btn[data-view="list"]'), false);
      await page.waitForFunction(() => document.querySelectorAll('#myMeshList tr.mm-row').length === 3, null, { timeout: 5000 });
      const row = '#myMeshList tr.mm-row[data-key="' + K(3) + '"]';
      await page.waitForFunction((sel) => /^\d+$/.test(document.querySelector(sel + ' .mm-col-score').textContent), row, { timeout: 15000 });
      const score = Number(await page.locator(row + ' .mm-col-score').innerText());
      assert(score > 1 && score < 100, 'K3 needs a score the floors can bracket: ' + score);
      await openTab(page, 'display', false);
      const input = control(page, 'scoreFloor');
      await input.scrollIntoViewIfNeeded();
      const builds = await spyBuilds(page);
      const mark = rec.api.length;
      const setFloor = async (v, want) => {
        const before = await builds();
        await input.fill(String(v));
        await input.evaluate((e) => e.blur());
        await page.waitForFunction((n) => window.__mmBuilds > n, before, { timeout: 5000 });
        await page.waitForTimeout(500);
        eq(await builds(), before + 1, 'one rebuild for the score floor ' + v);
        return (await markedRows(page)).includes(K(3)) === want;
      };
      assert(await setFloor(score + 1, true), 'the floor just above its score marks K3');
      eq(await page.locator(row + ' .mm-row-att').getAttribute('title'),
        'Observer score low: score ' + score + ' % (below ' + (score + 1) + ' %)', 'the marker names the score');
      // The cell shows the rounded score: one below it is under the raw score.
      assert(await setFloor(score - 1, false), 'the floor just below its score unmarks K3');
      eq(apiSince(rec, mark), [], 'API requests caused by the score floor');
      eq(errors, [], 'page errors');
      await ctx.close();
    });

    for (const theme of ['light', 'dark']) {
      await step('375x560 touch ' + theme + ': taps, live map and floor without a request, the List default stays Overview, reload', async () => {
        const { ctx, rec } = await newCtx(browser, { theme, touch: true, viewport: { width: 375, height: 560 } });
        const { page, errors } = await newPage(ctx);
        await openHome(page);
        const builds = await spyBuilds(page);
        await openTab(page, 'display', true);
        await page.locator('[data-cv2-my-mesh-section]').scrollIntoViewIfNeeded();
        await checkTargets(page);
        await axe(page, theme);
        if (shots) await page.locator('[data-cv2-my-mesh-section]').screenshot({ path: shots + '/m6-customizer-375-' + theme + '.png' });
        const mark = rec.api.length;
        await setBox(page, 'mapOpen', true, true);
        await pick(page, 'skewFloor', 'critical', true);
        await pick(page, 'defaultView', 'list', true);
        // A bad score is put back, a good one kept.
        const score = control(page, 'scoreFloor');
        await tap(page, score, true);
        await score.fill('70');
        await score.evaluate((e) => e.blur());
        // A bad value right after is put back to 70, the last one accepted
        // (not the 60 the debounced SITE_CONFIG still holds).
        await score.fill('101');
        await score.evaluate((e) => e.blur());
        await page.waitForFunction(() => document.querySelector('[data-cv2-my-mesh="scoreFloor"]').value === '70', null, { timeout: 3000 });
        await page.waitForSelector('#myMeshMapBox', { state: 'visible', timeout: 5000 });
        await page.waitForTimeout(800);
        // The two floor changes rebuild once each, or once together when the
        // debounced theme-refresh coalesces them (the 101 is refused).
        const b = await builds();
        assert(b >= 1 && b <= 2, 'rebuilds for the two floor changes: ' + b);
        eq(apiSince(rec, mark), [], 'API requests caused by the customizer changes');
        assert(await visible(page, '#myNodesGrid'), 'a phone stays on the Overview with a List default');
        assert(!(await page.locator('.mm-view-toggle').isVisible()), 'no view toggle on a phone');
        await closeCustomizer(page, true);
        if (shots) await page.screenshot({ path: shots + '/m6-home-375-' + theme + '.png', fullPage: false });

        rec.summary = 0;
        await page.reload({ waitUntil: 'domcontentloaded' });
        await waitHome(page);
        await page.waitForSelector('#myMeshMapBox', { state: 'visible', timeout: 15000 });
        assert(await visible(page, '#myNodesGrid'), 'the Overview after the reload');
        eq(await page.evaluate(() => JSON.parse(localStorage.getItem('cs-theme-overrides')).myMesh),
          { defaultView: 'list', mapOpen: true, skewFloor: 'critical', scoreFloor: 70 });
        eq(rec.summary, 1, 'one summary request after the reload');
        eq(rec.health, 0, '/health requests');
        eq(await hashOf(page), '#/home');
        assert((await sideways(page)) <= 0, 'sideways scroll');
        assert(await page.evaluate(() => window.__xss === undefined), 'the markup-laden name ran');
        eq(errors, [], 'page errors');
        await ctx.close();
      });
    }
  } finally {
    await browser.close();
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
