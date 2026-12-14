/**
 * #1273 — unit tests: the geometry behind "a Live map popup ends above the
 * VCR bar" on a taller screen.
 *
 * public/map-chrome-fit.js popupRoom only knows the chrome it is given.
 * Live's VCR bar (full width, drawn over the bottom of the map) was not
 * part of it, so at 1280x800 a popup in the middle of the map was padded
 * by GAP alone and its 736 px scroll box ended 45 px under the bar. The
 * bar is now marked data-map-chrome in public/live.js, so the page glue
 * passes it in. (On a short landscape screen it is data-map-yield instead
 * and gives way; test-issue-1273-map-yield.js. The map credit on it never
 * does: it drops to the map's bottom edge while the bar is away, #1273
 * review F1.)
 *
 * Only the markup check is red on master: popupRoom and listRoom already
 * handled a full-width bar at the bottom, and the other cases pin how
 * they treat it now that it is passed in (padded from below, never a
 * wall, a list stops above it). The E2E
 * test-issue-1273-live-vcr-chrome-e2e.js is what reproduces the bug.
 *
 * The real files are read; nothing is copied. The rectangles are the ones
 * measured in Chromium on Live at 1280x800 (mouse), map-relative.
 *
 * Runs via: node test-issue-1273-vcr-chrome-room.js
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

const LIVE_1280 = { x: 1280, y: 800 };
const VCR_BAR = R(0, 721, 1280, 800);
const LIVE_1280_CHROME = [
  R(12, 64, 424, 91),         // the Live header (data-map-chrome)
  R(1218, 74, 1270, 174),     // zoom
  R(1222, 184, 1270, 232),    // layers
  R(1218, 242, 1270, 294),    // fullscreen
  R(1218, 304, 1270, 356),    // controls
  R(1218, 366, 1270, 418),    // a third Live toggle
  R(1108, 705, 1280, 721),    // the credit, on the VCR bar
];

console.log('\n=== #1273 Live VCR bar as map chrome ===\n');

test('without the VCR bar, a popup in the middle is padded by GAP alone (the bug: 736 px, under the bar)', () => {
  const r = F.popupRoom(LIVE_1280, LIVE_1280_CHROME, 640, BOX_W);
  assert.strictEqual(r.autoPanPaddingBottomRight[1], F.GAP);
  assert.strictEqual(r.maxHeight, 800 - 2 * F.GAP - F.POPUP_EXTRA_H); // 736
  assert.ok(800 - F.GAP > VCR_BAR.top, 'the popup would end under the bar');
});

test('with the VCR bar, the popup ends GAP above it (657 px)', () => {
  const r = F.popupRoom(LIVE_1280, LIVE_1280_CHROME.concat([VCR_BAR]), 640, BOX_W);
  assert.strictEqual(r.autoPanPaddingTopLeft[1], F.GAP, 'top padding');
  assert.strictEqual(r.autoPanPaddingBottomRight[1], 800 - VCR_BAR.top + F.GAP);
  assert.strictEqual(r.maxHeight, VCR_BAR.top - 2 * F.GAP - F.POPUP_EXTRA_H); // 657
});

test('the full-width bar pads from below wherever the popup sits, never as a wall', () => {
  // At x=160 the popup lies under the Live header, which pads it from above.
  for (const x of [160, 640, 1100]) {
    const r = F.popupRoom(LIVE_1280, LIVE_1280_CHROME.concat([VCR_BAR]), x, BOX_W);
    const padT = r.autoPanPaddingTopLeft[1];
    assert.strictEqual(r.autoPanPaddingBottomRight[1], 800 - VCR_BAR.top + F.GAP, 'x=' + x + ': bottom padding');
    assert.strictEqual(r.maxHeight, VCR_BAR.top - padT - F.GAP - F.POPUP_EXTRA_H, 'x=' + x + ': ' + r.maxHeight);
    // The bar is wider than a quarter of the map: never a wall, so the
    // horizontal padding is what the other chrome gives.
    const w = F.popupRoom(LIVE_1280, LIVE_1280_CHROME, x, BOX_W);
    assert.deepStrictEqual([r.autoPanPaddingTopLeft[0], r.autoPanPaddingBottomRight[0]],
      [w.autoPanPaddingTopLeft[0], w.autoPanPaddingBottomRight[0]], 'x=' + x + ': horizontal padding changed');
  }
});

test('a list under the layers control stops GAP above the bar', () => {
  // A list starting at the top of a tall layers panel spanning the column.
  const room = F.listRoom(LIVE_1280, [VCR_BAR], { left: 1100, right: 1270, top: 200 }, 0);
  assert.strictEqual(room, VCR_BAR.top - F.GAP - 200);
});

test('public/live.js marks #vcrBar as map chrome that gives way on a short screen', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public', 'live.js'), 'utf8');
  const tag = src.match(/<div[^>]*\bid="vcrBar"[^>]*>/);
  assert.ok(tag, '#vcrBar not found');
  assert.ok(/\sdata-map-chrome(\s|>|=)/.test(tag[0]), 'no data-map-chrome on ' + tag[0]);
  assert.ok(/\sdata-map-yield(\s|>|=)/.test(tag[0]), 'no data-map-yield on ' + tag[0]);
  assert.ok(/MapChromeFit\.yieldToPopups\(map\)/.test(src), 'yieldToPopups(map) is not installed on the Live map');
  // #1273 review F1: the base map's credit must always show.
  assert.ok(!/attribution[\s\S]{0,200}data-map-yield/.test(src), 'the Live map credit is marked data-map-yield');
});

test('public/live.css hides the bar while it gives way, never the credit', () => {
  const css = fs.readFileSync(path.join(__dirname, 'public', 'live.css'), 'utf8');
  const rule = css.match(/(^|\n)\.vcr-bar\[data-map-yielded\]\s*\{([^}]*)\}/);
  assert.ok(rule, 'no .vcr-bar[data-map-yielded] rule');
  assert.ok(/visibility:\s*hidden/.test(rule[2]) && /pointer-events:\s*none/.test(rule[2]), rule[2]);
  // No rule may hide the credit (#1273 review F1; the kiosk rule says so too).
  const rules = css.replace(/\/\*[\s\S]*?\*\//g, '').match(/[^{}]+\{[^{}]*\}/g) || [];
  const bad = rules.filter(x => /leaflet-control-attribution|leaflet-bottom/.test(x.split('{')[0]) && /data-map-yielded/.test(x.split('{')[0]) &&
    /visibility:\s*hidden|display:\s*none|opacity:\s*0(\.0*)?\s*[;}]/.test(x.split('{')[1]));
  assert.deepStrictEqual(bad, [], 'a [data-map-yielded] rule hides the credit');
});

test('public/live.css drops the map credit to the map\'s bottom edge while the bar gives way (not hidden with it)', () => {
  const css = fs.readFileSync(path.join(__dirname, 'public', 'live.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = css.match(/\.live-page:has\(\.vcr-bar\[data-map-yielded\]\) #liveMap \.leaflet-bottom\s*\{([^}]*)\}/);
  assert.ok(rule, 'no rule dropping the credit corner while the bar gives way');
  assert.ok(/^\s*bottom:\s*env\(safe-area-inset-bottom, 0px\);?\s*$/.test(rule[1]), rule[1]);
});

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
