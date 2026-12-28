/* Issue #1852 point 1: the node page's relay numbers ("Relayed N packets
 * … Another repeater was seen passing on M") are measurements, not badges.
 * This test loads the real public/app.js and public/nodes.js in a vm
 * sandbox and checks renderAreaRelay:
 *   - with the badges on, the numbers and the "Key relay" sentence show;
 *   - with the badges off (window.MC_NODE_BADGES === false) the numbers
 *     still show, without a sentence about a badge the page no longer has;
 *   - nothing for a non-repeater or without the server's totals.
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
function load(badges) {
  const ctx = makeSandbox();
  loadInCtx(ctx, __dirname + '/public/app.js');
  loadInCtx(ctx, __dirname + '/public/nodes.js');
  assert.strictEqual(typeof ctx.window._nodesRenderAreaRelay, 'function', 'window._nodesRenderAreaRelay is not exported');
  if (badges !== undefined) ctx.window.MC_NODE_BADGES = badges;
  return ctx.window._nodesRenderAreaRelay;
}

const REP = { role: 'repeater', area_relay_24h: { relayed: 4882, passedOn: 812 } };

console.log('\n=== issue #1852: relay numbers without the badges ===');

test('badges on: the numbers and the Key relay sentence', () => {
  const html = load(true)(REP);
  assert.ok(html.includes('Relayed 4,882 packets in the last 24 hours'), html);
  assert.ok(html.includes('passing on 812.'), html);
  assert.ok(html.includes('“Key relay” badge'), html);
});

test('badges off: the numbers stay, the badge sentence goes', () => {
  const html = load(false)(REP);
  assert.ok(html.includes('Relayed 4,882 packets in the last 24 hours'), html);
  assert.ok(html.includes('passing on 812.'), html);
  assert.ok(!/Key relay|badge/.test(html), 'badge sentence with the badges off: ' + html);
  assert.ok(html.includes('We only see routes that reach an observer'), html);
});

test('before the client config is read the sentence shows as before', () => {
  assert.ok(load()(REP).includes('“Key relay” badge'));
});

test('nothing for a non-repeater or without totals', () => {
  const r = load(false);
  assert.strictEqual(r({ role: 'room', area_relay_24h: REP.area_relay_24h }), '');
  assert.strictEqual(r({ role: 'repeater' }), '');
  assert.strictEqual(r({ role: 'repeater', area_relay_24h: { relayed: 1.5, passedOn: 0 } }), '');
});

test('one packet is singular', () => {
  assert.ok(load(false)({ role: 'repeater', area_relay_24h: { relayed: 1, passedOn: 0 } }).includes('Relayed 1 packet in'));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
