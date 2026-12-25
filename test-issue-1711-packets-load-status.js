#!/usr/bin/env node
/* #1711 — what the Packets page says after a load, decided by two pure
 * functions in the REAL public/packets.js (loaded into a vm context):
 *
 *   packetsLoadOutcome({ error, partial, shownRows, hadAnswer, autoRetried, live })
 *     -> { kind: null | 'partial' | 'busy' | 'failed', text, retry, delayMs }
 *   packetsRetryDelayMs(rawRetryAfter) -> ms
 *   packetsEmptyText({ loadKind, loaded, myNodes, mine, emptiedByControl })
 *
 * A complete answer clears the line, a partial one says older packets could
 * not be read; a first 429 waits for Retry-After and tries once by itself;
 * any other failure (or a second 429) offers "Try again", and says so
 * differently when the rows of an earlier answer stay on screen.
 * The DOM side (filters, rows kept, button, phone width) is covered by
 * test-issue-1711-packets-failed-load-e2e.js.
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

function err(status, retryAfter) {
  const e = new Error('API ' + status + ': /packets?limit=50');
  if (status) e.status = status;
  if (retryAfter !== undefined) e.retryAfter = retryAfter;
  return e;
}

test('both helpers are exposed', () => {
  assert.strictEqual(typeof api.packetsLoadOutcome, 'function');
  assert.strictEqual(typeof api.packetsRetryDelayMs, 'function');
  assert.strictEqual(typeof api.packetsEmptyText, 'function');
});

test('a complete answer clears the line', () => {
  const o = api.packetsLoadOutcome({ error: null, partial: false, shownRows: 10, autoRetried: false });
  assert.strictEqual(o.kind, null);
  assert.ok(!o.retry);
});

test('a partial answer says older packets could not be read, with no button', () => {
  const o = api.packetsLoadOutcome({ error: null, partial: true, shownRows: 10, autoRetried: false });
  assert.strictEqual(o.kind, 'partial');
  assert.ok(/older packets could not be read/i.test(o.text), o.text);
  assert.ok(!o.retry);
});

test('a first 429 waits for Retry-After and tries again by itself, without a button', () => {
  const o = api.packetsLoadOutcome({ error: err(429, '2'), partial: false, shownRows: 0, autoRetried: false });
  assert.strictEqual(o.kind, 'busy');
  assert.strictEqual(o.delayMs, 2000);
  assert.ok(!o.retry);
  assert.ok(/busy/i.test(o.text) && /2 s/.test(o.text), o.text);
});

test('a second 429 stops and offers Try again', () => {
  const o = api.packetsLoadOutcome({ error: err(429, '2'), partial: false, shownRows: 0, autoRetried: true });
  assert.strictEqual(o.kind, 'failed');
  assert.strictEqual(o.retry, true);
  assert.ok(o.delayMs == null);
  assert.ok(/could not be loaded/i.test(o.text) && /busy/i.test(o.text), o.text);
});

for (const [label, e] of [['500', err(500)], ['network error', new TypeError('Failed to fetch')]]) {
  test(label + ' on a first load: failed with Try again, never an automatic retry', () => {
    const o = api.packetsLoadOutcome({ error: e, partial: false, shownRows: 0, autoRetried: false });
    assert.strictEqual(o.kind, 'failed');
    assert.strictEqual(o.retry, true);
    assert.ok(o.delayMs == null);
    assert.ok(/could not be loaded/i.test(o.text), o.text);
  });
}

test('a failure with the rows of an earlier answer on screen says the list was not updated', () => {
  const o = api.packetsLoadOutcome({ error: err(500), partial: false, shownRows: 12, hadAnswer: true, autoRetried: false });
  assert.strictEqual(o.kind, 'failed');
  assert.strictEqual(o.retry, true);
  assert.ok(/could not be updated/i.test(o.text) && /loaded before\.$/.test(o.text), o.text);
});

// Review finding 1: live packets after a failure. The line says what is on
// screen; "Try again" stays.
test('live packets after a failed first load: older ones could not be loaded, new ones are shown', () => {
  const o = api.packetsLoadOutcome({ error: err(500), partial: false, shownRows: 0, hadAnswer: false, autoRetried: false, live: true });
  assert.strictEqual(o.kind, 'failed');
  assert.strictEqual(o.retry, true);
  assert.ok(/older packets could not be loaded/i.test(o.text) && /new ones are shown as they arrive/i.test(o.text), o.text);
  assert.ok(!/loaded before/i.test(o.text), o.text);
});

test('a failure when only live rows are on screen (no answer yet) never says "loaded before"', () => {
  const o = api.packetsLoadOutcome({ error: err(429, '2'), partial: false, shownRows: 3, hadAnswer: false, autoRetried: true });
  assert.strictEqual(o.kind, 'failed');
  assert.ok(/older packets could not be loaded/i.test(o.text) && /busy/i.test(o.text) && /new ones are shown/i.test(o.text), o.text);
  assert.ok(!/loaded before/i.test(o.text), o.text);
});

test('live packets after a failed update: the earlier answer and the new ones', () => {
  const o = api.packetsLoadOutcome({ error: err(500), partial: false, shownRows: 12, hadAnswer: true, autoRetried: false, live: true });
  assert.strictEqual(o.kind, 'failed');
  assert.strictEqual(o.retry, true);
  assert.ok(/could not be updated/i.test(o.text) && /loaded before and new ones as they arrive/i.test(o.text), o.text);
});

// Review finding 5: "No packets loaded" only when the failure emptied the list.
test('empty-list text: "No packets loaded" only when the failure left no packets at all', () => {
  const t = api.packetsEmptyText;
  assert.strictEqual(typeof t, 'function');
  assert.strictEqual(t({ loadKind: 'failed', loaded: 0 }), 'No packets loaded');
  assert.strictEqual(t({ loadKind: 'busy', loaded: 0 }), 'No packets loaded');
  // Live rows are loaded, a client filter hid them: the filter's text.
  assert.strictEqual(t({ loadKind: 'failed', loaded: 2 }), 'No packets found');
  assert.strictEqual(t({ loadKind: 'failed', loaded: 2, myNodes: true }), 'No packets from your claimed/favorited nodes');
  assert.strictEqual(t({ loadKind: 'failed', loaded: 2, mine: true }), 'No packets from or to your node');
  assert.strictEqual(t({ loadKind: 'failed', loaded: 2, emptiedByControl: true }), 'No packets found (CONTROL packets are hidden)');
  // Without a failure, as before.
  assert.strictEqual(t({ loadKind: null, loaded: 0 }), 'No packets found');
  assert.strictEqual(t({ loadKind: 'partial', loaded: 0, myNodes: true }), 'No packets from your claimed/favorited nodes');
});

test('the failure text never carries the request path or a key', () => {
  for (const e of [err(500), err(429, '2'), new TypeError('Failed to fetch')]) {
    const o = api.packetsLoadOutcome({ error: e, partial: false, shownRows: 0, autoRetried: true });
    assert.ok(!/\/packets|API \d/.test(o.text), o.text);
  }
});

test('Retry-After: seconds, a fallback for junk and a cap', () => {
  assert.strictEqual(api.packetsRetryDelayMs('2'), 2000);
  assert.strictEqual(api.packetsRetryDelayMs(' 3 '), 3000);
  const fallback = api.packetsRetryDelayMs(null);
  assert.ok(fallback >= 1000 && fallback <= 10000, String(fallback));
  for (const junk of [undefined, '', 'soon', '0', '-4', 'Wed, 21 Oct 2026 07:28:00 GMT']) {
    assert.strictEqual(api.packetsRetryDelayMs(junk), fallback, String(junk));
  }
  assert.strictEqual(api.packetsRetryDelayMs('86400'), 30000);
});

let passed = 0, failed = 0;
for (const { name, fn } of tests) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
