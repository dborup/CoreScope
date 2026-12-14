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
 * gives way, and the bar pads the popup as data-map-chrome. The map credit
 * (.leaflet-control-attribution) never gives way, even when marked: the
 * tile providers' terms (#1273 review F1). A content change is checked in
 * a microtask, once Leaflet has laid the popup out and placed it (F4).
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
const queue = [];
function test(name, fn) { queue.push([name, fn]); }
async function run() {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✅ ' + name); }
    catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
  }
}
// Lets the microtasks queued so far (yieldToPopups' deferred check) run.
const settle = () => new Promise(r => setTimeout(r, 0));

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
function el(rect, attrs0, classes) {
  const attrs = Object.assign({}, attrs0);
  return {
    rect,
    classList: { contains: c => (classes || []).indexOf(c) >= 0 },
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

test('yieldToPopups: re-checked when the content grows and after the map moves; once given way, stays until close', async () => {
  const s = setup();
  F.yieldToPopups(s.map);
  const p = s.popup(R(300, 20, 460, 120));
  p.openOn();
  assert(!yielded(s.bar) && !yielded(s.legend));
  p.box.rect.bottom = 200; // the zones arrived: the popup grew over the legend
  p.box.rect.right = 500;
  p.fire('contentupdate');
  await settle();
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

// Leaflet 1.9.4's update() fires 'contentupdate' from _updateContent,
// before _updateLayout and _updatePosition (#1273 review F4): measured
// then, the popup still has its old size and place.
test('yieldToPopups: a content change is measured after Leaflet lays the popup out and places it', async () => {
  const s = setup();
  F.yieldToPopups(s.map);
  const p = s.popup(R(300, 20, 460, 120));
  p.openOn();
  // update(): content first, then layout and position in the same task;
  // the popup widened and moved down over the bar without a pan.
  p.fire('contentupdate');
  p.box.rect.left = 100; p.box.rect.bottom = 260;
  await settle();
  assert(yielded(s.bar), 'the bar was measured against the popup before its layout');
  p.close();
  // The reverse: the old box overlapped the legend, the laid-out one does not.
  const q = s.popup(R(470, 150, 600, 200));
  q.openOn();
  assert(yielded(s.legend), 'precondition: the old box covers the legend');
  q.close();
  const r = s.popup(R(470, 150, 600, 200));
  r.open = true; r.box.rect.top = 20; r.box.rect.bottom = 100; // open, clear
  s.map.fire('popupopen', { popup: r });
  r.box.rect.top = 150; r.box.rect.bottom = 200; // stale box during contentupdate
  r.fire('contentupdate');
  r.box.rect.top = 20; r.box.rect.bottom = 100;  // laid out: clear again
  await settle();
  assert(!yielded(s.legend), 'the legend gave way to the popup\'s stale box');
  r.close();
});

test('yieldToPopups: several content changes in one task are checked once, and none after close', async () => {
  const s = setup();
  F.yieldToPopups(s.map);
  const p = s.popup(R(300, 20, 460, 120));
  p.openOn();
  let reads = 0;
  const get = p.box.getBoundingClientRect;
  p.box.getBoundingClientRect = () => { reads++; return get(); };
  p.fire('contentupdate'); p.fire('contentupdate'); p.fire('contentupdate');
  await settle();
  assert.strictEqual(reads, 1, 'checks after three content changes');
  // A later content change in a later task is checked again.
  p.fire('contentupdate');
  p.box.rect.bottom = 260; p.box.rect.left = 100;
  await settle();
  assert(yielded(s.bar), 'a second deferred check never ran');
  p.close();
  p.box.rect.bottom = 120; p.box.rect.left = 300;
  p.openOn();
  assert(!yielded(s.bar));
  p.fire('contentupdate');
  p.box.rect.bottom = 260; p.box.rect.left = 100;
  p.close();
  await settle();
  assert(!yielded(s.bar), 'a check queued before close marked the bar after it');
});

// #1273 review F1: the base map's credit must always show
// (map-tile-providers.js; OSM, CARTO, "Powered by Esri"). On Live it sits
// in Leaflet's bottom-right corner, which rests on the VCR bar; while the
// bar gives way the page drops the corner to the map's bottom edge.
function creditPage(o) {
  o = o || {};
  const bar = el(Object.assign({}, o.bar || BAR), { 'data-map-chrome': '', 'data-map-yield': '' });
  const cornerY = o.cornerY != null ? o.cornerY : BAR.top;
  const corner = { classList: { contains: c => c === 'leaflet-bottom' }, getBoundingClientRect: () => ({ left: 0, right: 740, top: cornerY, bottom: cornerY }) };
  // At 740x360 with the monument overlay on, wider than a quarter of the map.
  const credit = el(R(442, cornerY - 15, 740, cornerY), o.marked ? { 'data-map-yield': '' } : {}, ['leaflet-control', 'leaflet-control-attribution']);
  credit.parentNode = corner;
  const pg = page([bar, credit]);
  const map = mapOn(pg.doc);
  map.getContainer().querySelectorAll = sel => {
    if (sel === '.leaflet-control' || sel === '.leaflet-bottom .leaflet-control') return [credit];
    throw new Error('unexpected selector ' + sel);
  };
  return { bar, credit, map, view: pg.view };
}

test('the map credit never gives way, even marked data-map-yield', async () => {
  const s = creditPage({ marked: true });
  F.yieldToPopups(s.map);
  const p = popupOn(s.map, R(300, 35, 740, 295)); // an unfitted popup over the bar and the credit
  p.openOn();
  assert(yielded(s.bar), 'precondition: the bar gives way');
  assert(!yielded(s.credit), 'the credit gave way on popupopen');
  s.map.fire('moveend');
  p.fire('contentupdate');
  await settle();
  assert(!yielded(s.credit), 'the credit gave way on a re-check');
  p.close();
});

test('a popup over the credit on the bar, but not the bar, makes the bar give way (the credit drops clear of it)', () => {
  const s = creditPage();
  F.yieldToPopups(s.map);
  const p = popupOn(s.map, R(400, 35, 700, 240)); // ends 7 px into the credit (233-248), above the bar (248)
  p.openOn();
  assert(yielded(s.bar), 'the bar stayed, so the credit stays on the popup');
  assert(!yielded(s.credit));
  p.close();
  assert(!yielded(s.bar));
  const q = popupOn(s.map, R(100, 35, 400, 240)); // beside the credit, above the bar
  q.openOn();
  assert(!yielded(s.bar), 'the bar gave way to a popup clear of it and of the credit');
  q.close();
});

test('popupRoomAt on a short screen counts the credit at the map\'s bottom edge, where it lands while the bar is away', () => {
  const s = creditPage();
  F.yieldToPopups(s.map);
  const pop = { options: { maxWidth: 260 } };
  const short = F.popupRoomAt(s.map, pop, { x: 620, y: 200 }, false);
  assert.strictEqual(short.autoPanPaddingBottomRight[1], 15 + F.GAP, 'the credit was not counted at the bottom edge');
  assert.strictEqual(short.maxHeight, 302 - 2 * F.GAP - 15 - F.POPUP_EXTRA_H);
  // On a taller screen nothing drops: the credit on the bar pads the popup.
  s.view.short = false;
  const tall = F.popupRoomAt(s.map, pop, { x: 620, y: 200 }, false);
  assert.strictEqual(tall.autoPanPaddingBottomRight[1], 302 - (BAR.top - 15) + F.GAP, 'the credit on the bar on a taller screen');
});

test('a corner that rests on nothing (kiosk: the bar is display:none) does not drop and makes nothing give way', () => {
  const s = creditPage({ bar: R(0, 0, 0, 0), cornerY: 290 });
  F.yieldToPopups(s.map);
  const room = F.popupRoomAt(s.map, { options: { maxWidth: 260 } }, { x: 620, y: 200 }, false);
  assert.strictEqual(room.autoPanPaddingBottomRight[1], 302 - 275 + F.GAP, 'the credit moved in the room count');
  const p = popupOn(s.map, R(400, 35, 700, 285));
  p.openOn();
  assert(!yielded(s.bar) && !yielded(s.credit));
  p.close();
});

test('restsOn: an overlay whose top edge is within 1 px of the corner\'s bottom edge', () => {
  assert.deepStrictEqual(Array.from(F.restsOn(248, [BAR, R(0, 249, 740, 302), R(0, 250, 740, 302), LEGEND, R(0, 248, 0, 302)])), [0, 1]);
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

run().then(() => {
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
});
