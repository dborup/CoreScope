#!/usr/bin/env node
/**
 * E2E (#1122 M2): observers without GPS, placed by the server at their
 * postnummer, on the Observers page and the Map. Real Go server, unmocked.
 *
 * The suite starts its own server (CORESCOPE_SERVER_BIN) on a migrated copy
 * of test-fixtures/e2e-fixture.db (or E2E_FIXTURE_DB) seeded with
 * test-fixtures/seed-1122-observer-postnummer.sql: one observer placed in
 * 8000 Aarhus C from 2 neighbours (its name carries markup), one in 5000
 * Odense C from 1 neighbour. The fixture's own observers all have an IATA
 * fix, so they are not placed. Ports from E2E_PORT_BASE (default 13900).
 *
 * Asserts, in light and dark:
 *   1. Desktop 1440x900, Observers: each placed row has a dashed "≈ <code>
 *      <town>" chip in the Name cell with the title "estimated from N
 *      neighbours" (1 neighbour singular); no other row has one; the name's
 *      markup is text (no <img>, no script ran); no coordinates on the page;
 *      the chip's border is dashed in --mc-role-observer.
 *   2. Desktop Map: two approximate markers (dashed, see-through dot and the
 *      label), at the server's approxLat/approxLon; a click opens the popup
 *      with the code, "from 2 neighbours" and no coordinates; the real
 *      fixture observers are drawn as before.
 *   3. Phone 375x560 with touch, cold start on Observers: a real tap on the
 *      Odense row opens the slide-over, which says "≈ 5000 Odense C" and
 *      "Estimated from 1 neighbour (no GPS)"; no sideways scroll. On the
 *      Map a real tap on the Aarhus marker opens its popup.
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
const { tapWhenSettled } = require('./tests/e2e-tap');
const { requiredFile, stop, startServer } = require('./tests/e2e-1055-live');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const AAR = '1122a10000000000000000000000000000000000000000000000000000000001';
const ODE = '1122a20000000000000000000000000000000000000000000000000000000002';
const SEED = 'test-fixtures/seed-1122-observer-postnummer.sql';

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
  }, theme);
  const page = await context.newPage();
  page.on('pageerror', e => { page._errors = (page._errors || []).concat(String(e)); });
  return page;
}

async function shot(page, name) {
  if (!SHOTS) return;
  await page.waitForTimeout(500); // let popup / slide-over animations finish
  await page.screenshot({ path: path.join(SHOTS, '1122-' + name + '.png') });
}

const rowSel = (id) => '#obsTable tbody tr[data-observer-id="' + id + '"]';

async function observersDesktop(page, base, api, theme) {
  await page.goto(base + '/#/observers');
  await page.waitForSelector(rowSel(AAR) + ' .obs-approx-badge', { timeout: 20000 });
  assert.equal(await page.evaluate(() => document.documentElement.getAttribute('data-theme')), theme);
  const chips = await page.$$eval('#obsTable tbody tr', rows => rows.map(r => {
    const b = r.querySelector('.obs-approx-badge');
    return b && { id: r.getAttribute('data-observer-id'), text: b.firstChild.textContent, title: b.getAttribute('title') };
  }).filter(Boolean));
  assert.deepEqual(chips.sort((a, b) => a.id < b.id ? -1 : 1), [
    { id: AAR, text: '≈ 8000 Aarhus C', title: 'Approximate position: estimated from 2 neighbours' },
    { id: ODE, text: '≈ 5000 Odense C', title: 'Approximate position: estimated from 1 neighbour' },
  ]);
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
  await page.waitForFunction(() => document.querySelectorAll('.obs-approx-marker').length === 2 && window.__mc_map, null, { timeout: 20000 });
}

async function mapDesktop(page, base, api, theme) {
  await mapReady(page, base);
  const markers = await page.evaluate(() => {
    const out = [];
    window.__mc_map.eachLayer(l => {
      const el = l.getElement && l.getElement();
      const m = el && el.querySelector && el.querySelector('.obs-approx-marker');
      if (m) out.push({ label: m.querySelector('.obs-approx-label').textContent, title: m.getAttribute('title'), lat: l.getLatLng().lat, lon: l.getLatLng().lng,
        dot: getComputedStyle(m.querySelector('.obs-approx-dot')).borderTopStyle, opacity: Number(getComputedStyle(m.querySelector('.obs-approx-dot')).opacity) });
    });
    return out.sort((a, b) => a.label < b.label ? -1 : 1);
  });
  const want = api.map(o => ({ label: '≈ ' + o.approxPostnummer.code + ' ' + o.approxPostnummer.name, lat: o.approxLat, lon: o.approxLon })).sort((a, b) => a.label < b.label ? -1 : 1);
  assert.equal(markers.length, 2);
  for (let i = 0; i < 2; i++) {
    assert.equal(markers[i].label, want[i].label);
    assert.equal(markers[i].dot, 'dashed');
    assert.ok(markers[i].opacity < 1, 'dot must be see-through');
  }
  assert.equal(markers[0].title, 'Approximate position: estimated from 1 neighbour');
  assert.equal(markers[1].title, 'Approximate position: estimated from 2 neighbours');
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
  await page.waitForSelector(rowSel(ODE) + ' .obs-approx-badge', { timeout: 20000 });
  const chipBox = await page.$eval(rowSel(ODE) + ' .obs-approx-badge', b => { const r = b.getBoundingClientRect(); return { w: r.width, vis: r.width > 0 && r.height > 0 }; });
  assert.ok(chipBox.vis, 'chip not visible on the phone');
  // Centre the row first and let the (smooth) scroll finish, so the tap
  // helper's own scrollIntoView is a no-op.
  await page.$eval(rowSel(ODE), r => r.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(600);
  await tapWhenSettled(page, rowSel(ODE) + ' [data-testid="obs-cell-name"]', { minHeight: 20 });
  await page.waitForSelector('[data-testid="obs-approx-location"]', { timeout: 5000 });
  const loc = await page.$eval('[data-testid="obs-approx-location"]', e => e.innerText);
  assert.ok(loc.includes('≈ 5000 Odense C'), loc);
  assert.ok(loc.includes('Estimated from 1 neighbour (no GPS)'), loc);
  assert.ok(!/\d+\.\d{4,}/.test(loc), 'coordinates in the slide-over');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 1, 'sideways scroll ' + overflow);
  await shot(page, 'observers-phone-' + theme);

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

(async () => {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  requiredFile('CORESCOPE_MIGRATE_BIN');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1122-'));
  const srv = await startServer(serverBin, dir, {}, SEED);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  try {
    console.log('\n=== #1122 M2 approximate observers (E2E) ===');
    // The placement is built on the neighbour-graph rebuild at startup.
    let api = [];
    for (let n = 0; n < 100 && api.length < 2; n++) {
      const r = await (await fetch(srv.base + '/api/observers?fresh=' + n)).json();
      api = r.observers.filter(o => o.positionSource === 'postnummer');
      if (api.length < 2) await new Promise(res => setTimeout(res, 200));
    }
    await step('API: the two seeded observers are placed, nobody else', async () => {
      assert.deepEqual(api.map(o => o.id).sort(), [AAR, ODE]);
      for (const o of api) assert.equal(o.lat, null);
    });
    for (const theme of ['light', 'dark']) {
      const desk = await newPage(browser, theme, { width: 1440, height: 900 });
      await step('desktop ' + theme + ': Observers chips', () => observersDesktop(desk, srv.base, api, theme));
      await step('desktop ' + theme + ': Map markers and popup', () => mapDesktop(desk, srv.base, api, theme));
      assert.deepEqual(desk._errors || [], []);
      await desk.context().close();
      const ph = await newPage(browser, theme, { width: 375, height: 560 }, true);
      await step('phone 375x560 ' + theme + ': real taps, slide-over and map popup', () => phone(ph, srv.base, api, theme));
      await ph.context().close();
    }
  } finally {
    await browser.close();
    await stop(srv.child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
