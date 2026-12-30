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
 *     for that load's answer and then shows once;
 *   - the observers (/api/observers, gated) come after a later load
 *     started: init does not end that load's hold;
 *   - an older load that fails while a newer one is out: still holding, no
 *     failure line;
 *   - a packet whose hop names come only after the load is in: compared
 *     with that answer, counted once;
 *   - the answer's own frame still in debouncedOnWS's 250 ms timer at the
 *     hand-over (first load and a later one): counted once (#1919 F1);
 *   - a second observer's frame in that timer is compared with the answer
 *     as drawn, not with the row a held frame moved on since;
 *   - the region filter on frames held during init (#1919 F4).
 * At 1280x800 only (the real pause button; a phone's is a mirror, below):
 *   - paused with no load since: Resume merges an older frame from a second
 *     observer; with a load in the middle, a frame from before it is
 *     compared, one from after is merged;
 *   - a second Pause/Resume replays nothing;
 *   - paused during a later load: the held packet goes to the pause count;
 *     Resume shows it once;
 *   - pause, leave, come back: the button shows the paused state (play
 *     icon, "Resume live updates" as title and label, active), and
 *     updates stay paused; Resume shows the pause icon again.
 * At 375x560 and 360x640 (touch, real taps, cold from Home):
 *   - the pause button in the top bar (a mirror, mobile-page-actions.js)
 *     shows the real one's state: play icon, "Resume live updates" as title
 *     and label and the count while paused; after leaving and coming back
 *     the paused state; Resume shows the pause icon again. 48 px targets,
 *     no sideways scroll; the Filters mirror says ▴ while the sheet is open.
 * Also, a failed later load keeps a held late frame of a listed row from a
 * second observer, and in flat mode the answer's `observations` decide.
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
const PHONE2 = { name: '360x640', opts: { viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 } };
const MARK = 'ee1920ee1920ee19'; // a row only the older (stale) answer has

let browser;

// ctl.gateList(opts) queues a gate: the next list request waits for it.
// opts.fail: answer 500; opts.mark: add the MARK row to the real answer;
// opts.add: a live frame whose packet the answer has too (as a grouped row);
// opts.addFlat: the same as a flat row, with its `observations` (needs the
// frame's observation_id).
// region: the region filter's stored selection (a list of IATA codes).
async function newPage(vp, region) {
  const ctx = await browser.newContext(vp.opts);
  const sockets = [];
  await ctx.routeWebSocket(/.*/, (ws) => { sockets.push(ws); });
  await ctx.addInitScript((reg) => {
    try {
      if (sessionStorage.getItem('e2e-1920-init')) return;
      sessionStorage.setItem('e2e-1920-init', '1');
      localStorage.setItem('meshcore-time-window', '180');
      if (reg) localStorage.setItem('meshcore-region-filter', JSON.stringify(reg));
    } catch (_) {}
  }, region || null);
  const page = await ctx.newPage();
  const queued = [];
  const ctl = {
    listRequests: 0,
    // gateIata(): /api/iata-coords (asked only by the hop catalogue) waits.
    gateIata() { let open; ctl.iata = new Promise((k) => { open = k; }); return open; },
    // gateObservers(): /api/observers waits (init's hold lasts until it is in).
    gateObservers() { let open; ctl.observers = new Promise((k) => { open = k; }); return open; },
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
  await page.route((url) => url.pathname === '/api/observers', async (route) => {
    if (ctl.observers) await ctl.observers;
    return route.continue();
  });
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
    if (g.addFlat) {
      const a = g.addFlat.data.packet;
      body.packets.unshift(Object.assign({}, a, { count: 1, observation_count: 1, observer_count: 1, latest: a.timestamp,
        observations: [{ id: a.observation_id, observer_id: a.observer_id, observer_name: a.observer_name, timestamp: a.timestamp, snr: a.snr, rssi: a.rssi, path_json: '[]' }] }));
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
  if (vp.opts.hasTouch) await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2);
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
// With opts.observers the observers stay gated: it returns once the rows
// are drawn and init still holds.
async function opened(vp, before, opts) {
  const o = opts || {};
  const p = await newPage(vp, o.region);
  if (before) before(p.ctl);
  await p.page.goto(BASE + '/#/packets', { waitUntil: 'load' });
  if (!o.observers) await waitLoaded(p.page, 'first load');
  else await waitHeld(p.page, 0, 'init holds while the observers are out');
  await waitFor(p.page, () => document.querySelectorAll('#pktBody tr[data-hash]').length > 0, null, 'first rows');
  return p;
}
// Counts the WS frames the page has received (a listener of its own), so a
// test can act while a frame still waits in debouncedOnWS's 250 ms timer.
const countFrames = (page) => page.evaluate(() => { window.__e2eFrames = 0; onWS(() => { window.__e2eFrames++; }); });
const waitFrames = (page, n) => waitFor(page, (k) => window.__e2eFrames >= k, n, 'frames received ' + n);
const obsCount = async (page, h) => { const r = await page.evaluate((x) => window._packetsTestAPI._packetRow(x), h); return r ? r.observation_count : null; };
// A live packet drawn after the others: everything sent before it is through.
async function settle(page, ctl, extra) { const z = livePacket(extra); ctl.send(z); await waitRow(page, hashOf(z), 'the settle packet'); }
// A frame of a row the list shows, heard by another observer `ageMs` before
// the row's newest reception (late frames from a second observer are normal).
async function siblingOf(page, h, ageMs, observer) {
  const row = await page.evaluate((x) => window._packetsTestAPI._packetRow(x), h);
  assert(row && row.latest, 'no row ' + h);
  liveSeq++;
  const t = new Date(Date.parse(row.latest) - ageMs).toISOString();
  return { row, frame: { type: 'packet', data: { packet: {
    id: 19210000 + liveSeq, hash: h, payload_type: row.payload_type, route_type: row.route_type,
    timestamp: t, first_seen: row.first_seen, observer_id: observer || 'obs1920b', observer_name: 'E2E-1920b', snr: 4, rssi: -95,
    raw_hex: row.raw_hex, path_json: '[]', decoded_json: row.decoded_json,
  } } } };
}
// A row of the list that is no live test packet, in the top 20.
const listedHash = (page) => page.evaluate(() => window._packetsTestAPI._packetHashes().slice(0, 20).find((h) => h && !/^1920/.test(h)));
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

    // The answer counts nothing on a failed load, so a frame held during it
    // is not "counted by the answer": a late frame of a listed row from a
    // second observer (older than the row's newest reception) is merged.
    await test(vp.name + ' a later load that fails: a held late frame of a listed row from a second observer is merged, not dropped', async () => {
      const { page, ctl } = await opened(vp);
      const h = await listedHash(page);
      assert(h, 'no listed row');
      const before = await obsCount(page, h);
      const { frame } = await siblingOf(page, h, 1000);
      const g = ctl.gateList({ fail: true });
      await setWindow(page, vp, 60);
      await g.asked;
      ctl.send(frame);
      await waitHeld(page, 1);
      g.open();
      await waitLoaded(page, 'after the failure');
      await settle(page, ctl);
      const s = await page.evaluate(stateNow);
      assert(s.kind === 'failed', 'the load did not fail: ' + JSON.stringify(s));
      const after = await obsCount(page, h);
      assert(after === before + 1, 'the held frame was ' + (after === before ? 'dropped' : 'counted wrong') + ': observations ' + before + ' -> ' + after);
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


  for (const vp of [DESKTOP, PHONE]) {
    // F2: init's release must not end the hold of a later load.
    await test(vp.name + ' the observers come after a later load started: the hold lasts until that load is in', async () => {
      let openObs;
      const { page, ctl } = await opened(vp, (c) => { openObs = c.gateObservers(); }, { observers: true });
      const g = ctl.gateList();
      await setWindow(page, vp, 60);
      await g.asked;
      const obsIn = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/observers');
      openObs();
      await obsIn;
      const p = livePacket();
      ctl.send(p);
      await waitHeld(page, 1, 'held while the later load is out');
      g.open();
      await waitRow(page, hashOf(p), 'the held packet after the later answer');
      await waitLoaded(page, 'after the later answer');
      assert(await rowCount(page, hashOf(p)) === 1, 'shown twice');
      assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
      await page.context().close();
    });

    // F3a: a stale load that fails neither ends the hold nor draws a line.
    await test(vp.name + ' an older load that fails while a newer one is out: still holding, no failure line', async () => {
      const { page, ctl } = await opened(vp);
      const older = ctl.gateList({ fail: true });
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
      const failed = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/packets');
      older.open();
      await failed;
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0))));
      const s = await page.evaluate(stateNow);
      assert(s.held === 2 && s.kind !== 'failed', 'the stale failure ended the hold or drew its line: ' + JSON.stringify(s));
      assert(await rowCount(page, hashOf(a)) === 0, 'a held packet shows before the newer answer');
      newer.open();
      await waitRow(page, hashOf(b), 'held packets after the newer answer');
      await waitLoaded(page, 'after the newer answer');
      const after = await page.evaluate(stateNow);
      assert(after.kind !== 'failed', 'a failure line after the newer answer: ' + JSON.stringify(after));
      assert(await rowCount(page, hashOf(a)) === 1 && await rowCount(page, hashOf(b)) === 1, 'a held packet lost or twice');
      assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
      await page.context().close();
    });

    // F4: a batch still resolving its hop names when the load's release has
    // already run is compared with that answer.
    await test(vp.name + ' a packet whose hop names come after the later load is in: compared with that answer, counted once', async () => {
      let openIata;
      const { page, ctl } = await opened(vp, (c) => { openIata = c.gateIata(); });
      const p = livePacket({ path_json: '["AB12","CD34"]' });
      ctl.send(p);
      await waitFor(page, () => window._packetsTestAPI._liveResolving() === 1, null, 'the packet waits for its hop names');
      const g = ctl.gateList({ add: p });
      await setWindow(page, vp, 60);
      await g.asked;
      g.open();
      await waitLoaded(page, 'the answer is in, the names are not');
      assert(await page.evaluate(() => window._packetsTestAPI._liveResolving()) === 1, 'the names came too early for this case');
      openIata();
      await waitFor(page, () => window._packetsTestAPI._liveResolving() === 0, null, 'the names are in');
      await settle(page, ctl);
      assert(await rowCount(page, hashOf(p)) === 1, 'shown twice');
      assert(await obsCount(page, hashOf(p)) === 1, 'counted twice: ' + await obsCount(page, hashOf(p)));
      assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
      await page.context().close();
    });

    // #1919 finding 1, first load: a frame still in debouncedOnWS's timer
    // when init lets go is compared with the answer.
    await test(vp.name + ' first load: the answer\'s own frame, still in the 250 ms timer at the hand-over, counts once', async () => {
      const f = livePacket();
      let openObs;
      const { page, ctl } = await opened(vp, (c) => { c.gateList({ add: f }).open(); openObs = c.gateObservers(); }, { observers: true });
      assert(await obsCount(page, hashOf(f)) === 1, 'the answer has the packet');
      await countFrames(page);
      ctl.send(f);
      await waitFrames(page, 1);
      openObs();
      await waitLoaded(page, 'init let go');
      await settle(page, ctl);
      assert(await rowCount(page, hashOf(f)) === 1, 'shown twice');
      assert(await obsCount(page, hashOf(f)) === 1, 'counted twice: ' + await obsCount(page, hashOf(f)));
      assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
      await page.context().close();
    });

    // #1919 finding 1, a later load.
    await test(vp.name + ' later load: the answer\'s own frame, still in the 250 ms timer at the hand-over, counts once', async () => {
      const { page, ctl } = await opened(vp);
      const f = livePacket();
      const g = ctl.gateList({ add: f });
      await setWindow(page, vp, 60);
      await g.asked;
      await countFrames(page);
      ctl.send(f);
      await waitFrames(page, 1);
      g.open();
      await waitLoaded(page, 'after the answer');
      await settle(page, ctl);
      assert(await rowCount(page, hashOf(f)) === 1, 'shown twice');
      assert(await obsCount(page, hashOf(f)) === 1, 'counted twice: ' + await obsCount(page, hashOf(f)));
      assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
      await page.context().close();
    });

    // Compared with the answer as drawn, not with the row a held frame of
    // the same packet moved on since.
    await test(vp.name + ' later load: a second observer\'s frame in the timer is not taken as counted after a held one moved the row on', async () => {
      const { page, ctl } = await opened(vp);
      const t0 = Date.now() - 10000;
      const f0 = livePacket({ timestamp: new Date(t0).toISOString(), first_seen: new Date(t0).toISOString() });
      const at = (ms, obs) => ({ type: 'packet', data: { packet: Object.assign({}, f0.data.packet, {
        id: f0.data.packet.id + ms, observer_id: obs, timestamp: new Date(t0 + ms).toISOString() }) } });
      const g = ctl.gateList({ add: f0 });
      await setWindow(page, vp, 60);
      await g.asked;
      ctl.send(at(2000, 'obs1920x'));
      await waitHeld(page, 1);
      await countFrames(page);
      ctl.send(at(1000, 'obs1920y'));
      await waitFrames(page, 1);
      g.open();
      await waitLoaded(page, 'after the answer');
      await settle(page, ctl);
      assert(await obsCount(page, hashOf(f0)) === 3, 'observations ' + await obsCount(page, hashOf(f0)) + ', want 3 (the answer\'s + 2 live)');
      assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
      await page.context().close();
    });

    // Flat mode (Group by Hash off): init is always grouped, so this is the
    // only way the flat branch of the comparison is reached on a page. The
    // answer keeps its rows' `observations`: the answer's own frame is found
    // there by observation id, a late frame from a second observer (older
    // than the row's newest reception, not in the answer) is not.
    await test(vp.name + ' flat mode, a later load: the answer\'s own frame shows once, a late frame from a second observer is kept', async () => {
      const { page, ctl } = await opened(vp);
      if (vp === PHONE && !(await page.isVisible('#fGroup'))) await tapOrClick(page, vp, '.filter-toggle-btn-mirror');
      await tapOrClick(page, vp, '#fGroup');
      await waitFor(page, () => !document.getElementById('fGroup').classList.contains('active'), null, 'flat mode');
      await waitLoaded(page, 'flat first list');
      const t0 = Date.now() - 10000;
      const own = livePacket({ timestamp: new Date(t0).toISOString(), first_seen: new Date(t0).toISOString(), observation_id: 777001 });
      const late = { type: 'packet', data: { packet: Object.assign({}, own.data.packet, {
        id: own.data.packet.id + 1, observation_id: 777002, observer_id: 'obs1920y', observer_name: 'E2E-1920y', timestamp: new Date(t0 - 1000).toISOString() }) } };
      const g = ctl.gateList({ addFlat: own });
      await setWindow(page, vp, 60);
      await g.asked;
      ctl.send(own);
      ctl.send(late);
      await waitHeld(page, 2);
      g.open();
      await waitLoaded(page, 'after the flat answer');
      await settle(page, ctl);
      const n = await rowCount(page, hashOf(own));
      assert(n === 2, 'flat rows of the packet: ' + n + ' (want 2: the answer\'s observation and the late frame)');
      assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
      await page.context().close();
    });

    // #1919 finding 4: the region filter on held frames (the reason the
    // first hold lasts until the observers are in).
    await test(vp.name + ' region filter: of the frames held during init, the region\'s shows, another region\'s does not', async () => {
      const list = await (await fetch(BASE + '/api/observers')).json();
      const obs = list.observers || list;
      const inR = obs.find((o) => o.iata === 'SJC');
      const outR = obs.find((o) => o.iata && o.iata !== 'SJC');
      assert(inR && outR, 'the fixture needs an SJC observer and another region\'s');
      // The region's packet is in the answer too: still counted once, after
      // the live path adds its observer's region to it.
      const pin = livePacket({ observer_id: inR.id, observer_name: inR.name });
      const pout = livePacket({ observer_id: outR.id, observer_name: outR.name });
      let openObs;
      const { page, ctl } = await opened(vp, (c) => { c.gateList({ add: pin }).open(); openObs = c.gateObservers(); }, { observers: true, region: ['SJC'] });
      ctl.send(pout); ctl.send(pin);
      await waitHeld(page, 2);
      openObs();
      await waitLoaded(page, 'init let go');
      await settle(page, ctl, { observer_id: inR.id, observer_name: inR.name });
      assert(await rowCount(page, hashOf(pin)) === 1, 'the region\'s held packet is not shown once');
      assert(await obsCount(page, hashOf(pin)) === 1, 'the region\'s held packet counted twice: ' + await obsCount(page, hashOf(pin)));
      assert(await rowCount(page, hashOf(pout)) === 0, 'another region\'s held packet shows');
      assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
      await page.context().close();
    });
  }

  // F1: Resume compares a waiting frame with the list only when a list load
  // was drawn after it arrived.
  await test('1280x800 paused, no load since: Resume merges an older frame from a second observer', async () => {
    const vp = DESKTOP;
    const { page, ctl } = await opened(vp);
    const h = await listedHash(page);
    const { row, frame } = await siblingOf(page, h, 1000);
    await tapOrClick(page, vp, '#pktPauseBtn');
    await waitFor(page, () => document.getElementById('pktPauseBtn').classList.contains('active'), null, 'paused');
    ctl.send(frame);
    await waitFor(page, () => /\b1\b/.test(document.getElementById('pktPauseBtn').textContent), null, 'pause count 1');
    await tapOrClick(page, vp, '#pktPauseBtn');
    await settle(page, ctl);
    assert(await obsCount(page, h) === row.observation_count + 1, 'the waiting frame was dropped: ' + await obsCount(page, h) + ' after ' + row.observation_count);
    assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
    await page.context().close();
  });

  await test('1280x800 paused, a load lands in the middle: a frame from before it is compared, one from after is merged', async () => {
    const vp = DESKTOP;
    const { page, ctl } = await opened(vp);
    await tapOrClick(page, vp, '#pktPauseBtn');
    await waitFor(page, () => document.getElementById('pktPauseBtn').classList.contains('active'), null, 'paused');
    const waited = livePacket();
    ctl.send(waited);
    await waitFor(page, () => /\b1\b/.test(document.getElementById('pktPauseBtn').textContent), null, 'pause count 1');
    const g = ctl.gateList({ add: waited });
    await setWindow(page, vp, 60);
    await g.asked;
    g.open();
    await waitLoaded(page, 'after the answer');
    const h = await listedHash(page);
    const { row, frame } = await siblingOf(page, h, 1000);
    ctl.send(frame);
    await waitFor(page, () => /\b2\b/.test(document.getElementById('pktPauseBtn').textContent), null, 'pause count 2');
    await tapOrClick(page, vp, '#pktPauseBtn');
    await settle(page, ctl);
    assert(await obsCount(page, hashOf(waited)) === 1, 'Resume counted a packet the answer has again: ' + await obsCount(page, hashOf(waited)));
    assert(await obsCount(page, h) === row.observation_count + 1, 'a frame heard after the load was dropped: ' + await obsCount(page, h) + ' after ' + row.observation_count);
    assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
    await page.context().close();
  });

  // F3b: Resume empties what waited, so a second Pause/Resume replays nothing.
  await test('1280x800 a second Pause and Resume: nothing waits from the first, nothing is counted again', async () => {
    const vp = DESKTOP;
    const { page, ctl } = await opened(vp);
    const btnText = () => page.evaluate(() => document.getElementById('pktPauseBtn').textContent.trim());
    await tapOrClick(page, vp, '#pktPauseBtn');
    await waitFor(page, () => document.getElementById('pktPauseBtn').classList.contains('active'), null, 'paused');
    const p = livePacket();
    ctl.send(p);
    await waitFor(page, () => /\b1\b/.test(document.getElementById('pktPauseBtn').textContent), null, 'pause count 1');
    await tapOrClick(page, vp, '#pktPauseBtn');
    await waitRow(page, hashOf(p), 'the packet on Resume');
    await tapOrClick(page, vp, '#pktPauseBtn');
    await waitFor(page, () => document.getElementById('pktPauseBtn').classList.contains('active'), null, 'paused again');
    assert(await btnText() === '', 'the second pause counts what the first waited for: ' + JSON.stringify(await btnText()));
    await tapOrClick(page, vp, '#pktPauseBtn');
    await waitFor(page, () => !document.getElementById('pktPauseBtn').classList.contains('active'), null, 'resumed again');
    await settle(page, ctl);
    assert(await obsCount(page, hashOf(p)) === 1, 'the second Resume replayed the packet: ' + await obsCount(page, hashOf(p)));
    assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
    await page.context().close();
  });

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

  // A phone shows the pause (and Filters) buttons as mirrors in the top bar
  // (mobile-page-actions.js, #1461). They show what the real buttons show.
  // A cold walk with real taps: Home, Packets, pause, leave, come back.
  for (const vp of [PHONE, PHONE2]) {
    await test(vp.name + ' phone top-bar buttons: pause, leave, come back shows the paused state; Resume; Filters follows', async () => {
      const p = await newPage(vp);
      const { page, ctl } = p;
      await page.goto(BASE + '/#/home', { waitUntil: 'load' });
      await tapOrClick(page, vp, '[data-bottom-nav-tab="packets"]');
      await waitLoaded(page, 'Packets from Home');
      const mirror = () => page.evaluate(() => {
        const m = document.querySelector('.mpa-pause-mirror');
        const u = m && m.querySelector('use');
        return m ? { icon: u ? u.getAttribute('href') : null, title: m.title, aria: m.getAttribute('aria-label'), text: m.textContent.trim() } : null;
      });
      const noSideways = async (label) => {
        const w = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth, body: document.body.scrollWidth, win: window.innerWidth }));
        assert(w.doc <= w.win && w.body <= w.win, label + ': sideways scroll ' + JSON.stringify(w));
      };
      await waitFor(page, () => { const m = document.querySelector('.mpa-pause-mirror'); return !!m && !!m.querySelector('use'); }, null, 'the pause mirror with its icon');
      let m = await mirror();
      assert(/#ph-pause$/.test(m.icon) && m.title === 'Pause live updates' && m.aria === 'Pause live updates' && m.text === '', 'at the start ' + JSON.stringify(m));
      const box = await (await page.$('.mpa-pause-mirror')).boundingBox();
      assert(box.width >= 47.9 && box.height >= 47.9, 'the pause mirror is ' + box.width + 'x' + box.height + ', under 48');
      const fbox = await (await page.$('.filter-toggle-btn-mirror')).boundingBox();
      assert(fbox.height >= 47.9, 'the Filters mirror is ' + fbox.height + ' high, under 48');
      await noSideways('at the start');

      await tapOrClick(page, vp, '.mpa-pause-mirror');
      await waitFor(page, () => document.getElementById('pktPauseBtn').classList.contains('active'), null, 'paused');
      m = await mirror();
      assert(/#ph-play$/.test(m.icon) && m.title === 'Resume live updates' && m.aria === 'Resume live updates', 'paused: the mirror shows ' + JSON.stringify(m));
      ctl.send(livePacket());
      await waitFor(page, () => /\b1\b/.test(document.querySelector('.mpa-pause-mirror').textContent), null, 'the count in the mirror');
      await noSideways('paused with a count');

      await tapOrClick(page, vp, '[data-bottom-nav-tab="home"]');
      await waitFor(page, () => !document.getElementById('pktLeft'), null, 'left Packets');
      await tapOrClick(page, vp, '[data-bottom-nav-tab="packets"]');
      await waitLoaded(page, 'back on Packets');
      await waitFor(page, () => { const m = document.querySelector('.mpa-pause-mirror'); return !!m && !!m.querySelector('use'); }, null, 'the mirror after coming back');
      m = await mirror();
      assert(/#ph-play$/.test(m.icon) && m.title === 'Resume live updates' && m.aria === 'Resume live updates' && m.text === '', 'back on Packets: the mirror shows ' + JSON.stringify(m));
      const q = livePacket();
      ctl.send(q);
      await waitFor(page, () => /\b1\b/.test(document.querySelector('.mpa-pause-mirror').textContent), null, 'still paused: the count');
      assert(await rowCount(page, hashOf(q)) === 0, 'updates run after coming back');
      await noSideways('back, paused');

      await tapOrClick(page, vp, '.mpa-pause-mirror');
      await waitRow(page, hashOf(q), 'the packet on Resume');
      m = await mirror();
      assert(/#ph-pause$/.test(m.icon) && m.title === 'Pause live updates' && m.aria === 'Pause live updates' && m.text === '', 'resumed: the mirror shows ' + JSON.stringify(m));

      // The Filters mirror says ▴ while the sheet is open.
      await tapOrClick(page, vp, '.filter-toggle-btn-mirror');
      await waitFor(page, () => /▴/.test(document.querySelector('.filter-toggle-btn-mirror').textContent), null, 'Filters open');
      await noSideways('Filters open');
      await tapOrClick(page, vp, '.filter-toggle-btn-mirror');
      await waitFor(page, () => /▾/.test(document.querySelector('.filter-toggle-btn-mirror').textContent), null, 'Filters closed');
      assert(page.__errors.length === 0, 'page errors: ' + page.__errors[0]);
      await page.context().close();
    });
  }

  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
