/**
 * #1397 M1 — score and margin in the packet view and the packet filter.
 * On its own Go server through the #1055 harness (tests/e2e-1055-live.js),
 * seeded with test-fixtures/seed-1397-score-margin.sql: one packet heard by
 * five observers, with score 571 / none / 0 / none / 1000 and SNR 5.25 / -8.5 /
 * -12 / none / -3 (the file header lists the margins). The fifth observer runs
 * meshcore-ha, whose constant 1000 is not a real score (PR #1398 review F1).
 *
 *   1. API: /api/packets/{id} gives every observation a score (null when the
 *      observer sent none or runs meshcore-ha); /api/config/client linkMargin
 *      is SF8, -10 dB.
 *   2. 1280x800 (mouse), 375x560 (touch, real taps; light and dark) and
 *      360x640 and 390x664 (touch, light; review F2 and N1; one observer's
 *      name has no break point):
 *      #/packets/{hash} shows "Score / margin" for the shown observation,
 *      571 / +15.3 dB vs SF8; the observations table has Score and Margin
 *      columns with every value and a dash where it is missing, the Margin
 *      header names the SF8 threshold; picking the no-score observation
 *      shows — / +1.5 dB, the below-limit one 0 / -2.0 dB, the one without
 *      SNR — / — with no SF note, the meshcore-ha one — / +7.0 dB. Nothing
 *      scrolls sideways: on a phone .mobile-sheet-content has scrollWidth <=
 *      clientWidth and the table stays inside its content box (not in its
 *      right padding); the table stays inside its panel; no page error.
 *   3. The packet filter, 1280x800 typed and 375x560 deep-linked
 *      (#/packets?filter=…): margin > 15 && margin < 16 keeps the row,
 *      margin < 3 hides it.
 *   4. A second server with analytics.loraPreset.sf = 10: the same
 *      observation's margin is +20.3 dB vs SF10 (threshold -15 dB).
 *
 * Env: CORESCOPE_SERVER_BIN, CORESCOPE_MIGRATE_BIN (built binaries),
 * optional E2E_FIXTURE_DB, E2E_PORT_BASE, SCREENSHOT_DIR, CHROMIUM_PATH.
 *   node test-issue-1397-score-margin-e2e.js
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');
const { requiredFile, stop, startServer } = require('./tests/e2e-1055-live');
const { pinPacketsTimeWindow } = require('./tests/e2e-packets-window');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const SEED = 'test-fixtures/seed-1397-score-margin.sql';
const TX_ID = 1397000;
const DESK = { width: 1280, height: 800 };
const PHONE = { width: 375, height: 560 };
const NARROW = { width: 360, height: 640 };
const MID = { width: 390, height: 664 };
const DM = '[data-testid="detail-score-margin"]';
// observer name → [score cell, margin cell] at SF8.
const WANT_SF8 = {
  'Kennedy Repeater': ['571', '+15.3 dB'],
  'GY889 Repeater': ['—', '+1.5 dB'],
  'DUBLIN Observer': ['0', '-2.0 dB'],
  'DK_7000_OZ3Z_Observer': ['—', '—'],
  'Kings Island Control': ['—', '+7.0 dB'],
};

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.error('  ❌ ' + name + ': ' + (e && e.stack || e)); }
}

async function newPage(browser, theme, viewport, touch) {
  const context = await browser.newContext({ viewport, hasTouch: !!touch, serviceWorkers: 'block' });
  await context.addInitScript(t => {
    if (sessionStorage.getItem('e2e1397')) return;
    sessionStorage.setItem('e2e1397', '1');
    localStorage.setItem('meshcore-theme', t);
    localStorage.setItem('meshcore-user-level', 'experienced');
    ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
      .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
  }, theme);
  // The seeded packet is minutes old; CI may start this suite later than the
  // 15-minute default window (tests/e2e-packets-window.js).
  await pinPacketsTimeWindow(context);
  const page = await context.newPage();
  page._errors = [];
  page.on('pageerror', e => page._errors.push(String(e)));
  return page;
}

// Screenshots are evidence, not assertions: a capture the browser refuses
// (no compositor frame in time) is logged, not failed.
async function shot(page, name) {
  if (!SHOTS) return;
  await page.waitForTimeout(300);
  try { await page.screenshot({ path: path.join(SHOTS, '1397-' + name + '.png') }); }
  catch (e) { console.log('    (screenshot ' + name + ' skipped: ' + e.message.split('\n')[0] + ')'); }
}

// Interval polling, not requestAnimationFrame: the waits must not depend on
// the compositor producing frames.
const POLL = { timeout: 15000, polling: 100 };

async function getJSON(base, url) {
  const r = await fetch(base + url);
  assert.equal(r.status, 200, url);
  return r.json();
}

// The seeded packet's hash: the server rehashes it on load.
async function seededHash(base) {
  return (await getJSON(base, '/api/packets/' + TX_ID)).packet.hash;
}

const dmText = page => page.$eval(DM, e => e.textContent.replace(/\s+/g, ' ').trim());

async function waitDm(page, want) {
  await page.waitForFunction(([s, w]) => {
    const e = document.querySelector(s);
    return e && e.textContent.replace(/\s+/g, ' ').trim() === w;
  }, [DM, want], POLL).catch(async (e) => {
    assert.fail('Score / margin is "' + (await dmText(page).catch(() => '<none>')) + '", want "' + want + '" (' + e.message.split('\n')[0] + ')');
  });
}

async function obsTable(page) {
  return page.evaluate(() => {
    const t = document.querySelector('.detail-obs-table');
    const heads = [...t.querySelectorAll('thead th')].map(th => th.textContent.trim());
    const marginTitle = [...t.querySelectorAll('thead th')].find(th => th.textContent.trim() === 'Margin').title;
    const rows = [...t.querySelectorAll('tbody tr.detail-obs-row')].map(r => ({
      id: r.dataset.obsId,
      observer: r.querySelector('td').childNodes[0].textContent.trim(),
      score: r.querySelector('td[data-col="score"]').textContent.trim(),
      margin: r.querySelector('td[data-col="margin"]').textContent.trim(),
    }));
    const panel = t.closest('.detail-observations').getBoundingClientRect();
    const box = t.getBoundingClientRect();
    // The phone's detail sheet: its scroll box and its content box's right edge.
    const sc = t.closest('.mobile-sheet-content');
    const sheet = sc && { scrollW: sc.scrollWidth, clientW: sc.clientWidth,
      contentRight: sc.getBoundingClientRect().left + sc.clientLeft + sc.clientWidth - parseFloat(getComputedStyle(sc).paddingRight) };
    return { heads, marginTitle, rows, tableRight: box.right, panelRight: panel.right, sheet,
      scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth };
  });
}

// The client config arrives after the packet: the detail waits for it, so the
// margin is there without picking an observation again (PR #1398 review N4).
async function coldConfig(page, base) {
  const hash = await seededHash(base);
  let answered = false;
  await page.route('**/api/config/client', async (route) => {
    const response = await route.fetch();
    await new Promise(resolve => setTimeout(resolve, 1200));
    answered = true;
    await route.fulfill({ response });
  });
  await page.goto(base + '/#/packets/' + hash);
  await page.waitForSelector(DM, { state: 'attached', timeout: 15000 });
  assert(answered, 'the detail was drawn before the client config');
  await waitDm(page, '571 / +15.3 dB vs SF8');
  assert.deepEqual(page._errors, []);
}

async function pickObservation(page, id, touch) {
  const sel = '.detail-obs-row[data-obs-id="' + id + '"]';
  if (touch) {
    // The observation rows predate #1397 and are text-high, not 44 px:
    // the check here is the values, not the row's target size.
    await tapWhenSettled(page, sel, { minHeight: 16 });
  } else {
    // force: Playwright's "stable" check waits for animation frames, and a
    // headless Chromium on a loaded machine can go seconds without one; the
    // row is checked visible first, then clicked where it is.
    await page.waitForSelector(sel, { state: 'visible', timeout: 15000 });
    await page.click(sel, { force: true });
  }
}

async function detailFlow(page, base, theme, touch, vp) {
  const hash = await seededHash(base);
  await page.goto(base + '/#/packets/' + hash);
  await waitDm(page, '571 / +15.3 dB vs SF8');
  const t = await obsTable(page);
  assert.deepEqual(t.heads, ['Observer', 'Hops', 'SNR', 'RSSI', 'Score', 'Margin', 'Time']);
  assert.equal(t.marginTitle, 'Margin: SNR minus the SF8 threshold (-10 dB)');
  assert.equal(t.rows.length, 5, JSON.stringify(t.rows));
  for (const r of t.rows) {
    assert(WANT_SF8[r.observer], 'unexpected observer ' + r.observer);
    assert.deepEqual([r.score, r.margin], WANT_SF8[r.observer], r.observer);
  }
  assert(t.scrollW <= t.innerW, 'page scrolls sideways: ' + t.scrollW + ' > ' + t.innerW);
  assert(t.tableRight <= t.panelRight + 0.5, 'table ' + t.tableRight + ' past its panel ' + t.panelRight);
  if (touch) {
    assert(t.sheet, vp.width + ': the detail is not in the mobile sheet');
    assert(t.sheet.scrollW <= t.sheet.clientW, vp.width + ': the sheet scrolls sideways: ' + JSON.stringify(t.sheet));
    assert(t.tableRight <= t.sheet.contentRight + 0.5, vp.width + ': table ' + t.tableRight + ' in the sheet\'s right padding (content ends at ' + t.sheet.contentRight + ')');
  }
  await shot(page, (touch ? 'phone' + vp.width + '-' : 'desk-') + theme + '-detail');

  const byObs = Object.fromEntries(t.rows.map(r => [r.observer, r.id]));
  await pickObservation(page, byObs['GY889 Repeater'], touch);
  await waitDm(page, '— / +1.5 dB vs SF8');
  await pickObservation(page, byObs['DUBLIN Observer'], touch);
  await waitDm(page, '0 / -2.0 dB vs SF8');
  await pickObservation(page, byObs['DK_7000_OZ3Z_Observer'], touch);
  await waitDm(page, '— / —');
  await shot(page, (touch ? 'phone' + vp.width + '-' : 'desk-') + theme + '-no-snr');
  await pickObservation(page, byObs['Kings Island Control'], touch);
  await waitDm(page, '— / +7.0 dB vs SF8');
  const after = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
  assert(after[0] <= after[1], vp.width + ': page scrolls sideways after picking: ' + after);
  assert.deepEqual(page._errors, []);
}

async function waitRow(page, hash, want) {
  await page.waitForFunction(([h, w]) => !!document.querySelector('#pktTable tbody tr[data-hash="' + h + '"]') === w,
    [hash, want], POLL).catch(() => assert.fail('row for ' + hash + (want ? ' not shown' : ' still shown')));
}

async function filterTyped(page, base) {
  const hash = await seededHash(base);
  const rows = (await getJSON(base, '/api/packets?groupByHash=true&limit=1000')).packets;
  const row = rows.find(p => p.hash === hash);
  assert(row, 'seeded packet not in the grouped list');
  assert.equal(row.snr, 5.25, 'the grouped row carries the scored observation\'s SNR (seed precondition)');
  await page.goto(base + '/#/packets');
  await waitRow(page, hash, true);
  const input = '#packetFilterInput';
  await page.fill(input, 'margin > 15 && margin < 16');
  await waitRow(page, hash, true);
  await page.fill(input, 'margin < 3');
  await waitRow(page, hash, false);
  await shot(page, 'desk-filter-margin-lt-3');
  await page.fill(input, '');
  await waitRow(page, hash, true);
  assert.deepEqual(page._errors, []);
}

// A cold load of the deep link: each expression on its own page.
async function filterDeepLink(page, base, expr, shown) {
  const hash = await seededHash(base);
  await page.goto(base + '/#/packets?filter=' + encodeURIComponent(expr));
  assert.equal(await page.inputValue('#packetFilterInput'), expr);
  // The list loads first, then the filter applies: wait for the count line.
  await page.waitForFunction(() => {
    const c = document.getElementById('packetFilterCount');
    return c && c.style.display !== 'none' && /Showing \d+ of [1-9]/.test(c.textContent);
  }, null, POLL);
  await waitRow(page, hash, shown);
  const sw = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
  assert(sw[0] <= sw[1], 'page scrolls sideways: ' + sw);
  if (!shown) await shot(page, 'phone-filter-deeplink');
  assert.deepEqual(page._errors, []);
}

async function sf10(page, base) {
  const lm = (await getJSON(base, '/api/config/client')).linkMargin;
  assert.deepEqual(lm, { sf: 10, snrThresholdDb: -15 });
  const hash = await seededHash(base);
  await page.goto(base + '/#/packets/' + hash);
  await waitDm(page, '571 / +20.3 dB vs SF10');
  const t = await obsTable(page);
  assert.equal(t.marginTitle, 'Margin: SNR minus the SF10 threshold (-15 dB)');
  const dublin = t.rows.find(r => r.observer === 'DUBLIN Observer');
  assert.deepEqual([dublin.score, dublin.margin], ['0', '+3.0 dB']);
  assert.deepEqual(page._errors, []);
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  console.log('\n=== #1397 M1: score and margin in the packet view and filter E2E ===');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1397-'));
  const srv = await startServer(serverBin, dir, {}, SEED);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  try {
    await step('API: every observation has a score key; linkMargin is SF8, -10 dB', async () => {
      const d = await getJSON(srv.base, '/api/packets/' + TX_ID);
      const got = Object.fromEntries(d.observations.map(o => [o.observer_name, 'score' in o ? o.score : '<absent>']));
      assert.deepEqual(got, { 'Kennedy Repeater': 571, 'GY889 Repeater': null, 'DUBLIN Observer': 0, 'DK_7000_OZ3Z_Observer': null, 'Kings Island Control': null });
      const ha = d.observations.find(o => o.observer_name === 'Kings Island Control');
      assert.deepEqual([ha.snr, ha.rssi], [-3, -110], 'meshcore-ha keeps its SNR and RSSI');
      const b = await fetch(srv.base + '/api/packets/observations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hashes: [d.packet.hash] }) });
      assert.equal(b.status, 200);
      const batch = (await b.json()).results[d.packet.hash];
      assert.deepEqual(Object.fromEntries(batch.map(o => [o.observer_name, o.score])), got, 'the batch endpoint agrees');
      assert.deepEqual((await getJSON(srv.base, '/api/config/client')).linkMargin, { sf: 8, snrThresholdDb: -10 });
    });
    for (const [vp, touch, theme] of [[DESK, false, 'light'], [PHONE, true, 'light'], [NARROW, true, 'light'], [MID, true, 'light'], [DESK, false, 'dark'], [PHONE, true, 'dark']]) {
      await step(vp.width + 'x' + vp.height + (touch ? ' touch ' : ' ') + theme + ': Score / margin and the observations table', async () => {
        const page = await newPage(browser, theme, vp, touch);
        try { await detailFlow(page, srv.base, theme, touch, vp); }
        finally { await page.context().close(); }
      });
    }
    await step('1280x800: a client config that arrives late still gives the margin', async () => {
      const page = await newPage(browser, 'light', DESK, false);
      try { await coldConfig(page, srv.base); }
      finally { await page.context().close(); }
    });
    await step('1280x800: typed filter margin > 15 && margin < 16 keeps the row, margin < 3 hides it', async () => {
      const page = await newPage(browser, 'light', DESK, false);
      try { await filterTyped(page, srv.base); }
      finally { await page.context().close(); }
    });
    for (const [expr, shown] of [['margin > 15 && margin < 16', true], ['margin < 3', false]]) {
      await step('375x560 touch: #/packets?filter=' + expr + ' ' + (shown ? 'keeps' : 'hides') + ' the row', async () => {
        const page = await newPage(browser, 'light', PHONE, true);
        try { await filterDeepLink(page, srv.base, expr, shown); }
        finally { await page.context().close(); }
      });
    }
  } finally {
    await browser.close();
    await stop(srv.child);
  }

  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1397-sf10-'));
  const srv2 = await startServer(serverBin, dir2, {}, SEED, { analytics: { loraPreset: { sf: 10 } } });
  const browser2 = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  try {
    for (const vp of [DESK, PHONE]) {
      await step(vp.width + 'x' + vp.height + ' analytics.loraPreset.sf = 10: the margin follows the SF', async () => {
        const page = await newPage(browser2, 'light', vp, vp === PHONE);
        try { await sf10(page, srv2.base); }
        finally { await page.context().close(); }
      });
    }
  } finally {
    await browser2.close();
    await stop(srv2.child);
  }

  console.log('\n#1397 score/margin E2E: ' + passed + ' passed, ' + failed + ' failed');
  if (failed) process.exit(1);
}

main().catch(e => { console.error(e); process.exit(1); });
