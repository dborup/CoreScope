#!/usr/bin/env node
/**
 * E2E (#1886): Map → Important Links, against the running server
 * (BASE_URL) with routed answers: /api/nodes is a small synthetic mesh,
 * /api/analytics/neighbor-graph its links and /api/observers empty. Map
 * tiles are aborted, so nothing leaves the machine.
 *
 * The mesh: three repeaters west (W1..W3, lon 9.70-9.85) and three east
 * (E1..E3, lon 10.30-10.40), all near lat 56.0. W3–E1 crosses between
 * them. The start view holds the west group; a drag moves it to the east
 * group. Each viewport starts at its own zoom (11 at 1280x800, 10 at
 * 375x560) so the same picture holds on both.
 *
 * The routed answer also holds a link of W2 to a neighbour with no name
 * (an ambiguous prefix) and a link of E2 to a key that is not in the node
 * list (a hidden node's, were the server to send it).
 *
 * Asserts, at 1280x800 (mouse) and 375x560 (touch, real taps):
 *   1. With Important Links on, the drawn links are exactly those with an
 *      end in the view: W1–W2, W1–W3, W2–W3 and W3–E1.
 *   2. A real drag of the map to the east group (released without inertia)
 *      redraws the pick, which is computed from the map's own bounds after
 *      the drag (the east group's links among them), with no new
 *      neighbour-graph request. A pan under an open link popup is held;
 *      closing the popup draws it. A bad links= leaves the links off and
 *      goes from the address.
 * and, in light and in dark:
 *   3. "Colour by" starts on Importance (pressed, no legend, plain lines).
 *      A tap on How often: pressed, the legend shows the three lines, the
 *      hash says links=often. Scores on the borders draw as they should:
 *      0.6 and 0.75 often heard (solid), 0.59 and 0.3 sometimes (dashed),
 *      after a drag 0.29 and 0.1 rarely (dotted, round caps); each line's
 *      stroke is its CSS variable in that theme, on a white edge, and the
 *      legend's lines match. No "?" and no line or text for the unnamed or
 *      unlisted neighbour.
 *   4. A tap on a line opens its popup: the band, both names and the
 *      sentence of what the score is built from. It stays open through its
 *      own auto-pan and a theme change.
 *   5. A reload keeps How often; the page's address opened in a new
 *      browser (no saved settings) shows the same links in the same way;
 *      without links= the saved choice is used when the links are turned on.
 *   6. Importance again: the legend goes, links=importance; the links
 *      off: no links= in the hash.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1886-important-links-e2e.js
 */
'use strict';

const assert = require('assert/strict');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const SHOTS = process.env.SCREENSHOT_DIR || '';

// ── The routed mesh ───────────────────────────────────────────────────────
const pk = (tag) => (tag.toLowerCase() + '1886').padEnd(64, '0');
const NOW = new Date().toISOString();
const NODES = [
  ['W1', 56.00, 9.70], ['W2', 56.03, 9.75], ['W3', 55.98, 9.85],
  ['E1', 56.00, 10.30], ['E2', 56.03, 10.35], ['E3', 55.97, 10.40],
].map(([tag, lat, lon]) => ({
  public_key: pk(tag), name: 'E2E 1886 ' + tag, role: 'repeater', lat, lon,
  last_seen: NOW, last_heard: NOW, first_seen: NOW, advert_count: 10, hash_size: 1,
  usefulness_score: 0.8, bridge_score: 0.5, redundancy_score: 0.5, traffic_share_score: 0.5,
}));
const NAME_BY_PK = Object.fromEntries(NODES.map((n) => [n.public_key, n.name.replace('E2E 1886 ', '')]));
// [a, b, score, weight]: the bands' borders are 0.6 and 0.3.
const LINKS = [
  ['W1', 'W2', 0.6, 40], ['W2', 'W3', 0.59, 30], ['W1', 'W3', 0.3, 12],
  ['E1', 'E2', 0.29, 6], ['E2', 'E3', 0.9, 80], ['E1', 'E3', 0.1, 2],
  ['W3', 'E1', 0.75, 50],
];
const EDGES = LINKS.map(([a, b, score, weight]) => ({
  source: pk(a), target: pk(b), weight, score, bidirectional: true, avg_snr: 5.5, ambiguous: false,
})).concat([
  // A neighbour of W2 with no name (an ambiguous prefix).
  { source: pk('W2'), target: 'prefix:ab', weight: 20, score: 0.8, bidirectional: true, avg_snr: null, ambiguous: true },
  // A neighbour of E2 that is not in the node list (a hidden node's link,
  // were the server to send it): never drawn, never hinted at.
  { source: pk('E2'), target: pk('HIDDEN'), weight: 30, score: 0.85, bidirectional: true, avg_snr: null, ambiguous: false },
]);
const WEST_PICK = ['W1-W2', 'W1-W3', 'W2-W3', 'W3-E1'];
// The links inside the east group: in view after the drag, whatever else is.
const EAST_GROUP = ['E1-E2', 'E1-E3', 'E2-E3'];

const VIEWPORTS = [
  { tag: '1280x800', viewport: { width: 1280, height: 800 }, touch: false, zoom: 11, drag: 800 },
  { tag: '375x560', viewport: { width: 375, height: 560 }, touch: true, zoom: 10, drag: 330 },
];

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.error('  ❌ ' + name + ': ' + (e && e.stack || e)); }
}

async function newPage(browser, vp, theme) {
  const context = await browser.newContext({ viewport: vp.viewport, hasTouch: vp.touch, isMobile: vp.touch, serviceWorkers: 'block' });
  await context.addInitScript((t) => {
    if (!sessionStorage.getItem('e2e-1886-seeded')) {
      sessionStorage.setItem('e2e-1886-seeded', '1');
      localStorage.setItem('meshcore-theme', t);
      localStorage.setItem('meshcore-map-clustering', 'false');
      ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
        .forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
    }
  }, theme);
  await context.route((u) => !String(u).startsWith(BASE), (r) => r.abort());
  await context.route((u) => new URL(String(u)).pathname === '/api/nodes', (r) => {
    const q = new URL(r.request().url()).searchParams;
    const offset = Number(q.get('offset') || 0), limit = Number(q.get('limit') || 500);
    r.fulfill({ json: { nodes: NODES.slice(offset, offset + limit), total: NODES.length, limit, counts: { repeater: NODES.length } } });
  });
  await context.route((u) => new URL(String(u)).pathname === '/api/observers', (r) => r.fulfill({ json: { observers: [] } }));
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  page._errors = [];
  page._graph = 0;
  page.on('pageerror', (e) => page._errors.push(String(e)));
  page.on('request', (r) => { if (new URL(r.url()).pathname === '/api/analytics/neighbor-graph') page._graph++; });
  await page.route((u) => new URL(String(u)).pathname === '/api/analytics/neighbor-graph',
    (r) => r.fulfill({ json: { nodes: [], edges: EDGES, stats: {} } }));
  return page;
}

function startHash(vp, extra) {
  return `#/map?lat=56.0&lon=9.75&zoom=${vp.zoom}` + (extra || '');
}

async function loaded(page) {
  await page.waitForFunction(() => { const m = document.getElementById('leaflet-map'); return m && m.getAttribute('data-loaded') === 'true'; });
}

// The drawn links as "A-B" (fixture tags), from the overlay's layer: one
// key per link, whatever the number of paths a link is drawn with.
async function drawnLinks(page) {
  const pts = await page.evaluate(() => {
    const layer = window.__meshcoreMapInternals.getTopRoutesLayerForTesting();
    if (!layer) return null;
    const out = [];
    layer.eachLayer((l) => { if (l.getLatLngs) out.push(l.getLatLngs().map((p) => [p.lat, p.lng])); });
    return out;
  });
  if (!pts) return null;
  const byPos = Object.fromEntries(NODES.map((n) => [n.lat + ',' + n.lon, NAME_BY_PK[n.public_key]]));
  const keys = new Set(pts.map((ll) => ll.map((p) => byPos[p[0] + ',' + p[1]]).join('-')));
  return [...keys].sort();
}

async function tap(page, sel) { await tapWhenSettled(page, sel); }

// Opens the controls (a phone starts with them folded) and the section
// that holds `id`.
async function openControlsTo(page, vp, id) {
  if (vp.touch) {
    if (await page.evaluate(() => document.getElementById('mapControls').classList.contains('collapsed'))) {
      await tapWhenSettled(page, '#mapControlsToggle', { minHeight: 36 }); // the 36 px gear
      await page.waitForFunction(() => !document.getElementById('mapControls').classList.contains('collapsed'));
    }
    const sel = await page.evaluate((i) => {
      const fs = Array.from(document.querySelectorAll('#mapControls fieldset.mc-section'));
      const n = fs.findIndex((f) => f.contains(document.getElementById(i)));
      return `#mapControls fieldset.mc-section:nth-of-type(${n + 1}) > legend.mc-label`;
    }, id);
    if (await page.evaluate((s) => { const l = document.querySelector(s); return l && l.getAttribute('aria-expanded') === 'false'; }, sel)) {
      await tapWhenSettled(page, sel, { minHeight: 26 }); // the section heading, 26 px on master
      await page.waitForFunction((s) => document.querySelector(s).getAttribute('aria-expanded') === 'true', sel);
    }
  }
}

async function closeControls(page, vp) {
  if (vp.touch && !(await page.evaluate(() => document.getElementById('mapControls').classList.contains('collapsed')))) {
    await tapWhenSettled(page, '#mapControlsToggle', { minHeight: 36 });
    await page.waitForFunction(() => document.getElementById('mapControls').classList.contains('collapsed'));
  }
}

// A real input: a tap or click on the control (a label for a checkbox).
async function press(page, vp, sel) {
  if (vp.touch) await tap(page, sel);
  else await page.click(sel);
}

async function turnOnLinks(page, vp) {
  await openControlsTo(page, vp, 'mcTopRoutes');
  await press(page, vp, 'label[for="mcTopRoutes"]');
  await page.waitForFunction(() => document.getElementById('mcTopRoutes').checked);
  await page.waitForFunction(() => {
    const l = window.__meshcoreMapInternals.getTopRoutesLayerForTesting();
    return !!l && l.getLayers().length > 0;
  });
}

// A real drag of the map, `dx` px to the left: the mouse, or one finger
// through the DevTools protocol (Playwright's touchscreen only taps). The
// pointer holds still before it lets go, longer than Leaflet's
// inertiaThreshold (200 ms), so the map stops where the pointer stopped
// and does not glide on by a varying amount.
const HOLD_BEFORE_RELEASE_MS = 300;
async function dragLeft(page, vp, dx) {
  const box = await page.locator('#leaflet-map').boundingBox();
  const y = Math.round(box.y + box.height * 0.6);
  // From the left part of the map: the desktop's controls panel is on the right.
  const x0 = Math.round(box.x + 20 + dx);
  const steps = 12;
  if (!vp.touch) {
    await page.mouse.move(x0, y);
    await page.mouse.down();
    for (let i = 1; i <= steps; i++) await page.mouse.move(x0 - (dx * i) / steps, y);
    await page.waitForTimeout(HOLD_BEFORE_RELEASE_MS);
    await page.mouse.up();
    return;
  }
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x0, y }] });
  for (let i = 1; i <= steps; i++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: Math.round(x0 - (dx * i) / steps), y }] });
  }
  await page.waitForTimeout(HOLD_BEFORE_RELEASE_MS);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

// The links with at least one end inside the map's current bounds (borders
// included), as "A-B" keys, computed from the map's own view and the
// fixture's links: what the overlay must draw.
async function expectedInView(page) {
  const b = await page.evaluate(() => {
    const m = window.__meshcoreMapInternals.getTopRoutesLayerForTesting()._map.getBounds();
    return { south: m.getSouth(), west: m.getWest(), north: m.getNorth(), east: m.getEast() };
  });
  const at = Object.fromEntries(NODES.map((n) => [NAME_BY_PK[n.public_key], n]));
  const inside = (n) => n.lat >= b.south && n.lat <= b.north && n.lon >= b.west && n.lon <= b.east;
  return LINKS.filter(([a, c]) => inside(at[a]) || inside(at[c])).map(([a, c]) => a + '-' + c).sort();
}

// Waits until the drawn links are those the map's bounds call for, and
// returns them. Bounds are read again on every poll.
async function waitForViewPick(page) {
  const deadline = Date.now() + 10000;
  let got, want;
  while (Date.now() < deadline) {
    want = await expectedInView(page);
    got = await drawnLinks(page);
    if (got && JSON.stringify(got) === JSON.stringify(want)) return got;
    await page.waitForTimeout(100);
  }
  assert.deepEqual(got, want);
  return got;
}

async function waitForPick(page, want) {
  const deadline = Date.now() + 10000;
  let got;
  while (Date.now() < deadline) {
    got = await drawnLinks(page);
    if (got && JSON.stringify(got) === JSON.stringify(want)) return got;
    await page.waitForTimeout(100);
  }
  assert.deepEqual(got, want);
  return got;
}

// The How often state of the page: the buttons, the legend, the hash and
// every drawn path's class with its computed stroke and pattern.
function oftenState(page) {
  return page.evaluate(() => {
    const cs = (el) => getComputedStyle(el);
    const varColour = (name) => {
      const p = document.createElement('i');
      p.style.color = 'var(' + name + ')';
      document.body.appendChild(p);
      const c = getComputedStyle(p).color;
      p.remove();
      return c;
    };
    const layer = window.__meshcoreMapInternals.getTopRoutesLayerForTesting();
    const paths = [];
    if (layer) layer.eachLayer((l) => {
      const el = l.getElement && l.getElement();
      if (!el) return;
      const s = cs(el);
      paths.push({ cls: (el.getAttribute('class') || '').split(/\s+/).filter((c) => c.startsWith('mc-imp-link-')).join(' '),
        stroke: s.stroke, dash: s.strokeDasharray, cap: s.strokeLinecap, width: s.strokeWidth });
    });
    const legend = document.getElementById('mcTopRoutesLegend');
    const legendLines = legend ? Array.from(legend.querySelectorAll('line')).map((l) => ({ cls: l.getAttribute('class'), stroke: cs(l).stroke, dash: cs(l).strokeDasharray })) : [];
    const pressed = Array.from(document.querySelectorAll('#mcTopRoutesColour .btn'))
      .filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.dataset.colour);
    const markerText = Array.from(document.querySelectorAll('.leaflet-marker-pane .leaflet-marker-icon'))
      .filter((m) => /\?/.test(m.textContent) || m.querySelector('use[href*="question"]')).length;
    return {
      pressed,
      legendShown: !!legend && !legend.hidden && legend.getClientRects().length > 0,
      legendRows: legend ? Array.from(legend.querySelectorAll('li')).map((li) => li.textContent.trim()) : [],
      legendLines,
      hashLinks: new URLSearchParams(location.hash.split('?')[1] || '').get('links'),
      saved: localStorage.getItem('meshcore-top-routes-colour'),
      paths,
      vars: { often: varColour('--imp-link-often'), sometimes: varColour('--imp-link-sometimes'), rarely: varColour('--imp-link-rarely'), edge: varColour('--imp-link-edge') },
      markerText,
      controlsText: document.getElementById('mapControls').textContent,
    };
  });
}

// Each How often line: its white edge first, then the band's line with
// the band's colour and pattern. `want` counts the band lines.
function assertOftenPaths(st, want) {
  const bands = st.paths.filter((p) => p.cls && p.cls !== 'mc-imp-link-edge');
  const edges = st.paths.filter((p) => p.cls === 'mc-imp-link-edge');
  assert.equal(edges.length, bands.length, 'one white edge per line: ' + JSON.stringify(st.paths));
  assert.equal(st.paths.length, edges.length + bands.length, 'a path without a How often class: ' + JSON.stringify(st.paths));
  const count = {};
  bands.forEach((p) => { const b = p.cls.replace('mc-imp-link-', ''); count[b] = (count[b] || 0) + 1; });
  assert.deepEqual(count, want);
  edges.forEach((p) => assert.equal(p.stroke, 'rgb(255, 255, 255)', 'the edge is white'));
  edges.forEach((p) => assert.equal(p.dash, 'none', 'the edge is solid'));
  bands.forEach((p) => {
    const b = p.cls.replace('mc-imp-link-', '');
    assert.equal(p.stroke, st.vars[b], b + ' line colour');
    if (b === 'often') assert.equal(p.dash, 'none', 'often heard is solid');
    if (b === 'sometimes') assert.match(p.dash, /^10(px)?,\s*7(px)?$/, 'sometimes is dashed');
    if (b === 'rarely') { assert.match(p.dash, /^0\.1(px)?,\s*8(px)?$/, 'rarely is dotted'); assert.equal(p.cap, 'round'); }
    assert.ok(parseFloat(edges[0].width) > parseFloat(p.width), 'the edge is wider than the line');
  });
  const ll = st.legendLines;
  assert.equal(ll.length, 6, 'three legend lines, each on an edge');
  ['often', 'sometimes', 'rarely'].forEach((b, i) => {
    assert.equal(ll[2 * i].stroke, 'rgb(255, 255, 255)');
    assert.equal(ll[2 * i + 1].cls, 'mc-imp-link-' + b);
    assert.equal(ll[2 * i + 1].stroke, st.vars[b], 'legend ' + b);
  });
  assert.equal(ll[3].dash !== 'none' && ll[5].dash !== 'none' && ll[1].dash === 'none', true, 'the legend shows the patterns');
}

function assertNoUnknown(st) {
  assert.equal(st.markerText, 0, 'a "?" marker on the map');
  assert.ok(!/unknown|unnamed|prefix:|\?/i.test(st.controlsText.replace(/Show important links/, '')), 'an unknown-neighbour hint in Map Controls');
}

// Opens the popup of a band line by a real tap or click on its middle.
async function openLinePopup(page, vp, band) {
  const pt = await page.evaluate((cls) => {
    // The first line of the band whose middle is the topmost thing there
    // (the desktop's controls panel may cover another's).
    for (const el of document.querySelectorAll('path.' + cls)) {
      const p = el.getPointAtLength(el.getTotalLength() / 2);
      const m = el.getScreenCTM();
      const pt = { x: Math.round(p.x * m.a + m.e), y: Math.round(p.y * m.d + m.f) };
      if (document.elementFromPoint(pt.x, pt.y) === el) return pt;
    }
    return null;
  }, 'mc-imp-link-' + band);
  assert.ok(pt, 'no ' + band + ' line is free to tap');
  if (vp.touch) await page.touchscreen.tap(pt.x, pt.y);
  else await page.mouse.click(pt.x, pt.y);
  await page.waitForSelector('.leaflet-popup-content', { state: 'visible' });
  const text = await page.$eval('.leaflet-popup-content', (el) => el.innerText);
  // The popup stays: its own auto-pan's redraw is held, and a theme change
  // (the customizer's theme-changed, refreshed 300 ms later) does not
  // redraw the CSS-coloured lines under it.
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('theme-changed')));
  await page.waitForTimeout(900);
  assert.ok(await page.$('.leaflet-popup-content'), 'the link popup closed by itself');
  return text;
}

// Screenshots for the report only: let the buttons' 0.15 s transition and
// the paint of the panel settle first.
async function shot(page, file) {
  if (!SHOTS) return;
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${SHOTS}/${file}` });
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1886 Important Links: in view, How often, against ${BASE} ===\n`);

  for (const vp of VIEWPORTS) {
    await step(`${vp.tag}: the links drawn are those with an end in the view; a drag redraws the pick, no new request`, async () => {
      const page = await newPage(browser, vp, 'light');
      await page.goto(BASE + '/' + startHash(vp));
      await loaded(page);
      await turnOnLinks(page, vp);
      await closeControls(page, vp);
      await waitForPick(page, WEST_PICK);
      const requests = page._graph;
      await dragLeft(page, vp, vp.drag);
      const east = await waitForViewPick(page);
      assert.ok(EAST_GROUP.every((k) => east.includes(k)), 'the drag did not reach the east group: ' + east);
      assert.equal(page._graph, requests, 'the pan fetched the neighbour graph again');
      await shot(page, `1886-pan-${vp.tag}.png`);
      assert.deepEqual(page._errors, []);
      await page.context().close();
    });
  }

  for (const vp of VIEWPORTS) {
    await step(`${vp.tag}: a pan under an open link popup is held; closing the popup draws it`, async () => {
      const page = await newPage(browser, vp, 'light');
      await page.goto(BASE + '/' + startHash(vp, '&links=often'));
      await loaded(page);
      await waitForViewPick(page);
      await closeControls(page, vp);
      await openLinePopup(page, vp, 'often');
      const before = await drawnLinks(page);
      // A pan of the map while the popup is open (the map's own panBy: the
      // popup sits over part of the map, a drag could start on it).
      await page.evaluate((dx) => {
        window.__meshcoreMapInternals.getTopRoutesLayerForTesting()._map.panBy([dx, 0], { animate: false });
      }, vp.drag);
      const want = await expectedInView(page);
      assert.notDeepEqual(want, before, 'the pan did not change the pick');
      await page.waitForTimeout(3 * 150 + 300); // well past the redraw debounce
      assert.deepEqual(await drawnLinks(page), before, 'the redraw was not held under the open popup');
      assert.ok(await page.$('.leaflet-popup-content'), 'the popup closed by itself');
      await page.evaluate(() => document.querySelector('.leaflet-popup-close-button').click());
      await page.waitForSelector('.leaflet-popup-content', { state: 'detached' });
      const after = await waitForViewPick(page);
      assert.deepEqual(after, want);
      assert.deepEqual(page._errors, []);
      await page.context().close();
    });
  }

  for (const vp of VIEWPORTS) {
    await step(`${vp.tag}: a bad links= leaves the links off and goes from the address`, async () => {
      const page = await newPage(browser, vp, 'light');
      await page.goto(BASE + '/' + startHash(vp, '&links=foo'));
      await loaded(page);
      assert.equal(await page.evaluate(() => document.getElementById('mcTopRoutes').checked), false, 'a bad links= turned the links on');
      assert.equal(await page.evaluate(() => new URLSearchParams(location.hash.split('?')[1] || '').has('links')), false, 'links=foo stayed in the address: ' + page.url());
      await page.context().close();
    });
  }

  for (const vp of VIEWPORTS) {
    for (const theme of ['light', 'dark']) {
      const tag = `${vp.tag} ${theme}`;
      let href = null, westPick = null;
      await step(`${tag}: How often colours by score, with the legend, white edges and no "?"`, async () => {
        const page = await newPage(browser, vp, theme);
        await page.goto(BASE + '/' + startHash(vp));
        await loaded(page);
        await turnOnLinks(page, vp);
        let st = await oftenState(page);
        assert.deepEqual(st.pressed, ['importance'], 'Importance is the default');
        assert.equal(st.legendShown, false, 'no legend for Importance');
        assert.equal(st.hashLinks, 'importance');
        assert.ok(st.paths.length === 4 && st.paths.every((p) => p.cls === ''), 'Importance draws plain lines: ' + JSON.stringify(st.paths));
        await press(page, vp, '#mcTopRoutesColour .btn[data-colour="often"]');
        await page.waitForFunction(() => document.querySelector('path.mc-imp-link-often'));
        st = await oftenState(page);
        assert.deepEqual(st.pressed, ['often']);
        assert.equal(st.legendShown, true, 'the legend shows for How often');
        assert.deepEqual(st.legendRows, ['Often heard', 'Sometimes', 'Rarely']);
        assert.equal(st.hashLinks, 'often');
        assert.equal(st.saved, 'often');
        await shot(page, `1886-often-panel-${vp.tag}-${theme}.png`);
        assertOftenPaths(st, { often: 2, sometimes: 2 });
        assertNoUnknown(st);
        westPick = await drawnLinks(page);
        assert.deepEqual(westPick, WEST_PICK);
        href = page.url();
        await closeControls(page, vp);
        await shot(page, `1886-often-west-${vp.tag}-${theme}.png`);
        await dragLeft(page, vp, vp.drag);
        const east = await waitForViewPick(page);
        assert.ok(EAST_GROUP.every((k) => east.includes(k)), 'the drag did not reach the east group: ' + east);
        st = await oftenState(page);
        assertOftenPaths(st, { often: 2, rarely: 2 });
        assertNoUnknown(st);
        await shot(page, `1886-often-east-${vp.tag}-${theme}.png`);
        const text = await openLinePopup(page, vp, 'often');
        assert.match(text, /^Often heard\n/);
        assert.match(text, /E2E 1886 (E2|W3) ↔ E2E 1886 (E3|E1)/);
        assert.match(text, /Built from how many times these two were heard as neighbours \(\d+\) and how recently: score 0\.\d{3}\./);
        assert.ok(!/certain/i.test(text), 'the popup speaks of certainty');
        await shot(page, `1886-often-popup-${vp.tag}-${theme}.png`);
        assert.deepEqual(page._errors, []);
        await page.context().close();
      });

      await step(`${tag}: a reload keeps How often; the address opens the same view in a new browser`, async () => {
        assert.ok(href && /[?&]links=often\b/.test(href), 'no shareable address: ' + href);
        const page = await newPage(browser, vp, theme);
        await page.goto(href);
        await loaded(page);
        await waitForPick(page, westPick);
        let st = await oftenState(page);
        assert.deepEqual(st.pressed, ['often'], 'the link opens How often');
        assert.equal(st.saved, null, 'the link does not change the saved choice');
        assertOftenPaths(st, { often: 2, sometimes: 2 });
        // Pick Importance and How often again by hand: saved now.
        await openControlsTo(page, vp, 'mcTopRoutesColour');
        await press(page, vp, '#mcTopRoutesColour .btn[data-colour="importance"]');
        await press(page, vp, '#mcTopRoutesColour .btn[data-colour="often"]');
        await page.waitForFunction(() => document.querySelector('path.mc-imp-link-often'));
        await page.reload();
        await loaded(page);
        await waitForPick(page, westPick);
        st = await oftenState(page);
        assert.deepEqual(st.pressed, ['often'], 'the reload keeps How often');
        assert.equal(st.hashLinks, 'often');
        assertOftenPaths(st, { often: 2, sometimes: 2 });
        // Without links= in the address the saved choice is used.
        await page.goto(BASE + '/' + startHash(vp));
        await page.reload();
        await loaded(page);
        assert.equal(await page.evaluate(() => document.getElementById('mcTopRoutes').checked), false, 'no links= keeps the links off');
        await turnOnLinks(page, vp);
        await waitForPick(page, westPick);
        st = await oftenState(page);
        assert.deepEqual(st.pressed, ['often'], 'the saved How often is used');
        assertOftenPaths(st, { often: 2, sometimes: 2 });
        // Importance again, then the links off.
        await openControlsTo(page, vp, 'mcTopRoutesColour');
        await press(page, vp, '#mcTopRoutesColour .btn[data-colour="importance"]');
        await page.waitForFunction(() => !document.querySelector('path.mc-imp-link-often'));
        st = await oftenState(page);
        assert.deepEqual(st.pressed, ['importance']);
        assert.equal(st.legendShown, false);
        assert.equal(st.hashLinks, 'importance');
        assert.equal(st.saved, 'importance');
        assert.ok(st.paths.length === 4 && st.paths.every((p) => p.cls === ''), 'Importance draws plain lines again');
        await press(page, vp, 'label[for="mcTopRoutes"]');
        await page.waitForFunction(() => !document.getElementById('mcTopRoutes').checked);
        assert.equal((await oftenState(page)).hashLinks, null, 'links= left in the hash with the links off');
        assert.deepEqual(page._errors, []);
        await page.context().close();
      });
    }
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
