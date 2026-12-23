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
 *  - the packet under the finger stays under it while the finger moves;
 *  - after a width change, a rotation, or the "+N hidden" pill switched on or
 *    off, the packet at the top of the list stays where it was;
 *  - over 30,000 packets, scrolling never runs the re-measure, whose first
 *    step is TableResponsive.apply() (the list's own re-apply after a render
 *    calls it from inside TableResponsive, not through window.TableResponsive).
 *
 * Chromium's scroll anchoring moves the list back after each jump, which hides
 * most of it. Not every browser does that, so the list is given
 * `overflow-anchor: none`: what is measured is the list's own arithmetic.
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
const MAX_TOP_MOVE = 4;

let passed = 0, failed = 0;
async function step(name, fn) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  const t0 = Date.now();
  const took = () => ` (${((Date.now() - t0) / 1000).toFixed(1)} s)`;
  try { await fn(); passed++; console.log('  ✓ ' + name + took()); }
  catch (e) { failed++; console.error('  ✗ ' + name + took() + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

async function openPackets(browser, w, h, loaded = LOADED) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, hasTouch: true, isMobile: true });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  // A narrow screen asks for the last hours only: repeat the server's own rows,
  // with hashes and times of their own, up to `loaded`.
  await page.route(/\/api\/packets\?.*groupByHash=true/, async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    const real = body.packets || [];
    assert(real.length > 0, 'precondition: the fixture has recent packets');
    body.packets = Array.from({ length: loaded }, (_, i) => ({ ...real[i % real.length],
      hash: i.toString(16).padStart(16, '0'), latest: new Date(Date.now() - i * 1000).toISOString() }));
    body.total = loaded;
    await route.fulfill({ response: res, json: body });
  });
  await page.goto(BASE + '/#/packets?timeWindow=180', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#pktBody tr[data-entry-idx]', { timeout: loaded > LOADED ? 60000 : 15000 });
  await page.addStyleTag({ content: '#pktLeft { overflow-anchor: none; }' });
  await settle(page);
  const cdp = await ctx.newCDPSession(page);
  return { ctx, page, cdp };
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
  await page.waitForTimeout(100);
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
    return { counted: idx > 0 ? spacer.getBoundingClientRect().height / idx : null, firstIdx: idx, mean: sum / rows.length, drawn };
  });
}

// Drawn rows are not all one height (a badge can add a px), so the list counts
// an undrawn row at their mean.
function assertCountedIsDrawn(r, where) {
  assert(r.counted !== null, `${where}: precondition, the list is scrolled past its first drawn rows (first ${r.firstIdx})`);
  const off = Math.abs(r.counted - r.mean);
  console.log(`    ${where}: undrawn rows counted as ${r.counted.toFixed(2)} px, drawn ${r.mean.toFixed(2)} px on average`);
  assert(off <= 0.5, `${where}: undrawn rows counted as ${r.counted.toFixed(2)} px, drawn rows are ${r.mean.toFixed(2)} px on average ${JSON.stringify(r.drawn)}`);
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
// under the finger ended up from it, at worst.
async function swipe(page, cdp, distance, steps = 8) {
  const box = await page.evaluate(() => {
    const r = document.getElementById('pktLeft').getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), bottom: Math.round(r.bottom) };
  });
  const x = box.x;
  let y = box.bottom - 40;
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  // Move past the touch slop before taking the packet under the finger.
  y -= 20;
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] });
  const anchor = await page.evaluate(({ x, y }) => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
    const tr = document.elementFromPoint(x, y)?.closest('tr[data-entry-idx]');
    resolve(tr ? { idx: tr.dataset.entryIdx, off: tr.getBoundingClientRect().top - y } : null);
  }))), { x, y });
  assert(anchor, 'precondition: a packet is under the finger');
  let worst = 0;
  for (let i = 1; i <= steps; i++) {
    y = Math.round(box.bottom - 60 - (distance * i) / steps);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] });
    const d = await page.evaluate(({ idx, off, y }) => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
      const tr = document.querySelector('#pktBody tr[data-entry-idx="' + idx + '"]');
      resolve(tr ? Math.abs(tr.getBoundingClientRect().top - (y + off)) : null);
    }))), { idx: anchor.idx, off: anchor.off, y });
    if (d != null && d > worst) worst = d;
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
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
  console.log(`    ${where}: largest jump away from the finger ${worst} px (${jumps.join(', ')})`);
  assert(worst <= MAX_JUMP, `${where}: a packet moved up to ${worst} px away from the finger (swipes: ${jumps.join(', ')} px)`);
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
        const { ctx, page, cdp } = opened;
        try {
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
      assert(tablet, 'precondition: the 768x1024 page above opened and was swiped to mid-list');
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

    await step('30,000 packets at 768x1024: scrolling never re-measures the row height', async () => {
      const { ctx, page } = await openPackets(browser, 768, 1024, 30000);
      try {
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
        console.log(`    ${r.rendered} renders of the rows, ${r.calls} re-measures`);
        assert(r.rendered >= 20, `precondition: scrolling drew new rows (${r.rendered} renders)`);
        assert(r.calls === 0, `scrolling re-measured the row height ${r.calls} times`);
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
