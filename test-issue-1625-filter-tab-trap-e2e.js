/**
 * E2E (#1625): the Packets filter box must not be a keyboard trap (WCAG 2.1.2).
 *
 * The autocomplete list opens as soon as the box has the focus. Tab used to
 * take the selected suggestion every time, so focus never left the box.
 * Now Tab completes only what the person started (a partly typed word, or a
 * suggestion they moved to with the arrow keys); otherwise it moves on.
 * Shift+Tab always goes back. Enter and Escape are unchanged.
 *
 * Every step uses real key presses from a cold start (fresh browser context),
 * at 375x560, 768x1024 and 1280x800.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1625-filter-tab-trap-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
const { pinPacketsTimeWindow } = require('./tests/e2e-packets-window');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const VIEWPORTS = [[375, 560], [768, 1024], [1280, 800]];

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

// Where focus is, relative to the filter box.
function focusInfo(page) {
  return page.evaluate(() => {
    const input = document.getElementById('packetFilterInput');
    const a = document.activeElement;
    const dd = document.getElementById('filterAcDropdown');
    let where = 'box';
    if (a !== input) {
      if (!a || a === document.body) where = 'body';
      else where = (input.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING) ? 'after' : 'before';
    }
    return {
      where,
      value: input.value,
      listOpen: !!dd && getComputedStyle(dd).display !== 'none',
      label: a ? (a.id || a.getAttribute('aria-label') || a.textContent.trim().slice(0, 30) || a.tagName) : '',
    };
  });
}

// Cold start: Tab from the top of the page until the filter box has focus.
// On a narrow screen the filters sit behind a "Filters" button in the
// navigation, before the packet rows where a cold start puts the focus: with
// many rows Tab does not come round to it, so focus it and press Enter first.
// Returns the number of Tab presses, or null when the box never got focus.
// `trail` gets, after each press, how many distinct elements have had the
// focus, so a caller can check that focus kept moving.
async function tabIntoBox(page, trail) {
  const boxShown = await page.evaluate(() => document.getElementById('packetFilterInput').offsetParent !== null);
  if (!boxShown) {
    await page.locator('#filterToggleBtn, .filter-toggle-btn-mirror').filter({ visible: true }).first().focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('.filter-bar.filters-expanded');
  }
  for (let i = 0; i < 80; i++) {
    await page.keyboard.press('Tab');
    const s = await page.evaluate(() => {
      const a = document.activeElement;
      return {
        inBox: a === document.getElementById('packetFilterInput'),
        // Distinct elements focused so far, counted in the page itself.
        seen: (window.__fux1625Seen = window.__fux1625Seen || new Set()).add(a).size,
      };
    });
    if (trail) trail.push(s.seen);
    if (s.inBox) return i + 1;
  }
  return null;
}

// The box with the focus and nothing in it, wherever the step before left off.
async function emptyBox(page) {
  await page.focus('#packetFilterInput');
  await clearBox(page);
}

async function clearBox(page) {
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.press('Backspace');
}

async function suggestionValues(page) {
  return page.$$eval('#filterAcDropdown .fux-ac-item .fux-ac-val', els => els.map(e => e.textContent));
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1625 filter box Tab trap E2E against ${BASE} ===`);

  for (const [w, h] of VIEWPORTS) {
    const view = w + 'x' + h;
    const ctx = await browser.newContext({ viewport: { width: w, height: h } });
    await pinPacketsTimeWindow(ctx);
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror', (e) => console.error('[pageerror]', e.message));
    let ready = false;

    await step(`${view}: cold start, Tab reaches the filter box and its list opens (where the box is shown)`, async () => {
      await page.goto(BASE + '/#/packets', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#filterUxBar', { state: 'attached' });
      const trail = [];
      const presses = await tabIntoBox(page, trail);
      if (presses === null) {
        // At <=600px the filter box is hidden on purpose (#1471), even with
        // the filters open. Then there is nothing to trap: prove that focus
        // never lands in the box and that Tab keeps moving.
        const st = await page.evaluate(() => ({
          expanded: !!document.querySelector('.filter-bar.filters-expanded'),
          boxShown: document.getElementById('packetFilterInput').offsetParent !== null,
        }));
        assert(w <= 600, `Tab never reached the filter box at ${view}`);
        assert(st.expanded, 'Enter on the Filters button should open the filters');
        assert(!st.boxShown, 'the box is shown but Tab never reached it');
        const reached = trail[trail.length - 1];
        assert(reached >= 20, 'Tab must keep moving through the page, reached only ' + reached + ' controls');
        console.log(`    (${view}: the filter box is hidden at this width; Tab reached ${reached} controls, none of them the box)`);
        return;
      }
      await page.waitForSelector('#filterAcDropdown .fux-ac-item', { timeout: 3000 });
      const s = await focusInfo(page);
      assert(s.where === 'box' && s.listOpen, 'precondition: focus in the box with the list open, got ' + JSON.stringify(s));
      assert(s.value === '', 'cold start box should be empty, got ' + JSON.stringify(s.value));
      ready = true;
    });
    if (!ready) { await ctx.close(); continue; }

    await step(`${view}: Tab with nothing typed or chosen moves on and leaves the box empty`, async () => {
      await page.keyboard.press('Tab');
      const s = await focusInfo(page);
      assert(s.where === 'after', 'focus should move to the next control, got ' + JSON.stringify(s));
      assert(s.value === '', 'Tab must not insert a suggestion, got ' + JSON.stringify(s.value));
    });

    await step(`${view}: Shift+Tab goes back into the box, and Shift+Tab again goes back past it`, async () => {
      await page.keyboard.press('Shift+Tab');
      let s = await focusInfo(page);
      assert(s.where === 'box', 'Shift+Tab should return to the box, got ' + JSON.stringify(s));
      await page.waitForSelector('#filterAcDropdown .fux-ac-item', { timeout: 3000 });
      await page.keyboard.press('Shift+Tab');
      s = await focusInfo(page);
      assert(s.where === 'before', 'Shift+Tab should move to the control before the box, got ' + JSON.stringify(s));
      assert(s.value === '', 'Shift+Tab must not insert a suggestion, got ' + JSON.stringify(s.value));
      await page.keyboard.press('Tab');
      s = await focusInfo(page);
      assert(s.where === 'box', 'Tab from the previous control returns to the box, got ' + JSON.stringify(s));
      // Leaving the box closes the list 150 ms later. Back within that time,
      // the list must stay open.
      await page.waitForTimeout(250);
      s = await focusInfo(page);
      assert(s.where === 'box' && s.listOpen, 'the list should stay open after a quick return to the box, got ' + JSON.stringify(s));
    });

    await step(`${view}: a partly typed word is completed by Tab, and the next Tab moves on`, async () => {
      await page.keyboard.type('typ');
      await page.waitForSelector('#filterAcDropdown .fux-ac-item.active', { timeout: 3000 });
      await page.keyboard.press('Tab');
      let s = await focusInfo(page);
      assert(s.where === 'box', 'Tab should complete and keep focus in the box, got ' + JSON.stringify(s));
      assert(s.value === 'type ', 'expected "type " after completion, got ' + JSON.stringify(s.value));
      await page.keyboard.press('Tab');
      s = await focusInfo(page);
      assert(s.where === 'after', 'the next Tab should move on, got ' + JSON.stringify(s));
      assert(s.value === 'type ', 'the next Tab must not add an operator, got ' + JSON.stringify(s.value));
    });

    // A completed value offers itself again, unlike a completed field name:
    // only the rule that the next Tab moves on ends that.
    await step(`${view}: a partly typed value is completed by Tab, and the next Tab moves on`, async () => {
      await emptyBox(page);
      await page.keyboard.type('type == RE');
      await page.waitForSelector('#filterAcDropdown .fux-ac-item.active', { timeout: 3000 });
      await page.keyboard.press('Tab');
      let s = await focusInfo(page);
      assert(s.where === 'box', 'Tab should complete and keep focus in the box, got ' + JSON.stringify(s));
      assert(/^type == RE[A-Z_]+/.test(s.value), 'expected a completed type, got ' + JSON.stringify(s.value));
      assert(s.listOpen, 'precondition: the completed value is offered again');
      const done = s.value;
      await page.keyboard.press('Tab');
      s = await focusInfo(page);
      assert(s.where === 'after' && s.value === done, 'the next Tab should move on unchanged, got ' + JSON.stringify(s));
    });

    await step(`${view}: a whole expression put in at once, as a paste does, lets go of Tab after one completion`, async () => {
      await emptyBox(page);
      await page.keyboard.insertText('type == REQ');
      await page.waitForSelector('#filterAcDropdown .fux-ac-item.active', { timeout: 3000 });
      await page.keyboard.press('Tab');
      await page.keyboard.press('Tab');
      const s = await focusInfo(page);
      assert(s.where === 'after' && s.value.trim() === 'type == REQ', 'two Tabs should leave the box, got ' + JSON.stringify(s));
    });

    await step(`${view}: a suggestion chosen with the arrow keys is taken by Tab, and the next Tab moves on`, async () => {
      await page.keyboard.press('Shift+Tab');
      await clearBox(page);
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Tab'); // fresh focus: nothing typed now
      await page.waitForSelector('#filterAcDropdown .fux-ac-item', { timeout: 3000 });
      const vals = await suggestionValues(page);
      assert(vals.length >= 2, 'need two suggestions, got ' + vals.join(','));
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Tab');
      let s = await focusInfo(page);
      assert(s.where === 'box', 'Tab should take the chosen suggestion, got ' + JSON.stringify(s));
      assert(s.value.trim() === vals[1], `expected "${vals[1]}", got ` + JSON.stringify(s.value));
      const taken = s.value;
      await page.keyboard.press('Tab');
      s = await focusInfo(page);
      assert(s.where === 'after' && s.value === taken, 'the next Tab should move on unchanged, got ' + JSON.stringify(s));
    });

    await step(`${view}: Enter takes the selected suggestion and Escape closes the list, as before`, async () => {
      await page.keyboard.press('Shift+Tab');
      await clearBox(page);
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Tab');
      await page.waitForSelector('#filterAcDropdown .fux-ac-item.active', { timeout: 3000 });
      const first = (await suggestionValues(page))[0];
      await page.keyboard.press('Enter');
      let s = await focusInfo(page);
      assert(s.where === 'box' && s.value.trim() === first, `Enter should take "${first}", got ` + JSON.stringify(s));
      await page.keyboard.press('Escape');
      s = await focusInfo(page);
      assert(s.where === 'box' && !s.listOpen, 'Escape should close the list and keep focus, got ' + JSON.stringify(s));
      await page.keyboard.press('Tab');
      s = await focusInfo(page);
      assert(s.where === 'after', 'Tab after Escape moves on, got ' + JSON.stringify(s));
    });

    await ctx.close();
  }

  await browser.close();
  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
  process.exit(failed > 0 ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
