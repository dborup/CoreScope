/**
 * E2E (#1618): the tables' "+N hidden" pill and its "hide" button work by
 * keyboard.
 *
 * On master, Enter on the focused "+N hidden" pill showed nothing and the
 * focus fell to <body>. TableResponsive re-applies after every render of the
 * rows (a MutationObserver on the tbody) and drew a new pill each time, so the
 * focus fell off the old one before the key press; a pill reached in time
 * removed itself on activation, and "hide" did the same.
 *
 * Every keyboard case starts cold (a new browser context) and uses real key
 * presses only: Tab until the pill has the focus (Escape closes the filter
 * box's suggestion list, whose Tab takes a suggestion), then a render of the
 * rows, then Enter or Space.
 *   1. Packets at 375x560 and 768x1024: a render keeps the focus on the pill;
 *      Enter shows the columns and puts the focus on "hide"; a render keeps it
 *      there; Enter hides them and puts it back on the pill; Space the same.
 *      Neither key sorts the table.
 *   2. Observers (the same TableResponsive) at 375x560, 768x1024 and
 *      1280x800: Enter and Space both ways, the focus on the button each time.
 *   3. Mouse and touch as before: a click at 768x1024 and a tap at 375x560
 *      (touch) show and hide the columns and move no focus to the new button.
 *   4. No page errors.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1618-hidden-pill-keyboard-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';

let passed = 0, failed = 0;
async function step(name, fn) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  const t0 = Date.now();
  const took = () => ` (${((Date.now() - t0) / 1000).toFixed(1)} s)`;
  try { await fn(); passed++; console.log('  ✓ ' + name + took()); }
  catch (e) { failed++; console.error('  ✗ ' + name + took() + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const PACKETS = { name: 'Packets', hash: '#/packets?timeWindow=180', table: '#pktTable', row: '#pktBody tr[data-entry-idx]' };
const OBSERVERS = { name: 'Observers', hash: '#/observers', table: '#obsTable', row: '#obsTable tbody tr td' };

async function open(browser, p, w, h, touch = false) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, hasTouch: touch, isMobile: touch });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(BASE + '/' + p.hash, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(p.row);
  await page.waitForSelector(p.table + ' thead .col-hidden-pill');
  // Count the renders of the rows: childList changes of the tbody, what
  // TableResponsive's MutationObserver re-applies on.
  await page.evaluate((sel) => {
    window.__rowRenders = 0;
    new MutationObserver(() => { window.__rowRenders++; }).observe(document.querySelector(sel + ' tbody'), { childList: true });
  }, p.table);
  return { ctx, page, errors };
}

// What has the focus: the reveal pill, the "hide" button, or another element.
function focusOf(page, p) {
  return page.evaluate((sel) => {
    const el = document.activeElement;
    if (!el || el === document.body) return 'body';
    if (!el.closest(sel)) return 'outside:' + el.tagName + '.' + el.className;
    if (el.classList.contains('col-rehide-pill')) return 'hide';
    if (el.classList.contains('col-hidden-pill')) return 'pill';
    return 'table:' + el.tagName;
  }, p.table);
}

// The table's state: header cells hidden by TableResponsive, the labels of the
// headers on screen, the pill's text and the sort marks.
function stateOf(page, p) {
  return page.evaluate((sel) => {
    const ths = Array.from(document.querySelectorAll(sel + ' thead > tr > th'));
    const pill = document.querySelector(sel + ' thead .col-hidden-pill:not(.col-rehide-pill)');
    return {
      hidden: ths.filter((th) => th.classList.contains('col-hidden')).length,
      shown: ths.filter((th) => th.getClientRects().length > 0).map((th) => th.childNodes[0] ? th.childNodes[0].textContent.trim() : '').join('|'),
      pill: pill ? pill.textContent : null,
      rehide: !!document.querySelector(sel + ' thead .col-rehide-pill'),
      sort: ths.map((th) => th.getAttribute('aria-sort') || '').join(','),
      hash: location.hash,
    };
  }, p.table);
}

// Tab from a cold page until the pill has the focus.
async function tabToPill(page, p) {
  for (let n = 0; n < 80; n++) {
    await page.keyboard.press('Tab');
    const f = await page.evaluate(() => {
      const el = document.activeElement;
      return { pill: !!(el && el.classList.contains('col-hidden-pill')), filter: !!(el && el.classList.contains('packet-filter-input')) };
    });
    if (f.pill) return n + 1;
    // The filter box's suggestion list takes Tab as "use this suggestion";
    // Escape closes it, as a keyboard user does.
    if (f.filter) await page.keyboard.press('Escape');
  }
  throw new Error('precondition: Tab never reached the ' + p.name + ' "+N hidden" pill');
}

// A render of the rows. Packets: a wheel over the list, down from the top
// half and up from further down (its virtual scroll draws other rows). Observers redraws its rows on live packets, which this
// server has none of: a row moved to the end stands in for that redraw
// (the same tbody change the MutationObserver re-applies on).
async function renderRows(page, p) {
  const before = await page.evaluate(() => window.__rowRenders);
  if (p === PACKETS) {
    // The middle of the list's scroll box, which stays on screen.
    const box = await page.locator('#pktLeft').boundingBox();
    await page.mouse.move(box.x + Math.min(box.width / 2, 100), box.y + box.height / 2);
    const top = await page.evaluate(() => document.querySelector('#pktLeft').scrollTop);
    await page.mouse.wheel(0, top < 1200 ? 1200 : -1200);
  } else {
    await page.evaluate((sel) => { const tb = document.querySelector(sel + ' tbody'); tb.appendChild(tb.firstElementChild); }, p.table);
  }
  await page.waitForFunction((n) => window.__rowRenders > n, before, { timeout: 5000 })
    .catch(() => { throw new Error('precondition: no render of the rows'); });
  await page.waitForTimeout(150);
}

async function keyboardBothWays(browser, p, w, h, { renders, keys }) {
  const { ctx, page, errors } = await open(browser, p, w, h);
  try {
    await tabToPill(page, p);
    const start = await stateOf(page, p);
    assert(start.hidden > 0 && start.pill, 'precondition: columns hidden: ' + JSON.stringify(start));
    if (renders) {
      await renderRows(page, p);
      assert((await focusOf(page, p)) === 'pill', 'a render of the rows took the focus off the pill: ' + await focusOf(page, p));
      assert((await stateOf(page, p)).pill === start.pill, 'the pill says the same');
    }
    for (const key of keys) {
      const label = key === ' ' ? 'Space' : key;
      await page.keyboard.press(key);
      await page.waitForTimeout(150);
      const shown = await stateOf(page, p);
      assert(shown.hidden === 0, label + ' on "+N hidden" showed no columns: ' + JSON.stringify(shown));
      assert(shown.shown.split('|').length > start.shown.split('|').length, label + ' showed no more headers on screen: ' + start.shown + ' -> ' + shown.shown);
      assert(shown.rehide && !shown.pill, 'the pill became "hide": ' + JSON.stringify(shown));
      assert((await focusOf(page, p)) === 'hide', 'after ' + label + ' on "+N hidden" the focus is on ' + await focusOf(page, p) + ', not on "hide"');
      assert(shown.sort === start.sort && shown.hash === start.hash, label + ' sorted the table: ' + start.sort + ' -> ' + shown.sort);
      if (renders) {
        await renderRows(page, p);
        assert((await focusOf(page, p)) === 'hide', 'a render of the rows took the focus off "hide": ' + await focusOf(page, p));
        assert((await stateOf(page, p)).hidden === 0, 'a render hid the columns again');
      }
      await page.keyboard.press(key);
      await page.waitForTimeout(150);
      const again = await stateOf(page, p);
      assert(again.hidden === start.hidden && again.pill === start.pill && !again.rehide, label + ' on "hide" did not hide the columns again: ' + JSON.stringify(again));
      assert((await focusOf(page, p)) === 'pill', 'after ' + label + ' on "hide" the focus is on ' + await focusOf(page, p) + ', not on "+N hidden"');
      assert(again.sort === start.sort && again.hash === start.hash, label + ' on "hide" sorted the table');
    }
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
  } finally { await ctx.close(); }
}

// Mouse or touch: the columns show and hide as before, and no focus is put
// on the new button (the focus falls to <body>, as on master).
async function pointerBothWays(browser, p, w, h, touch) {
  const { ctx, page, errors } = await open(browser, p, w, h, touch);
  try {
    const start = await stateOf(page, p);
    const press = (sel) => (touch ? page.tap(sel) : page.click(sel));
    await press(p.table + ' thead .col-hidden-pill');
    await page.waitForTimeout(150);
    const shown = await stateOf(page, p);
    assert(shown.hidden === 0 && shown.rehide, 'the columns were not shown: ' + JSON.stringify(shown));
    const f1 = await focusOf(page, p);
    assert(f1 !== 'hide', 'a ' + (touch ? 'tap' : 'click') + ' put the focus on "hide"');
    await press(p.table + ' thead .col-rehide-pill');
    await page.waitForTimeout(150);
    const again = await stateOf(page, p);
    assert(again.hidden === start.hidden && again.pill === start.pill, 'the columns were not hidden again: ' + JSON.stringify(again));
    const f2 = await focusOf(page, p);
    assert(f2 !== 'pill', 'a ' + (touch ? 'tap' : 'click') + ' put the focus on "+N hidden"');
    assert(shown.sort === start.sort && again.sort === start.sort, 'the table was sorted');
    assert(errors.length === 0, 'page errors: ' + errors.join('; '));
  } finally { await ctx.close(); }
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1618 "+N hidden" by keyboard E2E against ${BASE} ===`);
  try {
    for (const [w, h] of [[375, 560], [768, 1024]]) {
      await step(`Packets ${w}x${h}: Tab, a render, Enter and Enter again, then Space and Space again`, () =>
        keyboardBothWays(browser, PACKETS, w, h, { renders: true, keys: ['Enter', ' '] }));
    }
    for (const [w, h] of [[375, 560], [768, 1024], [1280, 800]]) {
      await step(`Observers ${w}x${h}: Tab, a render, Enter and Enter again, then Space and Space again`, () =>
        keyboardBothWays(browser, OBSERVERS, w, h, { renders: true, keys: ['Enter', ' '] }));
    }
    await step('Packets 768x1024: a mouse click shows and hides the columns, no focus moved', () =>
      pointerBothWays(browser, PACKETS, 768, 1024, false));
    await step('Packets 375x560 touch: a tap shows and hides the columns, no focus moved', () =>
      pointerBothWays(browser, PACKETS, 375, 560, true));
    await step('Observers 375x560 touch: a tap shows and hides the columns, no focus moved', () =>
      pointerBothWays(browser, OBSERVERS, 375, 560, true));
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
