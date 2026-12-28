/**
 * #1397 M2 — the "Score data" section on the observer page.
 * On its own Go server through the #1055 harness (tests/e2e-1055-live.js),
 * seeded with test-fixtures/seed-1397-m2-observer-score-check.sql: daily
 * summary rows (the ingestor's observer_daily, #1397 M5) for eight fixture
 * observers, one per state (the file header lists them). Network SF8.
 *
 *   1. API: GET /api/observers/{id}/daily serves the seeded week; a
 *      blacklisted observer gets 404.
 *   2. 1280x800 (mouse, light): each observer's section shows its state and
 *      verdict, closed by default; meshcore-ha observers land in "constant";
 *      the page asks /daily once, for the last 7 closed UTC days, and not
 *      again when the days selector reloads the page.
 *   3. 1280x800: ?section=score-data opens the section and scrolls to it;
 *      closing and opening it rewrites ?section= (replaceState).
 *   4. 375x560 (touch; light and dark): the deep link opens it and scrolls
 *      to it, a tap closes it, the summary is at least 44 px tall, nothing scrolls sideways.
 *   5. A late /daily answer for observer A, after a switch to observer B,
 *      does not land on B's page (the generation guards).
 *   6. /daily answered 404, 500 or available: false (in the browser): no
 *      section, the rest of the page as before, no page error. An unknown
 *      observer gets the page's usual error view, no page error.
 *
 * Env: CORESCOPE_SERVER_BIN, CORESCOPE_MIGRATE_BIN (built binaries),
 * optional E2E_FIXTURE_DB, E2E_PORT_BASE, SCREENSHOT_DIR, CHROMIUM_PATH.
 *   node test-issue-1397-m2-score-data-e2e.js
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
const SEED = 'test-fixtures/seed-1397-m2-observer-score-check.sql';
const DESK = { width: 1280, height: 800 };
const PHONE = { width: 375, height: 560 };
const SEC = '[data-testid="obs-score-data"]';
const BLACKLISTED = '0D3B3F382173A49EB0E3BB01AB2EA9B28601D9039E4BD52C55B91A8000CC092D'; // Dragon-observer
const KENNEDY = 'D5EF2ED77CEABCB22082F8794D5F9D89F2257E70533863E924DEBE6EBDDA312A';
const LUTIN_HA = '1F445B75F5EB65EEC244A17A1E8660812A2529727A2329DDA37C44684D8841EA';
const KINGS_HA = '1F255B677183FEEABB109CE7422BC4B319929BA814E41C483F3FA94D5E3E9B63';
const N6IJ = 'EC3433BB3ADF1ACAEE0CE117600B0CA473705486EC666137379A1E8CBB7E75F4'; // constant (data)
// observer id → [state, verdict]
const WANT = {
  [KENNEDY]: ['fits-network', 'Score fits SF8'],
  '1E598D0F11783A33C04D701FF3151FD8D8C0A96686D88267DF70993F59EF760C': ['fits-sf10', 'Score fits SF10, not SF8'],
  'EE550DE547D7B94848A952C98F585881FCF946A128E72905E95517475F83CFB1': ['no-score', 'No score sent'],
  '45968B2EF0766C448F9F2AF59D796A0B3249DAE9B3731C7BB379D2A992535373': ['insufficient', 'Not enough data to tell'],
  'B9CFE9A1BB07D65132366C1B50C8E0FF838F0C34961809958DEC8492290971E6': ['no-fit', 'Score fits no SF clearly'],
  'EC3433BB3ADF1ACAEE0CE117600B0CA473705486EC666137379A1E8CBB7E75F4': ['constant', 'Score looks constant'],
  [LUTIN_HA]: ['constant', 'Score looks constant'],
  [KINGS_HA]: ['constant', 'Score looks constant'],
};

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.error('  ❌ ' + name + ': ' + (e && e.stack || e)); }
}

async function newPage(browser, theme, viewport, touch) {
  const context = await browser.newContext({ viewport, hasTouch: !!touch, isMobile: false, serviceWorkers: 'block' });
  await context.addInitScript(t => {
    if (sessionStorage.getItem('e2e1397m2')) return;
    sessionStorage.setItem('e2e1397m2', '1');
    localStorage.setItem('meshcore-theme', t);
    localStorage.setItem('meshcore-user-level', 'experienced');
    ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
      .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
  }, theme);
  const page = await context.newPage();
  page._errors = [];
  page._daily = [];
  page.on('pageerror', e => page._errors.push(String(e)));
  page.on('request', r => {
    const u = new URL(r.url());
    if (/^\/api\/observers\/[^/]+\/daily$/.test(u.pathname)) page._daily.push(u);
  });
  return page;
}

async function shot(page, name) {
  if (!SHOTS) return;
  await page.waitForTimeout(300);
  try { await page.screenshot({ path: path.join(SHOTS, '1397-m2-' + name + '.png') }); }
  catch (e) { console.log('    (screenshot ' + name + ' skipped: ' + e.message.split('\n')[0] + ')'); }
}

const POLL = { timeout: 15000, polling: 100 };

async function getJSON(base, url) {
  const r = await fetch(base + url);
  assert.equal(r.status, 200, url);
  return r.json();
}

// The window the page must ask for: the last 7 closed UTC days.
function windowNow() {
  const day = ms => new Date(ms).toISOString().slice(0, 10);
  const today = Math.floor(Date.now() / 86400000) * 86400000;
  return { from: day(today - 7 * 86400000), to: day(today - 86400000) };
}

async function openObserver(page, base, id, query) {
  await page.goto(base + '/#/observers/' + id + (query || ''));
  await page.waitForSelector('[data-obs-card="status"]', POLL);
}
async function section(page) {
  await page.waitForSelector(SEC, POLL);
  return page.$eval(SEC, e => ({
    state: e.getAttribute('data-state'), open: e.open,
    verdict: e.querySelector('[data-testid="obs-score-data-verdict"]').textContent,
    lines: [...e.querySelectorAll('li')].map(li => li.textContent),
  }));
}

// The deep link scrolls the section's top into view.
async function inView(page) {
  await page.waitForFunction(sel => {
    const r = document.querySelector(sel).getBoundingClientRect();
    return r.top >= 0 && r.top < window.innerHeight - 40;
  }, SEC, POLL);
}

async function noSideways(page) {
  const m = await page.evaluate(() => ({ s: document.documentElement.scrollWidth, w: window.innerWidth }));
  assert.ok(m.s <= m.w, 'page scrolls sideways: ' + m.s + ' > ' + m.w);
}

async function eachState(browser, base) {
  const page = await newPage(browser, 'light', DESK, false);
  try {
    const win = windowNow();
    for (const [id, [state, verdict]] of Object.entries(WANT)) {
      page._daily.length = 0;
      await openObserver(page, base, id);
      const s = await section(page);
      assert.deepEqual([s.state, s.verdict], [state, verdict], id.slice(0, 8));
      assert.equal(s.open, false, 'closed by default');
      assert.ok(s.lines.some(l => l.includes(win.from + ' to ' + win.to)), 'says which days: ' + s.lines.join(' | '));
      assert.ok(!s.lines.some(l => /average|mean score/i.test(l)), 'no average score');
      assert.equal(page._daily.length, 1, 'one /daily request');
      assert.deepEqual([page._daily[0].searchParams.get('from'), page._daily[0].searchParams.get('to')], [win.from, win.to]);
      if (id === KINGS_HA) assert.ok(s.lines.some(l => l.includes('meshcore-ha')), 'meshcore-ha named');
    }
    await shot(page, 'desk-constant-ha');
    // the days selector reloads the page; the section stays, no new request
    await openObserver(page, base, KENNEDY);
    await section(page);
    page._daily.length = 0;
    await page.selectOption('#obsDaysSelect', '30');
    await page.waitForFunction(() => !document.querySelector('[data-testid="obs-score-data"]'), null, POLL).catch(() => {});
    const s = await section(page);
    assert.equal(s.state, 'fits-network');
    await page.waitForTimeout(500);
    assert.equal(page._daily.length, 0, 'no new /daily request on the days selector');
    await noSideways(page);
    assert.deepEqual(page._errors, []);
  } finally { await page.context().close(); }
}

async function deepLinkDesk(browser, base) {
  const page = await newPage(browser, 'light', DESK, false);
  try {
    await openObserver(page, base, '1E598D0F11783A33C04D701FF3151FD8D8C0A96686D88267DF70993F59EF760C', '?section=score-data');
    const s = await section(page);
    assert.equal(s.open, true, 'the deep link opens it');
    assert.ok(s.lines.some(l => /probably an LR11x0/.test(l)), s.lines.join(' | '));
    await inView(page);
    await shot(page, 'desk-sf10-open');
    await page.click(SEC + ' summary');
    await page.waitForFunction(() => !location.hash.includes('section='), null, POLL);
    assert.equal(await page.$eval(SEC, e => e.open), false);
    await page.click(SEC + ' summary');
    await page.waitForFunction(() => location.hash.endsWith('?section=score-data'), null, POLL);
    assert.deepEqual(page._errors, []);
  } finally { await page.context().close(); }
}

async function phone(browser, base, theme) {
  const page = await newPage(browser, theme, PHONE, true);
  try {
    await openObserver(page, base, KINGS_HA, '?section=score-data');
    const s = await section(page);
    assert.equal(s.state, 'constant');
    assert.equal(s.open, true);
    await inView(page);
    await noSideways(page);
    const box = await page.$eval(SEC, e => { const r = e.getBoundingClientRect(); const p = e.parentElement.getBoundingClientRect(); return { l: r.left, r: r.right, pl: p.left, pr: p.right }; });
    assert.ok(box.l >= box.pl - 0.5 && box.r <= box.pr + 0.5, 'inside its column ' + JSON.stringify(box));
    const h = await page.$eval(SEC + ' summary', e => e.getBoundingClientRect().height);
    assert.ok(h >= 44, 'summary is ' + h + ' px tall');
    await shot(page, 'phone-' + theme + '-open');
    await tapWhenSettled(page, SEC + ' summary');
    await page.waitForFunction(sel => !document.querySelector(sel).open, SEC, POLL);
    await page.waitForFunction(() => !location.hash.includes('section='), null, POLL);
    await noSideways(page);
    assert.deepEqual(page._errors, []);
  } finally { await page.context().close(); }
}

// A's /daily is held until B's section is on the page, then released: B's
// section must keep B's state, and stay the only one.
async function lateAnswer(browser, base) {
  const page = await newPage(browser, 'light', DESK, false);
  try {
    let release, requested;
    const held = new Promise(r => { release = r; });
    const seen = new Promise(r => { requested = r; });
    const isA = u => new RegExp('/api/observers/' + N6IJ + '/daily$', 'i').test(new URL(u).pathname);
    await page.route(u => isA(u.href), async route => { requested(); await held; await route.continue().catch(() => {}); });
    await openObserver(page, base, N6IJ);
    await seen;
    await page.evaluate(id => { location.hash = '#/observers/' + id; }, KENNEDY);
    await page.waitForFunction(() => (document.getElementById('obsTitle') || {}).textContent === 'Kennedy Repeater', null, POLL);
    const before = await section(page);
    assert.equal(before.state, 'fits-network');
    const answered = page.waitForResponse(r => isA(r.url()), POLL);
    release();
    await answered;
    await page.waitForTimeout(1500);
    const after = await section(page);
    assert.deepEqual([after.state, after.verdict], ['fits-network', 'Score fits SF8'], 'A\'s late answer landed on B: ' + after.lines.join(' | '));
    assert.equal(await page.$$eval(SEC, els => els.length), 1);
    assert.equal(await page.$eval('#obsTitle', e => e.textContent), 'Kennedy Repeater');
    assert.deepEqual(page._errors, []);
  } finally { await page.context().close(); }
}

async function intact(browser, base, label, fulfil) {
  const page = await newPage(browser, 'light', DESK, false);
  try {
    await page.route(/\/api\/observers\/[^/]+\/daily/, route => route.fulfill(fulfil));
    await openObserver(page, base, KENNEDY, '?section=score-data');
    await page.waitForSelector('#obsNeighborsHeading', POLL);
    await page.waitForFunction(() => window.ObserverScoreCheck && document.querySelector('#obsScoreDataRegion'), null, POLL);
    await page.waitForTimeout(800);
    assert.equal(await page.locator(SEC).count(), 0, label + ': no section');
    assert.equal(page._daily.length, 1);
    assert.ok(await page.$('[data-obs-card="status"]'), 'the stat grid is there');
    assert.equal(await page.$eval('#obsTitle', e => e.textContent), 'Kennedy Repeater');
    assert.deepEqual(page._errors, []);
  } finally { await page.context().close(); }
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  console.log('\n=== #1397 M2: Score data on the observer page E2E ===');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1397-m2-'));
  const srv = await startServer(serverBin, dir, {}, SEED, { observerBlacklist: [BLACKLISTED] });
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  try {
    await step('API: /daily serves the seeded week; a blacklisted observer gets 404', async () => {
      const win = windowNow();
      const d = await getJSON(srv.base, '/api/observers/' + KENNEDY + '/daily?from=' + win.from + '&to=' + win.to);
      assert.equal(d.available, true);
      assert.equal(d.days.length, 7);
      assert.deepEqual(Object.keys(d.days[0]).sort(), ['backfilled', 'day', 'lowSnrCount', 'lowSnrScore1000', 'marginMedian', 'observations',
        'scored', 'sf', 'snrCount', 'snrMedian', 'thresholdCount', 'thresholdMedian', 'thresholdSpread'].sort());
      const ha = await getJSON(srv.base, '/api/observers/' + LUTIN_HA + '/daily?from=' + win.from + '&to=' + win.to);
      assert.ok(ha.days.every(x => x.lowSnrScore1000 === x.lowSnrCount && x.thresholdCount === 0), 'meshcore-ha rows: all 1000, nothing inverted');
      const r = await fetch(srv.base + '/api/observers/' + BLACKLISTED + '/daily');
      assert.equal(r.status, 404);
    });
    await step('1280x800: every state, closed by default, one /daily request for the last 7 closed days', () => eachState(browser, srv.base));
    await step('1280x800: ?section=score-data opens it; toggling rewrites the hash', () => deepLinkDesk(browser, srv.base));
    for (const theme of ['light', 'dark']) {
      await step('375x560 touch ' + theme + ': deep link, scrolls to it, tap to close, 44 px summary, no sideways scroll', () => phone(browser, srv.base, theme));
    }
    await step('1280x800: a late /daily answer for observer A does not land on observer B', () => lateAnswer(browser, srv.base));
    for (const [label, fulfil] of [
      ['404', { status: 404, contentType: 'application/json', body: '{"error":"Observer not found"}' }],
      ['500', { status: 500, contentType: 'application/json', body: '{"error":"observer daily unavailable"}' }],
      ['available: false', { status: 200, contentType: 'application/json', body: '{"observerId":"x","from":"a","to":"b","available":false,"days":[]}' }],
    ]) {
      await step('1280x800: /daily ' + label + ' leaves the page intact', () => intact(browser, srv.base, label, fulfil));
    }
    await step('1280x800: an unknown observer gets the usual error view, no page error', async () => {
      const page = await newPage(browser, 'light', DESK, false);
      try {
        await page.goto(srv.base + '/#/observers/00000000unknown');
        await page.waitForFunction(() => /Error/.test((document.getElementById('obsDetailContent') || {}).textContent || ''), null, POLL);
        assert.equal(await page.locator(SEC).count(), 0);
        assert.deepEqual(page._errors, []);
      } finally { await page.context().close(); }
    });
  } finally {
    await browser.close();
    await stop(srv.child);
  }
  console.log('\n#1397 M2 score data E2E: ' + passed + ' passed, ' + failed + ' failed');
  if (failed) process.exit(1);
}

main().catch(e => { console.error(e); process.exit(1); });
