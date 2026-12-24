#!/usr/bin/env node
/* Issue #1034 M2 — Analytics › Areas (DAGI): the gap list and its map mode.
 *
 * Against the real Go server: its real GET /api/config/dagi, its real
 * GET /api/config/dagi/polygons (never stubbed) and its real
 * GET /api/analytics/dagi-areas. The fixture has no node inside Denmark, so
 * every real row is an empty area (all three gap flags); where the test
 * needs a mix, the comparison is answered with the real rows (real codes,
 * names, population, totals and credit) and synthetic numbers and gaps in
 * the server's shape (populate below), as the #1002 suites do.
 *
 *  1. Phone 375x560 (touch), light and dark, cold start on #/analytics with
 *     real taps: the Areas (DAGI) tab, the Gaps select (No observer) shows
 *     exactly the observer-gap rows, most repeaters first, with gap=observer
 *     in the URL and no request; the count, the unpositioned-observer note
 *     with its help link and the population credit show, and no recruiting
 *     link (none configured). "Show map" colours the gap areas in
 *     --dagi-gap and the rest in --dagi-choro-none; No repeater restyles
 *     the same paths with no request. Nothing scrolls sideways.
 *  2. Phone, light: the Postnummer layer keeps the gap filter (605 rows,
 *     the same filter); a filter switch over 605 rows takes < 10 ms of
 *     script (the tab's dagi-areas:gap measure, best of 3) and sends no
 *     request and adds no map layer.
 *  3. Desktop 1440x900, dark: the deep link …&gap=repeater&map=1 restores
 *     the filter, the nearest-repeater sort (ascending, nearest first), the
 *     gap columns and the map mode; a Population header click sorts by it
 *     (sort= in the URL); a reload keeps it all. All areas: the stale
 *     repeater hint shows on its row.
 *  4. The real rows, no routing: gap=repeater lists all 99 kommuner (every
 *     fixture kommune is empty), the note counts the real unpositioned
 *     observers, the credit is the real one, and no recruiting link shows
 *     (the real /api/config/dagi has no gapLinks).
 *  5. With gapLinks in /api/config/dagi (routed): the safe link shows, a
 *     javascript: one does not.
 *  6. #1119, real rows, 1440x900 without a gap: Population is a column and
 *     sorts; the credit, linked to the layer's StatBank table, is under the
 *     table and the map; hovering a kommune, a postnummer and a landsdel
 *     shows "Population: …" with no request.
 *  7. #1119, 375x560 touch: a tap on a kommune opens its tooltip with the
 *     population.
 *  8. #1119 R1, 1440x900: another Analytics tab drops gap= together with
 *     layer=, sort= and map=; coming back shows All areas.
 *  9. #1119 R2, 375x560 touch: a gap change while the polygons load; when
 *     they arrive the map and the legend show the same (new) colouring.
 * 10. #1119 R4, 375x560 touch: sorted by Population, the phone list shows
 *     each row's population with its label.
 *
 * Screenshots go to DAGI_SHOTS_DIR when set.
 * Defaults to localhost:13581 — NEVER point at prod (AGENTS.md). CI sets BASE_URL.
 * Run: BASE_URL=http://localhost:13581 node test-issue-1034-m2-gaps-e2e.js
 */
'use strict';
const path = require('path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOTS = process.env.DAGI_SHOTS_DIR || '';
// #1034 M0 §4 M2: switching the filter on 605 postnummer rows < 10 ms.
const GAP_BUDGET_MS = 10;

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const STALE_AGO_MS = 6 * 86400000 + 2 * 3600000; // "6 d"

// Deterministic synthetic numbers and gaps on the real rows, consistent
// with the server's one definition (#1117): no-repeater = no repeater with
// a position (a stale one counts), no-observer = no listed observer, an
// empty area has all three; distances only on gap rows.
function populate(resp) {
  const gen = Date.parse(resp.generatedAt) || Date.now();
  resp.rows.forEach((r, i) => {
    const n = (i * 37) % 23;
    r.nodes = n;
    r.repeaters = n % 5 === 0 ? 0 : Math.floor(n * 0.8);
    r.activeRepeaters = r.repeaters;
    delete r.staleRepeaterLastSeen;
    if (r.repeaters > 0 && i % 7 === 3) {
      r.activeRepeaters = 0;
      r.staleRepeaterLastSeen = new Date(gen - STALE_AGO_MS).toISOString();
    }
    r.observersListed = n % 4;
    r.observers = Math.min(r.observersListed, n % 3);
    r.active = Math.floor(n * 0.6);
    r.heard = r.observers ? (i * 811) % 5000 : 0;
    r.relayed = r.repeaters ? (i * 97) % 900 : 0;
    r.repeatersPer100Km2 = r.outsideKommune || resp.layer === 'postnummer' ? null : r.activeRepeaters / (r.areaKm2 / 100);
    r.observersPer100Km2 = r.outsideKommune || resp.layer === 'postnummer' ? null : r.observers / (r.areaKm2 / 100);
    const gaps = [];
    if (!n) gaps.push('no-nodes', 'no-repeater', 'no-observer');
    else {
      if (!r.repeaters) gaps.push('no-repeater');
      if (!r.observersListed) gaps.push('no-observer');
    }
    if (n && !r.heard && !r.relayed) gaps.push('nothing-heard');
    if (gaps.length) r.gaps = gaps; else delete r.gaps;
    delete r.nearestRepeaterKm; delete r.nearestObserverKm;
    if (gaps.includes('no-repeater')) r.nearestRepeaterKm = 0.5 + ((i * 13) % 400) / 10;
    if (gaps.includes('no-observer')) r.nearestObserverKm = 0.5 + ((i * 29) % 600) / 10;
  });
  return resp;
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1034 M2 Areas (DAGI) gap list against ${BASE} ===\n`);
  const errors = [];

  // The real answers, fetched once outside the browser, for the expectations.
  const realGet = async (u) => {
    const ctx = await browser.newContext();
    const r = await ctx.request.get(BASE + u);
    const j = await r.json();
    await ctx.close();
    return j;
  };
  const realKommune = await realGet('/api/analytics/dagi-areas?layer=kommune');
  const realConfig = await realGet('/api/config/dagi');
  const synth = populate(JSON.parse(JSON.stringify(realKommune)));
  const byCode = new Map(synth.rows.map((r) => [r.code, r]));
  const has = (r, f) => Array.isArray(r.gaps) && r.gaps.includes(f);
  const obsGap = synth.rows.filter((r) => has(r, 'no-observer')).map((r) => r.code);
  const repGap = synth.rows.filter((r) => has(r, 'no-repeater')).map((r) => r.code);
  const staleRow = synth.rows.find((r) => r.staleRepeaterLastSeen);

  async function cold(viewport, touch, theme, o) {
    o = o || {};
    const ctx = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch });
    await ctx.addInitScript((t) => {
      try {
        localStorage.setItem('meshcore-theme', t);
        localStorage.removeItem('meshcore-dagi-filter');
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
          .forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      } catch (_) {}
    }, theme || 'light');
    const page = await ctx.newPage();
    page.setDefaultTimeout(20000);
    page.on('console', (m) => { if (m.type() === 'error' && !/tile|net::ERR|Failed to load resource/i.test(m.text())) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    const cmpReqs = [], polys = [];
    page.on('request', (r) => {
      if (/\/api\/analytics\/dagi-areas\?/.test(r.url())) cmpReqs.push(r.url());
      if (/\/api\/config\/dagi\/polygons\?/.test(r.url())) polys.push(r.url());
    });
    if (!o.real) {
      await ctx.route(/\/api\/analytics\/dagi-areas\?/, async (route) => {
        const real = await (await route.fetch()).json();
        route.fulfill({ json: populate(real) });
      });
    }
    if (o.holdPolygons) {
      // #1119 R2: the polygon answer waits until o.holdPolygons.release().
      let release;
      const gate = new Promise((res) => { release = res; });
      o.holdPolygons.release = release;
      await ctx.route(/\/api\/config\/dagi\/polygons\?/, async (route) => {
        const resp = await route.fetch();
        const body = await resp.body();
        await gate;
        route.fulfill({ response: resp, body });
      });
    }
    if (o.gapLinks) {
      await ctx.route(/\/api\/config\/dagi$/, async (route) => {
        const real = await (await route.fetch()).json();
        route.fulfill({ json: Object.assign(real, { gapLinks: o.gapLinks }) });
      });
    }
    return { ctx, page, cmpReqs, polys };
  }
  async function shot(page, name) { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png'), fullPage: false }); }
  const rowsBuilt = (page, n) => page.waitForFunction((c) => document.querySelectorAll('.analytics-dagi-row').length === c, n);
  // What is drawn, not the hidden property: on a phone the rows are
  // display:flex, which the [hidden] rule in style.css must override.
  const shownCodes = (page) => page.evaluate(() => Array.from(document.querySelectorAll('.analytics-dagi-row'))
    .filter((tr) => getComputedStyle(tr).display !== 'none').map((tr) => tr.getAttribute('data-code')));
  const shapes = (page) => page.evaluate(() => document.querySelectorAll('.analytics-dagi-map path.dagi-choro-shape').length);
  const fills = (page) => page.evaluate(() => {
    const out = {};
    document.querySelectorAll('.analytics-dagi-map path.dagi-choro-shape').forEach((p) => {
      const k = (p.getAttribute('class').match(/dagi-choro-k-(\S+)/) || [])[1];
      out[k] = p.getAttribute('fill');
    });
    return out;
  });
  const token = (page, n) => page.evaluate((x) => getComputedStyle(document.documentElement).getPropertyValue(x).trim(), n);
  const text = (page, sel) => page.evaluate((s) => { const e = document.querySelector(s); return e ? e.textContent : null; }, sel);
  const noSideways = (page, w) => page.evaluate((width) => document.documentElement.scrollWidth <= width, w);
  const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));

  for (const theme of ['light', 'dark']) {
    await step(`375x560 ${theme}, cold start, real taps: No observer lists exactly those rows, no request; the map colours them, No repeater restyles`, async () => {
      const { ctx, page, cmpReqs, polys } = await cold({ width: 375, height: 560 }, true, theme);
      await page.goto(BASE + '/#/analytics', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.tab-btn[data-tab="dagi-areas"]:not([hidden])', { state: 'attached' });
      await tapWhenSettled(page, '.tab-btn[data-tab="dagi-areas"]', { minHeight: 24 });
      await rowsBuilt(page, 99);
      assert((await shownCodes(page)).length === 99, 'rows hidden before a filter');
      assert(await page.evaluate(() => document.querySelector('.analytics-dagi-gapinfo').hidden), 'the gap notes show without a filter');
      const sel = page.locator('.analytics-dagi-gap-select select');
      const box = await sel.boundingBox();
      assert(box && box.height >= 44 && box.x >= 0 && box.x + box.width <= 375, 'the Gaps select is not a 44 px target on screen: ' + JSON.stringify(box));
      await tapWhenSettled(page, '.analytics-dagi-gap-select select', { minHeight: 44 });
      await sel.selectOption('observer');
      await page.waitForFunction(() => /[?&]gap=observer\b/.test(location.hash));
      const shown = await shownCodes(page);
      assert(sameSet(shown, obsGap), `shown ${shown.length} vs expected ${obsGap.length}`);
      const reps = shown.map((c) => byCode.get(c).repeaters);
      assert(reps.every((v, i) => !i || reps[i - 1] >= v), 'not most repeaters first: ' + reps.join(','));
      assert(!/sort=/.test(await page.evaluate(() => location.hash)), 'the default sort written');
      assert(cmpReqs.length === 1, 'comparison requests ' + cmpReqs.length);
      const count = await text(page, '.analytics-dagi-gap-count');
      assert(count === `${obsGap.length} of 99 kommuner have no observer.`, count);
      const un = await text(page, '.analytics-dagi-gap-unpositioned');
      assert(un && un.startsWith(realKommune.totals.observersUnpositioned + ' observers have no position'), un);
      const help = await page.getAttribute('.analytics-dagi-gap-unpositioned a', 'href');
      assert(/cli_commands\.md#view-or-change-this-nodes-latitude$/.test(help), help);
      assert((await text(page, '.analytics-dagi-pop-credit')) === 'Population: ' + realKommune.population.credit, 'credit');
      assert(await page.evaluate(() => !document.querySelector('.analytics-dagi-gap-links')), 'a recruiting link without gapLinks');
      // The phone list shows the sorted number (Repeaters) with its label.
      const cell = await page.evaluate(() => {
        const tr = Array.from(document.querySelectorAll('.analytics-dagi-row')).find((t) => !t.hidden);
        const td = tr.querySelector('td[data-k="repeaters"]');
        return getComputedStyle(td).display;
      });
      assert(cell !== 'none', 'the sorted number is not shown on the phone');
      assert(await noSideways(page, 375), 'sideways scroll with the gap list');
      await shot(page, `m2-phone-${theme}-gaps`);

      await tapWhenSettled(page, '.analytics-dagi-map-toggle', { minHeight: 44 });
      await page.waitForFunction(() => document.querySelectorAll('.analytics-dagi-map path.dagi-choro-shape').length === 99);
      await page.waitForSelector('.analytics-dagi-legend-item', { state: 'visible' });
      const gapC = await token(page, '--dagi-gap'), noneC = await token(page, '--dagi-choro-none');
      assert(gapC && noneC && gapC !== noneC, 'tokens ' + gapC + ' ' + noneC);
      let f = await fills(page);
      const wrong = Object.keys(f).filter((k) => f[k] !== (obsGap.includes(k) ? gapC : noneC));
      assert(!wrong.length, 'wrong fills: ' + wrong.slice(0, 5).join(','));
      assert((await text(page, '.analytics-dagi-legend-title')) === 'Colour: No observer (the gap list)', 'legend title');
      const legend = await page.evaluate(() => Array.from(document.querySelectorAll('.analytics-dagi-legend-item')).map((li) => li.textContent));
      assert(legend[0] === `No observer (${obsGap.length})` && legend[1] === 'Has an observer', 'legend ' + legend.join(' | '));
      await page.evaluate(() => document.querySelectorAll('.analytics-dagi-map path.dagi-choro-shape').forEach((p) => { p.__mark = 1; }));
      await page.locator('.analytics-dagi-map').scrollIntoViewIfNeeded();
      await shot(page, `m2-phone-${theme}-map`);
      await sel.selectOption('repeater');
      await page.waitForFunction(() => /[?&]gap=repeater\b/.test(location.hash));
      await page.waitForFunction(() => /No repeater/.test((document.querySelector('.analytics-dagi-legend-title') || {}).textContent || ''));
      f = await fills(page);
      const wrong2 = Object.keys(f).filter((k) => f[k] !== (repGap.includes(k) ? gapC : noneC));
      assert(!wrong2.length, 'wrong fills after the switch: ' + wrong2.slice(0, 5).join(','));
      assert(await page.evaluate(() => Array.from(document.querySelectorAll('.analytics-dagi-map path.dagi-choro-shape')).every((p) => p.__mark === 1)), 'the paths were replaced');
      assert((await shapes(page)) === 99, 'shapes ' + await shapes(page));
      assert(polys.length === 1 && cmpReqs.length === 1, 'requests on a filter change: ' + polys.length + '/' + cmpReqs.length);
      assert(sameSet(await shownCodes(page), repGap), 'the No repeater rows');
      assert(await noSideways(page, 375), 'sideways scroll with the map');
      await ctx.close();
    });
  }

  await step('375x560 light: the Postnummer layer keeps the filter; a switch over 605 rows is < 10 ms of script, no request, no new map layer', async () => {
    const { ctx, page, cmpReqs, polys } = await cold({ width: 375, height: 560 }, true, 'light');
    await page.goto(BASE + '/#/analytics?tab=dagi-areas&layer=kommune&gap=repeater&map=1', { waitUntil: 'domcontentloaded' });
    await rowsBuilt(page, 99);
    await tapWhenSettled(page, '.analytics-dagi-layer[data-layer="postnummer"]', { minHeight: 44 });
    await page.waitForFunction(() => document.querySelectorAll('.analytics-dagi-row').length > 600);
    await page.waitForFunction(() => document.querySelectorAll('.analytics-dagi-map path.dagi-choro-shape').length > 600);
    assert(/layer=postnummer/.test(await page.evaluate(() => location.hash)) && /gap=repeater/.test(await page.evaluate(() => location.hash)), 'URL');
    const pn = populate(await realGet('/api/analytics/dagi-areas?layer=postnummer'));
    const pnRep = pn.rows.filter((r) => has(r, 'no-repeater')).map((r) => r.code);
    assert(sameSet(await shownCodes(page), pnRep), 'postnummer No repeater rows');
    assert((await text(page, '.analytics-dagi-gap-count')) === `${pnRep.length} of ${pn.rows.length} postnumre have no repeater.`, await text(page, '.analytics-dagi-gap-count'));
    const nShapes = await shapes(page);
    const reqs = cmpReqs.length + '/' + polys.length;
    const sel = page.locator('.analytics-dagi-gap-select select');
    const runs = [];
    for (const g of ['observer', 'repeater', 'observer']) {
      const before = await page.evaluate(() => performance.getEntriesByName('dagi-areas:gap').length);
      await sel.selectOption(g);
      await page.waitForFunction((n) => performance.getEntriesByName('dagi-areas:gap').length > n, before);
      runs.push(await page.evaluate(() => { const e = performance.getEntriesByName('dagi-areas:gap'); return e[e.length - 1].duration; }));
    }
    const best = Math.min.apply(null, runs);
    console.log(`    gap switch on ${pn.rows.length} rows: ${runs.map((r) => r.toFixed(2)).join(' / ')} ms (best ${best.toFixed(2)}, budget ${GAP_BUDGET_MS})`);
    assert(best < GAP_BUDGET_MS, 'the gap switch took ' + best.toFixed(2) + ' ms');
    assert(cmpReqs.length + '/' + polys.length === reqs, 'a request on a gap switch');
    assert(await page.evaluate(() => !document.querySelector('.analytics-dagi-gap-unpositioned')) === false, 'the observer note on the observer list');
    assert((await shapes(page)) === nShapes, 'map shapes ' + nShapes + ' -> ' + await shapes(page));
    assert(await page.evaluate(() => document.querySelectorAll('.analytics-dagi-map .leaflet-overlay-pane svg g').length) === 1, 'more than one map layer');
    await ctx.close();
  });

  await step('1440x900 dark: the gap=repeater&map=1 deep link, nearest first, the gap columns; Population sorts; a reload keeps it; the stale hint', async () => {
    const { ctx, page, cmpReqs, polys } = await cold({ width: 1440, height: 900 }, false, 'dark');
    const url = BASE + '/#/analytics?tab=dagi-areas&layer=kommune&gap=repeater&map=1';
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await rowsBuilt(page, 99);
    await page.waitForFunction(() => document.querySelectorAll('.analytics-dagi-map path.dagi-choro-shape').length === 99);
    assert((await page.inputValue('.analytics-dagi-gap-select select')) === 'repeater', 'select');
    const shown = await shownCodes(page);
    const want = repGap.slice().sort((a, b) => byCode.get(a).nearestRepeaterKm - byCode.get(b).nearestRepeaterKm);
    const dists = shown.map((c) => byCode.get(c).nearestRepeaterKm);
    assert(sameSet(shown, want) && dists.every((v, i) => !i || dists[i - 1] <= v), 'not nearest first: ' + dists.join(','));
    assert((await page.getAttribute('th[data-k="nearestRepeaterKm"]', 'aria-sort')) === 'ascending', 'aria-sort');
    const vis = await page.evaluate(() => ['population', 'nearestRepeaterKm', 'nearestObserverKm'].map((k) => getComputedStyle(document.querySelector('th[data-k="' + k + '"]')).display !== 'none'));
    assert(vis.join() === 'true,true,false', 'gap columns ' + vis.join());
    assert(await page.evaluate(() => !document.querySelector('.analytics-dagi-gap-unpositioned')), 'the observer note on the repeater list');
    const first = byCode.get(shown[0]);
    const cell = await page.evaluate((c) => document.querySelector('.analytics-dagi-row[data-code="' + c + '"] td[data-k="nearestRepeaterKm"]').textContent, shown[0]);
    assert(cell === first.nearestRepeaterKm.toFixed(1), 'distance cell ' + cell);
    const gapC = await token(page, '--dagi-gap');
    const f = await fills(page);
    assert(repGap.every((k) => f[k] === gapC), 'a gap area without the gap colour');
    await page.click('th[data-k="population"] .analytics-dagi-sort');
    await page.waitForFunction(() => /sort=population/.test(location.hash));
    const pops = (await shownCodes(page)).map((c) => byCode.get(c).population || 0);
    assert(pops.every((v, i) => !i || pops[i - 1] >= v), 'not by population: ' + pops.slice(0, 8).join(','));
    await shot(page, 'm2-desktop-dark-gaps');
    const hash = await page.evaluate(() => location.hash);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await rowsBuilt(page, 99);
    assert((await page.evaluate(() => location.hash)) === hash, 'the hash changed on reload');
    assert((await page.getAttribute('.analytics-dagi-table', 'data-sort')) === 'population' && (await page.getAttribute('.analytics-dagi-table', 'data-gap')) === 'repeater', 'reload state');
    assert(await page.evaluate(() => document.querySelector('.analytics-dagi-map-toggle').getAttribute('aria-pressed') === 'true'), 'map not shown after reload');
    // All areas: the stale hint on its row.
    await page.selectOption('.analytics-dagi-gap-select select', '');
    await page.waitForFunction(() => !/gap=/.test(location.hash));
    assert((await shownCodes(page)).length === 99, 'All areas hides rows');
    if (staleRow) {
      const hint = await text(page, '.analytics-dagi-row[data-code="' + staleRow.code + '"] .analytics-dagi-stale');
      assert(/^\d+ repeaters?, last seen 6 d ago$/.test(hint || ''), 'stale hint ' + hint);
    }
    assert(polys.length >= 1 && cmpReqs.length >= 1, 'requests');
    await ctx.close();
  });

  await step('the real rows (no routing): every fixture kommune is empty, so gap=observer lists all 99; the real note, credit, and no recruiting link', async () => {
    assert(!('gapLinks' in realConfig), 'the fixture server serves gapLinks');
    const { ctx, page } = await cold({ width: 1440, height: 900 }, false, 'light', { real: true });
    await page.goto(BASE + '/#/analytics?tab=dagi-areas&gap=observer', { waitUntil: 'domcontentloaded' });
    await rowsBuilt(page, 99);
    const realObs = realKommune.rows.filter((r) => has(r, 'no-observer')).length;
    assert((await shownCodes(page)).length === realObs, 'shown vs real no-observer ' + realObs);
    assert((await text(page, '.analytics-dagi-gap-count')) === `${realObs} of 99 kommuner have no observer.`, await text(page, '.analytics-dagi-gap-count'));
    const n = realKommune.totals.observersUnpositioned;
    const un = await text(page, '.analytics-dagi-gap-unpositioned');
    assert(n > 0 ? un && un.startsWith(n + ' observer') : un === null, 'unpositioned ' + un);
    assert((await text(page, '.analytics-dagi-pop-credit')) === 'Population: ' + realKommune.population.credit, 'credit');
    assert(await page.evaluate(() => !document.querySelector('.analytics-dagi-gap-links')), 'a recruiting link by default');
    await ctx.close();
  });

  await step('with dagi.gapLinks configured (routed config): the safe link shows, a javascript: one does not', async () => {
    const { ctx, page } = await cold({ width: 375, height: 560 }, true, 'light', { gapLinks: { observerGuideUrl: '/observer/', hardwareUrl: 'javascript:alert(1)' } });
    await page.goto(BASE + '/#/analytics?tab=dagi-areas&gap=observer', { waitUntil: 'domcontentloaded' });
    await rowsBuilt(page, 99);
    const links = await page.evaluate(() => Array.from(document.querySelectorAll('.analytics-dagi-gap-link')).map((a) => [a.textContent, a.getAttribute('href')]));
    assert(JSON.stringify(links) === JSON.stringify([['Set up an observer', '/observer/']]), JSON.stringify(links));
    await ctx.close();
  });

  // ---------- #1119 fix round: population on hover and as a column ----------

  // A point inside shape `key` on the map, or null.
  const pointIn = (page, key) => page.evaluate((k) => {
    const p = document.querySelector('.analytics-dagi-map path.dagi-choro-k-' + k);
    const b = p && p.getBoundingClientRect();
    if (!b) return null;
    for (let fy = 0.5, i = 0; i < 9; i++, fy = 0.5 + ((i % 2 ? 1 : -1) * Math.ceil(i / 2)) / 10) {
      for (let fx = 0.5, j = 0; j < 9; j++, fx = 0.5 + ((j % 2 ? 1 : -1) * Math.ceil(j / 2)) / 10) {
        const x = b.left + b.width * fx, y = b.top + b.height * fy;
        if (document.elementFromPoint(x, y) === p) return { x, y };
      }
    }
    return null;
  }, key);
  // The open tooltip's lines: name, value, population.
  const tipLines = (page) => page.evaluate(() => {
    const t = document.querySelector('.leaflet-tooltip .dagi-choro-tip');
    return t ? Array.from(t.children).map((c) => c.textContent) : null;
  });
  const popLine = (v) => 'Population: ' + (v == null ? '—' : Number(v).toLocaleString('en-US'));
  async function hoverTip(page, key, name) {
    const pt = await pointIn(page, key);
    assert(pt, 'no point inside ' + key + ' on the map');
    await page.mouse.move(pt.x, pt.y);
    await page.waitForFunction((n) => ((document.querySelector('.leaflet-tooltip .dagi-choro-tip strong') || {}).textContent) === n, name);
    return tipLines(page);
  }
  // #1449: the Landsdel click below once timed out in CI, its log ending at
  // "waiting for element to be visible, enabled and stable". Playwright logs
  // "element is not stable" (or not visible, not enabled) and retries when
  // it sees one of those, so its check never answered. Replayed locally,
  // 20 runs each at 1x, 4x and 6x CPU throttle, the button was never
  // replaced, moved or covered. So a failed click here says what the page
  // did while Playwright waited, about whatever element `sel` matches at the
  // time (a re-render replaces it). The reading has a bound of its own: a
  // page that ran no frame for 20 s may not answer it either. The recorder is
  // not awaited: the page runs it before the click's own check, and a page
  // that has stopped answering must fail the click after its 20 s, not wait
  // here without a limit.
  async function clickReporting(page, sel) {
    page.evaluate((s) => {
      const now = performance.now();
      const w = window.__clickWatch = { sel: s, first: document.querySelector(s), t0: now, last: now, frames: 0, maxGap: 0, moves: 0, replaced: 0, attrChanges: 0, done: false };
      w.rect = () => {
        const b = document.querySelector(s);
        if (!b) return 'none';
        const r = b.getBoundingClientRect();
        return [r.left + scrollX, r.top + scrollY, r.width, r.height].map((v) => Math.round(v * 100) / 100).join(',');
      };
      w.rect0 = w.rectSeen = w.rect();
      const tick = () => {
        if (w.done) return;
        const t = performance.now();
        w.frames++; w.maxGap = Math.max(w.maxGap, t - w.last); w.last = t;
        const r = w.rect();
        if (r !== w.rectSeen) { w.moves++; w.rectSeen = r; }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      w.mo = new MutationObserver((ms) => ms.forEach((m) => {
        if (m.type === 'childList') {
          if (Array.from(m.removedNodes).some((n) => n.nodeType === 1 && (n.matches(s) || n.querySelector(s)))) w.replaced++;
        } else {
          const b = document.querySelector(s);
          if (b && m.target.contains(b)) w.attrChanges++;
        }
      }));
      w.mo.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'disabled'] });
      w.onClick = (ev) => {
        if (!ev.target.closest || !ev.target.closest(s)) return;
        w.done = true; w.mo.disconnect(); document.removeEventListener('click', w.onClick, true);
      };
      document.addEventListener('click', w.onClick, true);
    }, sel).catch(() => {}); // without it the reading below says why
    try {
      await page.click(sel);
    } catch (e) {
      let timer;
      const seen = await Promise.race([
        page.evaluate(() => {
          const w = window.__clickWatch;
          w.done = true; w.mo.disconnect(); document.removeEventListener('click', w.onClick, true);
          const t = performance.now();
          const out = { waitedMs: Math.round(t - w.t0), frames: w.frames, maxFrameGapMs: Math.round(w.maxGap), sinceLastFrameMs: Math.round(t - w.last),
            rectAtStart: w.rect0, rectNow: w.rect(), moves: w.moves, replaced: w.replaced, attrChanges: w.attrChanges };
          const b = document.querySelector(w.sel);
          if (!b) return out;
          const r = b.getBoundingClientRect(), cs = getComputedStyle(b);
          const x = r.left + r.width / 2, y = r.top + r.height / 2;
          const top = document.elementFromPoint(x, y);
          return Object.assign(out, { sameElement: b === w.first, disabled: b.disabled, display: cs.display, visibility: cs.visibility,
            inViewport: x >= 0 && y >= 0 && x < innerWidth && y < innerHeight,
            // The button's centre off screen: nothing can be on top of it.
            onTop: !top ? 'out of view' : top === b || b.contains(top) ? 'the button' : top.tagName.toLowerCase() + '.' + String(top.getAttribute('class') || '').trim().split(/\s+/).join('.') });
        }),
        new Promise((res) => { timer = setTimeout(() => res('the page did not answer within 5 s'), 5000); }),
      ]).catch((x) => 'no reading: ' + x.message);
      clearTimeout(timer);
      throw new Error(e.message + '\n    seen while waiting: ' + (typeof seen === 'string' ? seen : JSON.stringify(seen)));
    }
  }
  const realRows = {};
  for (const l of ['postnummer', 'landsdel']) realRows[l] = await realGet('/api/analytics/dagi-areas?layer=' + l);
  const realRow = (layer, code) => (layer === 'kommune' ? realKommune : realRows[layer]).rows.find((r) => r.code === code);

  await step('1440x900 light, no gap (real rows): Population is a column and sorts; the linked credit under the table and the map; hovering a kommune, a postnummer and a landsdel shows its population', async () => {
    const { ctx, page, cmpReqs } = await cold({ width: 1440, height: 900 }, false, 'light', { real: true });
    await page.goto(BASE + '/#/analytics?tab=dagi-areas&layer=kommune&map=1', { waitUntil: 'domcontentloaded' });
    await rowsBuilt(page, 99);
    await page.waitForFunction(() => document.querySelectorAll('.analytics-dagi-map path.dagi-choro-shape').length === 99);
    assert((await page.getAttribute('.analytics-dagi-table', 'data-gap')) === null, 'a gap filter');
    assert(await page.evaluate(() => getComputedStyle(document.querySelector('th[data-k="population"]')).display !== 'none'), 'no Population column without a gap');
    const aarhus = realRow('kommune', '0751');
    assert(aarhus.population > 0, 'the real Aarhus row has no population');
    const cell = await text(page, '.analytics-dagi-row[data-code="0751"] td[data-k="population"]');
    assert(cell === Number(aarhus.population).toLocaleString('en-US'), 'Aarhus population cell ' + cell);
    // The credits: under the table and under the map, linked to FOLK1A.
    const credits = await page.evaluate(() => ['.analytics-dagi-table-wrap + .analytics-dagi-pop-credit', '.analytics-dagi-map .analytics-dagi-pop-credit'].map((s) => {
      const e = document.querySelector(s);
      const a = e && e.querySelector('a.analytics-dagi-pop-link');
      return e && { shown: getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().height > 0, text: e.textContent, href: a && a.getAttribute('href') };
    }));
    const folk = realKommune.population.tableLinks[0];
    assert(folk && folk.id === 'FOLK1A', 'the real response has no FOLK1A link');
    credits.forEach((c, i) => {
      assert(c && c.shown, 'credit ' + i + ' not shown');
      assert(c.text === 'Population: ' + realKommune.population.credit, 'credit text ' + c.text);
      assert(c.href === folk.url, 'credit link ' + c.href);
    });
    // Hover: a kommune.
    let lines = await hoverTip(page, '0751', 'Aarhus');
    assert(lines.length === 3 && lines[2] === popLine(aarhus.population), 'Aarhus tooltip ' + JSON.stringify(lines));
    // Population sorts without a gap, high first: København first.
    await page.click('th[data-k="population"] .analytics-dagi-sort');
    await page.waitForFunction(() => /sort=population/.test(location.hash));
    assert(!/gap=/.test(await page.evaluate(() => location.hash)), 'a gap in the URL');
    assert((await shownCodes(page))[0] === '0101', 'not København first');
    await shot(page, 'm2-1119-desktop-kommune');
    // A postnummer: the layer's own table and the hover.
    const before = cmpReqs.length;
    await clickReporting(page, '.analytics-dagi-layer[data-layer="postnummer"]');
    await rowsBuilt(page, 605);
    await page.waitForFunction(() => document.querySelectorAll('.analytics-dagi-map path.dagi-choro-shape').length === 605);
    assert(cmpReqs.length === before + 1, 'requests for the postnummer layer: ' + (cmpReqs.length - before));
    const p8000 = realRow('postnummer', '8000');
    assert(p8000 && p8000.population > 0, 'no population for 8000');
    await page.evaluate(() => document.querySelector('.analytics-dagi-map').scrollIntoView());
    const sent = cmpReqs.length;
    lines = await hoverTip(page, '8000', p8000.name);
    assert(lines[2] === popLine(p8000.population), '8000 tooltip ' + JSON.stringify(lines));
    assert(cmpReqs.length === sent, 'a hover sent a request');
    const pHref = await page.getAttribute('.analytics-dagi-table-wrap + .analytics-dagi-pop-credit a', 'href');
    assert(pHref === realRows.postnummer.population.tableLinks[0].url && /POSTNR1$/.test(pHref), 'postnummer credit link ' + pHref);
    await shot(page, 'm2-1119-desktop-postnummer');
    // A landsdel: summed from its kommuner by the server.
    await clickReporting(page, '.analytics-dagi-layer[data-layer="landsdel"]');
    await rowsBuilt(page, 11);
    await page.waitForFunction(() => document.querySelectorAll('.analytics-dagi-map path.dagi-choro-shape').length === 11);
    const ld = realRows.landsdel.rows.slice().sort((a, b) => b.areaKm2 - a.areaKm2)[0];
    assert(ld.population > 0, 'landsdel ' + ld.code + ' has no population');
    lines = await hoverTip(page, ld.code, ld.name);
    assert(lines[2] === popLine(ld.population), 'landsdel tooltip ' + JSON.stringify(lines));
    await ctx.close();
  });

  await step('375x560 touch (real rows): a tap on a kommune opens its tooltip with the population', async () => {
    const { ctx, page } = await cold({ width: 375, height: 560 }, true, 'light', { real: true });
    await page.goto(BASE + '/#/analytics?tab=dagi-areas&layer=kommune&map=1', { waitUntil: 'domcontentloaded' });
    await rowsBuilt(page, 99);
    await page.waitForFunction(() => document.querySelectorAll('.analytics-dagi-map path.dagi-choro-shape').length === 99);
    await page.evaluate(() => document.querySelector('.analytics-dagi-map').scrollIntoView());
    const pt = await pointIn(page, '0751');
    assert(pt, 'no point inside Aarhus on the phone map');
    await page.touchscreen.tap(pt.x, pt.y);
    await page.waitForFunction(() => ((document.querySelector('.leaflet-tooltip .dagi-choro-tip strong') || {}).textContent) === 'Aarhus');
    const lines = await tipLines(page);
    assert(lines[2] === popLine(realRow('kommune', '0751').population), 'tapped tooltip ' + JSON.stringify(lines));
    assert(await noSideways(page, 375), 'scrolls sideways');
    await shot(page, 'm2-1119-phone-tap');
    await ctx.close();
  });

  await step('#1119 R1 1440x900: another tab drops gap= with layer=, sort= and map=; coming back shows All areas', async () => {
    const { ctx, page } = await cold({ width: 1440, height: 900 }, false, 'light');
    await page.goto(BASE + '/#/analytics?tab=dagi-areas&layer=kommune&gap=repeater&sort=population&map=1', { waitUntil: 'domcontentloaded' });
    await rowsBuilt(page, 99);
    assert(sameSet(await shownCodes(page), repGap), 'the No repeater rows');
    await page.click('.tab-btn[data-tab="overview"]');
    await page.waitForFunction(() => !/tab=dagi-areas/.test(location.hash));
    const away = await page.evaluate(() => location.hash);
    assert(!/[?&](layer|sort|map|gap)=/.test(away), 'the Areas keys outlive the tab: ' + away);
    await page.click('.tab-btn[data-tab="dagi-areas"]');
    await page.waitForFunction(() => /tab=dagi-areas/.test(location.hash));
    await rowsBuilt(page, 99);
    await page.waitForFunction(() => document.querySelectorAll('.analytics-dagi-row:not([hidden])').length === 99);
    const back = await page.evaluate(() => location.hash);
    assert(!/[?&]gap=/.test(back), 'gap= came back: ' + back);
    assert((await page.inputValue('.analytics-dagi-gap-select select')) === '', 'the Gaps select kept the old gap');
    assert(await page.evaluate(() => !document.querySelector('.analytics-dagi-table').hasAttribute('data-gap')), 'data-gap kept');
    assert((await shownCodes(page)).length === 99, 'rows hidden after coming back');
    await ctx.close();
  });

  await step('#1119 R2 375x560 touch: a gap change while the polygons load; when they arrive the map and the legend show the same colouring', async () => {
    const hold = {};
    const { ctx, page, polys } = await cold({ width: 375, height: 560 }, true, 'light', { holdPolygons: hold });
    await page.goto(BASE + '/#/analytics?tab=dagi-areas&layer=kommune', { waitUntil: 'domcontentloaded' });
    await rowsBuilt(page, 99);
    await tapWhenSettled(page, '.analytics-dagi-map-toggle', { minHeight: 44 });
    await page.waitForFunction(() => /Loading map/.test((document.querySelector('.analytics-dagi-map-status') || {}).textContent || ''));
    await tapWhenSettled(page, '.analytics-dagi-gap-select select', { minHeight: 44 });
    await page.locator('.analytics-dagi-gap-select select').selectOption('repeater');
    await page.waitForFunction(() => /[?&]gap=repeater\b/.test(location.hash));
    assert((await shapes(page)) === 0, 'drawn before the release');
    hold.release();
    await page.waitForFunction(() => document.querySelectorAll('.analytics-dagi-map path.dagi-choro-shape').length === 99);
    await page.waitForFunction(() => document.querySelector('.analytics-dagi-map-status').hidden);
    const gapC = await token(page, '--dagi-gap'), noneC = await token(page, '--dagi-choro-none');
    const f = await fills(page);
    const wrong = Object.keys(f).filter((k) => f[k] !== (repGap.includes(k) ? gapC : noneC));
    assert(!wrong.length, 'the map is not coloured as the No repeater list: ' + wrong.slice(0, 5).map((k) => k + '=' + f[k]).join(','));
    assert((await text(page, '.analytics-dagi-legend-title')) === 'Colour: No repeater (the gap list)', 'legend title');
    const legend = await page.evaluate(() => Array.from(document.querySelectorAll('.analytics-dagi-legend-item')).map((li) => [li.textContent, li.querySelector('.analytics-dagi-swatch').classList.contains('swatch-dagi-gap')]));
    assert(JSON.stringify(legend) === JSON.stringify([[`No repeater (${repGap.length})`, true], ['Has a repeater', false]]), 'the legend does not describe the map: ' + JSON.stringify(legend));
    assert(polys.length === 1, 'polygon requests ' + polys.length);
    await ctx.close();
  });

  await step('#1119 R4 375x560 touch: sorted by Population, the phone list shows each row\'s population with its label', async () => {
    const { ctx, page } = await cold({ width: 375, height: 560 }, true, 'light');
    await page.goto(BASE + '/#/analytics?tab=dagi-areas&layer=kommune', { waitUntil: 'domcontentloaded' });
    await rowsBuilt(page, 99);
    const sortSel = page.locator('.analytics-dagi-sort-select select');
    await tapWhenSettled(page, '.analytics-dagi-sort-select select', { minHeight: 24 });
    await sortSel.selectOption('population');
    await page.waitForFunction(() => /sort=population/.test(location.hash));
    const top = await page.evaluate(() => Array.from(document.querySelectorAll('.analytics-dagi-row')).slice(0, 3).map((tr) => {
      const td = tr.querySelector('td[data-k="population"]');
      const r = td.getBoundingClientRect();
      return { code: tr.getAttribute('data-code'), display: getComputedStyle(td).display, label: getComputedStyle(td, '::before').content, text: td.textContent, h: r.height };
    }));
    const pops = synth.rows.filter((r) => r.population != null).sort((a, b) => b.population - a.population);
    top.forEach((t, i) => {
      assert(t.display !== 'none' && t.h > 0, 'no population shown on ' + t.code + ': ' + JSON.stringify(t));
      assert(t.label === '"Population"', 'label ' + t.label);
      assert(t.code === pops[i].code && t.text === pops[i].population.toLocaleString('en-US'), 'row ' + i + ' ' + JSON.stringify(t) + ' vs ' + pops[i].code + ' ' + pops[i].population);
    });
    assert(await noSideways(page, 375), 'scrolls sideways');
    await shot(page, 'm2-1119-phone-population');
    await ctx.close();
  });

  await step('no page errors', async () => {
    assert(!errors.length, errors.slice(0, 5).join(' | '));
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
