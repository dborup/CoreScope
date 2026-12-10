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
 * one at 5000 Odense C from one, and two stronger Aarhus neighbours that are
 * never served: one named with the suite's hidden-name prefix "ZZHID", one
 * in its nodeBlacklist. Ports from E2E_PORT_BASE (default 13900). The map
 * starts over Denmark (mapDefaults), so clustering has something to group.
 *
 * At 1280x800 (mouse) and 375x560 (touch), light and dark:
 *   1. A cold #/map makes no approx-neighbors request.
 *   2. A real click / tap on the Aarhus marker makes exactly one request
 *      (ids=<id>&limit=20) and draws 3 lines, 1 circle labelled "Neighbours
 *      spread over 5.2 km" and 1 dot (the 60-day-old neighbour); the lines
 *      and circle use --obs-approx-line / --obs-approx-spread; the markup
 *      name stays text (no element, no script); the popup reads "Placed
 *      from 3 neighbours" and docks as a sheet at the map's bottom (full
 *      width on a phone, centred on a desktop) with every line end, the
 *      marker, the dot, the labels and 85% of the circle above it; the
 *      node markers stay; no sideways scroll.
 *      The dot carries its name as a permanent label inside the map.
 *   3. A real click / tap on the popup's × clears every shape.
 *   4. A late answer (route delayed 1.5 s): the Aarhus popup opens and a
 *      node popup is opened by a real click / tap before the answer comes;
 *      nothing is drawn when it does.
 *   5. A withheld list, for real: R2 renamed into the hidden prefix in the
 *      server's DB after the placement was built withholds the observer's
 *      list (#1197 M1); no shape and no "Placed from" row, the popup plain
 *      (not docked). R2 is renamed back after.
 *   6. #/map?node=<Odense id> (and, cold, <Aarhus id>) opens the observer's
 *      popup and draws its overlay: Odense 1 line and no circle.
 *   On every open, the hidden and the blacklisted neighbour's key, its
 *   8-character prefix and its name are in no approx-neighbors body and
 *   nowhere in the DOM.
 *
 * The default phone path (PR#1240 review F2, F3), at 375x560 light and
 * 360x640 dark with touch and clustering on (the default), every step a
 * real tap: cold #/home, the bottom bar's Map tab, the clusters down to
 * the Aarhus marker, the marker. The popup docks as a sheet at the map's
 * bottom and the overlay is fitted above it: every line end, the dot and
 * its name, the spread label and the marker are on the map and not under
 * the sheet, and 85% or more of the circle's height is above it (zooming
 * out further would cluster the marker and close the popup). After a pan
 * the sheet is docked again; the x clears everything and the marker's
 * popup is plain again.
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
const { execFileSync } = require('child_process');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { tapWhenSettled, DOUBLE_TAP_MS } = require('./tests/e2e-tap');
const { requiredFile, stop, startServer } = require('./tests/e2e-1055-live');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const AAR = '1197c10000000000000000000000000000000000000000000000000000000001';
const ODE = '1197c20000000000000000000000000000000000000000000000000000000002';
const R2 = '1197d20000000000000000000000000000000000000000000000000000000002';
const HID = '1197d50000000000000000000000000000000000000000000000000000000005';
const BAN = '1197d60000000000000000000000000000000000000000000000000000000006';
// What must never reach the browser of the two neighbours above.
const SECRETS = [HID, BAN, HID.slice(0, 8) + '…', 'ZZHID 1197 secret', 'E2E 1197 Banned'];
const CONFIG = { hiddenNamePrefixes: ['ZZHID'], nodeBlacklist: [BAN], mapDefaults: { center: [56.2, 10.6], zoom: 7 } };
let DB = null; // the server's DB copy, for the withheld rename
const SEED = 'test-fixtures/seed-1197-map-overlay.sql';
const NB_PATH = '/api/observers/approx-neighbors';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.error('  ❌ ' + name + ': ' + (e && e.stack || e)); }
}

async function newPage(browser, theme, viewport, touch, clustering) {
  const context = await browser.newContext({ viewport, hasTouch: !!touch, isMobile: !!touch, serviceWorkers: 'block' });
  await context.addInitScript(([t, c]) => {
    localStorage.setItem('meshcore-theme', t);
    if (!c) localStorage.setItem('meshcore-map-clustering', 'false');
    ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
      .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
  }, [theme, !!clustering]);
  const page = await context.newPage();
  page._nbReqs = [];
  page._nbBodies = [];
  page.on('request', r => { const u = new URL(r.url()); if (u.pathname === NB_PATH) page._nbReqs.push(u); });
  page.on('response', r => {
    if (new URL(r.url()).pathname === NB_PATH) page._nbBodies.push(r.text().catch(() => ''));
  });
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

// No approx-neighbors body and no part of the DOM names the hidden or the
// blacklisted neighbour (review F6).
async function assertNoSecrets(page) {
  const bodies = await Promise.all(page._nbBodies);
  assert.ok(bodies.length > 0, 'no approx-neighbors body seen');
  const dom = await page.evaluate(() => document.documentElement.outerHTML);
  for (const sec of SECRETS) {
    for (const b of bodies) assert.ok(!b.toLowerCase().includes(sec.toLowerCase()), 'served: ' + sec);
    assert.ok(!dom.toLowerCase().includes(sec.toLowerCase()), 'in the DOM: ' + sec);
  }
}

// Where the drawn overlay is on screen: each line's far end, the dot, its
// name, the spread label, the circle and the marker, and the popup.
function overlayGeometry(page) {
  return page.evaluate(() => {
    const map = window.__mc_map;
    const mr = document.getElementById('leaflet-map').getBoundingClientRect();
    const box = (r) => r && { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    const ends = [];
    let circle = null, centre = null;
    (function walk(g) {
      g.eachLayer(l => {
        if (l.eachLayer) return walk(l);
        const cls = l.options && l.options.className;
        if (cls === 'obs-approx-line') {
          const lls = l.getLatLngs();
          const a = map.latLngToContainerPoint(lls[0]), b = map.latLngToContainerPoint(lls[1]);
          centre = { x: a.x + mr.left, y: a.y + mr.top };
          ends.push({ x: b.x + mr.left, y: b.y + mr.top });
        }
        if (cls === 'obs-approx-spread' && l.getElement()) circle = box(l.getElement().getBoundingClientRect());
      });
    })(window.__mc_routeLayer);
    const one = (sel) => { const e = document.querySelector(sel); return e ? box(e.getBoundingClientRect()) : null; };
    const pop = document.querySelector('.leaflet-popup');
    return {
      zoom: map.getZoom(), ends, centre, circle,
      label: one('.leaflet-tooltip.obs-approx-spread-label'), dot: one('path.obs-approx-nb-dot'), dotName: one('.leaflet-tooltip.obs-approx-nb-label'),
      popup: pop && box(pop.getBoundingClientRect()), docked: !!(pop && pop.classList.contains('obs-approx-sheet')),
      tip: !!(pop && pop.querySelector('.leaflet-popup-tip-container') && getComputedStyle(pop.querySelector('.leaflet-popup-tip-container')).display !== 'none'),
      map: box(mr), vw: innerWidth,
    };
  });
}

const centreOf = (b) => ({ x: (b.left + b.right) / 2, y: (b.top + b.bottom) / 2 });
const boxInside = (b, outer) => b.left >= outer.left - 1 && b.right <= outer.right + 1 && b.top >= outer.top - 1 && b.bottom <= outer.bottom + 1;
const boxesOverlap = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

// The phone's docked sheet: at the map's bottom, near full width, and
// nothing the overlay draws is under it (review F2). The circle may lose
// its lower edge to the sheet when showing all of it needs a zoom that
// clusters the marker; 85% of its height stays above.
function assertSheetClear(g, tag, fullWidth) {
  const j = JSON.stringify;
  assert.ok(g.docked, tag + ': popup not docked as a sheet');
  assert.equal(g.tip, false, tag + ': the docked sheet shows a tip');
  assert.ok(boxInside(g.popup, g.map), tag + ': sheet off the map ' + j(g.popup) + ' map ' + j(g.map));
  assert.ok(g.map.bottom - g.popup.bottom <= 40, tag + ': sheet not at the map bottom ' + j(g.popup));
  if (fullWidth) assert.ok(g.popup.right - g.popup.left >= g.vw - 24, tag + ': sheet not full width ' + j(g.popup));
  else assert.ok(Math.abs((g.popup.left + g.popup.right) / 2 - (g.map.left + g.map.right) / 2) <= 2, tag + ': sheet not centred ' + j(g.popup));
  const clear = (p, what) => {
    assert.ok(within(p, g.map), tag + ': ' + what + ' off the map ' + j(p));
    assert.ok(p.y < g.popup.top, tag + ': ' + what + ' under the sheet ' + j(p) + ' sheet ' + j(g.popup));
  };
  assert.equal(g.ends.length, 3, tag + ': lines');
  g.ends.forEach((p, i) => clear(p, 'line end ' + i));
  clear(g.centre, 'marker');
  clear(centreOf(g.dot), 'dot');
  assert.ok(boxInside(g.dotName, g.map) && !boxesOverlap(g.dotName, g.popup), tag + ': dot name ' + j(g.dotName));
  assert.ok(boxInside(g.label, g.map) && !boxesOverlap(g.label, g.popup), tag + ': spread label ' + j(g.label));
  assert.ok(g.circle.top >= g.map.top - 1, tag + ': circle top off the map ' + j(g.circle));
  const above = Math.min(g.circle.bottom, g.popup.top) - g.circle.top;
  assert.ok(above / (g.circle.bottom - g.circle.top) >= 0.85, tag + ': circle under the sheet ' + j(g.circle) + ' sheet ' + j(g.popup));
}

// A real tap at the centre of a box.
async function tapBox(page, b) {
  await settleTaps(page);
  const c = centreOf(b);
  await page.touchscreen.tap(c.x, c.y);
}

// The default phone path: cold Home, the Map tab, the clusters down to the
// Aarhus marker and the marker, all real taps, clustering on.
async function clusterPathCase(page, base, theme, label) {
  page._stage = 'home';
  await page.goto(base + '/#/home');
  await page.waitForSelector('[data-bottom-nav-tab="map"]', { state: 'visible', timeout: 20000 });
  await tapWhenSettled(page, '[data-bottom-nav-tab="map"]', { minHeight: 20 });
  await page.waitForFunction(() => location.hash.startsWith('#/map') && window.__mc_map && window.__mc_routeLayer &&
    document.querySelector('.leaflet-marker-icon'), null, { timeout: 20000 });
  page._stage = 'clusters';
  let taps = 0, onMarker = false;
  for (; taps < 8 && !onMarker; taps++) {
    await page.waitForTimeout(700); // the cluster zoom and its chunked re-cluster settle
    const t = await page.evaluate(k => {
      const m = window.__mc_map;
      let cg = null, mk = null;
      m.eachLayer(l => { if (l.getVisibleParent) cg = l; });
      if (cg) cg.eachLayer(l => { if (l._nodeKey === k) mk = l; });
      if (!cg || !mk) return { err: 'clustering off or no Aarhus marker: ' + !!cg };
      const vp = cg.getVisibleParent(mk);
      const el = vp && vp.getElement && vp.getElement();
      if (!el) return { err: 'the Aarhus marker has no visible cluster' };
      const target = vp === mk ? el.querySelector('.obs-approx-dot') : el;
      const r = target.getBoundingClientRect();
      return { onMarker: vp === mk, box: { left: r.left, top: r.top, right: r.right, bottom: r.bottom } };
    }, AAR);
    assert.ok(!t.err, t.err);
    onMarker = t.onMarker;
    await tapBox(page, t.box);
  }
  assert.ok(onMarker && taps >= 2, 'the marker was reached through ' + (taps - 1) + ' cluster tap(s)');
  page._stage = 'open';
  await page.waitForSelector('.leaflet-popup .obs-approx-popup', { timeout: 5000 });
  await waitShapes(page, 3);
  await page.waitForTimeout(1200); // a clustering re-render would close the popup by now
  const g = await overlayGeometry(page);
  assert.equal(page._nbReqs.length, 1, 'one request per open');
  assertSheetClear(g, label, true);
  assert.deepEqual(await page.$eval('[data-testid="obs-approx-placed-from"]', e => e.textContent), '3 neighbours');
  await assertNoSecrets(page);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 1, 'sideways scroll ' + overflow);
  await shot(page, label + '-clusters-' + theme);

  // A pan (scripted: a drag on the map would be a tap that closes the
  // popup) docks the sheet again where it was.
  page._stage = 'pan';
  await page.evaluate(() => window.__mc_map.panBy([40, -30], { animate: false }));
  await page.waitForTimeout(300);
  const p = await overlayGeometry(page);
  assert.ok(p.docked && Math.abs(p.popup.bottom - g.popup.bottom) <= 1 && Math.abs(p.popup.left - g.popup.left) <= 1,
    'sheet moved with the pan: ' + JSON.stringify([g.popup, p.popup]));

  // The x clears it all, and the marker's popup is a plain one again.
  page._stage = 'close';
  await closePopup(page, true);
  await waitShapes(page, 0);
  const plain = await page.evaluate(k => {
    let mk = null;
    window.__mc_map.eachLayer(l => { if (l.getVisibleParent) l.eachLayer(x => { if (x._nodeKey === k) mk = x; }); });
    const pp = mk && mk.getPopup();
    return pp && { offset: [pp.options.offset[0], pp.options.offset[1]], maxWidth: pp.options.maxWidth, autoPan: pp.options.autoPan,
      cls: !!(pp.getElement() && pp.getElement().classList.contains('obs-approx-sheet')) };
  }, AAR);
  assert.deepEqual(plain, { offset: [0, 7], maxWidth: 280, autoPan: true, cls: false }, 'the popup kept its sheet options');
  assert.equal(await page.$$eval('.obs-approx-spread-label, .obs-approx-nb-label, path.obs-approx-spread', l => l.length), 0);
  assert.deepEqual(page._errors || [], [], 'page errors: ' + (page._errors || []).join(' | '));
}

// R2's name in the server's DB copy: renamed into the hidden prefix after
// the placement was built, it withholds the observer's list until the next
// rebuild (#1197 M1; rebuilds are 300 s apart, the rename lasts a step).
function renameR2(name) {
  execFileSync('sqlite3', ['-cmd', '.timeout 5000', DB, "UPDATE nodes SET name = '" + name + "' WHERE public_key = '" + R2 + "'"]);
}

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
  assert.ok(s.markers > 2, 'the node markers must stay on the map (keepMarkers), but only ' + s.markers + ' are');
  assert.equal(s.xss, false, 'markup in a name ran');
  assert.equal(s.img, false, 'markup in a name became an element');
  assert.ok(s.popupBox.top >= s.mapBox.top - 1 && s.popupBox.bottom <= s.mapBox.bottom + 1 &&
    s.popupBox.left >= -1 && s.popupBox.right <= page.viewportSize().width + 1, 'popup off the map: ' + JSON.stringify(s.popupBox));
  assert.ok(s.dotBox && within(s.dotBox, s.mapBox), 'neighbour dot outside the map: ' + JSON.stringify(s.dotBox));
  if (s.popupBox) assert.ok(!within(s.dotBox, s.popupBox), 'neighbour dot under the popup');
  // The popup docks at the map's bottom, full width on a phone, and the
  // overlay is fitted above it.
  assertSheetClear(await overlayGeometry(page), label, touch);
  await assertNoSecrets(page);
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

  // 5. A withheld list, for real: R2 hidden since the placement was built.
  page._stage = 'withheld';
  renameR2('ZZHID 1197 R2');
  try {
    await openAarhus(page, touch);
    await page.waitForTimeout(800);
    const w = await overlayState(page);
    assert.equal(page._nbReqs.length, 3);
    const body = JSON.parse(await page._nbBodies[page._nbBodies.length - 1]);
    assert.deepEqual(body.observers.map(o => o.id), [], 'the list was served: ' + JSON.stringify(body));
    assert.deepEqual([w.lines, w.circles, w.dots, w.label.length], [0, 0, 0, 0], 'a withheld list drew');
    assert.equal(w.row, null, 'a withheld list got the row');
    assert.ok(w.popupText.includes('from 3 neighbours'), 'the count stays: ' + w.popupText);
    assert.equal((await overlayGeometry(page)).docked, false, 'a popup with nothing drawn docked');
  } finally { renameR2('E2E 1197 R2'); }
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
  const srv = await startServer(serverBin, dir, {}, SEED, CONFIG);
  DB = path.join(dir, 'fixture.db');
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
  console.log('\n=== #1197 M3 map overlay E2E (' + srv.base + ') ===');
  try {
    // The API places both observers, and the 60-day-old neighbour is not
    // in the Map's node list.
    const nb = await (await fetch(srv.base + NB_PATH + '?ids=' + AAR + ',' + ODE + '&limit=20')).json();
    const aar = (await (await fetch(srv.base + '/api/observers')).json()).observers.find(o => o.id === AAR);
    AAR_AT = { lat: aar.approxLat, lon: aar.approxLon };
    await step('API: Aarhus from 3 neighbours (spread 5.2 km), Odense from 1; the hidden and blacklisted ones left out', async () => {
      assert.deepEqual(nb.observers.map(o => [o.id, o.neighbors.length, o.spreadKm, o.neighborCount]), [[AAR, 3, 5.2, 3], [ODE, 1, 0, 1]]);
      const raw = JSON.stringify(nb).toLowerCase();
      for (const sec of SECRETS) assert.ok(!raw.includes(sec.toLowerCase()), 'served: ' + sec);
    });
    for (const [theme, viewport] of [['light', { width: 375, height: 560 }], ['dark', { width: 360, height: 640 }]]) {
      const label = 'phone-' + viewport.width + 'x' + viewport.height;
      await step(label + ' ' + theme + ': clustering on, Home -> Map tab -> cluster taps -> marker; the sheet clears the overlay', async () => {
        const page = await newPage(browser, theme, viewport, true, true);
        try { await clusterPathCase(page, srv.base, theme, label); }
        catch (e) {
          const sc = await page.evaluate(() => { const m = window.__mc_map; return m && { c: m.getCenter(), z: m.getZoom(), hash: location.hash }; }).catch(() => null);
          e.message = '[stage: ' + page._stage + ', map ' + JSON.stringify(sc) + '] ' + e.message;
          throw e;
        }
        finally { await page.context().close(); }
      });
    }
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
