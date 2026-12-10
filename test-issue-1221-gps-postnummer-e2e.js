/**
 * #1221 — a GPS observer's Position reads "GPS · <code> <town>": the
 * Observers table, the slide-over and the observer detail page, on its own Go
 * server through the #1055 harness (tests/e2e-1055-live.js), over a migrated
 * copy of the fixture seeded with test-fixtures/seed-1221-gps-postnummer.sql
 * (a GPS observer in 8200 Aarhus N, one in 2665 Vallensbæk Strand, the
 * longest code and town, one in Berlin, one in Flensburg (within 10 km of
 * 6340 Kruså, #1224 F1), one #1122 estimate).
 *
 * Every expected text is read from /api/observers itself, so the fixture's
 * own observers are checked too and nothing depends on the fixture's age.
 *
 *   1. API: postnummer {code, name} on the list and the detail for the
 *      Aarhus N observer; none for Berlin or Flensburg (outside Denmark,
 *      not in ?postnr=6340) or the estimate,
 *      which keeps approxPostnummer only.
 *   2. 1280x800, light and dark: every row's Position cell matches the API
 *      (GPS with or without its town, the unchanged ≈ chip, None); the GPS
 *      cell has no ≈, no chip and no button and is not cut; a click on the
 *      row opens the detail page, whose Position card reads the same;
 *      Berlin's card reads "GPS"; Flensburg's cell reads "GPS".
 *   3. 375x560 with touch, light and dark, from a cold start: a real tap on
 *      the row opens the slide-over with "GPS · 8200 Aarhus N" (and the
 *      longest town, inside the screen); the estimate row's slide-over is
 *      unchanged; the detail page cards hold their text; no sideways scroll
 *      anywhere.
 *
 * Env: CORESCOPE_SERVER_BIN, CORESCOPE_MIGRATE_BIN (built binaries),
 * optional E2E_FIXTURE_DB, SCREENSHOT_DIR, CHROMIUM_PATH, E2E_PORT_BASE.
 *   node test-issue-1221-gps-postnummer-e2e.js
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
const GPS_IN = '1221c10000000000000000000000000000000000000000000000000000000001';
const GPS_OUT = '1221c20000000000000000000000000000000000000000000000000000000002';
const APPROX = '1221c30000000000000000000000000000000000000000000000000000000003';
const LONGEST = '1221c40000000000000000000000000000000000000000000000000000000004'; // 2665 Vallensbæk Strand
const FLENSBURG = '1221c50000000000000000000000000000000000000000000000000000000005'; // within 10 km of 6340 Kruså
const LONGEST_TEXT = 'GPS · 2665 Vallensbæk Strand';
const SEED = 'test-fixtures/seed-1221-gps-postnummer.sql';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.error('  ❌ ' + name + ': ' + (e && e.stack || e)); }
}

async function newPage(browser, theme, viewport, touch) {
  const context = await browser.newContext({ viewport, hasTouch: !!touch, isMobile: !!touch, serviceWorkers: 'block' });
  await context.addInitScript(t => {
    localStorage.setItem('meshcore-theme', t);
    ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
      .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
  }, theme);
  const page = await context.newPage();
  page._errors = [];
  page.on('pageerror', e => page._errors.push(String(e)));
  return page;
}

async function shot(page, name) {
  if (!SHOTS) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(SHOTS, '1221-' + name + '.png') });
}

// The client's rule, from the API (observer-approx.js stateOf).
function stateOf(o) {
  if (o.hasPosition === true) return 'gps';
  if (o.positionSource === 'postnummer' && o.approxPostnummer && o.approxPostnummer.code) return 'approx';
  return 'none';
}

// The text the Position content must read, from the API record.
function expectedText(o) {
  const s = stateOf(o);
  if (s === 'gps') return o.postnummer ? 'GPS · ' + o.postnummer.code + ' ' + o.postnummer.name : 'GPS';
  if (s === 'approx') return '≈ ' + o.approxPostnummer.code + ' ' + o.approxPostnummer.name;
  return 'None';
}

const rowSel = id => '#obsTable tbody tr[data-observer-id="' + id + '"]';
const SLIDE = '[data-testid="obs-position-detail"]';
const CARD = '[data-testid="obs-detail-position"]';

async function tableReady(page) {
  await page.waitForFunction(() => document.querySelectorAll('#obsTable tbody [data-testid="obs-cell-position"][data-position]').length > 0, null, { timeout: 20000 });
}

async function noSidewaysScroll(page, where) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 1, where + ': sideways scroll ' + overflow);
}

// The Position content of the slide-over or the detail card: its text, and
// whether it carries a chip, a button or a ≈.
async function positionContent(page, sel) {
  return page.$eval(sel, el => {
    const p = el.querySelector('.obs-position');
    const r = p.getBoundingClientRect();
    return {
      state: p.getAttribute('data-position'),
      text: p.textContent.trim(),
      chip: !!p.querySelector('.obs-approx-badge'),
      button: !!p.querySelector('button'),
      inside: r.left >= -0.5 && r.right <= innerWidth + 0.5,
      cut: p.scrollWidth > p.clientWidth + 1,
    };
  });
}

function assertGpsIn(c, want, where) {
  assert.equal(c.state, 'gps', where + ': ' + JSON.stringify(c));
  assert.equal(c.text, want, where);
  assert.ok(!c.chip && !c.button && !c.text.includes('≈'), where + ': the GPS cell looks like an estimate: ' + JSON.stringify(c));
  assert.ok(c.inside && !c.cut, where + ': the GPS text leaves the screen or is cut: ' + JSON.stringify(c));
}

async function desktop(page, base, api, theme) {
  const by = new Map(api.map(o => [o.id, o]));
  await page.goto(base + '/#/observers');
  await tableReady(page);
  const cells = await page.$$eval('#obsTable tbody tr[data-observer-id]', trs => trs.map(tr => {
    const c = tr.querySelector('[data-testid="obs-cell-position"]');
    return {
      id: tr.getAttribute('data-observer-id'), state: c.getAttribute('data-position'), text: c.innerText.trim(),
      chip: !!c.querySelector('.obs-approx-badge'), button: !!c.querySelector('button'), cut: c.scrollWidth > c.clientWidth + 1,
    };
  }));
  assert.equal(cells.length, api.length, 'one row per observer');
  let withTown = 0;
  for (const c of cells) {
    const o = by.get(c.id);
    assert.equal(c.state, stateOf(o), c.id);
    if (c.state === 'approx') assert.ok(c.text.startsWith(expectedText(o)), c.id + ': ' + c.text);
    else assert.equal(c.text, expectedText(o), c.id + ': the cell does not match the API');
    if (c.state === 'gps') {
      assert.ok(!c.chip && !c.button && !c.text.includes('≈'), c.id + ': GPS cell styled as an estimate');
      if (o.postnummer) withTown++;
    }
  }
  assert.ok(withTown >= 1, 'no GPS row with a town');
  const gpsIn = cells.find(c => c.id === GPS_IN);
  assert.equal(gpsIn.text, 'GPS · 8200 Aarhus N');
  assert.ok(!gpsIn.cut, 'the GPS cell is cut by its column');
  assert.equal(cells.find(c => c.id === GPS_OUT).text, 'GPS');
  assert.equal(cells.find(c => c.id === FLENSBURG).text, 'GPS', 'Flensburg reads a Danish town');
  const est = cells.find(c => c.id === APPROX);
  assert.ok(est.chip && est.button && est.text.startsWith('≈ 8000 Aarhus C'), 'the estimate cell changed: ' + JSON.stringify(est));
  await shot(page, 'table-' + theme);

  // At this width a click on the row opens the detail page (the slide-over
  // is the phone's, below); it reads the same, from the detail response.
  await page.click(rowSel(GPS_IN) + ' [data-testid="obs-cell-name"]');
  await page.waitForFunction(id => location.hash === '#/observers/' + id, GPS_IN, { timeout: 5000 });
  await page.waitForSelector(CARD + ' .obs-position', { timeout: 20000 });
  assertGpsIn(await positionContent(page, CARD), 'GPS · 8200 Aarhus N', 'detail page');
  await shot(page, 'detail-' + theme);
  // Berlin's detail page: plain "GPS".
  await page.goto(base + '/#/observers/' + GPS_OUT);
  await page.waitForFunction(sel => { const p = document.querySelector(sel); return p && p.textContent.trim() === 'GPS'; }, CARD + ' .obs-position', { timeout: 20000 });
  assert.deepEqual(page._errors, []);
}

async function phone(page, base, theme) {
  // Cold start straight on the list.
  await page.goto(base + '/#/observers');
  await tableReady(page);
  await noSidewaysScroll(page, 'list');
  for (const [id, check] of [
    [GPS_IN, c => assertGpsIn(c, 'GPS · 8200 Aarhus N', 'phone slide-over')],
    [GPS_OUT, c => assertGpsIn(c, 'GPS', 'phone slide-over, Berlin')],
    [LONGEST, c => assertGpsIn(c, LONGEST_TEXT, 'phone slide-over, the longest town')],
    [APPROX, c => assert.ok(c.state === 'approx' && c.chip && c.text.startsWith('≈ 8000 Aarhus C') && !c.text.includes('GPS'), 'the estimate changed: ' + JSON.stringify(c))],
  ]) {
    await page.$eval(rowSel(id), r => r.scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(500);
    await tapWhenSettled(page, rowSel(id) + ' [data-testid="obs-cell-name"]', { minHeight: 20 });
    await page.waitForSelector(SLIDE + ' .obs-position', { timeout: 5000 });
    check(await positionContent(page, SLIDE));
    await noSidewaysScroll(page, 'slide-over ' + id);
    if (id === GPS_IN) await shot(page, 'phone-slide-over-' + theme);
    await page.evaluate(() => window.SlideOver.close());
    await page.waitForFunction(() => !window.SlideOver.isOpen(), null, { timeout: 5000 });
  }

  for (const [id, want] of [[GPS_IN, 'GPS · 8200 Aarhus N'], [LONGEST, LONGEST_TEXT]]) {
    await page.goto(base + '/#/observers/' + id);
    await page.waitForSelector(CARD + ' .obs-position', { timeout: 20000 });
    await page.$eval(CARD, c => c.scrollIntoView({ block: 'center' }));
    assertGpsIn(await positionContent(page, CARD), want, 'phone detail page ' + id);
    // The card holds its text: nothing painted past the card's edge.
    const fit = await page.$eval(CARD, c => { const p = c.querySelector('.obs-position').getBoundingClientRect(); const r = c.getBoundingClientRect(); return { p: [p.left, p.right], c: [r.left, r.right] }; });
    assert.ok(fit.p[0] >= fit.c[0] - 0.5 && fit.p[1] <= fit.c[1] + 0.5, 'the Position text leaves its card: ' + JSON.stringify(fit));
    await noSidewaysScroll(page, 'detail page ' + id);
    await shot(page, 'phone-detail-' + (id === LONGEST ? 'longest-' : '') + theme);
  }
  assert.deepEqual(page._errors, []);
}

// The default list, once the #1122 estimate is placed (the neighbour graph
// rebuild runs after startup; the cached list may predate it for one TTL).
async function observersOnce(base) {
  const deadline = Date.now() + 60000;
  for (;;) {
    const api = (await (await fetch(base + '/api/observers')).json()).observers;
    const est = api.find(o => o.id === APPROX);
    if (est && est.approxPostnummer) return api;
    if (Date.now() > deadline) throw new Error('the estimate was never placed: ' + JSON.stringify(est));
    await new Promise(r => setTimeout(r, 1000));
  }
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1221-'));
  console.log('\n=== #1221 GPS postnummer E2E ===');
  const srv = await startServer(serverBin, dir, {}, SEED);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  try {
    const api = await observersOnce(srv.base);
    await step('API: postnummer for the GPS observer inside Denmark, list and detail; none outside Denmark (Berlin, Flensburg) or for the estimate', async () => {
      const by = new Map(api.map(o => [o.id, o]));
      assert.deepEqual(by.get(GPS_IN).postnummer, { code: '8200', name: 'Aarhus N' });
      assert.equal(by.get(GPS_IN).hasPosition, true);
      assert.equal(by.get(GPS_OUT).hasPosition, true);
      assert.ok(!('postnummer' in by.get(GPS_OUT)), 'Berlin has a postnummer');
      assert.equal(by.get(FLENSBURG).hasPosition, true);
      assert.ok(!('postnummer' in by.get(FLENSBURG)), 'Flensburg has a postnummer: ' + JSON.stringify(by.get(FLENSBURG).postnummer));
      assert.ok(!('postnummer' in by.get(APPROX)), 'the estimate has the GPS field');
      assert.deepEqual(by.get(APPROX).approxPostnummer, { code: '8000', name: 'Aarhus C' });
      assert.deepEqual(by.get(LONGEST).postnummer, { code: '2665', name: 'Vallensbæk Strand' });
      for (const o of api) {
        if (o.postnummer) assert.equal(o.hasPosition, true, o.id + ': postnummer without a position of its own');
      }
      const d = await (await fetch(srv.base + '/api/observers/' + GPS_IN)).json();
      assert.deepEqual(d.postnummer, { code: '8200', name: 'Aarhus N' });
      assert.equal(d.lat, null, 'the detail sends no lat');
      for (const id of [GPS_OUT, FLENSBURG, APPROX]) {
        const o = await (await fetch(srv.base + '/api/observers/' + id)).json();
        assert.ok(!('postnummer' in o), id + ': detail has a postnummer');
      }
      // #1224 F1: the field is ?postnr= membership, so Flensburg is in neither.
      const krusaa = (await (await fetch(srv.base + '/api/observers?postnr=6340')).json()).observers;
      assert.ok(!krusaa.some(o => o.id === FLENSBURG), 'Flensburg in ?postnr=6340');
      // #1217: the scoped list is the same entry, field included.
      const scoped = (await (await fetch(srv.base + '/api/observers?postnr=8200')).json()).observers;
      assert.ok(scoped.some(o => o.id === GPS_IN && o.postnummer && o.postnummer.code === '8200'), 'not in ?postnr=8200');
      assert.ok(scoped.every(o => o.postnummer && o.postnummer.code === '8200'), 'a ?postnr=8200 row with another code: ' + JSON.stringify(scoped.map(o => [o.id, o.postnummer])));
    });
    for (const theme of ['light', 'dark']) {
      await step('1280x800 ' + theme + ': table cells match the API, the detail page reads "GPS · 8200 Aarhus N", estimate unchanged', async () => {
        const page = await newPage(browser, theme, { width: 1280, height: 800 });
        try { await desktop(page, srv.base, api, theme); }
        finally { await page.context().close(); }
      });
    }
    for (const theme of ['light', 'dark']) {
      await step('375x560 touch ' + theme + ': real taps from a cold start, slide-over and detail page, no sideways scroll', async () => {
        const page = await newPage(browser, theme, { width: 375, height: 560 }, true);
        try { await phone(page, srv.base, theme); }
        finally { await page.context().close(); }
      });
    }
  } finally {
    await browser.close();
    await stop(srv.child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed) process.exit(1);
}

main().catch(e => { console.error(e); process.exit(1); });
