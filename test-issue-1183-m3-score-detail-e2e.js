/**
 * #1183 M3 — the observer score on the detail page and in My Mesh, on its
 * own Go server through the #1055 harness (tests/e2e-1055-live.js): a
 * migrated copy of the fixture seeded with
 * test-fixtures/seed-1183-observer-score.sql (M2's seed: the expected
 * scores are calculated by hand in its header and in
 * test-issue-1183-observer-score-e2e.js). /api/observers/clock-skew is
 * stubbed with page.route (the fixture cannot calibrate clocks), and every
 * /api request is counted.
 *
 *   1. Detail page, 1280x800 and 375x560 with touch, light and dark, cold
 *      start: the breakdown panel opens in the stat grid right after the
 *      Score card, closed until that card is pressed (the follow-up; the
 *      card itself is test-issue-1183-score-stat-card-e2e.js); LAG's total, band (the computed --obs-score-warn) and deductions; one
 *      clock-skew request, the one the page already made; a deduction
 *      (≥ 44 px, real tap on the phone) opens its help and Escape returns
 *      focus to it; NEVER, OFFLINE (capped) and PERFECT read right; no
 *      sideways scroll on the phone.
 *   2. Deep link #/observers/{id}?section=score: the panel is open, its
 *      heading takes the focus and is inside the viewport, and a reload
 *      restores it; without the link the panel stays closed.
 *   3. My Mesh, 1280x800 and 375x560 with touch, light and dark: three
 *      observer cards (one with no node row), each with a Score row in
 *      "Observer reporting"; ONE clock-skew request and no per-observer
 *      request; a tap (or Enter) opens the breakdown without opening the
 *      card's health or changing the route; a deduction opens its help.
 *   4. A held clock-skew answer (review F1, N1), 375x560 touch: the My Mesh
 *      cards are drawn while it is held, their Score rows say Loading…,
 *      and fill in when it is released; the detail card says Loading…
 *      until then. A 500 answer draws the cards and scores without Clock.
 *
 * Env: CORESCOPE_SERVER_BIN, CORESCOPE_MIGRATE_BIN (built binaries),
 * optional E2E_FIXTURE_DB, E2E_PORT_BASE, SCREENSHOT_DIR, CHROMIUM_PATH.
 *   node test-issue-1183-m3-score-detail-e2e.js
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
const PERFECT = '1183d10000000000000000000000000000000000000000000000000000000001';
const LAG = '1183d30000000000000000000000000000000000000000000000000000000003';
const NEVER = '1183d40000000000000000000000000000000000000000000000000000000004';
const OFFLINE = '1183d50000000000000000000000000000000000000000000000000000000005';
const SEED = 'test-fixtures/seed-1183-observer-score.sql';
const SKEW = [
  { observerID: LAG, offsetSec: 4000, samples: 6 },
  { observerID: NEVER, offsetSec: 400, samples: 3 },
];
const LAG_DEDS = [['Naive timestamps, Clock off by 67 min −20', 'clock'], ['Packets lag the status −10', 'packets'], ['Neighbour reports stopped −10', 'neighbors']];
const NEVER_DEDS = [['Position missing −20', 'position'], ['No packet ever −20', 'packets'], ['Clock off by 7 min −10', 'clock-offset']];
const CARD = '[data-testid="obs-detail-score"]';
const STAT = '[data-testid="obs-detail-score-card"]';
const BD = 'dialog[data-testid="obs-score-breakdown"]';
const HELP = 'dialog[data-testid="obs-help"]';
const ANY_DLG = 'dialog.obs-pos-help';
const PHONE = { width: 375, height: 560 };
const DESK = { width: 1280, height: 800 };

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.error('  ❌ ' + name + ': ' + (e && e.stack || e)); }
}

// mobile: isMobile as well as touch. The detail page is driven without it:
// its header ("Compare with…", #1640) is 491 px wide at 375 px on master
// already, and isMobile then zooms the page out, so a tap's coordinates
// miss (see the PR). The card's own width is checked instead.
async function newPage(browser, theme, viewport, touch, myNodes, mobile) {
  const context = await browser.newContext({ viewport, hasTouch: !!touch, isMobile: !!(touch && mobile), serviceWorkers: 'block' });
  await context.addInitScript(([t, nodes]) => {
    if (sessionStorage.getItem('e2e1183m3')) return;
    sessionStorage.setItem('e2e1183m3', '1');
    localStorage.setItem('meshcore-theme', t);
    localStorage.setItem('meshcore-user-level', 'experienced');
    ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
      .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
    if (nodes) localStorage.setItem('meshcore-my-nodes', JSON.stringify(nodes.map(pubkey => ({ pubkey, name: 'E2E ' + pubkey.slice(0, 6), addedAt: 1 }))));
  }, [theme, myNodes || null]);
  await context.route('**/api/observers/clock-skew*', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify(SKEW) }));
  const page = await context.newPage();
  page._errors = [];
  page._api = [];
  page.on('pageerror', e => page._errors.push(String(e)));
  page.on('request', r => {
    const u = new URL(r.url());
    if (u.pathname.startsWith('/api/')) page._api.push(u.pathname);
  });
  return page;
}

async function shot(page, name) {
  if (!SHOTS) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(SHOTS, '1183-m3-' + name + '.png') });
}

// routeFocused waits for the router's own focus after a route change: one
// animation frame after the page's init, app.js (#630-7) moves the focus to
// the page's first heading. My Mesh draws its cards in init from the cached
// answers, so they can be there before that frame; a focus set then was
// taken by the heading and the Enter that followed went to it (#1396, CI:
// the breakdown never opened). A reader's key comes after that frame.
async function routeFocused(page) {
  await page.waitForFunction(() => {
    const h = document.querySelector('#app h1, #app h2, #app h3, #app [role="heading"]');
    return !!h && document.activeElement === h;
  }, null, { timeout: 10000 });
}

async function press(page, sel, touch) {
  if (touch) {
    await page.$eval(sel, b => b.scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(300);
    await tapWhenSettled(page, sel, { minHeight: 20 });
  } else {
    await page.click(sel);
  }
}

// The band's colour, the theme's computed value of the variable.
async function bandColour(page, sel, varName) {
  return page.evaluate(([s, v]) => {
    const probe = document.createElement('span');
    probe.style.color = 'var(' + v + ')';
    document.body.appendChild(probe);
    const want = getComputedStyle(probe).color;
    probe.remove();
    return { got: getComputedStyle(document.querySelector(s)).borderBottomColor, want };
  }, [sel, varName]);
}

async function cardOf(page) {
  return page.$eval(CARD, c => ({
    heading: c.querySelector('h3').textContent,
    total: (c.querySelector('.obs-score-total') || {}).textContent || null,
    capped: !!c.querySelector('.obs-score-capped'),
    none: !!c.querySelector('.obs-score-none'),
    deds: [...c.querySelectorAll('.obs-score-ded')].map(b => [b.querySelector('.obs-score-ded-label').textContent, b.getAttribute('data-help')]),
    minH: Math.min(...[...c.querySelectorAll('.obs-score-ded')].map(b => b.getBoundingClientRect().height), 999),
    afterCard: c.parentElement.parentElement === document.querySelector('.obs-info-grid') &&
      c.parentElement.previousElementSibling === document.querySelector('[data-testid="obs-detail-score-card"]'),
    open: !c.parentElement.hidden,
    img: !!c.querySelector('img'),
  }));
}

async function noSideScroll(page) {
  const w = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, vw: innerWidth }));
  assert.ok(w.sw <= w.vw + 1, 'sideways scroll: ' + JSON.stringify(w));
}

async function helpThenEscape(page, btnSel, topic, touch) {
  await press(page, btnSel, touch);
  await page.waitForSelector(HELP + '[open]', { timeout: 5000 });
  assert.equal(await page.$eval(HELP, d => d.getAttribute('data-topic')), topic);
  await page.keyboard.press('Escape');
  await page.waitForFunction(sel => !document.querySelector(sel), ANY_DLG, { timeout: 5000 });
}

async function detail(page, base, theme, touch) {
  const tag = (touch ? 'phone-' : 'desktop-') + theme;
  await page.goto(base + '/#/observers/' + LAG);
  await page.waitForSelector(CARD + ' .obs-score-total', { state: 'attached', timeout: 20000 });
  assert.equal((await cardOf(page)).open, false, 'the breakdown is closed on load');
  await press(page, STAT, touch);
  await page.waitForSelector(CARD + ' .obs-score-total', { timeout: 5000 });
  const c = await cardOf(page);
  assert.equal(c.heading, 'Score breakdown');
  assert.ok(c.afterCard, 'the breakdown opens in the stat grid right after the Score card');
  assert.equal(c.total, '60 %');
  assert.deepEqual(c.deds, LAG_DEDS);
  assert.ok(c.minH >= 44, 'deduction under 44 px: ' + c.minH);
  const band = await bandColour(page, CARD + ' .obs-score-total', '--obs-score-warn');
  assert.equal(band.got, band.want, 'band colour');
  if (touch) {
    const w = await page.$eval(CARD, c => ({ right: c.getBoundingClientRect().right, scroll: c.scrollWidth - c.clientWidth, vw: document.documentElement.clientWidth }));
    assert.ok(w.right <= w.vw + 1 && w.scroll <= 0, 'the card fits the screen: ' + JSON.stringify(w));
  }
  await shot(page, 'detail-' + tag);

  // The help, then focus back on the deduction that opened it.
  const ded = CARD + ' .obs-score-ded[data-help="packets"]';
  await helpThenEscape(page, ded, 'packets', touch);
  assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.getAttribute('data-help')), 'packets', 'focus returns to the deduction');

  // One clock-skew request: the one the page made before M3 too.
  assert.equal(page._api.filter(p => p === '/api/observers/clock-skew').length, 1, JSON.stringify(page._api));

  for (const [id, total, check] of [
    [NEVER, '50 %', x => assert.deepEqual(x.deds, NEVER_DEDS)],
    [OFFLINE, '30 %', x => assert.ok(x.capped, 'the cap is explained')],
    [PERFECT, '100 %', x => assert.ok(x.none && x.deds.length === 0, 'nothing to fix')],
  ]) {
    await page.goto(base + '/#/observers/' + id);
    await page.waitForFunction(([s, want]) => { const t = document.querySelector(s + ' .obs-score-total'); return t && t.textContent === want; }, [CARD, total], { timeout: 20000 });
    const x = await cardOf(page);
    assert.ok(!x.img, 'no observer markup in the card');
    check(x);
  }
  assert.deepEqual(page._errors, []);
}

async function deepLink(page, base) {
  await page.goto(base + '/#/observers/' + NEVER + '?section=score');
  const focused = () => page.waitForFunction(() => {
    const a = document.activeElement;
    if (!a || a.id !== 'obsScoreHeading') return false;
    const r = a.getBoundingClientRect();
    return r.top >= 0 && r.bottom <= innerHeight;
  }, null, { timeout: 20000 });
  await focused();
  await page.reload();
  await focused();
  assert.ok((await page.evaluate(() => location.hash)).includes('section=score'));
  await page.goto(base + '/#/observers/' + NEVER);
  await page.waitForSelector(CARD + ' .obs-score-total', { state: 'attached', timeout: 20000 });
  await page.waitForTimeout(800);
  assert.notEqual(await page.evaluate(() => document.activeElement && document.activeElement.id), 'obsScoreHeading', 'no focus without the link');
  assert.equal((await cardOf(page)).open, false, 'no open breakdown without the link');
}

const mmScore = id => '.my-node-card[data-key="' + id + '"] [data-mnc-score-slot] .obs-score';

async function myMesh(page, base, theme, touch) {
  const tag = (touch ? 'phone-' : 'desktop-') + theme;
  await page.goto(base + '/#/home');
  await page.waitForFunction(sel => document.querySelectorAll(sel).length === 3, '.my-node-card [data-mnc-score-slot] .obs-score', { timeout: 30000 });
  const rows = await page.$$eval('.my-node-card[data-key]', cards => cards.map(c => {
    const row = c.querySelector('.mnc-observer-score');
    const prev = row && row.previousElementSibling;
    return { key: c.dataset.key, label: row && row.querySelector('strong').textContent, text: row && row.querySelector('.obs-score').textContent, after: prev && prev.querySelector('strong').textContent };
  }));
  const byKey = Object.fromEntries(rows.map(r => [r.key, r]));
  assert.equal(byKey[LAG].text, '60 %');
  assert.equal(byKey[NEVER].text, '50 %');
  assert.equal(byKey[PERFECT].text, '100 %');
  // No [title] above the score: on a phone #1461 turns a tap inside a
  // titled element that mentions "score" into a toast, and the breakdown
  // would never open. The tip is on the label.
  assert.deepEqual(await page.$$eval('[data-mnc-score-slot] .obs-score', ss => ss.map(s => !!s.closest('[title]'))), [false, false, false]);
  for (const r of rows) {
    assert.equal(r.label, 'Score');
    assert.equal(r.after, 'Position', 'the Score row follows Position');
  }
  // One bulk clock-skew call for every card, and nothing per observer.
  assert.equal(page._api.filter(p => p === '/api/observers/clock-skew').length, 1, JSON.stringify(page._api));
  assert.deepEqual(page._api.filter(p => /^\/api\/observers\/[0-9a-fA-F]{8,}/.test(p)), [], 'no per-observer request');
  const band = await page.evaluate(sel => {
    const s = document.querySelector(sel);
    const probe = document.createElement('span');
    probe.style.color = 'var(--obs-score-warn)';
    document.body.appendChild(probe);
    const want = getComputedStyle(probe).color;
    probe.remove();
    return { got: getComputedStyle(s).getPropertyValue('--obs-score-band').trim(), want, bg: getComputedStyle(s).backgroundImage };
  }, mmScore(LAG));
  assert.ok(band.bg.includes(band.want), 'the bar uses --obs-score-warn: ' + JSON.stringify(band));
  if (touch) await noSideScroll(page);
  await shot(page, 'mymesh-' + tag);

  const hash = await page.evaluate(() => location.hash);
  await press(page, mmScore(LAG), touch);
  await page.waitForSelector(BD + '[open]', { timeout: 5000 });
  const bd = await page.$eval(BD, d => [...d.querySelectorAll('.obs-score-ded')].map(b => [b.querySelector('.obs-score-ded-label').textContent, b.getAttribute('data-help')]));
  assert.deepEqual(bd, LAG_DEDS);
  assert.equal(await page.evaluate(() => location.hash), hash, 'the route did not change');
  assert.equal(await page.$eval('#homeHealth', h => h.classList.contains('visible')), false, 'the card did not open its health');
  if (touch) {
    const box = await page.$eval(BD, d => { const r = d.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, vw: innerWidth, vh: innerHeight }; });
    assert.ok(box.top >= 0 && box.bottom <= box.vh + 1 && box.left >= 0 && box.right <= box.vw + 1, 'the sheet is inside the screen: ' + JSON.stringify(box));
  }
  await shot(page, 'mymesh-breakdown-' + tag);
  await helpThenEscape(page, BD + ' .obs-score-ded[data-help="neighbors"]', 'neighbors', touch);
  assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.classList.contains('obs-score')), true, 'focus returns to the score');

  // The client cache would hide a per-card call from the network count,
  // so count the api() calls of one more grid render: still one.
  if (!touch) {
    await page.evaluate(() => {
      const orig = window.api;
      window.__mmCalls = null;
      window.api = function (p) { if (window.__mmCalls) window.__mmCalls.push(p); return orig.apply(this, arguments); };
      // The persistent navigation link yields to the new page's heading.
      document.querySelector('.nav-link[data-route="home"]').focus();
      location.hash = '#/tools';
    });
    await page.waitForSelector('.tools-landing > h2:focus', { timeout: 5000 });
    await page.evaluate(() => {
      // Hold just the frames queued by this hashchange. A warm Home can
      // resolve its cached scores before the router's heading-focus frame.
      const raf = window.requestAnimationFrame.bind(window);
      const pending = [];
      let released = false;
      window.requestAnimationFrame = cb => raf(time => {
        if (released) cb(time);
        else pending.push(cb);
      });
      window.__releaseHomeFrame = () => new Promise(resolve => {
        released = true;
        window.requestAnimationFrame = raf;
        pending.forEach(cb => raf(cb));
        raf(resolve);
      });
      window.__mmCalls = [];
      location.hash = '#/home';
    });
    await page.waitForFunction(sel => document.querySelectorAll(sel).length === 3, '.my-node-card [data-mnc-score-slot] .obs-score', { timeout: 30000, polling: 20 });
    const calls = await page.evaluate(() => window.__mmCalls);
    assert.equal(calls.filter(p => p === '/observers/clock-skew').length, 1, 'one clock-skew api() call per render: ' + JSON.stringify(calls));
    assert.deepEqual(calls.filter(p => /^\/observers\/[0-9a-fA-F]{8,}/.test(p)), [], 'no per-observer api() call');
  }

  if (!touch) {
    await routeFocused(page);
    await page.focus(mmScore(NEVER));
    await page.evaluate(() => window.__releaseHomeFrame());
    assert.ok(await page.locator(mmScore(NEVER)).evaluate(el => el === document.activeElement),
      'the pending route frame preserves focus on the score');
    await page.keyboard.press('Enter');
    await page.waitForSelector(BD + '[open]', { timeout: 5000 });
    assert.equal(await page.$eval(BD, d => d.querySelector('.obs-score-total').textContent), '50 %');
    await page.keyboard.press('Escape');
    await page.waitForFunction(sel => !document.querySelector(sel), ANY_DLG, { timeout: 5000 });
    assert.equal(await page.$eval('#homeHealth', h => h.classList.contains('visible')), false, 'Enter did not open the health');
  }
  assert.deepEqual(page._errors, []);
}

// Holds every clock-skew request until release() (later routes win over
// newPage's stub). Nothing resolves it by itself: a grid that waits on it
// never draws.
async function holdClock(page) {
  const held = [];
  let released = false;
  await page.context().route('**/api/observers/clock-skew*', r => {
    if (released) return r.fulfill({ contentType: 'application/json', body: JSON.stringify(SKEW) });
    held.push(r);
  });
  return {
    held,
    release: async () => {
      released = true;
      for (const r of held.splice(0)) await r.fulfill({ contentType: 'application/json', body: JSON.stringify(SKEW) });
    },
  };
}

async function heldClock(browser, base) {
  // The detail card: Loading… while the answer is held, then the score.
  let page = await newPage(browser, 'light', PHONE, true);
  try {
    const clock = await holdClock(page);
    await page.goto(base + '/#/observers/' + LAG);
    await page.waitForSelector(CARD + ' .obs-score-loading', { state: 'attached', timeout: 20000 });
    assert.ok(clock.held.length >= 1, 'the clock-skew answer is held');
    const c = await cardOf(page);
    assert.equal(c.total, null, 'no number while loading');
    assert.equal(await page.$eval(CARD + ' .obs-score-loading', e => e.textContent), 'Loading…');
    assert.equal(await page.$$eval(CARD + ' .obs-score-unavailable', e => e.length), 0, 'not "No score" while loading');
    await shot(page, 'detail-held-clock');
    await clock.release();
    await page.waitForFunction(s => { const t = document.querySelector(s + ' .obs-score-total'); return t && t.textContent === '60 %'; }, CARD, { timeout: 20000 });
    assert.equal(await page.$$eval(CARD + ' .obs-score-loading', e => e.length), 0);
    assert.deepEqual(page._errors, []);
  } finally { await page.context().close(); }

  // My Mesh: the cards are drawn while the answer is held.
  page = await newPage(browser, 'light', PHONE, true, [LAG, NEVER, PERFECT], true);
  try {
    const clock = await holdClock(page);
    await page.goto(base + '/#/home');
    await page.waitForFunction(() => document.querySelectorAll('.my-node-card[data-key] .mnc-name').length === 3, null, { timeout: 20000 });
    assert.ok(clock.held.length >= 1, 'the cards were drawn while the clock-skew answer was held');
    const slots = await page.$$eval('[data-mnc-score-slot]', ss => ss.map(s => ({ text: s.textContent, busy: s.getAttribute('aria-busy'), score: !!s.querySelector('.obs-score') })));
    assert.equal(slots.length, 3);
    for (const sl of slots) assert.deepEqual(sl, { text: 'Loading…', busy: 'true', score: false });
    assert.ok(!/Loading your nodes/.test(await page.$eval('#myNodesGrid', g => g.textContent)));
    await noSideScroll(page);
    await shot(page, 'mymesh-held-clock');
    await clock.release();
    await page.waitForFunction(sel => document.querySelectorAll(sel).length === 3, '.my-node-card [data-mnc-score-slot] .obs-score', { timeout: 20000 });
    const got = await page.$$eval('.my-node-card[data-key]', cs => Object.fromEntries(cs.map(c => [c.dataset.key, c.querySelector('[data-mnc-score-slot]').textContent])));
    assert.deepEqual(got, { [LAG]: '60 %', [NEVER]: '50 %', [PERFECT]: '100 %' });
    assert.equal(await page.$$eval('[data-mnc-score-slot][aria-busy]', e => e.length), 0);
    assert.equal(page._api.filter(p => p === '/api/observers/clock-skew').length, 1, JSON.stringify(page._api));
    // The filled-in score still opens its breakdown, not the card's health.
    await press(page, mmScore(LAG), true);
    await page.waitForSelector(BD + '[open]', { timeout: 5000 });
    assert.equal(await page.$eval('#homeHealth', h => h.classList.contains('visible')), false);
    assert.deepEqual(page._errors, []);
  } finally { await page.context().close(); }

  // A 500: the cards, and the scores without Clock (LAG 70 % instead of 60 %).
  page = await newPage(browser, 'light', PHONE, true, [LAG, NEVER, PERFECT], true);
  try {
    await page.context().route('**/api/observers/clock-skew*', r => r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"x"}' }));
    await page.goto(base + '/#/home');
    await page.waitForFunction(sel => document.querySelectorAll(sel).length === 3, '.my-node-card [data-mnc-score-slot] .obs-score', { timeout: 20000 });
    assert.equal(await page.$eval(mmScore(LAG), e => e.textContent), '70 %');
    assert.deepEqual(page._errors, []);
  } finally { await page.context().close(); }
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1183-m3-'));
  console.log('\n=== #1183 M3 observer score: detail page and My Mesh E2E ===');
  const srv = await startServer(serverBin, dir, {}, SEED);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  try {
    for (const theme of ['light', 'dark']) {
      for (const touch of [false, true]) {
        const vp = touch ? PHONE : DESK;
        await step('detail ' + vp.width + 'x' + vp.height + (touch ? ' touch ' : ' ') + theme + ': the Score card, its breakdown and help', async () => {
          const page = await newPage(browser, theme, vp, touch);
          try { await detail(page, srv.base, theme, touch); }
          finally { await page.context().close(); }
        });
      }
    }
    for (const [vp, touch] of [[DESK, false], [PHONE, true]]) {
      await step('deep link ' + vp.width + 'x' + vp.height + ': ?section=score focuses the card, a reload restores it', async () => {
        const page = await newPage(browser, 'light', vp, touch);
        try { await deepLink(page, srv.base); }
        finally { await page.context().close(); }
      });
    }
    for (const theme of ['light', 'dark']) {
      for (const touch of [false, true]) {
        const vp = touch ? PHONE : DESK;
        await step('My Mesh ' + vp.width + 'x' + vp.height + (touch ? ' touch ' : ' ') + theme + ': the Score row, one clock request, the breakdown', async () => {
          const page = await newPage(browser, theme, vp, touch, [LAG, NEVER, PERFECT], true);
          try { await myMesh(page, srv.base, theme, touch); }
          finally { await page.context().close(); }
        });
      }
    }
    await step('held clock-skew answer 375x560 touch: the cards do not wait, the scores fill in (review F1, N1)', async () => {
      await heldClock(browser, srv.base);
    });
  } finally {
    await browser.close();
    await stop(srv.child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed) process.exit(1);
}

main().catch(e => { console.error(e); process.exit(1); });
