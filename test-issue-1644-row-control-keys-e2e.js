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
 * The Nodes table has the same fault with its favourite star: Enter or Space
 * on the star selected the node and left the star as it was. The star now
 * takes the key, and Enter and Space on the row still select the node.
 * After a toggle the focus stays on the star (#1658), so Space twice turns it
 * on and off.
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

// ── Nodes: the favourite star in a row ─────────────────────────────────
async function openNodes(browser, w, h, touch) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, hasTouch: touch, isMobile: touch });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message)));
  await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#nodesBody tr[data-action="select"] .fav-star', { state: 'attached' });
  const key = await page.$eval('#nodesBody tr[data-action="select"]', tr => tr.dataset.key);
  return { ctx, page, errors, key };
}
// Focus the node's row, then Tab to its star (the row's first control).
async function tabToStar(page, key) {
  await page.evaluate((k) => {
    const tr = document.querySelector('#nodesBody tr[data-key="' + CSS.escape(k) + '"]');
    tr.scrollIntoView({ block: 'center' });
    tr.focus();
  }, key);
  for (let k = 0; k < 10; k++) {
    await page.keyboard.press('Tab');
    const where = await page.evaluate((pk) => {
      const el = document.activeElement;
      if (el.matches('.fav-star')) return el.dataset.fav === pk ? 'star' : 'other';
      return 'out';
    }, key);
    if (where === 'star') return;
    if (where !== 'out') break;
  }
  throw new Error('Tab never reached the star of the row');
}
const nodeState = (page, key) => page.evaluate((k) => {
  const star = document.querySelector('#nodesBody .fav-star[data-fav="' + CSS.escape(k) + '"]');
  const tr = document.querySelector('#nodesBody tr[data-key="' + CSS.escape(k) + '"]');
  return {
    hash: location.hash,
    slideOver: !!(window.SlideOver && window.SlideOver.isOpen()),
    selected: !!(tr && tr.classList.contains('selected')),
    pressed: star ? star.getAttribute('aria-pressed') : null,
  };
}, key);
const nodeOpened = (s, key) => s.slideOver || s.selected || s.hash.indexOf(encodeURIComponent(key)) >= 0 || s.hash.indexOf(key) >= 0;

async function nodeSteps(browser, w, h, touch) {
  const at = `${w}x${h}`;

  await step(`${at} Nodes: Space on the star toggles it, the node is not selected`, async () => {
    const { ctx, page, errors, key } = await openNodes(browser, w, h, touch);
    try {
      const before = (await nodeState(page, key)).pressed;
      await tabToStar(page, key);
      await page.keyboard.press('Space');
      await page.waitForTimeout(300);
      let s = await nodeState(page, key);
      assert(!nodeOpened(s, key), 'Space on the star selected the node: ' + JSON.stringify(s));
      assert(s.pressed !== before, 'the star did not toggle (aria-pressed ' + s.pressed + ')');
      // #1658: the redraw after the toggle keeps the focus on the same star
      // (the row may have moved), so the second Space goes to it, no Tab.
      const onStar = await page.evaluate(() => {
        const el = document.activeElement;
        return el && el.matches('.fav-star') ? el.dataset.fav : (el && el.tagName);
      });
      assert(onStar === key, 'after the toggle the focus is not on the star: ' + onStar);
      await page.keyboard.press('Space');
      await page.waitForTimeout(300);
      s = await nodeState(page, key);
      assert(!nodeOpened(s, key), 'the second Space selected the node');
      assert(s.pressed === before, 'the star did not toggle back');
      assert(!errors.length, 'page errors: ' + errors.join('; '));
    } finally { await ctx.close(); }
  });

  await step(`${at} Nodes: Enter on the star toggles it, the node is not selected`, async () => {
    const { ctx, page, key } = await openNodes(browser, w, h, touch);
    try {
      const before = (await nodeState(page, key)).pressed;
      await tabToStar(page, key);
      await page.keyboard.press('Enter');
      await page.waitForTimeout(300);
      const s = await nodeState(page, key);
      assert(!nodeOpened(s, key), 'Enter on the star selected the node: ' + JSON.stringify(s));
      assert(s.pressed !== before, 'the star did not toggle');
    } finally { await ctx.close(); }
  });

  for (const key of ['Enter', 'Space']) {
    await step(`${at} Nodes: ${key} on the row itself still selects the node`, async () => {
      const o = await openNodes(browser, w, h, touch);
      try {
        const before = (await nodeState(o.page, o.key)).pressed;
        await o.page.evaluate((k) => document.querySelector('#nodesBody tr[data-key="' + CSS.escape(k) + '"]').focus(), o.key);
        await o.page.keyboard.press(key);
        await o.page.waitForTimeout(500);
        const s = await nodeState(o.page, o.key);
        assert(nodeOpened(s, o.key), key + ' on the row did not select the node: ' + JSON.stringify(s));
        if (s.pressed != null) assert(s.pressed === before, key + ' on the row toggled the star');
      } finally { await o.ctx.close(); }
    });
  }

  await step(`${at} Nodes: a ${touch ? 'tap' : 'click'} on the star toggles it and selects nothing`, async () => {
    const { ctx, page, key } = await openNodes(browser, w, h, touch);
    try {
      const before = (await nodeState(page, key)).pressed;
      const star = page.locator('#nodesBody .fav-star[data-fav="' + key + '"]');
      // tap and click scroll by themselves and try again when a redraw replaces the row.
      if (touch) await star.tap(); else await star.click();
      await page.waitForTimeout(300);
      const s = await nodeState(page, key);
      assert(!nodeOpened(s, key), 'the star selected the node');
      assert(s.pressed !== before, 'the star did not toggle');
    } finally { await ctx.close(); }
  });
}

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

  for (const [w, h, touch] of VIEWPORTS) await nodeSteps(browser, w, h, touch);

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

run().catch((e) => { console.error(e); process.exit(1); });
