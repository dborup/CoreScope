/**
 * E2E (#1621): a scrolled Packets list on a phone or tablet keeps the packet
 * at its top where it is when the rows are drawn again for something other
 * than a live packet: the same packets in the same order.
 *
 * The cause, measured: renderTableRows() draws every row again, with the
 * columns this width hides still shown (taller rows), and puts scrollTop
 * back. TableResponsive's MutationObserver hides those columns a moment
 * later, and Chromium's scroll anchoring then holds on to a row picked in the
 * taller layout: the list moved 14 px at 375x560 and 360x640, 20 to 26 px at
 * 768x1024. With anchoring off it did not move.
 *
 * Over 900 packets (the fixture's own, repeated), each case scrolls the list
 * with real CDP touch swipes and checks, at 375x560, 360x640 and 768x1024:
 *  - a tap on a row opens its detail and leaves the packet at the top where
 *    it was;
 *  - closing the detail with a tap on its close button does too;
 *  - Hex Paths, Full Names and a column from the Columns menu, each tapped
 *    where a finger can reach it (the filter bar, at the top of the list);
 *  - Hex Paths and Full Names switched while the list is scrolled past them
 *    (a scripted click, as the #1611 review measured: on a phone a finger
 *    cannot reach the buttons from there);
 *  - a sort and a filter keep the scroll position, as before (within a
 *    row), and do not follow the packet. For the filter that last part is
 *    measured with scroll anchoring off: with it on, whether Chromium's
 *    anchoring carries the top packet back up depends on where in its row
 *    the fling stopped, so it held 1 run in 2;
 *  - a group row tapped at 768x1024 expands it and opens its detail, two
 *    redraws in one task: the second starts from the row the first lined
 *    up, not from the rows the first drew (whose columns are not hidden
 *    yet), so the packet at the top stays;
 *  - the same for a theme refresh in the same task as a Hex Paths redraw;
 *  - a redraw, a swipe and a second redraw: the second starts from where the
 *    reader is now, not from the row the first one lined up;
 *  - a sort in the same task as a Hex Paths redraw: the line-up the first
 *    redraw queued does not run on the rows the sort drew;
 *  - at 1280x800 (a mouse; the list did not move there before either) the
 *    detail pane opened and closed and Hex Paths keep the top packet.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1621-packets-redraw-keeps-place-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const LOADED = 900;
// The browser rounds scrollTop to a whole px. Before the fix: 14 to 26 px.
const MAX_MOVE = 1;
const SIZES = [[375, 560], [360, 640], [768, 1024]];
// A sort or a filter keeps the scroll position as before #1621: within a row
// (scroll anchoring moved it 11 to 14 px on master, and still does; only a
// redraw of the same packets in the same order lines the top packet up).
const ROW = 30;

let passed = 0, failed = 0;
async function step(name, fn) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  const t0 = Date.now();
  try { await fn(); passed++; console.log('  ✓ ' + name + ` (${((Date.now() - t0) / 1000).toFixed(1)} s)`); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const hashOf = (i) => i.toString(16).padStart(16, '0');

// `groups`: every third packet heard 3 times, so that a group row expands at
// tablet width (its detail then has three observations).
async function openPackets(browser, w, h, { touch = true, groups = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, hasTouch: touch, isMobile: touch });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // No live packets: this suite is about the other redraws.
  await page.routeWebSocket(/.*/, () => {});
  let real = [];
  // A packet's detail: the fixture's own, under the hash asked for.
  await page.route(/\/api\/packets\/[0-9a-f]{16}(\?|$)/, async (route) => {
    const hash = route.request().url().match(/\/api\/packets\/([0-9a-f]{16})/)[1];
    const res = await route.fetch({ url: BASE + '/api/packets/' + real[0].hash });
    const body = await res.json();
    if (body.packet) body.packet = { ...body.packet, hash };
    if (groups && Array.isArray(body.observations) && body.observations.length) {
      const o = body.observations[0];
      body.observations = [0, 1, 2].map(k => ({ ...o, id: o.id * 10 + k, observer_id: (o.observer_id || 'obs') + k, observer_name: (o.observer_name || 'Observer') + ' ' + k, hash }));
      body.observation_count = 3;
    }
    await route.fulfill({ response: res, json: body });
  });
  await page.route(/\/api\/packets\?/, async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    real = body.packets || [];
    assert(real.length > 0, 'precondition: the fixture has recent packets');
    const grouped = /groupByHash=true/.test(route.request().url());
    body.packets = Array.from({ length: LOADED }, (_, i) => {
      const at = new Date(Date.now() - (i + 5) * 1000).toISOString();
      const heard = groups && i % 3 === 0 ? { count: 3, observation_count: 3 } : {};
      return grouped ? { ...real[i % real.length], ...heard, hash: hashOf(i + 16), latest: at }
        : { ...real[i % real.length], id: 1000000 + i, hash: hashOf(i + 16), timestamp: at, first_seen: at };
    });
    body.total = LOADED;
    await route.fulfill({ response: res, json: body });
  });
  await page.goto(BASE + '/#/packets?timeWindow=180', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#pktBody tr[data-entry-idx]');
  await settle(page);
  const cdp = await ctx.newCDPSession(page);
  return { ctx, page, cdp, errors };
}

// Wait until the list has stopped moving.
async function settle(page) {
  await page.evaluate(async () => {
    const list = document.getElementById('pktLeft');
    const frame = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 30)));
    let last = -1, same = 0;
    for (let i = 0; i < 200 && same < 5; i++) {
      await frame();
      same = list.scrollTop === last ? same + 1 : 0;
      last = list.scrollTop;
    }
  });
}

// The packet at the top of the list (below the header while that is on
// screen): its key and how far its top is from that line.
function topPacket(page) {
  return page.evaluate(() => {
    const list = document.getElementById('pktLeft');
    const line = Math.max(list.getBoundingClientRect().top, document.querySelector('#pktTable thead').getBoundingClientRect().bottom);
    for (const tr of document.querySelectorAll('#pktBody tr[data-hash]')) {
      const r = tr.getBoundingClientRect();
      if (r.bottom > line + 1) return { key: tr.dataset.hash, off: r.top - line, scrollTop: list.scrollTop };
    }
    return null;
  });
}
function packetOff(page, key) {
  return page.evaluate((key) => {
    const list = document.getElementById('pktLeft');
    const line = Math.max(list.getBoundingClientRect().top, document.querySelector('#pktTable thead').getBoundingClientRect().bottom);
    const tr = document.querySelector('#pktBody tr[data-hash="' + key + '"]');
    return tr ? tr.getBoundingClientRect().top - line : null;
  }, key);
}

// A real upward swipe: finger down near the bottom of the list, moved up,
// lifted. The fling is waited out.
async function swipe(s, distance) {
  const box = await s.page.evaluate(() => {
    const r = document.getElementById('pktLeft').getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), bottom: Math.round(r.bottom) };
  });
  let y = box.bottom - 30;
  await s.cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x, y }] });
  for (let i = 0; i < 10; i++) {
    y -= Math.round(distance / 10);
    await s.cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: box.x, y }] });
  }
  await s.cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await settle(s.page);
}
async function scrollDown(s) {
  await swipe(s, 260);
  await swipe(s, 260);
  const top = await topPacket(s.page);
  assert(top && top.scrollTop > 300, `precondition: the list is scrolled (${top && top.scrollTop})`);
  return top;
}

// A real tap at the centre of an element.
async function tap(page, sel) {
  const c = await page.evaluate((sel) => {
    const r = document.querySelector(sel).getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  }, sel);
  await page.touchscreen.tap(c.x, c.y);
}

// How far the packet at the top at `start` has moved, once the list is
// still; an error message if more than MAX_MOVE, else null.
async function moveOf(s, start, what) {
  await s.page.waitForTimeout(300);
  await settle(s.page);
  const off = await packetOff(s.page, start.key);
  if (off === null) return `${what}: the packet at the top (${start.key}) is no longer drawn`;
  const moved = off - start.off;
  console.log(`    ${what}: the top packet moved ${moved.toFixed(1)} px`);
  return Math.abs(moved) <= MAX_MOVE ? null : `${what}: the packet at the top moved ${moved.toFixed(1)} px`;
}
async function assertStays(s, start, what) {
  const bad = await moveOf(s, start, what);
  assert(!bad, bad);
}

// Tap a row in the middle of the list: its detail opens (bottom sheet at
// 640 px and below, slide-over up to 1023 px).
async function openDetail(s) {
  // The Time cell of the first row below the middle that opens a detail (a
  // group heard more than once expands instead).
  const pt = await s.page.evaluate(() => {
    const r = document.getElementById('pktLeft').getBoundingClientRect();
    const mid = r.top + r.height / 2;
    for (const tr of document.querySelectorAll('#pktBody tr[data-action="select-hash"]')) {
      const c = tr.querySelector('td.col-time').getBoundingClientRect();
      if (c.top >= mid && c.bottom <= r.bottom) return { x: Math.round(c.x + c.width / 2), y: Math.round(c.y + c.height / 2) };
    }
    return null;
  });
  assert(pt, 'precondition: a row that opens a detail is on screen below the middle');
  await s.page.touchscreen.tap(pt.x, pt.y);
  await s.page.waitForFunction(() => /^#\/packets\/./.test(location.hash));
}
const closeSel = (w) => w <= 640 ? '#mobileDetailSheet.open #mobileSheetClose' : '.slide-over-close';

// The filter bar is at the top of the list. Show it (the navbar's Filters
// pill on a phone), then scroll the list so `sel` sits just inside its top:
// the furthest down a finger can be and still tap it.
async function reach(s, sel) {
  if (!(await s.page.locator(sel).isVisible())) await tap(s.page, '.filter-toggle-btn-mirror');
  await s.page.waitForSelector(sel, { state: 'visible' });
  await s.page.evaluate((sel) => {
    const list = document.getElementById('pktLeft');
    list.scrollTop += document.querySelector(sel).getBoundingClientRect().top - list.getBoundingClientRect().top - 2;
  }, sel);
  await settle(s.page);
}
// The first packet whose top is on screen, and where it is in the viewport.
function firstOnScreen(page) {
  return page.evaluate(() => {
    const top = document.getElementById('pktLeft').getBoundingClientRect().top;
    for (const tr of document.querySelectorAll('#pktBody tr[data-hash]')) {
      const r = tr.getBoundingClientRect();
      if (r.top >= top) return { key: tr.dataset.hash, y: r.top };
    }
    return null;
  });
}
async function assertTapKeeps(s, sel, then, what) {
  await reach(s, sel);
  const before = await firstOnScreen(s.page);
  assert(before, `${what}: precondition, a packet is on screen below the button`);
  await tap(s.page, sel);
  if (then) await then();
  await s.page.waitForTimeout(300);
  await settle(s.page);
  const y = await s.page.evaluate((key) => {
    const tr = document.querySelector('#pktBody tr[data-hash="' + key + '"]');
    return tr ? tr.getBoundingClientRect().top : null;
  }, before.key);
  assert(y !== null, `${what}: the packet below the button is no longer drawn`);
  console.log(`    ${what}: the packet below the button moved ${(y - before.y).toFixed(1)} px`);
  assert(Math.abs(y - before.y) <= MAX_MOVE, `${what}: the packet below the button moved ${(y - before.y).toFixed(1)} px`);
}

async function main() {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  console.log('#1621 Packets: a redraw of the same packets keeps the packet at the top');
  try {
    for (const [w, h] of SIZES) {
      await step(`${w}x${h}: a tap on a row opens its detail, then a tap on its close button closes it; the packet at the top stays`, async () => {
        const s = await openPackets(browser, w, h);
        try {
          // Each from where the list is before it, so both are measured.
          const bad = [];
          const start = await scrollDown(s);
          await openDetail(s);
          bad.push(await moveOf(s, start, `${w}x${h} detail opened`));
          const open = await topPacket(s.page);
          await s.page.waitForSelector(closeSel(w), { state: 'visible' });
          await tap(s.page, closeSel(w));
          await s.page.waitForFunction(() => !/^#\/packets\/./.test(location.hash) || !document.querySelector('#mobileDetailSheet.open'));
          bad.push(await moveOf(s, open, `${w}x${h} detail closed`));
          assert(!bad.some(Boolean), bad.filter(Boolean).join('; '));
          assert(s.errors.length === 0, 'page errors: ' + s.errors.join('; '));
        } finally { await s.ctx.close(); }
      });

      await step(`${w}x${h}: Hex Paths and Full Names switched while the list is scrolled past them; the packet at the top stays`, async () => {
        const s = await openPackets(browser, w, h);
        try {
          const start = await scrollDown(s);
          for (const id of ['hexHashToggle', 'fullNamesToggle', 'hexHashToggle']) {
            await s.page.evaluate((id) => document.getElementById(id).click(), id);
            await assertStays(s, start, `${w}x${h} #${id}`);
          }
          assert(s.errors.length === 0, 'page errors: ' + s.errors.join('; '));
        } finally { await s.ctx.close(); }
      });

      await step(`${w}x${h}: Hex Paths, Full Names and a column from the Columns menu, tapped in the filter bar; the packets below stay`, async () => {
        const s = await openPackets(browser, w, h);
        try {
          await assertTapKeeps(s, '#hexHashToggle', null, `${w}x${h} Hex Paths`);
          await assertTapKeeps(s, '#fullNamesToggle', null, `${w}x${h} Full Names`);
          await assertTapKeeps(s, '#colToggleBtn', async () => {
            await s.page.waitForSelector('#colToggleMenu.open input[data-col="size"]', { state: 'visible' });
            await tap(s.page, '#colToggleMenu input[data-col="size"]');
          }, `${w}x${h} Columns menu, Size`);
          assert(s.errors.length === 0, 'page errors: ' + s.errors.join('; '));
        } finally { await s.ctx.close(); }
      });
    }

    await step('768x1024: a tap on a group row expands it and opens its detail (two redraws in one task); the packet at the top stays', async () => {
      const s = await openPackets(browser, 768, 1024, { groups: true });
      try {
        const start = await scrollDown(s);
        // The Time cell of the first group row below the middle that expands.
        const pt = await s.page.evaluate(() => {
          const r = document.getElementById('pktLeft').getBoundingClientRect();
          const mid = r.top + r.height / 2;
          for (const tr of document.querySelectorAll('#pktBody tr.group-header[data-action="toggle-select"]')) {
            const c = tr.querySelector('td.col-time').getBoundingClientRect();
            if (c.top >= mid && c.bottom <= r.bottom) return { hash: tr.dataset.hash, x: Math.round(c.x + c.width / 2), y: Math.round(c.y + c.height / 2) };
          }
          return null;
        });
        assert(pt, 'precondition: a group row that expands is on screen below the middle');
        await s.page.touchscreen.tap(pt.x, pt.y);
        await s.page.waitForFunction((hash) => document.querySelector('#pktBody tr.group-child[data-parent-hash="' + hash + '"]'), pt.hash);
        await assertStays(s, start, '768x1024 group expanded');
        assert(s.errors.length === 0, 'page errors: ' + s.errors.join('; '));
      } finally { await s.ctx.close(); }
    });

    for (const [w, h] of [[375, 560], [768, 1024]]) {
      await step(`${w}x${h}: a theme refresh in the same task as a Hex Paths redraw; the packet at the top stays`, async () => {
        const s = await openPackets(browser, w, h);
        try {
          const start = await scrollDown(s);
          await s.page.evaluate(() => {
            document.getElementById('hexHashToggle').click();
            window.dispatchEvent(new Event('theme-refresh'));
          });
          await assertStays(s, start, `${w}x${h} Hex Paths + theme refresh`);
          assert(s.errors.length === 0, 'page errors: ' + s.errors.join('; '));
        } finally { await s.ctx.close(); }
      });
    }

    for (const [w, h] of [[375, 560], [768, 1024]]) {
      await step(`${w}x${h}: Hex Paths, one more swipe down, then Full Names; the packet at the top after the swipe stays`, async () => {
        const s = await openPackets(browser, w, h);
        try {
          const before = await scrollDown(s);
          await s.page.evaluate(() => document.getElementById('hexHashToggle').click());
          await settle(s.page);
          await swipe(s, 260);
          const start = await topPacket(s.page);
          assert(start && start.scrollTop > before.scrollTop + 100, `precondition: the swipe scrolled on (${before.scrollTop} to ${start && start.scrollTop})`);
          await s.page.evaluate(() => document.getElementById('fullNamesToggle').click());
          await assertStays(s, start, `${w}x${h} redraw, swipe, redraw`);
          assert(s.errors.length === 0, 'page errors: ' + s.errors.join('; '));
        } finally { await s.ctx.close(); }
      });
    }

    await step('768x1024: a sort in the same task as a Hex Paths redraw; the line-up queued for the rows before the sort does not run', async () => {
      const s = await openPackets(browser, 768, 1024);
      try {
        await s.page.addStyleTag({ content: '#pktLeft, #pktLeft * { overflow-anchor: none !important; }' });
        await scrollDown(s);
        // Every write to the list's scrollTop from the end of the two
        // redraws until their microtasks have run: the sort keeps the scroll
        // position, so only a line-up for the Hex Paths rows would write.
        const r = await s.page.evaluate(async () => {
          const list = document.getElementById('pktLeft');
          const desc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
          const before = list.scrollTop;
          const first = document.querySelector('#pktBody tr[data-hash]').dataset.hash;
          document.getElementById('hexHashToggle').click();
          document.querySelector('#pktTable th.col-time').click();
          let writes = 0;
          Object.defineProperty(list, 'scrollTop', { configurable: true, get() { return desc.get.call(this); }, set(v) { writes++; desc.set.call(this, v); } });
          for (let i = 0; i < 10; i++) await Promise.resolve();
          delete list.scrollTop;
          return { writes, before, after: list.scrollTop, sorted: document.querySelector('#pktBody tr[data-hash]').dataset.hash !== first };
        });
        assert(r.sorted, 'precondition: the click on Time sorted the list the other way');
        console.log(`    scrollTop writes after the two redraws: ${r.writes}; scrollTop ${r.before} -> ${r.after}`);
        assert(r.writes === 0, `a line-up ran on the sorted rows (${r.writes} scrollTop writes)`);
        assert(Math.abs(r.after - r.before) <= 1, `the sort scrolled the list (${r.before} -> ${r.after})`);
        assert(s.errors.length === 0, 'page errors: ' + s.errors.join('; '));
      } finally { await s.ctx.close(); }
    });

    await step('1280x800: a click on a row opens its detail pane, its close button closes it, Hex Paths switched while scrolled; the packet at the top stays', async () => {
      const s = await openPackets(browser, 1280, 800, { touch: false });
      try {
        await s.page.mouse.move(400, 500);
        await s.page.mouse.wheel(0, 640);
        await settle(s.page);
        const bad = [];
        const start = await topPacket(s.page);
        assert(start && start.scrollTop > 300, `precondition: the list is scrolled (${start && start.scrollTop})`);
        const row = await s.page.evaluate(() => {
          const r = document.getElementById('pktLeft').getBoundingClientRect();
          const mid = r.top + r.height / 2;
          for (const tr of document.querySelectorAll('#pktBody tr[data-action="select-hash"]')) {
            const c = tr.querySelector('td.col-time').getBoundingClientRect();
            if (c.top >= mid && c.bottom <= r.bottom) return { x: c.x + c.width / 2, y: c.y + c.height / 2 };
          }
          return null;
        });
        assert(row, 'precondition: a row that opens a detail is on screen below the middle');
        await s.page.mouse.click(row.x, row.y);
        await s.page.waitForFunction(() => /^#\/packets\/./.test(location.hash));
        bad.push(await moveOf(s, start, '1280x800 detail opened'));
        const open = await topPacket(s.page);
        await s.page.click('#pktRight .panel-close-btn');
        await s.page.waitForFunction(() => document.getElementById('pktRight').classList.contains('empty'));
        bad.push(await moveOf(s, open, '1280x800 detail closed'));
        const before = await topPacket(s.page);
        await s.page.evaluate(() => document.getElementById('hexHashToggle').click());
        bad.push(await moveOf(s, before, '1280x800 #hexHashToggle'));
        assert(!bad.some(Boolean), bad.filter(Boolean).join('; '));
        assert(s.errors.length === 0, 'page errors: ' + s.errors.join('; '));
      } finally { await s.ctx.close(); }
    });

    await step('375x560: a sort keeps the scroll position and does not follow the packet at the top', async () => {
      const s = await openPackets(browser, 375, 560);
      try {
        const start = await scrollDown(s);
        await s.page.evaluate(() => document.querySelector('#pktTable th.col-time').click());
        await settle(s.page);
        const after = await topPacket(s.page);
        assert(after.key !== start.key, `the sort kept ${start.key} at the top: it followed the packet`);
        assert(Math.abs(after.scrollTop - start.scrollTop) < ROW, `the sort scrolled the list (${start.scrollTop} -> ${after.scrollTop})`);
      } finally { await s.ctx.close(); }
    });

    await step('375x560: a filter that drops packets keeps the scroll position, and (scroll anchoring off) does not follow the packet at the top', async () => {
      const s = await openPackets(browser, 375, 560);
      try {
        // A client-side filter (the packet filter expression) that drops the
        // first `n` rows drawn, all above the top, on top of what it dropped already;
        // it leaves the fetch alone.
        const dropFirst = (n) => s.page.evaluate((n) => {
          const drop = Array.from(document.querySelectorAll('#pktBody tr[data-hash]')).slice(0, n).map(tr => 'hash != "' + tr.dataset.hash + '"');
          const input = document.getElementById('packetFilterInput');
          const prev = document.getElementById('packetFilterCount').textContent;
          input.value = (input.value ? [input.value] : []).concat(drop).join(' && ');
          input.dispatchEvent(new Event('input', { bubbles: true }));
          return prev;
        }, n);
        const waitCount = (prev) => s.page.waitForFunction((prev) => {
          const c = document.getElementById('packetFilterCount');
          return getComputedStyle(c).display !== 'none' && c.textContent !== prev;
        }, prev);
        // With Chromium's scroll anchoring (as on master): within a row.
        let start = await scrollDown(s);
        await waitCount(await dropFirst(1));
        await settle(s.page);
        let after = await topPacket(s.page);
        assert(Math.abs(after.scrollTop - start.scrollTop) < ROW, `the filter scrolled the list (${start.scrollTop} -> ${after.scrollTop})`);
        // Scroll anchoring off, the top row half out of view: three rows
        // above the top dropped move the packets up three rows, and another
        // packet is at the top. A line-up of the packet would keep it there.
        await s.page.addStyleTag({ content: '#pktLeft, #pktLeft * { overflow-anchor: none !important; }' });
        await s.page.evaluate(() => {
          const list = document.getElementById('pktLeft');
          const line = Math.max(list.getBoundingClientRect().top, document.querySelector('#pktTable thead').getBoundingClientRect().bottom);
          for (const tr of document.querySelectorAll('#pktBody tr[data-hash]')) {
            const r = tr.getBoundingClientRect();
            if (r.bottom > line + 1) { list.scrollTop += Math.round(r.top + r.height / 2 - line); return; }
          }
        });
        await settle(s.page);
        start = await topPacket(s.page);
        await waitCount(await dropFirst(3));
        await settle(s.page);
        after = await topPacket(s.page);
        assert(Math.abs(after.scrollTop - start.scrollTop) <= 1, `the filter scrolled the list (${start.scrollTop} -> ${after.scrollTop})`);
        assert(after.key !== start.key, `the filter kept ${start.key} at the top: it followed the packet`);
      } finally { await s.ctx.close(); }
    });
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
