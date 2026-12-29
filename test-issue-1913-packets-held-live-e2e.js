#!/usr/bin/env node
/* #1913 — Packets: live packets heard while the page's first loads (the list
 * and /api/observers) are in flight are held and shown once both are in, not
 * lost. The handler is registered before the loads; leaving the page while it
 * loads leaves no handler behind.
 *
 * The slow load is a gate, not a wait: the test holds /api/observers (or the
 * list) until it says so, and reads the number of held frames from
 * _packetsTestAPI._heldLiveCount() before it opens the gate. The app
 * WebSocket is replaced (page.routeWebSocket) and fed frames by the test.
 * The pure parts (cap, "already in the answer") are unit-tested in
 * test-issue-1913-packets-held-live.js.
 *
 * At 1280x800 (mouse) and 375x560 (touch, taps):
 *   - a good load: a new packet heard during the wait shows once the gate
 *     opens; a frame the answer already counts changes neither the row count
 *     nor the row's observation count; a later packet shows as before; the
 *     list is asked for once;
 *   - a failed first load (#1711): the held packet shows and the line says
 *     new ones are shown, with Try again;
 *   - the observer filter and the time window apply to held packets;
 *   - paused stays paused (1280x800 only: a phone has no pause button): a
 *     held packet goes to the pause count, not the list, and shows on Resume;
 *   - leaving while the observers load: the packets handler is gone at once
 *     and stays gone when the load ends; coming back adds exactly one.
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

let browser;

// A page with the app WebSocket replaced, and gates: ctl.gate(path) holds
// every request for that /api path until ctl.open(path). ctl.failList makes
// /api/packets answer 500.
async function newPage(vp) {
  const ctx = await browser.newContext(vp.opts);
  const sockets = [];
  await ctx.routeWebSocket(/.*/, (ws) => { sockets.push(ws); });
  await ctx.addInitScript(() => {
    try {
      if (sessionStorage.getItem('e2e-1913-init')) return;
      sessionStorage.setItem('e2e-1913-init', '1');
      localStorage.setItem('meshcore-time-window', '180');
    } catch (_) {}
  });
  const page = await ctx.newPage();
  const gates = {};
  const ctl = {
    failList: false, listRequests: 0,
    gate(path) { let open; const p = new Promise((r) => { open = r; }); gates[path] = { p, open }; },
    open(path) { const g = gates[path]; delete gates[path]; if (g) g.open(); },
    send(m) { assert(sockets.length, 'no app WebSocket'); sockets[sockets.length - 1].send(JSON.stringify(m)); },
  };
  page.__errors = [];
  page.on('pageerror', (e) => page.__errors.push(String(e)));
  await page.route((url) => url.pathname === '/api/observers' || url.pathname === '/api/packets', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/packets') ctl.listRequests++;
    const g = gates[path];
    if (g) await g.p;
    if (path === '/api/packets' && ctl.failList) {
      return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"database is locked"}' });
    }
    return route.continue();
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
    loaded: (document.getElementById('pktLeft') || {}).dataset ? document.getElementById('pktLeft').dataset.loaded : null,
    rows: document.querySelectorAll('#pktBody tr[data-hash]').length,
    kind: st ? st.dataset.kind || null : null, text: st ? st.textContent : '',
    route: location.hash,
  };
}

async function waitFor(page, pred, arg, label, timeout) {
  try { await page.waitForFunction(pred, arg, { timeout: timeout || 10000 }); }
  catch (e) { throw new Error(label + ': ' + JSON.stringify(await page.evaluate(stateNow))); }
}
const waitHeld = (page, n, label) => waitFor(page, (k) => window._packetsTestAPI._heldLiveCount && window._packetsTestAPI._heldLiveCount() === k, n, label || ('held ' + n));
const rowCount = (page, h) => page.evaluate((x) => document.querySelectorAll('#pktBody tr[data-hash="' + x + '"]').length, h);
const waitRow = (page, h, label) => waitFor(page, (x) => !!document.querySelector('#pktBody tr[data-hash="' + x + '"]'), h, label || ('row ' + h));

let liveSeq = 0;
function livePacket(extra) {
  liveSeq++;
  const now = new Date().toISOString();
  const hash = ('1913' + String(liveSeq).padStart(4, '0') + 'feedbeefcafe0000').slice(0, 16);
  return { type: 'packet', data: { packet: Object.assign({
    id: 19130000 + liveSeq, hash, payload_type: 2, route_type: 1,
    timestamp: now, first_seen: now, latest: now,
    observer_id: 'obs1913', observer_name: 'E2E-1913', snr: 5, rssi: -90,
    raw_hex: '0a00' + hash, path_json: '[]', decoded_json: '{"type":"TXT_MSG"}', observation_count: 1,
  }, extra || {}) } };
}
const hashOf = (f) => f.data.packet.hash;

(async () => {
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  const observersList = (await (await fetch(BASE + '/api/observers')).json()).observers || [];
  const OBS = observersList[0] && observersList[0].id;
  if (!OBS) { console.log('  ❌ no observers in the server'); process.exit(1); }

  for (const vp of [DESKTOP, PHONE]) {
    await test(vp.name + ' a good load: a packet heard while the observers load shows; one the answer has is not counted twice', async () => {
      const { page, ctl } = await newPage(vp);
      ctl.gate('/api/observers');
      await page.goto(BASE + '/#/packets', { waitUntil: 'load' });
      await waitFor(page, () => document.getElementById('pktLeft') && document.getElementById('pktLeft').dataset.loaded === 'true' &&
        document.querySelectorAll('#pktBody tr[data-hash]').length > 0, null, 'list drawn');
      await waitHeld(page, 0, 'holding before any frame');
      const H = await page.evaluate(() => document.querySelector('#pktBody tr[data-hash]').dataset.hash);
      const row = await page.evaluate((h) => window._packetsTestAPI._packetRow(h), H);
      assert(row && row.latest, 'answer row ' + JSON.stringify(row));
      // The answer's own newest reception of H, heard again on the socket.
      const dup = { type: 'packet', data: { packet: Object.assign({}, row, { timestamp: row.latest, observation_count: 1 }) } };
      const fresh = livePacket();
      ctl.send(dup);
      ctl.send(fresh);
      await waitHeld(page, 2);
      ctl.open('/api/observers');
      await waitRow(page, hashOf(fresh), 'held packet after the observers');
      const after = await page.evaluate((h) => window._packetsTestAPI._packetRow(h), H);
      assert(after.observation_count === row.observation_count, 'the answer\'s packet was counted again: ' + row.observation_count + ' -> ' + after.observation_count);
      assert(await rowCount(page, H) === 1 && await rowCount(page, hashOf(fresh)) === 1, 'a packet shows twice');
      const s = await page.evaluate(stateNow);
      assert(s.held === null, 'still holding after the loads: ' + s.held);
      const later = livePacket();
      ctl.send(later);
      await waitRow(page, hashOf(later), 'a packet after the hold');
      assert(ctl.listRequests === 1, 'list requests ' + ctl.listRequests);
      assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
      await page.context().close();
    });

    await test(vp.name + ' a failed first load: a packet heard while the observers load shows, and the line says so', async () => {
      const { page, ctl } = await newPage(vp);
      ctl.failList = true;
      ctl.gate('/api/observers');
      await page.goto(BASE + '/#/packets', { waitUntil: 'load' });
      await waitFor(page, () => { const s = document.getElementById('packetsLoadStatus'); return s && s.dataset.kind === 'failed'; }, null, 'failed line');
      const p = livePacket();
      ctl.send(p);
      await waitHeld(page, 1);
      ctl.open('/api/observers');
      await waitRow(page, hashOf(p), 'held packet after a failed load');
      const s = await page.evaluate(stateNow);
      assert(s.kind === 'failed' && /new ones are shown as they arrive/i.test(s.text), 'line ' + JSON.stringify(s));
      assert(await page.$('#packetsLoadRetry'), 'Try again gone');
      assert(ctl.listRequests === 1, 'list requests ' + ctl.listRequests);
      assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
      await page.context().close();
    });

    await test(vp.name + ' the observer filter and the time window apply to held packets', async () => {
      const { page, ctl } = await newPage(vp);
      ctl.gate('/api/observers');
      await page.goto(BASE + '/#/packets?observer=' + encodeURIComponent(OBS), { waitUntil: 'load' });
      await waitFor(page, () => document.getElementById('pktLeft') && document.getElementById('pktLeft').dataset.loaded === 'true', null, 'list drawn');
      await waitHeld(page, 0, 'holding');
      const old = new Date(Date.now() - 5 * 3600 * 1000).toISOString();
      const inside = livePacket({ observer_id: OBS });
      const otherObserver = livePacket();
      const outsideWindow = livePacket({ observer_id: OBS, first_seen: old });
      ctl.send(inside); ctl.send(otherObserver); ctl.send(outsideWindow);
      await waitHeld(page, 3);
      ctl.open('/api/observers');
      // One batch: once the matching one is drawn, the others were filtered.
      await waitRow(page, hashOf(inside), 'the matching held packet');
      assert(await rowCount(page, hashOf(otherObserver)) === 0, 'another observer\'s held packet shows');
      assert(await rowCount(page, hashOf(outsideWindow)) === 0, 'a held packet outside the time window shows');
      assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
      await page.context().close();
    });

    // Phones hide the page header with the pause button (#pktLeft
    // .page-header is display:none at phone width), so a phone cannot pause.
    if (vp === DESKTOP) await test(vp.name + ' paused stays paused: a held packet goes to the pause count, and shows on Resume', async () => {
      const { page, ctl } = await newPage(vp);
      await page.goto(BASE + '/#/packets', { waitUntil: 'load' });
      await waitFor(page, () => document.getElementById('pktLeft') && document.getElementById('pktLeft').dataset.loaded === 'true', null, 'first load');
      await tapOrClick(page, vp, '#pktPauseBtn');
      await waitFor(page, () => document.getElementById('pktPauseBtn').classList.contains('active'), null, 'paused');
      await page.evaluate(() => { location.hash = '#/tools'; });
      await waitFor(page, () => !document.getElementById('pktLeft'), null, 'left Packets');
      // Back, with the list held this time (the observers are cached by now).
      ctl.gate('/api/packets');
      await page.evaluate(() => { location.hash = '#/packets'; });
      await waitHeld(page, 0, 'holding on the way back');
      const p = livePacket();
      ctl.send(p);
      await waitHeld(page, 1);
      ctl.open('/api/packets');
      await waitFor(page, () => /\b1\b/.test((document.getElementById('pktPauseBtn') || {}).textContent || ''), null, 'pause count 1');
      assert(await rowCount(page, hashOf(p)) === 0, 'a held packet shows while paused');
      await tapOrClick(page, vp, '#pktPauseBtn');
      await waitRow(page, hashOf(p), 'the held packet on Resume');
      assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
      await page.context().close();
    });

    await test(vp.name + ' leaving while the observers load leaves no handler behind; coming back adds one', async () => {
      const { page, ctl } = await newPage(vp);
      await page.goto(BASE + '/#/tools', { waitUntil: 'load' });
      await waitFor(page, () => typeof wsListeners !== 'undefined' && !document.getElementById('pktLeft'), null, 'tools');
      const base = await page.evaluate(() => wsListeners.length);
      ctl.gate('/api/observers');
      await page.evaluate(() => { location.hash = '#/packets'; });
      await waitHeld(page, 0, 'holding');
      const loading = await page.evaluate(() => wsListeners.length);
      assert(loading === base + 1, 'the handler is not registered before the loads: ' + base + ' -> ' + loading);
      await page.evaluate(() => { location.hash = '#/tools'; });
      await waitFor(page, () => !document.getElementById('pktLeft'), null, 'left Packets');
      assert(await page.evaluate(() => wsListeners.length) === base, 'a handler is left after leaving');
      const settled = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/observers');
      ctl.open('/api/observers');
      await settled;
      // The stale init runs on after the answer: it must not register again.
      // A frame now goes nowhere and breaks nothing.
      ctl.send(livePacket());
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0))));
      assert(await page.evaluate(() => wsListeners.length) === base, 'the stale load registered a handler');
      await page.evaluate(() => { location.hash = '#/packets'; });
      await waitFor(page, () => document.getElementById('pktLeft') && document.getElementById('pktLeft').dataset.loaded === 'true' &&
        window._packetsTestAPI._heldLiveCount() === null, null, 'back on Packets');
      assert(await page.evaluate(() => wsListeners.length) === base + 1, 'not exactly one handler after coming back');
      assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
      await page.context().close();
    });
  }

  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
