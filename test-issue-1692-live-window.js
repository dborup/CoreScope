/**
 * #1692: /api/packets selects since/until by a packet's first time heard,
 * from memory and from SQLite alike. The Packets page's live filter keeps a
 * WebSocket row by the same rule, so a packet first heard before the window
 * and heard again inside it does not pop in live and vanish on reload.
 *
 * Runs the real packets.js in a vm sandbox and checks liveInWindow, the
 * predicate the WebSocket handler applies.
 *
 * Usage: node test-issue-1692-live-window.js
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

function loadApi() {
  const ctx = {
    window: { addEventListener() {}, removeEventListener() {}, dispatchEvent() {}, innerWidth: 1200, PacketFilter: null },
    document: {
      readyState: 'complete',
      createElement: (tag) => ({ tagName: tag.toUpperCase(), style: {}, appendChild() {}, setAttribute() {},
        addEventListener() {}, querySelectorAll: () => [], querySelector: () => null,
        classList: { add() {}, remove() {}, contains: () => false } }),
      head: { appendChild() {} }, getElementById: () => null, addEventListener() {}, removeEventListener() {},
      querySelectorAll: () => [], querySelector: () => null, body: { appendChild() {} },
    },
    console, Date, Infinity, Math, Array, Object, String, Number, JSON, RegExp, Error, TypeError, RangeError,
    parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent,
    setTimeout() {}, clearTimeout() {}, setInterval() {}, clearInterval() {},
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    performance: { now: () => Date.now() },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { hash: '' }, history: { replaceState() {} }, CustomEvent: class CustomEvent {},
    Map, Set, Promise, URLSearchParams,
    addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    registerPage() {},
  };
  vm.createContext(ctx);
  const load = (file) => {
    vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });
    for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
  };
  for (const f of ['payload-labels', 'roles', 'app', 'packet-helpers']) load(`public/${f}.js`);
  vm.runInContext(`window.HopDisplay = { renderHop: function (h) { return h; }, _showFromBtn: function () {} };`, ctx);
  load('public/packets.js');
  return ctx._packetsTestAPI;
}

const api = loadApi();
const NOW = Date.parse('2026-12-25T12:00:00.000Z');
const WINDOW = 15; // minutes: the cutoff is 11:45:00.000Z
// A live row as the server broadcasts it (cmd/server/store.go): timestamp
// is the transmission's first time heard; latest, if a row carries it, is
// the newest reception.
const row = (firstSeen, latest) => ({ hash: 'h', first_seen: firstSeen, timestamp: firstSeen, latest });

console.log('\n=== #1692: live window keeps packets first heard in it ===');
test('liveInWindow is exposed for tests', () => {
  assert.strictEqual(typeof api.liveInWindow, 'function');
});
test('first heard before the window, heard again inside it: dropped', () => {
  assert.strictEqual(api.liveInWindow(row('2026-12-25T11:44:59Z', '2026-12-25T11:59:00.000Z'), WINDOW, NOW), false);
});
test('first heard inside the window: kept', () => {
  assert.strictEqual(api.liveInWindow(row('2026-12-25T11:45:01Z', '2026-12-25T11:45:01.000Z'), WINDOW, NOW), true);
});
test('first heard exactly at the cutoff: dropped, as since= excludes it', () => {
  assert.strictEqual(api.liveInWindow(row('2026-12-25T11:45:00.000Z'), WINDOW, NOW), false);
});
test('whole-second first_seen in the cutoff second sorts after it, as on the server', () => {
  // "…:00Z" > "…:00.000Z" as strings; the server compares the same way.
  assert.strictEqual(api.liveInWindow(row('2026-12-25T11:45:00Z'), WINDOW, NOW), true);
});
test('no first_seen: timestamp decides', () => {
  assert.strictEqual(api.liveInWindow({ timestamp: '2026-12-25T11:40:00Z' }, WINDOW, NOW), false);
  assert.strictEqual(api.liveInWindow({ timestamp: '2026-12-25T11:50:00Z' }, WINDOW, NOW), true);
});
test('no time at all: kept (nothing to judge by)', () => {
  assert.strictEqual(api.liveInWindow({ hash: 'h' }, WINDOW, NOW), true);
});
test('no window (all time): kept', () => {
  assert.strictEqual(api.liveInWindow(row('2020-01-01T00:00:00Z'), 0, NOW), true);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
