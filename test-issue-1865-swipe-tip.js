#!/usr/bin/env node
/**
 * Unit tests for #1865 in public/gesture-hints.js: on a phone the edge
 * swipe tip ("swipe in from the left edge…") docks in its own space above
 * the bottom navigation instead of lying over the top of the page.
 *
 *   - it docks (gesture-hint-dock) and reserves its height through
 *     --gesture-tip-h, which bottom-nav.css adds to --bottom-nav-reserve,
 *     so pages leave room for it as they do for the nav;
 *   - the room stays when the tip goes (Got it, or the auto-fade), so
 *     nothing on the page moves then; it is given back at the next route;
 *   - a tip that faded on its own is not shown again on the next page
 *     (shown once per visit; Got it still stores it for good);
 *   - no tip on a wall display (kiosk=1 in the route, or body.kiosk);
 *   - the docked tip hides while a heading or control is under it, and is
 *     announced again when it shows;
 *   - a polite status, and it never takes the focus.
 *
 * The real file runs in a vm context with a small fake DOM.
 * test-issue-1865-swipe-tip-e2e.js covers the pages in a browser.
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
    className: '', textContent: '', focused: false,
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
    focus: () => { e.focused = true; },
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

/** A touch phone at 375x560 on `hash`; under(x, y) is what lies below a point. */
function load(hash, opts) {
  opts = opts || {};
  const body = el('body');
  if (opts.kioskClass) body.className = 'kiosk';
  const nav = el('nav');
  nav.getBoundingClientRect = () => ({ left: 0, top: 502, right: 375, bottom: 560, width: 375, height: 58 });
  const rootProps = {};
  const documentElement = { style: { setProperty: (k, v) => { rootProps[k] = v; }, removeProperty: (k) => { delete rootProps[k]; } } };
  let under = () => null;
  let onPage = [];
  const listeners = {};
  const document = {
    readyState: 'complete', body, documentElement,
    getElementById: () => null,
    createElement: el,
    querySelector: (s) => (s === '[data-bottom-nav]' || s === '.nav-drawer, [data-nav-drawer]') ? nav : null,
    querySelectorAll: () => onPage,
    addEventListener: (t, fn) => { (listeners['doc:' + t] = listeners['doc:' + t] || []).push(fn); },
    elementFromPoint: (x, y) => under(x, y),
  };
  const store = {};
  const timers = [];
  let resizes = 0;
  const ctx = {
    document, console,
    navigator: { maxTouchPoints: 5 },
    location: { hash },
    localStorage: { getItem: (k) => store[k] || null, setItem: (k, v) => { store[k] = v; }, removeItem: (k) => { delete store[k]; } },
    innerWidth: 375, innerHeight: 560,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout: () => {},
    setInterval: () => 0, clearInterval: () => {},
    addEventListener: (t, fn) => { (listeners[t] = listeners[t] || []).push(fn); },
    dispatchEvent: (ev) => { if (ev && ev.type === 'resize') resizes++; return true; },
    Event: function (type) { this.type = type; },
    TouchGestures: { canSwipeTabs: () => false },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/gesture-hints.js', 'utf8'), ctx, { filename: 'public/gesture-hints.js' });
  const hint = (id) => body.children.find(c => c.attrs['data-gesture-hint'] === id) || null;
  return {
    ctx, store, rootProps, body, hint,
    // Puts `e` (or nothing) on the page, at the pill's spot and on top there.
    setUnder: (e) => { onPage = e ? [e] : []; under = () => e; },
    resizes: () => resizes,
    shown: () => body.children.map(c => c.attrs['data-gesture-hint']),
    // Runs the timers queued so far whose delay is `ms` (the fade, then its removal).
    run: (ms) => { timers.splice(0).forEach(t => { if (t.ms === ms) t.fn(); else timers.push(t); }); },
    scroll: () => { (listeners['doc:scroll'] || []).forEach(fn => fn()); timers.splice(0).forEach(t => { if (t.ms === 80) t.fn(); else timers.push(t); }); },
    route: (h) => { ctx.location.hash = h; (listeners.hashchange || []).forEach(fn => fn()); },
  };
}

console.log('\n#1865 — the swipe tip takes its own space above the bottom navigation\n');

test('the edge tip docks above the bottom nav, not at the top of the page', () => {
  const p = load('#/wire');
  p.ctx.GestureHints.show('edge-drawer');
  const h = p.hint('edge-drawer');
  assert.ok(h, 'the tip shows');
  assert.ok(h.classList.contains('gesture-hint-dock'), 'class: ' + h.className);
  assert.ok(!h.classList.contains('gesture-hint-top-left'), 'no longer the top-left slot');
});

test('it reserves its own height (plus a gap) through --gesture-tip-h, and tells the page it resized', () => {
  const p = load('#/map');
  p.ctx.GestureHints.show('edge-drawer');
  assert.strictEqual(p.rootProps['--gesture-tip-h'], '76px', 'pill 60px + 2 x 8px gap');
  assert.strictEqual(p.resizes(), 1, 'a map sizes itself again (Leaflet listens for resize)');
});

test('Got it: the room stays (no layout jump) until the next route gives it back', () => {
  const p = load('#/map');
  p.ctx.GestureHints.show('edge-drawer');
  p.ctx.GestureHints.dismiss('edge-drawer');
  assert.deepStrictEqual(p.shown(), []);
  assert.strictEqual(p.rootProps['--gesture-tip-h'], '76px', 'kept after Got it');
  assert.strictEqual(p.resizes(), 1, 'no resize when it goes');
  p.route('#/packets');
  assert.strictEqual(p.rootProps['--gesture-tip-h'], undefined, 'given back at the next route');
  assert.strictEqual(p.resizes(), 2);
  assert.strictEqual(p.store['meshcore-gesture-hints-edge-drawer'], 'seen');
});

test('the auto-fade keeps the room too, and the tip is not shown again on the next page', () => {
  const p = load('#/tools/network-digest');
  p.ctx.GestureHints.show('edge-drawer');
  p.run(8000); // fade
  p.run(350);  // removal
  assert.deepStrictEqual(p.shown(), [], 'faded out');
  assert.strictEqual(p.rootProps['--gesture-tip-h'], '76px', 'kept after the fade');
  p.route('#/wire');
  p.run(800); // the next route's show delay
  assert.deepStrictEqual(p.shown(), [], 'shown once: not again on the next page');
  assert.strictEqual(p.store['meshcore-gesture-hints-edge-drawer'], undefined, 'not stored as seen (only Got it does that)');
});

test('a route change that removes a shown tip (not a fade) still lets it come back', () => {
  const p = load('#/wire');
  p.ctx.GestureHints.show('edge-drawer');
  p.route('#/live');      // not relevant on Live: removed
  assert.deepStrictEqual(p.shown(), []);
  p.route('#/wire');
  p.run(800);
  assert.deepStrictEqual(p.shown(), ['edge-drawer']);
});

test('no tip on a wall display: kiosk=1 in the route', () => {
  for (const h of ['#/map?kiosk=1', '#/live?kiosk=1&tour=a', '#/tools/network-digest?x=1&kiosk=1']) {
    const p = load(h);
    p.ctx.GestureHints.show('edge-drawer');
    p.ctx.GestureHints.show('pull-refresh');
    assert.deepStrictEqual(p.shown(), [], h);
  }
  const off = load('#/map?kiosk=0');
  off.ctx.GestureHints.show('edge-drawer');
  assert.deepStrictEqual(off.shown(), ['edge-drawer'], 'kiosk=0 is not a wall display');
});

test('no tip on a wall display: body.kiosk, and one already up goes when the route turns kiosk', () => {
  const p = load('#/map', { kioskClass: true });
  p.ctx.GestureHints.show('edge-drawer');
  assert.deepStrictEqual(p.shown(), []);
  const q = load('#/map');
  q.ctx.GestureHints.show('edge-drawer');
  q.route('#/map?kiosk=1');
  assert.deepStrictEqual(q.shown(), []);
});

test('the docked tip hides while a heading or control lies under it, and shows (announced again) once clear', () => {
  const p = load('#/account?tab=links');
  const heading = { getBoundingClientRect: () => ({ left: 24, top: 440, right: 300, bottom: 470, width: 276, height: 30 }), contains: (x) => x === heading };
  p.setUnder(heading);
  p.ctx.GestureHints.show('edge-drawer');
  const h = p.hint('edge-drawer');
  assert.strictEqual(h.style.visibility, 'hidden', 'hidden over a heading');
  const text = h.querySelector('.gesture-hint-text');
  text.textContent = '';
  p.setUnder(null);
  p.scroll(); // a scroll settles: placement runs again
  assert.strictEqual(h.style.visibility, '', 'visible once nothing is under it');
  assert.ok(/swipe in from the left edge/.test(text.textContent), 'the text is set again for the live region');
});

test('a control whose box meets the pill but is clipped (another element is hit there) does not hide it', () => {
  const p = load('#/packets');
  const row = { getBoundingClientRect: () => ({ left: 0, top: 420, right: 375, bottom: 470, width: 375, height: 50 }), contains: (x) => x === row };
  const band = { tagName: 'DIV' };
  p.setUnder(row);
  p.setUnder = null;
  // The row is listed on the page, but the hit test reaches the page's background.
  p.ctx.document.elementFromPoint = () => band;
  p.ctx.GestureHints.show('edge-drawer');
  assert.strictEqual(p.hint('edge-drawer').style.visibility || '', '');
});

test('a polite status that never takes the focus', () => {
  const p = load('#/wire');
  p.ctx.GestureHints.show('edge-drawer');
  const h = p.hint('edge-drawer');
  assert.strictEqual(h.attrs.role, 'status');
  assert.strictEqual(h.attrs['aria-live'], 'polite');
  const btn = h.querySelector('[data-gesture-hint-dismiss]');
  assert.strictEqual(btn.focused, false);
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
