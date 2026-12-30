#!/usr/bin/env node
/**
 * Unit tests for #1491 in public/gesture-hints.js: no first-visit hint shows
 * on Home's first screen while Find your area sits above the chooser (every
 * pill would lie over a control there). Elsewhere, and on the chooser
 * without the block (DAGI off, or a late config that puts the block below),
 * the hints show as before. The real file runs in a vm context with a small
 * fake DOM.
 *
 * The chooser's wait and the route focus are browser timing and layout:
 * test-issue-1491-home-first-screen-e2e.js covers them.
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
    className: '', textContent: '', nextElementSibling: null,
    classList: { contains: (c) => e.className.split(/\s+/).indexOf(c) >= 0, add: (c) => { e.className += ' ' + c; } },
    setAttribute: (k, v) => { e.attrs[k] = String(v); },
    getAttribute: (k) => e.attrs[k],
    appendChild: (c) => { c.parentNode = e; e.children.push(c); return c; },
    removeChild: (c) => { e.children.splice(e.children.indexOf(c), 1); c.parentNode = null; },
    addEventListener: () => {},
    // Enough for the hint's own parts: [attr] or .class, depth first.
    querySelector: (sel) => {
      const hit = (c) => (sel[0] === '[' ? sel.slice(1, -1) in c.attrs : c.classList.contains(sel.slice(1)));
      for (const c of e.children) { if (hit(c)) return c; const d = c.querySelector(sel); if (d) return d; }
      return null;
    },
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ left: 16, top: 80, right: 300, bottom: 140, width: 284, height: 60 }),
    contains: () => false,
  };
  return e;
}

/** A page: home: 'block-above' | 'block-below' | 'chooser' | 'none'. */
function load(home) {
  const body = el('body');
  const drawer = el('div');
  let slot = null;
  if (home !== 'none') {
    slot = el('div');
    const block = el('section');
    block.className = 'home-area';
    const chooser = el('section');
    chooser.className = 'home-chooser';
    slot.nextElementSibling = chooser;
    slot.querySelector = (s) => (s === '.home-area' && home === 'block-above' ? block : null);
  }
  const document = {
    readyState: 'complete', body,
    getElementById: (id) => (id === 'homeAreaSlot' ? slot : null),
    createElement: el,
    querySelector: (s) => (s === '[data-bottom-nav]' ? drawer : null),
    querySelectorAll: () => [],
    addEventListener: () => {},
    elementFromPoint: () => null,
  };
  const store = {};
  const ctx = {
    document, console,
    navigator: { maxTouchPoints: 5 },
    location: { hash: home === 'none' ? '#/map' : '#/home' },
    localStorage: { getItem: (k) => store[k] || null, setItem: (k, v) => { store[k] = v; }, removeItem: (k) => { delete store[k]; } },
    // A touch tablet: the edge tip shows only where nav-drawer.js opens the
    // drawer, wider than 768 px (#1865).
    innerWidth: 820, innerHeight: 1180,
    __navDrawer: { edgeSwipeOpens: () => true },
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    addEventListener: () => {},
    TouchGestures: { canSwipeTabs: () => true },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/gesture-hints.js', 'utf8'), ctx, { filename: 'public/gesture-hints.js' });
  return { ctx, shown: () => body.children.map(c => c.attrs['data-gesture-hint']) };
}

console.log('\n#1491 — no first-visit hint on Home\'s first screen with Find your area\n');

test('Find your area above the chooser: neither Home hint shows', () => {
  const p = load('block-above');
  p.ctx.GestureHints.show('edge-drawer');
  p.ctx.GestureHints.show('tab-swipe');
  assert.deepStrictEqual(p.shown(), []);
});

test('the chooser without the block (DAGI off): both show, as before', () => {
  const p = load('chooser');
  p.ctx.GestureHints.show('edge-drawer');
  p.ctx.GestureHints.show('tab-swipe');
  assert.deepStrictEqual(p.shown(), ['edge-drawer', 'tab-swipe']);
});

test('the block below the chooser (a late config): the hints show, as on the master chooser', () => {
  const p = load('block-below');
  p.ctx.GestureHints.show('edge-drawer');
  assert.deepStrictEqual(p.shown(), ['edge-drawer']);
});

test('another page: the hints show', () => {
  const p = load('none');
  p.ctx.GestureHints.show('edge-drawer');
  assert.deepStrictEqual(p.shown(), ['edge-drawer']);
});

test('relevant() is unchanged on the first screen (the gate is in show())', () => {
  const p = load('block-above');
  assert.strictEqual(p.ctx.__gestureHintsDefs['edge-drawer'].relevant(), true);
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
