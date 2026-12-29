#!/usr/bin/env node
/* #1913 — live packets heard while the Packets page's first loads are in
 * flight are held, then merged once the list and the observers are in.
 * Two pure functions in the REAL public/packets.js (loaded into a vm context):
 *
 *   holdLiveFrames(held, msgs, max) -> held
 *     keeps the packet frames of a WS batch, at most `max`, the newest;
 *   dropLiveInAnswer(msgs, index) -> msgs
 *     drops the held frames the first list answer already counts, so no
 *     packet shows twice (index: hash -> the answer's row).
 *
 * The page side (the handler registered before the loads, filters, pause,
 * leaving while loading) is covered by test-issue-1913-packets-held-live-e2e.js.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const vm = require('vm');

function loadPackets() {
  const noop = () => {};
  const el = () => ({
    id: '', textContent: '', innerHTML: '', className: '', style: {},
    appendChild: noop, setAttribute: noop, addEventListener: noop,
    querySelectorAll: () => [], querySelector: () => null,
    classList: { add: noop, remove: noop, contains: () => false },
  });
  const store = {};
  const ctx = {
    console, Date, Math, JSON, Object, Array, String, Number, RegExp, Error, TypeError, RangeError,
    Map, Set, Promise, URLSearchParams, Infinity,
    parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent,
    setTimeout: noop, clearTimeout: noop, setInterval: noop, clearInterval: noop,
    requestAnimationFrame: noop,
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    performance: { now: () => Date.now() },
    localStorage: { getItem: k => store[k] || null, setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; } },
    location: { hash: '' },
    history: { replaceState: noop },
    CustomEvent: class CustomEvent {},
    addEventListener: noop, removeEventListener: noop, dispatchEvent: noop,
    registerPage: noop,
    document: {
      readyState: 'complete', createElement: el, head: { appendChild: noop }, body: { appendChild: noop },
      getElementById: () => null, addEventListener: noop, removeEventListener: noop,
      querySelectorAll: () => [], querySelector: () => null,
    },
  };
  ctx.window = { addEventListener: noop, removeEventListener: noop, dispatchEvent: noop, innerWidth: 1200 };
  vm.createContext(ctx);
  for (const file of ['public/payload-labels.js', 'public/roles.js', 'public/app.js', 'public/packet-helpers.js']) {
    vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });
    Object.assign(ctx, ctx.window);
  }
  vm.runInContext('window.HopDisplay = { renderHop: function (h) { return h; }, _showFromBtn: function () {} };', ctx);
  vm.runInContext(fs.readFileSync('public/packets.js', 'utf8'), ctx, { filename: 'public/packets.js' });
  Object.assign(ctx, ctx.window);
  assert.ok(ctx._packetsTestAPI, '_packetsTestAPI not exposed');
  return ctx._packetsTestAPI;
}

const api = loadPackets();
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

function frame(hash, extra) {
  return { type: 'packet', data: { packet: Object.assign({ id: 1, hash, observer_id: 'obsA', timestamp: '2026-12-29T10:00:05.000Z', first_seen: '2026-12-29T10:00:05.000Z' }, extra || {}) } };
}
const hashes = (msgs) => msgs.map((m) => m.data.packet.hash);

test('both helpers and the cap are exposed', () => {
  assert.strictEqual(typeof api.holdLiveFrames, 'function');
  assert.strictEqual(typeof api.dropLiveInAnswer, 'function');
  assert.strictEqual(api.LIVE_HOLD_MAX, 2000);
});

test('holding keeps only packet frames, in arrival order', () => {
  const held = [];
  api.holdLiveFrames(held, [frame('a'), { type: 'moment', data: {} }, null, frame('b')], 10);
  api.holdLiveFrames(held, [{ type: 'heartbeat' }, frame('c')], 10);
  assert.deepStrictEqual(hashes(held), ['a', 'b', 'c']);
});

test('past the cap the oldest held frames go, the newest stay', () => {
  const held = [];
  api.holdLiveFrames(held, [frame('a'), frame('b'), frame('c')], 4);
  api.holdLiveFrames(held, [frame('d'), frame('e'), frame('f')], 4);
  assert.deepStrictEqual(hashes(held), ['c', 'd', 'e', 'f']);
  const big = [];
  for (let i = 0; i < 2100; i++) api.holdLiveFrames(big, [frame('h' + i)], api.LIVE_HOLD_MAX);
  assert.strictEqual(big.length, 2000);
  assert.strictEqual(big[0].data.packet.hash, 'h100');
  assert.strictEqual(big[1999].data.packet.hash, 'h2099');
});

test('grouped answer: a frame no newer than the row\'s latest is already counted', () => {
  const index = new Map([['aa', { hash: 'aa', latest: '2026-12-29T10:00:05.000Z', observation_count: 3 }]]);
  const kept = api.dropLiveInAnswer([
    frame('aa'),                                                        // same time: counted
    frame('aa', { timestamp: '2026-12-29T10:00:01Z' }),                 // older: counted
    frame('aa', { timestamp: '2026-12-29T10:00:06.000Z' }),             // newer: not counted
    frame('bb'),                                                        // not in the answer
  ], index);
  assert.deepStrictEqual(kept.map((m) => m.data.packet.timestamp + ' ' + m.data.packet.hash),
    ['2026-12-29T10:00:06.000Z aa', '2026-12-29T10:00:05.000Z bb']);
});

test('grouped answer: the reception time wins over the frame time, and "…05Z" equals "…05.000Z"', () => {
  const index = new Map([['aa', { hash: 'aa', latest: '2026-12-29T10:00:05Z' }]]);
  const kept = api.dropLiveInAnswer([
    frame('aa', { timestamp: '2026-12-29T09:00:00Z', observation_timestamp: '2026-12-29T10:00:05.000Z' }),
    frame('aa', { timestamp: '2026-12-29T09:00:00Z', observation_timestamp: '2026-12-29T10:00:07.000Z' }),
  ], index);
  assert.deepStrictEqual(kept.map((m) => m.data.packet.observation_timestamp), ['2026-12-29T10:00:07.000Z']);
  // And the other way round: compared as strings, "…05Z" sorts after "…05.000Z".
  const index2 = new Map([['aa', { hash: 'aa', latest: '2026-12-29T10:00:05.000Z' }]]);
  assert.strictEqual(api.dropLiveInAnswer([frame('aa', { timestamp: '2026-12-29T10:00:05Z' })], index2).length, 0);
});

test('flat answer (observations): matched by observation id, else by observer and time', () => {
  const index = new Map([['aa', { hash: 'aa', observations: [
    { id: 70, observer_id: 'obsA', timestamp: '2026-12-29T10:00:05.000Z' },
    { id: 71, observer_id: 'obsB', timestamp: '2026-12-29T10:00:09.000Z' },
  ] }]]);
  const kept = api.dropLiveInAnswer([
    frame('aa', { observation_id: 71, observer_id: 'obsB', timestamp: '2026-12-29T10:00:09Z' }), // id 71: counted
    frame('aa', { observation_id: 72, observer_id: 'obsB', timestamp: '2026-12-29T10:00:09Z' }), // id 72: new
    frame('aa', { observer_id: 'obsA', timestamp: '2026-12-29T10:00:05Z' }),                     // no id, same obs+time
    frame('aa', { observer_id: 'obsC', timestamp: '2026-12-29T10:00:05Z' }),                     // other observer
  ], index);
  assert.deepStrictEqual(kept.map((m) => m.data.packet.observation_id || m.data.packet.observer_id), [72, 'obsC']);
});

test('nothing in the answer (a failed load) keeps every frame; a frame without a packet is passed on', () => {
  const msgs = [frame('aa'), frame('bb'), { type: 'packet', data: {} }];
  assert.strictEqual(api.dropLiveInAnswer(msgs, new Map()).length, 3);
});

test('an unreadable time is never taken as counted', () => {
  const index = new Map([['aa', { hash: 'aa', latest: 'not a time' }]]);
  assert.strictEqual(api.dropLiveInAnswer([frame('aa')], index).length, 1);
  const index2 = new Map([['aa', { hash: 'aa', latest: '2026-12-29T10:00:05Z' }]]);
  assert.strictEqual(api.dropLiveInAnswer([frame('aa', { timestamp: null, first_seen: null })], index2).length, 1);
});

let passed = 0, failed = 0;
for (const { name, fn } of tests) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
