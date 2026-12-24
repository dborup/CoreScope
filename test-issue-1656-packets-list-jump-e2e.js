/**
 * E2E (#1656): a jump of the Packets list (the scrollbar dragged, or the list
 * set to a place in one step) past the rows it has drawn stays where it was
 * put.
 *
 * The cause: after the jump only a spacer row is in view. The rows are drawn
 * again around the new place, with the columns this width hides still shown,
 * and Chromium's scroll anchoring moved the list as TableResponsive hid them:
 * 6 px at 1800 and 2200 px on master at 375x560 and 360x640, and on a release
 * candidate it ran on by itself to near the end of the list (v0.2.13 sent
 * every jump back to about 1000 px). The list turns scroll anchoring off
 * (#pktLeft { overflow-anchor: none }) and keeps its place itself where the
 * anchoring helped: live packets (#1609, #1627) and a redraw of the same
 * packets (#1621), whose suites now run with the page's own setting.
 *
 * Over 900 packets (the fixture's own, repeated), at 375x560 and 360x640
 * with a touch screen and at 1280x800 with a mouse:
 *  - the list does not use the browser's scroll anchoring;
 *  - a jump to 900, 1500, 1800, 2200, 3000 and 5000 px, from the top, stays
 *    within a px of where it was put, and a drawn row is at the top;
 *  - the same down from far below and back up (jumps in both directions);
 *  - at 1280x800 with a group of five observations expanded above the place
 *    jumped to, the jump stays too;
 *  - at 1280x800, with that group expanded above the top of the list, a live
 *    packet leaves the packet at the top where it was;
 *  - at 375x560 and 360x640, the filters shown and hidden again (the
 *    navbar's Filters pill) while the list is scrolled down leave the packet
 *    at the top where it was: the filter bar above the table grows and
 *    shrinks, which the browser's anchoring made up for and the list now
 *    does itself (as for the detail pane at 1280x800, in the #1621 suite);
 *  - at 1280x800, the detail pane closed with the list at the top of the
 *    table, less than half a row in (no line-up of a packet runs then): the
 *    filter bar above unwraps, and the packet at the top stays.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1656-packets-list-jump-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const LOADED = 900;
// The browser rounds scrollTop to a whole px.
const MAX_MOVE = 1;
const JUMPS = [900, 1500, 1800, 2200, 3000, 5000];

let passed = 0, failed = 0;
async function step(name, fn) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  const t0 = Date.now();
  try { await fn(); passed++; console.log('  ✓ ' + name + ` (${((Date.now() - t0) / 1000).toFixed(1)} s)`); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const hashOf = (i) => i.toString(16).padStart(16, '0');

// `groups`: every packet heard by five observers, so that a group row
// expands to five child rows at desktop width.
async function openPackets(browser, w, h, { touch = w < 1000, groups = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, hasTouch: touch, isMobile: touch });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const live = { socket: null, real: [] };
  await page.routeWebSocket(/.*/, (ws) => { live.socket = ws; });
  // A packet's detail: the fixture's own, under the hash asked for.
  await page.route(/\/api\/packets\/[0-9a-f]{16}(\?|$)/, async (route) => {
    const hash = route.request().url().match(/\/api\/packets\/([0-9a-f]{16})/)[1];
    const res = await route.fetch({ url: BASE + '/api/packets/' + live.real[0].hash });
    const body = await res.json();
    if (body.packet) body.packet = { ...body.packet, hash };
    if (groups && Array.isArray(body.observations) && body.observations.length) {
      const o = body.observations[0];
      body.observations = [0, 1, 2, 3, 4].map(k => ({ ...o, id: o.id * 10 + k, observer_id: (o.observer_id || 'obs') + k, observer_name: (o.observer_name || 'Observer') + ' ' + k, hash }));
      body.observation_count = 5;
    }
    await route.fulfill({ response: res, json: body });
  });
  await page.route(/\/api\/packets\?/, async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    live.real = body.packets || [];
    assert(live.real.length > 0, 'precondition: the fixture has recent packets');
    const grouped = /groupByHash=true/.test(route.request().url());
    body.packets = Array.from({ length: LOADED }, (_, i) => {
      const at = new Date(Date.now() - (i + 5) * 1000).toISOString();
      const heard = groups ? { count: 5, observation_count: 5 } : {};
      return grouped ? { ...live.real[i % live.real.length], ...heard, hash: hashOf(i + 16), latest: at }
        : { ...live.real[i % live.real.length], id: 1000000 + i, hash: hashOf(i + 16), timestamp: at, first_seen: at };
    });
    body.total = LOADED;
    await route.fulfill({ response: res, json: body });
  });
  await page.goto(BASE + '/#/packets?timeWindow=180', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#pktBody tr[data-entry-idx]');
  await settle(page);
  // The page is laid out at the device's width, not wider (a wide layout
  // viewport would not be the phone's).
  const widths = await page.evaluate(() => ({ screen: screen.width, doc: document.documentElement.scrollWidth }));
  assert(widths.screen === w && widths.doc <= w, `precondition: laid out at the device width ${w} (screen ${widths.screen}, page ${widths.doc})`);
  return { ctx, page, live, errors, sent: 0 };
}

// Wait until the list has stopped moving: 10 frames in a row at one place,
// so a list that runs on by itself is caught running.
async function settle(page) {
  await page.evaluate(async () => {
    const list = document.getElementById('pktLeft');
    const frame = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 30)));
    let last = -1, same = 0;
    for (let i = 0; i < 300 && same < 10; i++) {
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
      if (r.bottom > line + 1) return { key: tr.dataset.hash + '/' + (tr.dataset.id || ''), off: r.top - line, scrollTop: list.scrollTop };
    }
    return null;
  });
}
function packetOff(page, key) {
  return page.evaluate((key) => {
    const list = document.getElementById('pktLeft');
    const line = Math.max(list.getBoundingClientRect().top, document.querySelector('#pktTable thead').getBoundingClientRect().bottom);
    const [hash, id] = key.split('/');
    const tr = document.querySelector('#pktBody tr[data-hash="' + hash + '"]' + (id ? '[data-id="' + id + '"]' : ':not([data-id])'));
    return tr ? tr.getBoundingClientRect().top - line : null;
  }, key);
}

// Set the list to `to` in one step, as a drag of the scrollbar does, and
// return where it is once it is still. A drawn row must be at the top.
async function jump(page, to) {
  await page.evaluate((to) => { document.getElementById('pktLeft').scrollTop = to; }, to);
  await page.waitForTimeout(300);
  await settle(page);
  const top = await topPacket(page);
  assert(top && top.off <= 1 && top.off > -60, `after a jump to ${to} px no drawn row is at the top (${top && top.off})`);
  return top.scrollTop;
}
async function assertJumps(page, targets, what) {
  const ends = [];
  for (const to of targets) ends.push([to, await jump(page, to)]);
  console.log(`    ${what}: ${ends.map(([to, at]) => to + ' -> ' + at).join(', ')}`);
  const bad = ends.filter(([to, at]) => Math.abs(at - to) > MAX_MOVE);
  assert(!bad.length, `${what}: ${bad.map(([to, at]) => 'set to ' + to + ', ended at ' + at).join('; ')}`);
}

// A live packet on the page's socket, as the server sends it; waits for its
// render (the count goes up in the same call that redraws).
async function sendLive(s) {
  const n = s.sent++;
  const now = new Date().toISOString();
  const p = { ...s.live.real[0], hash: hashOf(0x1656000 + n), id: 1656000 + n, timestamp: now, first_seen: now, latest: now,
    observation_id: 1656000 + n, observation_timestamp: now };
  const before = await s.page.evaluate(() => Number(document.querySelector('#pktLeft .count').textContent.replace(/\D/g, '')));
  s.live.socket.send(JSON.stringify({ type: 'packet', data: { packet: p, decoded: { header: { payloadTypeName: 'ADVERT' }, payload: {} } } }));
  await s.page.waitForFunction((c) => document.querySelector('#pktLeft .count').textContent === '(' + c + ')', before + 1);
  await settle(s.page);
}

// Expand the group of packet number `i` (from the first) with a click on its
// expand cell, then close the detail it opens.
async function expandGroup(s, i) {
  const hash = hashOf(i + 16);
  await s.page.evaluate((i) => { document.getElementById('pktLeft').scrollTop = Math.max(0, (i - 2) * 30); }, i);
  await settle(s.page);
  await s.page.click(`#pktBody tr[data-hash="${hash}"]:not([data-id]) td.col-expand`);
  await s.page.waitForFunction((hash) => document.querySelectorAll(`#pktBody tr[data-hash="${hash}"][data-id]`).length === 5, hash);
  await s.page.keyboard.press('Escape');
  await settle(s.page);
  return hash;
}

async function main() {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  console.log('#1656 Packets: a jump of the list stays where it is put');
  try {
    for (const [w, h] of [[375, 560], [360, 640], [1280, 800]]) {
      await step(`${w}x${h}: the list keeps its place itself, without the browser's scroll anchoring`, async () => {
        const s = await openPackets(browser, w, h);
        try {
          const anchor = await s.page.evaluate(() => getComputedStyle(document.getElementById('pktLeft')).overflowAnchor);
          assert(anchor === 'none', `the list uses the browser's scroll anchoring (overflow-anchor: ${anchor})`);
        } finally { await s.ctx.close(); }
      });
      await step(`${w}x${h}: jumps from the top to ${JUMPS.join(', ')} px stay there`, async () => {
        const s = await openPackets(browser, w, h);
        try {
          const rows = await s.page.evaluate(() => document.getElementById('pktLeft').scrollHeight);
          assert(rows > 12000, `precondition: several hundred rows (${rows} px)`);
          for (const to of JUMPS) {
            await jump(s.page, 0);
            await assertJumps(s.page, [to], `${w}x${h} from the top`);
          }
          assert(!s.errors.length, 'page errors: ' + s.errors.join('; '));
        } finally { await s.ctx.close(); }
      });
      await step(`${w}x${h}: jumps down and back up past the drawn rows stay there`, async () => {
        const s = await openPackets(browser, w, h);
        try {
          await assertJumps(s.page, [12000, 2200, 9000, 1800, 6000, 1500, 0, 3300], `${w}x${h} both ways`);
        } finally { await s.ctx.close(); }
      });
    }

    for (const [w, h] of [[375, 560], [360, 640]]) {
      await step(`${w}x${h}: the filters shown and hidden while scrolled down leave the top packet in place`, async () => {
        const s = await openPackets(browser, w, h);
        try {
          await jump(s.page, 2000);
          const start = await topPacket(s.page);
          const offs = [];
          for (const shown of [true, false]) {
            const tableTop = await s.page.evaluate(() => document.getElementById('pktTable').getBoundingClientRect().top - document.getElementById('pktLeft').getBoundingClientRect().top + document.getElementById('pktLeft').scrollTop);
            // A real tap on the pill (it is in the navbar, always on screen).
            const c = await s.page.evaluate(() => {
              const r = document.querySelector('.filter-toggle-btn-mirror').getBoundingClientRect();
              return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            });
            await s.page.touchscreen.tap(c.x, c.y);
            await s.page.waitForFunction((shown) => !!document.querySelector('#pktFilters.filters-expanded') === shown, shown);
            await s.page.waitForTimeout(300);
            await settle(s.page);
            const moved = await s.page.evaluate((t) => document.getElementById('pktTable').getBoundingClientRect().top - document.getElementById('pktLeft').getBoundingClientRect().top + document.getElementById('pktLeft').scrollTop - t, tableTop);
            assert(Math.abs(moved) > 30, `precondition: the filter bar ${shown ? 'grew' : 'shrank'} above the table (${moved.toFixed(1)} px)`);
            const off = await packetOff(s.page, start.key);
            assert(off !== null, `the packet at the top (${start.key}) is no longer drawn`);
            offs.push(off - start.off);
          }
          console.log(`    ${w}x${h} filters shown, hidden: the top packet moved ${offs.map(o => o.toFixed(1)).join(', ')} px`);
          assert(offs.every(o => Math.abs(o) <= MAX_MOVE), `the packet at the top moved (${offs.map(o => o.toFixed(1)).join(', ')} px)`);
          assert(!s.errors.length, 'page errors: ' + s.errors.join('; '));
        } finally { await s.ctx.close(); }
      });
    }

    await step('1280x800: the detail pane closed with the list at the top of the table leaves the top packet in place', async () => {
      const s = await openPackets(browser, 1280, 800);
      try {
        await jump(s.page, 900);
        const pt = await s.page.evaluate(() => {
          const r = document.getElementById('pktLeft').getBoundingClientRect();
          for (const tr of document.querySelectorAll('#pktBody tr[data-action="select-hash"]')) {
            const c = tr.querySelector('td.col-time').getBoundingClientRect();
            if (c.top >= r.top + r.height / 2 && c.bottom <= r.bottom) return { x: c.x + c.width / 2, y: c.y + c.height / 2 };
          }
          return null;
        });
        assert(pt, 'precondition: a row to click is on screen');
        await s.page.mouse.click(pt.x, pt.y);
        await s.page.waitForFunction(() => /^#\/packets\/./.test(location.hash));
        await settle(s.page);
        // The top of the list at the top of the table: the first packet just
        // under the header, less than half a row in.
        await s.page.evaluate(() => {
          const list = document.getElementById('pktLeft');
          list.scrollTop += Math.ceil(document.getElementById('pktTable').getBoundingClientRect().top - list.getBoundingClientRect().top);
        });
        await settle(s.page);
        const start = await topPacket(s.page);
        const tableTop = await s.page.evaluate(() => document.getElementById('pktTable').offsetTop);
        await s.page.click('#pktRight .panel-close-btn');
        await s.page.waitForFunction(() => document.getElementById('pktRight').classList.contains('empty'));
        await s.page.waitForTimeout(300);
        await settle(s.page);
        const moved = await s.page.evaluate((t) => document.getElementById('pktTable').offsetTop - t, tableTop);
        assert(Math.abs(moved) > 30, `precondition: the filter bar above the table changed height (${moved} px)`);
        const off = await packetOff(s.page, start.key);
        assert(off !== null, `the packet at the top (${start.key}) is no longer drawn`);
        console.log(`    the table moved ${moved} px in the list; the top packet moved ${(off - start.off).toFixed(1)} px`);
        assert(Math.abs(off - start.off) <= MAX_MOVE, `the packet at the top moved ${(off - start.off).toFixed(1)} px`);
      } finally { await s.ctx.close(); }
    });

    await step('1280x800: with a group of five expanded above, jumps stay there', async () => {
      const s = await openPackets(browser, 1280, 800, { groups: true });
      try {
        await expandGroup(s, 10);
        await jump(s.page, 0);
        await assertJumps(s.page, [1500, 1800, 2200, 600, 3000], '1280x800 group expanded above');
        assert(!s.errors.length, 'page errors: ' + s.errors.join('; '));
      } finally { await s.ctx.close(); }
    });

    await step('1280x800: with a group of five expanded above the top, a live packet leaves the top packet in place', async () => {
      const s = await openPackets(browser, 1280, 800, { groups: true });
      try {
        await expandGroup(s, 10);
        // The group and its children a few rows above the top, still drawn.
        await s.page.evaluate(() => { document.getElementById('pktLeft').scrollTop += 600; });
        await settle(s.page);
        const start = await topPacket(s.page);
        const groupAbove = await s.page.evaluate(() => {
          const list = document.getElementById('pktLeft');
          const line = Math.max(list.getBoundingClientRect().top, document.querySelector('#pktTable thead').getBoundingClientRect().bottom);
          const kids = document.querySelectorAll('#pktBody tr[data-id]');
          return kids.length === 5 && kids[4].getBoundingClientRect().bottom <= line;
        });
        assert(groupAbove, 'precondition: the expanded group is drawn above the top');
        const offs = [];
        for (let k = 0; k < 3; k++) {
          await sendLive(s);
          const off = await packetOff(s.page, start.key);
          assert(off !== null, `the packet at the top (${start.key}) is no longer drawn after live packet ${k + 1}`);
          offs.push(off - start.off);
        }
        console.log(`    the top packet moved ${offs.map(o => o.toFixed(1)).join(', ')} px`);
        assert(offs.every(o => Math.abs(o) <= MAX_MOVE), `the packet at the top moved (${offs.map(o => o.toFixed(1)).join(', ')} px)`);
      } finally { await s.ctx.close(); }
    });
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
