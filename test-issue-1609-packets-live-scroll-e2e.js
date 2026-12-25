/**
 * E2E (#1609): live packets and a scrolled Packets list. Each live packet
 * redraws every row. Chromium's scroll anchoring then re-anchored on the new
 * rows and moved a scrolled list 14 px per packet at 375x560 and 360x640
 * (39 px at 768x1024), on top of the one row each new packet added above.
 * The packet one was reading slid away.
 *
 * Over 900 packets (the fixture's own, repeated), with live packets sent on
 * the page's WebSocket (routed here; no server push), every case checks:
 *  - a list scrolled by a real touch swipe (a mouse wheel at 1280x800) keeps
 *    the packet at its top where it is through several live packets, at
 *    375x560, 360x640, 768x1024 and 1280x800, with Chromium's scroll
 *    anchoring and with anchoring off everywhere in the list (a browser
 *    without it);
 *  - at the very top of the list, new packets push in and show;
 *  - a live packet while a finger holds the list leaves the packet under the
 *    finger where it was;
 *  - the flat list (Group by Hash off) keeps its top packet too;
 *  - with rows of different heights the line-up draws other rows than the
 *    render did. Those must have their columns hidden before they are
 *    measured (at 768 px a row is 30 px tall before that, 23.5 px after),
 *    or the packet at the top moves up 13 px or more;
 *  - #1627: a packet above the top that is heard again goes to the first row.
 *    The packet at the top keeps its row number and its place, whether new
 *    packets come in between or not. The same when several are drawn together,
 *    and while a finger holds the list; when the packet at the top is the one
 *    heard again, the next one keeps its place. Each of those ends with the
 *    list scrolled back to the top and the packet heard last in its first row;
 *  - a sort after live packets does not follow the packet at the top;
 *  - #1641: sorted by Time ascending, a packet above the top that is heard
 *    again goes to the last row, and the packets after it move up a row. The
 *    packet at the top stays where it is at 375x560, 768x1024 and 1280x800,
 *    through new packets and several heard again in one render; when the
 *    packet at the top is the one heard again, the next one keeps its place.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1609-packets-live-scroll-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const LOADED = 900; // below the phone's 1,000-packet cap, so each live packet adds a row
const LIVE = 5;
// The browser rounds scrollTop to a whole px; the list keeps the place it
// gave the packet, so rounding does not add up. Before the fix a packet moved
// 30 to 44 px (a row, plus the anchoring) at each live packet. Two rounded
// positions and a row height that is not a whole px can give a little over
// 1 px (1.2 seen on CI).
const MAX_MOVE = 2;

let passed = 0, failed = 0;
async function step(name, fn) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  const t0 = Date.now();
  try { await fn(); passed++; console.log('  ✓ ' + name + ` (${((Date.now() - t0) / 1000).toFixed(1)} s)`); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const hashOf = (i) => i.toString(16).padStart(16, '0');

async function openPackets(browser, w, h, { touch = w < 1000, anchoring = true, flat = false, asc = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, hasTouch: touch, isMobile: touch });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const live = { socket: null, real: null };
  await page.routeWebSocket(/.*/, (ws) => { live.socket = ws; });
  // The server's own rows, repeated with hashes and times of their own.
  await page.route(/\/api\/packets\?/, async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    const real = body.packets || [];
    assert(real.length > 0, 'precondition: the fixture has recent packets');
    live.real = real;
    const grouped = /groupByHash=true/.test(route.request().url());
    body.packets = Array.from({ length: LOADED }, (_, i) => {
      const at = new Date(Date.now() - (i + 5) * 1000).toISOString();
      return grouped ? { ...real[i % real.length], hash: hashOf(i + 16), latest: at }
        : { ...real[i % real.length], id: 1000000 + i, hash: hashOf(i + 16), timestamp: at, first_seen: at };
    });
    body.total = LOADED;
    await route.fulfill({ response: res, json: body });
  });
  await page.goto(BASE + '/#/packets?timeWindow=180' + (asc ? '&sort=time:asc' : ''), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#pktBody tr[data-entry-idx]');
  if (!anchoring) await page.addStyleTag({ content: '#pktLeft, #pktLeft * { overflow-anchor: none !important; }' });
  if (flat) {
    await page.evaluate(() => document.getElementById('fGroup').click());
    await page.waitForFunction(() => document.querySelector('#pktBody tr[data-id]'));
  }
  await settle(page);
  const cdp = await ctx.newCDPSession(page);
  return { ctx, page, cdp, live, errors, sent: 0 };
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

// One live packet on the page's socket, as the server sends it, and the
// render it causes (the count goes up in the same call that redraws).
async function sendLive(s) {
  const n = s.sent++;
  const now = new Date().toISOString();
  const p = { ...s.live.real[0], hash: hashOf(0x1609000 + n), id: 1609000 + n, timestamp: now, first_seen: now, latest: now,
    observation_id: 1609000 + n, observation_timestamp: now };
  const before = await count(s.page);
  s.live.socket.send(JSON.stringify({ type: 'packet', data: { packet: p, decoded: { header: { payloadTypeName: 'ADVERT' }, payload: {} } } }));
  await s.page.waitForFunction((c) => document.querySelector('#pktLeft .count').textContent === '(' + c + ')', before + 1);
  await settle(s.page);
  return p.hash;
}
// #1627: a packet that is in the list already, `i` packets from its first
// start, heard again: its group goes to the first row and the count stays.
// Waits for the render, which replaces every row. Several numbers are sent at
// once and are drawn together.
async function sendAgain(s, ...is) {
  let hash;
  await s.page.evaluate(() => { window.__drawn = document.querySelector('#pktBody tr[data-hash]'); });
  for (const i of is) {
    const n = s.sent++;
    const now = new Date().toISOString();
    hash = hashOf(i + 16);
    const p = { ...s.live.real[0], hash, id: 1609000 + n, timestamp: now, first_seen: now, latest: now,
      observation_id: 1609000 + n, observation_timestamp: now };
    s.live.socket.send(JSON.stringify({ type: 'packet', data: { packet: p, decoded: { header: { payloadTypeName: 'ADVERT' }, payload: {} } } }));
  }
  await s.page.waitForFunction(() => !window.__drawn.isConnected);
  await settle(s.page);
  return hash;
}
// The number, from the first start, of the packet at the top of the list.
function numberOf(top) {
  return Array.from({ length: 900 }, (_, i) => hashOf(i + 16)).indexOf(top.key.split('/')[0]);
}
function count(page) {
  return page.evaluate(() => Number(document.querySelector('#pktLeft .count').textContent.replace(/\D/g, '')));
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

// A real upward swipe: finger down near the bottom of the list, moved up,
// lifted. The fling is waited out.
async function swipe(s, distance, { lift = true } = {}) {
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
  if (lift) {
    await s.cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await settle(s.page);
  }
  return { x: box.x, y };
}

async function scrollDown(s, touch) {
  if (touch) {
    await swipe(s, 260);
    await swipe(s, 260);
  } else {
    await s.page.mouse.move(400, 500);
    await s.page.mouse.wheel(0, 640);
    await settle(s.page);
  }
}

// Scrolls until at least DEEP packets are above the top one, so that the
// packets heard again (numbers 3 to 6) are above it however far a fling runs.
// #1641 `asc`: sorted by Time ascending the oldest come first, and the
// packets heard again are numbers LOADED - 4 and down.
const DEEP = 12;
async function scrollDeep(s, touch, asc = false) {
  for (let i = 0; i < 12; i++) {
    await scrollDown(s, touch);
    const top = await topPacket(s.page);
    if ((asc ? LOADED - 1 - numberOf(top) : numberOf(top)) >= DEEP) return top;
  }
  throw new Error('precondition: the list could not be scrolled ' + DEEP + ' packets down');
}

// #1627 (N1): the packet heard last went to the first row.
async function assertFirstRow(s, hash) {
  await s.page.evaluate(() => { document.getElementById('pktLeft').scrollTop = 0; });
  await settle(s.page);
  const top = await topPacket(s.page);
  assert(top && top.key === hash + '/', `the packet heard again (${hash}) is not in the first row (${top && top.key})`);
}

// #1641: sorted by Time ascending, the packet heard last went to the last row
// (`hashes`: one of those heard together, which share their time).
async function assertLastRow(s, ...hashes) {
  await s.page.evaluate(() => { const list = document.getElementById('pktLeft'); list.scrollTop = list.scrollHeight; });
  await settle(s.page);
  const last = await s.page.evaluate(() => {
    const rows = document.querySelectorAll('#pktBody tr[data-hash]');
    return rows.length ? rows[rows.length - 1].dataset.hash : null;
  });
  assert(hashes.includes(last), `the packet heard again (${hashes.join(' or ')}) is not in the last row (${last})`);
}

// #1641: half of the top row out of view, so that no sliver of a pixel
// decides which packet the list counts as its top.
async function halfTopRow(s) {
  await s.page.evaluate((hash) => {
    const list = document.getElementById('pktLeft');
    const line = Math.max(list.getBoundingClientRect().top, document.querySelector('#pktTable thead').getBoundingClientRect().bottom);
    const r = document.querySelector('#pktBody tr[data-hash="' + hash + '"]').getBoundingClientRect();
    list.scrollTop += Math.round(r.top + r.height / 2 - line);
  }, (await topPacket(s.page)).key.split('/')[0]);
  await settle(s.page);
}

async function assertKeepsTop(s, where) {
  const start = await topPacket(s.page);
  assert(start && start.scrollTop > 100, `${where}: precondition, the list is scrolled (${start && start.scrollTop})`);
  const offs = [];
  for (let k = 0; k < LIVE; k++) {
    await sendLive(s);
    const off = await packetOff(s.page, start.key);
    assert(off !== null, `${where}: the packet at the top (${start.key}) is no longer drawn after live packet ${k + 1}`);
    offs.push(off - start.off);
  }
  const worst = Math.max(...offs.map(Math.abs));
  console.log(`    ${where}: the top packet moved ${offs.map(o => o.toFixed(1)).join(', ')} px over ${LIVE} live packets`);
  assert(worst <= MAX_MOVE, `${where}: the packet at the top moved up to ${worst.toFixed(1)} px (${offs.map(o => o.toFixed(1)).join(', ')})`);
  const now = await topPacket(s.page);
  assert(now.key === start.key, `${where}: another packet is at the top (${now.key}, was ${start.key})`);
}

async function main() {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  console.log('#1609 Packets: live packets and a scrolled list');
  try {
    for (const [w, h] of [[375, 560], [360, 640], [768, 1024], [1280, 800]]) {
      for (const anchoring of [true, false]) {
        const touch = w < 1000;
        await step(`${w}x${h}, scroll anchoring ${anchoring ? 'on' : 'off'}: a ${touch ? 'swiped' : 'wheeled'} list keeps its top packet through ${LIVE} live packets`, async () => {
          const s = await openPackets(browser, w, h, { anchoring });
          try {
            await scrollDown(s, touch);
            await assertKeepsTop(s, `${w}x${h} anchoring ${anchoring ? 'on' : 'off'}`);
            assert(s.errors.length === 0, 'page errors: ' + s.errors.join('; '));
          } finally { await s.ctx.close(); }
        });
      }
    }

    for (const [w, h] of [[375, 560], [1280, 800]]) {
      await step(`${w}x${h}: at the very top, new packets push in and show`, async () => {
        const s = await openPackets(browser, w, h);
        try {
          assert(await s.page.evaluate(() => document.getElementById('pktLeft').scrollTop) === 0, 'precondition: the list opens at its top');
          for (let k = 0; k < 3; k++) {
            const hash = await sendLive(s);
            const top = await topPacket(s.page);
            assert(top.key === hash + '/', `live packet ${k + 1}: the top row is ${top.key}, not the new packet ${hash}`);
            assert(Math.abs(top.off) <= 1, `live packet ${k + 1}: the new packet is ${top.off.toFixed(1)} px from the top line`);
          }
          assert(s.errors.length === 0, 'page errors: ' + s.errors.join('; '));
        } finally { await s.ctx.close(); }
      });
    }

    await step('375x560: a live packet while a finger holds the list leaves the packet under the finger', async () => {
      const s = await openPackets(browser, 375, 560);
      try {
        await swipe(s, 260);
        const finger = await swipe(s, 200, { lift: false });
        await s.page.waitForTimeout(150);
        const under = () => s.page.evaluate(({ x, y }) => {
          const tr = document.elementFromPoint(x, y).closest('tr[data-hash]');
          return tr ? { key: tr.dataset.hash, top: tr.getBoundingClientRect().top } : null;
        }, finger);
        const before = await under();
        assert(before, 'precondition: a packet is under the finger');
        await sendLive(s);
        await sendLive(s);
        const after = await under();
        console.log(`    under the finger: ${before.key} at ${before.top.toFixed(1)}, after 2 live packets ${after && after.key} at ${after && after.top.toFixed(1)}`);
        assert(after && after.key === before.key, `another packet is under the finger (${after && after.key}, was ${before.key})`);
        assert(Math.abs(after.top - before.top) <= MAX_MOVE, `the packet under the finger moved ${(after.top - before.top).toFixed(1)} px`);
        // The finger moves on: the list still follows it.
        const st = await s.page.evaluate(() => document.getElementById('pktLeft').scrollTop);
        await s.cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: finger.x, y: finger.y - 60 }] });
        await s.cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await settle(s.page);
        const st2 = await s.page.evaluate(() => document.getElementById('pktLeft').scrollTop);
        assert(st2 - st >= 30, `the list stopped following the finger after the live packets (${st} -> ${st2})`);
      } finally { await s.ctx.close(); }
    });

    for (const [w, h] of [[375, 560], [360, 640], [768, 1024], [1280, 800]]) {
      for (const anchoring of [true, false]) {
        await step(`${w}x${h}, scroll anchoring ${anchoring ? 'on' : 'off'}: packets above the top heard again leave the top packet in place (#1627)`, async () => {
          const s = await openPackets(browser, w, h, { anchoring });
          try {
            const start = await scrollDeep(s, w < 1000);
            const offs = [];
            let first, i = 3;
            for (const what of ['again', 'again', 'new', 'again', 'new', 'again']) {
              first = what === 'new' ? await sendLive(s) : await sendAgain(s, i++);
              const off = await packetOff(s.page, start.key);
              assert(off !== null, `the packet at the top is no longer drawn after a packet (${what})`);
              offs.push(off - start.off);
            }
            const moves = offs.map(o => o.toFixed(1)).join(', ');
            console.log(`    the top packet moved ${moves} px`);
            assert(offs.every(o => Math.abs(o) <= MAX_MOVE), `the packet at the top moved: ${moves} px`);
            await s.page.evaluate(() => { document.getElementById('pktLeft').scrollTop = 0; });
            await settle(s.page);
            assert((await topPacket(s.page)).key === first + '/', 'precondition: the packet heard again went to the first row');
            assert(s.errors.length === 0, 'page errors: ' + s.errors.join('; '));
          } finally { await s.ctx.close(); }
        });
      }
    }

    for (const [w, h] of [[375, 560], [360, 640], [768, 1024]]) {
      await step(`${w}x${h}: the top packet itself heard again leaves the next one in place (#1627)`, async () => {
        const s = await openPackets(browser, w, h);
        try {
          const moves = [];
          let last = null;
          for (let k = 0; k < 3; k++) {
            if (!k) await scrollDeep(s, true);
            // Half of the top row out of view, so that no sliver of a pixel
            // decides which packet the list counts as its top.
            await s.page.evaluate((hash) => {
              const list = document.getElementById('pktLeft');
              const line = Math.max(list.getBoundingClientRect().top, document.querySelector('#pktTable thead').getBoundingClientRect().bottom);
              const r = document.querySelector('#pktBody tr[data-hash="' + hash + '"]').getBoundingClientRect();
              list.scrollTop += Math.round(r.top + r.height / 2 - line);
            }, (await topPacket(s.page)).key.split('/')[0]);
            await settle(s.page);
            const top = await topPacket(s.page);
            // The row below it as drawn: one packet has left its place already.
            const next = await s.page.evaluate((hash) => {
              const rows = [...document.querySelectorAll('#pktBody tr[data-hash]')];
              return rows[rows.findIndex(r => r.dataset.hash === hash) + 1].dataset.hash + '/';
            }, top.key.split('/')[0]);
            const before = await packetOff(s.page, next);
            assert(before !== null, 'precondition: the next packet is drawn');
            const first = await sendAgain(s, numberOf(top));
            last = first;
            assert(first === top.key.split('/')[0], 'precondition: the top packet was the one heard again');
            const after = await packetOff(s.page, next);
            assert(after !== null, 'the next packet is no longer drawn');
            moves.push(after - before);
          }
          console.log(`    the next packet moved ${moves.map(m => m.toFixed(1)).join(', ')} px`);
          assert(moves.every(m => Math.abs(m) <= MAX_MOVE), `the next packet moved: ${moves.map(m => m.toFixed(1)).join(', ')} px`);
          await assertFirstRow(s, last);
          assert(s.errors.length === 0, 'page errors: ' + s.errors.join('; '));
        } finally { await s.ctx.close(); }
      });

      await step(`${w}x${h}: several packets heard again in one render leave the top packet in place (#1627)`, async () => {
        const s = await openPackets(browser, w, h);
        try {
          const start = await scrollDeep(s, true);
          const offs = [];
          let last = null;
          for (const is of [[3, 4, 5], [6, 7, 8, 9]]) {
            last = await sendAgain(s, ...is);
            const off = await packetOff(s.page, start.key);
            assert(off !== null, 'the packet at the top is no longer drawn');
            offs.push(off - start.off);
          }
          console.log(`    the top packet moved ${offs.map(o => o.toFixed(1)).join(', ')} px`);
          assert(offs.every(o => Math.abs(o) <= MAX_MOVE), `the packet at the top moved: ${offs.map(o => o.toFixed(1)).join(', ')} px`);
          await assertFirstRow(s, last);
          assert(s.errors.length === 0, 'page errors: ' + s.errors.join('; '));
        } finally { await s.ctx.close(); }
      });
    }

    await step('375x560: a packet heard again while a finger holds the list leaves the packet under the finger (#1627)', async () => {
      const s = await openPackets(browser, 375, 560);
      try {
        await scrollDeep(s, true);
        const finger = await swipe(s, 200, { lift: false });
        await s.page.waitForTimeout(150);
        const under = () => s.page.evaluate(({ x, y }) => {
          const tr = document.elementFromPoint(x, y).closest('tr[data-hash]');
          return tr ? { key: tr.dataset.hash, top: tr.getBoundingClientRect().top } : null;
        }, finger);
        const before = await under();
        assert(before, 'precondition: a packet is under the finger');
        await sendAgain(s, 3);
        const last = await sendAgain(s, 4);
        const after = await under();
        console.log(`    under the finger: ${before.key} at ${before.top.toFixed(1)}, after 2 packets heard again ${after && after.key} at ${after && after.top.toFixed(1)}`);
        await s.cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        assert(after && after.key === before.key, `another packet is under the finger (${after && after.key}, was ${before.key})`);
        assert(Math.abs(after.top - before.top) <= MAX_MOVE, `the packet under the finger moved ${(after.top - before.top).toFixed(1)} px`);
        await assertFirstRow(s, last);
      } finally { await s.ctx.close(); }
    });

    for (const [w, h] of [[375, 560], [768, 1024], [1280, 800]]) {
      const touch = w < 1000;
      await step(`${w}x${h}, Time ascending: packets above the top heard again leave the top packet in place (#1641)`, async () => {
        const s = await openPackets(browser, w, h, { asc: true });
        try {
          assert(numberOf(await topPacket(s.page)) === LOADED - 1, 'precondition: the list is sorted by Time ascending, oldest first');
          const start = await scrollDeep(s, touch, true);
          const offs = [];
          let last, i = LOADED - 4;
          for (const what of ['again', 'again', 'new', 'again', 'new', 'again', 'three']) {
            if (what === 'three') {
              last = [hashOf(i + 16), hashOf(i - 1 + 16), hashOf(i - 2 + 16)];
              await sendAgain(s, i--, i--, i--);
            } else last = [what === 'new' ? await sendLive(s) : await sendAgain(s, i--)];
            const off = await packetOff(s.page, start.key);
            assert(off !== null, `the packet at the top is no longer drawn after a packet (${what})`);
            offs.push(off - start.off);
          }
          const moves = offs.map(o => o.toFixed(1)).join(', ');
          console.log(`    the top packet moved ${moves} px`);
          assert(offs.every(o => Math.abs(o) <= MAX_MOVE), `the packet at the top moved: ${moves} px`);
          assert((await topPacket(s.page)).key === start.key, 'another packet is at the top');
          await assertLastRow(s, ...last);
          assert(s.errors.length === 0, 'page errors: ' + s.errors.join('; '));
        } finally { await s.ctx.close(); }
      });

      await step(`${w}x${h}, Time ascending: the top packet itself heard again leaves the next one in place (#1641)`, async () => {
        const s = await openPackets(browser, w, h, { asc: true });
        try {
          const moves = [];
          let last = null;
          await scrollDeep(s, touch, true);
          for (let k = 0; k < 3; k++) {
            await halfTopRow(s);
            const top = await topPacket(s.page);
            const next = await s.page.evaluate((hash) => {
              const rows = [...document.querySelectorAll('#pktBody tr[data-hash]')];
              return rows[rows.findIndex(r => r.dataset.hash === hash) + 1].dataset.hash + '/';
            }, top.key.split('/')[0]);
            const before = await packetOff(s.page, next);
            assert(before !== null, 'precondition: the next packet is drawn');
            last = await sendAgain(s, numberOf(top));
            assert(last === top.key.split('/')[0], 'precondition: the top packet was the one heard again');
            const after = await packetOff(s.page, next);
            assert(after !== null, 'the next packet is no longer drawn');
            moves.push(after - before);
          }
          console.log(`    the next packet moved ${moves.map(m => m.toFixed(1)).join(', ')} px`);
          assert(moves.every(m => Math.abs(m) <= MAX_MOVE), `the next packet moved: ${moves.map(m => m.toFixed(1)).join(', ')} px`);
          await assertLastRow(s, last);
          assert(s.errors.length === 0, 'page errors: ' + s.errors.join('; '));
        } finally { await s.ctx.close(); }
      });
    }

    await step('375x560, Group by Hash off: the flat list keeps its top packet', async () => {
      const s = await openPackets(browser, 375, 560, { flat: true });
      try {
        await scrollDown(s, true);
        await assertKeepsTop(s, '375x560 flat');
      } finally { await s.ctx.close(); }
    });
    await step('768x1024, rows of different heights, scroll anchoring off: the top packet stays, wherever the list is scrolled to', async () => {
      const s = await openPackets(browser, 768, 1024, { anchoring: false });
      try {
        await s.page.addStyleTag({ content: '#pktBody tr[data-hash$="3"] td, #pktBody tr[data-hash$="4"] td { height: 30px; }' });
        const moved = [];
        for (let i = 0; i < 8; i++) {
          await s.page.evaluate((y) => { document.getElementById('pktLeft').scrollTop = y; }, 900 + 3 * i);
          await settle(s.page);
          const start = await topPacket(s.page);
          for (let k = 0; k < 3; k++) {
            await sendLive(s);
            const off = await packetOff(s.page, start.key);
            assert(off !== null, `from ${900 + 3 * i} px: the packet at the top is no longer drawn`);
            moved.push(off - start.off);
          }
        }
        const bad = moved.filter(m => Math.abs(m) > MAX_MOVE);
        assert(!bad.length, `the packet at the top was out of place after ${bad.length} of ${moved.length} live packets (${bad.map(m => m.toFixed(1)).join(', ')} px)`);
        assert(s.errors.length === 0, 'page errors: ' + s.errors.join('; '));
      } finally { await s.ctx.close(); }
    });

    await step('1280x800: a sort after a live packet leaves the scroll position, not the packet, where it was', async () => {
      const s = await openPackets(browser, 1280, 800);
      try {
        await scrollDown(s, false);
        await sendLive(s);
        const at = () => s.page.evaluate(() => ({ scrollTop: document.getElementById('pktLeft').scrollTop, first: document.querySelector('#pktBody tr[data-hash]').dataset.hash }));
        const before = await at();
        await s.page.evaluate(() => document.querySelector('#pktTable th.col-time').click());
        await settle(s.page);
        const after = await at();
        assert(after.first !== before.first, 'precondition: the click on Time sorted the list the other way');
        assert(Math.abs(after.scrollTop - before.scrollTop) <= 1, `the sort scrolled the list (${before.scrollTop} -> ${after.scrollTop})`);
      } finally { await s.ctx.close(); }
    });
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
