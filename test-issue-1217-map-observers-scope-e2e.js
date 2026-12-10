#!/usr/bin/env node
/**
 * E2E (#1217): on the Map, the observer markers and the legend's observer
 * count follow the Area and DAGI filters, as the node markers do. Real Go
 * server, unmocked.
 *
 * The suite starts its own server (CORESCOPE_SERVER_BIN) on a migrated copy
 * of test-fixtures/e2e-fixture.db (or E2E_FIXTURE_DB) seeded with
 * test-fixtures/seed-1217-map-observer-scope.sql and one configured area,
 * T1217, a small box around Holstebro. Seed observers (see the SQL): with a
 * node position in Holstebro, Viborg east and Struer (upper-case id), all in
 * Vestjylland 218544; in Randers and Aarhus (Østjylland); one with no node
 * row; one #1122 approximate (≈ 8000). The fixture's own observers are in
 * California. Nothing leaves the machine. Ports from E2E_PORT_BASE (default
 * 13900).
 *
 * Asserts, in light and dark:
 *   1. 1280x800, cold #/map?landsdel=218544: the drawn observer markers are
 *      exactly Holstebro, Viborg east and Struer; Randers, Aarhus, the
 *      approximate one and every fixture observer are absent (the unscoped
 *      /api/observers lists positioned fixture observers). The legend's
 *      observer count equals the drawn count. Exactly one /api/observers
 *      request, carrying landsdel=218544, and the same /api/* requests as a
 *      cold #/map without a filter.
 *   2. Clear by a click on the DAGI ✕: every positioned observer is back,
 *      the legend count equals the drawn (non-approximate) count, the hash
 *      has no landsdel= and the last /api/observers request has no scope.
 *   3. Cold start with the area T1217 saved (the Area filter keeps its
 *      choice in localStorage, not in the hash): only Holstebro. Then
 *      #/map?landsdel=218544 with it: still only Holstebro (the
 *      intersection), and with landsdel=218546 none (not the union).
 *   4. 375x560 with touch, cold #/map, real taps: open the controls, the
 *      DAGI trigger, the Landsdel tab, Vestjylland. The markers are as in
 *      (1); the reopened panel's legend count equals the drawn count. Clear
 *      by taps: all back. Then the Area picker by taps: T1217 gives only
 *      Holstebro, "All" brings all back.
 *   5. 375x560, reload of #/map?landsdel=218544: the same filtered set with
 *      no interaction.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-issue-1217-map-observers-scope-e2e.js
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');
const { requiredFile, stop, startServer } = require('./tests/e2e-1055-live');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const SEED = 'test-fixtures/seed-1217-map-observer-scope.sql';
const AREAS = {
  T1217: { label: 'T1217 Holstebro', polygon: [[56.30, 8.50], [56.42, 8.50], [56.42, 8.75], [56.30, 8.75]] },
};
const VEST = '218544';
const OEST = '218546';
const N = (s) => 'E2E 1217 Obs ' + s;
const IN_VEST = [N('Holstebro'), N('Struer'), N('Viborg east')].sort();
const ALL_SEED_POSITIONED = [N('Aarhus'), N('Holstebro'), N('Randers'), N('Struer'), N('Viborg east')].sort();

let passed = 0, failed = 0, srv = null;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) {
    failed++; console.error('  ❌ ' + name + ': ' + (e && e.stack || e));
    if (srv && (srv.child.exitCode !== null || srv.child.signalCode !== null)) console.error('server exited:\n' + srv.log().slice(-3000));
  }
}

async function newPage(browser, base, theme, viewport, touch, area) {
  const context = await browser.newContext({ viewport, hasTouch: !!touch, isMobile: !!touch, serviceWorkers: 'block' });
  await context.addInitScript(([t, a]) => {
    localStorage.setItem('meshcore-theme', t);
    localStorage.setItem('meshcore-map-clustering', 'false');
    if (a) localStorage.setItem('meshcore-area-filter', a);
    ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
      .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
  }, [theme, area || '']);
  // Map tiles never leave the machine.
  await context.route(u => !String(u).startsWith(base), r => r.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  page._errors = [];
  page._api = [];
  page.on('pageerror', e => page._errors.push(String(e)));
  page.on('request', r => {
    const u = new URL(r.url());
    if (u.pathname.startsWith('/api/')) page._api.push(u);
  });
  return page;
}

async function loaded(page) {
  await page.waitForFunction(() => { const m = document.getElementById('leaflet-map'); return m && m.getAttribute('data-loaded') === 'true'; });
}

// Reload the map's data and wait until it is drawn again.
async function reloaded(page, fn) {
  await page.evaluate(() => document.getElementById('leaflet-map').setAttribute('data-loaded', 'false'));
  await fn();
  await loaded(page);
}

// The drawn observer markers: real ones by name, approximate ones apart
// (window._mapDrawnMarkers: a divIcon's alt never reaches the DOM).
function drawn(page) {
  return page.evaluate(() => {
    const real = [], approx = [];
    window._mapDrawnMarkers().forEach(({ alt }) => {
      let m = /^(.*) \(observer\)$/.exec(alt || '');
      if (m) { real.push(m[1]); return; }
      m = /^(.*) \(observer, approximate /.exec(alt || '');
      if (m) approx.push(m[1]);
    });
    return { real: real.sort(), approx: approx.sort() };
  });
}
const seedOnly = (names) => names.filter(n => n.indexOf('E2E 1217 ') === 0);

function legendCount(page) {
  return page.evaluate(() => {
    const l = document.querySelector('#mcRoleChecks label[for="mcRole_observer"]');
    const m = l && /\((\d+)\)/.exec(l.textContent);
    return m ? Number(m[1]) : -1;
  });
}

const observerReqs = (page) => page._api.filter(u => u.pathname === '/api/observers');
const scopeOf = (u) => ['area', 'kommune', 'landsdel', 'dkregion', 'postnr']
  .filter(p => u.searchParams.has(p)).map(p => p + '=' + u.searchParams.get(p)).join('&');

async function shot(page, name) { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '1217-' + name + '.png') }); }

async function openPanel(page) {
  const vis = await page.locator('#mapDagiFilter .dagi-trigger').isVisible().catch(() => false);
  if (!vis) await tapWhenSettled(page, '#mapControlsToggle', { minHeight: 36 }); // the 36 px gear
  await page.waitForSelector('#mapDagiFilter .dagi-trigger', { state: 'visible' });
}

async function legendAfterOpen(page, touch) {
  if (touch) await openPanel(page);
  else if (!(await page.locator('#mcRoleChecks').isVisible())) await page.click('#mapControlsToggle');
  await page.waitForSelector('#mcRoleChecks label[for="mcRole_observer"]', { state: 'visible' });
  return legendCount(page);
}

(async () => {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1217-'));
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  try {
    srv = await startServer(serverBin, path.join(scratch, 'srv'), AREAS, SEED);
    const BASE = srv.base;
    const desk = { width: 1280, height: 800 };
    const phone = { width: 375, height: 560 };

    // The server answers as the map expects before any browser runs.
    await step('API: /api/observers?landsdel=218544 lists exactly the Vestjylland seed observers', async () => {
      const r = await fetch(BASE + '/api/observers?landsdel=' + VEST);
      const names = (await r.json()).observers.map(o => o.name).sort();
      assert.deepEqual(names, IN_VEST);
    });

    for (const theme of ['light', 'dark']) {
      await step(`1280x800 ${theme}: cold #/map?landsdel=${VEST} draws only its observers; clear brings all back`, async () => {
        // The unfiltered cold start, for the request comparison and the full set.
        const plain = await newPage(browser, BASE, theme, desk);
        const plainObs = plain.waitForResponse(r => new URL(r.url()).pathname === '/api/observers');
        await plain.goto(BASE + '/#/map', { waitUntil: 'domcontentloaded' });
        await loaded(plain);
        const all = await drawn(plain);
        assert.deepEqual(seedOnly(all.real), ALL_SEED_POSITIONED, 'unfiltered seed markers');
        // The unscoped list the map got holds positioned fixture observers
        // besides the seed's, so the filtered set below must have dropped
        // them. Asserted on the response, not on observer-only markers: an
        // observer whose own node is inside the Map's 30-day window is drawn
        // as a node marker, and that depends on the fixture's age (CI
        // freshens it).
        const plainResp = await plainObs;
        assert.equal(scopeOf(new URL(plainResp.url())), '', 'the unfiltered map asked for a scoped list');
        const others = (await plainResp.json()).observers
          .filter(o => o.hasPosition && String(o.name || '').indexOf('E2E 1217 ') !== 0);
        assert(others.length > 0, 'the unscoped /api/observers lists no positioned fixture observer');
        assert.deepEqual(all.approx, [N('Approx')], 'unfiltered approximate markers');
        const plainPaths = plain._api.map(u => u.pathname).sort();
        await plain.context().close();

        const page = await newPage(browser, BASE, theme, desk);
        await page.goto(BASE + '/#/map?landsdel=' + VEST, { waitUntil: 'domcontentloaded' });
        await loaded(page);
        const got = await drawn(page);
        assert.deepEqual(got.real, IN_VEST, 'filtered observer markers');
        assert.deepEqual(got.approx, [], 'an approximate observer drawn under a filter');
        assert.equal(await legendAfterOpen(page, false), got.real.length, 'legend count vs drawn');
        const obs = observerReqs(page);
        assert.equal(obs.length, 1, 'observer requests: ' + obs.map(String).join(' '));
        assert.equal(scopeOf(obs[0]), 'landsdel=' + VEST, 'observer request scope');
        // The same requests as the plain start, plus the selected landsdel's
        // outline (#740 M3b draws it with or without this change).
        assert.deepEqual(page._api.map(u => u.pathname).sort(), plainPaths.concat('/api/config/dagi/polygons').sort(),
          'the filtered start makes other /api requests than the plain one');
        await shot(page, `desk-${theme}-landsdel`);

        page._api.length = 0;
        await reloaded(page, () => page.click('#mapDagiFilter .dagi-clear'));
        await page.waitForFunction(() => !/landsdel=/.test(location.hash));
        const back = await drawn(page);
        assert.deepEqual(back.real, all.real, 'after clear');
        assert.deepEqual(back.approx, [N('Approx')], 'approximate marker after clear');
        assert.equal(await legendCount(page), back.real.length, 'legend count after clear');
        const last = observerReqs(page).pop();
        assert(!last || scopeOf(last) === '', 'the cleared map asked for a scoped list: ' + last);
        assert.deepEqual(page._errors, []);
        await shot(page, `desk-${theme}-cleared`);
        await page.context().close();
      });

      await step(`1280x800 ${theme}: saved area T1217 alone, and with a landsdel: the intersection`, async () => {
        const page = await newPage(browser, BASE, theme, desk, false, 'T1217');
        await page.goto(BASE + '/#/map', { waitUntil: 'domcontentloaded' });
        await loaded(page);
        assert.deepEqual((await drawn(page)).real, [N('Holstebro')], 'area T1217');
        assert.equal(scopeOf(observerReqs(page).pop()), 'area=T1217');
        assert.equal(await legendAfterOpen(page, false), 1, 'legend under T1217');
        await shot(page, `desk-${theme}-area`);
        await page.context().close();

        for (const [ld, want] of [[VEST, [N('Holstebro')]], [OEST, []]]) {
          const p2 = await newPage(browser, BASE, theme, desk, false, 'T1217');
          await p2.goto(BASE + '/#/map?landsdel=' + ld, { waitUntil: 'domcontentloaded' });
          await loaded(p2);
          const d = await drawn(p2);
          assert.deepEqual(d.real, want, 'T1217 + landsdel ' + ld);
          assert.deepEqual(d.approx, []);
          assert.equal(scopeOf(observerReqs(p2).pop()), 'area=T1217&landsdel=' + ld);
          await p2.context().close();
        }
      });

      await step(`375x560 ${theme}, cold #/map, real taps: Landsdel Vestjylland, clear, then the Area picker`, async () => {
        const page = await newPage(browser, BASE, theme, phone, true);
        await page.goto(BASE + '/#/map', { waitUntil: 'domcontentloaded' });
        await loaded(page);
        const all = await drawn(page);
        assert.deepEqual(seedOnly(all.real), ALL_SEED_POSITIONED, 'phone unfiltered');

        await openPanel(page);
        await tapWhenSettled(page, '#mapDagiFilter .dagi-trigger');
        await page.waitForSelector('#mapDagiFilter .dagi-panel', { state: 'visible' });
        await page.evaluate(() => {
          const t = Array.from(document.querySelectorAll('#mapDagiFilter .dagi-tab')).find(b => /Landsdel/.test(b.textContent));
          t.setAttribute('data-e2e', 'landsdel-tab');
        });
        await tapWhenSettled(page, '[data-e2e="landsdel-tab"]');
        await page.waitForFunction(() => Array.from(document.querySelectorAll('#mapDagiFilter .dagi-option'))
          .some(o => o.offsetParent && o.textContent === 'Vestjylland'));
        await page.evaluate(() => Array.from(document.querySelectorAll('#mapDagiFilter .dagi-option'))
          .find(o => o.offsetParent && o.textContent === 'Vestjylland').setAttribute('data-e2e', 'vest'));
        await shot(page, `phone-${theme}-sheet`);
        await reloaded(page, () => tapWhenSettled(page, '[data-e2e="vest"]'));
        await page.waitForFunction(v => location.hash.indexOf('landsdel=' + v) >= 0, VEST);
        const got = await drawn(page);
        assert.deepEqual(got.real, IN_VEST, 'phone filtered');
        assert.deepEqual(got.approx, []);
        assert.equal(scopeOf(observerReqs(page).pop()), 'landsdel=' + VEST);
        await shot(page, `phone-${theme}-filtered`);
        assert.equal(await legendAfterOpen(page, true), got.real.length, 'phone legend vs drawn');
        await shot(page, `phone-${theme}-legend`);

        await reloaded(page, () => tapWhenSettled(page, '#mapDagiFilter .dagi-clear', { minHeight: 24 }));
        await page.waitForFunction(() => !/landsdel=/.test(location.hash));
        assert.deepEqual((await drawn(page)).real, all.real, 'phone after clear');

        // The Area menu's rows are 27 px tall on a phone (as on master), so
        // the taps below accept a 24 px row.
        await openPanel(page);
        await tapWhenSettled(page, '#mapAreaFilter .region-dropdown-trigger');
        await page.waitForSelector('#mapAreaFilter [data-area="T1217"]', { state: 'visible' });
        await reloaded(page, () => tapWhenSettled(page, '#mapAreaFilter [data-area="T1217"]', { minHeight: 24 }));
        assert.deepEqual((await drawn(page)).real, [N('Holstebro')], 'phone area T1217');
        assert.equal(scopeOf(observerReqs(page).pop()), 'area=T1217');
        await shot(page, `phone-${theme}-area`);
        await openPanel(page);
        await tapWhenSettled(page, '#mapAreaFilter .region-dropdown-trigger');
        await page.waitForSelector('#mapAreaFilter [data-area="__all__"]', { state: 'visible' });
        await reloaded(page, () => tapWhenSettled(page, '#mapAreaFilter [data-area="__all__"]', { minHeight: 24 }));
        assert.deepEqual((await drawn(page)).real, all.real, 'phone after area All');
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= 375), 'sideways scroll');
        assert.deepEqual(page._errors, []);
        await page.context().close();
      });

      await step(`375x560 ${theme}: reload of #/map?landsdel=${VEST} is filtered with no interaction`, async () => {
        const page = await newPage(browser, BASE, theme, phone, true);
        await page.goto(BASE + '/#/map?landsdel=' + VEST, { waitUntil: 'domcontentloaded' });
        await loaded(page);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await loaded(page);
        const got = await drawn(page);
        assert.deepEqual(got.real, IN_VEST, 'after reload');
        assert.deepEqual(got.approx, []);
        await page.context().close();
      });
    }
  } finally {
    await browser.close();
    await stop(srv && srv.child);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
