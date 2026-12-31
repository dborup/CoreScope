/**
 * E2E (#1511): the Packets list counts every row it has not drawn as one row
 * height. That height was read from the first row right after it was inserted,
 * before TableResponsive hid the columns, and never again when the width
 * changed. At 768x1024 the undrawn rows were counted as 29 px while the drawn
 * ones are 24 px, so the list jumped under the finger.
 *
 * Every case drives the list with real touch swipes (CDP touch events, with a
 * touch screen and a mobile viewport) over 1,000 packets and checks:
 *  - the height the list counts an undrawn row as is that of the drawn rows;
 *  - the packet under the finger keeps its place in the list while the finger
 *    moves it (see swipe());
 *  - after a width change, a rotation, or the "+N hidden" pill switched on or
 *    off, the packet at the top of the list stays where it was;
 *  - over 30,000 packets, scrolling never runs the re-measure (counted from
 *    the list's perf log) nor calls window.TableResponsive.apply() (the
 *    list's own re-apply after a render calls it from inside TableResponsive);
 *  - after a jump of the scrollbar, a resize keeps the packet at the top, and
 *    leaving the page and coming back opens the list at its top;
 *  - right after the page opens, the undrawn rows are counted at the drawn
 *    height and the rows are drawn once;
 *  - with taller rows drawn above the top packet, a resize either way still
 *    keeps it: the re-measure's final line-up makes up the difference, also
 *    when the render after it draws other rows (rows of fixed heights, so
 *    this does not depend on which fixture packets are in the time window);
 *  - (#1581) a row (grouped, flat, or a child of an expanded group) or a
 *    "+N" pill with the keyboard focus keeps it through the redraw a resize
 *    causes, without moving the list; focus outside the rows stays there, and
 *    a focused row the redraw no longer draws takes nobody's. The path
 *    popover of a focused pill stays by it and as the user left it (open,
 *    closed, pinned) through a resize and a scroll.
 *  - (#1597) on a phone, an open path popover (opened by focus or pinned by
 *    a tap) never widens the page through a resize or a rotation: each frame
 *    from the resize on, it is inside the window, by its pill again, or
 *    closed if the pill is no longer shown.
 *
 * The rows are the fixture's own, those with an emoji included: since #1567
 * they are as tall as the others with Apple's emoji font too.
 *
 * Chromium's scroll anchoring moves the list back after each jump, which hides
 * most of it. Not every browser does that, so the list is given
 * `overflow-anchor: none`: what is measured is the list's own arithmetic.
 * The resizes close together are run with anchoring on as well.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1511-packets-row-height-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const LOADED = 1000;
// Drawn rows differ by a px here and there and the list counts the rest at
// their mean, so a few px are left. Before the fix the packet under the finger
// moved up to 80 px at 768x1024; sizes the issue saw as fine moved 10 to 21 px.
const MAX_JUMP = 8;
// The packet at the top after a resize or a column change: the list lines it
// up where it is drawn, so only rounding is left.
const MAX_TOP_MOVE = 2;
// Every row one fixed height at each width, taller than any fixture row is
// drawn (38 px at 1440, 31 px at 768), so a case does not depend on which
// fixture packets are in the time window.
// The rows of packets 100 to 199 (and 10 to 19) are 10 px taller.
const TALL = '#pktBody tr[data-entry-idx^="1"]:not([data-entry-idx="1"])';
const FIXED_ROWS = '#pktBody tr[data-entry-idx] td { height: 44px; } ' + TALL + ' td { height: 54px; } ' +
  '@media (max-width: 1000px) { #pktBody tr[data-entry-idx] td { height: 34px; } ' + TALL + ' td { height: 44px; } }';

let passed = 0, failed = 0;
async function step(name, fn) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  const t0 = Date.now();
  const took = () => ` (${((Date.now() - t0) / 1000).toFixed(1)} s)`;
  try { await fn(); passed++; console.log('  ✓ ' + name + took()); }
  catch (e) { failed++; console.error('  ✗ ' + name + took() + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

async function openPackets(browser, w, h, loaded = LOADED, { anchoring = false, touch = true, heardThrice = false, style = '' } = {}) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, hasTouch: touch, isMobile: touch });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  // The list's perf log: the first measure of the row height, each re-measure,
  // and each re-measure that changed the counted height.
  const perf = { measured: [], remeasures: 0, changed: [] };
  await page.addInitScript(() => { window.__PERF_LOG_RENDER = true; });
  // A style the rows have from their first draw on.
  if (style) {
    await page.addInitScript((css) => {
      document.addEventListener('DOMContentLoaded', () => {
        const el = document.createElement('style');
        el.textContent = css;
        document.head.appendChild(el);
      });
    }, style);
  }
  page.on('console', (m) => {
    const t = m.text();
    // The arguments follow the format string: the numbers are at the end.
    const nums = (t.match(/-?\d+\.\d+/g) || []).map(Number);
    if (t.includes('row height measured')) perf.measured.push(nums[nums.length - 1]);
    else if (t.includes('row height re-measure')) perf.remeasures++;
    else if (t.includes('row height changed')) perf.changed.push(nums.slice(-2).join(' -> '));
  });
  // A narrow screen asks for the last hours only: repeat the server's own rows,
  // with hashes and times of their own, up to `loaded`.
  const hashOf = (i) => i.toString(16).padStart(16, '0');
  const realHash = new Map(); // a grouped row's hash -> the fixture packet it repeats
  await page.route(/\/api\/packets\?.*groupByHash=true/, async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    const real = body.packets || [];
    assert(real.length > 0, 'precondition: the fixture has recent packets');
    body.packets = Array.from({ length: loaded }, (_, i) => ({ ...real[i % real.length],
      hash: hashOf(i), latest: new Date(Date.now() - i * 1000).toISOString(),
      ...(heardThrice ? { count: 3, observation_count: 3 } : {}) }));
    body.packets.forEach((p, i) => realHash.set(p.hash, real[i % real.length].hash));
    body.total = loaded;
    await route.fulfill({ response: res, json: body });
  });
  // #1581: the flat list (Group by Hash off) the same way, each packet heard
  // twice: two rows, with ids of their own, share a hash.
  await page.route(/\/api\/packets\?(?!.*groupByHash=true)/, async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    const real = body.packets || [];
    assert(real.length > 0, 'precondition: the fixture has observations');
    body.packets = Array.from({ length: loaded }, (_, i) => {
      const at = new Date(Date.now() - i * 1000).toISOString();
      return { ...real[i % real.length], id: 1000000 + i, hash: hashOf(i >> 1), timestamp: at, first_seen: at };
    });
    body.total = loaded;
    await route.fulfill({ response: res, json: body });
  });
  // #1581: with heardThrice, every grouped row can expand, and expanding it
  // asks for its packet: the fixture packet it repeats, heard three times
  // (each fixture packet is heard once).
  await page.route(/\/api\/packets\/[0-9a-f]{16}(\?|$)/, async (route) => {
    const hash = new URL(route.request().url()).pathname.split('/').pop();
    if (!realHash.has(hash)) return route.continue();
    const res = await route.fetch({ url: BASE + '/api/packets/' + realHash.get(hash) });
    const body = await res.json();
    const o = body.observations[0];
    body.packet = { ...body.packet, hash };
    body.observations = [0, 1, 2].map(k => ({ ...o, id: 2000000 + parseInt(hash, 16) * 3 + k, hash,
      timestamp: new Date(Date.now() - k * 1000).toISOString() }));
    body.observation_count = 3;
    await route.fulfill({ response: res, json: body });
  });
  await page.goto(BASE + '/#/packets?timeWindow=180', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#pktBody tr[data-entry-idx]', { timeout: loaded > LOADED ? 60000 : 15000 });
  if (!anchoring) await page.addStyleTag({ content: '#pktLeft { overflow-anchor: none; }' });
  await settle(page);
  const cdp = await ctx.newCDPSession(page);
  return { ctx, page, cdp, perf };
}

// Wait until the list has stopped moving (a fling after a swipe, a re-render
// after a resize).
async function settle(page) {
  await page.evaluate(async () => {
    const list = document.getElementById('pktLeft');
    const frame = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 30)));
    let last = -1, same = 0;
    for (let i = 0; i < 200 && same < 5; i++) {
      await frame();
      const top = list.scrollTop;
      same = top === last ? same + 1 : 0;
      last = top;
    }
  });
  // Two frames for the redraw the last scroll position asked for (#2017).
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
}

// The height every undrawn row is counted as -- the top spacer holds exactly
// that many px per row above the first drawn one -- next to the drawn rows.
function rowHeights(page) {
  return page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('#pktBody tr[data-entry-idx]'));
    const spacer = document.querySelector('#vscroll-top > td');
    const drawn = {};
    let sum = 0;
    rows.forEach(tr => { const h = tr.getBoundingClientRect().height; sum += h; drawn[Math.round(h)] = (drawn[Math.round(h)] || 0) + 1; });
    const idx = Number(rows[0].dataset.entryIdx);
    // Below the drawn rows, the bottom spacer holds the rest.
    const lastIdx = Number(rows[rows.length - 1].dataset.entryIdx);
    const below = document.querySelector('#vscroll-bottom > td').getBoundingClientRect().height;
    return { counted: idx > 0 ? spacer.getBoundingClientRect().height / idx : null, firstIdx: idx, lastIdx, below,
      mean: sum / rows.length, drawn };
  });
}

// Drawn rows are not all one height (a badge can add a px), so the list counts
// an undrawn row at their mean.
function assertCountedIsDrawn(r, where, bound = 0.5) {
  assert(r.counted !== null, `${where}: precondition, the list is scrolled past its first drawn rows (first ${r.firstIdx})`);
  const off = Math.abs(r.counted - r.mean);
  console.log(`    ${where}: undrawn rows counted as ${r.counted.toFixed(2)} px, drawn ${r.mean.toFixed(2)} px on average`);
  assert(off <= bound, `${where}: undrawn rows counted as ${r.counted.toFixed(2)} px, drawn rows are ${r.mean.toFixed(2)} px on average ${JSON.stringify(r.drawn)}`);
}

function mainHeight(r) {
  return Number(Object.keys(r.drawn).sort((a, b) => r.drawn[b] - r.drawn[a])[0]);
}

// The first packet at the top of the list -- its top edge, or below the header
// while that is on screen -- how far below that line it is, and its height.
function topPacket(page) {
  return page.evaluate(() => {
    const top = document.getElementById('pktLeft').getBoundingClientRect().top;
    const line = Math.max(top, document.querySelector('#pktTable thead').getBoundingClientRect().bottom);
    for (const tr of document.querySelectorAll('#pktBody tr[data-entry-idx]')) {
      const r = tr.getBoundingClientRect();
      if (r.bottom > line + 1) return { idx: tr.dataset.entryIdx, off: r.top - line, h: r.height };
    }
    return null;
  });
}

// Where a given packet is now, against the same line.
function packetAt(page, idx) {
  return page.evaluate((idx) => {
    const top = document.getElementById('pktLeft').getBoundingClientRect().top;
    const line = Math.max(top, document.querySelector('#pktTable thead').getBoundingClientRect().bottom);
    const tr = document.querySelector('#pktBody tr[data-entry-idx="' + idx + '"]');
    if (!tr) return null;
    const r = tr.getBoundingClientRect();
    return { idx, off: r.top - line, h: r.height };
  }, idx);
}

// The packet that was at the top is where it was. A row that gets shorter keeps
// the same share of it above the top.
async function assertSameTop(page, before, where) {
  assert(before, `${where}: precondition, a packet is at the top of the list`);
  const after = await packetAt(page, before.idx);
  assert(after, `${where}: packet ${Number(before.idx) + 1} was at the top and is no longer drawn`);
  const moved = Math.abs(after.off - before.off * after.h / before.h);
  console.log(`    ${where}: the top packet moved ${moved.toFixed(1)} px`);
  assert(moved <= MAX_TOP_MOVE, `${where}: packet ${Number(before.idx) + 1} was at the top (${before.off.toFixed(1)} px) and moved ${moved.toFixed(1)} px (now ${after.off.toFixed(1)} px)`);
}

// One upward swipe with a held finger. Returns how far the packet that was
// under the finger moved within the list while the finger moved it, at worst:
// its place in the list's content (its top below the list's top, plus how far
// the list is scrolled). The list's own arithmetic moves it there -- undrawn
// rows counted at another height than the drawn ones they replace. How closely
// the scroll follows the finger is the browser's (Chromium resamples touch
// input, so the scroll can lead or lag the finger by several px) and is not
// counted; the swipe only has to scroll the list.
async function swipe(page, cdp, distance, steps = 8) {
  const box = await page.evaluate(() => {
    const r = document.getElementById('pktLeft').getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), bottom: Math.round(r.bottom) };
  });
  const x = box.x;
  let y = box.bottom - 40;
  const where = (idx) => page.evaluate((idx) => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
    const list = document.getElementById('pktLeft');
    const tr = idx == null ? document.elementFromPoint(window.__swipeX, window.__swipeY)?.closest('tr[data-entry-idx]')
      : document.querySelector('#pktBody tr[data-entry-idx="' + idx + '"]');
    resolve(tr ? { idx: tr.dataset.entryIdx, at: tr.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop, scrollTop: list.scrollTop } : null);
  }))), idx);
  await page.evaluate(({ x, y }) => { window.__swipeX = x; window.__swipeY = y; }, { x, y: y - 20 });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  // Move past the touch slop before taking the packet under the finger.
  y -= 20;
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] });
  const anchor = await where(null);
  assert(anchor, 'precondition: a packet is under the finger');
  let worst = 0, last = anchor;
  for (let i = 1; i <= steps; i++) {
    y = Math.round(box.bottom - 60 - (distance * i) / steps);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] });
    const now = await where(anchor.idx);
    if (!now) continue;
    last = now;
    worst = Math.max(worst, Math.abs(now.at - anchor.at));
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  assert(last.scrollTop - anchor.scrollTop >= distance / 2,
    `precondition: the swipe scrolled the list (${Math.round(last.scrollTop - anchor.scrollTop)} px for a ${distance} px swipe)`);
  await settle(page);
  return worst;
}

async function swipes(page, cdp, count, h) {
  const out = [];
  for (let i = 0; i < count; i++) out.push(Math.round(await swipe(page, cdp, Math.round(h * 0.45))));
  return out;
}

function assertNoJump(jumps, where) {
  const worst = Math.max(...jumps);
  console.log(`    ${where}: largest jump of the packet under the finger ${worst} px (${jumps.join(', ')})`);
  assert(worst <= MAX_JUMP, `${where}: the packet under the finger jumped up to ${worst} px within the list (swipes: ${jumps.join(', ')} px)`);
}

// Right after the page opens, the rows below the drawn ones are counted at the
// drawn height (the list is as long as its rows), and the first measure itself
// was right: taken once the columns this width hides were hidden and the path
// pass had drawn its "+N" pills, so no re-measure had to change it.
async function assertOpenedRight(page, perf, where, loaded = LOADED) {
  const r = await rowHeights(page);
  const below = r.below / (loaded - 1 - r.lastIdx);
  const first = perf.measured[0];
  console.log(`    ${where}: first measured ${first != null ? first.toFixed(2) : '?'} px; rows below the drawn ones counted as ${below.toFixed(2)} px, drawn ${r.mean.toFixed(2)} px; re-measures that changed it: ${perf.changed.length}`);
  assert(perf.measured.length === 1, `${where}: precondition, the row height was measured once on opening (${perf.measured.length})`);
  assert(Math.abs(below - r.mean) <= 0.5, `${where}: the rows below the drawn ones are counted as ${below.toFixed(2)} px, drawn rows are ${r.mean.toFixed(2)} px`);
  assert(Math.abs(first - r.mean) <= 0.5 && perf.changed.length === 0,
    `${where}: the first measure counted ${first.toFixed(2)} px, drawn rows are ${r.mean.toFixed(2)} px (re-measures that changed it: ${perf.changed.join(', ') || 'none'})`);
}

// A jump of the scrollbar (or End key, or a fast fling): the list moves past
// every row it has drawn in one go.
async function jumpTo(page, scrollTop) {
  await page.evaluate((y) => { document.getElementById('pktLeft').scrollTop = y; }, scrollTop);
  await settle(page);
}

function hiddenColumns(page) {
  return page.evaluate(() => Array.from(document.querySelectorAll('#pktTable thead th'))
    .map(th => (th.classList.contains('col-hidden') ? 1 : 0)).join(''));
}

// #1581: what has the keyboard focus, and the row of the list it is in.
function focusState(page) {
  return page.evaluate(() => {
    const el = document.activeElement;
    const tr = el && el.closest ? el.closest('#pktBody tr[data-entry-idx]') : null;
    return { tag: el ? el.tagName : null, id: (el && el.id) || '', hash: tr ? tr.dataset.hash : null,
      dataId: tr ? tr.dataset.id || '' : null, entryIdx: tr ? tr.dataset.entryIdx : null, row: !!tr && el === tr,
      pill: !!(el && el.classList && el.classList.contains('path-overflow-pill')) };
  });
}

// #1581: the focused pill and the path popover: whether it is open, and
// whether the pill names it (aria-describedby).
function popState(page) {
  return page.evaluate(() => {
    const el = document.activeElement;
    const pop = document.getElementById('pathPopover');
    return { pill: !!(el && el.classList.contains('path-overflow-pill')), connected: !!(el && el.isConnected),
      hash: el && el.closest('tr') ? el.closest('tr').dataset.hash : null, open: !!pop,
      described: !!(el && el.getAttribute('aria-describedby') === 'pathPopover') };
  });
}

// #1581: the open popover stands by the focused pill: 4 px below it (above it
// when there is no room below), at its left edge unless the screen's right
// edge pushes it in.
async function assertPopoverByPill(page, where) {
  const g = await page.evaluate(() => {
    const pill = document.activeElement, pop = document.getElementById('pathPopover');
    if (!pop || !pill) return null;
    const a = pill.getBoundingClientRect(), b = pop.getBoundingClientRect();
    return { below: +(b.top - a.bottom).toFixed(1), above: +(a.top - b.bottom).toFixed(1),
      left: +(b.left - a.left).toFixed(1), pushedIn: b.right >= window.innerWidth - 9 };
  });
  assert(g, `${where}: no popover`);
  const byIt = (Math.abs(g.below - 4) <= 1.5 || Math.abs(g.above - 4) <= 1.5) && (Math.abs(g.left) <= 1.5 || g.pushedIn);
  assert(byIt, `${where}: the popover is not by its pill (px from the pill: ${JSON.stringify(g)})`);
}

// #1597: how wide the page is, and where the path popover and the pill it
// belongs to (aria-describedby) are.
function popoverPlace(page) {
  return page.evaluate(() => {
    const pop = document.getElementById('pathPopover');
    const anchor = document.querySelector('[aria-describedby="pathPopover"]');
    const out = { pageW: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth), pop: null, anchor: !!anchor };
    if (pop) {
      const b = pop.getBoundingClientRect();
      out.pop = { left: +b.left.toFixed(1), right: +b.right.toFixed(1) };
      if (anchor) {
        const a = anchor.getBoundingClientRect();
        out.anchorShown = anchor.isConnected && anchor.getClientRects().length > 0;
        out.anchorLeft = +a.left.toFixed(1);
        out.below = +(b.top - a.bottom).toFixed(1);
        out.above = +(a.top - b.bottom).toFixed(1);
      }
    }
    return out;
  });
}

// Focus the "+N" pill of a row well inside the list, without scrolling.
async function focusPillOnScreen(page, margin = 100) {
  const target = await page.evaluate((margin) => {
    const list = document.getElementById('pktLeft').getBoundingClientRect();
    for (const tr of document.querySelectorAll('#pktBody tr[data-entry-idx]')) {
      const r = tr.getBoundingClientRect();
      const pill = tr.querySelector('.path-overflow-pill');
      if (r.top > list.top + margin && r.bottom < list.bottom - margin && pill && pill.getClientRects().length) {
        pill.focus({ preventScroll: true });
        return { hash: tr.dataset.hash, entryIdx: tr.dataset.entryIdx };
      }
    }
    return null;
  }, margin);
  assert(target, 'precondition: a row on screen has a "+N" pill');
  const f = await focusState(page);
  assert(f.pill && f.hash === target.hash, 'precondition: the pill took the focus');
  return target;
}

// Focus the row at `at` of the list's height (0.5 is the middle) without
// scrolling, as Tab and the arrow keys leave a row on screen.
async function focusRowAt(page, at) {
  const target = await page.evaluate((at) => {
    const r = document.getElementById('pktLeft').getBoundingClientRect();
    // Below the list, elementFromPoint() finds nothing: take the row by its
    // place instead.
    const y = r.top + r.height * at;
    const tr = Array.from(document.querySelectorAll('#pktBody tr[data-entry-idx]')).find(t => {
      const b = t.getBoundingClientRect();
      return b.top <= y && b.bottom > y;
    });
    if (!tr) return null;
    tr.focus({ preventScroll: true });
    return { hash: tr.dataset.hash, entryIdx: tr.dataset.entryIdx };
  }, at);
  assert(target, 'precondition: a row is drawn there');
  const f = await focusState(page);
  assert(f.row && f.hash === target.hash, 'precondition: the row took the focus');
  return target;
}

(async () => {
  console.log('\n=== #1511 Packets: rows counted at the height they are drawn ===');
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    // The 768x1024 page stays open for the "+N hidden" case below, mid-list.
    let tablet = null;
    for (const vp of [{ w: 768, h: 1024 }, { w: 1280, h: 800 }, { w: 375, h: 560 }]) {
      await step(`${vp.w}x${vp.h}: touch swipes keep the packet under the finger`, async () => {
        const opened = await openPackets(browser, vp.w, vp.h);
        const { ctx, page, cdp, perf } = opened;
        try {
          await assertOpenedRight(page, perf, `${vp.w}x${vp.h} opened`);
          // The first two swipes stay within the rows drawn at the start.
          const jumps = await swipes(page, cdp, 4, vp.h);
          if (vp.w === 768) tablet = opened;
          assertCountedIsDrawn(await rowHeights(page), `${vp.w}x${vp.h}`);
          assertNoJump(jumps, `${vp.w}x${vp.h}`);
        } finally {
          if (opened !== tablet) await ctx.close();
        }
      });
    }

    // A change of width, and a phone turned: the drawn rows get another height.
    for (const c of [
      { name: 'width 1024 -> 700 px', from: { w: 1024, h: 768 }, to: { w: 700, h: 768 } },
      { name: 'phone turned 390x844 -> 844x390', from: { w: 390, h: 844 }, to: { w: 844, h: 390 } },
    ]) {
      await step(`${c.name} mid-list: the top packet stays, then swipes keep the packet under the finger`, async () => {
        const { ctx, page, cdp } = await openPackets(browser, c.from.w, c.from.h);
        try {
          await swipes(page, cdp, 4, c.from.h);
          const before = await rowHeights(page);
          const top = await topPacket(page);
          await page.setViewportSize({ width: c.to.w, height: c.to.h });
          await settle(page);
          const after = await rowHeights(page);
          assert(mainHeight(before) !== mainHeight(after),
            `precondition: the change gives the rows another height (${JSON.stringify(before.drawn)} -> ${JSON.stringify(after.drawn)})`);
          await assertSameTop(page, top, c.name);
          assertCountedIsDrawn(after, `after ${c.name}`);
          const jumps = await swipes(page, cdp, 2, c.to.h);
          assertNoJump(jumps, `after ${c.name}`);
        } finally {
          await ctx.close();
        }
      });
    }

    await step('768x1024 mid-list: "+N hidden" on and off keeps the top packet and the row height', async () => {
      // Run alone (ONLY=...), the page of the first step is not there.
      if (!tablet) {
        tablet = await openPackets(browser, 768, 1024);
        await swipes(tablet.page, tablet.cdp, 4, 1024);
      }
      const { ctx, page, cdp } = tablet;
      try {
        const hidden = await rowHeights(page);
        // The header has scrolled away mid-list; a tap would scroll back to
        // it. Press the pill the way a keyboard does, where the list is.
        let top = await topPacket(page);
        await page.evaluate(() => document.querySelector('#pktTable thead .col-hidden-pill:not(.col-rehide-pill)').click());
        await settle(page);
        const shown = await rowHeights(page);
        assert(mainHeight(hidden) !== mainHeight(shown),
          `precondition: showing the columns gives the rows another height (${JSON.stringify(hidden.drawn)} -> ${JSON.stringify(shown.drawn)})`);
        await assertSameTop(page, top, 'columns shown');
        assertCountedIsDrawn(shown, 'columns shown');
        assertNoJump(await swipes(page, cdp, 2, 1024), 'columns shown');

        top = await topPacket(page);
        await page.evaluate(() => document.querySelector('#pktTable thead .col-rehide-pill').click());
        await settle(page);
        await assertSameTop(page, top, 'columns hidden again');
        assertCountedIsDrawn(await rowHeights(page), 'columns hidden again');
        assertNoJump(await swipes(page, cdp, 2, 1024), 'columns hidden again');
      } finally {
        await ctx.close();
      }
    });

    // A jump past the drawn rows, then a resize: the packet the user sees stays
    // at the top, whether the resize changes the hidden columns, the row height
    // through CSS only, or nothing. Then away to Nodes, a resize there, and
    // back: the list opens at its top, as it always has, at the new height.
    await step('after a jump of the scrollbar, a resize keeps the top packet; Nodes and back opens at the top', async () => {
      const { ctx, page } = await openPackets(browser, 1440, 900);
      try {
        for (const c of [
          { to: { w: 1400, h: 900 }, jump: 9000, change: 'nothing' },
          { to: { w: 768, h: 900 }, jump: 5000, change: 'columns and height' },
          { to: { w: 700, h: 900 }, jump: 9000, change: 'nothing' },
          // 640 px is a CSS breakpoint, not a column one: rows 24 -> 30 px.
          { to: { w: 600, h: 900 }, jump: 4000, change: 'height' },
        ]) {
          const where = `jump to ${c.jump}, then ${c.to.w}x${c.to.h}`;
          await jumpTo(page, c.jump);
          const before = await rowHeights(page);
          const cols = await hiddenColumns(page);
          const top = await topPacket(page);
          await page.setViewportSize({ width: c.to.w, height: c.to.h });
          await settle(page);
          const after = await rowHeights(page);
          const sameCols = cols === await hiddenColumns(page);
          const sameHeight = mainHeight(before) === mainHeight(after);
          assert(sameCols === !c.change.includes('columns') && sameHeight === !c.change.includes('height'),
            `precondition, ${where}: the resize changes ${c.change} (columns ${sameCols ? 'same' : 'changed'}, rows ${JSON.stringify(before.drawn)} -> ${JSON.stringify(after.drawn)})`);
          await assertSameTop(page, top, where);
          assertCountedIsDrawn(after, `after ${where}`);
        }

        // Away at 600 px, back at 768 px: the rows are 24 px, not 30, now.
        await jumpTo(page, 6000);
        await page.evaluate(() => { location.hash = '#/nodes'; });
        await page.waitForSelector('#pktLeft', { state: 'detached' });
        await page.setViewportSize({ width: 768, height: 900 });
        await page.waitForFunction(() => window.innerWidth === 768, null, { timeout: 15000 });
        await page.evaluate(() => { location.hash = '#/packets?timeWindow=180'; });
        await page.waitForSelector('#pktBody tr[data-entry-idx]');
        await settle(page);
        const back = await page.evaluate(() => ({
          scrollTop: document.getElementById('pktLeft').scrollTop,
          first: document.querySelector('#pktBody tr[data-entry-idx]').dataset.entryIdx,
        }));
        console.log(`    back from Nodes at another width: scrollTop ${back.scrollTop}, first drawn packet ${Number(back.first) + 1}`);
        assert(back.scrollTop === 0 && back.first === '0', `back from Nodes, the list opened at scrollTop ${back.scrollTop} (first drawn packet ${Number(back.first) + 1}), not at its top`);
        await jumpTo(page, 3000);
        assertCountedIsDrawn(await rowHeights(page), 'back from Nodes at another width');
      } finally {
        await ctx.close();
      }
    });

    // Resizes close together: a window dragged, a phone turned through an
    // in-between size. Each resize re-measures in the next frame; one that
    // comes before the frame after the redraw must not take the top packet
    // from rows the newer width has already moved.
    for (const anchoring of [false, true]) {
      await step(`resizes close together keep the top packet (scroll anchoring ${anchoring ? 'on' : 'off'})`, async () => {
        const run = async (from, sizes, gap, jump) => {
          const { ctx, page } = await openPackets(browser, from.w, from.h, LOADED, { anchoring });
          try {
            await jumpTo(page, jump);
            const top = await topPacket(page);
            for (let i = 0; i < sizes.length; i++) {
              // Kept fixed: the gap between resizes is the thing under test (#2017).
              if (i && gap) await page.waitForTimeout(gap);
              await page.setViewportSize({ width: sizes[i].w, height: sizes[i].h });
            }
            await settle(page);
            const where = `${from.w}x${from.h} -> ${sizes.map(s => s.w + 'x' + s.h).join(' -> ')}, ${gap} ms apart`;
            await assertSameTop(page, top, where);
            assertCountedIsDrawn(await rowHeights(page), `after ${where}`);
          } finally {
            await ctx.close();
          }
        };
        for (const gap of [0, 16, 50, 100, 200]) {
          await run({ w: 768, h: 1024 }, [{ w: 700, h: 1024 }, { w: 600, h: 1024 }, { w: 768, h: 1024 }], gap, 5000);
        }
        // A phone turned, with a size in between as some browsers send it.
        await run({ w: 390, h: 844 }, [{ w: 600, h: 844 }, { w: 844, h: 390 }], 0, 5000);
        // A window edge dragged, one resize per frame.
        await run({ w: 1000, h: 800 }, [900, 800, 700, 600, 560].map(w => ({ w, h: 800 })), 16, 5000);
      });
    }

    // A window dragged across widths that hide no column and keep the row
    // height: the re-measure runs each frame but never redraws the rows. (The
    // header above the rows changes height on the way, as on master: the top
    // packet moves with it, which is not the list's row arithmetic.)
    await step('1440x900 mid-list: a drag across widths with no layout change redraws nothing', async () => {
      const { ctx, page, perf } = await openPackets(browser, 1440, 900);
      try {
        await jumpTo(page, 5000);
        const cols = await hiddenColumns(page);
        const remeasures = perf.remeasures, changed = perf.changed.length;
        for (let w = 1440; w >= 1040; w -= 8) {
          await page.setViewportSize({ width: w, height: 900 });
          // Kept fixed: the pacing of a drag across widths is under test (#2017).
          await page.waitForTimeout(16);
        }
        await settle(page);
        assert(cols === await hiddenColumns(page), 'precondition: the drag hides no column');
        console.log(`    ${perf.remeasures - remeasures} re-measures, ${perf.changed.length - changed} changes of the counted height`);
        assert(perf.remeasures - remeasures >= 10, `precondition: the drag ran the re-measure (${perf.remeasures - remeasures} times)`);
        assert(perf.changed.length === changed, `the drag changed the counted height ${perf.changed.length - changed} times: ${perf.changed.slice(changed).join(', ')}`);
      } finally {
        await ctx.close();
      }
    });

    // The column menu hides a column without TableResponsive: Path off at
    // 1440 px makes the rows shorter. The menu button scrolls away with the
    // rows, so a user unticks Path at the top of the list and then scrolls:
    // the rows below are counted at the height the re-measure took from the
    // rows drawn at the top. Their mix of heights is not quite that of the
    // rows further down, so the bound here is 1 px, not 0.5.
    await step('1440x900: Path unticked in the column menu, then a scroll, counts the rows at their new height', async () => {
      const { ctx, page } = await openPackets(browser, 1440, 900);
      try {
        const before = await rowHeights(page);
        await page.click('#colToggleBtn');
        await page.click('#colToggleMenu input[data-col="path"]');
        await page.click('#pktLeft thead');  // closes the menu
        await settle(page);
        await page.hover('#pktLeft tbody tr[data-entry-idx]');
        for (let i = 0; i < 14; i++) { await page.mouse.wheel(0, 300); await page.waitForTimeout(50); } // Kept fixed: wheel pacing (#2017).
        await settle(page);
        const after = await rowHeights(page);
        assert(mainHeight(before) !== mainHeight(after),
          `precondition: hiding Path gives the rows another height (${JSON.stringify(before.drawn)} -> ${JSON.stringify(after.drawn)})`);
        assert(after.firstIdx >= 100, `precondition: the wheel scrolled past the rows drawn at the top (first drawn packet ${after.firstIdx + 1})`);
        assertCountedIsDrawn(after, `Path unticked, then scrolled to packet ${after.firstIdx + 1}`, 1);
      } finally {
        await ctx.close();
      }
    });

    // #1511/#1581: after a resize the list puts the top packet back by the
    // counted height, then lines it up where it is drawn. The drawn rows above
    // it differ from their mean: the line-up makes up the difference. Here
    // every row is one fixed height at each width (whichever fixture packets
    // are in the time window), the rows of packets 100 to 199 (and 10 to 19)
    // are 10 px taller, and the top packet has some of them drawn above it and
    // short rows below. The list picks the rows it draws from the scroll
    // position alone, so the render after the line-up can stop drawing some
    // of the taller rows above (1440 -> 768) or draw more of them
    // (768 -> 1440). Before the fix, that moved the top packet by 20 to 40 px
    // at each of these starts.
    for (const { start, from, to } of [
      { start: 205, from: 1440, to: 768 },
      { start: 208, from: 1440, to: 768 },
      { start: 205, from: 768, to: 1440 },
      { start: 208, from: 768, to: 1440 },
    ]) {
      await step(`${from}x900 -> ${to}x900 with taller rows drawn above the top packet (from packet ${start + 1}): the final line-up keeps it`, async () => {
        const { ctx, page } = await openPackets(browser, from, 900, LOADED, { style: FIXED_ROWS });
        try {
          // A jump just short of it draws its row: a few tries, the list
          // counts the undrawn rows at the mean of the drawn ones.
          for (let i = 0; i < 4 && !(await packetAt(page, start)); i++) {
            const r0 = await rowHeights(page);
            await jumpTo(page, (start - 10) * r0.mean);
          }
          await page.evaluate((idx) => {
            const list = document.getElementById('pktLeft');
            const line = Math.max(list.getBoundingClientRect().top, document.querySelector('#pktTable thead').getBoundingClientRect().bottom);
            const tr = document.querySelector('#pktBody tr[data-entry-idx="' + idx + '"]');
            list.scrollTop += tr.getBoundingClientRect().top + tr.getBoundingClientRect().height / 3 - line;
          }, start);
          await settle(page);
          const top = await topPacket(page);
          const r = await rowHeights(page);
          console.log(`    packet ${Number(top.idx) + 1} at the top (${top.off.toFixed(1)} px), first drawn ${r.firstIdx + 1}, rows ${JSON.stringify(r.drawn)}`);
          assert(Object.keys(r.drawn).length === 2,
            `precondition: the rows are drawn at two heights, short and taller (${JSON.stringify(r.drawn)})`);
          assert(Number(top.idx) >= 200 && Number(top.idx) <= 230 && r.firstIdx < 200,
            `precondition: the top packet follows the taller rows, some of them drawn above it (top ${Number(top.idx) + 1}, first drawn ${r.firstIdx + 1})`);
          await page.setViewportSize({ width: to, height: 900 });
          await settle(page);
          const after = await rowHeights(page);
          assert(Object.keys(after.drawn).length === 2 && mainHeight(after) !== mainHeight(r),
            `precondition: at ${to} the rows are drawn at two other heights (${JSON.stringify(r.drawn)} -> ${JSON.stringify(after.drawn)})`);
          await assertSameTop(page, top, `taller rows above, ${from} -> ${to}`);
        } finally {
          await ctx.close();
        }
      });
    }

    // #1581: a resize that changes the row height redraws every row. A row (or
    // the "+N" pill in it) that had the keyboard focus keeps it, without moving
    // the list; focus elsewhere stays where it is; a row the redraw no longer
    // draws takes nobody's focus.
    // A row in the middle of the list, and one drawn just below it (the next
    // Tab, or the arrow keys, on a list the user has scrolled): that one must
    // not be scrolled to either.
    for (const c of [
      { from: { w: 1440, h: 900 }, to: { w: 768, h: 900 }, at: 0.5 },
      { from: { w: 1440, h: 900 }, to: { w: 768, h: 900 }, at: 1.15 },
      { from: { w: 1280, h: 800 }, to: { w: 768, h: 800 }, at: 0.5 },
      { from: { w: 375, h: 560 }, to: { w: 560, h: 375 }, at: 0.5 },
    ]) await step(`${c.from.w}x${c.from.h} -> ${c.to.w}x${c.to.h} mid-list: a focused row (at ${c.at} of the list) keeps the focus`, async () => {
      const { ctx, page } = await openPackets(browser, c.from.w, c.from.h);
      try {
        await jumpTo(page, 5000);
        const target = await focusRowAt(page, c.at);
        const before = await rowHeights(page);
        const top = await topPacket(page);
        await page.setViewportSize({ width: c.to.w, height: c.to.h });
        await settle(page);
        const after = await rowHeights(page);
        assert(mainHeight(before) !== mainHeight(after), `precondition: the resize gives the rows another height (${JSON.stringify(before.drawn)} -> ${JSON.stringify(after.drawn)})`);
        const f = await focusState(page);
        console.log(`    focused before: packet ${Number(target.entryIdx) + 1}; after: ${f.entryIdx != null ? 'packet ' + (Number(f.entryIdx) + 1) : f.tag}`);
        assert(f.row && f.hash === target.hash, `the focused row lost the focus to ${f.tag}${f.id ? '#' + f.id : ''} (row ${f.hash})`);
        await assertSameTop(page, top, `focused row, ${c.from.w} -> ${c.to.w}`);
        // The next Tab goes on from that row, not from the top of the page.
        await page.keyboard.press('Tab');
        const next = await focusState(page);
        assert(next.entryIdx != null && Number(next.entryIdx) >= Number(target.entryIdx),
          `Tab after the resize went to ${next.tag}${next.id ? '#' + next.id : ''}, not on from packet ${Number(target.entryIdx) + 1}`);
      } finally {
        await ctx.close();
      }
    });

    // #1581: a flat-mode row and a child row of an expanded group are known by
    // data-id as well: another row of the same packet (the other observation,
    // or the group's header) shares the data-hash. (On a phone a group row
    // selects rather than expands: no child rows there.)
    for (const c of [
      { kind: 'flat', from: { w: 1440, h: 900 }, to: { w: 768, h: 900 } },
      { kind: 'flat', from: { w: 375, h: 560 }, to: { w: 560, h: 375 } },
      { kind: 'child', from: { w: 1440, h: 900 }, to: { w: 768, h: 900 } },
    ]) await step(`${c.from.w}x${c.from.h} -> ${c.to.w}x${c.to.h} mid-list: a focused ${c.kind === 'flat' ? 'flat-mode row' : 'child row of an expanded group'} keeps the focus, not another row of its packet`, async () => {
      const kind = c.kind;
      const { ctx, page } = await openPackets(browser, c.from.w, c.from.h, LOADED, { heardThrice: kind === 'child' });
      try {
        if (kind === 'flat') {
          await page.evaluate(() => document.getElementById('fGroup').click());
          await page.waitForFunction(() => document.querySelectorAll('#pktBody tr[data-id]:not(.group-child)').length > 10);
        }
        await jumpTo(page, 5000);
        if (kind === 'child') {
          // Expand a group in the middle of the list with Enter.
          const hash = await page.evaluate(() => {
            const r = document.getElementById('pktLeft').getBoundingClientRect();
            const tr = Array.from(document.querySelectorAll('#pktBody tr[data-hash]:not([data-id])'))
              .find(t => t.getBoundingClientRect().top > r.top + r.height * 0.3);
            tr.focus({ preventScroll: true });
            return tr.dataset.hash;
          });
          await page.keyboard.press('Enter');
          await page.waitForFunction((h) => document.querySelectorAll(`#pktBody tr.group-child[data-parent-hash="${h}"]`).length === 3, hash);
          await settle(page);
        }
        // A row whose packet has a row drawn above it.
        const target = await page.evaluate((kind) => {
          const r = document.getElementById('pktLeft').getBoundingClientRect();
          const tr = Array.from(document.querySelectorAll(kind === 'flat' ? '#pktBody tr[data-id]' : '#pktBody tr.group-child'))
            .find(t => { const b = t.getBoundingClientRect(); return b.top > r.top + 60 && b.bottom < r.bottom - 60 &&
              t.previousElementSibling && t.previousElementSibling.dataset.hash === t.dataset.hash; });
          if (!tr) return null;
          tr.focus({ preventScroll: true });
          return { hash: tr.dataset.hash, dataId: tr.dataset.id, entryIdx: tr.dataset.entryIdx };
        }, kind);
        assert(target, `precondition: a ${kind} row on screen shares its hash with the row above it`);
        const before = await rowHeights(page);
        const top = await topPacket(page);
        await page.setViewportSize({ width: c.to.w, height: c.to.h });
        await settle(page);
        const after = await rowHeights(page);
        assert(mainHeight(before) !== mainHeight(after), `precondition: the resize gives the rows another height (${JSON.stringify(before.drawn)} -> ${JSON.stringify(after.drawn)})`);
        const f = await focusState(page);
        assert(f.row && f.hash === target.hash && f.dataId === target.dataId,
          `the focused ${kind} row (id ${target.dataId}) lost the focus to ${f.tag}${f.id ? '#' + f.id : ''} (row ${f.hash}, id ${f.dataId})`);
        await assertSameTop(page, top, `focused ${kind} row, ${c.from.w} -> ${c.to.w}`);
      } finally {
        await ctx.close();
      }
    });

    // The "+N" pill only shows while the Path column does, and the rows are
    // the same height at every width that shows it. A media rule gives them
    // another height below 1300 px, as the 640 px breakpoint does at narrower
    // widths. (A resize that hides the Path column hides the focused pill, and
    // the browser takes the focus from it before the list redraws.)
    await step('1440x900 -> 1280x900 mid-list: a focused "+N" pill keeps the focus through a resize that changes the row height', async () => {
      // A desktop window: on a mobile viewport the open popover of the
      // focused pill widens the page.
      const { ctx, page } = await openPackets(browser, 1440, 900, LOADED, { touch: false });
      try {
        await page.addStyleTag({ content: '@media (max-width: 1300px) { #pktBody td { padding-top: 6px; padding-bottom: 6px; } }' });
        await jumpTo(page, 5000);
        const target = await focusPillOnScreen(page);
        const before = await rowHeights(page);
        const top = await topPacket(page);
        await page.setViewportSize({ width: 1280, height: 900 });
        await settle(page);
        // The pill pass after a redraw replaces the pills up to 1 s later.
        // Kept fixed: a 1 s timer with no observable state, and the focus must stay after it (#2017).
        await page.waitForTimeout(1300);
        const after = await rowHeights(page);
        assert(mainHeight(before) !== mainHeight(after), `precondition: the resize gives the rows another height (${JSON.stringify(before.drawn)} -> ${JSON.stringify(after.drawn)})`);
        const f = await focusState(page);
        assert(f.pill && f.hash === target.hash, `the focused pill lost the focus to ${f.tag}${f.id ? '#' + f.id : ''} (row ${f.hash}, pill ${f.pill})`);
        await assertSameTop(page, top, 'focused pill, 1440 -> 1280');
      } finally {
        await ctx.close();
      }
    });

    // #1581: the redraw replaces the focused pill and closes its popover, and
    // the new pill takes the focus. The popover comes back as the user left
    // it: open by the new pill, closed after Escape, or pinned.
    await step('1440x900 <-> 1280x900 mid-list: a resize leaves the focused pill\'s popover as the user left it (open, closed, pinned)', async () => {
      const { ctx, page } = await openPackets(browser, 1440, 900, LOADED, { touch: false });
      const resizeTo = async (w) => {
        const before = await rowHeights(page);
        await page.setViewportSize({ width: w, height: 900 });
        await settle(page);
        await page.waitForTimeout(1300); // the pill pass, up to 1 s later; kept fixed: a 1 s timer with no observable state (#2017)
        const after = await rowHeights(page);
        assert(mainHeight(before) !== mainHeight(after), `precondition: the resize to ${w} gives the rows another height (${JSON.stringify(before.drawn)} -> ${JSON.stringify(after.drawn)})`);
      };
      try {
        await page.addStyleTag({ content: '@media (max-width: 1300px) { #pktBody td { padding-top: 6px; padding-bottom: 6px; } }' });
        await jumpTo(page, 5000);
        const target = await focusPillOnScreen(page);
        assert((await popState(page)).open, 'precondition: focusing the pill opens its popover');
        await resizeTo(1280);
        let s = await popState(page);
        assert(s.pill && s.hash === target.hash && s.open && s.described, `open popover, after a resize: ${JSON.stringify(s)}`);
        await assertPopoverByPill(page, 'open popover, after a resize');

        await page.keyboard.press('Escape');
        assert(!(await popState(page)).open, 'precondition: Escape closes the popover');
        await resizeTo(1440);
        s = await popState(page);
        assert(s.pill && s.hash === target.hash && !s.open, `closed popover, after a resize: ${JSON.stringify(s)}`);

        await page.keyboard.press('Enter');
        assert((await popState(page)).open, 'precondition: Enter pins the popover open');
        await resizeTo(1280);
        s = await popState(page);
        assert(s.pill && s.hash === target.hash && s.open && s.described, `pinned popover, after a resize: ${JSON.stringify(s)}`);
        await assertPopoverByPill(page, 'pinned popover, after a resize');
        // Still pinned: the pointer over the pill and away leaves it open.
        const box = await page.evaluate(() => { const r = document.activeElement.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
        await page.mouse.move(box.x, box.y);
        await page.mouse.move(box.x - 300, box.y + 2);
        await page.waitForTimeout(400); // kept fixed: a pinned popover must stay open, a late close has to show (#2017)
        s = await popState(page);
        assert(s.pill && s.open, `pinned popover, after a resize and the pointer over the pill and away: ${JSON.stringify(s)}`);
        await page.keyboard.press('Enter');
        assert(!(await popState(page)).open, 'Enter on the pill after a resize left the pinned popover open');
      } finally {
        await ctx.close();
      }
    });

    // #1581: the pill pass after each render (a scroll too) replaces every
    // pill. A focused pill hands the focus to its successor, and the popover
    // stays as the user left it: closed, open, or pinned.
    await step('1440x900 mid-list: a scroll keeps a focused "+N" pill focused, its popover as the user left it', async () => {
      const { ctx, page } = await openPackets(browser, 1440, 900, LOADED, { touch: false });
      const state = () => popState(page);
      // A few rows: the focused row stays drawn, the list draws others, and
      // the pill pass runs (up to 1 s later).
      const scrollABit = async () => {
        await page.evaluate(() => { document.getElementById('pktLeft').scrollTop += 90; });
        await settle(page);
        await page.waitForTimeout(1300); // kept fixed: the 1 s pill-pass timer has no observable state (#2017)
      };
      try {
        await jumpTo(page, 5000);
        const target = await focusPillOnScreen(page);
        const pill0 = await page.evaluateHandle(() => document.activeElement);
        assert((await state()).open, 'precondition: focusing the pill opens its popover');
        await scrollABit();
        let s = await state();
        assert(await page.evaluate((p) => !p.isConnected, pill0), 'precondition: the pill pass replaced the pill');
        assert(s.pill && s.hash === target.hash && s.open && s.described, `open popover, after a scroll: ${JSON.stringify(s)}`);
        await assertPopoverByPill(page, 'open popover, after a scroll');
        // The list scrolled by the keyboard, from the focused pill.
        const scrolled = await page.evaluate(() => document.getElementById('pktLeft').scrollTop);
        for (let k = 0; k < 3; k++) await page.keyboard.press('ArrowDown');
        await settle(page);
        await page.waitForTimeout(1300); // kept fixed: the 1 s pill-pass timer has no observable state (#2017)
        s = await state();
        assert(await page.evaluate((y) => document.getElementById('pktLeft').scrollTop > y + 50, scrolled), 'precondition: ArrowDown on the pill scrolls the list');
        assert(s.pill && s.hash === target.hash && s.open && s.described, `open popover, after ArrowDown on the pill: ${JSON.stringify(s)}`);
        await assertPopoverByPill(page, 'open popover, after ArrowDown on the pill');

        await page.keyboard.press('Escape');
        s = await state();
        assert(s.pill && !s.open, `precondition: Escape closes the popover and leaves the pill focused: ${JSON.stringify(s)}`);
        await scrollABit();
        s = await state();
        assert(s.pill && s.hash === target.hash && !s.open, `closed popover, after a scroll: ${JSON.stringify(s)}`);

        await page.keyboard.press('Enter');
        assert((await state()).open, 'precondition: Enter pins the popover open');
        await scrollABit();
        // A pinned popover stays when the pointer leaves the pill; an unpinned
        // one closes 150 ms later.
        const box = await page.evaluate(() => { const r = document.activeElement.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
        await page.mouse.move(box.x, box.y);
        await page.mouse.move(box.x - 300, box.y + 2);
        await page.waitForTimeout(400); // kept fixed: a pinned popover must stay open, a late close has to show (#2017)
        s = await state();
        assert(s.pill && s.hash === target.hash && s.open && s.described, `pinned popover, after a scroll and the pointer over the pill and away: ${JSON.stringify(s)}`);
        await assertPopoverByPill(page, 'pinned popover, after a scroll');
        // The popover belongs to the new pill: Enter on it closes it.
        await page.keyboard.press('Enter');
        s = await state();
        assert(s.pill && !s.open, `Enter on the pill after a scroll left the pinned popover ${s.open ? 'open' : 'closed'}: ${JSON.stringify(s)}`);
      } finally {
        await ctx.close();
      }
    });

    // #1597: an open path popover lives on <body>, placed by its pill. On a
    // phone a resize or a rotation left it where it was, so it stood past the
    // window's right edge and widened the page. Each frame from the resize on,
    // the page is as wide as the window, and the popover is inside it, by its
    // pill, or closed if the pill is no longer shown. Opened by focus (as Tab
    // does) and pinned by a tap.
    const resizes1597 = [
      { name: '1440x900 -> 768x900', from: { w: 1440, h: 900 }, to: { w: 768, h: 900 } },
      { name: '1280x800 -> 375x560', from: { w: 1280, h: 800 }, to: { w: 375, h: 560 } },
      // Below 768 px the Path column shows with "+N hidden" only.
      { name: '560x375 -> 375x560 (rotation)', from: { w: 560, h: 375 }, to: { w: 375, h: 560 }, showColumns: true },
      // The pill stays shown: its popover stays open, placed by it again.
      { name: '1440x900 -> 1280x900', from: { w: 1440, h: 900 }, to: { w: 1280, h: 900 }, expect: 'open' },
      // The new width hides the pill by a media rule, as it is resized: the
      // popover closes. Only the pill, and rows of one fixed height: a new
      // row height redraws the rows, which closes the popover anyway.
      { name: '1440x900 -> 1280x900, the pill hidden below 1300 px', from: { w: 1440, h: 900 }, to: { w: 1280, h: 900 }, expect: 'closed',
        style: FIXED_ROWS + ' @media (max-width: 1300px) { #pktBody .path-overflow-pill { display: none; } }' },
    ];
    for (const c of resizes1597) {
      for (const how of ['focus', 'tap']) {
        await step(`${c.name} with touch, mid-list: a hop popover opened by ${how} never widens the page`, async () => {
          const { ctx, page } = await openPackets(browser, c.from.w, c.from.h, LOADED, { style: c.style || '' });
          try {
            await jumpTo(page, 3000);
            if (c.showColumns) {
              // A phone hides Path in the column menu: tick it, then show the
              // columns its width hides.
              await page.evaluate(() => {
                const cb = document.querySelector('#colToggleMenu input[data-col="path"]');
                cb.checked = true;
                cb.dispatchEvent(new Event('change', { bubbles: true }));
                document.querySelector('#pktTable thead .col-hidden-pill:not(.col-rehide-pill)').click();
              });
              await settle(page);
              // The pill pass runs after a render: scroll on to new rows.
              await jumpTo(page, 3600);
              await page.waitForTimeout(1300); // the pill pass, up to 1 s later; kept fixed: a 1 s timer with no observable state (#2017)
            }
            // A short landscape phone has little list to keep away from.
            await focusPillOnScreen(page, c.from.h < 500 ? 0 : 100);
            if (how === 'tap') {
              // The same pill, tapped: a tap pins its popover.
              const box = await page.evaluate(() => {
                const pill = document.activeElement;
                pill.blur();
                const r = pill.getBoundingClientRect();
                return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
              });
              await page.waitForTimeout(300); // the blurred pill's popover closes; kept fixed: product hide grace (#2017)
              await page.touchscreen.tap(box.x, box.y);
              await page.waitForTimeout(300); // past the hide grace of an unpinned one; kept fixed (#2017)
            }
            const open = await popoverPlace(page);
            assert(open.pop && open.anchor, `precondition: the ${how} opened the popover (${JSON.stringify(open)})`);
            assert(open.pageW <= c.from.w, `precondition: the page is as wide as the window before the resize (${JSON.stringify(open)})`);
            // Every frame from the resize on: the page's width and where the
            // popover is.
            await page.evaluate(() => {
              window.__1597 = { widest: 0, popRight: 0, popLeft: Infinity, run: true, frames: 0 };
              const tick = () => {
                const s = window.__1597;
                if (!s.run) return;
                s.widest = Math.max(s.widest, document.documentElement.scrollWidth, document.body.scrollWidth);
                const pop = document.getElementById('pathPopover');
                if (pop) {
                  const r = pop.getBoundingClientRect();
                  s.popRight = Math.max(s.popRight, r.right);
                  s.popLeft = Math.min(s.popLeft, r.left);
                }
                s.frames++;
                requestAnimationFrame(tick);
              };
              // From the frame of the resize on.
              window.addEventListener('resize', () => requestAnimationFrame(tick), { once: true });
            });
            await page.setViewportSize({ width: c.to.w, height: c.to.h });
            await settle(page);
            await page.waitForTimeout(1300); // the pill pass, up to 1 s later; kept fixed: a 1 s timer with no observable state (#2017)
            const frames = await page.evaluate(() => { window.__1597.run = false; return window.__1597; });
            assert(frames.frames > 0, 'precondition: the resize fired and frames were sampled');
            const after = await popoverPlace(page);
            console.log(`    ${c.name}, ${how}: widest page ${frames.widest} px at ${c.to.w}, popover ${after.pop ? `${after.pop.left}..${after.pop.right} px` : 'closed'}`);
            assert(frames.widest <= c.to.w, `${c.name} (${how}): the page was ${frames.widest} px wide at ${c.to.w} px (popover's right edge up to ${frames.popRight.toFixed(0)} px)`);
            assert(frames.popRight <= c.to.w && frames.popLeft >= 0, `${c.name} (${how}): the popover stood outside the window (${frames.popLeft.toFixed(0)}..${frames.popRight.toFixed(0)} px at ${c.to.w} px)`);
            assert(after.pageW <= c.to.w, `${c.name} (${how}): the page is ${after.pageW} px wide at ${c.to.w} px after the resize`);
            if (c.expect) assert(!!after.pop === (c.expect === 'open'), `${c.name} (${how}): the popover is ${after.pop ? 'open' : 'closed'}, expected ${c.expect} (${JSON.stringify(after)})`);
            if (after.pop) {
              assert(after.anchor && after.anchorShown, `${c.name} (${how}): the popover is open for a pill that is not shown (${JSON.stringify(after)})`);
              assert(after.pop.left >= 0 && after.pop.right <= c.to.w, `${c.name} (${how}): the popover is outside the window (${JSON.stringify(after)})`);
              const byIt = (Math.abs(after.below - 4) <= 1.5 || Math.abs(after.above - 4) <= 1.5) &&
                (Math.abs(after.pop.left - after.anchorLeft) <= 1.5 || after.pop.right >= c.to.w - 9);
              assert(byIt, `${c.name} (${how}): the popover is not by its pill (${JSON.stringify(after)})`);
            }
          } finally {
            await ctx.close();
          }
        });
      }
    }

    await step('1440x900 mid-list: a resize that changes the row height leaves focus outside the rows where it is', async () => {
      const { ctx, page } = await openPackets(browser, 1440, 900);
      try {
        await jumpTo(page, 5000);
        await page.evaluate(() => document.getElementById('packetFilterInput').focus({ preventScroll: true }));
        const before = await rowHeights(page);
        const top = await topPacket(page);
        await page.setViewportSize({ width: 768, height: 900 });
        await settle(page);
        assert(mainHeight(before) !== mainHeight(await rowHeights(page)), 'precondition: the resize gives the rows another height');
        const f = await focusState(page);
        assert(f.id === 'packetFilterInput', `the resize took the focus from the filter input to ${f.tag}${f.id ? '#' + f.id : ''} (row ${f.hash})`);
        await assertSameTop(page, top, 'focus in the filter, 1440 -> 768');
      } finally {
        await ctx.close();
      }
    });

    await step('700x900 mid-list: a focused row the redraw no longer draws takes no focus and does not move the list', async () => {
      const { ctx, page } = await openPackets(browser, 700, 900);
      try {
        await jumpTo(page, 5000);
        // The last row drawn, in the buffer below the screen: taller rows draw
        // fewer of them.
        const target = await page.evaluate(() => {
          const rows = document.querySelectorAll('#pktBody tr[data-entry-idx]');
          const tr = rows[rows.length - 1];
          tr.focus({ preventScroll: true });
          return { hash: tr.dataset.hash, entryIdx: tr.dataset.entryIdx };
        });
        const before = await rowHeights(page);
        const top = await topPacket(page);
        await page.setViewportSize({ width: 600, height: 900 });
        await settle(page);
        const after = await rowHeights(page);
        assert(mainHeight(before) < mainHeight(after) && after.lastIdx < Number(target.entryIdx),
          `precondition: the rows get taller and packet ${Number(target.entryIdx) + 1} is no longer drawn (last drawn ${after.lastIdx + 1}, rows ${JSON.stringify(before.drawn)} -> ${JSON.stringify(after.drawn)})`);
        const f = await focusState(page);
        assert(f.tag === 'BODY', `focus went to ${f.tag}${f.id ? '#' + f.id : ''} (row ${f.hash})`);
        await assertSameTop(page, top, 'focused row no longer drawn, 700 -> 600');
      } finally {
        await ctx.close();
      }
    });

    await step('30,000 packets at 768x1024: scrolling never re-measures the row height', async () => {
      const { ctx, page, perf } = await openPackets(browser, 768, 1024, 30000);
      try {
        const remeasuresBefore = perf.remeasures;
        const r = await page.evaluate(async () => {
          const list = document.getElementById('pktLeft');
          const TR = window.TableResponsive;
          const apply = TR.apply;
          let calls = 0, rendered = 0;
          TR.apply = function () { calls++; return apply.apply(this, arguments); };
          const mo = new MutationObserver(() => { rendered++; });
          mo.observe(document.getElementById('pktBody'), { childList: true });
          try {
            for (let i = 0; i < 40; i++) {
              list.scrollTop += 600;
              await new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)));
            }
          } finally {
            TR.apply = apply;
            mo.disconnect();
          }
          return { calls, rendered };
        });
        await page.waitForTimeout(100); // the console messages of the last frames; kept fixed: a console message has no observable state (#2017)
        const remeasures = perf.remeasures - remeasuresBefore;
        console.log(`    ${r.rendered} renders of the rows, ${remeasures} re-measures, ${r.calls} calls of TableResponsive.apply()`);
        assert(r.rendered >= 20, `precondition: scrolling drew new rows (${r.rendered} renders)`);
        assert(remeasures === 0, `scrolling re-measured the row height ${remeasures} times`);
        assert(r.calls === 0, `scrolling called TableResponsive.apply() from the list ${r.calls} times`);
      } finally {
        await ctx.close();
      }
    });
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
