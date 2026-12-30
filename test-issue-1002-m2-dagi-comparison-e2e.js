#!/usr/bin/env node
/* Issue #1002 M2 — Analytics › Areas (DAGI): the comparison across areas.
 *
 * Against the real Go server and its real GET /api/analytics/dagi-areas.
 * The fixture has no node inside Denmark, so every real row is zero; the
 * cases that sort or measure answer the comparison request with the real
 * rows (real codes and names) and synthetic numbers in the server's shape.
 *
 *  1. Phone 375x560 (touch), cold start on #/analytics, real taps: the
 *     Areas (DAGI) tab shows the kommune comparison (99 real rows) as a
 *     list with a sort select and no header row; choosing "Packets heard"
 *     re-sorts by moving the same row nodes (marked before) with the
 *     busiest first, puts sort=heard in the URL, and nothing scrolls
 *     sideways.
 *  2. Phone: a tap on a row far down the list picks the area: kommune=
 *     and layer= go in the URL, exactly one overview request is sent for
 *     it, the card shows it and is scrolled into the viewport (below the
 *     sticky top bar) with focus on its heading, the table keeps its row
 *     nodes and marks the row; the shown number of a row is labelled
 *     (visible text and the accessibility tree); axe finds no contrast or
 *     name issue in the table with the marked row, in light and dark.
 *  3. Desktop 1440x900: a click on the Heard header sorts (aria-sort, URL),
 *     the density header and cells carry the tooltip, Christiansø reads "—"
 *     and sorts last on density; the Postnummer button loads the real 605
 *     rows, and the three street-postcode groups read as the DAGI filter
 *     labels them ("1050–1473 København K").
 *  4. Deep link #/analytics?tab=dagi-areas&layer=region&sort=heard restores
 *     both; another tab drops layer= and sort= from the URL.
 *  5. Perf (AGENTS.md rule 0), 375x560 at a plain 4x CPU throttle
 *     (CDP Emulation.setCPUThrottlingRate rate 4, not relative to the host,
 *     as the #1002 M3 suite does): the first render of the 605 postnummer
 *     rows <= 250 ms and one re-sort <= 100 ms to the next painted frame
 *     (the tab's `:frame` measures, which include style, layout and paint;
 *     the JS-only part is printed too); best of 5. Each best is judged over
 *     the lowest of a reference workload timed after each run at the same
 *     throttle (#1490, tests/dagi-perf-reference.js), below
 *     perf.M2_RATIO_LIMIT, so a page twice as slow fails on a fast runner
 *     too; the 250 / 100 ms budgets stay, unscaled, as the outer ceiling.
 *
 * Screenshots go to DAGI_SHOTS_DIR when set.
 * Defaults to localhost:13581 — NEVER point at prod (AGENTS.md). CI sets BASE_URL.
 * Run: BASE_URL=http://localhost:13581 node test-issue-1002-m2-dagi-comparison-e2e.js
 */
'use strict';
const path = require('path');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');
const { AxeBuilder } = require('@axe-core/playwright');
const perf = require('./tests/dagi-perf-reference');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOTS = process.env.DAGI_SHOTS_DIR || '';
// Owner decision 2026-12-02 (PR #1069 fix rounds 3-4, F1): the budgets at a
// plain 4x CPU throttle are 250 ms (render) and 100 ms (re-sort), raised from
// 150 / 50 after CI measured render 180 ms and re-sort 86 ms. They are asserted
// as written: no host calibration, no scaling. Since #1490 they are the
// outer ceiling; the ratio over the reference workload is the verdict.
const CPU_THROTTLE = 4;
// Five measurements, the best counts (#1931): a stall only adds time, and the
// best of three read 1.471 once against the limit 1.45 on a normal run. The
// first render shares the loop, so it is best of five too.
const PERF_RUNS = 5;
const RENDER_BUDGET_MS = 250;
const SORT_BUDGET_MS = 100;

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

// Deterministic synthetic numbers on the real rows: varied, some ties, one
// gap of each kind, Christiansø without a density.
function populate(resp) {
  resp.rows.forEach((r, i) => {
    const n = (i * 37) % 23;
    r.nodes = n; r.repeaters = Math.floor(n * 0.8); r.active = Math.floor(n * 0.6); r.observers = n % 4;
    r.heard = r.observers ? (i * 811) % 5000 : 0; r.relayed = r.repeaters ? (i * 97) % 900 : 0;
    r.avgHopsHeard = r.heard ? 1 + (i % 50) / 10 : null;
    r.repeatersPer100Km2 = r.outsideKommune ? null : r.repeaters / (r.areaKm2 / 100);
    r.observersPer100Km2 = r.outsideKommune ? null : r.observers / (r.areaKm2 / 100);
    const g = [];
    if (!r.nodes) g.push('no-nodes');
    else {
      if (!r.repeaters) g.push('no-repeater'); else if (!r.observers) g.push('no-observer');
      if (!r.heard && !r.relayed) g.push('nothing-heard');
    }
    r.gaps = g.length ? g : undefined;
  });
  return resp;
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1002 M2 Areas (DAGI) comparison against ${BASE} ===\n`);
  const errors = [];

  async function cold(viewport, touch, opts) {
    opts = opts || {};
    const ctx = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch });
    await ctx.addInitScript(() => {
      try {
        localStorage.setItem('meshcore-theme', 'light');
        localStorage.removeItem('meshcore-dagi-filter');
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
          .forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      } catch (_) {}
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(20000);
    page.on('console', (m) => { if (m.type() === 'error' && !/tile|net::ERR|Failed to load resource/i.test(m.text())) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    const reqs = { overview: [], comparison: [], tableGen: [], overviewGen: [] };
    page.on('request', (r) => {
      if (/\/api\/analytics\/dagi-area\?/.test(r.url())) reqs.overview.push(r.url());
      if (/\/api\/analytics\/dagi-areas\?/.test(r.url())) reqs.comparison.push(r.url());
    });
    page.on('response', async (r) => {
      if (/\/api\/analytics\/dagi-area\?/.test(r.url())) { try { reqs.overviewGen.push((await r.json()).generatedAt); } catch (_) {} }
    });
    if (opts.populate) {
      await ctx.route(/\/api\/analytics\/dagi-areas\?/, async (route) => {
        const real = await (await route.fetch()).json();
        reqs.tableGen.push(real.generatedAt);
        route.fulfill({ json: populate(real) });
      });
    }
    return { ctx, page, reqs };
  }
  async function shot(page, name) { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png'), fullPage: false }); }
  const rowsShown = (page, n) => page.waitForFunction((count) => document.querySelectorAll('.analytics-dagi-row').length === count, n);
  const codes = (page) => page.evaluate(() => Array.from(document.querySelectorAll('.analytics-dagi-row')).map((r) => r.getAttribute('data-code')));
  // Tag every row node; sameNodes() is true while the same nodes are shown.
  const tagRows = (page) => page.evaluate(() => { document.querySelectorAll('.analytics-dagi-row').forEach((r) => { r.__m2 = r.getAttribute('data-code'); }); });
  const sameNodes = (page) => page.evaluate(() => Array.from(document.querySelectorAll('.analytics-dagi-row')).every((r) => r.__m2 === r.getAttribute('data-code')));
  const hash = (page) => page.evaluate(() => location.hash);
  const noSideways = (page, w) => page.evaluate((width) => document.documentElement.scrollWidth <= width, w);

  await step('375x560, cold start, real taps: the kommune list, a sort select change re-sorts the same rows', async () => {
    const { ctx, page, reqs } = await cold({ width: 375, height: 560 }, true, { populate: true });
    await page.goto(BASE + '/#/analytics', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.tab-btn[data-tab="dagi-areas"]:not([hidden])', { state: 'attached' });
    await tapWhenSettled(page, '.tab-btn[data-tab="dagi-areas"]', { minHeight: 24 });
    await rowsShown(page, 99);
    assert(reqs.comparison.length === 1 && /layer=kommune$/.test(reqs.comparison[0]), 'requests ' + reqs.comparison.join(' '));
    assert(reqs.overview.length === 0, 'an overview request with nothing picked');
    const layout = await page.evaluate(() => ({
      thead: getComputedStyle(document.querySelector('.analytics-dagi-table thead')).display,
      select: getComputedStyle(document.querySelector('.analytics-dagi-sort-select')).display,
      cells: Array.from(document.querySelectorAll('.analytics-dagi-row')[0].children).filter((c) => getComputedStyle(c).display !== 'none').map((c) => c.getAttribute('data-k')),
    }));
    assert(layout.select !== 'none', 'phone layout ' + JSON.stringify(layout));
    assert(layout.cells[0] === 'name' && layout.cells[1] === 'nodes', 'phone cells ' + layout.cells.join(','));
    await tagRows(page);
    const sel = page.locator('.analytics-dagi-sort-select select');
    await sel.scrollIntoViewIfNeeded();
    const box = await sel.boundingBox();
    assert(box && box.height >= 44, 'select box ' + JSON.stringify(box));
    await sel.selectOption('heard');
    await page.waitForFunction(() => /sort=heard/.test(location.hash));
    const order = await page.evaluate(() => Array.from(document.querySelectorAll('.analytics-dagi-row')).map((r) => Number(r.querySelector('td[data-k="heard"]').textContent.replace(/,/g, ''))));
    for (let i = 1; i < order.length; i++) assert(order[i - 1] >= order[i], 'heard not descending at ' + i + ': ' + order.slice(0, 10).join(','));
    assert(await sameNodes(page), 'the rows were rebuilt, not moved');
    const shown = await page.evaluate(() => Array.from(document.querySelectorAll('.analytics-dagi-row')[0].children).filter((c) => getComputedStyle(c).display !== 'none').map((c) => c.getAttribute('data-k')));
    assert(shown.indexOf('heard') > 0, 'the sorted metric is not shown: ' + shown.join(','));
    assert(reqs.comparison.length === 1, 'a re-sort fetched again');
    assert(await noSideways(page, 375), 'sideways scroll');
    // R3's content-visibility: a row not drawn yet is estimated at its real
    // height (with and without gap chips), so the page does not change
    // height as rows are drawn (no jump, a stable end of the page).
    const heights = await page.evaluate(() => {
      const rows = document.querySelectorAll('.analytics-dagi-row');
      const est = document.documentElement.scrollHeight;
      rows.forEach((tr) => { tr.style.contentVisibility = 'visible'; });
      const real = document.documentElement.scrollHeight;
      rows.forEach((tr) => { tr.style.contentVisibility = ''; });
      return { est, real, gaps: document.querySelectorAll('.analytics-dagi-row-gaps').length, rows: rows.length };
    });
    assert(heights.gaps > 0 && heights.gaps < heights.rows, 'the data has rows with and without gaps: ' + JSON.stringify(heights));
    assert(Math.abs(heights.est - heights.real) <= 2, 'the row height estimate is off: ' + JSON.stringify(heights));
    await shot(page, 'm2-phone-sorted');
    await ctx.close();
  });

  await step('375x560, a row tap picks the area: URL, one overview request, the card, the same rows marked', async () => {
    const { ctx, page, reqs } = await cold({ width: 375, height: 560 }, true, { populate: true });
    await page.goto(BASE + '/#/analytics?tab=dagi-areas', { waitUntil: 'domcontentloaded' });
    await rowsShown(page, 99);
    await tagRows(page);
    // Aarhus sorts last by name (Danish: aa is å), so the tap is far below
    // where the overview card is drawn.
    await page.locator('.analytics-dagi-row[data-code="0751"]').scrollIntoViewIfNeeded();
    const scrolledTo = await page.evaluate(() => window.scrollY);
    assert(scrolledTo > 2000, 'the row is not far down: scrollY ' + scrolledTo);
    await tapWhenSettled(page, '.analytics-dagi-row[data-code="0751"] .analytics-dagi-pick', { minHeight: 44 });
    await page.waitForSelector('.analytics-dagi-card', { state: 'visible' });
    // R1: the card is brought into view, under the sticky top bar.
    // A smooth scroll: wait until it has settled (scrollY unchanged over
    // 10 frames), then read where the card ended up.
    await page.waitForFunction(() => new Promise((done) => {
      let last = -1, still = 0;
      const tick = () => {
        if (window.scrollY === last) still++; else { still = 0; last = window.scrollY; }
        if (still >= 10) return done(true);
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }), null, { timeout: 5000 });
    await page.waitForFunction(() => {
      const r = document.querySelector('.analytics-dagi-card').getBoundingClientRect();
      return r.top >= 0 && r.top < innerHeight / 2;
    }, null, { timeout: 5000 });
    const view = await page.evaluate(() => {
      const card = document.querySelector('.analytics-dagi-card').getBoundingClientRect();
      const nav = document.querySelector('.top-nav');
      const title = document.querySelector('.analytics-dagi-title');
      const hit = document.elementFromPoint(innerWidth / 2, title.getBoundingClientRect().top + 4);
      return { top: card.top, navBottom: nav ? nav.getBoundingClientRect().bottom : 0, focused: document.activeElement === title, titleHit: !!hit && title.contains(hit) };
    });
    assert(view.top >= view.navBottom, 'the card is under the top bar: ' + JSON.stringify(view));
    assert(view.titleHit, 'the card heading is not the visible element at its place: ' + JSON.stringify(view));
    assert(view.focused, 'focus did not move to the card heading');
    const h = await hash(page);
    assert(/kommune=0751/.test(h) && /layer=kommune/.test(h) && /tab=dagi-areas/.test(h), 'hash ' + h);
    assert(reqs.overview.length === 1 && /dagi-area\?kommune=0751$/.test(reqs.overview[0]), 'overview requests ' + reqs.overview.join(' '));
    // N1: the table is fetched again only when the overview came from a
    // newer analytics pass (the pass runs every 5 min, so rarely here).
    for (let i = 0; i < 100 && !reqs.overviewGen.length; i++) await page.waitForTimeout(20);
    const newer = reqs.overviewGen.length && reqs.overviewGen[0] > reqs.tableGen[0];
    assert(reqs.comparison.length === (newer ? 2 : 1), 'the table was fetched again: ' + reqs.comparison.join(' ') + ' ' + JSON.stringify(reqs.tableGen) + ' ' + JSON.stringify(reqs.overviewGen));
    const title = await page.evaluate(() => document.querySelector('.analytics-dagi-title').textContent);
    assert(title === 'Aarhus', 'card ' + title);
    assert(await sameNodes(page), 'the rows were rebuilt by the pick');
    const cur = await page.evaluate(() => Array.from(document.querySelectorAll('.analytics-dagi-row[aria-current="true"]')).map((r) => r.getAttribute('data-code')));
    assert(cur.length === 1 && cur[0] === '0751', 'marked ' + cur.join(','));
    assert(await page.evaluate(() => document.querySelector('.analytics-dagi-card .stat-card[data-stat="density"]').getAttribute('title').includes('the active repeaters with a position')), 'density card tooltip');
    await shot(page, 'm2-phone-picked');
    // N3: on a phone the shown number carries its label, visibly and in
    // the accessibility tree (the header row is only visually hidden).
    const lab = await page.evaluate(() => {
      const td = document.querySelector('.analytics-dagi-row[data-code="0751"] td[data-k="nodes"]');
      const th = document.querySelector('.analytics-dagi-table thead');
      return { before: getComputedStyle(td, '::before').content, thead: getComputedStyle(th).display, theadH: th.getBoundingClientRect().height };
    });
    assert(lab.before === '"Nodes"', 'phone label ' + JSON.stringify(lab));
    assert(lab.thead !== 'none' && lab.theadH <= 1, 'the header row is removed, not visually hidden: ' + JSON.stringify(lab));
    const aria = await page.locator('.analytics-dagi-row[data-code="0751"]').ariaSnapshot();
    assert(/Nodes/.test(aria), 'the row has no label for its number in the accessibility tree: ' + aria);
    for (const theme of ['light', 'dark']) {
      await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      await page.locator('.analytics-dagi-row[aria-current="true"]').scrollIntoViewIfNeeded();
      const axe = await new AxeBuilder({ page }).include('.analytics-dagi-compare').withTags(['wcag2a', 'wcag2aa']).analyze();
      assert(axe.violations.length === 0, theme + ' axe: ' + axe.violations.map((v) => v.id + ' ' + v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')).join(' | '));
    }
    await ctx.close();
  });

  await step('1440x900: header sort, density tooltip and Christiansø, then the real 605 postnummer rows', async () => {
    const { ctx, page, reqs } = await cold({ width: 1440, height: 900 }, false, { populate: true });
    await page.goto(BASE + '/#/analytics?tab=dagi-areas', { waitUntil: 'domcontentloaded' });
    await rowsShown(page, 99);
    assert(await page.evaluate(() => getComputedStyle(document.querySelector('.analytics-dagi-sort-select')).display === 'none'), 'the phone select on a desktop');
    await tagRows(page);
    await page.click('th[data-k="heard"] .analytics-dagi-sort');
    await page.waitForFunction(() => /sort=heard/.test(location.hash));
    assert(await page.evaluate(() => document.querySelector('th[data-k="heard"]').getAttribute('aria-sort')) === 'descending', 'aria-sort');
    assert(await page.evaluate(() => document.querySelector('th[data-k="name"]').getAttribute('aria-sort')) === null, 'name still sorted');
    assert(await sameNodes(page), 'rows rebuilt by a header click');
    await page.click('th[data-k="repeatersPer100Km2"] .analytics-dagi-sort');
    const c = await codes(page);
    assert(c[c.length - 1] === '0411', 'Christiansø not last on density: ' + c.slice(-3).join(','));
    const t = await page.evaluate(() => ({
      th: document.querySelector('th[data-k="repeatersPer100Km2"]').getAttribute('title'),
      chr: document.querySelector('.analytics-dagi-row[data-code="0411"] td[data-k="repeatersPer100Km2"]').textContent,
      td: document.querySelector('.analytics-dagi-row[data-code="0751"] td[data-k="repeatersPer100Km2"]').getAttribute('title'),
      val: document.querySelector('.analytics-dagi-row[data-code="0751"] td[data-k="repeatersPer100Km2"]').textContent,
    }));
    assert(/DAGI land area in units of 100 km²/.test(t.th), 'header tooltip ' + t.th);
    assert(t.chr === '—', 'Christiansø density ' + t.chr);
    assert(/^\d+\.\d\d$/.test(t.val) && t.td.includes('= ' + t.val), 'Aarhus density ' + t.val + ' / ' + t.td);
    await shot(page, 'm2-desktop-kommune');
    await page.click('.analytics-dagi-layer[data-layer="postnummer"]');
    await rowsShown(page, 605);
    assert(/layer=postnummer/.test(await hash(page)), 'layer not in URL');
    assert(reqs.comparison.length === 2 && /layer=postnummer$/.test(reqs.comparison[1]), 'requests ' + reqs.comparison.join(' '));
    const groups = await page.evaluate(() => ['1050', '1550', '1800'].map((c) => {
      const r = document.querySelector('.analytics-dagi-row[data-code="' + c + '"]');
      return r ? r.querySelector('.analytics-dagi-pick').textContent : null;
    }));
    // R2: the DAGI filter's own labels (DagiFilter.labelFor), as the
    // trigger and the overview card read for the same pick.
    assert(groups.join(' | ') === '1050–1473 København K | 1550–1799 København V | 1800–1974 Frederiksberg C', 'groups ' + groups.join(' | '));
    assert(await page.evaluate(() => document.querySelector('.analytics-dagi-row[data-code="8000"] .analytics-dagi-pick').textContent) === '8000 Aarhus C', 'a plain postnummer label');
    await page.click('.analytics-dagi-row[data-code="1050"] .analytics-dagi-pick');
    await page.waitForSelector('.analytics-dagi-card .analytics-dagi-title');
    const trig = await page.evaluate(() => ({ title: document.querySelector('.analytics-dagi-title').textContent, trigger: document.querySelector('#analyticsDagiFilter .dagi-trigger') ? document.querySelector('#analyticsDagiFilter .dagi-trigger').textContent : '' }));
    assert(trig.title === groups[0], 'card ' + JSON.stringify(trig));
    assert(trig.trigger.includes(groups[0]), 'trigger ' + JSON.stringify(trig));
    await ctx.close();
  });

  await step('deep link layer=region&sort=heard restores both; another tab drops them', async () => {
    const { ctx, page, reqs } = await cold({ width: 1440, height: 900 }, false, { populate: true });
    await page.goto(BASE + '/#/analytics?tab=dagi-areas&layer=region&sort=heard', { waitUntil: 'domcontentloaded' });
    await rowsShown(page, 5);
    assert(reqs.comparison.length === 1 && /layer=region$/.test(reqs.comparison[0]), 'requests ' + reqs.comparison.join(' '));
    const st = await page.evaluate(() => ({
      pressed: Array.from(document.querySelectorAll('.analytics-dagi-layer[aria-pressed="true"]')).map((b) => b.getAttribute('data-layer')),
      sort: document.querySelector('th[aria-sort]').getAttribute('data-k'),
      select: document.querySelector('.analytics-dagi-sort-select select').value,
    }));
    assert(st.pressed.join() === 'region' && st.sort === 'heard' && st.select === 'heard', JSON.stringify(st));
    await page.click('.tab-btn[data-tab="roles"]');
    await page.waitForFunction(() => /tab=roles/.test(location.hash));
    const h = await hash(page);
    assert(!/layer=/.test(h) && !/sort=/.test(h), 'hash after a tab switch ' + h);
    await ctx.close();
  });

  await step(`perf: 605 postnummer rows, first render <= ${perf.M2_RATIO_LIMIT.render} and re-sort <= ${perf.M2_RATIO_LIMIT.sort} over the reference, within ${RENDER_BUDGET_MS} / ${SORT_BUDGET_MS} ms to the next frame at a plain ${CPU_THROTTLE}x CPU throttle`, async () => {
    let bestRender = Infinity, bestSort = Infinity, bestRenderJs = 0, bestSortJs = 0;
    const runs = [];
    console.log(`    CPU throttle ${CPU_THROTTLE}x (CDP Emulation.setCPUThrottlingRate), ratio limits ${perf.M2_RATIO_LIMIT.render} / ${perf.M2_RATIO_LIMIT.sort} over the reference, fixed limits ${RENDER_BUDGET_MS} / ${SORT_BUDGET_MS} ms`);
    for (let run = 0; run < PERF_RUNS; run++) {
      const { ctx, page } = await cold({ width: 375, height: 560 }, true, { populate: true });
      const cdp = await ctx.newCDPSession(page);
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU_THROTTLE });
      await page.goto(BASE + '/#/analytics?tab=dagi-areas&layer=postnummer', { waitUntil: 'domcontentloaded' });
      await rowsShown(page, 605);
      const entries = (name) => page.evaluate((n) => performance.getEntriesByName(n).map((e) => e.duration), name);
      await page.waitForFunction(() => performance.getEntriesByName('dagi-areas:render:frame').length > 0);
      const render = await entries('dagi-areas:render:frame');
      const renderJs = await entries('dagi-areas:render');
      // Postnumre have no density (owner, 2026-12-02): the re-sort is by the
      // repeater count, the same numeric sort over the same 605 rows.
      await page.locator('.analytics-dagi-sort-select select').selectOption('repeaters');
      await page.waitForFunction(() => performance.getEntriesByName('dagi-areas:sort:frame').length > 0);
      const sort = await entries('dagi-areas:sort:frame');
      const sortJs = await entries('dagi-areas:sort');
      assert(render.length === 1 && sort.length === 1 && renderJs.length === 1 && sortJs.length === 1, 'measures ' + [render, renderJs, sort, sortJs].join(' / '));
      // The frame measure starts where the JS one does and ends later.
      assert(render[0] >= renderJs[0] && sort[0] >= sortJs[0], 'frame shorter than its JS part');
      // After the measures, at the same throttle (#1490).
      const ref = await page.evaluate(`(${perf.referenceWork})(${perf.REF_SHAPES}, ${perf.REF_VERTS})`);
      runs.push({ render: render[0], sort: sort[0], ref });
      console.log(`    run ${run + 1}: render ${renderJs[0].toFixed(1)} ms JS, ${render[0].toFixed(1)} ms to the frame; re-sort ${sortJs[0].toFixed(1)} ms JS, ${sort[0].toFixed(1)} ms to the frame; reference ${ref.toFixed(1)} ms`);
      if (render[0] < bestRender) { bestRender = render[0]; bestRenderJs = renderJs[0]; }
      if (sort[0] < bestSort) { bestSort = sort[0]; bestSortJs = sortJs[0]; }
      await ctx.close();
    }
    console.log(`    605 rows at ${CPU_THROTTLE}x throttling, best of ${PERF_RUNS} to the next frame: first render ${bestRender.toFixed(1)} ms (JS ${bestRenderJs.toFixed(1)}), re-sort ${bestSort.toFixed(1)} ms (JS ${bestSortJs.toFixed(1)})`);
    const rv = perf.verdict('first render', runs.map((r) => ({ work: r.render, ref: r.ref })), { ratioLimit: perf.M2_RATIO_LIMIT.render, ceilingMs: RENDER_BUDGET_MS });
    const sv = perf.verdict('re-sort', runs.map((r) => ({ work: r.sort, ref: r.ref })), { ratioLimit: perf.M2_RATIO_LIMIT.sort, ceilingMs: SORT_BUDGET_MS });
    console.log(`    over the lowest reference ${rv.ref.toFixed(1)} ms (${perf.REF_SHAPES} SVG paths of ${perf.REF_VERTS} points, same throttle): first render ${rv.ratio.toFixed(3)} (limit ${perf.M2_RATIO_LIMIT.render}), re-sort ${sv.ratio.toFixed(3)} (limit ${perf.M2_RATIO_LIMIT.sort}) (#1490)`);
    const fails = rv.fails.concat(sv.fails);
    assert(!fails.length, `${fails.join('; ')} (throttle ${CPU_THROTTLE}x)`);
  });

  await step('no page errors', async () => {
    assert(errors.length === 0, errors.join(' | '));
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
