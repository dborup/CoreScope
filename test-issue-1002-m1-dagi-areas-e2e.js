#!/usr/bin/env node
/* Issue #1002 M1 — Analytics › Areas (DAGI): the overview of one area.
 *
 * Against the real Go server: its real /api/config/dagi and its real
 * GET /api/analytics/dagi-area. The fixture has no node inside Denmark, so
 * the real answers are zeros; one case answers the overview request itself,
 * in the server's shape, to check a populated card. The privacy invariant
 * (an area's node count is /api/nodes' total) is the Go test
 * TestDagiAreaNodesMatchNodeList; here the tab's Nodes card is checked
 * against /api/nodes for the same param.
 *
 *  1. Phone 375x560, light and dark, cold start on #/analytics with real
 *     taps only: the Areas (DAGI) button shows (DAGI is on), a tap opens the
 *     tab with the filter note and the prompt and sends no overview request;
 *     the DAGI trigger opens the sheet, "aar" and a tap on Aarhus put
 *     tab=dagi-areas&kommune=0751 in the URL and send exactly one request,
 *     kommune=0751; the card is "Aarhus" with the server's numbers and the
 *     Nodes card equals /api/nodes?kommune=0751; no sideways scroll.
 *  2. Phone deep link #/analytics?tab=dagi-areas&kommune=0751 with an
 *     answered overview: every stat card, the two sparklines, the busiest
 *     list (ranks drawn, 44 px rows, a real tap opens the node page), the
 *     notices and the credit, which scrolls clear of the bottom nav,
 *     with no sideways scroll and the cards two per row.
 *  3. Unknown code: #/analytics?tab=dagi-areas&kommune=9999 sends nothing
 *     with 9999, drops it from the URL and shows the prompt.
 *  4. Tabs (with #740 M3c's control on every tab): no "does not apply"
 *     notice on this tab, the selection stays on Roles (with M3c's notice),
 *     coming back asks once, and the ✕ shows the prompt with no request.
 *  5. DAGI off (/api/config/dagi enabled:false): the button stays hidden,
 *     a deep link says DAGI is off and sends no overview request.
 *  6. Desktop 1440x900: the deep link renders the card; the Region pills
 *     stay, the request carries no region, area or window param, and a
 *     Region pick sends no new request.
 *
 * Screenshots for the PR's browser validation go to DAGI_SHOTS_DIR when set.
 * Defaults to localhost:13581 — NEVER point at prod (AGENTS.md). CI sets BASE_URL.
 * Run: BASE_URL=http://localhost:13581 node test-issue-1002-m1-dagi-areas-e2e.js
 */
'use strict';
const path = require('path');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOTS = process.env.DAGI_SHOTS_DIR || '';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

// An overview in the server's shape (curled from a local server over a
// seeded DB; numbers synthetic).
function answer() {
  return {
    layer: 'kommune', param: 'kommune', generatedAt: new Date().toISOString(), windowFrom: new Date(Date.now() - 864e5).toISOString(),
    windowTo: new Date().toISOString(), partialWindow: false, coveredHours: 24,
    credit: 'Indeholder data fra Klimadatastyrelsen, DAGI', region: { code: '1082', name: 'Region Midtjylland' },
    row: { code: '0751', name: 'Aarhus', areaKm2: 468.9, nodes: 87, repeaters: 71, rooms: 9, companions: 5, sensors: 2, otherRoles: 0,
      active: 64, degraded: 15, silent: 8, new7d: 3, observers: 12, heard: 14233, relayed: 9001, avgHopsHeard: 4.24, avgHopsRelayed: 3.96, repeatersPer100Km2: 15.14 },
    heardPerHour: Array.from({ length: 24 }, (_, i) => 300 + (i % 6) * 40), relayedPerHour: Array.from({ length: 24 }, (_, i) => 200 + (i % 4) * 30),
    busiestRepeaters: [], // filled from a real fixture node below
    totals: { nodes: 200, unpositioned: 19, outsideDenmark: 181 },
  };
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1002 M1 Areas (DAGI) tab against ${BASE} ===\n`);
  const errors = [];

  async function cold(viewport, touch, theme) {
    const ctx = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch });
    await ctx.addInitScript((t) => {
      try {
        localStorage.setItem('meshcore-theme', t);
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
          .forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      } catch (_) {}
    }, theme || 'light');
    const page = await ctx.newPage();
    page.setDefaultTimeout(20000);
    page.on('console', (m) => { if (m.type() === 'error' && !/tile|net::ERR|Failed to load resource/i.test(m.text())) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    const areaReqs = [];
    page.on('request', (r) => { if (/\/api\/analytics\/dagi-area\?/.test(r.url())) areaReqs.push(r.url()); });
    return { ctx, page, areaReqs };
  }
  async function shot(page, name) { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png'), fullPage: false }); }
  const tabShown = (page) => page.waitForSelector('[data-testid="dagi-areas-tab"]', { state: 'visible' });
  const cardShown = (page) => page.waitForSelector('.analytics-dagi-card', { state: 'visible' });
  const stat = (page, key) => page.evaluate((k) => {
    const c = document.querySelector('.analytics-dagi-card [data-stat="' + k + '"] .stat-value');
    return c ? c.textContent : null;
  }, key);
  const noSideways = (page, w) => page.evaluate((width) => document.documentElement.scrollWidth <= width, w);

  for (const theme of ['light', 'dark']) {
    await step(`375x560 ${theme}, cold start, real taps: open Areas (DAGI), pick Aarhus, see its card`, async () => {
      const { ctx, page, areaReqs } = await cold({ width: 375, height: 560 }, true, theme);
      await page.goto(BASE + '/#/analytics', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.tab-btn[data-tab="dagi-areas"]:not([hidden])', { state: 'attached' });
      await tapWhenSettled(page, '.tab-btn[data-tab="dagi-areas"]', { minHeight: 24 });
      await tabShown(page);
      await page.waitForSelector('.analytics-dagi-prompt', { state: 'visible' });
      assert(await page.evaluate(() => /tab=dagi-areas/.test(location.hash)), 'hash ' + await page.evaluate(() => location.hash));
      const note = await page.evaluate(() => document.querySelector('.analytics-dagi-note').textContent);
      assert(/Region and time-window filters do not apply/.test(note), 'note: ' + note);
      assert(areaReqs.length === 0, 'an overview request with nothing picked: ' + areaReqs.join(' '));
      assert(await page.evaluate(() => !!document.querySelector('.analytics-dagi-areas .dagi-credit')), 'no DAGI credit on the tab');
      await page.waitForSelector('#analyticsDagiFilter .dagi-trigger', { state: 'visible' });
      assert(await noSideways(page, 375), 'sideways scroll on the empty tab');
      await shot(page, `phone-${theme}-1-prompt`);

      await tapWhenSettled(page, '#analyticsDagiFilter .dagi-trigger');
      await page.waitForSelector('.dagi-panel', { state: 'visible' });
      await tapWhenSettled(page, '.dagi-search');
      await page.keyboard.type('aar', { delay: 30 });
      await page.waitForFunction(() => Array.from(document.querySelectorAll('.dagi-option')).some((o) => o.offsetParent && o.textContent === 'Aarhus'));
      const aarhus = await page.evaluateHandle(() => Array.from(document.querySelectorAll('.dagi-option')).find((o) => o.offsetParent && o.textContent === 'Aarhus'));
      await aarhus.evaluate((o) => o.setAttribute('data-e2e', 'aarhus'));
      await tapWhenSettled(page, '[data-e2e="aarhus"]');
      await page.waitForFunction(() => /tab=dagi-areas/.test(location.hash) && /kommune=0751/.test(location.hash));
      await cardShown(page);
      assert(areaReqs.length === 1 && /\/api\/analytics\/dagi-area\?kommune=0751$/.test(areaReqs[0]), 'requests: ' + areaReqs.join(' '));
      const title = await page.evaluate(() => document.querySelector('.analytics-dagi-title').textContent);
      assert(title === 'Aarhus', 'title ' + title);
      const real = await (await page.request.get(BASE + '/api/analytics/dagi-area?kommune=0751')).json();
      const nodes = await (await page.request.get(BASE + '/api/nodes?limit=500&kommune=0751')).json();
      assert(Number((await stat(page, 'nodes')).replace(/,/g, '')) === real.row.nodes, 'Nodes card vs the API');
      assert(real.row.nodes === nodes.total, `area nodes ${real.row.nodes}, /api/nodes total ${nodes.total}`);
      assert((await stat(page, 'repeaters')) === String(real.row.repeaters), 'Repeaters card');
      assert(await noSideways(page, 375), 'sideways scroll with the card');
      await shot(page, `phone-${theme}-2-aarhus`);
      await ctx.close();
    });
  }

  await step('375x560, deep link with an answered overview: every card, sparklines, busiest, notices, credit', async () => {
    const { ctx, page, areaReqs } = await cold({ width: 375, height: 560 }, true, 'light');
    const fixtureNode = (await (await page.request.get(BASE + '/api/nodes?limit=1&role=repeater')).json()).nodes[0];
    const body = answer();
    body.busiestRepeaters = [{ publicKey: fixtureNode.public_key, name: fixtureNode.name || 'repeater', relayed: 1204, passedOn: 1100 },
      { publicKey: 'cd'.repeat(32), name: 'Second repeater', relayed: 980, passedOn: 870 }];
    await ctx.route(/\/api\/analytics\/dagi-area\?/, (route) => route.fulfill({ json: body }));
    // #1002 M2: the comparison under the card comes from the same pass, so
    // its national totals are the overview's.
    await ctx.route(/\/api\/analytics\/dagi-areas\?/, async (route) => {
      const real = await (await route.fetch()).json();
      route.fulfill({ json: Object.assign(real, { totals: body.totals }) });
    });
    await page.goto(BASE + '/#/analytics?tab=dagi-areas&kommune=0751', { waitUntil: 'domcontentloaded' });
    await cardShown(page);
    const cards = await page.evaluate(() => Array.from(document.querySelectorAll('.analytics-dagi-card .stat-card')).map((c) => c.getAttribute('data-stat') + '=' + c.querySelector('.stat-value').textContent));
    assert(cards.join(' ') === 'nodes=87 repeaters=71 rooms=9 companions=5 sensors=2 active=64 quiet=23 new=3 observers=12 density=15.14 hops-heard=4.2 hops-relayed=4.0 heard=14,233 relayed=9,001',
      'cards: ' + cards.join(' '));
    const layout = await page.evaluate(() => {
      const c = Array.from(document.querySelectorAll('.analytics-dagi-card .stat-card')).map((e) => e.getBoundingClientRect());
      return { sameRow: Math.round(c[0].top) === Math.round(c[1].top), thirdBelow: c[2].top > c[0].bottom - 1, right: Math.max(...c.map((r) => r.right)) };
    });
    assert(layout.sameRow && layout.thirdBelow && layout.right <= 375, 'not two cards per row inside the screen: ' + JSON.stringify(layout));
    assert(await page.evaluate(() => document.querySelectorAll('.analytics-dagi-spark polyline').length === 2), 'two sparklines');
    const notes = await page.evaluate(() => Array.from(document.querySelectorAll('.analytics-dagi-notices p')).map((p) => p.textContent));
    assert(notes[0] === '19 nodes have no position, so no area includes them.' && /181 nodes are outside Denmark/.test(notes[1]), 'notices: ' + notes.join(' | '));
    assert(await page.evaluate(() => !!document.querySelector('.analytics-dagi-areas .dagi-credit-link')), 'credit links');
    assert(await noSideways(page, 375), 'sideways scroll');
    assert(areaReqs.length === 1, 'requests: ' + areaReqs.join(' '));
    await shot(page, 'phone-light-3-card');
    await page.evaluate(() => document.querySelector('.analytics-dagi-busiest').scrollIntoView({ block: 'center' }));
    await shot(page, 'phone-light-4-busiest');
    // Ranks are drawn (a flex li draws no marker) and each name is a 44 px row.
    const rows = await page.evaluate(() => Array.from(document.querySelectorAll('.analytics-dagi-busiest-list li')).map((li) => {
      const r = li.querySelector('.analytics-dagi-busiest-rank'), a = li.querySelector('.analytics-dagi-busiest-name');
      const rb = r && r.getBoundingClientRect();
      return { rank: r ? r.textContent : '', rankShown: !!rb && rb.width > 0 && rb.height > 0, nameH: a.getBoundingClientRect().height };
    }));
    assert(rows.map((r) => r.rank).join() === '1.,2.' && rows.every((r) => r.rankShown), 'ranks: ' + JSON.stringify(rows));
    assert(rows.every((r) => r.nameH >= 44), 'busiest tap rows under 44 px: ' + JSON.stringify(rows));
    // Scrolled to the end, the DAGI credit (the CC BY attribution) and its
    // links sit above the fixed bottom nav, not under it.
    await page.evaluate(() => window.scrollTo(0, document.scrollingElement.scrollHeight));
    await page.waitForTimeout(100);
    const clear = await page.evaluate(() => {
      const c = document.querySelector('.analytics-dagi-areas .dagi-credit').getBoundingClientRect();
      const nav = document.querySelector('.bottom-nav').getBoundingClientRect();
      const link = document.querySelector('.analytics-dagi-areas .dagi-credit-link');
      const lb = link.getBoundingClientRect();
      const hit = document.elementFromPoint(lb.left + lb.width / 2, lb.top + lb.height / 2);
      return { creditBottom: c.bottom, navTop: nav.top, linkHit: link === hit || link.contains(hit) };
    });
    assert(clear.creditBottom <= clear.navTop && clear.linkHit, 'DAGI credit under the bottom nav: ' + JSON.stringify(clear));
    await shot(page, 'phone-light-5-credit');
    await page.evaluate(() => document.querySelector('.analytics-dagi-busiest').scrollIntoView({ block: 'center' }));
    await tapWhenSettled(page, '.analytics-dagi-busiest-name', { minHeight: 44 });
    await page.waitForFunction((pk) => location.hash.indexOf('#/nodes/' + pk) === 0, fixtureNode.public_key);
    await ctx.close();
  });

  await step('unknown code: #/analytics?tab=dagi-areas&kommune=9999 sends nothing and leaves the URL', async () => {
    const { ctx, page, areaReqs } = await cold({ width: 1440, height: 900 }, false);
    await page.goto(BASE + '/#/analytics?tab=dagi-areas&kommune=9999', { waitUntil: 'domcontentloaded' });
    await tabShown(page);
    await page.waitForSelector('.analytics-dagi-prompt', { state: 'visible' });
    await page.waitForFunction(() => !/kommune=/.test(location.hash));
    await page.waitForTimeout(300);
    assert(areaReqs.length === 0, 'requests: ' + areaReqs.join(' '));
    assert(await page.evaluate(() => /tab=dagi-areas/.test(location.hash)), 'the tab left the URL');
    await ctx.close();
  });

  await step('tabs: no "does not apply" notice here, the selection stays across tabs (#740 M3c), coming back asks once', async () => {
    const { ctx, page, areaReqs } = await cold({ width: 1440, height: 900 }, false);
    await page.goto(BASE + '/#/analytics?tab=dagi-areas&kommune=0751', { waitUntil: 'domcontentloaded' });
    await cardShown(page);
    assert(areaReqs.length === 1, 'first: ' + areaReqs.join(' '));
    const notice = () => page.evaluate(() => { const n = document.getElementById('analyticsDagiNotice'); return n && !n.hidden ? n.textContent : ''; });
    assert((await notice()) === '', 'M3c notice on Areas (DAGI): ' + await notice());
    // Roles does not apply the selection: M3c's notice says so, and the
    // control and the param stay.
    await page.click('.tab-btn[data-tab="roles"]');
    await page.waitForFunction(() => /tab=roles/.test(location.hash));
    await page.waitForFunction(() => !document.getElementById('analyticsDagiNotice').hidden);
    assert(await page.evaluate(() => /kommune=0751/.test(location.hash)), 'kommune left the URL on Roles');
    await page.click('.tab-btn[data-tab="dagi-areas"]');
    await cardShown(page);
    await page.waitForFunction(() => document.getElementById('analyticsDagiNotice').hidden);
    assert(await page.evaluate(() => /tab=dagi-areas/.test(location.hash) && /kommune=0751/.test(location.hash)), 'hash ' + await page.evaluate(() => location.hash));
    assert(areaReqs.length === 2, 'after coming back: ' + areaReqs.join(' '));
    assert(await page.evaluate(() => document.querySelector('#analyticsDagiFilter .dagi-trigger-label').textContent) === 'Kommune: Aarhus', 'trigger');
    // A pick on the tab redraws it with the new area, once.
    await page.click('#analyticsDagiFilter .dagi-clear');
    await page.waitForSelector('.analytics-dagi-prompt', { state: 'visible' });
    assert(areaReqs.length === 2, 'a request after clearing: ' + areaReqs.join(' '));
    await ctx.close();
  });

  await step('DAGI off: no button, a deep link says so and asks nothing', async () => {
    const { ctx, page, areaReqs } = await cold({ width: 1440, height: 900 }, false);
    await ctx.route(/\/api\/config\/dagi$/, (route) => route.fulfill({ json: { enabled: false, layers: [] } }));
    await page.goto(BASE + '/#/analytics?tab=dagi-areas&kommune=0751', { waitUntil: 'domcontentloaded' });
    await tabShown(page);
    await page.waitForFunction(() => /off on this server/.test(document.querySelector('.analytics-dagi-body').textContent));
    assert(await page.evaluate(() => document.querySelector('.tab-btn[data-tab="dagi-areas"]').hidden), 'button shown with DAGI off');
    assert(areaReqs.length === 0, 'requests: ' + areaReqs.join(' '));
    await ctx.close();
  });

  for (const theme of ['light', 'dark']) {
    await step(`1440x900 ${theme}: the card from a deep link; the request has no region, area or window`, async () => {
      const { ctx, page, areaReqs } = await cold({ width: 1440, height: 900 }, false, theme);
      await page.goto(BASE + '/#/analytics?tab=dagi-areas&kommune=0751&window=7d', { waitUntil: 'domcontentloaded' });
      await cardShown(page);
      // app.js fires a theme-refresh ~300 ms after load: it restyles the
      // tab (CSS variables) and must not fetch the overview again.
      await page.waitForTimeout(1200);
      assert(areaReqs.length === 1, 'requests after load: ' + areaReqs.join(' '));
      const u = new URL(areaReqs[0]);
      assert([...u.searchParams.keys()].join() === 'kommune', 'params: ' + u.search);
      assert(await page.evaluate(() => !!document.querySelector('#analyticsRegionFilter')), 'region filter gone');
      // A Region pick does not apply here: no new overview request.
      if (theme === 'light') {
        await page.locator('#analyticsRegionFilter .region-pill').nth(1).click(); // one region instead of All
        await page.waitForFunction(() => document.querySelectorAll('#analyticsRegionFilter .region-pill-active').length === 1);
        await page.waitForTimeout(800);
        assert(areaReqs.length === 1, 'a Region pick refetched the tab: ' + areaReqs.join(' '));
        await cardShown(page);
      }
      assert(await noSideways(page, 1440), 'sideways scroll');
      await shot(page, `desktop-${theme}-aarhus`);
      await ctx.close();
    });
  }

  await step('no page errors', async () => {
    assert(errors.length === 0, errors.join('\n'));
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
