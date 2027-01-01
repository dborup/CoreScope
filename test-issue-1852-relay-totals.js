/* Issue #2072 (was #1852 point 1): the long paragraph under Last Relayed
 * ("Relayed N packets … Another repeater was seen passing on M …") is gone
 * from the node page and the side pane. The numbers stay in the API
 * (area_relay_24h) and on Analytics > Areas. This test loads the real
 * public/app.js and public/nodes.js in a vm sandbox and checks that the
 * renderer and its test hook are gone and that the page code no longer
 * carries the paragraph. The short line (renderRelayActivity) is checked
 * in the browser by test-issue-1852-relay-totals-e2e.js.
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

function makeSandbox() {
  const ctx = {
    window: { addEventListener: () => {}, dispatchEvent: () => {} },
    document: {
      readyState: 'complete',
      createElement: () => ({ id: '', textContent: '', innerHTML: '' }),
      head: { appendChild: () => {} }, body: { appendChild: () => {} },
      getElementById: () => null, addEventListener: () => {},
      querySelectorAll: () => [], querySelector: () => null,
    },
    console, Date, Infinity, Math, Array, Object, String, Number, JSON, RegExp,
    Error, TypeError, parseInt, parseFloat, isNaN, isFinite,
    encodeURIComponent, decodeURIComponent, setTimeout, clearTimeout,
    setInterval: () => {}, clearInterval: () => {},
    fetch: () => Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, json: () => Promise.resolve({}) }),
    performance: { now: () => Date.now() },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    location: { hash: '' },
    CustomEvent: class CustomEvent {},
    Map, Set, Promise, URLSearchParams,
    addEventListener: () => {}, dispatchEvent: () => {},
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
  };
  ctx.getHashParams = () => new URLSearchParams('');
  ctx.registerPage = () => {};
  ctx.RegionFilter = { init: () => {}, getSelected: () => null, onRegionChange: () => {} };
  ctx.onWS = () => {}; ctx.offWS = () => {};
  ctx.invalidateApiCache = () => {};
  ctx.favStar = () => ''; ctx.bindFavStars = () => {};
  ctx.getFavorites = () => []; ctx.isFavorite = () => false;
  ctx.connectWS = () => {};
  ctx.HopResolver = { init: () => {}, resolve: () => ({}), ready: () => false };
  ctx.CLIENT_TTL = { nodeList: 90000, nodeDetail: 240000, nodeHealth: 240000 };
  ctx.initTabBar = () => {}; ctx.makeColumnsResizable = () => {};
  ctx.debounce = (fn) => fn;
  vm.createContext(ctx);
  return ctx;
}
function loadInCtx(ctx, file) {
  vm.runInContext(fs.readFileSync(file, 'utf8'), ctx);
  for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
}

const ctx = makeSandbox();
loadInCtx(ctx, __dirname + '/public/app.js');
loadInCtx(ctx, __dirname + '/public/nodes.js');
const src = fs.readFileSync(__dirname + '/public/nodes.js', 'utf8');

console.log('\n=== issue #2072: no long paragraph under Last Relayed ===');

test('nodes.js loads and still exports its other test hooks', () => {
  assert.strictEqual(typeof ctx.window._nodesRenderNodePlace, 'function');
});

test('the paragraph renderer and its test hook are gone', () => {
  assert.strictEqual(ctx.window._nodesRenderAreaRelay, undefined);
  assert.ok(!/renderAreaRelay/.test(src), 'renderAreaRelay is still in nodes.js');
});

test('the paragraph text and its class are gone from nodes.js', () => {
  assert.ok(!/node-area-relay/.test(src), 'class node-area-relay');
  assert.ok(!/Another repeater was seen passing on/.test(src), 'passing-on sentence');
  assert.ok(!/in the last 24 hours, including adverts/.test(src), 'relayed sentence');
  assert.ok(!/We only see routes that reach an observer/.test(src), 'observer sentence');
});

test('the short line keeps its wording, including ", excluding adverts"', () => {
  assert.ok(src.includes("relays/hr, ${n.relay_count_24h || 0} relays/24h${n.area_relay_24h ? ', excluding adverts' : ''})"));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
