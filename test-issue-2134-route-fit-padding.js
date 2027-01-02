/* #2134 (7) — the route fit keeps clear of the Route panel and of the part
 * of the map that lies outside its box. Loads the shipping
 * public/route-view.js in a vm context and exercises the exported
 * routeFitPadding (no copied implementation). */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let passed = 0, failed = 0;
function assert(cond, msg) {
  if (cond) { passed++; console.log('  ✓ ' + msg); }
  else { failed++; console.error('  ✗ ' + msg); }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const sandbox = { console, setTimeout, clearTimeout, WeakSet, URLSearchParams };
sandbox.window = sandbox;
sandbox.document = { addEventListener() {}, getElementById() { return null; } };
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', 'route-view-utils.js'), 'utf8'), sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', 'route-view.js'), 'utf8'), sandbox, { filename: 'route-view.js' });
const fit = sandbox.MeshRouteView && sandbox.MeshRouteView.routeFitPadding;

console.log('\n=== #2134 routeFitPadding ===');
assert(typeof fit === 'function', 'MeshRouteView.routeFitPadding exported');
if (typeof fit === 'function') {
  const R = (left, top, right, bottom) => ({ left, top, right, bottom });
  // Master's layout at 1280x800: the map is shifted 320 px by CSS and still
  // 1248 px wide, so it runs 288 px past the window; the panel sits beside it.
  let p = fit(R(320, 52, 1568, 800), R(0, 52, 1280, 800), R(0, 52, 320, 800), 40);
  assert(same(p.paddingTopLeft, [40, 40]) && same(p.paddingBottomRight, [328, 40]),
    'map past the window: the hidden 288 px are padded on the right (' + JSON.stringify(p) + ')');

  // A map that fits its box, panel beside it: the plain 40 px all round.
  p = fit(R(320, 52, 1280, 800), R(0, 52, 1280, 800), R(0, 52, 320, 800), 40);
  assert(same(p.paddingTopLeft, [40, 40]) && same(p.paddingBottomRight, [40, 40]), 'panel beside the map: 40 px all round');

  // A panel widened to 480 px lies 160 px over the map.
  p = fit(R(320, 52, 1280, 800), R(0, 52, 1280, 800), R(0, 52, 480, 800), 40);
  assert(same(p.paddingTopLeft, [200, 40]) && same(p.paddingBottomRight, [40, 40]), 'panel over the map: its overlap is padded on the left');

  // A map under the whole window with the panel over its left part.
  p = fit(R(0, 52, 1280, 800), R(0, 52, 1280, 800), R(0, 52, 320, 800), 40);
  assert(same(p.paddingTopLeft, [360, 40]) && same(p.paddingBottomRight, [40, 40]), 'full-width map: the panel width is padded on the left');

  // No panel (hidden or gone): only the clip counts.
  p = fit(R(320, 52, 1568, 800), R(0, 52, 1280, 800), null, 40);
  assert(same(p.paddingTopLeft, [40, 40]) && same(p.paddingBottomRight, [328, 40]), 'no panel: only the clip counts');

  // A panel that does not reach the map's rows adds nothing.
  p = fit(R(0, 52, 1280, 800), R(0, 52, 1280, 800), R(0, 900, 320, 1000), 40);
  assert(same(p.paddingTopLeft, [40, 40]), 'a panel outside the map rows adds nothing');

  // Too little room left: the plain padding, never a negative or crushed box.
  p = fit(R(0, 52, 400, 800), R(0, 52, 400, 800), R(0, 52, 340, 800), 40);
  assert(same(p.padding, [40, 40]) && !p.paddingTopLeft, 'too narrow a free part falls back to 40 px padding');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
