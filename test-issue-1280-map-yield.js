/**
 * #1280 — unit tests: page overlays that give way to a map popup.
 *
 * On a landscape phone (740x360) Live's feed covered the left ~120 px of a
 * map popup. public/map-chrome-fit.js now has covering() (pure) and
 * yieldToPopups(map): while an open popup overlaps an overlay marked
 * data-map-yield, the overlay gets data-map-yielded until the popup closes.
 *
 * The real file runs in a vm sandbox; nothing is copied. The map, the
 * popup and the document are small fakes with Leaflet's event surface
 * (on/off/fire, isOpen, getElement). The rectangles are the ones measured
 * in Chromium at 740x360 on Live (viewport coordinates).
 *
 * Runs via: node test-issue-1280-map-yield.js
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

const F = (() => {
  const ctx = { window: {}, Math, Array };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', 'map-chrome-fit.js'), 'utf8'), ctx);
  return ctx.window.MapChromeFit;
})();
const R = (left, top, right, bottom) => ({ left, top, right, bottom });

// Live at 740x360: the feed, the legend and a monument popup after auto-pan.
const FEED = R(12, 133, 292, 222);
const LEGEND = R(468, 188, 728, 222);
const POPUP = R(165, 35, 426, 268);

test('covering: the feed overlaps the popup, the legend beside it does not', () => {
  assert.deepStrictEqual(Array.from(F.covering(POPUP, [FEED, LEGEND])), [0]);
});

test('covering: touching edges and empty boxes overlap nothing', () => {
  assert.deepStrictEqual(Array.from(F.covering(POPUP, [R(0, 0, 165, 300), R(426, 0, 500, 300), R(200, 268, 300, 300)])), []);
  assert.deepStrictEqual(Array.from(F.covering(POPUP, [R(200, 100, 200, 200), R(0, 0, 0, 0)])), [], 'a display:none box');
  assert.deepStrictEqual(Array.from(F.covering(R(0, 0, 0, 0), [FEED])), [], 'an empty popup');
});

// ── yieldToPopups with fakes ────────────────────────────────────────────
function emitter(o) {
  const h = {};
  o.on = (types, fn) => { types.split(' ').forEach(t => (h[t] = h[t] || []).push(fn)); return o; };
  o.off = (types, fn) => { types.split(' ').forEach(t => { h[t] = (h[t] || []).filter(f => f !== fn); }); return o; };
  o.fire = (t, e) => { (h[t] || []).slice().forEach(fn => fn(Object.assign({ type: t }, e))); return o; };
  o.listeners = t => (h[t] || []).length;
  return o;
}
function el(rect) {
  const attrs = {};
  return {
    rect,
    getBoundingClientRect: () => Object.assign({ width: rect.right - rect.left, height: rect.bottom - rect.top }, rect),
    setAttribute: (k, v) => { attrs[k] = v; },
    removeAttribute: k => { delete attrs[k]; },
    hasAttribute: k => k in attrs,
  };
}
function setup() {
  const feed = el(Object.assign({}, FEED)), legend = el(Object.assign({}, LEGEND));
  const yielding = [feed, legend];
  const doc = {
    querySelectorAll: (sel) => {
      if (sel === '[data-map-yield]') return yielding;
      if (sel === '[data-map-yielded]') return yielding.filter(e => e.hasAttribute('data-map-yielded'));
      throw new Error('unexpected selector ' + sel);
    },
  };
  const map = emitter({ getContainer: () => ({ ownerDocument: doc }) });
  function popup(rect) {
    const p = emitter({ open: false, box: el(rect) });
    p.isOpen = () => p.open;
    p.getElement = () => p.box;
    p.openOn = () => { p.open = true; map.fire('popupopen', { popup: p }); };
    p.close = () => { p.open = false; map.fire('popupclose', { popup: p }); };
    return p;
  }
  return { feed, legend, map, popup };
}
const yielded = e => e.hasAttribute('data-map-yielded');

test('yieldToPopups: an overlapping overlay gives way while the popup is open, and comes back on close', () => {
  const s = setup();
  assert.strictEqual(F.yieldToPopups(s.map), s.map);
  const p = s.popup(Object.assign({}, POPUP));
  p.openOn();
  assert(yielded(s.feed), 'feed under the popup did not give way');
  assert(!yielded(s.legend), 'the legend beside the popup gave way');
  p.close();
  assert(!yielded(s.feed) && !yielded(s.legend), 'not restored on close');
  assert.strictEqual(p.listeners('contentupdate'), 0, 'contentupdate listener left on a closed popup');
});

test('yieldToPopups: a popup clear of every overlay hides nothing', () => {
  const s = setup();
  F.yieldToPopups(s.map);
  const p = s.popup(R(300, 20, 460, 150));
  p.openOn();
  assert(!yielded(s.feed) && !yielded(s.legend));
});

test('yieldToPopups: re-checked when the content grows and after the map moves; once given way, stays until close', () => {
  const s = setup();
  F.yieldToPopups(s.map);
  const p = s.popup(R(300, 20, 460, 120));
  p.openOn();
  assert(!yielded(s.feed) && !yielded(s.legend));
  p.box.rect.bottom = 200; // the zones arrived: the popup grew over the legend
  p.box.rect.right = 500;
  p.fire('contentupdate');
  assert(yielded(s.legend), 'legend not re-checked on contentupdate');
  p.box.rect.left = 150; p.box.rect.right = 300; // auto-pan moved it left, over the feed
  s.map.fire('moveend');
  assert(yielded(s.feed), 'feed not re-checked on moveend');
  assert(yielded(s.legend), 'the legend came back while the popup is still open (flicker)');
  p.close();
  assert(!yielded(s.feed) && !yielded(s.legend));
});

test('yieldToPopups: moving the map with no popup open does nothing; installing twice adds one set of handlers', () => {
  const s = setup();
  F.yieldToPopups(s.map);
  F.yieldToPopups(s.map);
  assert.strictEqual(s.map.listeners('popupopen'), 1);
  s.map.fire('moveend');
  assert(!yielded(s.feed));
  // Leaflet's openOn closes the open popup first (popupclose, then
  // popupopen): the feed comes back, and stays if the new popup is clear.
  const a = s.popup(Object.assign({}, POPUP)), b = s.popup(R(600, 20, 700, 100));
  a.openOn();
  assert(yielded(s.feed));
  a.close();
  b.openOn();
  assert(!yielded(s.feed), 'the feed stayed hidden for a popup clear of it');
  b.close();
  // A popup with autoClose: false can close after a newer one opened: that
  // stale close restores nothing while the newer popup is open.
  const c = s.popup(R(600, 20, 700, 100)), d = s.popup(Object.assign({}, POPUP));
  c.openOn();
  d.openOn();
  assert(yielded(s.feed));
  c.close();
  assert(yielded(s.feed), 'a stale close restored the feed under the open popup');
  d.close();
  assert(!yielded(s.feed));
});

test('yieldToPopups: no map is a no-op', () => {
  assert.strictEqual(F.yieldToPopups(null), null);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
