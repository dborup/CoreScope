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
 *  2. Phone: a tap on a row picks the area: kommune= and layer= go in the
 *     URL, exactly one overview request is sent for it, the card shows it,
 *     the table keeps its row nodes and marks the row; axe finds no
 *     contrast or name issue in the table with the marked row, in light
 *     and dark.
 *  3. Desktop 1440x900: a click on the Heard header sorts (aria-sort, URL),
 *     the density header and cells carry the tooltip, Christiansø reads "—"
 *     and sorts last on density; the Postnummer button loads the real 605
 *     rows (with the three street-postcode groups).
 *  4. Deep link #/analytics?tab=dagi-areas&layer=region&sort=heard restores
 *     both; another tab drops layer= and sort= from the URL.
 *  5. Perf (AGENTS.md rule 0), 375x560 at 4x CPU throttling: the first
 *     render of the 605 postnummer rows <= 150 ms and one re-sort <= 50 ms,
 *     from the tab's own performance.measure entries; best of 3 runs.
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

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOTS = process.env.DAGI_SHOTS_DIR || '';
const RENDER_BUDGET_MS = 150;
const SORT_BUDGET_MS = 50;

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
    const reqs = { overview: [], comparison: [] };
    page.on('request', (r) => {
      if (/\/api\/analytics\/dagi-area\?/.test(r.url())) reqs.overview.push(r.url());
      if (/\/api\/analytics\/dagi-areas\?/.test(r.url())) reqs.comparison.push(r.url());
    });
    if (opts.populate) {
      await ctx.route(/\/api\/analytics\/dagi-areas\?/, async (route) => {
        const real = await (await route.fetch()).json();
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
    assert(layout.thead === 'none' && layout.select !== 'none', 'phone layout ' + JSON.stringify(layout));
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
    await shot(page, 'm2-phone-sorted');
    await ctx.close();
  });

  await step('375x560, a row tap picks the area: URL, one overview request, the card, the same rows marked', async () => {
    const { ctx, page, reqs } = await cold({ width: 375, height: 560 }, true, { populate: true });
    await page.goto(BASE + '/#/analytics?tab=dagi-areas', { waitUntil: 'domcontentloaded' });
    await rowsShown(page, 99);
    await tagRows(page);
    await tapWhenSettled(page, '.analytics-dagi-row[data-code="0751"] .analytics-dagi-pick', { minHeight: 44 });
    await page.waitForSelector('.analytics-dagi-card', { state: 'visible' });
    const h = await hash(page);
    assert(/kommune=0751/.test(h) && /layer=kommune/.test(h) && /tab=dagi-areas/.test(h), 'hash ' + h);
    assert(reqs.overview.length === 1 && /dagi-area\?kommune=0751$/.test(reqs.overview[0]), 'overview requests ' + reqs.overview.join(' '));
    assert(reqs.comparison.length === 1, 'the table was fetched again: ' + reqs.comparison.join(' '));
    const title = await page.evaluate(() => document.querySelector('.analytics-dagi-title').textContent);
    assert(title === 'Aarhus', 'card ' + title);
    assert(await sameNodes(page), 'the rows were rebuilt by the pick');
    const cur = await page.evaluate(() => Array.from(document.querySelectorAll('.analytics-dagi-row[aria-current="true"]')).map((r) => r.getAttribute('data-code')));
    assert(cur.length === 1 && cur[0] === '0751', 'marked ' + cur.join(','));
    assert(await page.evaluate(() => document.querySelector('.analytics-dagi-card .stat-card[data-stat="density"]').getAttribute('title').includes('every repeater with a position')), 'density card tooltip');
    await shot(page, 'm2-phone-picked');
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
    assert(groups.every((g, i) => g && g.startsWith(['1050', '1550', '1800'][i] + ' ')), 'groups ' + groups.join(' | '));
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

  await step(`perf: 605 postnummer rows render <= ${RENDER_BUDGET_MS} ms and re-sort <= ${SORT_BUDGET_MS} ms at 4x CPU throttling`, async () => {
    let bestRender = Infinity, bestSort = Infinity;
    for (let run = 0; run < 3; run++) {
      const { ctx, page } = await cold({ width: 375, height: 560 }, true, { populate: true });
      const cdp = await ctx.newCDPSession(page);
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
      await page.goto(BASE + '/#/analytics?tab=dagi-areas&layer=postnummer', { waitUntil: 'domcontentloaded' });
      await rowsShown(page, 605);
      const render = await page.evaluate(() => performance.getEntriesByName('dagi-areas:render').map((e) => e.duration));
      await page.locator('.analytics-dagi-sort-select select').selectOption('repeatersPer100Km2');
      await page.waitForFunction(() => performance.getEntriesByName('dagi-areas:sort').length > 0);
      const sort = await page.evaluate(() => performance.getEntriesByName('dagi-areas:sort').map((e) => e.duration));
      assert(render.length === 1 && sort.length === 1, 'measures ' + render + ' / ' + sort);
      bestRender = Math.min(bestRender, render[0]);
      bestSort = Math.min(bestSort, sort[0]);
      await ctx.close();
    }
    console.log(`    605 rows at 4x throttling, best of 3: first render ${bestRender.toFixed(1)} ms, re-sort ${bestSort.toFixed(1)} ms`);
    assert(bestRender <= RENDER_BUDGET_MS, `first render ${bestRender.toFixed(1)} ms > ${RENDER_BUDGET_MS}`);
    assert(bestSort <= SORT_BUDGET_MS, `re-sort ${bestSort.toFixed(1)} ms > ${SORT_BUDGET_MS}`);
  });

  await step('no page errors', async () => {
    assert(errors.length === 0, errors.join(' | '));
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
