#!/usr/bin/env node
/**
 * E2E (#1122 M2): observers without GPS, placed by the server at their
 * postnummer, on the Observers page and the Map. Real Go server, unmocked.
 *
 * The suite starts its own server (CORESCOPE_SERVER_BIN) on a migrated copy
 * of test-fixtures/e2e-fixture.db (or E2E_FIXTURE_DB) seeded with
 * test-fixtures/seed-1122-observer-postnummer.sql: one observer placed in
 * 8000 Aarhus C from 2 neighbours (its name carries markup), one in 5000
 * Odense C from 1 neighbour, and (#1122 M3) one with the IATA code BLL in
 * 7100 Vejle from 1 neighbour: a known region code no longer keeps an
 * observer off the placement. A CPH-coded observer with no neighbour is not
 * placed (nothing to place it by). The fixture's own observers (US IATA
 * codes) have no Danish neighbours, so they are not placed. One #wardriving
 * message is heard by the BLL and the CPH observer. Ports from
 * E2E_PORT_BASE (default 13900).
 *
 * Asserts, in light and dark:
 *   1. Desktop 1440x900, Observers: each placed row has a dashed "≈ <code>
 *      <town>" chip in the Position cell (#1182; the Name cell before) with the title "estimated from N
 *      neighbours" (1 neighbour singular), exactly one per row; no other row
 *      has one; the name's
 *      markup is text (no <img>, no script ran); no coordinates on the page;
 *      the chip's border is dashed in --mc-role-observer.
 *   2. Desktop Map: two approximate markers (dashed, see-through dot and the
 *      label, both dashed), at the server's approxLat/approxLon; a click
 *      opens the popup with the code, "from 2 neighbours" and no
 *      coordinates; the real fixture observers are drawn as before.
 *   4. Path profile tool (dhm block given in the browser only, profile
 *      endpoint stubbed): with the picker armed, a click (desktop) or a real
 *      tap (phone) on an approximate marker picks no endpoint and sends no
 *      /api/terrain/profile request; on desktop an end dragged onto the
 *      marker does not snap to it (the drop stays a free point).
 *   5. (#1122 M3) Analytics → Wardriving, desktop and phone: the BLL
 *      observer's Location is the "≈ 7100 Vejle" chip (DOM-built, title
 *      "estimated from 1 neighbour"), with no coordinates and no IATA
 *      badge; the CPH observer falls back to its IATA centroid and badge.
 *      On the phone (touch) "Estimated from 1 neighbour (no GPS)" is
 *      visible text under the chip, in --text-muted, wrapped inside its
 *      cell (not clipped), with no sideways scroll; on desktop it stays hidden (the title has it).
 *   3. Phone 375x560 with touch, cold start on Observers: a real tap on the
 *      Odense row opens the slide-over, which says "≈ 5000 Odense C" and
 *      "Estimated from 1 neighbour (no GPS)"; no sideways scroll. A real tap
 *      on "Open full detail" closes the slide-over and opens the full page,
 *      which shows the same Position card (#1182; Location before), uncovered. On the Map a real tap on the Aarhus marker opens its
 *      popup.
 *   6. Full detail page #/observers/<id> (desktop, light and dark): a placed
 *      observer has a Position card (#1182) with the chip and "Estimated from N
 *      neighbours (no GPS)", its name markup as text and no coordinates; a
 *      fixture observer (not placed) has no chip in its Position card. (#1122 M3) The
 *      BLL observer's page shows Region BLL and "≈ 7100 Vejle"; the CPH
 *      observer's shows Region CPH and None in its Position card.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-issue-1122-observer-approx-e2e.js
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { tapWhenSettled } = require('./tests/e2e-tap');
const { requiredFile, stop, startServer } = require('./tests/e2e-1055-live');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const AAR = '1122a10000000000000000000000000000000000000000000000000000000001';
const ODE = '1122a20000000000000000000000000000000000000000000000000000000002';
const BLL = '1122a30000000000000000000000000000000000000000000000000000000003';
const CPH = '1122a40000000000000000000000000000000000000000000000000000000004';
const SEED = 'test-fixtures/seed-1122-observer-postnummer.sql';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.error('  ❌ ' + name + ': ' + (e && e.stack || e)); }
}

async function newPage(browser, theme, viewport, touch, profile) {
  const context = await browser.newContext({ viewport, hasTouch: !!touch, isMobile: !!touch, serviceWorkers: 'block' });
  await context.addInitScript(t => {
    localStorage.setItem('meshcore-theme', t);
    localStorage.setItem('meshcore-map-clustering', 'false');
    ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
      .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
  }, theme);
  const profileReqs = [];
  if (profile) await stubProfileTool(context, profileReqs);
  const page = await context.newPage();
  page._profileReqs = profileReqs;
  page.on('pageerror', e => { page._errors = (page._errors || []).concat(String(e)); });
  return page;
}

// The Path profile tool, as in test-issue-681-profile-tool-e2e.js: the
// server here has no DHM config, so the browser is given the `dhm` block
// and /api/terrain/profile is answered with a small synthetic profile
// (every request recorded). Hillshade tiles are stubbed; nothing leaves
// localhost.
const PROFILE_PATH = '/api/terrain/profile';
const DHM_BLOCK = {
  enabled: true, url: '/api/map/dhm/wms', layer: 'dhm_terraen_skyggekort',
  minZoom: 7, maxZoom: 19, profile: true,
  bounds: [[54.4265, 7.99125], [57.778, 15.5995]],
  attribution: 'Indeholder data fra Klimadatastyrelsen, Danmarks Højdemodel, CC BY 4.0',
};
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4ceIEAAS0AlkWLoFAAAAAAElFTkSuQmCC', 'base64');

function stubProfile(q) {
  const end = (p) => {
    const [lat, lon] = String(p || '').split(',').map(Number);
    return { lat: lat || 56, lon: lon || 10, kind: 'point', groundM: 40, antennaM: 2, antennaSource: 'point-default', assumed: true };
  };
  const D = 3000, samples = [];
  for (let i = 0; i < 60; i++) { const d = Math.round(D * i / 59); samples.push({ d, dtm: 30 + 5 * Math.sin(d / 500), dsm: 35 + 5 * Math.sin(d / 500) }); }
  return {
    a: end(q.get('a')), b: end(q.get('b')), distanceM: D, stepM: 11.7, sampleCount: 257, model: 'both',
    coverage: { state: 'full', pct: 100, firstGapM: null }, samples,
    physics: { freqMHz: 869.618, freqSource: 'firmware', lambdaM: 0.34474, k: 1.3333333333333333, kSource: 'default', f1MaxM: 16 },
    verdict: { state: 'clear', model: 'dtm', criterion: 0.6, worstClearanceM: 20, worstAtM: 1500, worstF1Fraction: 1.4,
      surface: { state: 'clear', worstClearanceM: 15, worstAtM: 1500, worstF1Fraction: 1.0 } },
    attribution: DHM_BLOCK.attribution,
  };
}

async function stubProfileTool(context, reqs) {
  await context.route(url => new URL(url).pathname === '/api/config/client', async (route) => {
    const response = await route.fetch();
    const config = await response.json();
    config.dhm = DHM_BLOCK;
    await route.fulfill({ response, json: config });
  });
  await context.route(url => new URL(url).pathname === PROFILE_PATH, async (route) => {
    const u = new URL(route.request().url());
    reqs.push(u);
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(stubProfile(u.searchParams)) });
  });
  await context.route(url => new URL(url).pathname === '/api/map/dhm/wms', route =>
    route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1X1 }));
}

async function shot(page, name) {
  if (!SHOTS) return;
  await page.waitForTimeout(500); // let popup / slide-over animations finish
  await page.screenshot({ path: path.join(SHOTS, '1122-' + name + '.png') });
}

// #1122: the full detail page's card for a placed observer. Since #1182 it
// is the Position card, shown for every observer (GPS / ≈ / None); a placed
// observer's card holds the chip.
const DETAIL_LOC = '[data-testid="obs-detail-position"]';

async function detailLocation(page, code, town, nb) {
  await page.waitForSelector(DETAIL_LOC, { timeout: 15000 });
  const c = await page.$eval(DETAIL_LOC, e => ({
    label: e.querySelector('.stat-label').textContent,
    chip: e.querySelector('.obs-approx-badge').firstChild.textContent,
    // #1197 M2: with the neighbour list served, its summary replaces the
    // note; a withheld list keeps the note.
    note: (e.querySelector('.obs-placement-summary') || e.querySelector('.obs-approx-note')).textContent,
    list: !!e.querySelector('.obs-placement-summary'),
    n: document.querySelectorAll('[data-testid="obs-detail-position"]').length,
    inGrid: !!e.closest('.obs-info-grid'),
    afterRegion: !!e.previousElementSibling && e.previousElementSibling.matches('[data-obs-card="region"]'),
    vis: e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().height > 0,
    text: e.innerText,
  }));
  assert.equal(c.label, 'Position');
  assert.equal(c.chip, '≈ ' + code + ' ' + town);
  if (c.list) assert.match(c.note, new RegExp('^Estimated from ' + nb + '( · spread \\d+\\.\\d km)?$'));
  else assert.equal(c.note, 'Estimated from ' + nb + ' (no GPS)');
  assert.equal(c.n, 1, 'one Position card');
  assert.ok(c.inGrid, 'Position card sits among the observer facts');
  assert.ok(c.afterRegion, 'Position card sits right after Region');
  assert.ok(c.vis, 'Position card not visible');
  assert.ok(!/\d+\.\d{4,}/.test(c.text), 'coordinates in the Position card: ' + c.text);
}

async function detailDesktop(page, base, theme) {
  await page.goto(base + '/#/observers/' + AAR);
  await detailLocation(page, '8000', 'Aarhus C', '2 neighbours');
  const xss = await page.evaluate(() => ({ ran: window.__xss1122 === 1, img: !!document.querySelector('#obsDetailContent img, #obsTitle img'), title: (document.getElementById('obsTitle') || {}).textContent || '' }));
  assert.equal(xss.ran, false, 'markup in the name ran');
  assert.equal(xss.img, false, 'markup in the name became an element');
  assert.ok(xss.title.includes('<img src=x'), 'name kept as text: ' + xss.title);
  await shot(page, 'detail-desktop-' + theme);
  // A fixture observer (IATA fix, not placed) gets no chip: its Position
  // card says GPS or None (#1182).
  const other = (await (await fetch(base + '/api/observers')).json()).observers.find(o => o.positionSource !== 'postnummer');
  assert.ok(other, 'no unplaced observer in the fixture');
  await page.goto(base + '/#/observers/' + encodeURIComponent(other.id));
  await page.waitForSelector('#obsDetailContent .obs-info-grid', { timeout: 15000 });
  await page.waitForTimeout(300);
  assert.equal(await page.$eval(DETAIL_LOC + ' .obs-position', e => e.getAttribute('data-position')), other.hasPosition ? 'gps' : 'none', 'Position card on an unplaced observer');
  assert.equal(await page.$$eval('#obsDetailContent .obs-approx-badge', l => l.length), 0, 'chip on an unplaced observer');
}

// #1122 M3: the BLL observer (IATA code and a neighbour) is placed, so its
// full page shows Region BLL and the chip; the CPH one (no neighbour) keeps
// its region and its Position card says None (#1182).
async function detailIata(page, base) {
  await page.goto(base + '/#/observers/' + BLL);
  await detailLocation(page, '7100', 'Vejle', '1 neighbour');
  assert.equal(await page.$eval('[data-obs-card="region"] .badge-region', b => b.textContent), 'BLL');
  await page.goto(base + '/#/observers/' + CPH);
  await page.waitForSelector('#obsDetailContent .obs-info-grid', { timeout: 15000 });
  await page.waitForTimeout(300);
  assert.equal(await page.$eval('[data-obs-card="region"] .badge-region', b => b.textContent), 'CPH');
  assert.equal(await page.$eval(DETAIL_LOC + ' .obs-position', e => e.getAttribute('data-position')), 'none', 'Position card on the CPH observer');
  assert.equal(await page.$$eval('#obsDetailContent .obs-approx-badge', l => l.length), 0, 'chip on the CPH observer');
}

const rowSel = (id) => '#obsTable tbody tr[data-observer-id="' + id + '"]';

async function observersDesktop(page, base, api, theme) {
  await page.goto(base + '/#/observers');
  await page.waitForSelector(rowSel(AAR) + ' .obs-approx-badge', { timeout: 20000 });
  assert.equal(await page.evaluate(() => document.documentElement.getAttribute('data-theme')), theme);
  const chips = await page.$$eval('#obsTable tbody tr', rows => rows.map(r => {
    const b = r.querySelector('.obs-approx-badge');
    return b && { id: r.getAttribute('data-observer-id'), text: b.firstChild.textContent, title: b.getAttribute('title'),
      n: r.querySelectorAll('.obs-approx-badge').length, cell: b.closest('td').getAttribute('data-testid') };
  }).filter(Boolean));
  // Exactly one chip per placed row (a second decoration pass must not add
  // another).
  assert.deepEqual(chips.sort((a, b) => a.id < b.id ? -1 : 1), [
    { id: AAR, text: '≈ 8000 Aarhus C', title: 'Approximate position: estimated from 2 neighbours', n: 1, cell: 'obs-cell-position' },
    { id: ODE, text: '≈ 5000 Odense C', title: 'Approximate position: estimated from 1 neighbour', n: 1, cell: 'obs-cell-position' },
    { id: BLL, text: '≈ 7100 Vejle', title: 'Approximate position: estimated from 1 neighbour', n: 1, cell: 'obs-cell-position' },
  ]);
  // #1122 M3: the IATA-coded observer keeps its region badge next to the chip.
  assert.equal(await page.$eval(rowSel(BLL) + ' .badge-region', b => b.textContent), 'BLL');
  const xss = await page.evaluate(id => ({
    ran: window.__xss1122 === 1,
    img: !!document.querySelector('#obsTable tr[data-observer-id="' + id + '"] img'),
    name: document.querySelector('#obsTable tr[data-observer-id="' + id + '"] [data-testid="obs-cell-name"]').textContent,
  }), AAR);
  assert.equal(xss.ran, false, 'markup in the name ran');
  assert.equal(xss.img, false, 'markup in the name became an element');
  assert.ok(xss.name.includes('<img src=x'), 'name kept as text: ' + xss.name);
  const text = await page.evaluate(() => document.body.innerText);
  for (const o of api) {
    assert.ok(!text.includes(String(o.approxLat).slice(0, 6)) && !text.includes(String(o.approxLon).slice(0, 6)), 'coordinates shown');
  }
  const style = await page.$eval(rowSel(ODE) + ' .obs-approx-badge', b => {
    const cs = getComputedStyle(b);
    const probe = document.createElement('span');
    probe.style.color = 'var(--mc-role-observer)';
    document.body.appendChild(probe);
    const want = getComputedStyle(probe).color;
    probe.remove();
    return { style: cs.borderTopStyle, color: cs.borderTopColor, want };
  });
  assert.equal(style.style, 'dashed');
  assert.equal(style.color, style.want);
  await shot(page, 'observers-desktop-' + theme);
}

async function mapReady(page, base) {
  await page.goto(base + '/#/map');
  await page.waitForFunction(() => document.querySelectorAll('.obs-approx-marker').length === 3 && window.__mc_map, null, { timeout: 20000 });
}

async function mapDesktop(page, base, api, theme) {
  await mapReady(page, base);
  const markers = await page.evaluate(() => {
    const out = [], want = cssColor('var(--mc-role-observer)');
    window.__mc_map.eachLayer(l => {
      const el = l.getElement && l.getElement();
      const m = el && el.querySelector && el.querySelector('.obs-approx-marker');
      if (!m) return;
      const lab = m.querySelector('.obs-approx-label'), lcs = getComputedStyle(lab);
      out.push({ label: lab.textContent, title: m.getAttribute('title'), lat: l.getLatLng().lat, lon: l.getLatLng().lng,
        dot: getComputedStyle(m.querySelector('.obs-approx-dot')).borderTopStyle, opacity: Number(getComputedStyle(m.querySelector('.obs-approx-dot')).opacity),
        pill: ['Top', 'Right', 'Bottom', 'Left'].map(s => lcs['border' + s + 'Style']), pillColor: lcs.borderTopColor, want });
    });
    return out.sort((a, b) => a.label < b.label ? -1 : 1);
    function cssColor(v) {
      const probe = document.createElement('span');
      probe.style.color = v;
      document.body.appendChild(probe);
      const c = getComputedStyle(probe).color;
      probe.remove();
      return c;
    }
  });
  const want = api.map(o => ({ label: '≈ ' + o.approxPostnummer.code + ' ' + o.approxPostnummer.name, lat: o.approxLat, lon: o.approxLon })).sort((a, b) => a.label < b.label ? -1 : 1);
  assert.equal(markers.length, 3);
  for (let i = 0; i < 3; i++) {
    assert.equal(markers[i].label, want[i].label);
    assert.equal(markers[i].dot, 'dashed');
    // The label pill is dashed too, all round, in the observer colour.
    assert.deepEqual(markers[i].pill, ['dashed', 'dashed', 'dashed', 'dashed'], markers[i].label + ' pill');
    assert.equal(markers[i].pillColor, markers[i].want, markers[i].label + ' pill colour');
    assert.ok(markers[i].opacity < 1, 'dot must be see-through');
  }
  assert.deepEqual(markers.map(m => m.label + ' | ' + m.title), [
    '≈ 5000 Odense C | Approximate position: estimated from 1 neighbour',
    '≈ 7100 Vejle | Approximate position: estimated from 1 neighbour',
    '≈ 8000 Aarhus C | Approximate position: estimated from 2 neighbours',
  ]);
  // At street zoom nothing overlaps, so (no deconfliction offset) each
  // marker sits on the server's approxLat/approxLon (within the ~1 m a
  // zoom repositioning's pixel rounding moves it).
  for (const w of want) {
    await page.evaluate(p => window.__mc_map.setView([p.lat, p.lon], 15, { animate: false }), w);
    await page.waitForTimeout(400);
    const at = await page.evaluate(label => {
      let got = null;
      window.__mc_map.eachLayer(l => {
        const el = l.getElement && l.getElement();
        const m = el && el.querySelector && el.querySelector('.obs-approx-marker');
        if (m && m.textContent === label) got = l.getLatLng();
      });
      return got && { lat: got.lat, lon: got.lng };
    }, w.label);
    assert.ok(at && Math.abs(at.lat - w.lat) < 1e-4 && Math.abs(at.lon - w.lon) < 1e-4, w.label + ' at ' + JSON.stringify(at) + ', want ' + w.lat + ',' + w.lon);
  }
  // The fixture's real observers still have their own markers.
  const realObs = await page.evaluate(() => document.querySelectorAll('.leaflet-marker-icon.meshcore-marker:not(.obs-approx-icon)').length);
  assert.ok(realObs > 0, 'real markers gone');
  // Popup: zoom to Aarhus so nothing covers the marker, then click it.
  const aar = api.find(o => o.id === AAR);
  await page.evaluate(p => window.__mc_map.setView([p.lat, p.lon], 14, { animate: false }), { lat: aar.approxLat, lon: aar.approxLon });
  await page.waitForTimeout(300);
  const box = await page.evaluate(() => {
    const m = [...document.querySelectorAll('.obs-approx-marker')].find(e => e.textContent.includes('8000'));
    const r = m.querySelector('.obs-approx-dot').getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  await page.mouse.click(box.x, box.y);
  await checkPopup(page);
  await shot(page, 'map-desktop-' + theme);
}

async function checkPopup(page) {
  await page.waitForSelector('.leaflet-popup .obs-approx-popup', { timeout: 5000 });
  const p = await page.$eval('.leaflet-popup .obs-approx-popup', e => ({ text: e.textContent, img: !!e.querySelector('img'), href: e.querySelector('a').getAttribute('href') }));
  assert.ok(p.text.includes('≈ 8000 Aarhus C'), p.text);
  assert.ok(p.text.includes('from 2 neighbours'), p.text);
  assert.ok(p.text.includes('<img src=x'), 'name as text');
  assert.ok(!p.img, 'no element from the name');
  assert.ok(!/\d+\.\d{4,}/.test(p.text), 'no coordinates: ' + p.text);
  assert.equal(p.href, '#/observers/' + AAR);
  assert.equal(await page.evaluate(() => window.__xss1122 === 1), false);
}

async function phone(page, base, api, theme) {
  await page.goto(base + '/#/observers');
  // #1182: the chip lives in the Position column, which TableResponsive
  // hides at 375 px; the phone shows it in the slide-over's Position row.
  await page.waitForSelector(rowSel(ODE) + ' .obs-approx-badge', { state: 'attached', timeout: 20000 });
  // Centre the row first and let the (smooth) scroll finish, so the tap
  // helper's own scrollIntoView is a no-op.
  await page.$eval(rowSel(ODE), r => r.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(600);
  await tapWhenSettled(page, rowSel(ODE) + ' [data-testid="obs-cell-name"]', { minHeight: 20 });
  await page.waitForSelector('[data-testid="obs-position-detail"] .obs-approx-badge', { timeout: 5000 });
  const loc = await page.$eval('[data-testid="obs-position-detail"]', e => e.innerText);
  assert.ok(loc.includes('≈ 5000 Odense C'), loc);
  assert.ok(loc.includes('Estimated from 1 neighbour (no GPS)'), loc);
  assert.ok(!/\d+\.\d{4,}/.test(loc), 'coordinates in the slide-over');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 1, 'sideways scroll ' + overflow);
  await shot(page, 'observers-phone-' + theme);

  // The full page, by a real tap on the slide-over's link.
  await tapWhenSettled(page, 'a.btn-primary[href="#/observers/' + ODE + '"]', { minHeight: 20 });
  await page.waitForFunction(id => location.hash === '#/observers/' + id, ODE, { timeout: 5000 });
  await detailLocation(page, '5000', 'Odense C', '1 neighbour');
  // The slide-over closed, so the card is what the phone shows, not covered.
  await page.waitForFunction(() => !window.SlideOver.isOpen(), null, { timeout: 5000 });
  await page.$eval(DETAIL_LOC, e => e.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(400);
  const onTop = await page.$eval(DETAIL_LOC, e => {
    const r = e.getBoundingClientRect();
    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return !!hit && e.contains(hit);
  });
  assert.ok(onTop, 'Position card is covered');
  // The card fits the phone (the page header's "Compare with" picker
  // overflows on every observer's detail page already; not this card).
  const fit = await page.$eval(DETAIL_LOC, e => ({ right: e.getBoundingClientRect().right, w: document.documentElement.clientWidth, sw: e.scrollWidth, cw: e.clientWidth }));
  assert.ok(fit.right <= fit.w + 1 && fit.sw <= fit.cw + 1, 'Location card overflows the phone: ' + JSON.stringify(fit));
  await shot(page, 'detail-phone-' + theme);

  await mapReady(page, base);
  const aar = api.find(o => o.id === AAR);
  await page.evaluate(p => window.__mc_map.setView([p.lat, p.lon], 14, { animate: false }), { lat: aar.approxLat, lon: aar.approxLon });
  await page.waitForTimeout(300);
  await tapWhenSettled(page, '.obs-approx-marker:has-text("8000") .obs-approx-dot', { minHeight: 12 });
  await checkPopup(page);
  const mapOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(mapOverflow <= 1, 'sideways scroll on the map ' + mapOverflow);
  await shot(page, 'map-phone-' + theme);
}

// Sideways scroll of the page, read once the layout has settled. When the
// Analytics page renders, the Wardriving Sessions table
// (#wardrivingSessions > table, 559 px, 8 columns) lays out at full width for
// ONE frame (about 7-13 ms), which makes the page 196 px wider than the phone
// before it is narrowed again. The tab strip is not the cause: it is already a
// clipped overflow-x scroller on that frame. A read straight after
// waitForSelector can land on that frame, so it is a coin flip. Wait (up to
// 3 s) for the overflow to reach 0, then re-read after two animation frames. A
// page that really overflows never reaches 0, so the last reading is returned
// and the caller's assertion still fails.
async function settledOverflow(page) {
  await page.waitForFunction(() => document.documentElement.scrollWidth - document.documentElement.clientWidth <= 0, null, { timeout: 3000, polling: 'raf' }).catch(() => {});
  return page.evaluate(() => new Promise(res => requestAnimationFrame(() => requestAnimationFrame(() =>
    res(document.documentElement.scrollWidth - document.documentElement.clientWidth)))));
}

// #1122 M3: Analytics → Wardriving, Coverage by Observer.
async function wardriving(page, base, theme, phoneView) {
  await page.goto(base + '/#/analytics?tab=wardriving');
  await page.waitForSelector('#wardrivingObservers .obs-approx-badge', { timeout: 20000 });
  const rows = await page.$$eval('#wardrivingObservers tbody tr', trs => trs.map(tr => ({
    name: tr.cells[0].textContent, region: tr.cells[1].textContent, loc: tr.cells[2].textContent,
    chip: tr.cells[2].querySelector('.obs-approx-badge') && {
      text: tr.cells[2].querySelector('.obs-approx-badge').firstChild.textContent,
      title: tr.cells[2].querySelector('.obs-approx-badge').getAttribute('title'),
      dashed: getComputedStyle(tr.cells[2].querySelector('.obs-approx-badge')).borderTopStyle,
    },
    iataBadge: [...tr.cells[2].querySelectorAll('.badge')].some(b => b.textContent === 'IATA'),
  })));
  const placed = rows.find(r => r.name === 'E2E 1122 Airport');
  assert.ok(placed, 'no wardriving row for the BLL observer: ' + JSON.stringify(rows));
  assert.equal(placed.region, 'BLL');
  assert.deepEqual(placed.chip, { text: '≈ 7100 Vejle', title: 'Approximate position: estimated from 1 neighbour', dashed: 'dashed' });
  assert.equal(placed.iataBadge, false, 'IATA badge on a postnummer row');
  assert.ok(!/\d+\.\d{2}/.test(placed.loc), 'coordinates on a postnummer row: ' + placed.loc);
  const cph = rows.find(r => r.name === 'E2E 1122 Airport only');
  assert.ok(cph && cph.iataBadge && !cph.chip && cph.loc.startsWith('55.62, 12.66'),
    'the CPH observer falls back to its IATA centroid: ' + JSON.stringify(cph));
  if (phoneView) {
    const vis = await page.$eval('#wardrivingObservers .obs-approx-badge', b => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
    assert.ok(vis, 'chip not visible on the phone');
  }
  // #1167 review: touch has no hover title, so the explanation is visible
  // text under the chip there (as on the Observers page); with a mouse it
  // stays hidden and the title carries it. The cell gains no tap target.
  const note = await page.evaluate((name) => {
    const tr = [...document.querySelectorAll('#wardrivingObservers tbody tr')].find(t => t.cells[0].textContent === name);
    const cell = tr.cells[2];
    const n = cell.querySelector('.obs-approx-touch-note');
    const probe = document.createElement('span');
    probe.style.color = 'var(--text-muted)';
    document.body.appendChild(probe);
    const muted = getComputedStyle(probe).color;
    probe.remove();
    const r = n && n.getBoundingClientRect();
    const chip = cell.querySelector('.obs-approx-badge').getBoundingClientRect();
    return n && {
      text: n.textContent, ariaHidden: n.getAttribute('aria-hidden'), display: getComputedStyle(n).display,
      shown: r.width > 0 && r.height > 0, below: r.top >= chip.bottom - 1, color: getComputedStyle(n).color, muted,
      fits: r.right <= cell.getBoundingClientRect().right + 0.5 && n.scrollWidth <= n.clientWidth,
      targets: cell.querySelectorAll('a, button, input, [tabindex]').length,
    };
  }, 'E2E 1122 Airport');
  assert.ok(note, 'no touch note in the BLL Location cell');
  assert.equal(note.text, 'Estimated from 1 neighbour (no GPS)');
  assert.equal(note.ariaHidden, 'true');
  assert.equal(note.targets, 0, 'a tap target in the Location cell');
  if (phoneView) {
    assert.ok(note.display === 'block' && note.shown && note.below, 'touch note not visible under the chip: ' + JSON.stringify(note));
    assert.ok(note.fits, 'touch note clipped by its cell: ' + JSON.stringify(note));
    assert.equal(note.color, note.muted, 'touch note is not --text-muted');
    const overflow = await settledOverflow(page);
    assert.ok(overflow <= 0, 'sideways scroll on the phone: ' + overflow);
  } else {
    assert.equal(note.display, 'none', 'touch note shown with a mouse');
  }
  await shot(page, 'wardriving-' + (phoneView ? 'phone-' : 'desktop-') + theme);
}

const TOGGLE = '[data-testid="map-profile-toggle"]';

async function approxDot(page, code) {
  return page.evaluate(code => {
    const m = [...document.querySelectorAll('.obs-approx-marker')].find(e => e.textContent.includes(code));
    const r = m.querySelector('.obs-approx-dot').getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }, code);
}

async function markerLatLng(page, code) {
  return page.evaluate(code => {
    let got = null;
    window.__mc_map.eachLayer(l => {
      const el = l.getElement && l.getElement();
      const m = el && el.querySelector && el.querySelector('.obs-approx-marker');
      if (m && m.textContent.includes(code)) got = { lat: l.getLatLng().lat, lon: l.getLatLng().lng };
    });
    return got;
  }, code);
}

/* #1122 review finding 1: the approximate marker stands on a postnummer's
 * label point; it must never become a Path profile endpoint. */
async function profileNoPick(page, base, api, touch) {
  await mapReady(page, base);
  await page.waitForSelector(TOGGLE, { timeout: 10000 });
  const aar = api.find(o => o.id === AAR);
  await page.evaluate(p => window.__mc_map.setView([p.lat, p.lon], 14, { animate: false }), { lat: aar.approxLat, lon: aar.approxLon });
  await page.waitForTimeout(400);
  if (touch) await tapWhenSettled(page, TOGGLE, { minHeight: 20 });
  else await page.click(TOGGLE);
  await page.waitForTimeout(200);
  assert.equal(await page.getAttribute(TOGGLE, 'aria-pressed'), 'true', 'picker not armed');
  const reqs = page._profileReqs;
  if (touch) await tapWhenSettled(page, '.obs-approx-marker:has-text("8000") .obs-approx-dot', { minHeight: 12 });
  else { const d = await approxDot(page, '8000'); await page.mouse.click(d.x, d.y); }
  await page.waitForTimeout(800);
  const st = await page.evaluate(() => ({
    hash: location.hash,
    ends: document.querySelectorAll('.tp-end-marker').length,
    hint: (document.querySelector('[data-testid="map-profile-hint"]:not([hidden])') || {}).textContent || '',
    armed: document.querySelector('[data-testid="map-profile-toggle"]').getAttribute('aria-pressed'),
  }));
  assert.equal(reqs.length, 0, 'tap on the approximate marker sent ' + PROFILE_PATH + ': ' + reqs.map(String).join(' '));
  assert.equal(st.ends, 0, 'an endpoint marker was drawn');
  assert.ok(!/profile=/.test(st.hash), 'endpoint in the hash: ' + st.hash);
  assert.ok(!/other end/i.test(st.hint), 'picker moved on to B: ' + st.hint);
  assert.equal(st.armed, 'true', 'picker disarmed');
  if (touch) return;

  // Drag-snap: measure between two free points, then drop B within the
  // snap radius (24 px) of the approximate marker. It must stay a free
  // point at the drop, not jump onto the marker's position.
  await page.evaluate(() => window.__mc_map.closePopup());
  await page.waitForTimeout(200);
  const d = await approxDot(page, '8000');
  await page.mouse.click(d.x - 260, d.y + 140);
  await page.waitForTimeout(300);
  await page.mouse.click(d.x - 260, d.y - 140);
  await page.waitForTimeout(1200);
  assert.equal(reqs.length, 1, 'two free points: ' + reqs.length + ' requests');
  const mk = await markerLatLng(page, '8000');
  const dot = await approxDot(page, '8000');
  const b = await page.evaluate(() => {
    const r = document.querySelector('[data-testid="tp-end-marker-b"]').getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  const drop = { x: dot.x + 12, y: dot.y };
  await page.mouse.move(b.x, b.y);
  await page.mouse.down();
  for (let i = 1; i <= 12; i++) {
    await page.mouse.move(b.x + (drop.x - b.x) * i / 12, b.y + (drop.y - b.y) * i / 12);
    await page.waitForTimeout(25);
  }
  await page.mouse.up();
  await page.waitForTimeout(1200);
  assert.equal(reqs.length, 2, 'the drop measured ' + (reqs.length - 1) + ' times');
  const q = reqs[1].searchParams.get('b') || '';
  const [blat, blon] = q.split(',').map(Number);
  assert.ok(isFinite(blat) && isFinite(blon), 'B is not a point: ' + q);
  assert.ok(Math.abs(blon - mk.lon) > 5e-4, 'B snapped onto the approximate marker: b=' + q + ', marker ' + JSON.stringify(mk));
  const hash = await page.evaluate(() => location.hash);
  assert.ok(!hash.includes(mk.lat.toFixed(5) + ',' + mk.lon.toFixed(5)), 'marker position in the hash: ' + hash);
}

(async () => {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  requiredFile('CORESCOPE_MIGRATE_BIN');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1122-'));
  const srv = await startServer(serverBin, dir, {}, SEED);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  try {
    console.log('\n=== #1122 M2/M3 approximate observers (E2E) ===');
    // The placement is built on the neighbour-graph rebuild at startup.
    let api = [];
    for (let n = 0; n < 100 && api.length < 3; n++) {
      const r = await (await fetch(srv.base + '/api/observers?fresh=' + n)).json();
      api = r.observers.filter(o => o.positionSource === 'postnummer');
      if (api.length < 3) await new Promise(res => setTimeout(res, 200));
    }
    await step('API: the three seeded observers are placed (the IATA-coded one too), nobody else', async () => {
      assert.deepEqual(api.map(o => o.id).sort(), [AAR, ODE, BLL]);
      for (const o of api) assert.equal(o.lat, null);
      const bll = api.find(o => o.id === BLL);
      assert.equal(bll.iata, 'BLL');
      assert.deepEqual(bll.approxPostnummer, { code: '7100', name: 'Vejle' });
    });
    for (const theme of ['light', 'dark']) {
      const desk = await newPage(browser, theme, { width: 1440, height: 900 });
      await step('desktop ' + theme + ': Observers chips', () => observersDesktop(desk, srv.base, api, theme));
      await step('desktop ' + theme + ': Map markers and popup', () => mapDesktop(desk, srv.base, api, theme));
      await step('desktop ' + theme + ': full detail page Location card', () => detailDesktop(desk, srv.base, theme));
      await step('desktop ' + theme + ': full detail page of the IATA-coded observers', () => detailIata(desk, srv.base));
      await step('desktop ' + theme + ': Wardriving chip before IATA', () => wardriving(desk, srv.base, theme, false));
      assert.deepEqual(desk._errors || [], []);
      await desk.context().close();
      const ph = await newPage(browser, theme, { width: 375, height: 560 }, true);
      await step('phone 375x560 ' + theme + ': real taps, slide-over, full detail page and map popup', () => phone(ph, srv.base, api, theme));
      await step('phone 375x560 ' + theme + ': Wardriving chip before IATA', () => wardriving(ph, srv.base, theme, true));
      await ph.context().close();
    }
    const dp = await newPage(browser, 'light', { width: 1440, height: 900 }, false, true);
    await step('desktop: the Path profile tool never picks or snaps to an approximate marker', () => profileNoPick(dp, srv.base, api, false));
    assert.deepEqual(dp._errors || [], []);
    await dp.context().close();
    const pp = await newPage(browser, 'light', { width: 375, height: 560 }, true, true);
    await step('phone 375x560: a real tap on an approximate marker picks no profile endpoint', () => profileNoPick(pp, srv.base, api, true));
    assert.deepEqual(pp._errors || [], []);
    await pp.context().close();
  } finally {
    await browser.close();
    await stop(srv.child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
