#!/usr/bin/env node
/* Issue #1002 M3 — Analytics › Areas (DAGI): the choropleth ("Show map").
 *
 * Against the real Go server: its real GET /api/config/dagi/polygons (the
 * embedded DAGI asset) and its real GET /api/analytics/dagi-areas. The
 * fixture has no node inside Denmark, so every real row is zero; the
 * comparison request is answered with the real rows (real codes and names)
 * and synthetic numbers in the server's shape, as the M2 suite does. The
 * polygons are never stubbed.
 *
 *  1. Phone 375x560 (touch), light and dark, cold start on #/analytics with
 *     real taps: the Areas (DAGI) tab and its 99 kommune rows send no
 *     polygon request; a tap on "Show map" sends exactly one
 *     (layer=kommune), draws 99 shapes, shows the legend and the DAGI
 *     credit in the map's attribution, puts map=1 in the URL, colours
 *     Christiansø with the no-data colour, and nothing scrolls sideways.
 *     Choosing "Packets heard" in the sort select restyles the same shapes
 *     (the legend follows) and sends no request.
 *  2. Desktop 1440x900: the deep link …&layer=kommune&map=1 shows the map
 *     with one polygon request; a header click (Heard) restyles with no
 *     request; the map's one tooltip names Aarhus, then Odense under the
 *     pointer, and marks only those two shapes as described by it; a click
 *     on Aarhus picks it (kommune=0751 in the URL).
 *  3. A theme change restyles the drawn map (#1071 review F1): with the map
 *     shown at 1440x900, the dark-mode toggle (which sends no event) puts
 *     every fill in the dark ramp and every outline on --text-muted, and a
 *     customizer-style edit (--dagi-choro-5 plus theme-changed) reaches the
 *     map and the legend alike; no polygon request.
 *  4. Show → Hide → Show by real taps while the polygons load (delayed
 *     1.5 s): exactly one request, one drawing (#1071 review F2).
 *  4b. 375x560 (touch): a tap on the map keeps the map where it is
 *     (#1071 review N2). Taps on Aarhus, then Odense, on the visible map
 *     each pick the area (URL, card) while the map's top on screen moves
 *     by 2 px or less; a row tap afterwards still brings the overview up
 *     (#1069 R1).
 *  4c. The choropleth's Polygon subclass draws exactly what L.polygon
 *     draws from the same answer: every path's d attribute on one map,
 *     fitted and zoomed in on Aarhus and København (shapes clipped by
 *     Leaflet), kommune and postnummer.
 *  5. Perf (AGENTS.md rule 0), 375x560 at a plain 4x CDP CPU throttle
 *     (Emulation.setCPUThrottlingRate, not relative to the host): decode +
 *     draw of the kommune and postnummer layers, from the choropleth's own
 *     timing, best of 3 runs, over the lowest of a reference workload timed
 *     after each draw at the same throttle, within perf.RATIO_LIMIT[layer]
 *     (#1490: a limit that leaves the runner out), and within the fixed
 *     budgetOf(layer) as an outer ceiling; the first frame is logged
 *     (tests/dagi-perf-reference.js).
 *  6. Bytes on the wire per layer (logged, measured, no estimate): what the
 *     server under test sends to a browser that takes gzip, and the same
 *     from DAGI_GZIP_BASE_URL when set (a server with compression.gzip).
 *
 * Screenshots go to DAGI_SHOTS_DIR when set.
 * Defaults to localhost:13581 — NEVER point at prod (AGENTS.md). CI sets BASE_URL.
 * Run: BASE_URL=http://localhost:13581 node test-issue-1002-m3-dagi-choropleth-e2e.js
 */
'use strict';
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { tapWhenSettled } = require('./tests/e2e-tap');
const perf = require('./tests/dagi-perf-reference');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOTS = process.env.DAGI_SHOTS_DIR || '';
const GZIP_BASE = process.env.DAGI_GZIP_BASE_URL || '';
// #1002 M0 §9 M3: decode + draw at a 4x CPU throttle, <= 250 ms. The rate
// is CDP's plain 4x of whatever host runs the test (#1071 review F3: no
// host calibration, no budget that grows on a slow host).
// postnummer has 275 ms (#1490): the same page read 125 to 256 ms on the CI
// runners of 17 to 23 December 2026, so 250 failed on the slowest of them.
// A fixed limit cannot do more than catch a gross slowdown: the runners
// differ by a factor of two, so a page that draws twice as slowly still
// passes on the fastest of them, and a kommune layer twice as slow passes on
// most. So the verdict is the ratio to a reference timed in the same pages
// (perf.RATIO_LIMIT, set from 65 clean CI runs), and these fixed limits stay
// as its outer ceiling. The ceiling counts only when the run's lowest
// reference is <= perf.CEILING_REF_MAX_MS (#1931): on a slower runner than
// any measured it is left out, with a line in the log, and the ratio decides.
const CPU_THROTTLE = 4;
const PERF_BUDGET_MS = 250;
const POSTNUMMER_BUDGET_MS = 275;
const budgetOf = (layer) => (layer === 'postnummer' ? POSTNUMMER_BUDGET_MS : PERF_BUDGET_MS);

// GET with a browser's Accept-Encoding, the body kept as sent (not decoded):
// its length is the bytes on the wire (the server's own gzip, if any).
function rawGet(url) {
  return new Promise((resolve, reject) => {
    http.get(url, { headers: { 'Accept-Encoding': 'gzip, deflate, br' } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, raw: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

// Deterministic synthetic numbers on the real rows (the M2 suite's recipe):
// varied, some ties, Christiansø without a density.
function populate(resp) {
  resp.rows.forEach((r, i) => {
    const n = (i * 37) % 23;
    r.nodes = n; r.repeaters = Math.floor(n * 0.8); r.active = Math.floor(n * 0.6); r.observers = n % 4;
    r.heard = r.observers ? (i * 811) % 5000 : 0; r.relayed = r.repeaters ? (i * 97) % 900 : 0;
    r.avgHopsHeard = r.heard ? 1 + (i % 50) / 10 : null;
    r.repeatersPer100Km2 = r.outsideKommune ? null : r.repeaters / (r.areaKm2 / 100);
    r.observersPer100Km2 = r.outsideKommune ? null : r.observers / (r.areaKm2 / 100);
  });
  return resp;
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1002 M3 Areas (DAGI) choropleth against ${BASE} ===\n`);
  const errors = [];

  async function cold(viewport, touch, theme) {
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
    const polys = [];
    page.on('request', (r) => { if (/\/api\/config\/dagi\/polygons\?/.test(r.url())) polys.push(r.url()); });
    await ctx.route(/\/api\/analytics\/dagi-areas\?/, async (route) => {
      const real = await (await route.fetch()).json();
      route.fulfill({ json: populate(real) });
    });
    return { ctx, page, polys };
  }
  // A screen point inside the shape `key` where it is the hit element.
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
  const tipText = (page) => page.evaluate(() => {
    const t = document.querySelector('.leaflet-tooltip .dagi-choro-tip strong');
    return t ? t.textContent : null;
  });
  async function shot(page, name) { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png'), fullPage: false }); }
  const rowsShown = (page, n) => page.waitForFunction((count) => document.querySelectorAll('.analytics-dagi-row').length === count, n);
  const shapesShown = (page, n) => page.waitForFunction((count) => document.querySelectorAll('.analytics-dagi-map path.dagi-choro-shape').length === count, n);
  const fills = (page) => page.evaluate(() => {
    const out = {};
    document.querySelectorAll('.analytics-dagi-map path.dagi-choro-shape').forEach((p) => {
      const k = (p.getAttribute('class').match(/dagi-choro-k-(\S+)/) || [])[1];
      out[k] = p.getAttribute('fill');
    });
    return out;
  });
  const token = (page, name) => page.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name);
  const legendTitle = (page) => page.evaluate(() => (document.querySelector('.analytics-dagi-legend-title') || {}).textContent || '');
  const noSideways = (page, w) => page.evaluate((width) => document.documentElement.scrollWidth <= width, w);

  for (const theme of ['light', 'dark']) {
    await step(`375x560 ${theme}, cold start, real taps: no polygons before the tap, one after, a sort change restyles without a request`, async () => {
      const { ctx, page, polys } = await cold({ width: 375, height: 560 }, true, theme);
      await page.goto(BASE + '/#/analytics', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.tab-btn[data-tab="dagi-areas"]:not([hidden])', { state: 'attached' });
      await tapWhenSettled(page, '.tab-btn[data-tab="dagi-areas"]', { minHeight: 24 });
      await rowsShown(page, 99);
      assert(polys.length === 0, 'a polygon request before the tap: ' + polys.join(' '));
      assert(await page.evaluate(() => !document.querySelector('.analytics-dagi-map .leaflet-container')), 'a Leaflet map before the tap');
      const btn = await page.evaluate(() => { const b = document.querySelector('.analytics-dagi-map-toggle'); return { text: b.textContent, pressed: b.getAttribute('aria-pressed') }; });
      assert(btn.text === 'Show map' && btn.pressed === 'false', 'button ' + JSON.stringify(btn));
      await tapWhenSettled(page, '.analytics-dagi-map-toggle', { minHeight: 44 });
      await shapesShown(page, 99);
      await page.waitForSelector('.analytics-dagi-legend-item', { state: 'visible' });
      assert(polys.length === 1 && /polygons\?layer=kommune$/.test(polys[0]), 'polygon requests ' + polys.join(' '));
      assert(/[?&]map=1\b/.test(await page.evaluate(() => location.hash)), 'map=1 not in the URL');
      const attr = await page.evaluate(() => (document.querySelector('.analytics-dagi-map .leaflet-control-attribution') || {}).textContent || '');
      assert(/Klimadatastyrelsen/.test(attr) && /DAGI/.test(attr), 'attribution: ' + attr);
      const none = await token(page, '--dagi-choro-none');
      const f1 = await fills(page);
      assert(none && f1['0411'] === none, 'Christiansø ' + f1['0411'] + ' vs no-data ' + none);
      const ramp = [];
      for (let i = 1; i <= 5; i++) ramp.push(await token(page, '--dagi-choro-' + i));
      const used = new Set(Object.values(f1));
      assert(ramp.filter((c) => used.has(c)).length >= 3, 'the ramp is barely used: ' + JSON.stringify([...used]));
      assert(/Repeaters \/ 100 km²/.test(await legendTitle(page)), 'legend: ' + await legendTitle(page));
      const legend = await page.evaluate(() => Array.from(document.querySelectorAll('.analytics-dagi-legend-item')).map((li) => li.textContent));
      assert(legend[legend.length - 1] === 'No data' && /^\d+\.\d\d/.test(legend[0]), 'legend items ' + legend.join(' | '));
      const box = await page.locator('.analytics-dagi-map-canvas').boundingBox();
      assert(box && box.width <= 375 && box.height >= 250, 'map box ' + JSON.stringify(box));
      assert(await noSideways(page, 375), 'sideways scroll with the map');
      await page.locator('.analytics-dagi-map').scrollIntoViewIfNeeded();
      await shot(page, `m3-phone-${theme}-map`);
      await page.locator('.analytics-dagi-sort-select select').selectOption('heard');
      await page.waitForFunction(() => /Packets heard/.test((document.querySelector('.analytics-dagi-legend-title') || {}).textContent || ''));
      const f2 = await fills(page);
      assert(polys.length === 1, 'a metric change fetched: ' + polys.join(' '));
      assert(Object.keys(f2).length === 99, 'shapes after the change ' + Object.keys(f2).length);
      assert(Object.keys(f1).some((k) => f1[k] !== f2[k]), 'no shape changed colour');
      assert(f2['0411'] === none, 'Christiansø entered the heard scale');
      await ctx.close();
    });
  }

  await step('1440x900: a map=1 link shows the map, a header sort restyles with no request, a click on Aarhus picks it', async () => {
    const { ctx, page, polys } = await cold({ width: 1440, height: 900 }, false);
    await page.goto(BASE + '/#/analytics?tab=dagi-areas&layer=kommune&map=1', { waitUntil: 'domcontentloaded' });
    await rowsShown(page, 99);
    await shapesShown(page, 99);
    assert(polys.length === 1, 'polygon requests ' + polys.join(' '));
    const f1 = await fills(page);
    await page.click('th[data-k="heard"] .analytics-dagi-sort');
    await page.waitForFunction(() => /Packets heard/.test((document.querySelector('.analytics-dagi-legend-title') || {}).textContent || ''));
    assert(polys.length === 1, 'a header sort fetched polygons');
    const f2 = await fills(page);
    assert(Object.keys(f1).some((k) => f1[k] !== f2[k]), 'the header sort changed no colour');
    await shot(page, 'm3-desktop-map');
    // One sticky tooltip for the map (#1002 M3 perf): it names the shape
    // under the pointer and follows it from one shape to the next.
    const inAarhus = await pointIn(page, '0751'), inOdense = await pointIn(page, '0461');
    assert(inAarhus && inOdense, 'no point inside Aarhus/Odense on the map');
    await page.mouse.move(inAarhus.x, inAarhus.y);
    await page.waitForFunction(() => !!document.querySelector('.leaflet-tooltip .dagi-choro-tip'));
    assert(await tipText(page) === 'Aarhus', 'tooltip over Aarhus: ' + await tipText(page));
    await page.mouse.move(inOdense.x, inOdense.y); // one move: out of Aarhus, into Odense
    await page.waitForFunction(() => ((document.querySelector('.leaflet-tooltip .dagi-choro-tip strong') || {}).textContent) === 'Odense');
    assert(await page.evaluate(() => document.querySelectorAll('.leaflet-tooltip').length) === 1, 'more than one tooltip open');
    const described = await page.evaluate(() => [...document.querySelectorAll('.analytics-dagi-map path.dagi-choro-shape[aria-describedby]')]
      .map((p) => (p.getAttribute('class').match(/dagi-choro-k-(\S+)/) || [])[1]));
    assert(described.sort().join(',') === '0461,0751', 'shapes described by the tooltip (only the two hovered, not all 99): ' + described.join(','));
    // The shapes stay in the keyboard Tab order, as on master (#1091 review
    // F1): Tab from "Hide map" reaches the first shapes, and focusing one
    // opens its tooltip and marks it as described by it.
    await page.mouse.move(0, 0);
    await page.focus('.analytics-dagi-map-toggle');
    const tabbed = [];
    for (let i = 0; i < 4; i++) { // the map itself, then the first three shapes
      await page.keyboard.press('Tab');
      tabbed.push(await page.evaluate(() => {
        const a = document.activeElement;
        return { shape: !!(a && a.matches && a.matches('path.dagi-choro-shape')),
          key: a && a.getAttribute && ((a.getAttribute('class') || '').match(/dagi-choro-k-(\S+)/) || [])[1],
          described: a && a.getAttribute && a.getAttribute('aria-describedby') };
      }));
    }
    assert(!tabbed[0].shape && tabbed.slice(1).every((t) => t.shape), 'Tab from "Hide map" did not go map, then the first three shapes: ' + JSON.stringify(tabbed));
    assert(tabbed.slice(1).every((t) => t.described), 'a focused shape is not described by the tooltip: ' + JSON.stringify(tabbed));
    const focusKey = tabbed[3].key;
    await page.waitForFunction(() => !!document.querySelector('.leaflet-tooltip .dagi-choro-tip strong'));
    const focusTip = await tipText(page);
    assert(focusTip && focusTip.length > 0 && await page.evaluate((id) => !!document.getElementById(id) && document.getElementById(id).textContent.includes(
      document.querySelector('.leaflet-tooltip .dagi-choro-tip strong').textContent), tabbed[3].described), 'the focused shape (' + focusKey + ') has no tooltip named ' + focusTip);
    await page.locator('path.dagi-choro-k-0751').click({ force: true });
    await page.waitForFunction(() => /kommune=0751/.test(location.hash));
    // A click leaves the focus (and its ring) on the shape, as on master.
    assert(await page.evaluate(() => { const a = document.activeElement; return !!(a && a.matches && a.matches('path.dagi-choro-k-0751')); }), 'a clicked shape does not take the focus');
    await page.waitForSelector('.analytics-dagi-card', { state: 'visible' });
    assert(await page.evaluate(() => document.querySelector('.analytics-dagi-title').textContent) === 'Aarhus', 'the card is not Aarhus');
    assert(polys.length === 1, 'the pick fetched polygons again');
    assert(await page.evaluate(() => document.querySelectorAll('.analytics-dagi-map path.dagi-choro-shape').length) === 99, 'the map was dropped by the pick');
    await ctx.close();
  });

  await step('1440x900: a theme change restyles the drawn map (dark-mode toggle, customizer edit); map, outline and legend agree, no request', async () => {
    const { ctx, page, polys } = await cold({ width: 1440, height: 900 }, false, 'light');
    await page.goto(BASE + '/#/analytics?tab=dagi-areas&layer=kommune&map=1', { waitUntil: 'domcontentloaded' });
    await shapesShown(page, 99);
    await page.waitForSelector('.analytics-dagi-legend-item', { state: 'visible' });
    // Every fill in the current ramp (or no data), every outline on
    // --text-muted, and the top legend swatch the same colour as the top step.
    const agree = () => page.evaluate(() => {
      const cs = getComputedStyle(document.documentElement);
      const tok = (n) => cs.getPropertyValue(n).trim();
      const ramp = [1, 2, 3, 4, 5].map((i) => tok('--dagi-choro-' + i));
      const allowed = new Set(ramp.concat([tok('--dagi-choro-none')]));
      const paths = Array.from(document.querySelectorAll('.analytics-dagi-map path.dagi-choro-shape'));
      const off = paths.filter((p) => !allowed.has(p.getAttribute('fill')));
      const strokeOff = paths.filter((p) => p.getAttribute('stroke') !== tok('--text-muted'));
      const probe = document.createElement('span');
      probe.style.color = ramp[4];
      document.body.appendChild(probe);
      const top = getComputedStyle(probe).color;
      probe.remove();
      const sw = document.querySelector('.analytics-dagi-swatch.swatch-dagi-choro-5');
      return { theme: document.documentElement.getAttribute('data-theme'), ramp, n: paths.length, off: off.length,
        offFills: Array.from(new Set(off.map((p) => p.getAttribute('fill')))).slice(0, 6), strokeOff: strokeOff.length,
        usedTop: paths.some((p) => p.getAttribute('fill') === ramp[4]),
        swatchTop: sw ? getComputedStyle(sw).backgroundColor : null, top };
    });
    const before = await agree();
    assert(before.n === 99 && before.off === 0 && before.strokeOff === 0 && before.usedTop, 'light, before: ' + JSON.stringify(before));
    await page.click('#darkModeToggle');
    let after = null;
    try {
      await page.waitForFunction((lightRamp) => {
        const cs = getComputedStyle(document.documentElement);
        const top = cs.getPropertyValue('--dagi-choro-5').trim();
        return document.documentElement.getAttribute('data-theme') === 'dark' && top !== lightRamp[4]
          && Array.from(document.querySelectorAll('.analytics-dagi-map path.dagi-choro-shape')).some((p) => p.getAttribute('fill') === top);
      }, before.ramp, { timeout: 3000 });
    } catch (_) { /* reported by the assert below */ }
    after = await agree();
    assert(after.theme === 'dark' && after.ramp.join() !== before.ramp.join(), 'the toggle did not switch the ramp: ' + JSON.stringify(after));
    assert(after.off === 0, `after the dark-mode toggle ${after.off} of ${after.n} fills are not in the dark ramp: ${after.offFills.join(', ')} (ramp ${after.ramp.join(', ')})`);
    assert(after.strokeOff === 0, `after the dark-mode toggle ${after.strokeOff} outlines are not --text-muted`);
    assert(after.swatchTop === after.top, 'legend top swatch ' + after.swatchTop + ' vs ramp top ' + after.top);
    await shot(page, 'm3-desktop-dark-after-toggle');
    // A customizer edit lands as an inline variable plus theme-changed.
    await page.evaluate(() => {
      document.documentElement.style.setProperty('--dagi-choro-5', '#ff0000');
      window.dispatchEvent(new CustomEvent('theme-changed'));
    });
    try {
      await page.waitForFunction(() => Array.from(document.querySelectorAll('.analytics-dagi-map path.dagi-choro-shape')).some((p) => p.getAttribute('fill') === '#ff0000'), null, { timeout: 3000 });
    } catch (_) { /* reported below */ }
    const edited = await agree();
    assert(edited.off === 0 && edited.usedTop, 'a customizer edit did not reach the map: ' + JSON.stringify(edited));
    assert(edited.swatchTop === 'rgb(255, 0, 0)' && edited.swatchTop === edited.top, 'legend ' + edited.swatchTop);
    assert(polys.length === 1, 'a theme change fetched polygons: ' + polys.join(' '));
    await ctx.close();
  });

  await step('375x560: Show → Hide → Show by real taps while the polygons load sends one request and draws once', async () => {
    const { ctx, page, polys } = await cold({ width: 375, height: 560 }, true);
    await ctx.route(/\/api\/config\/dagi\/polygons\?/, async (route) => {
      await new Promise((r) => setTimeout(r, 1500));
      route.continue();
    });
    await page.goto(BASE + '/#/analytics?tab=dagi-areas&layer=kommune', { waitUntil: 'domcontentloaded' });
    await rowsShown(page, 99);
    for (let i = 0; i < 3; i++) await tapWhenSettled(page, '.analytics-dagi-map-toggle', { minHeight: 44 });
    assert(await page.evaluate(() => document.querySelector('.analytics-dagi-map-toggle').textContent) === 'Hide map', 'the map is not shown after three taps');
    await shapesShown(page, 99);
    await page.waitForTimeout(300);
    assert(polys.length === 1, polys.length + ' polygon requests: ' + polys.join(' '));
    assert(await page.evaluate(() => document.querySelectorAll('.analytics-dagi-map path.dagi-choro-shape').length) === 99, 'drawn twice');
    await ctx.close();
  });

  // A real tap on area `code`'s shape: a point inside its box that hits
  // that shape (elementFromPoint), so a neighbour's shape is never tapped.
  async function tapShape(page, code) {
    const pt = await page.evaluate((c) => {
      const p = document.querySelector('path.dagi-choro-k-' + c);
      const r = p.getBoundingClientRect();
      const fs = [0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8];
      for (const fy of fs) {
        for (const fx of fs) {
          const x = r.left + r.width * fx, y = r.top + r.height * fy;
          const hit = document.elementFromPoint(x, y);
          if (hit && hit.classList.contains('dagi-choro-k-' + c)) return { x, y };
        }
      }
      return null;
    }, code);
    assert(pt, 'no visible point hits the shape of ' + code);
    await page.touchscreen.tap(pt.x, pt.y);
  }
  const mapTop = (page) => page.evaluate(() => document.querySelector('.analytics-dagi-map-canvas').getBoundingClientRect().top);
  const settled = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 400)))));

  await step('375x560: a tap on the map picks the area and keeps the map in place; a row tap still shows the overview (#1071 N2)', async () => {
    const { ctx, page } = await cold({ width: 375, height: 560 }, true);
    await page.goto(BASE + '/#/analytics?tab=dagi-areas&layer=kommune', { waitUntil: 'domcontentloaded' });
    await rowsShown(page, 99);
    await tapWhenSettled(page, '.analytics-dagi-map-toggle', { minHeight: 44 });
    await shapesShown(page, 99);
    // The map in view, below the overview (as a user scrolls to it).
    await page.evaluate(() => document.querySelector('.analytics-dagi-map-canvas').scrollIntoView({ block: 'center' }));
    await settled(page);
    const picks = [['0751', 'Aarhus'], ['0461', 'Odense']];
    for (const [code, name] of picks) {
      const before = await mapTop(page);
      const y0 = await page.evaluate(() => window.scrollY);
      await tapShape(page, code);
      await page.waitForFunction((c) => new RegExp('kommune=' + c).test(location.hash), code);
      await page.waitForFunction((n) => (document.querySelector('.analytics-dagi-title') || {}).textContent === n, name);
      await settled(page);
      const after = await mapTop(page);
      const y1 = await page.evaluate(() => window.scrollY);
      console.log(`    ${name}: map top ${before.toFixed(1)} -> ${after.toFixed(1)} px, scrollY ${y0} -> ${y1}`);
      assert(Math.abs(after - before) <= 2, `the map moved ${(after - before).toFixed(1)} px on the tap on ${name}`);
      assert(after > 0 && after < 560, 'the map is off screen: top ' + after);
    }
    await shot(page, 'm3-phone-map-pick-kept');
    // A row tap: the overview is brought up (#1069 R1).
    await page.locator('tr.analytics-dagi-row[data-code="0101"]').scrollIntoViewIfNeeded();
    await settled(page);
    await tapWhenSettled(page, 'tr.analytics-dagi-row[data-code="0101"] .analytics-dagi-pick', { minHeight: 24 });
    await page.waitForFunction(() => (document.querySelector('.analytics-dagi-title') || {}).textContent === 'København');
    await page.waitForFunction(() => { const c = document.querySelector('.analytics-dagi-card'); const t = c && c.getBoundingClientRect().top; return t >= 0 && t < 120; });
    assert(await noSideways(page, 375), 'sideways scroll');
    await ctx.close();
  });

  // The choropleth's own Polygon subclass (#1002 M3 perf: the decoder's
  // LatLngs and bounds kept, one projection pass, no clipping pass for a
  // ring that lies inside the clip box) must draw exactly what Leaflet's
  // L.polygon draws from the same answer: every path's d attribute, on one
  // map, fitted (nothing clipped) and zoomed in on Aarhus and on København
  // (most shapes off screen or clipped by Leaflet).
  await step('the choropleth\'s shapes draw exactly what L.polygon draws (every path, fitted and zoomed in; kommune, postnummer)', async () => {
    const { ctx, page } = await cold({ width: 375, height: 560 }, true);
    await page.goto(BASE + '/#/analytics?tab=dagi-areas&layer=kommune', { waitUntil: 'domcontentloaded' });
    await rowsShown(page, 99);
    const res = await page.evaluate(async () => {
      const L = window.L, out = [];
      const { Shape } = window.DagiChoropleth._test.shapeClasses(L);
      const el = document.createElement('div');
      el.style.cssText = 'position:fixed;left:0;top:0;width:375px;height:320px';
      document.body.appendChild(el);
      const map = L.map(el, { zoomSnap: 0.25, zoomAnimation: false, fadeAnimation: false });
      for (const layer of ['kommune', 'postnummer']) {
        const resp = await (await fetch('/api/config/dagi/polygons?layer=' + layer)).json();
        const byKey = new Map();
        resp.features.forEach((f) => { const k = String(f.group || f.code); if (!byKey.has(k)) byKey.set(k, []); byKey.get(k).push(f); });
        const pairs = [], all = L.latLngBounds([]);
        byKey.forEach((features, k) => {
          const a = window.DagiFilter.decodeRings({ quantum: resp.quantum, features });
          const b = window.DagiFilter.decodeRings({ quantum: resp.quantum, features }, (lat, lon) => new L.LatLng(lat, lon));
          if (!a.rings.length) return;
          const style = { weight: 0.6, opacity: 0.9, fillOpacity: 0.72 };
          pairs.push({ k, ref: L.polygon(a.rings, style).addTo(map), fast: new Shape(b.rings, style, b.bounds).addTo(map) });
          all.extend(a.bounds);
        });
        const views = [
          ['fitted', () => map.fitBounds(all, { padding: [8, 8], animate: false })],
          ['Aarhus z11', () => map.setView([56.16, 10.2], 11, { animate: false })],
          ['København z13', () => map.setView([55.68, 12.57], 13, { animate: false })],
          // zoomSnap 0.25, as the app's map: a projection at a rounded zoom
          // draws other points (#1091 review F2)
          ['Aarhus z9.25', () => map.setView([56.16, 10.2], 9.25, { animate: false })],
          ['Fanø z11.75', () => map.setView([55.43, 8.4], 11.75, { animate: false })],
        ];
        for (const [name, go] of views) {
          go();
          let differ = 0, drawn = 0, clipped = 0, first = null;
          const rb = pairs[0].fast._renderer._bounds;
          pairs.forEach(({ k, ref, fast }) => {
            const da = ref._path.getAttribute('d'), db = fast._path.getAttribute('d');
            if (da !== db) { differ++; if (!first) first = k + ': ' + String(da).slice(0, 80) + ' | ' + String(db).slice(0, 80); }
            if (db && db !== 'M0 0') drawn++;
            const r = fast._rawPxBounds;
            if (r && r.intersects(rb) && !rb.contains(r)) clipped++;
          });
          out.push({ layer, view: name, shapes: pairs.length, differ, drawn, clipped, first });
        }
        if (layer === 'postnummer') {
          // The clip fast path's boundary (#1091 review F3): a shape whose
          // box overhangs the clip box by more than the stroke weight must
          // be clipped, one that overhangs by less must not change. Skagen
          // (9493) at z8.5, panned so each of its four sides crosses the
          // clip box edge by -3 .. +3 px.
          const sk = pairs.find((p) => p.k === '9493');
          const w = 0.6;
          let cases = 0, differ = 0, first = null, overhangs = 0;
          const sides = [['x', 'max', 1], ['x', 'min', -1], ['y', 'max', 1], ['y', 'min', -1]];
          map.setView(sk.fast.getBounds().getCenter(), 8.5, { animate: false });
          for (const [axis, edge, sign] of sides) {
            for (let t = -3; t <= 3; t++) {
              map.setView(sk.fast.getBounds().getCenter(), 8.5, { animate: false });
              const r = sk.fast._rawPxBounds, rb = sk.fast._renderer._bounds;
              const gap = (r[edge][axis] - rb[edge][axis]) * sign; // + : the shape overhangs the clip box
              const d = Math.round(gap - t) * sign;               // pan until it overhangs by t px
              map.panBy(axis === 'x' ? [d, 0] : [0, d], { animate: false });
              const r2 = sk.fast._rawPxBounds, rb2 = sk.fast._renderer._bounds;
              const over = (r2[edge][axis] - rb2[edge][axis]) * sign;
              if (over > w && over <= 3 * w + 1) overhangs++;
              pairs.forEach(({ k, ref, fast }) => {
                if (ref._path.getAttribute('d') !== fast._path.getAttribute('d')) { differ++; if (!first) first = k; }
              });
              cases++;
            }
          }
          out.push({ layer, view: 'Skagen edge z8.5', shapes: pairs.length, differ, drawn: cases, clipped: overhangs, first, edge: true });
        }
        pairs.forEach(({ ref, fast }) => { map.removeLayer(ref); map.removeLayer(fast); });
      }
      map.remove(); el.remove();
      return out;
    });
    res.forEach((r) => console.log(`    ${r.layer} ${r.view}: ${r.shapes} shapes, ${r.drawn} drawn, ${r.clipped} cut by the clip box, ${r.differ} differ${r.first ? ' (' + r.first + ')' : ''}`));
    assert(res.length === 11, 'views measured: ' + res.length);
    res.forEach((r) => assert(r.differ === 0, `${r.layer} ${r.view}: ${r.differ} paths differ from L.polygon: ${r.first}`));
    assert(res.filter((r) => r.view !== 'fitted' && !r.edge).every((r) => r.clipped > 0), 'a zoomed view clipped nothing: the clipping branch was not exercised');
    assert(res.filter((r) => r.edge).every((r) => r.clipped > 0), 'no pan put Skagen between 1x and 3x the stroke weight over the clip box edge: the tolerance was not exercised');
    assert(res.filter((r) => r.view === 'fitted').every((r) => r.drawn === r.shapes), 'the fitted view did not draw every shape');
    await ctx.close();
  });

  await step(`perf: decode + draw at a plain ${CPU_THROTTLE}x CPU throttle, 375x560, over a same-run reference <= ${perf.RATIO_LIMIT.kommune} (kommune) and <= ${perf.RATIO_LIMIT.postnummer} (postnummer), and <= ${PERF_BUDGET_MS} / ${POSTNUMMER_BUDGET_MS} ms`, async () => {
    const out = [`CPU throttle ${CPU_THROTTLE}x (CDP Emulation.setCPUThrottlingRate); decode + draw over the lowest reference <= ${perf.RATIO_LIMIT.kommune} (kommune) and ${perf.RATIO_LIMIT.postnummer} (postnummer), fixed limit ${PERF_BUDGET_MS} ms (kommune) and ${POSTNUMMER_BUDGET_MS} ms (postnummer)`];
    const fails = [];
    for (const [layer, n] of [['kommune', 99], ['postnummer', 605]]) {
      const runs = [];
      for (let i = 0; i < 3; i++) {
        const { ctx, page } = await cold({ width: 375, height: 560 }, true);
        await page.goto(BASE + '/#/analytics?tab=dagi-areas&layer=' + layer, { waitUntil: 'domcontentloaded' });
        await rowsShown(page, n);
        const cdp = await ctx.newCDPSession(page);
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU_THROTTLE });
        await tapWhenSettled(page, '.analytics-dagi-map-toggle', { minHeight: 44, timeoutMs: 30000 });
        await page.waitForFunction(() => { const t = window.AnalyticsDagiAreas.mapTiming(); return t && t.paintMs != null; }, null, { timeout: 60000 });
        const t = await page.evaluate(() => window.AnalyticsDagiAreas.mapTiming());
        t.ref = await page.evaluate(`(${perf.referenceWork})(${perf.REF_SHAPES}, ${perf.REF_VERTS})`);
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
        t.work = t.decodeMs + t.drawMs;
        runs.push(t);
        await ctx.close();
      }
      runs.sort((a, b) => a.work - b.work);
      const best = runs[0];
      out.push(`${layer}: best decode + draw ${best.work.toFixed(1)} ms (decode ${best.decodeMs.toFixed(1)}, draw ${best.drawMs.toFixed(1)}; first frame at ${best.paintMs.toFixed(1)}; ${best.shapes} shapes); runs ${runs.map((r) => r.work.toFixed(1)).join(', ')}`);
      const v = perf.verdict(layer, runs, { ratioLimit: perf.RATIO_LIMIT[layer], ceilingMs: budgetOf(layer), ceilingRefMaxMs: perf.CEILING_REF_MAX_MS });
      out.push(`${layer}: reference ${runs.map((r) => r.ref.toFixed(1)).join(', ')} ms after the draws (${perf.REF_SHAPES} SVG paths of ${perf.REF_VERTS} points, same throttle); best decode + draw / lowest reference ${v.ratio.toFixed(3)}, limit ${perf.RATIO_LIMIT[layer]} (#1490)`);
      v.notes.forEach((n) => out.push(n));
      assert(best.shapes > 0, layer + ': nothing drawn');
      fails.push(...v.fails);
    }
    out.forEach((l) => console.log('    ' + l));
    assert(!fails.length, fails.join('; '));
  });

  await step('bytes on the wire per layer (logged): measured from the server, as a browser that takes gzip gets them', async () => {
    for (const [label, base] of [['server under test', BASE], ['compression.gzip server', GZIP_BASE]]) {
      if (!base) { console.log(`    ${label}: not measured (DAGI_GZIP_BASE_URL unset)`); continue; }
      for (const layer of ['region', 'landsdel', 'kommune', 'postnummer']) {
        const r = await rawGet(base + '/api/config/dagi/polygons?layer=' + layer);
        assert(r.status === 200, layer + ': HTTP ' + r.status);
        const enc = r.headers['content-encoding'] || 'none';
        const body = enc === 'gzip' ? zlib.gunzipSync(r.raw) : r.raw;
        JSON.parse(body.toString('utf8')); // the bytes counted are the whole answer
        console.log(`    ${label} ${layer}: ${r.raw.length} B on the wire (Content-Encoding: ${enc}), ${body.length} B decoded; ${r.headers['cache-control'] || 'no Cache-Control'}; ETag ${r.headers.etag ? 'yes' : 'no'}`);
      }
    }
  });

  await step('no page errors', async () => {
    assert(errors.length === 0, errors.slice(0, 5).join(' | '));
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
