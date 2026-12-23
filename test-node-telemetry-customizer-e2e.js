/**
 * E2E: the Telemetry view's three settings in
 * Customize > Display > Telemetry view, kept per browser, and what
 * they do to the open view, in a real browser against a running server with
 * the CI fixture. Playwright answers /api/gateway/telemetry* and turns
 * gatewayTelemetry on in /api/config/client (tests/node-telemetry-e2e-mock.js,
 * shared with test-node-telemetry-view-e2e.js). Nothing is written anywhere
 * but this browser's storage.
 *
 * Asserts:
 *   1. a phone at 375x560 from a cold start, real taps: More, Customize,
 *      Display, the Telemetry view group (controls 44 px or more, nothing
 *      sideways); a tap on "Duplicates an hour" hides that graph in the
 *      view behind with no request; the phone stays one graph a row with
 *      4 a row set (a narrower screen wins);
 *   2. 1280 px: 4 a row by default (Power and Load sharing the first row);
 *      2 a row, then 1, re-lay out the open view with no request: 2 as the
 *      700-1099 px layout (boxed graphs two a row, the topics unboxed), 1
 *      as the narrow one (a card a topic, one graph under another) at full
 *      width; every graph drawn again at its new width; back to 4;
 *   3. hiding "Duplicates an hour" removes the graph, both its lines and
 *      both its table columns, with no request and no other graph drawn
 *      again; the marker leaves it out, and Tab goes from Packets an hour to
 *      Receive errors; showing it again draws it; hiding both Power graphs
 *      removes the Power topic; the last graph shown cannot be unticked;
 *   4. the closer look (Enter at 365 d) keeps the settings; a reload keeps
 *      them (the view reads them before the customizer's pipeline has run);
 *      the view's tiles stay five;
 *   5. an opening range of 30 d makes the next open ask range=30d (the 30 d
 *      button pressed, the address untouched), a link with range=24h wins,
 *      and a repeater collected for 3 days opens 7 d instead;
 *   6. Reset All restores the defaults in the open view; export and import
 *      (the Export tab's file input) round-trip, and an import with 3 a row
 *      is refused with its error and changes nothing; a file exported before
 *      Received and sent was one graph (received and sent hidden) imports as recvsent;
 *   7. with the client config lacking gatewayTelemetry, no group;
 *   8. timing at 365 d, 1280x800: a per-row change (12 graphs drawn again)
 *      and a "which graphs" change, each from theme-changed to the second
 *      animation frame, under PERF_BUDGET_MS each, worst of 6.
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-node-telemetry-customizer-e2e.js
 * Optional: SCREENSHOT_DIR=<dir> writes screenshots (the view at
 * 1280 px with 4, 2 and 1 a row, and the Display group at 375 and 1280 px,
 * in light and dark).
 */
'use strict';
const { chromium } = require('playwright');
const path = require('path');
const { tapWhenSettled } = require('./tests/e2e-tap');
const { COLUMNS, contextMaker } = require('./tests/node-telemetry-e2e-mock');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname)) throw new Error('local server only');
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';
// Measured locally (see the step), with room for a loaded CI runner.
const PERF_BUDGET_MS = 100;

const GRAPHS = ['battery', 'temperature', 'airtime', 'queue', 'noise', 'activity', 'rssi', 'snr', 'recvsent', 'packets', 'dups', 'errors'];
const TOPICS = ['power', 'load', 'radio', 'traffic', 'errors'];
const TOPIC_TITLES = ['Power', 'Load', 'Radio environment', 'Traffic', 'Errors'];

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== Telemetry view settings in Customize against ${BASE} ===\n`);

  const res = await fetch(BASE + '/api/nodes?role=repeater&limit=1');
  const fixture = ((await res.json()).nodes || [])[0];
  if (!fixture || !/^[0-9a-f]{64}$/.test(fixture.public_key)) throw new Error('the fixture has no repeater');
  const FIX = fixture.public_key;
  const OBS = ((await (await fetch(BASE + '/api/observers')).json()).observers || [])[0];
  if (!OBS || !OBS.id) throw new Error('the fixture has no observer');
  const VIEW = BASE + '/#/nodes/' + FIX + '/telemetry';
  const newCtx = contextMaker(browser, FIX, OBS);

  // ── Helpers ───────────────────────────────────────────────────────────
  const TOPICS_SEL = '[data-testid="node-telemetry-topics"]';
  const PER_ROW = '[data-cv2-node-telemetry="perRow"]';
  const OPEN_RANGE = '[data-cv2-node-telemetry="openRange"]';
  const graphBox = (id) => '[data-cv2-node-telemetry-graph="' + id + '"]';
  const graphRow = (id) => 'label[for="cv2-node-telemetry-graph-' + id + '"]';
  const rangeBtn = (id) => '[data-testid="node-telemetry-range"][data-range="' + id + '"]';
  const drawn = (page) => page.evaluate(() => window.__ntv.drawn);
  const waitDrawn = (page, n) => page.waitForFunction((k) => window.__ntv.drawn >= k, n, { timeout: 20000 });
  const settle = (page) => page.waitForTimeout(300);
  const series = (rec) => rec.gets.filter((g) => g.includes('/series'));
  // Every request the page made to /api/ (page.on('request')).
  const apiCalls = (rec) => rec.requests.filter((u) => new URL(u).pathname.startsWith('/api/'));
  const overrides = (page) => page.evaluate(() => JSON.parse(JSON.stringify(window._customizerV2.readOverrides())));
  const perRow = (page) => page.$eval(TOPICS_SEL, (e) => e.getAttribute('data-per-row'));

  async function open(page, query) {
    const n = await page.evaluate(() => (window.__ntv ? window.__ntv.drawn : 0)).catch(() => 0);
    await page.goto(VIEW + (query || ''), { waitUntil: 'domcontentloaded' });
    await waitDrawn(page, n === 0 || !query ? 1 : n + 1);
    await page.waitForSelector('[data-testid="node-telemetry-tile"]', { timeout: 10000 });
    await settle(page);
  }
  // A fresh document (the view mounted again, its settings read anew).
  async function reopen(page, query) {
    await page.goto(BASE + '/?r=' + Date.now() + '#/nodes/' + FIX + '/telemetry' + (query || ''), { waitUntil: 'domcontentloaded' });
    await waitDrawn(page, 1);
    await page.waitForSelector('[data-testid="node-telemetry-tile"]', { timeout: 10000 });
    await settle(page);
  }
  // The palette button (a phone: More, then Customize), then the Display tab.
  async function openDisplay(page, phone) {
    if (!(await page.$('.cust-overlay:not(.hidden)'))) {
      if (phone) {
        await tapWhenSettled(page, '[data-bottom-nav-tab="more"]');
        await tapWhenSettled(page, '[data-mpa-mirror="customizeToggle"]');
      } else await page.click('#customizeToggle');
      await page.waitForSelector('.cust-overlay:not(.hidden)', { timeout: 5000 });
    }
    if (phone) await tapWhenSettled(page, '.cust-tab[data-tab="display"]', { minHeight: 1 });
    else await page.click('.cust-tab[data-tab="display"]');
    await page.waitForSelector('.cust-panel[data-panel="display"].active', { timeout: 4000 });
  }
  async function openExport(page) {
    if (!(await page.$('.cust-overlay:not(.hidden)'))) {
      await page.click('#customizeToggle');
      await page.waitForSelector('.cust-overlay:not(.hidden)', { timeout: 5000 });
    }
    await page.click('.cust-tab[data-tab="export"]');
    await page.waitForSelector('.cust-panel[data-panel="export"].active', { timeout: 4000 });
  }
  async function closePanel(page, phone) {
    if (!(await page.$('.cust-overlay:not(.hidden)'))) return;
    if (phone) await tapWhenSettled(page, '.cust-close', { minHeight: 1 }); else await page.click('.cust-close');
    await page.waitForSelector('.cust-overlay', { state: 'hidden', timeout: 4000 }).catch(() => {});
  }
  // Ticks or unticks a graph by its row in the group (a click on its label).
  async function toggleGraph(page, id) {
    const loc = page.locator(graphRow(id));
    await loc.scrollIntoViewIfNeeded();
    await loc.click();
  }
  // Waits for the view to show the graphs and per row given (the setting
  // stored after the customizer's 300 ms debounce, then theme-changed).
  async function waitView(page, want) {
    await page.waitForFunction((w) => {
      const g = document.querySelector('[data-testid="node-telemetry-topics"]');
      if (!g) return false;
      if (w.perRow && g.getAttribute('data-per-row') !== String(w.perRow)) return false;
      if (w.hidden) {
        const off = Array.from(document.querySelectorAll('[data-testid="node-telemetry-graph"]')).filter((b) => b.hidden).map((b) => b.getAttribute('data-graph'));
        if (off.join(',') !== w.hidden.join(',')) return false;
      }
      return true;
    }, want, { timeout: 5000 });
  }
  // The view: each topic (hidden, its box) and its graphs (hidden, box,
  // drawn: an svg with lines).
  const layout = (page) => page.evaluate(() => Array.from(document.querySelectorAll('[data-testid="node-telemetry-topic"]')).map((t) => {
    const r = t.getBoundingClientRect();
    const cs = getComputedStyle(t);
    return {
      id: t.getAttribute('data-topic'), hidden: t.hidden, visible: r.height > 0, border: cs.borderTopWidth, title: t.querySelector('.ntv-topic-title').textContent,
      x: Math.round(r.left), w: Math.round(r.width),
      graphs: Array.from(t.querySelectorAll('[data-testid="node-telemetry-graph"]')).map((g) => {
        const b = g.getBoundingClientRect();
        const svg = g.querySelector('svg');
        return {
          id: g.getAttribute('data-graph'), hidden: g.hidden, visible: b.height > 0, x: Math.round(b.left), y: Math.round(b.top + scrollY),
          // A box of its own has a border all round; the narrow layout's line between graphs is on top only.
          w: Math.round(b.width), border: getComputedStyle(g).borderLeftWidth, svg: !!svg, svgW: svg ? Math.round(svg.getBoundingClientRect().width) : 0,
          paths: svg ? svg.querySelectorAll('path').length : 0, vals: g.querySelectorAll('.ntv-val').length,
        };
      }),
    };
  }));
  const allGraphs = (L) => [].concat(...L.map((t) => t.graphs));
  const distinct = (xs) => new Set(xs).size;
  async function noSideways(page) {
    const m = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth, vw: window.innerWidth }));
    assert(m.doc <= m.vw, 'scrolls sideways: ' + JSON.stringify(m));
  }
  // Marks every drawn plot, to tell a graph drawn again from one left alone.
  const tagPlots = (page) => page.evaluate(() => { document.querySelectorAll('[data-testid="node-telemetry-graph"] svg').forEach((s) => { s.__plotRuns = 1; }); });
  const redrawn = (page) => page.evaluate(() => Array.from(document.querySelectorAll('[data-testid="node-telemetry-graph"]'))
    .filter((g) => !g.hidden && !(g.querySelector('svg') || {}).__plotRuns).map((g) => g.getAttribute('data-graph')));
  const markers = (page) => page.evaluate(() => Array.from(document.querySelectorAll('[data-testid="node-telemetry-graph"]')).map((g) => {
    const hair = g.querySelector('[data-testid="node-telemetry-marker"]');
    return { id: g.getAttribute('data-graph'), hair: hair && hair.getAttribute('visibility') };
  }));
  const focusedGraphId = (page) => page.evaluate(() => {
    const g = document.activeElement && document.activeElement.closest('[data-graph]');
    return g ? g.getAttribute('data-graph') : null;
  });
  async function tableHead(page) {
    if (!(await page.$('[data-testid="node-telemetry-view-table"]'))) {
      await page.click('[data-testid="node-telemetry-fold"] summary');
      await page.waitForSelector('[data-testid="node-telemetry-view-table"]');
    }
    return page.$$eval('[data-testid="node-telemetry-view-table"] thead th', (els) => els.map((e) => e.textContent));
  }

  // ── 1. A phone from a cold start, real taps ──────────────────────────
  await step('375x560 from a cold start, real taps: More, Customize, Display, the Telemetry view group; a tap hides Duplicates an hour in the view, no request; one graph a row', async () => {
    const { ctx, page, rec, errors } = await newCtx({ viewport: { width: 375, height: 560 } });
    await page.goto(VIEW, { waitUntil: 'domcontentloaded' });
    await waitDrawn(page, 1);
    await page.waitForSelector('[data-testid="node-telemetry-tile"]');
    await settle(page);
    await openDisplay(page, true);
    const sec = page.locator('[data-cv2-node-telemetry-section]');
    await sec.scrollIntoViewIfNeeded();
    assert(await sec.isVisible(), 'no Telemetry view group');
    assert((await sec.textContent()).startsWith('Telemetry view'), 'its title');
    const legends = await page.$$eval('[data-cv2-node-telemetry-section] fieldset > legend', (ls) => ls.map((l) => l.textContent));
    assert(JSON.stringify(legends) === JSON.stringify(['Power', 'Load', 'Radio environment', 'Traffic', 'Errors']), 'topics: ' + legends);
    // Every control at least 44 px tall, nothing wider than the screen.
    const small = await page.$$eval('[data-cv2-node-telemetry-section] select, [data-cv2-node-telemetry-section] fieldset label', (els) => els
      .map((e) => { const r = e.getBoundingClientRect(); return { t: e.textContent.slice(0, 30), h: r.height, r: r.right }; })
      .filter((b) => b.h < 44 || b.r > window.innerWidth + 0.5));
    assert(!small.length, 'controls under 44 px or past the edge: ' + JSON.stringify(small));
    const boxes = await page.$$eval('[data-cv2-node-telemetry-section] input[type="checkbox"]', (b) => b.map((x) => [x.value, x.checked]));
    assert(JSON.stringify(boxes.map((b) => b[0])) === JSON.stringify(GRAPHS) && boxes.every((b) => b[1]), 'the 12 graphs, all ticked: ' + JSON.stringify(boxes));
    const before = apiCalls(rec).length;
    await tapWhenSettled(page, graphRow('dups'));
    await waitView(page, { hidden: ['dups'] });
    assert(!(await page.isChecked(graphBox('dups'))), 'the box still ticked');
    const ov = await overrides(page);
    assert(JSON.stringify(ov.nodeTelemetry) === '{"hiddenGraphs":["dups"]}', 'stored ' + JSON.stringify(ov.nodeTelemetry));
    await closePanel(page, true);
    const L = await layout(page);
    const g = allGraphs(L).filter((x) => !x.hidden);
    assert(g.length === 11 && !allGraphs(L).find((x) => x.id === 'dups').visible, 'dups still shown');
    // 4 a row is the setting; the phone still shows one graph a row.
    assert(await perRow(page) === '4' && distinct(g.map((x) => x.x)) === 1, 'more than one a row on a phone: ' + JSON.stringify(g.map((x) => x.x)));
    await noSideways(page);
    assert(apiCalls(rec).length === before, 'requests: ' + apiCalls(rec).slice(before));
    assert(!errors.length, errors.join('; '));
    await ctx.close();
  });

  // ── 2-4. 1280 px: per row, which graphs, the closer look, a reload ───
  {
    const { ctx, page, rec, errors } = await newCtx({ viewport: { width: 1280, height: 800 } });
    page.on('dialog', (d) => d.accept());

    await step('1280 px: 4 a row by default; 2 then 1 a row from Customize re-lay out the open view, every graph drawn again, no request', async () => {
      await open(page);
      assert(await perRow(page) === '4', 'default per row');
      let L = await layout(page);
      assert(JSON.stringify(L.map((t) => t.title)) === JSON.stringify(TOPIC_TITLES), 'the order drawn: ' + L.map((t) => t.title));
      const byId = (id) => L.find((t) => t.id === id);
      assert(byId('power').graphs[0].y === byId('load').graphs[0].y && distinct(byId('radio').graphs.map((g) => g.x)) === 4, '4 a row');
      await openDisplay(page);
      assert(await page.inputValue(PER_ROW) === '4' && await page.inputValue(OPEN_RANGE) === '7d', 'the selects at their defaults');
      assert(await page.$$eval('[data-cv2-node-telemetry-section] .cv2-override-dot', (d) => d.length) === 0, 'a dot at the defaults');
      const before = apiCalls(rec).length;
      const gets = rec.gets.length;

      await tagPlots(page);
      await page.selectOption(PER_ROW, '2');
      await waitView(page, { perRow: 2 });
      L = await layout(page);
      const two = allGraphs(L);
      // As the 700-1099 px layout: boxed graphs, two a row, the topics unboxed.
      assert(L.every((t) => t.border === '0px'), 'a topic boxed at 2 a row');
      assert(two.every((g) => g.border === '1px' && g.svg), 'a graph not boxed or not drawn');
      assert(['power', 'load', 'radio', 'traffic', 'errors'].every((id) => distinct(byId(id).graphs.map((g) => g.x)) === Math.min(2, byId(id).graphs.length)), 'not two a row');
      assert(distinct(two.map((g) => g.w)) <= 2 && Math.max(...two.map((g) => g.w)) - Math.min(...two.map((g) => g.w)) <= 1, 'one size: ' + two.map((g) => g.w));
      assert(byId('power').graphs[0].y < byId('load').graphs[0].y, 'Power and Load still share a row');
      assert((await redrawn(page)).length === 12, 'not every graph drawn at its new width: ' + (await redrawn(page)));
      assert(two.every((g) => Math.abs(g.svgW - (g.w - 24)) <= 2), 'a plot not at its box width: ' + two.map((g) => g.w + '/' + g.svgW));
      await noSideways(page);

      await tagPlots(page);
      await page.selectOption(PER_ROW, '1');
      await waitView(page, { perRow: 1 });
      L = await layout(page);
      const one = allGraphs(L);
      // As the narrow layout at full width: a card a topic, its graphs one under another.
      assert(L.every((t) => t.border === '1px' && t.x === L[0].x && t.w === L[0].w), 'not a card a topic, full width');
      assert(distinct(one.map((g) => g.x)) === 1 && one.every((g) => g.border === '0px'), 'not one a row: ' + JSON.stringify(one.map((g) => [g.x, g.border])));
      assert(one.every((g) => g.svg && g.w > 1100), 'a graph narrower than the page: ' + one.map((g) => g.w));
      assert((await redrawn(page)).length === 12, 'not every graph drawn again');
      await noSideways(page);
      assert(apiCalls(rec).length === before && rec.gets.length === gets, 'requests: ' + apiCalls(rec).slice(before));
      const ov = await overrides(page);
      assert(ov.nodeTelemetry && ov.nodeTelemetry.perRow === 1, 'stored ' + JSON.stringify(ov.nodeTelemetry));
      assert(await page.$eval('.cust-tab[data-tab="display"] .cv2-tab-badge', (b) => b.textContent) === '1', 'the Display badge');
      assert(await page.$$eval('[data-cv2-node-telemetry-section] .cv2-override-dot[data-reset-k="perRow"]', (d) => d.length) === 1, 'no dot for per row');

      // Back to 4: the default, so no override is kept.
      await page.selectOption(PER_ROW, '4');
      await waitView(page, { perRow: 4 });
      assert(!(await overrides(page)).nodeTelemetry, 'the default kept as an override');
      assert(apiCalls(rec).length === before, 'a request going back to 4');
    });

    await step('hiding Duplicates an hour: the graph, both its lines and both table columns go, no request, nothing else drawn again; the marker and Tab pass over it; showing it again draws it', async () => {
      // Tab from Packets an hour goes to Duplicates an hour while it is shown.
      await page.focus('[data-graph="packets"] svg');
      await page.keyboard.press('Tab');
      assert(await focusedGraphId(page) === 'dups', 'Tab from packets: ' + await focusedGraphId(page));
      await page.focus('[data-graph="packets"] svg');
      const head0 = await tableHead(page);
      assert(head0.length === 18, 'the table: ' + head0.length);
      const before = apiCalls(rec).length;
      const gets = rec.gets.length;
      await tagPlots(page);
      await toggleGraph(page, 'dups');
      await waitView(page, { hidden: ['dups'] });
      const L = await layout(page);
      const dups = allGraphs(L).find((g) => g.id === 'dups');
      assert(dups.hidden && !dups.visible && !dups.svg && dups.paths === 0, 'the graph or its lines still there: ' + JSON.stringify(dups));
      const shown = allGraphs(L).filter((g) => !g.hidden);
      assert(shown.length === 11 && shown.reduce((s, g) => s + g.vals, 0) === 16, 'lines in the graphs shown: ' + shown.reduce((s, g) => s + g.vals, 0));
      assert((await redrawn(page)).length === 0, 'drawn again: ' + (await redrawn(page)));
      const head = await tableHead(page);
      assert(head.length === 16 && !head.includes('Flood duplicates') && !head.includes('Direct duplicates'), 'the table: ' + head);
      assert(JSON.stringify(head.slice(1)) === JSON.stringify(COLUMNS.filter((c) => !/duplicates/.test(c))), 'columns: ' + head.slice(1));
      assert(apiCalls(rec).length === before && rec.gets.length === gets, 'requests: ' + apiCalls(rec).slice(before));
      await closePanel(page);

      // The marker: every graph shown, none in the hidden one.
      await page.locator('[data-graph="packets"] svg').scrollIntoViewIfNeeded();
      const b = await page.$eval('[data-graph="packets"] svg', (s) => { const r = s.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; });
      await page.mouse.move(b.x + b.w * 0.6, b.y + b.h / 2);
      await page.waitForFunction(() => document.querySelector('[data-graph="packets"] [data-testid="node-telemetry-marker"]').getAttribute('visibility') === 'visible');
      const m = await markers(page);
      assert(m.filter((g) => g.id !== 'dups').every((g) => g.hair === 'visible'), 'the marker missing in a graph shown: ' + JSON.stringify(m));
      assert(m.find((g) => g.id === 'dups').hair === null, 'a marker in the hidden graph');
      await page.mouse.move(2, 790);
      // Tab from Packets an hour now goes to Receive errors.
      await page.focus('[data-graph="packets"] svg');
      await page.keyboard.press('Tab');
      assert(await focusedGraphId(page) === 'errors', 'Tab from packets: ' + await focusedGraphId(page));
      // The arrow keys step the marker through the graphs shown only.
      await page.keyboard.press('ArrowLeft');
      const k = await markers(page);
      assert(k.filter((g) => g.id !== 'dups').every((g) => g.hair === 'visible') && k.find((g) => g.id === 'dups').hair === null, 'the keys: ' + JSON.stringify(k));
      await page.keyboard.press('Escape');
      assert(apiCalls(rec).length === before, 'requests: ' + apiCalls(rec).slice(before));

      // Shown again: drawn, at its place, and back in the table.
      await openDisplay(page);
      await tagPlots(page);
      await toggleGraph(page, 'dups');
      await waitView(page, { hidden: [] });
      assert(JSON.stringify(await redrawn(page)) === '["dups"]', 'drawn again: ' + (await redrawn(page)));
      const back = allGraphs(await layout(page)).find((g) => g.id === 'dups');
      assert(back.svg && back.paths > 0 && back.vals === 2, 'dups not drawn again: ' + JSON.stringify(back));
      assert((await tableHead(page)).length === 18, 'the table without dups');
      assert(apiCalls(rec).length === before, 'requests: ' + apiCalls(rec).slice(before));
    });

    await step('a table built and then folded away follows a later change: hidden, its columns are gone when the fold opens again; shown again, they are back; no request', async () => {
      await closePanel(page);
      const fold = '[data-testid="node-telemetry-fold"] summary';
      const isOpen = () => page.$eval(fold, (s) => s.parentElement.open);
      const before = apiCalls(rec).length;
      // Built with every column, then folded away: the table stays in its box.
      assert((await tableHead(page)).length === 18, 'the table before');
      await page.click(fold);
      assert(!(await isOpen()), 'the fold still open');
      // Hidden while folded away: open again, the duplicates columns are gone.
      await page.evaluate(() => window._customizerV2.setNodeTelemetrySetting('hiddenGraphs', ['dups']));
      await waitView(page, { hidden: ['dups'] });
      await page.click(fold);
      await page.waitForSelector('[data-testid="node-telemetry-view-table"]');
      assert(await isOpen(), 'the fold not open');
      const head = await tableHead(page);
      assert(head.length === 16 && !head.some((h) => /duplicates/.test(h)), 'the table kept the hidden columns: ' + head);
      // Shown again while folded away: open again, they are back.
      await page.click(fold);
      await page.evaluate(() => window._customizerV2.setNodeTelemetrySetting('hiddenGraphs', []));
      await waitView(page, { hidden: [] });
      await page.click(fold);
      await page.waitForSelector('[data-testid="node-telemetry-view-table"]');
      const back = await tableHead(page);
      assert(back.length === 18 && back.includes('Flood duplicates') && back.includes('Direct duplicates'), 'the table without the columns shown again: ' + back);
      assert(apiCalls(rec).length === before, 'requests: ' + apiCalls(rec).slice(before));
    });

    await step('hiding both Power graphs removes the Power topic; the last graph shown cannot be unticked', async () => {
      await openDisplay(page);
      await toggleGraph(page, 'dups');
      await toggleGraph(page, 'battery');
      await toggleGraph(page, 'temperature');
      await waitView(page, { hidden: ['battery', 'temperature', 'dups'] });
      const L = await layout(page);
      const power = L.find((t) => t.id === 'power');
      assert(power.hidden && !power.visible, 'the Power topic still shown');
      assert(JSON.stringify(L.filter((t) => t.visible).map((t) => t.title)) === JSON.stringify(TOPIC_TITLES.slice(1)), 'topics: ' + L.filter((t) => t.visible).map((t) => t.title));
      assert(JSON.stringify((await overrides(page)).nodeTelemetry) === '{"hiddenGraphs":["battery","temperature","dups"]}', 'stored in the order drawn');
      // A topic's legend in the group stays: the choice is still there.
      assert(await page.isVisible('[data-cv2-node-telemetry-section] fieldset:first-of-type legend'), 'the Power choices gone from the group');
      // The last one: with 11 hidden, the 12th is disabled.
      const left = await page.$$eval('[data-cv2-node-telemetry-section] input[type="checkbox"]', (bs) => bs.filter((b) => b.disabled).length);
      assert(left === 0, 'disabled with 9 shown: ' + left);
      const blocked = await page.evaluate((all) => window._customizerV2.setNodeTelemetrySetting('hiddenGraphs', all), GRAPHS);
      assert(blocked === false, 'all 12 hidden accepted');
    });

    await step('the closer look (Enter at 365 d) keeps per row and which graphs; the view’s tiles stay five', async () => {
      await openDisplay(page);
      await page.selectOption(PER_ROW, '2');
      await waitView(page, { perRow: 2 });
      await closePanel(page);
      let n = await drawn(page);
      await page.click(rangeBtn('365d'));
      await waitDrawn(page, n + 1);
      n = await drawn(page);
      await page.focus('[data-graph="packets"] svg');
      await page.keyboard.press('Enter');
      await waitDrawn(page, n + 1);
      await settle(page);
      assert(await page.evaluate(() => new URLSearchParams(location.hash.split('?')[1]).get('range')) === '7d', 'not the week');
      assert(await perRow(page) === '2', 'per row lost');
      const L = await layout(page);
      const off = allGraphs(L).filter((g) => g.hidden).map((g) => g.id);
      assert(JSON.stringify(off) === '["battery","temperature","dups"]' && L.find((t) => t.id === 'power').hidden, 'hidden: ' + off);
      assert(allGraphs(L).filter((g) => g.hidden).every((g) => !g.svg), 'a hidden graph drawn');
      assert(allGraphs(L).filter((g) => !g.hidden).every((g) => g.svg), 'a graph shown not drawn');
      assert(await focusedGraphId(page) === 'packets', 'the focus');
      assert(await page.$$eval('[data-testid="node-telemetry-tile"]', (t) => t.length) === 5, 'tiles');
    });

    await step('a reload keeps the settings: read before the customizer’s pipeline, the group shows them', async () => {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await waitDrawn(page, 1);
      await settle(page);
      // The view mounted on a cold start: its first drawing already follows the settings.
      assert(await page.evaluate(() => window.__ntv.drawn) === 1, 'drawn more than once');
      assert(await perRow(page) === '2', 'per row after a reload');
      const off = allGraphs(await layout(page)).filter((g) => g.hidden).map((g) => g.id);
      assert(JSON.stringify(off) === '["battery","temperature","dups"]', 'hidden after a reload: ' + off);
      await openDisplay(page);
      assert(await page.inputValue(PER_ROW) === '2', 'the select');
      const ticked = await page.$$eval('[data-cv2-node-telemetry-section] input[type="checkbox"]', (bs) => bs.filter((b) => !b.checked).map((b) => b.value));
      assert(JSON.stringify(ticked) === '["battery","temperature","dups"]', 'the boxes: ' + ticked);
      assert(await page.$eval('.cust-tab[data-tab="display"] .cv2-tab-badge', (b) => b.textContent) === '2', 'the Display badge');
      await closePanel(page);
    });

    await step('an opening range of 30 d: the next open asks range=30d with the address untouched; a link with range=24h wins', async () => {
      await openDisplay(page);
      await page.selectOption(OPEN_RANGE, '30d');
      await page.waitForFunction(() => (window._customizerV2.readOverrides().nodeTelemetry || {}).openRange === '30d');
      await closePanel(page);
      const start = rec.gets.length;
      await reopen(page);
      const s = series(rec).filter((g, i, a) => a.indexOf(g) >= 0).slice(-1)[0];
      assert(rec.gets.slice(start).filter((g) => g.includes('/series')).length === 1 && s.endsWith('?range=30d'), 'asked ' + rec.gets.slice(start));
      assert(await page.getAttribute(rangeBtn('30d'), 'aria-pressed') === 'true', '30 d not pressed');
      assert(!(await page.evaluate(() => location.hash)).includes('range='), 'the address written');
      const start2 = rec.gets.length;
      await reopen(page, '?range=24h');
      const s2 = rec.gets.slice(start2).filter((g) => g.includes('/series'));
      assert(s2.length === 1 && s2[0].endsWith('?range=24h'), 'the link lost: ' + s2);
      assert(await page.getAttribute(rangeBtn('24h'), 'aria-pressed') === 'true', '24 h not pressed');
    });

    await step('Reset All restores the defaults in the open view', async () => {
      await reopen(page);
      await openExport(page);
      const gets = rec.gets.length;
      await page.click('#cv2ResetAll');
      await waitView(page, { perRow: 4, hidden: [] });
      assert(!(await overrides(page)).nodeTelemetry, 'the section kept');
      const L = await layout(page);
      assert(L.every((t) => !t.hidden) && allGraphs(L).every((g) => g.svg), 'a graph or topic not back');
      assert(rec.gets.length === gets, 'a telemetry request');
      await openDisplay(page);
      assert(await page.inputValue(PER_ROW) === '4' && await page.inputValue(OPEN_RANGE) === '7d', 'the selects');
      await closePanel(page);
      // The next open asks 7 d again.
      const start = rec.gets.length;
      await reopen(page);
      assert(rec.gets.slice(start).filter((g) => g.includes('/series'))[0].endsWith('?range=7d'), 'the opening range');
    });
    assert(!errors.length, errors.join('; '));
    await ctx.close();
  }

  // ── 5. A new repeater opens the longest range it has ─────────────────
  await step('a repeater collected for 3 days with 30 d set opens 7 d (one more period GET), the address untouched', async () => {
    const { ctx, page, rec, errors } = await newCtx({ viewport: { width: 1280, height: 800 }, history: 3 });
    await page.goto(BASE + '/#/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone, null, { timeout: 15000 });
    await page.evaluate(() => window._customizerV2.writeOverrides({ nodeTelemetry: { openRange: '30d' } }));
    await reopen(page);
    const s = series(rec);
    assert(s.length === 2 && s[0].endsWith('?range=30d') && s[1].endsWith('?range=7d'), 'asked ' + s);
    assert(await page.getAttribute(rangeBtn('7d'), 'aria-pressed') === 'true', '7 d not pressed');
    assert(await page.isDisabled(rangeBtn('30d')), '30 d not greyed out');
    assert(await page.evaluate(() => window.__ntv.drawn) === 1, 'the 30 d answer drawn');
    assert(!(await page.evaluate(() => location.hash)).includes('range='), 'the address written');
    assert(!errors.length, errors.join('; '));
    await ctx.close();
  });

  // ── 6. Export and import ─────────────────────────────────────────────
  await step('export and import round-trip through the Export tab; an import with 3 a row is refused with its error', async () => {
    const a = await newCtx({ viewport: { width: 1280, height: 800 } });
    await open(a.page);
    await a.page.evaluate(() => {
      window._customizerV2.setNodeTelemetrySetting('perRow', 1);
      window._customizerV2.setNodeTelemetrySetting('hiddenGraphs', ['noise', 'dups']);
      window._customizerV2.setNodeTelemetrySetting('openRange', '90d');
    });
    await waitView(a.page, { perRow: 1, hidden: ['noise', 'dups'] });
    await openExport(a.page);
    await a.page.evaluate(() => document.querySelectorAll('.cust-overlay details').forEach((d) => { d.open = true; }));
    const exported = JSON.parse(await a.page.$eval('#cv2ExportJson', (e) => e.value));
    assert(JSON.stringify(exported.nodeTelemetry) === '{"perRow":1,"hiddenGraphs":["noise","dups"],"openRange":"90d"}', 'exported ' + JSON.stringify(exported.nodeTelemetry));
    await a.ctx.close();

    const b = await newCtx({ viewport: { width: 1280, height: 800 } });
    await open(b.page);
    await openExport(b.page);
    const gets = b.rec.gets.length;
    await b.page.setInputFiles('#cv2ImportInput', { name: 'export.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(exported)) });
    await waitView(b.page, { perRow: 1, hidden: ['noise', 'dups'] });
    assert(JSON.stringify((await overrides(b.page)).nodeTelemetry) === JSON.stringify(exported.nodeTelemetry), 'read back ' + JSON.stringify((await overrides(b.page)).nodeTelemetry));
    assert(b.rec.gets.length === gets, 'a telemetry request');
    // 3 a row: refused, with its text, and nothing changes.
    await b.page.setInputFiles('#cv2ImportInput', { name: 'bad.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ nodeTelemetry: { perRow: 3 } })) });
    await b.page.waitForFunction(() => /Telemetry view/.test(document.getElementById('cv2ImportFile').textContent), null, { timeout: 5000 });
    const msg = await b.page.textContent('#cv2ImportFile');
    assert(msg === 'Invalid Telemetry view setting: nodeTelemetry.perRow = 3 — must be 1, 2 or 4', 'the error: ' + msg);
    assert(JSON.stringify((await overrides(b.page)).nodeTelemetry) === JSON.stringify(exported.nodeTelemetry), 'changed by a refused import');
    assert(await perRow(b.page) === '1', 'the view changed');
    // A file exported before the two were one graph: Received and Sent hidden
    // read as Received and sent, stored in today's ids.
    const old = { nodeTelemetry: { perRow: 2, hiddenGraphs: ['received', 'sent', 'noise'], openRange: '90d' } };
    await b.page.setInputFiles('#cv2ImportInput', { name: 'old.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(old)) });
    await waitView(b.page, { perRow: 2, hidden: ['noise', 'recvsent'] });
    assert(JSON.stringify((await overrides(b.page)).nodeTelemetry) === '{"perRow":2,"hiddenGraphs":["recvsent","noise"],"openRange":"90d"}',
      'the old file stored as ' + JSON.stringify((await overrides(b.page)).nodeTelemetry));
    assert(!(await b.page.isVisible('[data-testid="node-telemetry-foot-flood"]')), 'its footnote shown');
    assert(b.rec.gets.length === gets, 'a telemetry request');
    assert(!b.errors.length, b.errors.join('; '));
    await b.ctx.close();
  });

  // ── 7. Telemetry off ─────────────────────────────────────────────────
  await step('the client config lacking gatewayTelemetry: no Telemetry view group in Display', async () => {
    const { ctx, page, errors } = await newCtx({ viewport: { width: 1280, height: 800 }, off: true });
    await page.goto(BASE + '/#/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone && window.MC_GATEWAY_TELEMETRY !== undefined, null, { timeout: 15000 });
    await openDisplay(page);
    assert(await page.$('[data-cv2-node-telemetry-mount]'), 'no mount');
    assert(await page.$$eval('[data-cv2-node-telemetry-mount] *', (e) => e.length) === 0, 'something in the mount');
    assert(!(await page.$('[data-cv2-node-telemetry-section]')), 'a group');
    assert(!errors.length, errors.join('; '));
    await ctx.close();
  });

  // ── 8. Timing ────────────────────────────────────────────────────────
  await step('timing at 365 d, 1280x800: a per-row change and a "which graphs" change each under ' + PERF_BUDGET_MS + ' ms, worst of 6', async () => {
    const { ctx, page, rec } = await newCtx({ viewport: { width: 1280, height: 800 } });
    // Registered before the view's own listener: from theme-changed to the
    // second animation frame after the view has applied it.
    await page.addInitScript(() => {
      window.__plotRuns = { runs: [], sync: [], t0: 0 };
      window.addEventListener('theme-changed', () => {
        const t0 = window.__plotRuns.t0 = performance.now();
        requestAnimationFrame(() => requestAnimationFrame(() => window.__plotRuns.runs.push(performance.now() - t0)));
      });
    });
    await open(page, '?range=365d');
    // Registered after the view's: the work done in the event itself.
    await page.evaluate(() => window.addEventListener('theme-changed', () => window.__plotRuns.sync.push(performance.now() - window.__plotRuns.t0)));
    const gets = rec.gets.length;
    const timed = async (key, val, want) => {
      const n = await page.evaluate(() => window.__plotRuns.runs.length);
      await page.evaluate((a) => window._customizerV2.setNodeTelemetrySetting(a[0], a[1]), [key, val]);
      await waitView(page, want);
      await page.waitForFunction((k) => window.__plotRuns.runs.length > k, n);
      return page.evaluate(() => window.__plotRuns.runs[window.__plotRuns.runs.length - 1]);
    };
    const rows = [], which = [];
    for (let i = 0; i < 3; i++) {
      rows.push(await timed('perRow', 2, { perRow: 2 }));
      rows.push(await timed('perRow', 4, { perRow: 4 }));
      which.push(await timed('hiddenGraphs', ['dups', 'errors'], { hidden: ['dups', 'errors'] }));
      which.push(await timed('hiddenGraphs', [], { hidden: [] }));
    }
    const fmt = (xs) => xs.map((x) => x.toFixed(1)).join(', ');
    const sync = await page.evaluate(() => window.__plotRuns.sync);
    console.log('    to the second frame, per row (ms): ' + fmt(rows) + ' | which graphs (ms): ' + fmt(which));
    console.log('    in theme-changed, in the order run, per row, per row, which, which, ... (ms): ' + fmt(sync));
    assert(Math.max(...rows) < PERF_BUDGET_MS, 'per row: ' + fmt(rows));
    assert(Math.max(...which) < PERF_BUDGET_MS, 'which graphs: ' + fmt(which));
    assert(rec.gets.length === gets, 'a request');
    await ctx.close();
  });

  // ── Screenshots for the owner ──────────────────────────────────
  if (SHOT_DIR) {
    await step('screenshots', async () => {
      for (const theme of ['light', 'dark']) {
        for (const n of [4, 2, 1]) {
          const { ctx, page } = await newCtx({ viewport: { width: 1280, height: 800 }, theme: theme });
          await page.goto(BASE + '/#/', { waitUntil: 'domcontentloaded' });
          await page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone, null, { timeout: 15000 });
          if (n !== 4) await page.evaluate((k) => window._customizerV2.writeOverrides({ nodeTelemetry: { perRow: k } }), n);
          await reopen(page);
          assert(await perRow(page) === String(n), 'per row ' + n);
          await page.screenshot({ path: path.join(SHOT_DIR, 'view-1280-' + n + 'a-row-' + theme + '.png'), fullPage: true });
          await ctx.close();
        }
        for (const vp of [{ width: 375, height: 560 }, { width: 1280, height: 800 }]) {
          const phone = vp.width < 600;
          const { ctx, page } = await newCtx({ viewport: vp, theme: theme });
          await page.goto(VIEW, { waitUntil: 'domcontentloaded' });
          await waitDrawn(page, 1);
          await settle(page);
          await openDisplay(page, phone);
          await page.evaluate(() => {
            const s = document.querySelector('[data-cv2-node-telemetry-section]');
            s.scrollIntoView({ block: 'start' });
          });
          await page.waitForTimeout(200);
          await page.screenshot({ path: path.join(SHOT_DIR, 'display-group-' + vp.width + '-' + theme + '.png') });
          if (phone) {
            await page.locator(graphRow('errors')).scrollIntoViewIfNeeded();
            await page.waitForTimeout(200);
            await page.screenshot({ path: path.join(SHOT_DIR, 'display-group-' + vp.width + '-' + theme + '-b.png') });
          }
          await ctx.close();
        }
      }
    });
  }

  await browser.close();
  console.log('\n' + passed + '/' + (passed + failed) + ' tests passed');
  process.exit(failed > 0 ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
