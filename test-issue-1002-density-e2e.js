#!/usr/bin/env node
/* Issue #1002 follow-up — the density columns (owner decision 2026-12-02).
 *
 * Against the real Go server. The real GET /api/analytics/dagi-areas is
 * checked first: every postnummer row (the street-postcode groups too) has
 * null densities, every kommune row but Christiansø has them, and every row
 * carries activeRepeaters. The UI cases answer the comparison request with
 * the real rows (real codes and names) and synthetic numbers in the
 * server's shape, so some repeaters are inactive.
 *
 *  1. 1440x900: the kommune table shows "12 (3 inactive)" in Repeaters and
 *     the density column; the Postnummer button hides the density header
 *     and cells (computed style), the other columns stay, a Heard header
 *     click still sorts, and the note says postnumre have no density.
 *  2. 375x560 (touch), real taps: on postnumre the sort select offers no
 *     density, the Repeaters sort shows "N (M inactive)" with its label on
 *     one line inside the screen, nothing scrolls sideways; back on
 *     kommuner the density option is offered again.
 *  3. 375x560: a layer=postnummer&map=1 link colours the map by the
 *     repeater count (legend), never by density.
 *
 * Screenshots go to DAGI_SHOTS_DIR when set.
 * Defaults to localhost:13581 — NEVER point at prod (AGENTS.md). CI sets BASE_URL.
 * Run: BASE_URL=http://localhost:13581 node test-issue-1002-density-e2e.js
 */
'use strict';
const path = require('path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOTS = process.env.DAGI_SHOTS_DIR || '';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

// Synthetic numbers on the real rows, in the server's semantics: density
// over the active repeaters, none for postnumre or Christiansø.
function populate(resp) {
  const dens = resp.layer !== 'postnummer';
  resp.rows.forEach((r, i) => {
    const n = (i * 37) % 23;
    r.nodes = n; r.repeaters = Math.floor(n * 0.8); r.activeRepeaters = Math.max(0, r.repeaters - (i % 4));
    r.active = Math.floor(n * 0.6); r.observers = n % 4;
    r.heard = r.observers ? (i * 811) % 5000 : 0; r.relayed = r.repeaters ? (i * 97) % 900 : 0;
    r.repeatersPer100Km2 = dens && !r.outsideKommune ? r.activeRepeaters / (r.areaKm2 / 100) : null;
    r.observersPer100Km2 = dens && !r.outsideKommune ? r.observers / (r.areaKm2 / 100) : null;
    r.gaps = undefined;
  });
  return resp;
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1002 density (active only, none for postnumre) against ${BASE} ===\n`);
  const errors = [];

  async function cold(viewport, touch) {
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
    await ctx.route(/\/api\/analytics\/dagi-areas\?/, async (route) => {
      const real = await (await route.fetch()).json();
      route.fulfill({ json: populate(real) });
    });
    return { ctx, page };
  }
  async function shot(page, name) { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png'), fullPage: false }); }
  const rowsShown = (page, n) => page.waitForFunction((count) => document.querySelectorAll('.analytics-dagi-row').length === count, n);
  const shown = (page, sel) => page.evaluate((s) => Array.from(document.querySelectorAll(s)).map((e) => getComputedStyle(e).display !== 'none'), sel);
  const noSideways = (page, w) => page.evaluate((width) => document.documentElement.scrollWidth <= width, w);
  const layerBtn = (l) => `.analytics-dagi-layer[data-layer="${l}"]`;

  await step('the real API: postnumre (groups too) have no density, kommuner have one but Christiansø, activeRepeaters on every row', async () => {
    const get = async (l) => { const r = await fetch(BASE + '/api/analytics/dagi-areas?layer=' + l); assert(r.ok, l + ' HTTP ' + r.status); return r.json(); };
    const pn = await get('postnummer');
    assert(pn.rows.length === 605, 'postnummer rows ' + pn.rows.length);
    const groups = pn.rows.filter((r) => r.group);
    assert(groups.length === 3, 'groups ' + groups.length);
    for (const r of pn.rows) {
      assert(r.repeatersPer100Km2 === null && r.observersPer100Km2 === null, 'postnummer ' + r.code + ' density ' + r.repeatersPer100Km2 + '/' + r.observersPer100Km2);
      assert(typeof r.activeRepeaters === 'number', 'postnummer ' + r.code + ' activeRepeaters ' + r.activeRepeaters);
    }
    const km = await get('kommune');
    for (const r of km.rows) {
      assert(typeof r.activeRepeaters === 'number' && r.activeRepeaters <= r.repeaters, 'kommune ' + r.code + ' activeRepeaters');
      if (r.outsideKommune) assert(r.repeatersPer100Km2 === null, 'Christiansø has a density');
      else assert(typeof r.repeatersPer100Km2 === 'number' && typeof r.observersPer100Km2 === 'number', 'kommune ' + r.code + ' no density');
    }
  });

  await step('1440x900: Repeaters reads "N (M inactive)"; postnumre hide the density header and cells, the rest still sorts', async () => {
    const { ctx, page } = await cold({ width: 1440, height: 900 }, false);
    await page.goto(BASE + '/#/analytics?tab=dagi-areas', { waitUntil: 'domcontentloaded' });
    await rowsShown(page, 99);
    const cells = await page.$$eval('.analytics-dagi-row td[data-k="repeaters"]', (tds) => tds.map((t) => t.textContent));
    assert(cells.some((t) => /^\d+ \(\d+ inactive\)$/.test(t)), 'no "(N inactive)" cell: ' + cells.slice(0, 8).join('|'));
    assert(cells.some((t) => /^\d+$/.test(t)), 'no plain count');
    assert((await shown(page, '.analytics-dagi-table th[data-k="repeatersPer100Km2"]')).every(Boolean), 'kommune density header hidden');
    assert((await shown(page, '.analytics-dagi-row td[data-k="repeatersPer100Km2"]')).every(Boolean), 'kommune density cells hidden');
    await shot(page, 'density-desktop-kommune');
    await page.click(layerBtn('postnummer'));
    await rowsShown(page, 605);
    assert(!(await shown(page, '.analytics-dagi-table th[data-k="repeatersPer100Km2"]')).some(Boolean), 'postnummer density header shown');
    assert(!(await shown(page, '.analytics-dagi-row td[data-k="repeatersPer100Km2"]')).some(Boolean), 'postnummer density cells shown');
    assert((await shown(page, '.analytics-dagi-table th[data-k="repeaters"], .analytics-dagi-table th[data-k="heard"]')).every(Boolean), 'other headers hidden');
    // The header row and a body row still line up: as many visible cells.
    const widths = await page.evaluate(() => {
      const vis = (el) => Array.from(el.children).filter((c) => getComputedStyle(c).display !== 'none').length;
      return [vis(document.querySelector('.analytics-dagi-table thead tr')), vis(document.querySelector('.analytics-dagi-row'))];
    });
    assert(widths[0] === widths[1], 'header ' + widths[0] + ' vs row ' + widths[1] + ' cells');
    await page.click('.analytics-dagi-table th[data-k="heard"] .analytics-dagi-sort');
    await page.waitForFunction(() => document.querySelector('.analytics-dagi-table').getAttribute('data-sort') === 'heard');
    const heard = await page.$$eval('.analytics-dagi-row td[data-k="heard"]', (tds) => tds.slice(0, 20).map((t) => Number(t.textContent.replace(/,/g, ''))));
    assert(heard.every((v, i) => i === 0 || heard[i - 1] >= v), 'not sorted by heard: ' + heard.join(','));
    const note = await page.textContent('.analytics-dagi-density-note');
    assert(/Postnumre have no density/.test(note), note);
    await shot(page, 'density-desktop-postnummer');
    await ctx.close();
  });

  await step('375x560, real taps: postnumre offer no density sort; Repeaters shows "N (M inactive)" inside the screen', async () => {
    const { ctx, page } = await cold({ width: 375, height: 560 }, true);
    await page.goto(BASE + '/#/analytics?tab=dagi-areas&sort=repeatersPer100Km2', { waitUntil: 'domcontentloaded' });
    await rowsShown(page, 99);
    const opts = () => page.$$eval('.analytics-dagi-sort-select option', (os) => os.filter((o) => !o.hidden && !o.disabled).map((o) => o.value));
    assert((await opts()).includes('repeatersPer100Km2'), 'kommune: no density option');
    await tapWhenSettled(page, layerBtn('postnummer'), { minHeight: 24 });
    await rowsShown(page, 605);
    assert(!(await opts()).includes('repeatersPer100Km2'), 'postnummer offers density: ' + (await opts()).join(','));
    assert(await page.$eval('.analytics-dagi-table', (t) => t.getAttribute('data-sort')) === 'repeaters', 'the density sort did not fall back to Repeaters');
    assert(/sort=repeaters(&|$)/.test(await page.evaluate(() => location.hash)), 'URL sort');
    const first = await page.evaluate(() => {
      const td = Array.from(document.querySelectorAll('.analytics-dagi-row td[data-k="repeaters"]')).find((t) => /inactive/.test(t.textContent));
      if (!td) return null;
      td.scrollIntoView();
      const b = td.getBoundingClientRect();
      return { text: td.textContent, label: getComputedStyle(td, '::before').content, right: b.right, h: b.height, shown: getComputedStyle(td).display !== 'none' };
    });
    assert(first && first.shown && /^\d+ \(\d+ inactive\)$/.test(first.text), 'phone cell ' + JSON.stringify(first));
    assert(first.right <= 375 && first.h < 40, 'cell outside the screen or wrapped: ' + JSON.stringify(first));
    assert(!(await shown(page, '.analytics-dagi-row td[data-k="repeatersPer100Km2"]')).some(Boolean), 'phone density cells shown');
    assert(await noSideways(page, 375), 'sideways scroll');
    await shot(page, 'density-phone-postnummer');
    await page.selectOption('.analytics-dagi-sort-select select', 'heard');
    await page.waitForFunction(() => document.querySelector('.analytics-dagi-table').getAttribute('data-sort') === 'heard');
    await tapWhenSettled(page, layerBtn('kommune'), { minHeight: 24 });
    await rowsShown(page, 99);
    assert((await opts()).includes('repeatersPer100Km2'), 'kommune lost the density option');
    await page.selectOption('.analytics-dagi-sort-select select', 'repeatersPer100Km2');
    await page.waitForFunction(() => document.querySelector('.analytics-dagi-table').getAttribute('data-sort') === 'repeatersPer100Km2');
    assert((await shown(page, '.analytics-dagi-row td[data-k="repeatersPer100Km2"]')).some(Boolean), 'kommune density cells not shown on the phone');
    await ctx.close();
  });

  await step('375x560: a postnummer map link colours by the repeater count, never density', async () => {
    const { ctx, page } = await cold({ width: 375, height: 560 }, true);
    await page.goto(BASE + '/#/analytics?tab=dagi-areas&layer=postnummer&map=1', { waitUntil: 'domcontentloaded' });
    await rowsShown(page, 605);
    await page.waitForSelector('.analytics-dagi-legend-title');
    const title = await page.textContent('.analytics-dagi-legend-title');
    assert(/^Colour: Repeaters \(/.test(title) && !/100 km²/.test(title), title);
    assert(await noSideways(page, 375), 'sideways scroll');
    await shot(page, 'density-phone-postnummer-map');
    await ctx.close();
  });

  await step('no console errors', async () => { assert(!errors.length, errors.join(' | ')); });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
