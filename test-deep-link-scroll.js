#!/usr/bin/env node
/* Unit tests for public/deep-link-scroll.js: the node page's ?section=
 * deep-link scroll runs once per arrival, and never after the user has
 * touched the page.
 *
 * Regression for the phone E2E flake in test-1018-m2d-clear-only-e2e.js:
 * every page load re-renders the node page once (the load-time
 * theme-refresh), and each render scheduled another smooth scroll back to
 * the section 300 ms later. That scroll moved the page under a tap that had
 * already been aimed (Cancel missed, a tap meant for the gain field toggled
 * "battery"). Runs the real module in a vm context with a fake clock and a
 * fake window.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, 'public', 'deep-link-scroll.js'), 'utf8');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + ((e && e.stack) || e)); }
}

// fakeWindow records listeners by type and lets a test fire user input.
function fakeWindow() {
  const listeners = {};
  return {
    listeners,
    addEventListener(type, fn, opts) { (listeners[type] = listeners[type] || []).push({ fn, capture: !!(opts && opts.capture) }); },
    removeEventListener(type, fn, opts) {
      const cap = !!(opts && opts.capture);
      listeners[type] = (listeners[type] || []).filter((l) => !(l.fn === fn && l.capture === cap));
    },
    fire(type) { (listeners[type] || []).slice().forEach((l) => l.fn({ type })); },
    count() { return Object.values(listeners).reduce((n, a) => n + a.length, 0); },
  };
}

// fakeClock runs timers only when the test advances it.
function fakeClock() {
  let now = 0, seq = 0;
  const timers = new Map();
  return {
    setTimeout(fn, ms) { const id = ++seq; timers.set(id, { fn, at: now + ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
    advance(ms) {
      now += ms;
      for (const [id, t] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
        if (t.at <= now && timers.has(id)) { timers.delete(id); t.fn(); }
      }
    },
    pending() { return timers.size; },
  };
}

function load() {
  const win = fakeWindow();
  const ctx = vm.createContext({ window: win, URLSearchParams });
  vm.runInContext(SRC, ctx, { filename: 'deep-link-scroll.js' });
  assert.ok(win.DeepLinkScroll, 'window.DeepLinkScroll');
  const clock = fakeClock();
  const dls = win.DeepLinkScroll.create({ win, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, delayMs: 300 });
  return { win, clock, dls };
}

console.log('\n=== deep-link-scroll.js ===');

test('the first render of a deep link scrolls once, after the delay', () => {
  const { clock, dls } = load();
  let scrolls = 0;
  assert.strictEqual(dls.schedule('#/nodes/ab?section=node-antenna', () => scrolls++), true);
  clock.advance(299);
  assert.strictEqual(scrolls, 0, 'scrolled before the delay');
  clock.advance(1);
  assert.strictEqual(scrolls, 1);
});

test('a re-render of the same deep link (theme-refresh) does not scroll again', () => {
  const { clock, dls } = load();
  let scrolls = 0;
  dls.schedule('#/nodes/ab?section=node-antenna', () => scrolls++);
  clock.advance(300);
  assert.strictEqual(dls.schedule('#/nodes/ab?section=node-antenna', () => scrolls++), false);
  clock.advance(1000);
  assert.strictEqual(scrolls, 1, 'the re-render scrolled the page back');
});

test('a re-render inside the delay keeps the one pending scroll', () => {
  const { clock, dls } = load();
  const calls = [];
  dls.schedule('#/nodes/ab?section=node-antenna', () => calls.push('first'));
  clock.advance(100);
  dls.schedule('#/nodes/ab?section=node-antenna', () => calls.push('second'));
  clock.advance(1000);
  assert.deepStrictEqual(calls, ['first']);
});

for (const type of ['pointerdown', 'touchstart', 'wheel', 'keydown']) {
  test(`${type} before the delay cancels the pending scroll`, () => {
    const { win, clock, dls } = load();
    let scrolls = 0;
    dls.schedule('#/nodes/ab?section=node-antenna', () => scrolls++);
    clock.advance(150);
    win.fire(type);
    clock.advance(1000);
    assert.strictEqual(scrolls, 0, 'scrolled after the user touched the page');
    assert.strictEqual(win.count(), 0, 'input listeners left behind');
    // ...and the re-render that follows does not bring it back.
    dls.schedule('#/nodes/ab?section=node-antenna', () => scrolls++);
    clock.advance(1000);
    assert.strictEqual(scrolls, 0);
  });
}

test('input after the scroll ran changes nothing and no listener is left', () => {
  const { win, clock, dls } = load();
  let scrolls = 0;
  dls.schedule('#/nodes/ab?section=node-antenna', () => scrolls++);
  clock.advance(300);
  assert.strictEqual(win.count(), 0, 'input listeners left after the scroll');
  win.fire('touchstart');
  assert.strictEqual(scrolls, 1);
});

test('the input listeners are capturing and passive (they never block a scroll or tap)', () => {
  const win = fakeWindow();
  const seen = [];
  const add = win.addEventListener;
  win.addEventListener = (type, fn, opts) => { seen.push([type, opts && opts.capture, opts && opts.passive]); add(type, fn, opts); };
  const ctx = vm.createContext({ window: win, URLSearchParams });
  vm.runInContext(SRC, ctx);
  const clock = fakeClock();
  win.DeepLinkScroll.create({ win, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, delayMs: 300 }).schedule('k', () => {});
  assert.deepStrictEqual(seen.map((s) => s[0]).sort(), ['keydown', 'pointerdown', 'touchstart', 'wheel']);
  assert.ok(seen.every((s) => s[1] === true && s[2] === true), JSON.stringify(seen));
});

test('another deep link (another node or section) scrolls, and replaces a pending one', () => {
  const { clock, dls } = load();
  const calls = [];
  dls.schedule('#/nodes/ab?section=node-antenna', () => calls.push('antenna'));
  clock.advance(100);
  assert.strictEqual(dls.schedule('#/nodes/ab?section=node-packets', () => calls.push('packets')), true);
  clock.advance(1000);
  assert.deepStrictEqual(calls, ['packets']);
  dls.schedule('#/nodes/cd?section=node-antenna', () => calls.push('other node'));
  clock.advance(300);
  assert.deepStrictEqual(calls, ['packets', 'other node']);
});

test('reset() (the page left) cancels a pending scroll and lets the same link scroll again', () => {
  const { win, clock, dls } = load();
  let scrolls = 0;
  dls.schedule('#/nodes/ab?section=node-antenna', () => scrolls++);
  dls.reset();
  clock.advance(1000);
  assert.strictEqual(scrolls, 0, 'a scroll after the page was left');
  assert.strictEqual(clock.pending(), 0);
  assert.strictEqual(win.count(), 0);
  dls.schedule('#/nodes/ab?section=node-antenna', () => scrolls++);
  clock.advance(300);
  assert.strictEqual(scrolls, 1);
});

// F6 (review PR#1166): a link to the hash the page is already on fires no
// hashchange, so a second tap did nothing. retap() scrolls instead.
function retapFixture(href, hash, withSection, extra) {
  const scrolled = [];
  const link = { getAttribute: (n) => (n === 'href' ? href : null) };
  const ev = Object.assign({ button: 0, target: { closest: (sel) => (sel === 'a[data-section-link]' ? link : null) }, prevented: false, preventDefault() { this.prevented = true; } }, extra);
  const doc = { getElementById: (id) => (withSection === id ? { scrollIntoView: (o) => scrolled.push([id, o]) } : null) };
  const win = load().win;
  return { ev, scrolled, run: () => win.DeepLinkScroll.retap(ev, { hash, doc }) };
}

test('retap: a tap on a section link to the current hash scrolls to the section and cancels the no-op navigation', () => {
  const f = retapFixture('#/nodes/ab?section=node-antenna', '#/nodes/ab?section=node-antenna', 'node-antenna');
  assert.strictEqual(f.run(), true);
  assert.strictEqual(f.ev.prevented, true);
  assert.strictEqual(JSON.stringify(f.scrolled), JSON.stringify([['node-antenna', { behavior: 'smooth', block: 'start' }]]));
});

test('retap: a link to another hash is left to the router', () => {
  const f = retapFixture('#/nodes/ab?section=node-antenna', '#/nodes/ab?section=node-packets', 'node-antenna');
  assert.strictEqual(f.run(), false);
  assert.strictEqual(f.ev.prevented, false);
  assert.strictEqual(f.scrolled.length, 0);
  const g = retapFixture('#/nodes/ab?section=node-antenna', '#/nodes/cd?section=node-antenna', 'node-antenna');
  assert.strictEqual(g.run(), false, 'another node, same section');
});

test('retap: no section element (or a click elsewhere) is left alone', () => {
  const f = retapFixture('#/nodes/ab?section=node-antenna', '#/nodes/ab?section=node-antenna', null);
  assert.strictEqual(f.run(), false);
  assert.strictEqual(f.ev.prevented, false);
  const win = load().win;
  assert.strictEqual(win.DeepLinkScroll.retap({ target: { closest: () => null }, preventDefault() { throw new Error('x'); } }, { hash: '', doc: {} }), false);
});

// F3 (review PR#1174): a modified click (new tab, new window, download) or
// a middle/right button is the browser's, never a re-tap.
test('retap: a modifier key or a non-primary button is left to the browser', () => {
  const H = '#/nodes/ab?section=node-antenna';
  for (const extra of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }, { button: 2 }]) {
    const f = retapFixture(H, H, 'node-antenna', extra);
    assert.strictEqual(f.run(), false, JSON.stringify(extra));
    assert.strictEqual(f.ev.prevented, false, 'preventDefault on ' + JSON.stringify(extra));
    assert.strictEqual(f.scrolled.length, 0, 'scrolled on ' + JSON.stringify(extra));
  }
});

console.log(`\ntest-deep-link-scroll.js: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
