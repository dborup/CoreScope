/**
 * E2E (#1632): the Observers table keeps the keyboard focus through its
 * refresh.
 *
 * The page reloads its data every 30 s and writes the whole table again. What
 * had the keyboard focus in the table was replaced, and the focus fell to
 * <body>. It now stays on the same observer's same control: the row, its
 * compare box, its score, a sortable header or the "+N hidden" button. When
 * the observer is gone, the row now in its place gets the focus. Focus
 * outside the table stays where it is, and a refresh does not scroll the page.
 *
 * The focus is moved by the keyboard (Tab). The table has no arrow-key
 * handling, so arrow keys move no focus there. The refresh is the
 * page's own timer, shortened to 1.5 s in this test only (and the client's
 * /api/observers cache shortened with it, so a refresh fetches).
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1632-observers-refresh-focus-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const VIEWPORTS = [[1280, 800], [768, 1024], [375, 560]];

let passed = 0, failed = 0;
async function step(name, fn) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  const t0 = Date.now();
  const took = () => ` (${((Date.now() - t0) / 1000).toFixed(1)} s)`;
  try { await fn(); passed++; console.log('  ✓ ' + name + took()); }
  catch (e) { failed++; console.error('  ✗ ' + name + took() + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

// The Observers page with its refresh timer at 1.5 s. `drop` (a Set of
// observer ids) is left out of every /api/observers answer from then on.
async function openObservers(browser, w, h) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h } });
  await ctx.addInitScript(() => {
    const real = window.setInterval;
    window.setInterval = function (fn, ms, ...rest) {
      return real.call(this, fn, fn && fn.name === 'loadObservers' ? 1500 : ms, ...rest);
    };
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message)));
  const drop = new Set();
  await page.route(/\/api\/observers(\?.*)?$/, async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    body.observers = (body.observers || []).filter(o => !drop.has(o.id));
    await route.fulfill({ response: res, json: body });
  });
  await page.goto(BASE + '/#/observers', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#obsTable tbody tr[data-observer-id]');
  // The client caches /api/observers for 2 min: a refresh then redraws the
  // same rows. A short cache lets a refresh see a dropped observer.
  await page.evaluate(() => { CLIENT_TTL.observers = 500; _apiCache.delete('/observers'); }); // eslint-disable-line no-undef
  await refreshed(page); // the first timed refresh, so every check starts in step
  return { ctx, page, errors, drop };
}

// Wait until the page's timer has written the table again.
async function refreshed(page) {
  await page.evaluate(() => { window.__t1632 = document.getElementById('obsTable'); });
  await page.waitForFunction(() => {
    const t = document.getElementById('obsTable');
    return t && t !== window.__t1632;
  }, null, { timeout: 6000 });
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 30)))));
}

// What has the focus: the observer row it is in, the control and the page's
// scroll.
function focusState(page) {
  return page.evaluate(() => {
    const el = document.activeElement;
    const tr = el && el.closest ? el.closest('#obsTable tr') : null;
    return {
      tag: el ? el.tagName : null,
      inTable: !!(el && el.closest && el.closest('#obsTable')),
      observer: tr ? tr.getAttribute('data-observer-id') : null,
      row: !!tr && el === tr,
      sortKey: el && el.getAttribute ? el.getAttribute('data-sort-key') : null,
      compare: !!(el && el.matches && el.matches('input[data-compare-select]')),
      checked: !!(el && el.checked),
      score: !!(el && el.getAttribute && el.getAttribute('data-action') === 'obs-score'),
      pill: !!(el && el.classList && el.classList.contains('col-hidden-pill') && !el.classList.contains('col-rehide-pill')),
      action: el && el.getAttribute ? el.getAttribute('data-action') : null,
      scrollY: window.scrollY,
    };
  });
}
function describe(f) {
  return `${f.tag}${f.observer ? ' in row ' + f.observer.slice(0, 8) : ''}${f.sortKey ? ' [' + f.sortKey + ']' : ''}${f.pill ? ' (+N pill)' : ''}`;
}

// Press Tab (Shift+Tab with `back`) until `pred` holds for the focused
// element.
async function tabUntil(page, pred, arg, { max = 200, back = false } = {}) {
  for (let i = 0; i < max; i++) {
    await page.keyboard.press(back ? 'Shift+Tab' : 'Tab');
    if (await page.evaluate(pred, arg)) return;
  }
  throw new Error('precondition: Tab never reached the target');
}
const isRow = (k) => {
  const el = document.activeElement;
  const rows = document.querySelectorAll('#obsTable tbody tr[data-observer-id]');
  return el === rows[k];
};

// Put the focused element mid-screen, as a user scrolled there would have
// it, so that a lost focus or a scroll shows.
async function centre(page) {
  await page.evaluate(() => {
    const r = document.activeElement.getBoundingClientRect();
    window.scrollBy(0, r.top - innerHeight / 2);
  });
  await page.waitForTimeout(50);
}

async function expectKept(page, before, what) {
  await refreshed(page);
  const after = await focusState(page);
  assert(after.inTable, `${what}: the focus left the table for ${describe(after)}`);
  assert(after.observer === before.observer && after.row === before.row && after.sortKey === before.sortKey &&
    after.compare === before.compare && after.score === before.score && after.pill === before.pill,
  `${what}: focus moved from ${describe(before)} to ${describe(after)}`);
  assert(Math.abs(after.scrollY - before.scrollY) < 1, `${what}: the page scrolled ${before.scrollY} -> ${after.scrollY}`);
  // A second refresh too: the restored focus is the one the next refresh reads.
  await refreshed(page);
  const again = await focusState(page);
  assert(again.observer === before.observer && again.tag === before.tag && again.pill === before.pill,
    `${what}: a second refresh moved the focus to ${describe(again)}`);
  return after;
}

async function main() {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1632 Observers keep the focus through a refresh: ${BASE} ===`);

  for (const [w, h] of VIEWPORTS) {
    const at = `${w}x${h}`;

    await step(`${at}: a row Tabbed to keeps the focus`, async () => {
      const { ctx, page, errors } = await openObservers(browser, w, h);
      try {
        await tabUntil(page, isRow, 5);
        await centre(page);
        const before = await focusState(page);
        assert(before.row && before.observer, 'precondition: a row has the focus');
        await expectKept(page, before, 'row');
        assert(!errors.length, 'page errors: ' + errors.join('; '));
      } finally { await ctx.close(); }
    });

    // Space on a compare box opens the observer (the row's own Enter/Space
    // handler takes it; a separate bug): the box is ticked by a click, which
    // leaves the focus on it.
    await step(`${at}: a ticked compare box Tabbed to keeps the focus and its tick`, async () => {
      const { ctx, page } = await openObservers(browser, w, h);
      try {
        await tabUntil(page, isRow, 3);
        await tabUntil(page, () => !!(document.activeElement && document.activeElement.matches('input[data-compare-select]')));
        await centre(page);
        const box = await page.evaluateHandle(() => document.activeElement);
        await box.asElement().click();
        const before = await focusState(page);
        assert(before.compare && before.checked && before.observer, 'precondition: a ticked compare box has the focus');
        const after = await expectKept(page, before, 'compare box');
        assert(after.checked, 'the compare box lost its tick');
      } finally { await ctx.close(); }
    });

    await step(`${at}: a sortable header keeps the focus`, async () => {
      const { ctx, page } = await openObservers(browser, w, h);
      try {
        await tabUntil(page, () => !!(document.activeElement && document.activeElement.getAttribute('data-sort-key') === 'name'));
        const before = await focusState(page);
        await expectKept(page, before, 'Name header');
      } finally { await ctx.close(); }
    });

    await step(`${at}: the "+N hidden" button keeps the focus`, async () => {
      const { ctx, page } = await openObservers(browser, w, h);
      try {
        await tabUntil(page, () => {
          const el = document.activeElement;
          return !!(el && el.classList.contains('col-hidden-pill'));
        });
        const before = await focusState(page);
        assert(before.pill, 'precondition: the +N hidden pill has the focus');
        await expectKept(page, before, '+N hidden');
      } finally { await ctx.close(); }
    });

    // Enter on "+N hidden" shows every column and focuses "hide" (#1618). A
    // refresh draws a new table with the columns hidden again (the reveal is
    // per table): "hide" is gone, and "+N hidden" in its place gets the focus.
    await step(`${at}: a gone control ("hide") gives the "+N hidden" button in its place`, async () => {
      const { ctx, page } = await openObservers(browser, w, h);
      try {
        await tabUntil(page, () => {
          const el = document.activeElement;
          return !!(el && el.classList.contains('col-hidden-pill'));
        });
        await page.keyboard.press('Enter');
        const before = await focusState(page);
        assert(before.inTable && !before.pill && await page.evaluate(() => document.activeElement.classList.contains('col-rehide-pill')),
          `precondition: "hide" has the focus, not ${describe(before)}`);
        await refreshed(page);
        const after = await focusState(page);
        assert(after.pill, `the focus is on ${describe(after)}, not "+N hidden"`);
        assert(Math.abs(after.scrollY - before.scrollY) < 1, `the page scrolled ${before.scrollY} -> ${after.scrollY}`);
      } finally { await ctx.close(); }
    });

    await step(`${at}: when the focused observer is gone, the row in its place gets the focus`, async () => {
      const { ctx, page, drop } = await openObservers(browser, w, h);
      try {
        await tabUntil(page, isRow, 4);
        await centre(page);
        const before = await focusState(page);
        const next = await page.evaluate(() => document.querySelectorAll('#obsTable tbody tr[data-observer-id]')[5].getAttribute('data-observer-id'));
        drop.add(before.observer);
        await refreshed(page);
        await page.waitForFunction((id) => !document.querySelector('#obsTable tbody tr[data-observer-id="' + CSS.escape(id) + '"]'), before.observer);
        const after = await focusState(page);
        assert(after.row && after.observer === next, `the focus is on ${describe(after)}, not the next row ${next.slice(0, 8)}`);
        assert(Math.abs(after.scrollY - before.scrollY) < 1, `the page scrolled ${before.scrollY} -> ${after.scrollY}`);
      } finally { await ctx.close(); }
    });

    await step(`${at}: focus outside the table stays put`, async () => {
      const { ctx, page } = await openObservers(browser, w, h);
      try {
        await tabUntil(page, () => !!(document.activeElement && document.activeElement.getAttribute('data-action') === 'compare-observers'));
        const before = await focusState(page);
        await refreshed(page);
        const after = await focusState(page);
        assert(after.action === 'compare-observers', `the focus moved to ${describe(after)}`);
        assert(Math.abs(after.scrollY - before.scrollY) < 1, `the page scrolled ${before.scrollY} -> ${after.scrollY}`);
      } finally { await ctx.close(); }
    });
  }

  // The Score cell (role=button) is shown from 1281 px on.
  await step('1440x900: a score Tabbed to keeps the focus', async () => {
    const { ctx, page } = await openObservers(browser, 1440, 900);
    try {
      await tabUntil(page, isRow, 2);
      await tabUntil(page, () => !!(document.activeElement && document.activeElement.getAttribute('data-action') === 'obs-score'));
      await centre(page);
      const before = await focusState(page);
      assert(before.score && before.observer, 'precondition: a score has the focus');
      await expectKept(page, before, 'score');
    } finally { await ctx.close(); }
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
