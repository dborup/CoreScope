/**
 * E2E (#1644): a key pressed on a control inside a clickable row belongs to
 * that control.
 *
 * On the Observers page, Tab to a row's compare box and press Space: the box
 * is ticked and the page stays. It used to open the observer, because the
 * row's Enter/Space handler took the key. Enter and Space on the row itself
 * still open the observer (the page at 1280x800, the slide-over at 375x560).
 * Enter on the box opens nothing either: the key is the box's. A click or a
 * tap does what it did before.
 *
 * The keys are real keys (page.keyboard), and the focus is moved by Tab.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1644-row-control-keys-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const VIEWPORTS = [[1280, 800, false], [375, 560, true]];

let passed = 0, failed = 0;
async function step(name, fn) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

async function openObservers(browser, w, h, touch) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, hasTouch: touch, isMobile: touch });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message)));
  await page.goto(BASE + '/#/observers', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#obsTable tbody tr[data-observer-id] input[data-compare-select]', { state: 'attached' });
  return { ctx, page, errors };
}

// Focus observer row i (the way Tab reaches it), and Tab from there to its
// compare box: the row's last control, after its score.
async function focusRow(page, i) {
  await page.evaluate((n) => {
    const tr = document.querySelectorAll('#obsTable tbody tr[data-observer-id]')[n];
    tr.scrollIntoView({ block: 'center' });
    tr.focus();
  }, i || 0);
  const ok = await page.evaluate(() => document.activeElement.matches('tr[data-observer-id]'));
  assert(ok, 'the row did not take the focus');
}
async function tabToBox(page, i) {
  await focusRow(page, i);
  for (let k = 0; k < 30; k++) {
    await page.keyboard.press('Tab');
    const where = await page.evaluate((n) => {
      const el = document.activeElement;
      const tr = document.querySelectorAll('#obsTable tbody tr[data-observer-id]')[n];
      if (el.matches('input[data-compare-select]')) return tr.contains(el) ? 'box' : 'other-box';
      return tr.contains(el) || el === tr ? 'row' : 'out';
    }, i || 0);
    if (where === 'box') return;
    if (where !== 'row') break;
  }
  throw new Error('Tab never reached the compare box of the row');
}
const state = (page) => page.evaluate(() => ({
  hash: location.hash,
  slideOver: !!(window.SlideOver && window.SlideOver.isOpen()),
  checked: Array.from(document.querySelectorAll('#obsTable tbody input[data-compare-select]')).map(b => b.checked),
  focusOnBox: !!(document.activeElement && document.activeElement.matches('input[data-compare-select]')),
  count: (document.querySelector('[data-role="compare-count"]') || {}).textContent,
}));

async function run() {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log('\n#1644 keys on a control inside a clickable row, against ' + BASE + '\n');

  for (const [w, h, touch] of VIEWPORTS) {
    const at = `${w}x${h}`;

    await step(`${at}: Space on a compare box ticks it, Space again unticks it, the page stays`, async () => {
      const { ctx, page, errors } = await openObservers(browser, w, h, touch);
      try {
        await tabToBox(page, 0);
        await page.keyboard.press('Space');
        await page.waitForTimeout(300);
        let s = await state(page);
        assert(s.hash === '#/observers', 'the page left Observers: ' + s.hash);
        assert(!s.slideOver, 'the slide-over opened');
        assert(s.checked[0] === true, 'the box is not ticked');
        assert(s.focusOnBox, 'the focus left the box');
        assert(s.count === '1', 'Compare selected count is ' + s.count);
        await page.keyboard.press('Space');
        await page.waitForTimeout(300);
        s = await state(page);
        assert(s.hash === '#/observers' && !s.slideOver, 'the second Space opened the observer');
        assert(s.checked[0] === false, 'the box is still ticked');
        assert(s.count === '0', 'Compare selected count is ' + s.count);
        assert(!errors.length, 'page errors: ' + errors.join('; '));
      } finally { await ctx.close(); }
    });

    await step(`${at}: two boxes ticked by Space enable Compare selected`, async () => {
      const { ctx, page } = await openObservers(browser, w, h, touch);
      try {
        await tabToBox(page, 0);
        await page.keyboard.press('Space');
        await tabToBox(page, 1);
        await page.keyboard.press('Space');
        await page.waitForTimeout(300);
        const s = await state(page);
        assert(s.hash === '#/observers' && !s.slideOver, 'an observer opened');
        assert(s.checked[0] && s.checked[1], 'both boxes are not ticked: ' + s.checked.slice(0, 2));
        const disabled = await page.$eval('[data-action="compare-selected"]', b => b.disabled);
        assert(!disabled, 'Compare selected is still disabled');
      } finally { await ctx.close(); }
    });

    await step(`${at}: Enter on a compare box opens nothing and leaves the box as it was`, async () => {
      const { ctx, page } = await openObservers(browser, w, h, touch);
      try {
        await tabToBox(page, 0);
        await page.keyboard.press('Enter');
        await page.waitForTimeout(300);
        const s = await state(page);
        assert(s.hash === '#/observers', 'the page left Observers: ' + s.hash);
        assert(!s.slideOver, 'the slide-over opened');
        assert(s.checked[0] === false, 'Enter ticked the box');
      } finally { await ctx.close(); }
    });

    for (const key of ['Enter', 'Space']) {
      await step(`${at}: ${key} on the row itself still opens the observer`, async () => {
        const { ctx, page } = await openObservers(browser, w, h, touch);
        try {
          const id = await page.$eval('#obsTable tbody tr[data-observer-id]', tr => tr.dataset.observerId);
          await focusRow(page, 0);
          await page.keyboard.press(key);
          if (w >= 768) {
            await page.waitForFunction((x) => location.hash === '#/observers/' + encodeURIComponent(x), id, { timeout: 5000 });
          } else {
            await page.waitForFunction(() => window.SlideOver && window.SlideOver.isOpen(), null, { timeout: 5000 });
          }
          const s = await state(page);
          assert(s.checked.every(c => !c), key + ' on the row ticked a box');
        } finally { await ctx.close(); }
      });
    }

    await step(`${at}: a ${touch ? 'tap' : 'click'} on the box ticks it and stays; on the row it opens the observer`, async () => {
      const { ctx, page } = await openObservers(browser, w, h, touch);
      try {
        const box = page.locator('#obsTable tbody tr[data-observer-id] input[data-compare-select]').first();
        await box.scrollIntoViewIfNeeded();
        if (touch) await box.tap(); else await box.click();
        await page.waitForTimeout(300);
        let s = await state(page);
        assert(s.hash === '#/observers' && !s.slideOver, 'the box opened the observer');
        assert(s.checked[0] === true, 'the box is not ticked');
        // The Status cell: no control in it (the Score cell opens its breakdown).
        const name = page.locator('#obsTable tbody tr[data-observer-id] td').first();
        if (touch) await name.tap(); else await name.click();
        if (w >= 768) {
          await page.waitForFunction(() => location.hash.startsWith('#/observers/'), null, { timeout: 5000 });
        } else {
          await page.waitForFunction(() => window.SlideOver && window.SlideOver.isOpen(), null, { timeout: 5000 });
        }
        s = await state(page);
        assert(s.hash !== '#/observers' || s.slideOver, 'the row did not open');
      } finally { await ctx.close(); }
    });
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

run().catch((e) => { console.error(e); process.exit(1); });
