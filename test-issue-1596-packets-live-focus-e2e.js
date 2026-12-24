/**
 * E2E (#1596): the Packets list keeps the keyboard focus in its rows.
 *
 *  1. A live packet redraws every row. A row, or a "+N" path pill in it, that
 *     had the keyboard focus lost it to <body>. It now keeps it (grouped and
 *     flat rows, at 1280x800 and 375x560), without moving the list, and the
 *     pill's path popover stays as the user left it (open, closed, pinned).
 *     Focus outside the rows stays where it is.
 *  2. Forward Tab to a pill walked through the hop links that `.path-hops`
 *     clips, which scrolled that cell sideways. The next pill pass then saw no
 *     overflow, drew no pill, and the focus was lost on the first scroll.
 *     Clipped hop links are now out of the tab order.
 *
 * Everything is driven by the keyboard. The app's WebSocket is replaced with
 * page.routeWebSocket and fed live packets.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1596-packets-live-focus-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const LOADED = 300;

let passed = 0, failed = 0;
async function step(name, fn) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  const t0 = Date.now();
  const took = () => ` (${((Date.now() - t0) / 1000).toFixed(1)} s)`;
  try { await fn(); passed++; console.log('  ✓ ' + name + took()); }
  catch (e) { failed++; console.error('  ✗ ' + name + took() + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const hashOf = (i) => i.toString(16).padStart(16, '0');

// The list with `LOADED` packets, the fixture's own repeated with hashes and
// times of their own, and the app's WebSocket in the test's hands.
async function openPackets(browser, w, h) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h } });
  const sockets = [];
  await ctx.routeWebSocket(/.*/, (ws) => { sockets.push(ws); });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message)));
  const tmpl = {};
  await page.route(/\/api\/packets\?.*groupByHash=true/, async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    const real = body.packets || [];
    assert(real.length > 0, 'precondition: the fixture has recent packets');
    tmpl.grouped = real.find(p => (p.path_json || '').length > 20) || real[0];
    body.packets = Array.from({ length: LOADED }, (_, i) => ({ ...real[i % real.length],
      hash: hashOf(i), latest: new Date(Date.now() - (i + 5) * 1000).toISOString() }));
    body.total = LOADED;
    await route.fulfill({ response: res, json: body });
  });
  await page.route(/\/api\/packets\?(?!.*groupByHash=true)/, async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    const real = body.packets || [];
    assert(real.length > 0, 'precondition: the fixture has observations');
    tmpl.flat = real[0];
    body.packets = Array.from({ length: LOADED }, (_, i) => {
      const at = new Date(Date.now() - (i + 5) * 1000).toISOString();
      return { ...real[i % real.length], id: 1000000 + i, hash: hashOf(i >> 1), timestamp: at, first_seen: at };
    });
    body.total = LOADED;
    await route.fulfill({ response: res, json: body });
  });
  await page.goto(BASE + '/#/packets?timeWindow=180', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#pktBody tr[data-entry-idx]');
  // Chromium's scroll anchoring moves a scrolled list by a few px when a live
  // packet redraws it (at 375x560 with or without a focused row, on master
  // too). Not every browser does that: what is checked is that the focus
  // restore itself never moves the list.
  await page.addStyleTag({ content: '#pktLeft { overflow-anchor: none; }' });
  await page.waitForTimeout(1300); // the pill pass, up to 1 s after a render
  let n = 0;
  // One live packet, new to the list, and wait until the list has drawn it.
  async function live() {
    assert(sockets.length, 'precondition: the app opened its WebSocket');
    const grouped = await page.evaluate(() => document.getElementById('fGroup').classList.contains('active'));
    const before = await count(page);
    const t = grouped ? tmpl.grouped : tmpl.flat;
    const at = new Date().toISOString();
    const p = { ...t, id: 9000000 + n, hash: 'ff' + String(n).padStart(14, '0'), timestamp: at, first_seen: at, latest: at };
    n++;
    sockets[sockets.length - 1].send(JSON.stringify({ type: 'packet', data: { packet: p } }));
    await page.waitForFunction((b) => {
      const m = (document.querySelector('#pktLeft .count') || {}).textContent || '';
      return Number((m.match(/\d+/) || [])[0]) > b;
    }, before, { timeout: 5000 });
    await frames(page);
  }
  return { ctx, page, errors, live };
}

function count(page) {
  return page.evaluate(() => Number(((document.querySelector('#pktLeft .count') || {}).textContent || '').replace(/\D/g, '')) || 0);
}
function frames(page) {
  return page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 50)))));
}

// What has the keyboard focus, and the row of the list it is in.
function focusState(page) {
  return page.evaluate(() => {
    const el = document.activeElement;
    const tr = el && el.closest ? el.closest('#pktBody tr[data-entry-idx]') : null;
    return { tag: el ? el.tagName : null, id: (el && el.id) || '', hash: tr ? tr.dataset.hash : null,
      dataId: tr ? tr.dataset.id || '' : null, row: !!tr && el === tr,
      pill: !!(el && el.classList && el.classList.contains('path-overflow-pill')),
      scrollTop: document.getElementById('pktLeft').scrollTop };
  });
}
function describe(f) { return `${f.tag}${f.id ? '#' + f.id : ''} (row ${f.hash}${f.dataId ? '/' + f.dataId : ''}, pill ${f.pill})`; }

// The focused element inside a `.path-hops` cell that clips it: hidden past
// the cell's edge, or the cell scrolled sideways to show it.
function clippedFocus(page) {
  return page.evaluate(() => {
    const el = document.activeElement;
    const host = el && el.closest ? el.closest('#pktBody .path-hops') : null;
    if (!host || el.classList.contains('path-overflow-pill')) return null;
    const h = host.getBoundingClientRect(), r = el.getBoundingClientRect();
    if (host.scrollLeft > 0 || r.right > h.right + 0.5) return { text: el.textContent, scrollLeft: host.scrollLeft, over: +(r.right - h.right).toFixed(1) };
    return null;
  });
}

// Every drawn path cell: its links are out of the tab order exactly when the
// cell clips their hop. Returns the hops that break that, and how many hops
// were clipped and shown.
function clipTabMismatch(page) {
  return page.evaluate(() => {
    const bad = [];
    let clipped = 0, shown = 0;
    for (const host of document.querySelectorAll('#pktBody .path-hops')) {
      const R = host.getBoundingClientRect().right;
      if (!R) continue;
      for (const ch of host.children) {
        if (ch.matches('.arrow, .hop-path-warn, .path-overflow-pill')) continue;
        const r = ch.getBoundingClientRect();
        const isClipped = r.left >= R || r.right > R + 0.5;
        if (isClipped) clipped++; else shown++;
        const links = ch.matches('a[href]') ? [ch] : Array.from(ch.querySelectorAll('a[href]'));
        for (const a of links) {
          if ((a.tabIndex < 0) !== isClipped) bad.push({ text: a.textContent, clipped: isClipped, tabIndex: a.tabIndex });
        }
      }
    }
    return { bad, clipped, shown };
  });
}

// Press Tab (Shift+Tab with `back`) until `pred` holds for the focused
// element. Each step is checked for a clipped hop link that took the focus.
async function tabUntil(page, pred, { max = 400, back = false, clipped } = {}) {
  for (let i = 0; i < max; i++) {
    await page.keyboard.press(back ? 'Shift+Tab' : 'Tab');
    // The filter expression's suggestions take Tab while they are open (it
    // accepts one): Escape closes them, as a keyboard user does.
    if (await page.evaluate(() => document.activeElement && document.activeElement.id === 'packetFilterInput')) await page.keyboard.press('Escape');
    if (clipped) { const c = await clippedFocus(page); if (c) clipped.push(c); }
    if (await page.evaluate(pred)) return i + 1;
  }
  throw new Error('precondition: Tab never reached the target');
}
const inRow = () => { const el = document.activeElement; return !!(el && el.matches && el.matches('#pktBody tr[data-entry-idx]')); };
const onPill = () => { const el = document.activeElement; return !!(el && el.classList && el.classList.contains('path-overflow-pill')); };

// Tab from the top of the page to the first row, then on to the `k`th row.
async function tabToRow(page, k) {
  await tabUntil(page, inRow);
  for (let i = 0; i < k; i++) await tabUntil(page, inRow, { max: 40 });
  return focusState(page);
}

function popState(page) {
  return page.evaluate(() => {
    const el = document.activeElement;
    const pop = document.getElementById('pathPopover');
    let byPill = false;
    if (pop && el) {
      const a = el.getBoundingClientRect(), b = pop.getBoundingClientRect();
      byPill = Math.abs(b.top - a.bottom - 4) <= 1.5 || Math.abs(a.top - b.bottom - 4) <= 1.5;
    }
    return { open: !!pop, described: !!(el && el.getAttribute('aria-describedby') === 'pathPopover'), byPill };
  });
}

async function assertKept(page, f0, where) {
  const f = await focusState(page);
  const same = f.hash === f0.hash && f.dataId === f0.dataId && f.row === f0.row && f.pill === f0.pill;
  assert(same, `${where}: the focus went from ${describe(f0)} to ${describe(f)}`);
  assert(Math.abs(f.scrollTop - f0.scrollTop) <= 1, `${where}: the list moved (scrollTop ${f0.scrollTop} -> ${f.scrollTop})`);
}

// The next Tab goes on from the focused row: into it or to the next row.
async function assertNextTabFromRow(page, where) {
  const ok = await page.evaluate(() => { window.__row1596 = document.activeElement; return true; });
  assert(ok);
  await page.keyboard.press('Tab');
  const r = await page.evaluate(() => {
    const was = window.__row1596, el = document.activeElement;
    const tr = el && el.closest ? el.closest('#pktBody tr') : null;
    return { inSame: tr === was, inNext: !!tr && tr === was.nextElementSibling, tag: el && el.tagName };
  });
  assert(r.inSame || r.inNext, `${where}: the next Tab went to ${r.tag}, not on from the focused row`);
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
  try {
    for (const [w, h, k] of [[1280, 800, 0], [1280, 800, 24], [375, 560, 0], [375, 560, 18]]) {
      await step(`${w}x${h}: a row Tabbed to (row ${k + 1}) keeps the focus through live packets`, async () => {
        const { ctx, page, errors, live } = await openPackets(browser, w, h);
        try {
          const f0 = await tabToRow(page, k);
          assert(f0.row, 'precondition: a row has the focus');
          if (k > 6) assert(f0.scrollTop > 0, 'precondition: the list is scrolled');
          await live();
          await assertKept(page, f0, 'after a live packet');
          await live();
          await live();
          await assertKept(page, f0, 'after three live packets');
          await assertNextTabFromRow(page, 'after the live packets');
          assert(!errors.length, 'page errors: ' + errors.join('; '));
        } finally { await ctx.close(); }
      });
    }

    await step('1280x800 flat list (Group by Hash off): a row Tabbed to keeps the focus through a live packet', async () => {
      const { ctx, page, live } = await openPackets(browser, 1280, 800);
      try {
        await tabUntil(page, () => document.activeElement && document.activeElement.id === 'fGroup');
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => !document.getElementById('fGroup').classList.contains('active') &&
          !!document.querySelector('#pktBody tr[data-id][data-entry-idx]:not(.group-child)'));
        await page.waitForTimeout(300);
        const f0 = await tabToRow(page, 3);
        assert(f0.row && f0.dataId, 'precondition: a flat row has the focus: ' + describe(f0));
        await live();
        await assertKept(page, f0, 'flat, after a live packet');
      } finally { await ctx.close(); }
    });

    await step('1280x800: a "+N" pill keeps the focus through live packets, its popover as the user left it (open, closed, pinned)', async () => {
      const { ctx, page, live } = await openPackets(browser, 1280, 800);
      try {
        // Tab to the pill, on past it and back (Shift+Tab): the pill's own
        // focusin opens its popover. (Whether Tab passes clipped hop links on
        // the way is the last case's.)
        await tabUntil(page, inRow);
        await tabUntil(page, onPill);
        await page.keyboard.press('Tab');
        await page.keyboard.press('Shift+Tab');
        const f0 = await focusState(page);
        assert(f0.pill, 'precondition: Shift+Tab focused the pill: ' + describe(f0));
        assert((await popState(page)).open, 'precondition: focusing the pill opens its popover');
        await live();
        await assertKept(page, f0, 'pill, after a live packet');
        let s = await popState(page);
        assert(s.open && s.described && s.byPill, 'open popover, after a live packet: ' + JSON.stringify(s));
        await page.waitForTimeout(1300); // the pill pass after the redraw
        await assertKept(page, f0, 'pill, after the pill pass');
        await page.keyboard.press('Escape');
        assert(!(await popState(page)).open, 'precondition: Escape closes the popover');
        await live();
        await assertKept(page, f0, 'pill, closed popover, after a live packet');
        s = await popState(page);
        assert(!s.open, 'closed popover, after a live packet: it opened again');
        await page.keyboard.press('Enter'); // pinned
        await live();
        await assertKept(page, f0, 'pill, pinned popover, after a live packet');
        s = await popState(page);
        assert(s.open && s.byPill, 'pinned popover, after a live packet: ' + JSON.stringify(s));
        // Still pinned: Tab away and it stays open (unpinned, it would close).
        await page.keyboard.press('Tab');
        await page.waitForTimeout(400);
        assert((await popState(page)).open, 'pinned popover, after a live packet: it was no longer pinned');
      } finally { await ctx.close(); }
    });

    await step('1280x800: focus outside the rows stays there through a live packet', async () => {
      const { ctx, page, live } = await openPackets(browser, 1280, 800);
      try {
        await tabUntil(page, () => document.activeElement && document.activeElement.id === 'fHash');
        await live();
        const f = await focusState(page);
        assert(f.id === 'fHash', 'the filter input lost the focus to ' + describe(f));
      } finally { await ctx.close(); }
    });

    await step('1280x800: forward Tab to a "+N" pill skips the clipped hop links, and the pill keeps the focus through a scroll', async () => {
      const { ctx, page } = await openPackets(browser, 1280, 800);
      try {
        const clipped = [];
        await tabUntil(page, inRow);
        await tabUntil(page, onPill, { clipped });
        assert(!clipped.length, `forward Tab focused ${clipped.length} clipped hop link(s), first ${JSON.stringify(clipped[0])}`);
        const f0 = await focusState(page);
        const sl = await page.evaluate(() => document.activeElement.closest('.path-hops').scrollLeft);
        assert(sl === 0, `the pill's cell scrolled sideways (scrollLeft ${sl})`);
        // The pill's popover lists every hop, its links in the tab order.
        const popOut = await page.evaluate(() => {
          const pop = document.getElementById('pathPopover');
          return pop ? pop.querySelectorAll('[tabindex="-1"], [data-clipped-tab]').length : -1;
        });
        assert(popOut === 0, `the popover's hop links are out of the tab order (${popOut})`);
        // Scroll the list by keyboard, on the pill, then wait for the pill pass.
        for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowDown');
        await page.waitForTimeout(1300);
        const f = await focusState(page);
        assert(f.scrollTop > f0.scrollTop, 'precondition: ArrowDown scrolled the list');
        assert(f.pill && f.hash === f0.hash, `after a scroll, the pill lost the focus to ${describe(f)}`);
        // The next Tab goes on to the next row, not back into the clipped links.
        await page.keyboard.press('Tab');
        const c = await clippedFocus(page);
        assert(!c, 'the next Tab focused a clipped hop link: ' + JSON.stringify(c));
        let m = await clipTabMismatch(page);
        assert(m.clipped > 0 && !m.bad.length, `hop links in the tab order do not match the clipping: ${JSON.stringify(m)}`);
        // Wider: no redraw (the rows keep their height), but the pill pass
        // after the next scroll gives the hops that now show their links back.
        await page.setViewportSize({ width: 1600, height: 800 });
        await page.waitForTimeout(300);
        for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowDown');
        await page.waitForTimeout(1300);
        m = await clipTabMismatch(page);
        assert(!m.bad.length, `after a wider window and a scroll, hop links in the tab order do not match the clipping: ${JSON.stringify(m)}`);
      } finally { await ctx.close(); }
    });
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
