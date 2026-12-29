#!/usr/bin/env node
/**
 * Unit tests for #1889 in public/gesture-hints.js: the row swipe tip
 * ("swipe a row left for quick actions") shows on the Packets list only,
 * because the quick actions (Trace, Filter, Copy hash) are packet actions and
 * only packets.js builds the rows touch-gestures.js findRow() accepts
 * (tr[data-hash] / tr[data-id]).
 *
 *   - relevant() is true on #/packets, with or without a query, on a touch
 *     screen; false on #/nodes, #/observers, #/channels (list and detail), on a
 *     detail page (#/packets/<hash>) and on Live;
 *   - the other three tips keep their rules (tab swipe, edge drawer, pull);
 *   - a tip dismissed once stays dismissed: the stored key is the one it
 *     always was (meshcore-gesture-hints-row-swipe = "seen"), and shows
 *     nothing again on Packets.
 *
 * The real file runs in a vm context with a small fake DOM.
 * test-issue-1889-row-swipe-tip-e2e.js covers the pages in a browser.
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.message || e)); }
}

function el(tag) {
  const e = {
    tagName: tag.toUpperCase(), children: [], parentNode: null, style: {}, attrs: {}, className: '', textContent: '',
    classList: {
      contains: (c) => e.className.split(/\s+/).indexOf(c) >= 0,
      add: (c) => { e.className += ' ' + c; },
      remove: (c) => { e.className = e.className.split(/\s+/).filter(x => x !== c).join(' '); },
    },
    setAttribute: (k, v) => { e.attrs[k] = String(v); },
    getAttribute: (k) => e.attrs[k],
    appendChild: (c) => { c.parentNode = e; e.children.push(c); return c; },
    removeChild: (c) => { e.children.splice(e.children.indexOf(c), 1); c.parentNode = null; },
    addEventListener: () => {}, focus: () => {},
    querySelector: (sel) => {
      const hit = (c) => (sel[0] === '[' ? sel.slice(1, -1) in c.attrs : c.classList.contains(sel.slice(1)));
      for (const c of e.children) { if (hit(c)) return c; const d = c.querySelector(sel); if (d) return d; }
      return null;
    },
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ left: 16, top: 430, right: 359, bottom: 490, width: 343, height: 60 }),
    contains: (x) => x === e || e.children.some(c => c.contains(x)),
    closest: () => null,
  };
  return e;
}

// `store` seeds localStorage (a person who dismissed the tip before).
function load(hash, opts) {
  opts = opts || {};
  const body = el('body');
  const store = Object.assign({}, opts.store);
  const listeners = {};
  const document = {
    readyState: 'complete', body, documentElement: { style: { setProperty() {}, removeProperty() {} } },
    getElementById: () => null, createElement: el,
    querySelector: (s) => (s === '[data-bottom-nav]' ? el('nav') : null),
    querySelectorAll: () => [],
    addEventListener: (t, fn) => { (listeners['doc:' + t] = listeners['doc:' + t] || []).push(fn); },
    elementFromPoint: () => null,
  };
  const ctx = {
    document, console,
    navigator: { maxTouchPoints: opts.touch === false ? 0 : 5 },
    location: { hash },
    localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = v; }, removeItem: (k) => { delete store[k]; } },
    innerWidth: 820, innerHeight: 1180,
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    addEventListener: (t, fn) => { (listeners[t] = listeners[t] || []).push(fn); },
    dispatchEvent: () => true, Event: function (type) { this.type = type; },
    TouchGestures: { canSwipeTabs: () => false },
    __navDrawer: { edgeSwipeOpens: () => true },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/gesture-hints.js', 'utf8'), ctx, { filename: 'public/gesture-hints.js' });
  return { ctx, store, shown: () => body.children.map(c => c.attrs['data-gesture-hint']),
    rel: (id) => ctx.__gestureHintsDefs[id].relevant() };
}

console.log('\n#1889 — the row swipe tip shows on Packets only\n');

test('relevant on the Packets list, with or without a query', () => {
  for (const h of ['#/packets', '#/packets/', '#/packets?observer=ABC&timeRange=24h', '#/packets/?region=X']) {
    assert.strictEqual(load(h).rel('row-swipe'), true, h);
  }
});

test('not relevant on Nodes, Observers or Channels, list or detail, nor on a Packets detail page or Live', () => {
  for (const h of ['#/nodes', '#/nodes/', '#/nodes?sort=name', '#/nodes/' + 'ab'.repeat(32), '#/observers', '#/observers?x=1',
    '#/observers/OBS1', '#/channels', '#/channels?ch=1', '#/channels/abc', '#/packets/abcdef0123', '#/packets/abcdef0123?section=x',
    '#/live', '#/map', '#/home', '#/analytics', '#/wire', '']) {
    assert.strictEqual(load(h).rel('row-swipe'), false, h);
  }
});

test('not relevant without touch, even on Packets', () => {
  assert.strictEqual(load('#/packets', { touch: false }).rel('row-swipe'), false);
});

test('the pill itself: shown on Packets, not on Nodes or Observers', () => {
  const p = load('#/packets');
  p.ctx.GestureHints.show('row-swipe');
  assert.deepStrictEqual(p.shown(), ['row-swipe']);
  for (const h of ['#/nodes', '#/observers']) {
    const q = load(h);
    q.ctx.GestureHints.show('row-swipe');
    assert.deepStrictEqual(q.shown(), [], h);
  }
});

test('the other three tips are unchanged: edge drawer on Nodes (touch tablet), tab swipe by the bottom-nav route, pull by its element', () => {
  assert.strictEqual(load('#/nodes').rel('edge-drawer'), true);
  assert.strictEqual(load('#/nodes').rel('tab-swipe'), false, 'tab swipe waits for canSwipeTabs');
  const t = load('#/nodes'); t.ctx.TouchGestures.canSwipeTabs = () => true;
  assert.strictEqual(t.rel('tab-swipe'), true);
  assert.strictEqual(load('#/packets').rel('pull-refresh'), false, 'no .pull-to-reconnect in this DOM');
});

test('a tip dismissed before never comes back: the key is the old one, and Packets shows nothing', () => {
  const key = 'meshcore-gesture-hints-row-swipe';
  const seen = load('#/packets', { store: { [key]: 'seen' } });
  seen.ctx.GestureHints.show('row-swipe');
  assert.deepStrictEqual(seen.shown(), []);
  // Dismissing writes that key, and no other.
  const p = load('#/packets');
  p.ctx.GestureHints.show('row-swipe');
  p.ctx.GestureHints.dismiss ? p.ctx.GestureHints.dismiss('row-swipe') : null;
  const keys = Object.keys(p.store);
  assert.ok(keys.every(k => k === key), 'only the old key: ' + keys);
});

console.log('\n#1889: ' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
