#!/usr/bin/env node
/* #1946 — Packets: the pause button works as soon as it is drawn, not only
 * once /api/observers has answered. The rows and the button come with the
 * list; the observers can be much later (a server loading its history after
 * a restart, a slow line). init() used to attach the document click
 * delegation for data-action buttons (pause, Refresh, BYOP) after both loads,
 * so a tap in between was lost.
 *
 * /api/observers is answered 8 s late (or held behind a gate the test opens;
 * no wait). The app WebSocket is replaced (page.routeWebSocket) and fed
 * frames by the test, as in test-issue-1920-packets-later-loads-e2e.js.
 *
 * At 1280x800 (mouse, #pktPauseBtn) and 375x560 (touch, the top-bar mirror
 * .mpa-pause-mirror from mobile-page-actions.js; the page header with the
 * real button is hidden on a phone):
 *   - observers 8 s late: one tap pauses at once and a second resumes, both
 *     before the observers are in;
 *   - paused during the first load: packets heard while the observers load
 *     are held (#1913), not drawn; once the observers are in they wait in the
 *     pause and the count on the button says how many; Resume draws each
 *     once and the count goes;
 *   - leaving and re-entering Packets three times during the wait: one tap is
 *     one toggle, the document has as many click listeners as after a clean
 *     visit (counted with the DevTools protocol), and none is left after
 *     leaving; one WS handler.
 * At 1280x800 only (a phone hides Refresh and BYOP): Refresh asks for the
 * list again and BYOP opens while the observers are late; on a link to one
 * packet (#/packets/<hash>, which also waits for that packet) pause works
 * too.
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const OBSERVERS_LATE_MS = 8000;

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (err) { failed++; console.log('  ❌ ' + name + ': ' + (err && err.stack || err)); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

const DESKTOP = { name: '1280x800', pause: '#pktPauseBtn', opts: { viewport: { width: 1280, height: 800 } } };
const PHONE = { name: '375x560', pause: '.mpa-pause-mirror', opts: { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 } };

let browser;

// A page with the app WebSocket replaced. /api/observers waits: 8 s
// (ctl.late) or until ctl.open() (ctl.gate). ctl.observersIn says whether an
// answer was let through yet.
async function newPage(vp, mode) {
  const ctx = await browser.newContext(vp.opts);
  const sockets = [];
  await ctx.routeWebSocket(/.*/, (ws) => { sockets.push(ws); });
  await ctx.addInitScript(() => {
    try {
      if (sessionStorage.getItem('e2e-1946-init')) return;
      sessionStorage.setItem('e2e-1946-init', '1');
      localStorage.setItem('meshcore-time-window', '180');
    } catch (_) {}
  });
  const page = await ctx.newPage();
  let open;
  const gate = new Promise((r) => { open = r; });
  const ctl = {
    observersIn: false, listRequests: 0,
    open() { open(); },
    send(m) { assert(sockets.length, 'no app WebSocket'); sockets[sockets.length - 1].send(JSON.stringify(m)); },
  };
  if (mode === 'late') setTimeout(open, OBSERVERS_LATE_MS);
  page.__errors = [];
  page.on('pageerror', (e) => page.__errors.push(String(e)));
  await page.route((url) => url.pathname === '/api/observers' || url.pathname === '/api/packets', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/packets') { ctl.listRequests++; return route.continue(); }
    await gate;
    ctl.observersIn = true;
    try { await route.continue(); } catch (_) { /* the context closed first */ }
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
  const api = window._packetsTestAPI;
  const b = document.getElementById('pktPauseBtn');
  const m = document.querySelector('.mpa-pause-mirror');
  return {
    held: api && api._heldLiveCount ? api._heldLiveCount() : 'no hook',
    listeners: typeof wsListeners !== 'undefined' ? wsListeners.length : -1,
    loaded: document.getElementById('pktLeft') ? document.getElementById('pktLeft').dataset.loaded : null,
    rows: document.querySelectorAll('#pktBody tr[data-hash]').length,
    paused: b ? b.classList.contains('active') : null,
    button: b ? b.textContent.trim() : null,
    mirror: m ? m.textContent.trim() : null,
    route: location.hash,
  };
}

async function waitFor(page, pred, arg, label, timeout) {
  try { await page.waitForFunction(pred, arg, { timeout: timeout || 10000 }); }
  catch (e) { throw new Error(label + ': ' + JSON.stringify(await page.evaluate(stateNow))); }
}
const waitDrawn = (page, label) => waitFor(page, () => document.getElementById('pktLeft') && document.getElementById('pktLeft').dataset.loaded === 'true' &&
  document.querySelectorAll('#pktBody tr[data-hash]').length > 0 && !!document.getElementById('pktPauseBtn'), null, label || 'list drawn');
const waitHeld = (page, n, label) => waitFor(page, (k) => window._packetsTestAPI._heldLiveCount && window._packetsTestAPI._heldLiveCount() === k, n, label || ('held ' + n));
const isPaused = (page) => page.evaluate(() => document.getElementById('pktPauseBtn').classList.contains('active'));
const rowCount = (page, h) => page.evaluate((x) => document.querySelectorAll('#pktBody tr[data-hash="' + x + '"]').length, h);
const waitRow = (page, h, label) => waitFor(page, (x) => !!document.querySelector('#pktBody tr[data-hash="' + x + '"]'), h, label || ('row ' + h));
// The text the reader sees on the pause control: the real button, or on a
// phone the top-bar mirror that copies it.
const pauseText = (page, vp) => page.evaluate((sel) => document.querySelector(sel).textContent.trim(), vp.pause);
const waitPauseText = (page, vp, text, label) => waitFor(page, (a) => { const el = document.querySelector(a.sel); return !!el && el.textContent.trim() === a.text; }, { sel: vp.pause, text }, label);
// Frames the app has had a chance to handle (debounce + one frame).
const flush = (page) => page.evaluate(() => new Promise((r) => setTimeout(() => requestAnimationFrame(() => setTimeout(r, 0)), 300)));

// Document click listeners, as DevTools counts them.
async function docClickListeners(page) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { result } = await cdp.send('Runtime.evaluate', { expression: 'document' });
    const { listeners } = await cdp.send('DOMDebugger.getEventListeners', { objectId: result.objectId });
    return listeners.filter((l) => l.type === 'click').length;
  } finally { await cdp.detach(); }
}

let liveSeq = 0;
function livePacket() {
  liveSeq++;
  const now = new Date().toISOString();
  const hash = ('1946' + String(liveSeq).padStart(4, '0') + 'feedbeefcafe0000').slice(0, 16);
  return { type: 'packet', data: { packet: {
    id: 19460000 + liveSeq, hash, payload_type: 2, route_type: 1,
    timestamp: now, first_seen: now, latest: now,
    observer_id: 'obs1946', observer_name: 'E2E-1946', snr: 5, rssi: -90,
    raw_hex: '0a00' + hash, path_json: '[]', decoded_json: '{"type":"TXT_MSG"}', observation_count: 1,
  } } };
}
const hashOf = (f) => f.data.packet.hash;

(async () => {
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });

  for (const vp of [DESKTOP, PHONE]) {
    await test(vp.name + ' /api/observers 8 s late: one tap pauses at once, a second resumes', async () => {
      const { page, ctl } = await newPage(vp, 'late');
      await page.goto(BASE + '/#/packets', { waitUntil: 'load' });
      await waitDrawn(page);
      assert(!ctl.observersIn, 'the observers came in before the list was drawn');
      await tapOrClick(page, vp, vp.pause);
      await waitFor(page, () => document.getElementById('pktPauseBtn').classList.contains('active'), null, 'paused by one tap', 2000);
      if (vp === PHONE) {
        const m = await page.evaluate(() => { const e = document.querySelector('.mpa-pause-mirror'); return { icon: e.querySelector('use').getAttribute('href'), aria: e.getAttribute('aria-label') }; });
        assert(/#ph-play$/.test(m.icon) && m.aria === 'Resume live updates', 'the mirror does not show the pause ' + JSON.stringify(m));
      }
      await tapOrClick(page, vp, vp.pause);
      await waitFor(page, () => !document.getElementById('pktPauseBtn').classList.contains('active'), null, 'resumed by a second tap', 2000);
      assert(!ctl.observersIn, 'the observers came in before the taps were checked: the test proves nothing');
      assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
      await page.context().close();
    });

    await test(vp.name + ' paused during the first load: what is heard waits, the count is right, Resume shows each once', async () => {
      const { page, ctl } = await newPage(vp, 'gate');
      await page.goto(BASE + '/#/packets', { waitUntil: 'load' });
      await waitDrawn(page);
      await waitHeld(page, 0, 'holding while the observers load');
      await tapOrClick(page, vp, vp.pause);
      await waitFor(page, () => document.getElementById('pktPauseBtn').classList.contains('active'), null, 'paused before the observers', 2000);
      const a = livePacket(), b = livePacket();
      ctl.send(a); ctl.send(b);
      await waitHeld(page, 2, 'both held');
      // Held, not yet filtered: nothing drawn, and (as during a later load,
      // #1920) the count shows what already waits in the pause, none yet.
      assert(await pauseText(page, vp) === '', 'count while held ' + JSON.stringify(await pauseText(page, vp)));
      assert(await rowCount(page, hashOf(a)) === 0 && await rowCount(page, hashOf(b)) === 0, 'a held packet is drawn while paused');
      ctl.open();
      await waitHeld(page, null, 'the hold ends with the observers');
      await waitPauseText(page, vp, '2', 'the count 2 once the observers are in');
      assert(await isPaused(page), 'no longer paused');
      assert(await rowCount(page, hashOf(a)) === 0 && await rowCount(page, hashOf(b)) === 0, 'a packet is drawn before Resume');
      const c = livePacket();
      ctl.send(c);
      await waitPauseText(page, vp, '3', 'the count 3 after one more');
      await flush(page);
      assert(await rowCount(page, hashOf(c)) === 0, 'a packet heard after the observers is drawn while paused');
      await tapOrClick(page, vp, vp.pause);
      for (const f of [a, b, c]) await waitRow(page, hashOf(f), 'the packet on Resume');
      for (const f of [a, b, c]) assert(await rowCount(page, hashOf(f)) === 1, 'shown twice on Resume: ' + hashOf(f));
      assert(!(await isPaused(page)), 'still paused after Resume');
      assert(await pauseText(page, vp) === '', 'a count after Resume ' + JSON.stringify(await pauseText(page, vp)));
      assert(ctl.listRequests === 1, 'list requests ' + ctl.listRequests);
      assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
      await page.context().close();
    });

    await test(vp.name + ' leaving and re-entering three times during the wait: one tap is one toggle, no listener left', async () => {
      const { page, ctl } = await newPage(vp, 'gate');
      await page.goto(BASE + '/#/tools', { waitUntil: 'load' });
      await waitFor(page, () => typeof wsListeners !== 'undefined' && !document.getElementById('pktLeft'), null, 'tools');
      const baseWs = await page.evaluate(() => wsListeners.length);
      await page.evaluate(() => { location.hash = '#/packets'; });
      await waitDrawn(page, 'first visit');
      for (let i = 0; i < 3; i++) {
        await page.evaluate(() => { location.hash = '#/tools'; });
        await waitFor(page, () => !document.getElementById('pktLeft'), null, 'left Packets ' + i);
        await page.evaluate(() => { location.hash = '#/packets'; });
        await waitDrawn(page, 'back on Packets ' + i);
      }
      assert(!ctl.observersIn, 'the observers came in during the cycles');
      const midClicks = await docClickListeners(page);
      assert(await page.evaluate(() => wsListeners.length) === baseWs + 1, 'WS handlers during the wait ' + JSON.stringify(await page.evaluate(stateNow)));
      await tapOrClick(page, vp, vp.pause);
      await flush(page);
      assert(await isPaused(page), 'one tap during the wait is not one toggle ' + JSON.stringify(await page.evaluate(stateNow)));
      await tapOrClick(page, vp, vp.pause);
      await flush(page);
      assert(!(await isPaused(page)), 'the second tap is not one toggle');
      // The four inits run on; the three stale ones must add nothing.
      const settled = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/observers');
      ctl.open();
      await settled;
      await waitHeld(page, null, 'the hold ends');
      await flush(page);
      const afterClicks = await docClickListeners(page);
      assert(await page.evaluate(() => wsListeners.length) === baseWs + 1, 'WS handlers after the observers ' + JSON.stringify(await page.evaluate(stateNow)));
      await tapOrClick(page, vp, vp.pause);
      await flush(page);
      assert(await isPaused(page), 'one tap after the observers is not one toggle');
      await tapOrClick(page, vp, vp.pause);
      await flush(page);
      assert(!(await isPaused(page)), 'the second tap after the observers is not one toggle');
      // A clean visit (the observers are cached now) is the reference, on
      // the page and after leaving it. (The first visit adds one lasting
      // document listener of region-filter.js, so the count from before any
      // visit is no reference for after one.)
      await page.evaluate(() => { location.hash = '#/tools'; });
      await waitFor(page, () => !document.getElementById('pktLeft'), null, 'left Packets');
      const leftClicks = await docClickListeners(page);
      assert(await page.evaluate(() => wsListeners.length) === baseWs, 'a WS handler is left after leaving');
      await page.evaluate(() => { location.hash = '#/packets'; });
      await waitDrawn(page, 'a clean visit');
      await waitHeld(page, null, 'the clean visit loaded');
      const cleanClicks = await docClickListeners(page);
      assert(midClicks === cleanClicks, 'document click listeners during the wait ' + midClicks + ', after a clean visit ' + cleanClicks);
      assert(afterClicks === cleanClicks, 'document click listeners after the stale inits ' + afterClicks + ', after a clean visit ' + cleanClicks);
      await page.evaluate(() => { location.hash = '#/tools'; });
      await waitFor(page, () => !document.getElementById('pktLeft'), null, 'left the clean visit');
      const cleanLeftClicks = await docClickListeners(page);
      assert(leftClicks === cleanLeftClicks, 'document click listeners after leaving ' + leftClicks + ', after leaving a clean visit ' + cleanLeftClicks);
      assert(cleanClicks > cleanLeftClicks, 'leaving takes no click listener off: ' + cleanClicks + ' -> ' + cleanLeftClicks);
      assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
      await page.context().close();
    });
  }

  await test('1280x800 /api/observers 8 s late: Refresh asks for the list again, BYOP opens', async () => {
    const vp = DESKTOP;
    const { page, ctl } = await newPage(vp, 'late');
    await page.goto(BASE + '/#/packets', { waitUntil: 'load' });
    await waitDrawn(page);
    const before = ctl.listRequests;
    await tapOrClick(page, vp, '[data-action="pkt-refresh"]');
    const asked = Date.now();
    while (ctl.listRequests === before && Date.now() - asked < 2000) await page.waitForTimeout(50);
    assert(ctl.listRequests === before + 1, 'Refresh: list requests ' + before + ' -> ' + ctl.listRequests);
    await waitDrawn(page, 'the refreshed list');
    await tapOrClick(page, vp, '[data-action="pkt-byop"]');
    await waitFor(page, () => !!document.querySelector('.byop-overlay'), null, 'BYOP open', 2000);
    assert(!ctl.observersIn, 'the observers came in before the checks: the test proves nothing');
    assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
    await page.context().close();
  });

  await test('1280x800 a link to one packet with /api/observers 8 s late: pause works', async () => {
    const vp = DESKTOP;
    const list = await (await fetch(BASE + '/api/packets?limit=1&groupByHash=true')).json();
    const H = list.packets && list.packets[0] && list.packets[0].hash;
    assert(H, 'no packet in the server');
    const { page, ctl } = await newPage(vp, 'late');
    await page.goto(BASE + '/#/packets/' + H, { waitUntil: 'load' });
    await waitDrawn(page);
    await tapOrClick(page, vp, vp.pause);
    await waitFor(page, () => document.getElementById('pktPauseBtn').classList.contains('active'), null, 'paused by one tap', 2000);
    assert(!ctl.observersIn, 'the observers came in before the tap was checked: the test proves nothing');
    assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
    await page.context().close();
  });

  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
