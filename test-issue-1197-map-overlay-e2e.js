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
 * The default phone path (PR#1240 review F2, F3), at 375x560 light,
 * 360x640 dark, 640x360 dark and 740x360 light (landscape phones, #1271;
 * at 740x360 #1256 caps a marker popup's height on open, PR#1264)
 * with touch and clustering on (the default), every step a
 * real tap: cold #/home, the bottom bar's Map tab, the clusters down to
 * the Aarhus marker, the marker. The popup docks as a sheet at the map's
 * bottom (its right edge on a landscape phone) and the overlay is fitted
 * above (to the left of) it: every line end, the dot and
 * its name, the spread label and the marker are on the map and not under
 * the sheet, and 85% or more of the circle's height is above it (zooming
 * out further would cluster the marker and close the popup). After a pan
 * the sheet is docked again; a real tap on the x clears everything and
 * the marker's popup is plain again.
 *
 * Wherever a sheet docks, the x is on top: the element at its centre
 * (elementFromPoint) is the x, so no map control covers it (#1271: at
 * 740x360 the open Map Controls panel lay over it). Only the chrome the
 * sheet overlaps steps aside, the panel with its gear; the rest stays
 * (PR#1272 review I2). Probes placed just above and over a desktop sheet
 * pin that the sheet is measured below the top bar (review N1).
 *
 * A docked sheet ends above the map credit (review N3). On a short wide
 * map (a landscape phone) it docks at the map's right edge and the
 * overlay is fitted to its left (review N2). When the phone turns (review
 * N1), by real taps and clustering on: 640x360 -> 360x640 light (the
 * review's repro) and 375x560 -> 560x375 dark, the sheet is laid out again
 * for the new map (side <-> full width), the x on screen, nothing drawn
 * under it and no second request. A map box that shrinks with no window
 * resize follows on an orientationchange; at 560x280 the side sheet is
 * capped and scrolls. A real tap on the x then clears everything.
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
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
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
    const close = pop && pop.querySelector('a.leaflet-popup-close-button');
    return {
      zoom: map.getZoom(), ends, centre, circle, attr: one('#leaflet-map .leaflet-control-attribution'),
      close: close && box(close.getBoundingClientRect()),
      // #1271: what a tap at the x's centre lands on.
      closeHit: close && (() => {
        const r = close.getBoundingClientRect();
        const t = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return { onTop: !!t && close.contains(t), at: t ? t.tagName.toLowerCase() + (t.id ? '#' + t.id : '') +
          (typeof t.className === 'string' && t.className ? '.' + t.className.trim().split(/\s+/).join('.') : '') : null };
      })(),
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

// The docked sheet (review F2, N1-N3), by mode: 'full' (a phone: at the
// map's bottom, near full width), 'centre' (a desktop: at the bottom,
// centred) or 'side' (a short wide map: at the right edge, review N2).
// Always inside the map and ending above the map credit (N3), and nothing
// the overlay draws under it. At the bottom the circle may lose its lower
// edge to the sheet when showing all of it needs a zoom that clusters the
// marker (85% of its height stays above); at the side it gives way to the
// lines (chooseFit), so it is not asserted there.
function assertSheetClear(g, tag, mode) {
  const j = JSON.stringify;
  assert.ok(g.docked, tag + ': popup not docked as a sheet');
  assert.equal(g.tip, false, tag + ': the docked sheet shows a tip');
  assert.ok(boxInside(g.popup, g.map), tag + ': sheet off the map ' + j(g.popup) + ' map ' + j(g.map));
  assert.ok(g.close && boxInside(g.close, g.map) && g.close.right <= g.vw, tag + ': the x is off the map ' + j(g.close));
  assert.ok(g.closeHit.onTop, tag + ': the x is covered by ' + g.closeHit.at + ' ' + j(g.close));
  assert.ok(g.attr, tag + ': no map credit');
  assert.ok(g.popup.bottom <= g.attr.top, tag + ': the sheet covers the map credit ' + j(g.popup) + ' credit ' + j(g.attr));
  assert.ok(g.attr.top - g.popup.bottom <= 8, tag + ': sheet not just above the map credit ' + j(g.popup) + ' credit ' + j(g.attr));
  if (mode === 'full') assert.ok(g.popup.right - g.popup.left >= g.vw - 24, tag + ': sheet not full width ' + j(g.popup));
  else if (mode === 'centre') assert.ok(Math.abs((g.popup.left + g.popup.right) / 2 - (g.map.left + g.map.right) / 2) <= 2, tag + ': sheet not centred ' + j(g.popup));
  else {
    assert.ok(Math.abs(g.map.right - g.popup.right - 8) <= 2, tag + ': sheet not at the right edge ' + j(g.popup) + ' map ' + j(g.map));
    assert.ok(g.popup.left - g.map.left >= 0.4 * (g.map.right - g.map.left) - 1, tag + ': side sheet leaves under 40% ' + j(g.popup));
  }
  const side = mode === 'side';
  const clear = (p, what) => {
    assert.ok(within(p, g.map), tag + ': ' + what + ' off the map ' + j(p));
    assert.ok(side ? p.x < g.popup.left : p.y < g.popup.top, tag + ': ' + what + ' under the sheet ' + j(p) + ' sheet ' + j(g.popup));
  };
  assert.equal(g.ends.length, 3, tag + ': lines');
  g.ends.forEach((p, i) => clear(p, 'line end ' + i));
  clear(g.centre, 'marker');
  clear(centreOf(g.dot), 'dot');
  assert.ok(boxInside(g.dotName, g.map) && !boxesOverlap(g.dotName, g.popup), tag + ': dot name ' + j(g.dotName));
  if (side) {
    assert.ok(!boxesOverlap(g.label, g.popup), tag + ': spread label under the sheet ' + j(g.label));
    return;
  }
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
async function openViaClusters(page, base) {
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
  assert.equal(page._nbReqs.length, 1, 'one request per open');
}

// The Aarhus marker's popup options, read from the marker (in its cluster
// group): back to Leaflet's and map.js's after the sheet.
function aarhusPopupOptions(page) {
  return page.evaluate(k => {
    let mk = null;
    window.__mc_map.eachLayer(l => { if (l.getVisibleParent) l.eachLayer(x => { if (x._nodeKey === k) mk = x; }); });
    const pp = mk && mk.getPopup();
    return pp && { offset: [pp.options.offset[0], pp.options.offset[1]], maxWidth: pp.options.maxWidth, maxHeight: pp.options.maxHeight,
      autoPan: pp.options.autoPan, cls: !!(pp.getElement() && pp.getElement().classList.contains('obs-approx-sheet')) };
  }, AAR);
}
const PLAIN = { offset: [0, 7], maxWidth: 280, maxHeight: null, autoPan: true, cls: false };

async function clusterPathCase(page, base, theme, label, mode, chrome) {
  await openViaClusters(page, base);
  const clusters = (await chromeState(page)).clusters;
  const g = await overlayGeometry(page);
  assertSheetClear(g, label, mode);
  assertChromeDocked(await chromeState(page), chrome, label);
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

  // A real tap on the x clears it all (#1271: on a landscape phone too),
  // and the marker's popup is a plain one again.
  page._stage = 'close';
  assert.ok(p.closeHit.onTop, 'after the pan the x is covered by ' + p.closeHit.at);
  await closePopup(page, true);
  await waitShapes(page, 0);
  assert.deepEqual(await aarhusPopupOptions(page), PLAIN, 'the popup kept its sheet options');
  // The map chrome that stepped aside for the sheet is back (#1271), and
  // the tap toggled no option.
  assertChromeBack(await chromeState(page), clusters, label);
  assert.equal(await page.$$eval('.obs-approx-spread-label, .obs-approx-nb-label, path.obs-approx-spread', l => l.length), 0);
  assert.deepEqual(page._errors || [], [], 'page errors: ' + (page._errors || []).join(' | '));
}

// Retries an assertion while the map settles (Leaflet measures a resized
// window a frame later, and the moveend comes 200 ms after).
async function settled(page, fn, ms = 4000) {
  const end = Date.now() + ms;
  for (;;) {
    try { return await fn(); }
    catch (e) { if (Date.now() > end) throw e; await page.waitForTimeout(150); }
  }
}

// #1271: the map chrome that stepped aside for a docked sheet (marked
// .approx-sheet-aside; by id, or a Leaflet control by its first class),
// any of it still shown (asideShown), the Map Controls panel's, its
// gear's and the zoom buttons' visibility, and the "Cluster markers"
// option (a tap that landed on the panel toggled it).
function chromeState(page) {
  return page.evaluate(() => {
    const vis = (sel) => { const e = document.querySelector(sel); return e ? getComputedStyle(e).visibility : null; };
    const marked = [...document.querySelectorAll('#map-wrap .approx-sheet-aside')];
    const name = (e) => e.id || e.className.split(/\s+/)[0];
    return { aside: marked.map(name).sort(), asideShown: marked.filter(e => getComputedStyle(e).visibility !== 'hidden').map(name),
      panel: vis('#mapControls'), gear: vis('#mapControlsToggle'), zoom: vis('#leaflet-map .leaflet-control-zoom'),
      clusters: document.getElementById('mcClusters').checked };
  });
}
function assertChromeBack(st, clusters, tag) {
  assert.deepEqual(st, { aside: [], asideShown: [], panel: 'visible', gear: 'visible', zoom: 'visible', clusters },
    tag + ': the map controls did not come back unchanged');
}
// The open Map Controls panel and its gear step aside together (PR#1272
// review N2: a gear left out would stay over the sheet).
const PANEL_ASIDE = ['mapControls', 'mapControlsToggle'];
// While a sheet is docked: what stepped aside is want.aside, all of it is
// hidden, and each other key of want (panel, gear, zoom) is as given.
function assertChromeDocked(st, want, tag) {
  assert.deepEqual(st.asideShown, [], tag + ': chrome marked aside is still shown');
  for (const k of Object.keys(want)) assert.deepEqual(st[k], want[k], tag + ': the chrome while the sheet is docked (' + k + ') ' + JSON.stringify(st));
}

// #1271 (review N2, N1): a mouse, no touch. The chrome steps aside only
// where the docked sheet overlaps it, on any pointer. In a short window
// (900x400) the side sheet lies under the open Map Controls panel: the
// panel and its gear step aside, the zoom buttons (left, clear of the
// sheet) stay (PR#1272 review I2), and a real click on the x closes the
// sheet. At 1280x800 the centred sheet clears it, and all of it stays.
// With `then`, the window is resized with the sheet open, and the sheet
// is checked again for the new size (so a stale mark is caught).
async function mouseCase(page, base, vp, mode, aside, then) {
  const tag = 'mouse ' + vp.width + 'x' + vp.height;
  await mapReady(page, base);
  await page.waitForTimeout(500);
  const before = await chromeState(page);
  assert.equal(before.panel, 'visible', tag + ': the Map Controls panel does not start open');
  page._stage = 'open';
  await openAarhus(page, false);
  await waitShapes(page, 3);
  let g = await overlayGeometry(page);
  assertSheetClear(g, tag, mode);
  assertChromeDocked(await chromeState(page), aside ? { aside: PANEL_ASIDE, panel: 'hidden', gear: 'hidden', zoom: 'visible', clusters: before.clusters }
    : { aside: [], panel: 'visible', gear: 'visible', zoom: 'visible', clusters: before.clusters }, tag);
  if (then) {
    page._stage = 'resize';
    await page.setViewportSize(then.vp);
    await settled(page, async () => {
      g = await overlayGeometry(page);
      assertSheetClear(g, tag + ' -> ' + then.vp.width + 'x' + then.vp.height, then.mode);
      assertChromeDocked(await chromeState(page), then.aside ? { aside: PANEL_ASIDE, panel: 'hidden', gear: 'hidden' }
        : { aside: [], panel: 'visible', gear: 'visible' }, tag + ' -> ' + then.vp.width + 'x' + then.vp.height);
    });
  }
  // A real click at the x's centre (page.click would wait for a covered x).
  page._stage = 'close';
  await settleTaps(page);
  const c = centreOf(g.close);
  await page.mouse.click(c.x, c.y);
  await page.waitForFunction(() => !document.querySelector('.leaflet-popup'), null, { timeout: 5000 });
  await waitShapes(page, 0);
  assertChromeBack(await chromeState(page), before.clusters, tag);
  assert.deepEqual(page._errors || [], [], 'page errors: ' + (page._errors || []).join(' | '));
}

// PR#1272 review N1: the sheet's box is taken to page px by the map
// container's offset (the map starts under the top bar), as the chrome's
// boxes are. Two probes in the chrome's selector (.map-reach-toggle),
// placed by the docked sheet at 1280x800 (which clears the real chrome):
// one 8 px above its top edge, one over its bottom strip. A resize lays
// the sheet out again (it moves down 4 px): only the probe over it steps
// aside. Measured without the offset, the sheet would sit a top bar
// higher, and the marks would be the other way round.
async function offsetCase(page, base) {
  const tag = 'offset';
  await mapReady(page, base);
  await page.waitForTimeout(500);
  page._stage = 'open';
  await openAarhus(page, false);
  await waitShapes(page, 3);
  const g = await overlayGeometry(page);
  assertSheetClear(g, tag, 'centre');
  const before = await chromeState(page);
  assertChromeDocked(before, { aside: [] }, tag);
  assert.ok(g.map.top >= 30, 'the map does not start under the top bar: ' + JSON.stringify(g.map));
  page._stage = 'probe';
  await page.evaluate((p) => {
    const wrap = document.getElementById('map-wrap');
    for (const [id, top, bottom] of [['probeAbove', p.top - 20, p.top - 8], ['probeOver', p.bottom - 24, p.bottom - 12]]) {
      const e = document.createElement('div');
      e.id = id;
      e.className = 'map-reach-toggle';
      e.style.cssText = 'position:fixed;display:block;right:auto;left:' + (p.left + 20) + 'px;top:' + top + 'px;width:40px;height:' + (bottom - top) + 'px';
      wrap.appendChild(e);
    }
  }, g.popup);
  await page.setViewportSize({ width: 1280, height: 796 });
  let h;
  await settled(page, async () => {
    h = await overlayGeometry(page);
    assert.ok(h.docked && h.popup.bottom < g.popup.bottom, 'the sheet was not laid out again: ' + JSON.stringify(h.popup));
    assertChromeDocked(await chromeState(page), { aside: ['probeOver'], panel: 'visible', gear: 'visible', zoom: 'visible' }, tag);
  });
  page._stage = 'close';
  await settleTaps(page);
  const c = centreOf(h.close);
  await page.mouse.click(c.x, c.y);
  await page.waitForFunction(() => !document.querySelector('.leaflet-popup'), null, { timeout: 5000 });
  await waitShapes(page, 0);
  assertChromeBack(await chromeState(page), before.clusters, tag);
  assert.deepEqual(page._errors || [], [], 'page errors: ' + (page._errors || []).join(' | '));
}

// A docked sheet when the phone turns (review N1, the review's repro):
// opened by real taps at `from`, the viewport turned to `to`, the sheet is
// laid out for the new map: no sheet off the screen, the x on it, nothing
// drawn under it, no second request. Then, with `shrink`, the map's box
// alone gets shorter (no window resize, so Leaflet does not see it) and
// only an orientationchange is dispatched: the sheet follows the new
// bottom. With `short`, the viewport then gets so short that the side
// sheet is taller than the map leaves: its content is capped and scrolls,
// the sheet stays on the map above the credit, the x on it. A real tap on
// the x clears everything.
async function rotateCase(page, base, theme, from, to, shrink, short) {
  const tag = (vp, m) => vp.width + 'x' + vp.height + ' ' + m;
  await openViaClusters(page, base);
  const clusters = (await chromeState(page)).clusters;
  assertSheetClear(await overlayGeometry(page), tag(from.vp, from.mode), from.mode);
  await shot(page, 'turn-' + from.vp.width + 'x' + from.vp.height + '-' + theme);

  page._stage = 'turn';
  await page.setViewportSize(to.vp);
  await settled(page, async () => assertSheetClear(await overlayGeometry(page), tag(to.vp, to.mode), to.mode));
  assert.equal(page._nbReqs.length, 1, 'a turn makes no request');
  await shot(page, 'turn-' + from.vp.width + 'x' + from.vp.height + '-to-' + to.vp.width + 'x' + to.vp.height + '-' + theme);

  if (shrink) {
    page._stage = 'orientationchange';
    const before = await overlayGeometry(page);
    await page.evaluate(px => {
      const el = document.getElementById('leaflet-map');
      el.style.setProperty('height', (el.getBoundingClientRect().height - px) + 'px', 'important');
      el.style.setProperty('bottom', 'auto', 'important');
    }, shrink);
    await page.waitForTimeout(400);
    assert.ok((await overlayGeometry(page)).map.bottom <= before.map.bottom - shrink + 1, 'the map box did not shrink');
    await page.evaluate(() => window.dispatchEvent(new Event('orientationchange')));
    await settled(page, async () => assertSheetClear(await overlayGeometry(page), tag(to.vp, 'orientationchange'), to.mode));
  }

  if (short) {
    page._stage = 'short';
    await page.setViewportSize(short);
    await settled(page, async () => {
      const g = await overlayGeometry(page), j = JSON.stringify, t = tag(short, 'side, capped');
      assert.ok(g.docked && boxInside(g.popup, g.map), t + ': sheet off the map ' + j(g.popup) + ' map ' + j(g.map));
      assert.ok(Math.abs(g.map.right - g.popup.right - 8) <= 2, t + ': sheet not at the right edge ' + j(g.popup));
      assert.ok(g.popup.bottom <= g.attr.top, t + ': the sheet covers the map credit ' + j(g.popup));
      assert.ok(g.close && boxInside(g.close, g.map), t + ': the x is off the map ' + j(g.close));
      assert.ok(await page.$('.leaflet-popup.obs-approx-sheet .leaflet-popup-content.leaflet-popup-scrolled'), t + ': the content is not capped to scroll');
    });
    await shot(page, 'turn-short-' + short.width + 'x' + short.height + '-' + theme);
  }

  page._stage = 'close';
  await closePopup(page, true);
  await waitShapes(page, 0);
  assert.deepEqual(await aarhusPopupOptions(page), PLAIN, 'the popup kept its sheet options');
  // #1271: the tap landed on the x, not on the Map Controls panel (it
  // toggled no option), and the chrome is back.
  assertChromeBack(await chromeState(page), clusters, 'turn');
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
  assertSheetClear(await overlayGeometry(page), label, touch ? 'full' : 'centre');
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
    // 640x360 and 740x360: landscape phones, a side sheet. At 740x360
    // #1256 caps a marker popup's height on open (PR#1264), and the Map
    // Controls panel starts open (wider than a phone's 640 px) and lay over
    // the sheet's x (#1271): it is closed by a real tap there too.
    // There the panel and its gear step aside, and the zoom buttons stay
    // (PR#1272 review I2, N2). On the narrower phones the sheet overlaps
    // none of the chrome (#982 hides it while a popup is open).
    for (const [theme, viewport, mode, chrome] of [['light', { width: 375, height: 560 }, 'full', { aside: [] }], ['dark', { width: 360, height: 640 }, 'full', { aside: [] }],
      ['dark', { width: 640, height: 360 }, 'side', { aside: [] }],
      ['light', { width: 740, height: 360 }, 'side', { aside: PANEL_ASIDE, panel: 'hidden', gear: 'hidden', zoom: 'visible' }]]) {
      const label = 'phone-' + viewport.width + 'x' + viewport.height;
      await step(label + ' ' + theme + ': clustering on, Home -> Map tab -> cluster taps -> marker; the sheet clears the overlay, a tap on its x closes it', async () => {
        const page = await newPage(browser, theme, viewport, true, true);
        try { await clusterPathCase(page, srv.base, theme, label, mode, chrome); }
        catch (e) {
          const sc = await page.evaluate(() => { const m = window.__mc_map; return m && { c: m.getCenter(), z: m.getZoom(), hash: location.hash }; }).catch(() => null);
          e.message = '[stage: ' + page._stage + ', map ' + JSON.stringify(sc) + '] ' + e.message;
          throw e;
        }
        finally { await page.context().close(); }
      });
    }
    // A docked sheet when the phone turns (review N1, N2): the review's
    // repro, landscape to portrait, and back the other way. From 740x360
    // the Map Controls panel is open, and after the turn to portrait it
    // lay over the whole bottom sheet (#1271, PR#1272 review F1).
    for (const [theme, from, to, shrink, short] of [
      ['light', { vp: { width: 640, height: 360 }, mode: 'side' }, { vp: { width: 360, height: 640 }, mode: 'full' }, 60, null],
      ['light', { vp: { width: 740, height: 360 }, mode: 'side' }, { vp: { width: 360, height: 740 }, mode: 'full' }, 0, null],
      ['dark', { vp: { width: 375, height: 560 }, mode: 'full' }, { vp: { width: 560, height: 375 }, mode: 'side' }, 0, { width: 560, height: 280 }],
    ]) {
      const label = from.vp.width + 'x' + from.vp.height + ' -> ' + to.vp.width + 'x' + to.vp.height;
      await step('turn ' + label + ' ' + theme + ': the docked sheet is laid out again (' + from.mode + ' -> ' + to.mode + '), the x on screen', async () => {
        const page = await newPage(browser, theme, from.vp, true, true);
        try { await rotateCase(page, srv.base, theme, from, to, shrink, short); }
        catch (e) {
          const sc = await page.evaluate(() => { const m = window.__mc_map; return m && { c: m.getCenter(), z: m.getZoom(), size: m.getSize(), hash: location.hash }; }).catch(() => null);
          e.message = '[stage: ' + page._stage + ', map ' + JSON.stringify(sc) + '] ' + e.message;
          throw e;
        }
        finally { await page.context().close(); }
      });
    }
    // #1271 (PR#1272 review N2, N1): a mouse; the chrome steps aside by
    // the overlap, not by the pointer. 900x400 is turned to 1280x800 with
    // the sheet open: it docks centred, clear of the chrome, which is back.
    for (const [theme, vp, mode, aside, then] of [
      ['light', { width: 900, height: 400 }, 'side', true, null],
      ['dark', { width: 900, height: 400 }, 'side', true, { vp: { width: 1280, height: 800 }, mode: 'centre', aside: false }],
      ['light', { width: 1280, height: 800 }, 'centre', false, null],
    ]) {
      const label = 'mouse ' + vp.width + 'x' + vp.height + (then ? ' -> ' + then.vp.width + 'x' + then.vp.height : '');
      await step(label + ' ' + theme + ': the chrome steps aside only where the sheet overlaps it, a click on the x closes it', async () => {
        const page = await newPage(browser, theme, vp, false, false);
        try { await mouseCase(page, srv.base, vp, mode, aside, then); }
        catch (e) {
          const sc = await page.evaluate(() => { const m = window.__mc_map; return m && { c: m.getCenter(), z: m.getZoom(), size: m.getSize(), hash: location.hash }; }).catch(() => null);
          e.message = '[stage: ' + page._stage + ', map ' + JSON.stringify(sc) + '] ' + e.message;
          throw e;
        }
        finally { await page.context().close(); }
      });
    }
    await step('mouse 1280x800 light: the sheet is measured below the top bar, as the chrome is', async () => {
      const page = await newPage(browser, 'light', { width: 1280, height: 800 }, false, false);
      try { await offsetCase(page, srv.base); }
      catch (e) { e.message = '[stage: ' + page._stage + '] ' + e.message; throw e; }
      finally { await page.context().close(); }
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
