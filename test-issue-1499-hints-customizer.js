#!/usr/bin/env node
/**
 * Unit tests for #1499 in public/gesture-hints.js: no gesture tip shows
 * while the customizer is open, and a tip that is already up goes, not
 * marked seen, the next time the hints are placed. On a phone the tip lay
 * over the customizer's import answer. The real file runs in a vm context
 * with a small fake DOM.
 *
 * test-customize-export-e2e.js covers the cold start in a browser.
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
    tagName: tag.toUpperCase(), children: [], parentNode: null, style: {}, attrs: {},
    className: '', textContent: '',
    classList: {
      contains: (c) => e.className.split(/\s+/).indexOf(c) >= 0,
      add: (c) => { e.className += ' ' + c; },
      remove: (c) => { e.className = e.className.split(/\s+/).filter(x => x !== c).join(' '); },
    },
    setAttribute: (k, v) => { e.attrs[k] = String(v); },
    getAttribute: (k) => e.attrs[k],
    appendChild: (c) => { c.parentNode = e; e.children.push(c); return c; },
    removeChild: (c) => { e.children.splice(e.children.indexOf(c), 1); c.parentNode = null; },
    addEventListener: () => {},
    querySelector: (sel) => {
      const hit = (c) => (sel[0] === '[' ? sel.slice(1, -1) in c.attrs : c.classList.contains(sel.slice(1)));
      for (const c of e.children) { if (hit(c)) return c; const d = c.querySelector(sel); if (d) return d; }
      return null;
    },
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ left: 16, top: 400, right: 300, bottom: 460, width: 284, height: 60 }),
    contains: () => false,
  };
  return e;
}

/** The packets page at 375x560 on a touch phone; panel: null | 'open' | 'hidden'. */
function load(panel) {
  const body = el('body');
  const nav = el('nav');
  nav.getBoundingClientRect = () => ({ left: 0, top: 500, right: 375, bottom: 560, width: 375, height: 60 });
  let overlay = null;
  const setPanel = (state) => {
    if (!state) { overlay = null; return; }
    overlay = overlay || el('div');
    overlay.className = 'cust-overlay' + (state === 'hidden' ? ' hidden' : '');
  };
  setPanel(panel);
  const document = {
    readyState: 'complete', body,
    getElementById: () => null,
    createElement: el,
    querySelector: (s) => {
      if (s === '.cust-overlay') return overlay;
      if (s === '[data-bottom-nav]') return nav;
      return null;
    },
    querySelectorAll: () => [],
    addEventListener: () => {},
    elementFromPoint: () => null,
  };
  const store = {};
  const intervals = [];
  const ctx = {
    document, console,
    navigator: { maxTouchPoints: 5 },
    location: { hash: '#/packets' },
    localStorage: { getItem: (k) => store[k] || null, setItem: (k, v) => { store[k] = v; }, removeItem: (k) => { delete store[k]; } },
    // A touch tablet: the edge tip shows only where nav-drawer.js opens the
    // drawer, wider than 768 px (#1865).
    innerWidth: 820, innerHeight: 1180,
    __navDrawer: { edgeSwipeOpens: () => true },
    setTimeout: () => 0, clearTimeout: () => {},
    setInterval: (fn) => { intervals.push(fn); return intervals.length; }, clearInterval: () => {},
    addEventListener: () => {},
    TouchGestures: { canSwipeTabs: () => true },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/gesture-hints.js', 'utf8'), ctx, { filename: 'public/gesture-hints.js' });
  return {
    ctx, store, setPanel,
    shown: () => body.children.map(c => c.attrs['data-gesture-hint']),
    poll: () => intervals.slice().forEach(fn => fn()),
  };
}

console.log('\n#1499 — no gesture tip while the customizer is open\n');

test('the customizer open: no tip shows', () => {
  const p = load('open');
  p.ctx.GestureHints.show('tab-swipe');
  p.ctx.GestureHints.show('edge-drawer');
  assert.deepStrictEqual(p.shown(), []);
});

test('the customizer closed (hidden) or never opened: the tips show as before', () => {
  for (const state of ['hidden', null]) {
    const p = load(state);
    p.ctx.GestureHints.show('tab-swipe');
    p.ctx.GestureHints.show('edge-drawer');
    assert.deepStrictEqual(p.shown(), ['tab-swipe', 'edge-drawer'], String(state));
  }
});

test('a tip already up goes when the customizer opens, and is not marked seen', () => {
  const p = load(null);
  p.ctx.GestureHints.show('tab-swipe');
  assert.deepStrictEqual(p.shown(), ['tab-swipe']);
  p.setPanel('open');
  p.poll();
  assert.deepStrictEqual(p.shown(), [], 'removed at the next placement');
  assert.strictEqual(p.store['meshcore-gesture-hints-tab-swipe'], undefined, 'not marked seen');
  p.setPanel('hidden');
  p.ctx.GestureHints.show('tab-swipe');
  assert.deepStrictEqual(p.shown(), ['tab-swipe'], 'it can show again once the customizer is closed');
});

test('relevant() is unchanged while the customizer is open (the gate is in show())', () => {
  const p = load('open');
  assert.strictEqual(p.ctx.__gestureHintsDefs['tab-swipe'].relevant(), true);
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
