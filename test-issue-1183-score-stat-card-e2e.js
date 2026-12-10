/**
 * #1183 follow-up — the observer detail page's score is a stat card in the
 * grid, its breakdown on demand. On its own Go server through the #1055
 * harness (tests/e2e-1055-live.js), seeded with
 * test-fixtures/seed-1183-observer-score.sql (M2's seed; the scores are
 * calculated by hand in its header). /api/observers/clock-skew is stubbed
 * with page.route (the fixture cannot calibrate clocks).
 *
 *   1. 1280x800 and 375x560 with touch (real taps), light and dark, and
 *      360x640 with touch, light, cold start: no Score panel above the grid
 *      and none open on load; the
 *      Score card is a <button> in .obs-info-grid right after Status, with
 *      "Score", "60 %", the band's bar (--obs-score-warn) and "3 things to
 *      fix", aria-expanded false and aria-controls the panel; a press opens
 *      the breakdown inside the grid right after the card, on the row below
 *      it, as wide as the grid and with its heading on screen (review
 *      finding 1: on a one-column phone grid it opened ~1,300 px below the
 *      screen), writes
 *      ?section=score with no history entry; a deduction opens its help and
 *      Escape returns focus to it; a second press closes the panel and drops
 *      ?section=score. On the phone the card sits inside its grid column and
 *      the open panel scrolls nothing sideways.
 *   2. Keyboard (1280x800): Enter and Space toggle the card.
 *   3. #/observers/{id}?section=score, both sizes: the panel is open right
 *      below the card, the card says so, the panel heading has focus and is
 *      in view.
 *   4. A held clock-skew answer: the card says Loading…, the deep-linked
 *      panel stays open while the score fills in, and the card keeps focus.
 *   5. PERFECT: "100 %", "Nothing to fix".
 *   6. Fix round 2, finding 2: the cold phone path (#/observers, tap the
 *      row, the slide-over's "Open full detail →", then a tap on the Score
 *      card where it sits, not centred) at 375x560 and 360x640: the panel
 *      scrolls into view (block 'nearest'), clear of the top bar and the
 *      bottom nav, and its heading takes focus, and the card's value stays
 *      clear of the top bar. Also from a position the card never lands on:
 *      half under the bottom nav (375x560, tapped on the strip above it)
 *      and right under the top bar (360x640); and instantly under
 *      prefers-reduced-motion. A press while the score is Loading… moves
 *      focus to the heading, and the filled panel's heading keeps it.
 *   7. Fix round 2, finding 1: on a second server seeded with
 *      test-fixtures/seed-1197-placement-list.sql, at 1280, 1024, 768 and
 *      375 px: with the #1197 placement list open and the score closed, the
 *      score open and the list closed, and both open, the cards' visual
 *      order is their DOM order and their DOM order never changes (no
 *      dense packing pulling Model ahead of Position), and the open panel
 *      is the row right after the Score card's row; with the score open
 *      on a multi-column grid, Relay, Region and Position stay on the Score
 *      card's row.
 *
 * Env: CORESCOPE_SERVER_BIN, CORESCOPE_MIGRATE_BIN (built binaries),
 * optional E2E_FIXTURE_DB, E2E_PORT_BASE, SCREENSHOT_DIR, CHROMIUM_PATH.
 *   node test-issue-1183-score-stat-card-e2e.js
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
const SEED = 'test-fixtures/seed-1183-observer-score.sql';
const SEED_1197 = 'test-fixtures/seed-1197-placement-list.sql';
const APPROX = '1197c10000000000000000000000000000000000000000000000000000000001';
const PLACEMENT = 'details[data-testid="obs-placement"]';
const HEADING = '#obsScoreHeading';
const SKEW = [
  { observerID: LAG, offsetSec: 4000, samples: 6 },
  { observerID: NEVER, offsetSec: 400, samples: 3 },
];
const STAT = '[data-testid="obs-detail-score-card"]';
const PANEL = '#obsScoreRegion';
const BREAKDOWN = '[data-testid="obs-detail-score"]';
const HELP = 'dialog[data-testid="obs-help"]';
const ANY_DLG = 'dialog.obs-pos-help';
const PHONE = { width: 375, height: 560 };
const SMALL = { width: 360, height: 640 };
const DESK = { width: 1280, height: 800 };

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.error('  ❌ ' + name + ': ' + (e && e.stack || e)); }
}

// Touch without isMobile, as the M3 suite does: the detail header is wider
// than 375 px on master already and isMobile would zoom the page out.
async function newPage(browser, theme, viewport, touch, extra) {
  const context = await browser.newContext(Object.assign({ viewport, hasTouch: !!touch, serviceWorkers: 'block' }, extra));
  await context.addInitScript(t => {
    if (sessionStorage.getItem('e2e1183card')) return;
    sessionStorage.setItem('e2e1183card', '1');
    localStorage.setItem('meshcore-theme', t);
    localStorage.setItem('meshcore-user-level', 'experienced');
    ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
      .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
  }, theme);
  await context.route('**/api/observers/clock-skew*', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify(SKEW) }));
  const page = await context.newPage();
  page._errors = [];
  page.on('pageerror', e => page._errors.push(String(e)));
  return page;
}

async function shot(page, name) {
  if (!SHOTS) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(SHOTS, '1183-card-' + name + '.png') });
}

async function press(page, sel, touch) {
  if (touch) {
    await page.$eval(sel, b => b.scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(300);
    await tapWhenSettled(page, sel, { minHeight: 44 });
  } else {
    await page.click(sel);
  }
}

const waitValue = (page, want) => page.waitForFunction(([s, w]) => {
  const v = document.querySelector(s + ' .obs-score-stat-value');
  return v && v.textContent === w;
}, [STAT, want], { timeout: 20000 });

// Where the card and the panel are, and what they say.
async function layout(page) {
  return page.evaluate(([stat, panel]) => {
    const grid = document.querySelector('.obs-info-grid');
    const card = document.querySelector(stat);
    const region = document.querySelector(panel);
    const g = grid.getBoundingClientRect(), c = card.getBoundingClientRect(), r = region.getBoundingClientRect();
    const prev = card.previousElementSibling;
    const head = region.querySelector('h3');
    const h = head ? head.getBoundingClientRect() : null;
    return {
      inGrid: card.parentElement === grid,
      tag: card.tagName,
      afterStatus: !!(prev && prev.querySelector('.stat-label') && prev.querySelector('.stat-label').textContent === 'Status'),
      label: card.querySelector('.stat-label').textContent,
      value: card.querySelector('.obs-score-stat-value').textContent,
      hint: card.querySelector('.obs-score-stat-hint').textContent.trim(),
      expanded: card.getAttribute('aria-expanded'),
      controls: card.getAttribute('aria-controls'),
      // Nothing of the score's breakdown before the grid (the old top panel).
      scoreAbove: [...document.querySelectorAll('.obs-score-card, ' + panel)]
        .some(e => !!(e.compareDocumentPosition(grid) & Node.DOCUMENT_POSITION_FOLLOWING)),
      panelVisible: !region.hidden && r.height > 0 && getComputedStyle(region).display !== 'none',
      // Next to the card: the grid item right after it, starting on the row
      // below it (one 12 px grid gap under the card's row).
      panelAfterCard: region.parentElement === grid && card.nextElementSibling === region,
      panelGap: Math.round(r.top - c.bottom),
      headingInView: !!h && h.top >= 0 && h.bottom <= innerHeight,
      panelTop: Math.round(r.top), vh: innerHeight,
      panelWidth: Math.round(r.width), gridWidth: Math.round(g.width),
      card: { left: c.left, right: c.right, width: c.width, height: c.height, scroll: card.scrollWidth - card.clientWidth },
      vw: document.documentElement.clientWidth,
    };
  }, [STAT, PANEL]);
}

async function bandColour(page) {
  return page.evaluate(s => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--obs-score-warn)';
    document.body.appendChild(probe);
    const want = getComputedStyle(probe).color;
    probe.remove();
    return { got: getComputedStyle(document.querySelector(s + ' .obs-score-stat-value')).borderBottomColor, want };
  }, STAT);
}

// The detail header ("Compare with…", #1640) is 491 px wide at 375 px on
// master already, so the page as a whole scrolls sideways before this
// change. What this change owns: the card and the open panel stay inside
// the screen, scroll nothing themselves, and opening the panel does not
// widen the page.
async function fitsScreen(page) {
  const w = await page.evaluate(([stat, panel]) => {
    const vw = document.documentElement.clientWidth;
    const box = e => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, scroll: e.scrollWidth - e.clientWidth }; };
    const out = { vw, card: box(document.querySelector(stat)) };
    const region = document.querySelector(panel);
    if (!region.hidden) {
      out.panel = box(region);
      out.inner = [...region.querySelectorAll('*')].filter(e => e.getBoundingClientRect().right > vw + 1).map(e => e.className).slice(0, 5);
    }
    return out;
  }, [STAT, PANEL]);
  for (const k of ['card', 'panel']) {
    if (!w[k]) continue;
    assert.ok(w[k].left >= 0 && w[k].right <= w.vw + 1 && w[k].scroll <= 0, k + ' sideways: ' + JSON.stringify(w));
  }
  assert.deepEqual(w.inner || [], [], 'nothing in the panel reaches past the screen');
}
const pageWidth = page => page.evaluate(() => document.documentElement.scrollWidth);

// The open panel sits right below the card, its heading on screen.
function assertNextToCard(l) {
  assert.ok(l.panelVisible, 'the breakdown is open: ' + JSON.stringify(l));
  assert.ok(l.headingInView, 'the breakdown heading is in the viewport: ' + JSON.stringify(l));
  assert.ok(l.panelGap >= 0 && l.panelGap <= 13, 'the breakdown starts right below the card: ' + JSON.stringify(l));
  assert.ok(l.panelAfterCard, 'the breakdown follows the Score card in the grid: ' + JSON.stringify(l));
}

async function cardFlow(page, base, theme, touch, vp) {
  const tag = (touch ? 'phone-' + (vp && vp.width !== PHONE.width ? vp.width + '-' : '') : 'desktop-') + theme;
  await page.goto(base + '/#/observers/' + LAG);
  await waitValue(page, '60 %');
  let l = await layout(page);
  assert.equal(l.scoreAbove, false, 'no score panel above the grid');
  assert.equal(l.panelVisible, false, 'the breakdown is closed on load');
  assert.ok(l.inGrid, 'the Score card is in .obs-info-grid');
  assert.equal(l.tag, 'BUTTON');
  assert.ok(l.afterStatus, 'the Score card follows Status');
  assert.deepEqual([l.label, l.value, l.hint, l.expanded, l.controls], ['Score', '60 %', '3 things to fix', 'false', 'obsScoreRegion']);
  const band = await bandColour(page);
  assert.equal(band.got, band.want, 'the bar is --obs-score-warn');
  assert.ok(l.card.height >= 44, 'the card is a 44 px target: ' + l.card.height);
  if (touch) await fitsScreen(page);
  const widthClosed = await pageWidth(page);
  await shot(page, 'closed-' + tag);

  const hist = await page.evaluate(() => history.length);
  await press(page, STAT, touch);
  await page.waitForFunction(s => !document.querySelector(s).hidden, PANEL, { timeout: 5000 });
  await revealed(page);
  l = await layout(page);
  assert.equal(l.expanded, 'true');
  assertNextToCard(l);
  assert.ok(Math.abs(l.panelWidth - l.gridWidth) <= 1, 'the panel is as wide as the grid: ' + l.panelWidth + ' vs ' + l.gridWidth);
  assert.ok((await page.evaluate(() => location.hash)).endsWith('?section=score'), 'the link says the panel is open');
  assert.equal(await page.evaluate(() => history.length), hist, 'no history entry');
  assert.equal(await page.$eval(BREAKDOWN + ' h3', h => h.textContent), 'Score breakdown');
  assert.equal(await page.$eval(BREAKDOWN + ' .obs-score-total', t => t.textContent), '60 %');
  if (touch) await fitsScreen(page);
  assert.equal(await pageWidth(page), widthClosed, 'opening the panel does not widen the page');
  await shot(page, 'open-' + tag);

  // A deduction's help, then focus back on that deduction.
  const ded = BREAKDOWN + ' .obs-score-ded[data-help="packets"]';
  await press(page, ded, touch);
  await page.waitForSelector(HELP + '[open]', { timeout: 5000 });
  assert.equal(await page.$eval(HELP, d => d.getAttribute('data-topic')), 'packets');
  await page.keyboard.press('Escape');
  await page.waitForFunction(sel => !document.querySelector(sel), ANY_DLG, { timeout: 5000 });
  assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.getAttribute('data-help')), 'packets', 'focus returns to the deduction');

  await press(page, STAT, touch);
  await page.waitForFunction(s => document.querySelector(s).hidden, PANEL, { timeout: 5000 });
  l = await layout(page);
  assert.equal(l.expanded, 'false');
  assert.equal(l.panelVisible, false);
  assert.ok(!(await page.evaluate(() => location.hash)).includes('section='), 'the link drops ?section=score');
  assert.deepEqual(page._errors, []);
}

async function keyboard(page, base) {
  await page.goto(base + '/#/observers/' + LAG);
  await waitValue(page, '60 %');
  await page.focus(STAT);
  await page.keyboard.press('Enter');
  await page.waitForFunction(s => !document.querySelector(s).hidden, PANEL, { timeout: 5000 });
  assert.equal(await page.$eval(STAT, b => b.getAttribute('aria-expanded')), 'true');
  // Fix round 2: focus moves to the panel's heading (not tabbable), so Tab
  // goes on into the breakdown and Shift+Tab goes back to the card.
  await revealed(page);
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.getAttribute('data-help')), 'clock', 'Tab goes into the breakdown');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await page.evaluate(s => document.activeElement === document.querySelector(s), STAT), true, 'Shift+Tab returns to the card');
  await page.keyboard.press('Space');
  await page.waitForFunction(s => document.querySelector(s).hidden, PANEL, { timeout: 5000 });
  assert.equal(await page.$eval(STAT, b => b.getAttribute('aria-expanded')), 'false');
  assert.equal(await page.evaluate(s => document.activeElement === document.querySelector(s), STAT), true, 'focus stays on the card');
  assert.deepEqual(page._errors, []);
}

async function deepLink(page, base, tag) {
  await page.goto(base + '/#/observers/' + NEVER + '?section=score');
  await page.waitForFunction(() => {
    const a = document.activeElement;
    if (!a || a.id !== 'obsScoreHeading') return false;
    const r = a.getBoundingClientRect();
    return r.top >= 0 && r.bottom <= innerHeight;
  }, null, { timeout: 20000 });
  await waitValue(page, '50 %');
  const l = await layout(page);
  assert.equal(l.expanded, 'true');
  assertNextToCard(l);
  assert.equal(l.hint, '3 things to fix');
  await fitsScreen(page);
  await shot(page, 'deeplink-' + tag);
  assert.deepEqual(page._errors, []);
}

async function heldClock(browser, base) {
  const page = await newPage(browser, 'dark', PHONE, true);
  try {
    const held = [];
    let released = false;
    await page.context().route('**/api/observers/clock-skew*', r => {
      if (released) return r.fulfill({ contentType: 'application/json', body: JSON.stringify(SKEW) });
      held.push(r);
    });
    await page.goto(base + '/#/observers/' + LAG + '?section=score');
    await waitValue(page, 'Loading…');
    assert.ok(held.length >= 1, 'the clock-skew answer is held');
    let l = await layout(page);
    assert.deepEqual([l.hint, l.expanded, l.panelVisible], ['', 'true', true]);
    assert.equal(await page.$eval(BREAKDOWN + ' .obs-score-loading', e => e.textContent), 'Loading…');
    await page.focus(STAT);
    released = true;
    for (const r of held.splice(0)) await r.fulfill({ contentType: 'application/json', body: JSON.stringify(SKEW) });
    await waitValue(page, '60 %');
    l = await layout(page);
    assert.deepEqual([l.hint, l.expanded, l.panelVisible, l.inGrid, l.afterStatus], ['3 things to fix', 'true', true, true, true]);
    assert.equal(await page.$$eval(STAT, e => e.length), 1, 'one Score card');
    assert.equal(await page.evaluate(s => document.activeElement === document.querySelector(s), STAT), true, 'the card keeps focus when the score fills in');
    assert.deepEqual(page._errors, []);
  } finally { await page.context().close(); }
}

async function perfect(page, base) {
  await page.goto(base + '/#/observers/' + PERFECT);
  await waitValue(page, '100 %');
  const l = await layout(page);
  assert.equal(l.hint, 'Nothing to fix');
  assert.equal(l.panelVisible, false);
}

// Where the panel heading is against what covers the page: the sticky top
// bar above, the phone's bottom nav below (absent or hidden on desktop).
async function headingSpot(page) {
  return page.evaluate(([h, panel]) => {
    const head = document.querySelector(h);
    const r = head ? head.getBoundingClientRect() : null;
    const top = document.querySelector('.top-nav');
    const nav = document.querySelector('.bottom-nav');
    const navBox = nav && nav.getClientRects().length && getComputedStyle(nav).display !== 'none' ? nav.getBoundingClientRect() : null;
    const ceil = top ? Math.max(0, top.getBoundingClientRect().bottom) : 0;
    const floor = navBox && navBox.height > 0 ? Math.min(innerHeight, navBox.top) : innerHeight;
    return {
      head: r && { top: Math.round(r.top), bottom: Math.round(r.bottom) }, ceil: Math.round(ceil), floor: Math.round(floor),
      clear: !!r && r.top >= ceil - 1 && r.bottom <= floor + 1,
      focused: !!head && document.activeElement === head,
      open: !document.querySelector(panel).hidden,
      y: Math.round(scrollY),
    };
  }, [HEADING, PANEL]);
}

// The opened panel has scrolled into view and its heading has focus. The
// scroll is smooth, so wait for the heading to be clear and hold still.
async function revealed(page) {
  let last = null, spot = null;
  for (let n = 0; n < 50; n++) {
    spot = await headingSpot(page);
    if (spot.open && spot.focused && spot.clear && last && last.y === spot.y) return spot;
    last = spot;
    await page.waitForTimeout(100);
  }
  assert.fail('the opened panel is not in view with its heading focused: ' + JSON.stringify(spot));
}

// A finger on the Score card where it is: no centring. If the card is not
// wholly between the top bar and the bottom nav, scroll the least a user
// would. edge (review nit 3), a position the card never lands on:
// 'nav': its lower half is under the bottom nav and the finger lands on the
// strip right above the nav, the worst place for a panel that opens below
// it (the least scroll leaves the card wholly above the nav). 'top': its
// top edge right under the top bar, for a size where the card lands on the
// nav's edge at scroll 0 and cannot be pushed lower (360x640).
async function tapInPlace(page, edge) {
  let prev = null, b = null;
  for (let n = 0; n < 50; n++) {
    b = await page.$eval(STAT, e => { const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; });
    if (prev && prev.top === b.top) break;
    prev = b;
    await page.waitForTimeout(100);
  }
  const moved = await page.evaluate(([sel, edge]) => {
    const card = document.querySelector(sel);
    const r = card.getBoundingClientRect();
    const top = document.querySelector('.top-nav');
    const nav = document.querySelector('.bottom-nav');
    const ceil = top ? top.getBoundingClientRect().bottom : 0;
    const floor = nav && nav.getClientRects().length && getComputedStyle(nav).display !== 'none' ? nav.getBoundingClientRect().top : innerHeight;
    let dy = 0;
    if (edge === 'nav') dy = r.top + r.height / 2 - floor;
    else if (edge === 'top') dy = r.top - (ceil + 2);
    else if (r.bottom > floor) dy = r.bottom - (floor - 2);
    else if (r.top < ceil) dy = r.top - (ceil + 2);
    if (dy) window.scrollBy({ top: dy, behavior: 'instant' });
    return Math.round(dy);
  }, [STAT, edge || '']);
  await page.waitForTimeout(150);
  const at = await page.$eval(STAT, e => {
    const r = e.getBoundingClientRect();
    const nav = document.querySelector('.bottom-nav');
    const floor = nav && nav.getClientRects().length && getComputedStyle(nav).display !== 'none' ? nav.getBoundingClientRect().top : innerHeight;
    // The middle of the card's uncovered part.
    const x = r.left + r.width / 2, y = (r.top + Math.min(r.bottom, floor)) / 2;
    const hit = document.elementFromPoint(x, y);
    const top = document.querySelector('.top-nav');
    return { x, y, onCard: !!hit && e.contains(hit), top: Math.round(r.top), bottom: Math.round(r.bottom), floor: Math.round(floor), ceil: top ? Math.round(top.getBoundingClientRect().bottom) : 0 };
  });
  assert.ok(at.onCard, 'the Score card is uncovered where the finger lands: ' + JSON.stringify(at));
  if (edge === 'nav') {
    assert.ok(at.bottom > at.floor && at.floor - at.top >= 44, 'the card straddles the bottom nav, a 44 px strip above it: ' + JSON.stringify(at));
  } else if (edge === 'top') {
    assert.ok(Math.abs(at.top - at.ceil - 2) <= 1 && at.bottom < at.floor - 100, 'the card is right under the top bar, well above the nav: ' + JSON.stringify(at));
  } else {
    assert.ok(at.bottom <= at.floor, 'where it lands, the card is wholly above the bottom nav: ' + JSON.stringify(at));
  }
  await page.touchscreen.tap(at.x, at.y);
  return Object.assign(at, { moved });
}

// Finding 2: the real phone path, cold, and a tap on the card where it is.
async function coldPhonePath(page, base, edge) {
  await page.goto(base + '/#/observers');
  const row = '#obsTable tbody tr[data-observer-id="' + LAG + '"]';
  await page.waitForSelector(row, { timeout: 20000 });
  await page.$eval(row, r => r.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(600);
  await tapWhenSettled(page, row + ' [data-testid="obs-cell-name"]', { minHeight: 20 });
  const full = 'a.btn-primary[href="#/observers/' + LAG + '"]';
  await page.waitForSelector(full, { timeout: 5000 });
  await tapWhenSettled(page, full, { minHeight: 20 });
  await page.waitForFunction(id => location.hash === '#/observers/' + id, LAG, { timeout: 5000 });
  await page.waitForFunction(() => !window.SlideOver || !window.SlideOver.isOpen(), null, { timeout: 5000 });
  await waitValue(page, '60 %');
  const at = await tapInPlace(page, edge);
  await page.waitForFunction(s => !document.querySelector(s).hidden, PANEL, { timeout: 5000 });
  const spot = await revealed(page);
  // A panel that fits between the top bar and the bottom nav is wholly
  // clear of both (its scroll-margin), not cut off under the nav.
  const box = await page.$eval(PANEL, e => { const r = e.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom) }; });
  if (box.bottom - box.top <= spot.floor - spot.ceil) {
    assert.ok(box.top >= spot.ceil - 1 && box.bottom <= spot.floor + 1, 'the whole panel is clear of the top bar and the bottom nav: ' + JSON.stringify({ box, spot }));
  }
  spot.panel = box;
  // Review note 4: the card above the panel may be partly under the top
  // bar, but its value stays readable.
  spot.value = await page.$eval(STAT + ' .obs-score-stat-value', e => { const r = e.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom) }; });
  assert.ok(spot.value.top >= spot.ceil - 1, 'the card\'s value is clear of the top bar: ' + JSON.stringify(spot));
  const l = await layout(page);
  assert.equal(l.expanded, 'true');
  assert.ok(l.panelAfterCard, 'the breakdown follows the Score card: ' + JSON.stringify(l));
  assert.ok(l.panelGap >= 0 && l.panelGap <= 13, 'the breakdown starts right below the card: ' + JSON.stringify(l));
  assert.deepEqual(page._errors, []);
  return { at, spot };
}

// Reduced motion: the panel is in view at once, not after a smooth scroll.
async function reducedMotionTap(page, base) {
  await page.goto(base + '/#/observers/' + LAG);
  await waitValue(page, '60 %');
  await tapInPlace(page, 'nav');
  await page.waitForFunction(s => !document.querySelector(s).hidden, PANEL, { timeout: 5000 });
  const spot = await page.evaluate(() => new Promise(r => requestAnimationFrame(() => r(scrollY))));
  const first = await headingSpot(page);
  assert.ok(first.clear && first.focused, 'in view on the first frame: ' + JSON.stringify({ spot, first }));
  await page.waitForTimeout(500);
  assert.equal((await headingSpot(page)).y, first.y, 'no scroll after the first frame');
}

// Review nit 1 (block 'nearest', not 'start'): where the opened panel
// already fits on screen (1280x800, 768x1024), a click scrolls nothing and
// the clicked card stays in view. With block 'start' the page scrolls
// ~240-280 px and the card goes under the top bar.
async function noScrollWhenItFits(page, base) {
  await page.goto(base + '/#/observers/' + LAG);
  await waitValue(page, '60 %');
  const y0 = await page.evaluate(() => scrollY);
  await page.click(STAT);
  await page.waitForFunction(s => !document.querySelector(s).hidden, PANEL, { timeout: 5000 });
  const spot = await revealed(page);
  // A smooth scroll would have started by now; give it time to move.
  await page.waitForTimeout(400);
  const after = await page.evaluate(([stat, panel, ceilSel]) => {
    const c = document.querySelector(stat).getBoundingClientRect();
    const r = document.querySelector(panel).getBoundingClientRect();
    const top = document.querySelector(ceilSel);
    return { y: scrollY, card: { top: Math.round(c.top), bottom: Math.round(c.bottom) }, panelBottom: Math.round(r.bottom), ceil: top ? Math.round(top.getBoundingClientRect().bottom) : 0, vh: innerHeight };
  }, [STAT, PANEL, '.top-nav']);
  assert.ok(after.panelBottom <= after.vh, 'the panel fits without a scroll at this size: ' + JSON.stringify(after));
  assert.equal(after.y, y0, 'the click scrolls nothing (block nearest): ' + JSON.stringify(Object.assign({ y0 }, after, { spot })));
  assert.ok(after.card.top >= after.ceil && after.card.bottom <= after.vh, 'the clicked card stays in view: ' + JSON.stringify(after));
  assert.deepEqual(page._errors, []);
}

// A press while the score is Loading…: the heading takes focus, and keeps
// it when the panel is rebuilt with the score.
async function pressWhileLoading(browser, base) {
  const page = await newPage(browser, 'light', DESK, false);
  try {
    const held = [];
    let released = false;
    await page.context().route('**/api/observers/clock-skew*', r => {
      if (released) return r.fulfill({ contentType: 'application/json', body: JSON.stringify(SKEW) });
      held.push(r);
    });
    await page.goto(base + '/#/observers/' + LAG);
    await waitValue(page, 'Loading…');
    await page.click(STAT);
    await revealed(page);
    released = true;
    for (const r of held.splice(0)) await r.fulfill({ contentType: 'application/json', body: JSON.stringify(SKEW) });
    await waitValue(page, '60 %');
    await page.waitForSelector(BREAKDOWN + ' .obs-score-total', { timeout: 5000 });
    assert.equal(await page.evaluate(h => document.activeElement === document.querySelector(h), HEADING), true, 'the filled panel\'s heading has focus');
    assert.deepEqual(page._errors, []);
  } finally { await page.context().close(); }
}

// Finding 1: the grid's items, in DOM order and in visual order (row by
// row, left to right). Labels: the stat label, or "panel" for the score's
// breakdown; hidden items are not laid out and left out.
async function gridOrder(page) {
  return page.evaluate(() => {
    const grid = document.querySelector('.obs-info-grid');
    const items = [...grid.children].filter(e => !e.hidden && getComputedStyle(e).display !== 'none').map(e => {
      const r = e.getBoundingClientRect();
      const lab = e.id === 'obsScoreRegion' ? 'panel' : (e.querySelector('.stat-label') || {}).textContent || '?';
      return { lab, top: Math.round(r.top), left: Math.round(r.left) };
    });
    const visual = items.slice().sort((a, b) => (a.top - b.top) || (a.left - b.left));
    const row = lab => (items.find(i => i.lab === lab) || {}).top;
    const score = row('Score');
    return {
      dom: items.map(i => i.lab),
      // The cards only: the panel is a full row of its own, on the row
      // after the Score card's, whatever comes after the card in the DOM.
      visualCards: visual.filter(i => i.lab !== 'panel').map(i => i.lab),
      // Where the panel is in the visual order, and where it belongs: right
      // after the last item on the Score card's row.
      panelAt: visual.findIndex(i => i.lab === 'panel'),
      panelWant: items.some(i => i.lab === 'panel') ? visual.filter(i => i.lab !== 'panel' && i.top <= score).length : -1,
      cols: getComputedStyle(grid).gridTemplateColumns.split(' ').length,
      row: { score, relay: row('Relay'), region: row('Region'), position: row('Position'), panel: row('panel') },
      // The cards after Score that fit on its row (Status and Score take two
      // of the columns), and the row each one is on.
      rowMates: items.filter(i => i.lab !== 'panel').slice(2, Math.max(2, getComputedStyle(grid).gridTemplateColumns.split(' ').length)).map(i => ({ lab: i.lab, top: i.top })),
    };
  });
}

async function setPlacement(page, open) {
  await page.$eval(PLACEMENT, (d, o) => { d.open = o; }, open);
  await page.waitForFunction(([sel, o]) => document.querySelector(sel).open === o, [PLACEMENT, open]);
  await page.waitForTimeout(100);
}
async function setScore(page, open) {
  if (await page.$eval(PANEL, (r) => !r.hidden) !== open) await page.click(STAT);
  await page.waitForFunction(([sel, o]) => !document.querySelector(sel).hidden === o, [PANEL, open]);
  await page.waitForTimeout(100);
}

async function cardOrder(page, base, vp) {
  await page.goto(base + '/#/observers/' + APPROX);
  await page.waitForSelector(STAT + ' .obs-score-stat-value', { timeout: 20000 });
  await page.waitForSelector(PLACEMENT, { timeout: 20000 });
  await page.waitForFunction(s => !/Loading/.test(document.querySelector(s + ' .obs-score-stat-value').textContent), STAT, { timeout: 20000 });
  const base0 = await gridOrder(page);
  const dom0 = base0.dom;
  assert.deepEqual(base0.visualCards, dom0, vp.width + ' closed: visual = DOM ' + JSON.stringify(base0));
  assert.ok(dom0.indexOf('Position') === dom0.indexOf('Region') + 1, 'Position follows Region: ' + dom0);
  const withPanel = dom0.slice(0, dom0.indexOf('Score') + 1).concat('panel', dom0.slice(dom0.indexOf('Score') + 1));
  const states = [
    ['placement open, score closed', true, false, dom0],
    ['placement and score open', true, true, withPanel],
    ['score open, placement closed', false, true, withPanel],
    ['both closed again', false, false, dom0],
    ['score open first', false, true, withPanel],
    ['then the placement list', true, true, withPanel],
  ];
  for (const [name, placement, score, wantDom] of states) {
    await setScore(page, score);
    await setPlacement(page, placement);
    const o = await gridOrder(page);
    const tag = vp.width + 'x' + vp.height + ' ' + name + ': ';
    assert.deepEqual(o.dom, wantDom, tag + 'the cards keep their DOM order ' + JSON.stringify(o));
    assert.deepEqual(o.visualCards, o.dom.filter(x => x !== 'panel'), tag + 'the cards\' visual order = their DOM order ' + JSON.stringify(o));
    assert.equal(o.panelAt, o.panelWant, tag + 'the panel is the row right after the Score card\'s ' + JSON.stringify(o));
    if (score && o.cols > 1) {
      // Relay, Region and Position, as many as the columns hold (an open
      // Position card takes a row of its own), stay on the card's row.
      const mates = o.rowMates.filter(m => !(placement && m.lab === 'Position'));
      assert.ok(mates.length >= 1 && mates.every(m => m.top === o.row.score), tag + 'the cards after Score stay on its row ' + JSON.stringify(o.rowMates) + ' score ' + o.row.score);
      if (o.cols >= 5 && !placement) assert.deepEqual(mates.map(m => m.lab), ['Relay', 'Region', 'Position'], tag + JSON.stringify(mates));
      assert.ok(o.row.panel > o.row.score, tag + 'the panel is on the row below the card ' + JSON.stringify(o.row));
    }
    await shot(page, 'order-' + vp.width + '-' + name.replace(/[^a-z]+/g, '-'));
  }
  assert.deepEqual(page._errors, []);
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1183-card-'));
  console.log('\n=== #1183 follow-up: the Score card in the detail grid E2E ===');
  const srv = await startServer(serverBin, dir, {}, SEED);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  try {
    for (const [vp, touch, theme] of [[DESK, false, 'light'], [PHONE, true, 'light'], [DESK, false, 'dark'], [PHONE, true, 'dark'], [SMALL, true, 'light']]) {
      await step(vp.width + 'x' + vp.height + (touch ? ' touch ' : ' ') + theme + ': the card in the grid, the breakdown on demand next to it, help and focus', async () => {
        const page = await newPage(browser, theme, vp, touch);
        try { await cardFlow(page, srv.base, theme, touch, vp); }
        finally { await page.context().close(); }
      });
    }
    await step('1280x800 keyboard: Enter and Space toggle the card', async () => {
      const page = await newPage(browser, 'light', DESK, false);
      try { await keyboard(page, srv.base); }
      finally { await page.context().close(); }
    });
    for (const [vp, touch, theme] of [[DESK, false, 'dark'], [PHONE, true, 'light'], [SMALL, true, 'dark']]) {
      await step('deep link ' + vp.width + 'x' + vp.height + ' ' + theme + ': ?section=score opens the breakdown and focuses it', async () => {
        const page = await newPage(browser, theme, vp, touch);
        try { await deepLink(page, srv.base, (touch ? 'phone-' + vp.width + '-' : 'desktop-') + theme); }
        finally { await page.context().close(); }
      });
    }
    await step('held clock-skew answer 375x560 touch dark: Loading…, the open panel and the focus survive the fill-in', async () => {
      await heldClock(browser, srv.base);
    });
    await step('1280x800: a perfect observer says Nothing to fix', async () => {
      const page = await newPage(browser, 'light', DESK, false);
      try { await perfect(page, srv.base); }
      finally { await page.context().close(); }
    });
    const EDGE = { '': ', card where it lands', nav: ', card half under the bottom nav', top: ', card right under the top bar' };
    for (const [vp, theme, edge] of [[PHONE, 'light', ''], [SMALL, 'dark', ''], [PHONE, 'dark', 'nav'], [SMALL, 'light', 'top']]) {
      await step('cold phone path ' + vp.width + 'x' + vp.height + ' ' + theme + EDGE[edge] + ': the tapped panel scrolls into view and takes focus', async () => {
        const page = await newPage(browser, theme, vp, true);
        try {
          const r = await coldPhonePath(page, srv.base, edge);
          console.log('     tap at card ' + r.at.top + '-' + r.at.bottom + ' (scrolled ' + r.at.moved + ' px first); heading ' + r.spot.head.top + '-' + r.spot.head.bottom + ', panel ' + r.spot.panel.top + '-' + r.spot.panel.bottom + ', between ' + r.spot.ceil + ' and ' + r.spot.floor + '; card value ' + r.spot.value.top + '-' + r.spot.value.bottom);
          await shot(page, 'cold-' + vp.width + '-' + theme + (edge ? '-' + edge : ''));
        } finally { await page.context().close(); }
      });
    }
    await step('375x560 touch, prefers-reduced-motion: the panel is in view on the first frame', async () => {
      const page = await newPage(browser, 'light', PHONE, true, { reducedMotion: 'reduce' });
      try { await reducedMotionTap(page, srv.base); }
      finally { await page.context().close(); }
    });
    for (const vp of [DESK, { width: 768, height: 1024 }]) {
      await step(vp.width + 'x' + vp.height + ': a click on the card scrolls nothing when the panel fits (block nearest)', async () => {
        const page = await newPage(browser, 'light', vp, false);
        try { await noScrollWhenItFits(page, srv.base); }
        finally { await page.context().close(); }
      });
    }
    await step('1280x800: a press while Loading… focuses the heading, and the filled panel keeps it', async () => {
      await pressWhileLoading(browser, srv.base);
    });
  } finally {
    await stop(srv.child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // Finding 1 on the #1197 seed: an observer with an open-able placement list.
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1183-card-1197-'));
  const srv2 = await startServer(serverBin, dir2, {}, SEED_1197);
  try {
    for (const vp of [{ width: 1280, height: 900 }, { width: 1024, height: 900 }, { width: 768, height: 900 }, PHONE]) {
      await step('card order ' + vp.width + 'x' + vp.height + ': the placement list and the score panel move no card', async () => {
        const page = await newPage(browser, 'light', vp, false);
        try { await cardOrder(page, srv2.base, vp); }
        finally { await page.context().close(); }
      });
    }
  } finally {
    await browser.close();
    await stop(srv2.child);
    fs.rmSync(dir2, { recursive: true, force: true });
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed) process.exit(1);
}

main().catch(e => { console.error(e); process.exit(1); });
