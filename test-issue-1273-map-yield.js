/**
 * #1273 — unit tests: page overlays that give way to a map popup on a
 * short screen.
 *
 * On a landscape phone Live's map is about 300 px tall. Counted as chrome,
 * the VCR bar (and the credit on top of it) left a popup at 568x320 less
 * room than one monument zone. public/map-chrome-fit.js now has covering()
 * (pure), yieldsNow(map) and yieldToPopups(map): on a short screen
 * (SHORT_SCREEN) an overlay marked data-map-yield takes no room from a
 * popup (popupRoomAt skips it) and, while an open popup overlaps it, gets
 * data-map-yielded until the popup closes. On a taller screen nothing
 * gives way, and the bar pads the popup as data-map-chrome.
 *
 * The real file runs in a vm sandbox; nothing is copied. The map, the
 * popup and the document are small fakes with Leaflet's event surface
 * (on/off/fire, isOpen, getElement) and a matchMedia the test flips. The
 * rectangles are the ones measured in Chromium on Live (viewport
 * coordinates, the map at 0,0).
 *
 * Runs via: node test-issue-1273-map-yield.js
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

// Live at 740x360: the VCR bar, the credit on it, the legend and a
// monument popup after auto-pan. LEGEND stands in for an overlay the popup
// does not reach.
const BAR = R(0, 248, 740, 302);    // the VCR bar
const CREDIT = R(568, 233, 740, 248);
const LEGEND = R(468, 188, 728, 222);
const POPUP = R(165, 35, 426, 268);

console.log('\n=== #1273 overlays that give way to a popup on a short screen ===\n');

test('covering: the bar overlaps the popup, the legend and the credit beside it do not', () => {
  assert.deepStrictEqual(Array.from(F.covering(POPUP, [BAR, LEGEND, CREDIT])), [0]);
});

test('covering: touching edges and empty boxes overlap nothing', () => {
  assert.deepStrictEqual(Array.from(F.covering(POPUP, [R(0, 0, 165, 300), R(426, 0, 500, 300), R(200, 268, 300, 300)])), []);
  assert.deepStrictEqual(Array.from(F.covering(POPUP, [R(164, 0, 166, 36)])), [0], 'one pixel of overlap counts');
  assert.deepStrictEqual(Array.from(F.covering(POPUP, [R(200, 100, 200, 200), R(0, 0, 0, 0)])), [], 'a display:none box');
  assert.deepStrictEqual(Array.from(F.covering(R(0, 0, 0, 0), [BAR])), [], 'an empty popup');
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
function el(rect, attrs0) {
  const attrs = Object.assign({}, attrs0);
  return {
    rect,
    getBoundingClientRect: () => Object.assign({ width: rect.right - rect.left, height: rect.bottom - rect.top }, rect),
    setAttribute: (k, v) => { attrs[k] = v; },
    removeAttribute: k => { delete attrs[k]; },
    hasAttribute: k => k in attrs,
    contains: () => false,
  };
}
// A document holding `els`, and a window whose matchMedia answers `short`
// for MapChromeFit.SHORT_SCREEN (and throws for any other query).
function page(els) {
  const view = { short: true };
  view.matchMedia = (q) => {
    if (q !== F.SHORT_SCREEN) throw new Error('unexpected media query ' + q);
    return { matches: view.short };
  };
  const doc = {
    defaultView: view,
    querySelectorAll: (sel) => {
      if (sel === '[data-map-yield]') return els.filter(e => e.hasAttribute('data-map-yield'));
      if (sel === '[data-map-yielded]') return els.filter(e => e.hasAttribute('data-map-yielded'));
      if (sel.indexOf('[data-map-chrome]') >= 0) {
        return els.filter(e => e.hasAttribute('data-map-chrome') || (e.topNav && sel.split(',').map(x => x.trim()).indexOf('.top-nav') >= 0));
      }
      throw new Error('unexpected selector ' + sel);
    },
  };
  return { view, doc };
}
function mapOn(doc) {
  const container = {
    ownerDocument: doc,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 740, bottom: 302, width: 740, height: 302 }),
  };
  return emitter({ getContainer: () => container, latLngToContainerPoint: p => ({ x: p.x, y: p.y }) });
}
function popupOn(map, rect) {
  const p = emitter({ open: false, box: el(rect), options: { maxWidth: 260 } });
  p.isOpen = () => p.open;
  p.getElement = () => p.box;
  p.openOn = () => { p.open = true; map.fire('popupopen', { popup: p }); };
  p.close = () => { p.open = false; map.fire('popupclose', { popup: p }); };
  return p;
}
function setup() {
  const bar = el(Object.assign({}, BAR), { 'data-map-yield': '' });
  const legend = el(Object.assign({}, LEGEND), { 'data-map-yield': '' });
  const pg = page([bar, legend]);
  const map = mapOn(pg.doc);
  return { bar, legend, map, view: pg.view, popup: rect => popupOn(map, rect) };
}
const yielded = e => e.hasAttribute('data-map-yielded');

test('yieldToPopups: an overlapping overlay gives way while the popup is open, and comes back on close', () => {
  const s = setup();
  assert.strictEqual(F.yieldToPopups(s.map), s.map);
  const p = s.popup(Object.assign({}, POPUP));
  p.openOn();
  assert(yielded(s.bar), 'the bar under the popup did not give way');
  assert(!yielded(s.legend), 'the legend beside the popup gave way');
  p.close();
  assert(!yielded(s.bar) && !yielded(s.legend), 'not restored on close');
  assert.strictEqual(p.listeners('contentupdate'), 0, 'contentupdate listener left on a closed popup');
});

test('yieldToPopups: a popup clear of every overlay hides nothing', () => {
  const s = setup();
  F.yieldToPopups(s.map);
  const p = s.popup(R(300, 20, 460, 150));
  p.openOn();
  assert(!yielded(s.bar) && !yielded(s.legend));
});

test('yieldToPopups: re-checked when the content grows and after the map moves; once given way, stays until close', () => {
  const s = setup();
  F.yieldToPopups(s.map);
  const p = s.popup(R(300, 20, 460, 120));
  p.openOn();
  assert(!yielded(s.bar) && !yielded(s.legend));
  p.box.rect.bottom = 200; // the zones arrived: the popup grew over the legend
  p.box.rect.right = 500;
  p.fire('contentupdate');
  assert(yielded(s.legend), 'legend not re-checked on contentupdate');
  assert(!yielded(s.bar));
  p.box.rect.top = 80; p.box.rect.bottom = 260; // auto-pan moved it down, over the bar
  p.box.rect.left = 100; p.box.rect.right = 300; // and off the legend
  s.map.fire('moveend');
  assert(yielded(s.bar), 'bar not re-checked on moveend');
  assert(yielded(s.legend), 'the legend came back while the popup is still open (flicker)');
  p.close();
  assert(!yielded(s.bar) && !yielded(s.legend));
});

test('yieldToPopups: moving the map with no popup open does nothing; installing twice adds one set of handlers', () => {
  const s = setup();
  F.yieldToPopups(s.map);
  F.yieldToPopups(s.map);
  assert.strictEqual(s.map.listeners('popupopen'), 1);
  s.map.fire('moveend');
  assert(!yielded(s.bar));
  // Leaflet's openOn closes the open popup first (popupclose, then
  // popupopen): the bar comes back, and stays if the new popup is clear.
  const a = s.popup(Object.assign({}, POPUP)), b = s.popup(R(600, 20, 700, 100));
  a.openOn();
  assert(yielded(s.bar));
  a.close();
  b.openOn();
  assert(!yielded(s.bar), 'the bar stayed hidden for a popup clear of it');
  b.close();
  // A popup with autoClose: false can close after a newer one opened: that
  // stale close restores nothing while the newer popup is open.
  const c = s.popup(R(600, 20, 700, 100)), d = s.popup(Object.assign({}, POPUP));
  c.openOn();
  d.openOn();
  assert(yielded(s.bar));
  c.close();
  assert(yielded(s.bar), 'a stale close restored the bar under the open popup');
  d.close();
  assert(!yielded(s.bar));
});

test('yieldToPopups: no map is a no-op', () => {
  assert.strictEqual(F.yieldToPopups(null), null);
  assert.strictEqual(F.yieldsNow(null), false);
});

test('on a taller screen nothing gives way, and yieldsNow is false', () => {
  const s = setup();
  F.yieldToPopups(s.map);
  s.view.short = false;
  assert.strictEqual(F.yieldsNow(s.map), false);
  const p = s.popup(Object.assign({}, POPUP));
  p.openOn();
  s.map.fire('moveend');
  assert(!yielded(s.bar) && !yielded(s.legend), 'an overlay gave way on a taller screen');
  p.close();
});

test('yieldsNow needs yieldToPopups on that map and a short screen', () => {
  const s = setup();
  assert.strictEqual(F.yieldsNow(s.map), false, 'yields without yieldToPopups');
  F.yieldToPopups(s.map);
  assert.strictEqual(F.yieldsNow(s.map), true);
  s.view.short = false;
  assert.strictEqual(F.yieldsNow(s.map), false);
});

test('a popup opened on a taller screen makes the bar give way once the screen turns short', () => {
  const s = setup();
  F.yieldToPopups(s.map);
  s.view.short = false;
  const p = s.popup(Object.assign({}, POPUP));
  p.openOn();
  assert(!yielded(s.bar));
  s.view.short = true;
  s.map.fire('resize');
  assert(yielded(s.bar), 'not re-checked on resize');
  p.close();
  assert(!yielded(s.bar));
});

test('closing restores only what this map marked (two maps on one page)', () => {
  const s = setup();
  const other = mapOn(s.map.getContainer().ownerDocument);
  F.yieldToPopups(s.map);
  F.yieldToPopups(other);
  const a = s.popup(Object.assign({}, POPUP));         // over the bar
  const b = popupOn(other, Object.assign({}, LEGEND)); // over the legend only
  a.openOn();
  b.openOn();
  assert(yielded(s.bar) && yielded(s.legend));
  b.close();
  assert(yielded(s.bar), 'the other map restored the bar this map hid');
  assert(!yielded(s.legend), 'the other map did not restore its own');
  a.close();
  assert(!yielded(s.bar));
});

test('an overlay marked by the page itself is not restored by a popup close', () => {
  const s = setup();
  F.yieldToPopups(s.map);
  s.legend.setAttribute('data-map-yielded', ''); // not this map's doing
  const p = s.popup(Object.assign({}, POPUP));
  p.openOn();
  p.close();
  assert(yielded(s.legend), 'restore() cleared an overlay this map never marked');
});

// popupRoomAt: a data-map-yield overlay that is also data-map-chrome (the
// VCR bar) pads the popup on a taller screen and takes no room on a short one.
test('popupRoomAt: the bar pads the popup on a taller screen, takes no room on a short one', () => {
  const bar = el(Object.assign({}, BAR), { 'data-map-chrome': '', 'data-map-yield': '' });
  const header = el(R(12, 8, 281, 27), { 'data-map-chrome': '' });
  const pg = page([bar, header]);
  const map = mapOn(pg.doc);
  F.yieldToPopups(map);
  const pop = { options: { maxWidth: 260 } };
  pg.view.short = false;
  const tall = F.popupRoomAt(map, pop, { x: 370, y: 200 }, false);
  assert.strictEqual(tall.autoPanPaddingBottomRight[1], 302 - BAR.top + F.GAP, 'bottom padding on a taller screen');
  pg.view.short = true;
  const short = F.popupRoomAt(map, pop, { x: 370, y: 200 }, false);
  assert.strictEqual(short.autoPanPaddingBottomRight[1], F.GAP, 'the bar padded the popup on a short screen');
  assert.strictEqual(short.autoPanPaddingTopLeft[1], 27 + F.GAP, 'the header (chrome, never yields) did not pad the popup');
  assert.strictEqual(short.maxHeight, 302 - 27 - 2 * F.GAP - F.POPUP_EXTRA_H);
});

test('popupRoomAt: the top nav over the map pads a popup from above; clipped to nothing when the map starts below it', () => {
  // Live's desktop map starts at the top of the window, under the nav.
  const nav = Object.assign(el(R(0, 0, 740, 52)), { topNav: true });
  const pg = page([nav]);
  const map = mapOn(pg.doc);
  pg.view.short = false;
  const r = F.popupRoomAt(map, { options: { maxWidth: 260 } }, { x: 370, y: 200 }, false);
  assert.strictEqual(r.autoPanPaddingTopLeft[1], 52 + F.GAP, 'top padding under the nav');
  // Map's map starts below the nav: its box clipped to the map is empty.
  nav.rect.top = -52; nav.rect.bottom = 0;
  const m = F.popupRoomAt(map, { options: { maxWidth: 260 } }, { x: 370, y: 200 }, false);
  assert.strictEqual(m.autoPanPaddingTopLeft[1], F.GAP, 'a nav above the map padded the popup');
});

test('a popup open while the screen turns tall (rotated to portrait) brings the bar back', () => {
  const s = setup();
  F.yieldToPopups(s.map);
  const p = s.popup(Object.assign({}, POPUP));
  p.openOn();
  assert(yielded(s.bar));
  s.view.short = false;
  s.map.fire('resize');
  assert(!yielded(s.bar), 'the bar stayed hidden on a tall screen');
  p.close();
});

test('fitList: the layer list stops above the bar on a short screen too (it never skips data-map-yield)', () => {
  const bar = el(Object.assign({}, BAR), { 'data-map-chrome': '', 'data-map-yield': '' });
  const pg = page([bar]);
  const map = mapOn(pg.doc);
  F.yieldToPopups(map);
  assert.strictEqual(F.yieldsNow(map), true);
  // The expanded layers control at the right, its list from y=130 down.
  const list = {
    scrollTop: 0, scrollHeight: 400, style: {}, classList: { add() {}, remove() {} },
    getBoundingClientRect: () => ({ left: 496, right: 730, top: 130, bottom: 530 }),
  };
  const box = {
    className: 'leaflet-control-layers leaflet-control-layers-expanded',
    querySelector: () => list,
    contains: () => false,
    getBoundingClientRect: () => ({ left: 496, right: 730, top: 120, bottom: 530 }),
  };
  F.fitList(map, { getContainer: () => box, _map: map });
  assert.strictEqual(list.style.height, (BAR.top - F.GAP - 130) + 'px');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
