/**
 * #1269 — unit tests: on a phone, Live's map popups got a 96 px window.
 *
 * public/map-chrome-fit.js popupRoom took each Leaflet control on its own.
 * Live stacks four of them on the right (zoom, layers, fullscreen,
 * controls) from y=74 to y=356 of a 502 px map, past the middle: the upper
 * boxes padded a popup from above, the lowest one from below, and the
 * popup was left MIN_POPUP. Controls stacked in a column now count as that
 * column, which is a wall like any column taller than half the map.
 *
 * The real file runs in a vm sandbox; nothing is copied. The rectangles
 * are the ones measured in Chromium at 375x560 and 360x640 (touch) and
 * 1280x800 on Live and Map, map-relative.
 *
 * Runs via: node test-issue-1269-popup-room-stack.js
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
const BOX_W = 260 + 47; // the monument popup's maxWidth plus Leaflet's box

// Live at 375x560: the map is 375x502 under the header (8..29, marked
// data-map-chrome); the credit sits on the VCR bar.
const LIVE_375 = { x: 375, y: 502 };
const LIVE_375_CHROME = [
  R(8, 8, 367, 29),        // the Live header
  R(313, 74, 365, 174),    // zoom
  R(317, 184, 365, 232),   // layers
  R(313, 242, 365, 294),   // fullscreen
  R(313, 304, 365, 356),   // controls
  R(182, 433, 375, 448),   // the credit
];

test('Live 375x560: the right column is a wall; the popup keeps the room between the header and the credit', () => {
  const r = F.popupRoom(LIVE_375, LIVE_375_CHROME, 187, BOX_W);
  assert.deepStrictEqual(Array.from(r.autoPanPaddingTopLeft), [F.GAP, 29 + F.GAP]);
  assert.deepStrictEqual(Array.from(r.autoPanPaddingBottomRight), [375 - 313 + F.GAP, 502 - 433 + F.GAP]);
  assert.strictEqual(r.maxHeight, 502 - (29 + F.GAP) - (502 - 433 + F.GAP) - F.POPUP_EXTRA_H);
  assert(r.maxHeight >= 0.4 * 560, 'under 40 % of the viewport: ' + r.maxHeight);
});

test('Live 360x640: the same column, a taller map', () => {
  const chrome = [R(8, 8, 352, 29), R(298, 74, 350, 174), R(302, 184, 350, 232), R(298, 242, 350, 294),
    R(298, 304, 350, 356), R(167, 513, 360, 528)];
  const r = F.popupRoom({ x: 360, y: 582 }, chrome, 180, BOX_W);
  assert.strictEqual(r.maxHeight, 582 - (29 + F.GAP) - (582 - 513 + F.GAP) - F.POPUP_EXTRA_H);
  assert(r.maxHeight >= 0.4 * 640, 'under 40 % of the viewport: ' + r.maxHeight);
});

test('the old budget: the same boxes one by one leave the popup MIN_POPUP (the bug)', () => {
  // Spaced 2 * GAP + 1 apart, the boxes are no longer one column: the
  // upper ones pad from above, the lowest from below, as before #1269.
  const apart = [R(313, 74, 365, 174), R(317, 191, 365, 239), R(313, 256, 365, 308), R(313, 325, 365, 377),
    R(182, 433, 375, 448)];
  assert.strictEqual(F.popupRoom(LIVE_375, apart, 187, BOX_W).maxHeight, F.MIN_POPUP);
});

test('Map 375x560: the zoom/layers column stays in the top half and pads the popup as before', () => {
  // Map's map is 375x398; zoom 10..110, layers 120..168, the gear, the credit.
  const chrome = [R(10, 10, 62, 110), R(10, 120, 58, 168), R(329, 10, 365, 46), R(128, 435, 375, 450)];
  const r = F.popupRoom({ x: 375, y: 450 - 52 }, chrome.map((c) => R(c.left, c.top, c.right, Math.min(c.bottom, 398))), 187, BOX_W);
  assert.deepStrictEqual(Array.from(r.autoPanPaddingTopLeft), [F.GAP, 168 + F.GAP]);
  assert.strictEqual(r.maxHeight, 398 - (168 + F.GAP) - F.GAP - F.POPUP_EXTRA_H);
});

test('Live 1280x800: a popup in the middle is padded by nothing, as before', () => {
  const chrome = [R(12, 64, 424, 91), R(1218, 74, 1270, 174), R(1222, 184, 1270, 232), R(1218, 242, 1270, 294),
    R(1218, 304, 1270, 356), R(1218, 366, 1270, 418), R(1066, 705, 1280, 721)];
  const r = F.popupRoom({ x: 1280, y: 800 }, chrome, 640, BOX_W);
  assert.deepStrictEqual(Array.from(r.autoPanPaddingTopLeft), [F.GAP, F.GAP]);
  assert.deepStrictEqual(Array.from(r.autoPanPaddingBottomRight), [1280 - 1218 + F.GAP, F.GAP]);
  assert.strictEqual(r.maxHeight, 800 - 2 * F.GAP - F.POPUP_EXTRA_H);
});

test('controls side by side (Live landscape) or barely sharing a column are not joined', () => {
  // 667x375 Live: zoom, layers and the toggles in one row at the top.
  const row = [R(361, 74, 413, 174), R(423, 74, 471, 122), R(483, 76, 531, 124), R(545, 76, 593, 124), R(605, 74, 657, 126)];
  const r = F.popupRoom({ x: 667, y: 317 }, row, 150, BOX_W);
  assert.deepStrictEqual(Array.from(r.autoPanPaddingTopLeft), [F.GAP, F.GAP], 'a row far right padded a popup on the left');
  // Two narrow boxes sharing under half the narrower width stay apart: the
  // lower one, below the middle, still pads from below.
  // (25 px of 52 shared, 10 px apart; neither fits beside the popup.)
  const offset = F.popupRoom({ x: 375, y: 502 }, [R(280, 160, 332, 250), R(307, 260, 375, 300)], 187, BOX_W);
  assert.strictEqual(offset.autoPanPaddingBottomRight[1], 502 - 260 + F.GAP);
});

test('a wide piece of chrome (the bottom nav, the header) never joins a column', () => {
  const r = F.popupRoom(LIVE_375, [R(0, 0, 375, 60), R(313, 66, 365, 166)], 187, BOX_W);
  assert.strictEqual(r.autoPanPaddingTopLeft[1], 166 + F.GAP, 'the button under the bar did not pad the popup');
});

test('page overlays marked data-map-chrome count as chrome; Live marks its header', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public', 'map-chrome-fit.js'), 'utf8');
  assert(/PAGE_CHROME = '[^']*\[data-map-chrome\]/.test(src), 'PAGE_CHROME lacks [data-map-chrome]');
  const live = fs.readFileSync(path.join(__dirname, 'public', 'live.js'), 'utf8');
  assert(/id="liveHeader"[^>]*data-map-chrome/.test(live), 'the Live header is not marked data-map-chrome');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
