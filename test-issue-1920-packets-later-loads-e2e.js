#!/usr/bin/env node
/* #1920 — Packets: live packets heard while a LATER list load is on its way
 * (a time-window change, any loadPackets() after the first) are held and
 * merged into the answer, with the #1913 helper; and the pause button shows
 * the real state when the page opens.
 *
 * Each list request after the first waits behind its own gate, which the
 * test opens (no timed wait); _packetsTestAPI._heldLiveCount() says how
 * many frames are held. The app WebSocket is replaced (page.routeWebSocket).
 *
 * At 1280x800 (mouse) and 375x560 (touch):
 *   - a time-window change: a packet heard during the load shows once the
 *     answer is in, once; one list request per load;
 *   - two loads overlapping, the newer answered first: only its rows count
 *     (the older answer, marked, never shows), and the packets held during
 *     both show once each;
 *   - a later load that fails: the old rows stay, the held packet shows and
 *     the line says new ones are shown;
 *   - the new window applies to held packets: one first heard before it
 *     stays out, one inside shows;
 *   - leaving while a later load is on its way leaves no handler and no
 *     error, also when the answer comes after;
 *   - a live packet still waiting for its hop names (the hop catalogue's
 *     /api/iata-coords held behind a gate) when a later load starts waits
 *     for that load's answer and then shows once.
 * At 1280x800 only (a phone has no pause button):
 *   - paused during a later load: the held packet goes to the pause count;
 *     Resume shows it once;
 *   - pause, leave, come back: the button shows the paused state (play
 *     icon, "Resume live updates" as title and label, active), and
 *     updates stay paused; Resume shows the pause icon again.
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();

const BASE = process.env.BASE_URL || 'http://localhost:3000';

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (err) { failed++; console.log('  ❌ ' + name + ': ' + (err && err.stack || err)); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

const DESKTOP = { name: '1280x800', opts: { viewport: { width: 1280, height: 800 } } };
const PHONE = { name: '375x560', opts: { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 } };
const MARK = 'ee1920ee1920ee19'; // a row only the older (stale) answer has

let browser;

// ctl.gateList(opts) queues a gate: the next list request waits for it.
// opts.fail: answer 500; opts.mark: add the MARK row to the real answer;
// opts.add: a live frame whose packet the answer has too (as a grouped row).
async function newPage(vp) {
  const ctx = await browser.newContext(vp.opts);
  const sockets = [];
  await ctx.routeWebSocket(/.*/, (ws) => { sockets.push(ws); });
  await ctx.addInitScript(() => {
    try {
      if (sessionStorage.getItem('e2e-1920-init')) return;
      sessionStorage.setItem('e2e-1920-init', '1');
      localStorage.setItem('meshcore-time-window', '180');
    } catch (_) {}
  });
  const page = await ctx.newPage();
  const queued = [];
  const ctl = {
    listRequests: 0,
    // gateIata(): /api/iata-coords (asked only by the hop catalogue) waits.
    gateIata() { let open; ctl.iata = new Promise((k) => { open = k; }); return open; },
    gateList(opts) {
      const g = Object.assign({}, opts || {});
      g.held = new Promise((k) => { g.open = k; });
      g.asked = new Promise((k) => { g.reached = k; });
      queued.push(g);
      return g;
    },
    send(m) { assert(sockets.length, 'no app WebSocket'); sockets[sockets.length - 1].send(JSON.stringify(m)); },
  };
  page.__errors = [];
  page.on('pageerror', (e) => page.__errors.push(String(e)));
  await page.route((url) => url.pathname === '/api/iata-coords', async (route) => {
    if (ctl.iata) await ctl.iata;
    return route.continue();
  });
  await page.route((url) => url.pathname === '/api/packets', async (route) => {
    ctl.listRequests++;
    const g = queued.shift();
    if (!g) return route.continue();
    g.reached();
    await g.held;
    if (g.fail) return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"database is locked"}' });
    const res = await route.fetch();
    const body = await res.json();
    if (g.add) {
      const a = g.add.data.packet;
      body.packets.unshift(Object.assign({}, a, { count: 1, observation_count: 1, observer_count: 1, latest: a.timestamp }));
    }
    if (g.mark) {
      const now = new Date().toISOString();
      body.packets.unshift({ id: 1920001, hash: MARK, count: 1, observation_count: 1, observer_count: 1, first_seen: now, latest: now,
        observer_id: 'obs1920', observer_name: 'E2E-1920', payload_type: 2, route_type: 1, path_json: '[]', decoded_json: '{"type":"TXT_MSG"}', raw_hex: '0a00' + MARK });
    }
    return route.fulfill({ response: res, json: body });
  });
  return { page, ctl };
}

async function tapOrClick(page, vp, sel) {
  const el = await page.waitForSelector(sel, { state: 'visible', timeout: 10000 });
  await el.scrollIntoViewIfNeeded({ timeout: 2000 });
  const b = await el.boundingBox();
  assert(b && b.width > 0, 'no box for ' + sel);
  if (vp === PHONE) await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2);
  else await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
}

function stateNow() {
  const st = document.getElementById('packetsLoadStatus');
  const api = window._packetsTestAPI;
  return {
    held: api && api._heldLiveCount ? api._heldLiveCount() : 'no hook',
    listeners: typeof wsListeners !== 'undefined' ? wsListeners.length : -1,
    loaded: document.getElementById('pktLeft') ? document.getElementById('pktLeft').dataset.loaded : null,
    rows: document.querySelectorAll('#pktBody tr[data-hash]').length,
    kind: st ? st.dataset.kind || null : null, text: st ? st.textContent : '',
  };
}
async function waitFor(page, pred, arg, label, timeout) {
  try { await page.waitForFunction(pred, arg, { timeout: timeout || 10000 }); }
  catch (e) { throw new Error(label + ': ' + JSON.stringify(await page.evaluate(stateNow))); }
}
const waitHeld = (page, n, label) => waitFor(page, (k) => window._packetsTestAPI._heldLiveCount && window._packetsTestAPI._heldLiveCount() === k, n, label || ('held ' + n));
const rowCount = (page, h) => page.evaluate((x) => document.querySelectorAll('#pktBody tr[data-hash="' + x + '"]').length, h);
const waitRow = (page, h, label) => waitFor(page, (x) => !!document.querySelector('#pktBody tr[data-hash="' + x + '"]'), h, label || ('row ' + h));
const waitLoaded = (page, label) => waitFor(page, () => document.getElementById('pktLeft') && document.getElementById('pktLeft').dataset.loaded === 'true' &&
  window._packetsTestAPI._heldLiveCount() === null, null, label || 'loaded');

let liveSeq = 0;
function livePacket(extra) {
  liveSeq++;
  const now = new Date().toISOString();
  const hash = ('1920' + String(liveSeq).padStart(4, '0') + 'feedbeefcafe0000').slice(0, 16);
  return { type: 'packet', data: { packet: Object.assign({
    id: 19200000 + liveSeq, hash, payload_type: 2, route_type: 1,
    timestamp: now, first_seen: now, latest: now,
    observer_id: 'obs1920', observer_name: 'E2E-1920', snr: 5, rssi: -90,
    raw_hex: '0a00' + hash, path_json: '[]', decoded_json: '{"type":"TXT_MSG"}', observation_count: 1,
  }, extra || {}) } };
}
const hashOf = (f) => f.data.packet.hash;

// Opens the page (the first load is not gated) and returns once it is drawn.
async function opened(vp, before) {
  const p = await newPage(vp);
  if (before) before(p.ctl);
  await p.page.goto(BASE + '/#/packets', { waitUntil: 'load' });
  await waitLoaded(p.page, 'first load');
  await waitFor(p.page, () => document.querySelectorAll('#pktBody tr[data-hash]').length > 0, null, 'first rows');
  return p;
}
// A time-window change from the filter bar (on a phone, from the Filters sheet).
async function setWindow(page, vp, minutes) {
  if (vp === PHONE && !(await page.isVisible('#fTimeWindow'))) await tapOrClick(page, vp, '.filter-toggle-btn-mirror');
  await page.waitForSelector('#fTimeWindow', { state: 'visible' });
  await page.selectOption('#fTimeWindow', String(minutes));
}

(async () => {
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });

  for (const vp of [DESKTOP, PHONE]) {
    await test(vp.name + ' a time-window change: a packet heard during the load shows once the answer is in, once', async () => {
      const { page, ctl } = await opened(vp);
      const g = ctl.gateList();
      await setWindow(page, vp, 60);
      await g.asked;
      await waitHeld(page, 0, 'holding during the load');
      const p = livePacket();
      ctl.send(p);
      await waitHeld(page, 1);
      g.open();
      await waitRow(page, hashOf(p), 'the held packet after the answer');
      await waitLoaded(page, 'after the answer');
      assert(await rowCount(page, hashOf(p)) === 1, 'shown twice');
      assert(ctl.listRequests === 2, 'list requests ' + ctl.listRequests);
      const later = livePacket();
      ctl.send(later);
      await waitRow(page, hashOf(later), 'a packet after the load');
      assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
      await page.context().close();
    });

    await test(vp.name + ' two loads overlapping, the newer answered first: only the newer counts, held packets show once', async () => {
      const { page, ctl } = await opened(vp);
      const older = ctl.gateList({ mark: true });
      const newer = ctl.gateList();
      await setWindow(page, vp, 60);
      await older.asked;
      const a = livePacket();
      ctl.send(a);
      await waitHeld(page, 1, 'held during the older load');
      await setWindow(page, vp, 30);
      await newer.asked;
      const b = livePacket();
      ctl.send(b);
      await waitHeld(page, 2, 'held during both');
      newer.open();
      await waitRow(page, hashOf(b), 'held packets after the newer answer');
      await waitLoaded(page, 'after the newer answer');
      const settled = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/packets');
      older.open();
      await settled;
      // The stale answer's handling is a microtask after its response.
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0))));
      assert(await rowCount(page, MARK) === 0, 'the older answer replaced the newer one');
      assert(await rowCount(page, hashOf(a)) === 1 && await rowCount(page, hashOf(b)) === 1, 'a held packet is lost or shown twice: ' +
        (await rowCount(page, hashOf(a))) + ', ' + (await rowCount(page, hashOf(b))));
      assert(ctl.listRequests === 3, 'list requests ' + ctl.listRequests);
      assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
      await page.context().close();
    });

    await test(vp.name + ' a later load that fails: the old rows stay, the held packet shows, the line says so', async () => {
      const { page, ctl } = await opened(vp);
      // The list's rows (its data: the table is virtual, so a new row on top
      // pushes the last one out of the DOM).
      const before = await page.evaluate(() => window._packetsTestAPI._packetHashes());
      const g = ctl.gateList({ fail: true });
      await setWindow(page, vp, 60);
      await g.asked;
      const p = livePacket();
      ctl.send(p);
      await waitHeld(page, 1);
      g.open();
      await waitRow(page, hashOf(p), 'the held packet after the failure');
      const s = await page.evaluate(stateNow);
      assert(s.kind === 'failed' && /could not be updated/i.test(s.text) && /loaded before and new ones as they arrive/i.test(s.text), 'line ' + JSON.stringify(s));
      const kept = await page.evaluate((hs) => { const now = new Set(window._packetsTestAPI._packetHashes()); return hs.filter((h) => now.has(h)).length; }, before);
      assert(kept === before.length, 'old rows lost: ' + kept + ' of ' + before.length);
      assert(s.held === null, 'still holding after the failure: ' + s.held);
      assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
      await page.context().close();
    });

    await test(vp.name + ' the new window applies to held packets', async () => {
      const { page, ctl } = await opened(vp);
      const g = ctl.gateList();
      await setWindow(page, vp, 60);
      await g.asked;
      const old = new Date(Date.now() - 2 * 3600 * 1000).toISOString(); // inside 180 min, outside 60
      const outside = livePacket({ first_seen: old });
      const inside = livePacket();
      ctl.send(outside); ctl.send(inside);
      await waitHeld(page, 2);
      g.open();
      // One batch: once the inside one is drawn, the other was filtered.
      await waitRow(page, hashOf(inside), 'the held packet inside the window');
      assert(await rowCount(page, hashOf(outside)) === 0, 'a held packet outside the new window shows');
      assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
      await page.context().close();
    });

    await test(vp.name + ' leaving while a later load is on its way: no handler left, no error when the answer comes', async () => {
      const { page, ctl } = await opened(vp);
      const onPage = await page.evaluate(() => wsListeners.length);
      const g = ctl.gateList();
      await setWindow(page, vp, 60);
      await g.asked;
      ctl.send(livePacket());
      await waitHeld(page, 1);
      await page.evaluate(() => { location.hash = '#/tools'; });
      await waitFor(page, () => !document.getElementById('pktLeft'), null, 'left Packets');
      assert(await page.evaluate(() => wsListeners.length) === onPage - 1, 'the packets handler is still registered');
      const settled = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/packets');
      g.open();
      await settled;
      ctl.send(livePacket());
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0))));
      assert(await page.evaluate(() => wsListeners.length) === onPage - 1, 'a handler came back after the answer');
      assert(await page.evaluate(() => window._packetsTestAPI._heldLiveCount()) === null, 'still holding after leaving');
      assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
      await page.context().close();
    });
  }

  for (const vp of [DESKTOP, PHONE]) {
    await test(vp.name + ' a packet still waiting for its hop names when a later load starts: it waits for that answer, then shows once', async () => {
      let openIata;
      const { page, ctl } = await opened(vp, (c) => { openIata = c.gateIata(); });
      const p = livePacket({ path_json: '["AB12","CD34"]' });
      ctl.send(p);
      await waitFor(page, () => window._packetsTestAPI._liveResolving() === 1, null, 'the packet waits for its hop names');
      const g = ctl.gateList();
      await setWindow(page, vp, 60);
      await g.asked;
      openIata();
      await waitHeld(page, 1, 'the packet waits for the load');
      g.open();
      await waitRow(page, hashOf(p), 'the packet after the answer');
      await waitLoaded(page, 'after the answer');
      assert(await rowCount(page, hashOf(p)) === 1, 'shown twice');
      assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
      await page.context().close();
    });
  }

  // A phone has no pause button (#pktLeft .page-header is display:none).
  await test('1280x800 paused during a later load: the held packet goes to the pause count; Resume shows each packet once', async () => {
    const vp = DESKTOP;
    const { page, ctl } = await opened(vp);
    await tapOrClick(page, vp, '#pktPauseBtn');
    await waitFor(page, () => document.getElementById('pktPauseBtn').classList.contains('active'), null, 'paused');
    // Waiting before the load, and in its answer too: Resume must not count it again.
    const waited = livePacket();
    ctl.send(waited);
    await waitFor(page, () => /\b1\b/.test(document.getElementById('pktPauseBtn').textContent), null, 'pause count 1 before the load');
    const g = ctl.gateList({ add: waited });
    await setWindow(page, vp, 60);
    await g.asked;
    const p = livePacket();
    ctl.send(p);
    await waitHeld(page, 1);
    g.open();
    await waitLoaded(page, 'after the answer');
    await waitFor(page, () => /\b2\b/.test(document.getElementById('pktPauseBtn').textContent), null, 'pause count 2');
    assert(await rowCount(page, hashOf(p)) === 0, 'a held packet shows while paused');
    assert((await page.evaluate((h) => window._packetsTestAPI._packetRow(h), hashOf(waited))).observation_count === 1, 'the answer\'s row');
    await tapOrClick(page, vp, '#pktPauseBtn');
    await waitRow(page, hashOf(p), 'the packet on Resume');
    assert(await rowCount(page, hashOf(p)) === 1 && await rowCount(page, hashOf(waited)) === 1, 'shown twice on Resume');
    const again = await page.evaluate((h) => window._packetsTestAPI._packetRow(h), hashOf(waited));
    assert(again.observation_count === 1, 'Resume counted a packet the answer has again: ' + again.observation_count);
    assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
    await page.context().close();
  });

  await test('1280x800 pause, leave, come back: the button shows the paused state, and updates stay paused', async () => {
    const vp = DESKTOP;
    const { page, ctl } = await opened(vp);
    await tapOrClick(page, vp, '#pktPauseBtn');
    await waitFor(page, () => document.getElementById('pktPauseBtn').classList.contains('active'), null, 'paused');
    ctl.send(livePacket()); // buffered before leaving: the next visit's load supersedes it
    await waitFor(page, () => /\b1\b/.test(document.getElementById('pktPauseBtn').textContent), null, 'pause count before leaving');
    await page.evaluate(() => { location.hash = '#/tools'; });
    await waitFor(page, () => !document.getElementById('pktLeft'), null, 'left Packets');
    await page.evaluate(() => { location.hash = '#/packets'; });
    await waitLoaded(page, 'back on Packets');
    const btn = await page.evaluate(() => {
      const b = document.getElementById('pktPauseBtn');
      return { icon: b.querySelector('use').getAttribute('href'), title: b.title, aria: b.getAttribute('aria-label'), active: b.classList.contains('active'), text: b.textContent.trim() };
    });
    assert(/#ph-play$/.test(btn.icon) && btn.title === 'Resume live updates' && btn.aria === 'Resume live updates' && btn.active,
      'the button does not show the pause: ' + JSON.stringify(btn));
    assert(btn.text === '', 'a count from the last visit: ' + JSON.stringify(btn));
    const p = livePacket();
    ctl.send(p);
    await waitFor(page, () => /\b1\b/.test(document.getElementById('pktPauseBtn').textContent), null, 'still paused: the count');
    assert(await rowCount(page, hashOf(p)) === 0, 'updates run after coming back');
    await tapOrClick(page, vp, '#pktPauseBtn');
    await waitRow(page, hashOf(p), 'the packet on Resume');
    const after = await page.evaluate(() => { const b = document.getElementById('pktPauseBtn'); return { icon: b.querySelector('use').getAttribute('href'), title: b.title, aria: b.getAttribute('aria-label'), active: b.classList.contains('active') }; });
    assert(/#ph-pause$/.test(after.icon) && after.title === 'Pause live updates' && after.aria === 'Pause live updates' && !after.active, 'after Resume ' + JSON.stringify(after));
    assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
    await page.context().close();
  });

  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
