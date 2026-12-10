#!/usr/bin/env node
/**
 * E2E (#1197 M3): an approximate observer's popup on the Map draws what its
 * placement rests on: dashed lines to its neighbours, the spread circle (2
 * or more neighbours) and a dot for a neighbour not on the map, and the
 * popup gains "Placed from N neighbours". Real Go server, unmocked except
 * where a step says so.
 *
 * The suite starts its own server (CORESCOPE_SERVER_BIN) on a migrated copy
 * of test-fixtures/e2e-fixture.db (or E2E_FIXTURE_DB) seeded with
 * test-fixtures/seed-1197-map-overlay.sql: one observer placed at 8000
 * Aarhus C from three neighbours (the strongest with markup in its name, the
 * weakest last heard 60 days ago, so outside the Map's 30-day window), and
 * one at 5000 Odense C from one. Ports from E2E_PORT_BASE (default 13900).
 *
 * At 1280x800 (mouse) and 375x560 (touch), light and dark:
 *   1. A cold #/map makes no approx-neighbors request.
 *   2. A real click / tap on the Aarhus marker makes exactly one request
 *      (ids=<id>&limit=20) and draws 3 lines, 1 circle labelled "Neighbours
 *      spread over 5.2 km" and 1 dot (the 60-day-old neighbour); the lines
 *      and circle use --obs-approx-line / --obs-approx-spread; the markup
 *      name stays text (no element, no script); the popup reads "Placed
 *      from 3 neighbours" and sits inside the viewport; the node markers
 *      stay; no sideways scroll.
 *      The dot carries its name as a permanent label inside the map.
 *   3. A real click / tap on the popup's × clears every shape.
 *   4. A late answer (route delayed 1.5 s): the Aarhus popup opens and a
 *      node popup is opened by a real click / tap before the answer comes;
 *      nothing is drawn when it does.
 *   5. A withheld list (the observer absent from the answer, stubbed): no
 *      shape and no "Placed from" row.
 *   6. #/map?node=<Odense id> (and, cold, <Aarhus id>) opens the observer's
 *      popup and draws its overlay: Odense 1 line and no circle.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-issue-1197-map-overlay-e2e.js
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { tapWhenSettled, DOUBLE_TAP_MS } = require('./tests/e2e-tap');
const { requiredFile, stop, startServer } = require('./tests/e2e-1055-live');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const AAR = '1197c10000000000000000000000000000000000000000000000000000000001';
const ODE = '1197c20000000000000000000000000000000000000000000000000000000002';
const R2 = '1197d20000000000000000000000000000000000000000000000000000000002';
const SEED = 'test-fixtures/seed-1197-map-overlay.sql';
const NB_PATH = '/api/observers/approx-neighbors';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.error('  ❌ ' + name + ': ' + (e && e.stack || e)); }
}

async function newPage(browser, theme, viewport, touch) {
  const context = await browser.newContext({ viewport, hasTouch: !!touch, isMobile: !!touch, serviceWorkers: 'block' });
  await context.addInitScript(t => {
    localStorage.setItem('meshcore-theme', t);
    localStorage.setItem('meshcore-map-clustering', 'false');
    ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
      .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
  }, theme);
  const page = await context.newPage();
  page._nbReqs = [];
  page.on('request', r => { const u = new URL(r.url()); if (u.pathname === NB_PATH) page._nbReqs.push(u); });
  page.on('pageerror', e => { page._errors = (page._errors || []).concat(String(e && e.stack || e).slice(0, 600)); });
  return page;
}

async function shot(page, name) {
  if (!SHOTS) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(SHOTS, '1197-m3-' + name + '.png') });
}

// What the overlay has drawn now, read from the route layer and the DOM.
function overlayState(page) {
  return page.evaluate(() => {
    const q = s => document.querySelectorAll(s);
    const mapR = document.getElementById('leaflet-map').getBoundingClientRect();
    const popup = document.querySelector('.leaflet-popup');
    const pr = popup && popup.getBoundingClientRect();
    const row = document.querySelector('[data-testid="obs-approx-placed-from"]');
    const dotNames = [];
    (function walk(g) {
      if (g) g.eachLayer(l => {
        if (l.eachLayer) return walk(l);
        const tt = l.getTooltip && l.getTooltip();
        const c = tt && tt.getContent();
        if (c && c.nodeType === 1 && /obs-approx-nb-name/.test(c.className)) dotNames.push({ text: c.textContent, kids: c.children.length });
      });
    })(window.__mc_routeLayer);
    const dot = q('path.obs-approx-nb-dot')[0];
    const dr = dot && dot.getBoundingClientRect();
    // A colour as the browser computes it (a var() or a hex alike).
    function resolved(v) {
      const probe = document.createElement('span');
      probe.style.color = v;
      document.body.appendChild(probe);
      const c = getComputedStyle(probe).color;
      probe.remove();
      return c;
    }
    const line = q('path.obs-approx-line')[0], circle = q('path.obs-approx-spread')[0];
    return {
      lines: q('path.obs-approx-line').length,
      circles: q('path.obs-approx-spread').length,
      dots: q('path.obs-approx-nb-dot').length,
      label: Array.from(q('.obs-approx-spread-label')).map(e => e.textContent),
      dotNames,
      row: row && { dt: row.previousElementSibling && row.previousElementSibling.textContent, dd: row.textContent },
      popupText: popup ? popup.textContent : null,
      nodePopup: !!document.querySelector('.leaflet-popup .map-popup[data-node-popup]'),
      popupBox: pr && { top: pr.top, bottom: pr.bottom, left: pr.left, right: pr.right },
      mapBox: { top: mapR.top, bottom: mapR.bottom, left: mapR.left, right: mapR.right },
      dotBox: dr && { x: dr.x + dr.width / 2, y: dr.y + dr.height / 2 },
      lineColor: line && resolved(line.getAttribute('stroke')), circleColor: circle && resolved(circle.getAttribute('stroke')),
      wantLine: resolved('var(--obs-approx-line)'), wantSpread: resolved('var(--obs-approx-spread)'), wantRole: resolved('var(--mc-role-observer)'),
      dashed: !!(line && line.getAttribute('stroke-dasharray')),
      markers: q('.leaflet-marker-icon').length,
      xss: window.__xss1197m3 === 1,
      img: !!document.querySelector('.leaflet-tooltip img, .leaflet-popup img.xss'),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
}

async function waitShapes(page, lines) {
  await page.waitForFunction(n => document.querySelectorAll('path.obs-approx-line').length === n, lines, { timeout: 8000 });
}

async function mapReady(page, base) {
  await page.goto(base + '/#/map');
  await page.waitForFunction(() => document.querySelectorAll('.obs-approx-marker').length >= 2 && window.__mc_map && window.__mc_routeLayer, null, { timeout: 20000 });
}

// Centres the map on the Aarhus marker (the server's approxLat/approxLon:
// at street zoom nothing is deconflicted) and clicks or taps it.
let AAR_AT = null;
async function openAarhus(page, touch) {
  await page.evaluate(p => window.__mc_map.setView([p.lat, p.lon], 14, { animate: false }), AAR_AT);
  await page.waitForTimeout(400);
  const sel = '.obs-approx-marker:has-text("8000") .obs-approx-dot';
  if (touch) await tapWhenSettled(page, sel, { minHeight: 12 });
  else await page.click(sel);
  await page.waitForSelector('.leaflet-popup .obs-approx-popup', { timeout: 5000 });
}

// Leaflet 1.9.4 makes a dblclick (zoom in) of two clicks on the map
// within 200 ms, and the × click reaches the map: a × tapped that soon
// after the marker tap (only a script is that fast) zooms the map, and the
// zoom's end undoes the next setView. Each later tap waits that out.
const settleTaps = (page) => page.waitForTimeout(DOUBLE_TAP_MS);

async function closePopup(page, touch) {
  const sel = '#map-wrap .leaflet-popup a.leaflet-popup-close-button';
  await settleTaps(page);
  if (touch) await tapWhenSettled(page, sel, { minHeight: 20 });
  else await page.click(sel);
  await page.waitForFunction(() => !document.querySelector('.leaflet-popup'), null, { timeout: 5000 });
}

// A real click / tap on a node marker (by key), wherever it is on screen.
async function openNode(page, key, touch) {
  const box = await page.evaluate(k => {
    let r = null;
    window.__mc_map.eachLayer(l => { if (l._nodeKey === k && l.getElement && l.getElement()) r = l.getElement().getBoundingClientRect(); });
    return r && { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }, key);
  assert.ok(box, 'node marker ' + key + ' not on the map');
  await settleTaps(page);
  if (touch) await page.touchscreen.tap(box.x, box.y);
  else await page.mouse.click(box.x, box.y);
}

function within(p, box) { return p.x >= box.left && p.x <= box.right && p.y >= box.top && p.y <= box.bottom; }

async function overlayCase(page, base, theme, label, touch) {
  await mapReady(page, base);
  await page.waitForTimeout(800);
  assert.equal(page._nbReqs.length, 0, 'request on page load');

  // 2. Open by a real click / tap.
  page._stage = 'open';
  await openAarhus(page, touch);
  await waitShapes(page, 3);
  const s = await overlayState(page);
  assert.equal(page._nbReqs.length, 1, 'one request per open');
  assert.equal(page._nbReqs[0].searchParams.get('ids'), AAR);
  assert.equal(page._nbReqs[0].searchParams.get('limit'), '20');
  assert.equal(s.lines, 3, 'lines');
  assert.equal(s.circles, 1, 'circle');
  assert.deepEqual(s.label, ['Neighbours spread over 5.2 km']);
  assert.equal(s.dots, 1, 'a dot for the neighbour not on the map');
  assert.deepEqual(s.dotNames, [{ text: 'E2E 1197 R3 old', kids: 0 }]);
  assert.deepEqual(s.row, { dt: 'Placed from', dd: '3 neighbours' });
  assert.equal(s.lineColor, s.wantLine, 'line colour');
  assert.equal(s.circleColor, s.wantSpread, 'circle colour');
  assert.equal(s.wantLine, s.wantRole, 'the line colour follows the observer role colour');
  assert.ok(s.dashed, 'lines dashed');
  assert.ok(s.markers > 2, 'node markers hidden');
  assert.equal(s.xss, false, 'markup in a name ran');
  assert.equal(s.img, false, 'markup in a name became an element');
  assert.ok(s.popupBox.top >= s.mapBox.top - 1 && s.popupBox.bottom <= s.mapBox.bottom + 1 &&
    s.popupBox.left >= -1 && s.popupBox.right <= page.viewportSize().width + 1, 'popup off the map: ' + JSON.stringify(s.popupBox));
  assert.ok(s.dotBox && within(s.dotBox, s.mapBox), 'neighbour dot outside the map: ' + JSON.stringify(s.dotBox));
  if (s.popupBox) assert.ok(!within(s.dotBox, s.popupBox), 'neighbour dot under the popup');
  assert.ok(s.overflow <= 1, 'sideways scroll ' + s.overflow);
  // The hostile name is a line end and a node marker, never parsed.
  const r1 = await page.evaluate(() => [...document.querySelectorAll('.leaflet-marker-icon')].some(e => e.querySelector('img[src="x"]')));
  assert.equal(r1, false, 'markup name parsed in a marker');
  // The off-map neighbour's name is on the map with no tap (a tap on the
  // map closes the popup), inside the map, the markup name never parsed.
  page._stage = 'dot';
  const nm = await page.$eval('.leaflet-tooltip.obs-approx-nb-label', e => {
    const r = e.getBoundingClientRect();
    return { text: e.textContent, vis: r.width > 0 && r.height > 0, x: r.x + r.width / 2, y: r.y + r.height / 2, color: getComputedStyle(e).color };
  });
  assert.equal(nm.text, 'E2E 1197 R3 old');
  assert.ok(nm.vis && within(nm, s.mapBox), 'dot label not visible: ' + JSON.stringify(nm));
  assert.equal(await page.$$eval('.leaflet-tooltip.obs-approx-nb-label', l => l.length), 1);
  await shot(page, label + '-open-' + theme);

  // Perf: a marker re-render (Hash prefix labels, twice) makes no request;
  // the popup and its overlay stay (#979 keeps the open popup's marker).
  // Desktop only: on a phone the controls step aside while a popup is open.
  if (!touch) {
    page._stage = 'rerender';
    for (let i = 0; i < 2; i++) { await page.click('#mcHashLabels'); await page.waitForTimeout(300); }
    const r = await overlayState(page);
    assert.equal(page._nbReqs.length, 1, 'a request per render');
    assert.deepEqual([r.lines, r.circles, r.dots], [3, 1, 1], 'overlay lost on a re-render');
    assert.ok(r.popupText && r.popupText.includes('Placed from'), 'popup lost on a re-render');
  }

  // 3. The × clears everything.
  page._stage = 'close';
  await closePopup(page, touch);
  await waitShapes(page, 0);
  const c = await overlayState(page);
  assert.deepEqual([c.lines, c.circles, c.dots, c.label.length], [0, 0, 0, 0], 'left after close');
  assert.equal(page._nbReqs.length, 1, 'a request on close');

  // 4. A late answer is dropped: the Aarhus popup opens, a node popup
  // replaces it before the (delayed) answer comes.
  page._stage = 'late';
  await page.route(u => new URL(u).pathname === NB_PATH, async route => {
    await new Promise(r => setTimeout(r, 1500));
    await route.continue().catch(() => {});
  });
  await openAarhus(page, touch);
  // R2 lies north-west of the marker, under its popup: centre the map on
  // it (the popup moves with its marker, clear of R2) before the tap.
  await page.evaluate(k => {
    let ll = null;
    window.__mc_map.eachLayer(l => { if (l._nodeKey === k) ll = l.getLatLng(); });
    window.__mc_map.setView(ll, 14, { animate: false });
  }, R2);
  await page.waitForTimeout(300);
  await openNode(page, R2, touch);
  await page.waitForSelector('.leaflet-popup .map-popup[data-node-popup]', { timeout: 5000 });
  await page.waitForTimeout(2200);
  const late = await overlayState(page);
  assert.equal(page._nbReqs.length, 2, 'one request for the second open');
  assert.equal(late.nodePopup, true, 'the node popup was replaced');
  assert.deepEqual([late.lines, late.circles, late.dots, late.label.length], [0, 0, 0, 0], 'a late answer was drawn');
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await closePopup(page, touch);

  // 5. A withheld list: no entry for the observer.
  page._stage = 'withheld';
  await page.route(u => new URL(u).pathname === NB_PATH, route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{"observers":[]}' }));
  await openAarhus(page, touch);
  await page.waitForTimeout(800);
  const w = await overlayState(page);
  assert.equal(page._nbReqs.length, 3);
  assert.deepEqual([w.lines, w.circles, w.dots, w.label.length], [0, 0, 0, 0], 'a withheld list drew');
  assert.equal(w.row, null, 'a withheld list got the row');
  assert.ok(w.popupText.includes('from 3 neighbours'), 'the count stays: ' + w.popupText);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await closePopup(page, touch);

  // 6. The deep link: Odense (one neighbour: a line, no circle), then
  // Aarhus cold.
  page._stage = 'deeplink';
  await page.goto(base + '/#/map?node=' + ODE);
  await waitShapes(page, 1);
  const o = await overlayState(page);
  assert.ok(o.popupText && o.popupText.includes('≈ 5000 Odense C'), 'Odense popup: ' + o.popupText);
  assert.equal(o.circles, 0, 'circle for 1 neighbour');
  assert.deepEqual(o.row, { dt: 'Placed from', dd: '1 neighbour' });
  assert.equal(page._nbReqs[page._nbReqs.length - 1].searchParams.get('ids'), ODE);
  await shot(page, label + '-deeplink-odense-' + theme);
  const before = page._nbReqs.length;
  await page.goto(base + '/#/map?node=' + AAR);
  await page.reload(); // cold
  await waitShapes(page, 3);
  const a = await overlayState(page);
  assert.ok(a.popupText.includes('≈ 8000 Aarhus C'));
  assert.equal(a.circles, 1);
  assert.equal(page._nbReqs.length, before + 1, 'one request for the deep link');
  assert.deepEqual(page._errors || [], [], 'page errors: ' + (page._errors || []).join(' | '));
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1197-m3-'));
  const srv = await startServer(serverBin, dir, {}, SEED);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
  console.log('\n=== #1197 M3 map overlay E2E (' + srv.base + ') ===');
  try {
    // The API places both observers, and the 60-day-old neighbour is not
    // in the Map's node list.
    const nb = await (await fetch(srv.base + NB_PATH + '?ids=' + AAR + ',' + ODE + '&limit=20')).json();
    const aar = (await (await fetch(srv.base + '/api/observers')).json()).observers.find(o => o.id === AAR);
    AAR_AT = { lat: aar.approxLat, lon: aar.approxLon };
    await step('API: Aarhus from 3 neighbours (spread 5.2 km), Odense from 1', async () => {
      assert.deepEqual(nb.observers.map(o => [o.id, o.neighbors.length, o.spreadKm]), [[AAR, 3, 5.2], [ODE, 1, 0]]);
    });
    for (const theme of ['light', 'dark']) {
      for (const [label, viewport, touch] of [['desktop', { width: 1280, height: 800 }, false], ['phone', { width: 375, height: 560 }, true]]) {
        await step(label + ' ' + theme + ': open, close, late answer, withheld, deep link', async () => {
          const page = await newPage(browser, theme, viewport, touch);
          try { await overlayCase(page, srv.base, theme, label, touch); }
          catch (e) {
            const sc = await page.evaluate(() => { const m = window.__mc_map; return m && { c: m.getCenter(), z: m.getZoom(), size: m.getSize(), sy: scrollY, hash: location.hash }; }).catch(() => null);
            const tag = '[stage: ' + page._stage + ', map ' + JSON.stringify(sc) + '] ';
            e.message = tag + e.message;
            if (e.stack) e.stack = tag + e.stack;
            throw e;
          }
          finally { await page.context().close(); }
        });
      }
    }
  } finally {
    await browser.close();
    await stop(srv.child);
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
