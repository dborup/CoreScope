/**
 * #1280 — unit tests: Live's feed gives way to a map popup on a short
 * landscape screen, by the one MapChromeFit rule #1273 added.
 *
 * On a landscape phone (740x360) Live's feed covered the left ~120 px of a
 * map popup. The feed is now marked data-map-yield (and not
 * data-map-chrome: as chrome it would be a wall that pushes the popup under
 * the control row, see the PR). MapChromeFit.yieldToPopups, installed once
 * on the Live map, makes it give way while an open popup overlaps it on a
 * short screen; on a taller screen it never does. The mechanism itself
 * (covering, yieldsNow, yieldToPopups, popupRoomAt skipping) is tested in
 * test-issue-1273-map-yield.js; this file pins how Live opts the feed in.
 *
 * The real files are read; nothing is copied.
 *
 * Runs via: node test-issue-1280-map-yield.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

const LIVE_JS = fs.readFileSync(path.join(__dirname, 'public', 'live.js'), 'utf8');
const LIVE_CSS = fs.readFileSync(path.join(__dirname, 'public', 'live.css'), 'utf8');
const attr = (tag, name) => new RegExp('\\s' + name + '(\\s|>|=)').test(tag);

console.log('\n=== #1280 Live feed gives way to a map popup ===\n');

test('public/live.js marks #liveFeed data-map-yield, not data-map-chrome', () => {
  const tag = LIVE_JS.match(/<div[^>]*\bid="liveFeed"[^>]*>/);
  assert.ok(tag, '#liveFeed not found');
  assert.ok(attr(tag[0], 'data-map-yield'), 'no data-map-yield on ' + tag[0]);
  assert.ok(!attr(tag[0], 'data-map-chrome'), 'the feed is data-map-chrome: ' + tag[0]);
});

test('public/live.js installs yieldToPopups on the Live map exactly once', () => {
  const calls = LIVE_JS.match(/MapChromeFit\.yieldToPopups\(map\)/g) || [];
  assert.strictEqual(calls.length, 1, 'yieldToPopups(map) calls: ' + calls.length);
});

test('public/live.css hides the feed while it gives way (not hit-testable)', () => {
  const rule = LIVE_CSS.match(/\.live-feed\[data-map-yielded\]\s*\{([^}]*)\}/);
  assert.ok(rule, 'no .live-feed[data-map-yielded] rule');
  for (const decl of [/visibility:\s*hidden/, /pointer-events:\s*none/, /opacity:\s*0\b/]) {
    assert.ok(decl.test(rule[1]), decl + ' missing in ' + rule[1]);
  }
});

// #1280 review N1: "Show feed" while a popup is open re-runs the check.
test('public/live.js: "Show feed" re-checks the give-way rule while a popup is open, measured without the slide-in', () => {
  const h = LIVE_JS.match(/feedShowBtn\.addEventListener\('click', \(\) => \{([\s\S]*?)\n    \}\);/);
  assert.ok(h, 'no #feedShowBtn click handler');
  const body = h[1];
  assert.ok(/MapChromeFit/.test(body) && /\.popupYields\(map\)/.test(body), 'the handler does not ask popupYields(map)');
  const show = body.indexOf("feedEl.classList.remove('hidden')"), off = body.indexOf("style.transition = 'none'"),
    re = body.indexOf('recheckYield(map)'), back = body.indexOf("style.transition = ''");
  assert.ok(off >= 0 && off < show && show < re && re < back, 'order: transition off, show, recheck, transition back');
  assert.strictEqual((body.slice(show, back).match(/void feedEl\.offsetWidth/g) || []).length, 2, 'a reflow before and after the recheck');
});

const vm = require('vm');
const F = (() => {
  const ctx = { window: {}, Math, Array, Promise };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', 'map-chrome-fit.js'), 'utf8'), ctx);
  return ctx.window.MapChromeFit;
})();

test('MapChromeFit.popupYields / recheckYield: a feed shown while a popup is open gives way on the recheck', () => {
  const box = (l, t, r, b) => ({ left: l, top: t, right: r, bottom: b, width: r - l, height: b - t });
  const attrs = { 'data-map-yield': '' };
  let feedRect = box(-268, 133, 12, 222); // collapsed, slid out
  const feed = {
    classList: { contains: () => false }, getBoundingClientRect: () => feedRect,
    hasAttribute: k => k in attrs, setAttribute: (k, v) => { attrs[k] = v; }, removeAttribute: k => { delete attrs[k]; },
  };
  const view = { matchMedia: () => ({ matches: true }) };
  const doc = { defaultView: view, querySelectorAll: sel => (sel === '[data-map-yield]' ? [feed] : []) };
  const container = { ownerDocument: doc, querySelectorAll: () => [], getBoundingClientRect: () => box(0, 0, 740, 302) };
  const h = {};
  const map = { getContainer: () => container,
    on: (t, fn) => { t.split(' ').forEach(x => (h[x] = h[x] || []).push(fn)); return map; },
    fire: (t, e) => (h[t] || []).forEach(fn => fn(e)) };
  assert.strictEqual(F.popupYields(map), false, 'without yieldToPopups');
  F.recheckYield(map); // a no-op
  F.yieldToPopups(map);
  assert.strictEqual(F.popupYields(map), false, 'no popup open');
  let open = true;
  const popup = { isOpen: () => open, getElement: () => ({ getBoundingClientRect: () => box(165, 35, 426, 268) }), on() {}, off() {} };
  map.fire('popupopen', { popup });
  assert.strictEqual(F.popupYields(map), true);
  assert(!('data-map-yielded' in attrs), 'the collapsed feed gave way');
  feedRect = box(12, 133, 292, 222); // shown
  F.recheckYield(map);
  assert('data-map-yielded' in attrs, 'the shown feed did not give way on the recheck');
  view.matchMedia = () => ({ matches: false });
  assert.strictEqual(F.popupYields(map), false, 'a taller screen');
  open = false;
  view.matchMedia = () => ({ matches: true });
  assert.strictEqual(F.popupYields(map), false, 'the popup closed');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
