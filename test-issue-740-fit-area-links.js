/**
 * Unit tests for #740 (owner decision of 2026-12-10, replacing decision 7):
 * the Map and Live fit to the Danish area a link names, once, when its
 * outline has loaded.
 *
 *  - dagi-outline.js fitOnLoad(): should this load fit?
 *  - dagi-filter.js inHash(): does a hash name an area?
 *  - map.js: the mount's dagiLinkFit, the real expression evaluated against
 *    a link, a saved map view and a link's own view; it is passed to the
 *    first outline only, and a node reload never redraws (so never refits)
 *    the outline.
 *
 * Live's initLiveDagi() is run in test-1040-kiosk-area.js's sandbox (the
 * "a link's area" tests there).
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }

function loadModules(hash) {
  const location = { hash: hash || '#/map' };
  const storage = Object.create(null);
  const win = {
    location,
    history: { state: null, replaceState(st, _t, url) { location.hash = url; } },
    matchMedia: () => ({ matches: false }),
  };
  const ctx = {
    window: win, document: {}, console, Promise, JSON, String, Number, Array, Object, Math, isFinite, Map,
    encodeURIComponent, decodeURIComponent, URLSearchParams, setTimeout, clearTimeout, Intl,
    localStorage: { getItem: (k) => (k in storage ? storage[k] : null), setItem: (k, v) => { storage[k] = String(v); }, removeItem: (k) => { delete storage[k]; } },
    fetch: () => Promise.reject(new Error('no network in this test')),
  };
  vm.createContext(ctx);
  for (const f of ['public/url-state.js', 'public/dagi-filter.js', 'public/dagi-outline.js']) {
    vm.runInContext(fs.readFileSync(f, 'utf8'), ctx, { filename: f });
  }
  return { DF: win.DagiFilter, DO: win.DagiOutline, ctx, win, storage, location };
}

function slice(src, from, to) {
  const a = src.indexOf(from);
  assert.ok(a >= 0, 'not found: ' + from);
  const b = src.indexOf(to, a + from.length);
  assert.ok(b >= 0, 'not found after ' + from + ': ' + to);
  return src.slice(a, b + to.length);
}

/* ---------- fitOnLoad: should this load fit? ---------- */

test('fitOnLoad: a link that names an area fits; a link with its own view does not; kiosk always does', () => {
  const { DO } = loadModules();
  assert.strictEqual(typeof DO.fitOnLoad, 'function', 'DagiOutline.fitOnLoad is missing');
  const cases = [
    [{ linkArea: true }, true, 'a cold area link (the #/map?postnr=7620 bug)'],
    [{ linkArea: true, ownView: false, kiosk: false }, true, 'the same, spelled out'],
    [{ linkArea: false }, false, 'a saved choice the link did not carry'],
    [{}, false, 'nothing selected'],
    [undefined, false, 'no input'],
    [{ linkArea: true, ownView: true }, false, 'the link has its own view (lat/lon/zoom, node, profile, reach, follow)'],
    [{ linkArea: false, ownView: true }, false, 'a node or packet link without an area: unchanged'],
    [{ kiosk: true }, true, 'kiosk: its fitTo fits the link\'s area'],
    [{ kiosk: true, linkArea: true, ownView: true }, true, 'kiosk keeps its own fit'],
  ];
  for (const [input, want, why] of cases) assert.strictEqual(DO.fitOnLoad(input), want, why + ': ' + JSON.stringify(input));
});

/* ---------- inHash: does a hash name an area? ---------- */

test('inHash: any of postnr, kommune, landsdel, dkregion with a value; nothing else', () => {
  const { DF } = loadModules();
  assert.strictEqual(typeof DF.inHash, 'function', 'DagiFilter.inHash is missing');
  const yes = ['#/map?postnr=7620', '#/live?postnr=7620', '#/map?kommune=0751', '#/map?landsdel=DK041', '#/live?dkregion=1083',
    '#/live?follow=abc&kommune=0751', '#/map?region=SJU&postnr=8000', '#/map?postnr=%207620'];
  const no = ['', '#/map', '#/live', '#/map?postnr=', '#/map?kommune=&dkregion=', '#/map?region=SJU', '#/map?node=abc',
    '#/map?lat=56&lon=10&zoom=9', 'postnr=7620'];
  for (const h of yes) assert.strictEqual(DF.inHash(h), true, h);
  for (const h of no) assert.strictEqual(DF.inHash(h), false, JSON.stringify(h));
});

/* ---------- chooseBoundary: the link's area holds the slot ---------- */

test('chooseBoundary: a link naming an area holds the slot over a saved Area; without one the Area keeps it (#740 review F1)', () => {
  const choose = loadModules('#/map').DO.chooseBoundary;
  assert.strictEqual(choose({ area: true, dagi: 'layer=postnummer&code=7620', linkArea: true }), 'dagi');
  assert.strictEqual(choose({ area: true, dagi: 'layer=postnummer&code=7620' }), 'area', 'plan §4.6 without a link');
  assert.strictEqual(choose({ area: true, dagi: '', linkArea: true }), 'area', 'an unknown code has no outline: the Area keeps the slot');
  assert.strictEqual(choose({ area: false, dagi: '', linkArea: true }), 'none');
});

test('map.js: the slot follows the link until the viewer picks an Area (#740 review F1)', () => {
  const refresh = slice(MAP_SRC, 'function refreshBoundary(fit) {', '\n  }');
  assert.ok(/linkArea: dagiLinkSlot/.test(refresh), 'refreshBoundary does not pass the link\'s area: ' + refresh);
  assert.ok(/areaOutlineHandler = AreaFilter\.onChange\(function \(\) \{ dagiLinkSlot = false; refresh\(\); \}\)/.test(MAP_SRC),
    'an Area pick does not take the slot back');
});

/* ---------- map.js: the mount's decision, the real expression ---------- */

const MAP_SRC = fs.readFileSync('public/map.js', 'utf8');
// The code alone: comments name dagiLinkFit too.
const MAP_CODE = MAP_SRC.split('\n').filter((l) => !/^\s*(\/\/|\/?\*)/.test(l)).join('\n');

/** map.js's dagiLinkFit for a link, as the mount computes it: vp is
 *  parseViewportHash's answer (null without lat/lon/zoom), urlParams the
 *  link's query. A saved map view sits in localStorage throughout. */
function mapLinkFit(hash, session) {
  const m = loadModules(hash);
  m.storage['map-view'] = JSON.stringify({ lat: 37.6, lng: -122.1, zoom: 9 });
  m.storage['meshcore-dagi-filter'] = JSON.stringify({ param: 'kommune', code: '0751' });
  const q = hash.split('?')[1] || '';
  m.ctx.vp = /(^|&)lat=/.test(q) && /(^|&)lon=/.test(q) ? { lat: 1, lon: 1, zoom: 9 } : null;
  m.ctx.urlParams = new URLSearchParams(q);
  m.ctx.DagiFilter = m.DF;
  m.ctx.DagiOutline = m.DO;
  m.ctx.location = m.location;
  const store = session || {};
  m.ctx.sessionStorage = { getItem: (k) => (k in store ? store[k] : null) };
  // From dagiLinkSlot's assignment to the end of dagiLinkFit's statement.
  const code = slice(MAP_SRC, 'dagiLinkSlot = !!window.DagiFilter', '\n    });');
  return vm.runInContext('(function () { var dagiLinkSlot; ' + code + ' return dagiLinkFit; })()', m.ctx);
}

test('map.js: a link naming an area fits, over a saved map view; a saved choice alone or a link\'s own view does not', () => {
  assert.strictEqual(mapLinkFit('#/map?postnr=7620'), true, 'cold #/map?postnr=7620 (saved map view present)');
  assert.strictEqual(mapLinkFit('#/map?kommune=0751'), true);
  assert.strictEqual(mapLinkFit('#/map?dkregion=1083&region=SJU'), true);
  assert.strictEqual(mapLinkFit('#/map'), false, 'a saved DAGI choice the link did not carry');
  assert.strictEqual(mapLinkFit('#/map?lat=40&lon=-100&zoom=5&dkregion=1083'), false, 'the link\'s own viewport');
  assert.strictEqual(mapLinkFit('#/map?node=abc&postnr=7620'), false, 'a node deep link');
  assert.strictEqual(mapLinkFit('#/map?profile=a,b&kommune=0751'), false, 'a path profile link');
  assert.strictEqual(mapLinkFit('#/map?reach=node:abc&kommune=0751'), false, 'a reach link');
  // #740 review F5: the other links that carry a view of their own.
  assert.strictEqual(mapLinkFit('#/map?packet=abcd&postnr=7620'), false, 'a packet route link');
  assert.strictEqual(mapLinkFit('#/map?packet=abcd&obs=42&postnr=7620'), false, 'a packet route link with obs=');
  assert.strictEqual(mapLinkFit('#/map?estimatedNodes=1&postnr=7620'), false, 'the estimated nodes link');
  assert.strictEqual(mapLinkFit('#/map?prefixes=ab,cd&postnr=7620'), false, 'a path inspector link');
  assert.strictEqual(mapLinkFit('#/map?postnr=7620', { 'map-route-hops': '[]' }), false, 'a route handed over in sessionStorage');
  assert.strictEqual(mapLinkFit('#/map?postnr=7620', { 'map-gps-trail': '{}' }), false, 'a GPS trail handed over in sessionStorage');
  assert.strictEqual(mapLinkFit('#/map?postnr=7620', { 'other-key': '1' }), true, 'an unrelated sessionStorage key');
});

test('map.js: the link\'s fit goes to the first outline only; a pick fits; nothing else refits', () => {
  const ready = slice(MAP_SRC, 'DagiFilter.ready().then(function () {', '});');
  assert.ok(/refreshBoundary\(dagiLinkFit\)/.test(ready), 'the first outline after ready() does not take the link\'s fit: ' + ready);
  assert.strictEqual((MAP_CODE.match(/dagiLinkFit/g) || []).length, 2, 'dagiLinkFit is used more than once (a refit on a later refresh)');
  assert.ok(/DagiFilter\.onChange\(function \(\) \{[^}]*refreshBoundary\(true\)/.test(MAP_SRC), 'a pick does not fit');
  const calls = MAP_CODE.match(/refreshBoundary\((true|false|dagiLinkFit|[^)]*)\)/g) || [];
  const other = calls.filter((c) => !/^refreshBoundary\((true|false|dagiLinkFit|fit)\)$/.test(c));
  assert.deepStrictEqual(other, [], 'refreshBoundary called with a computed fit');
  const req = slice(MAP_SRC, 'async function loadNodesRequest(', 'Load observers for jump buttons');
  assert.ok(!/refreshBoundary|dagiOutline/.test(req), 'a node reload redraws the outline');
});

/* ---------- run ---------- */

(async () => {
  console.log('\n=== #740: fit the Map and Live to the area a link names ===');
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log(`  ✓ ${name}`); }
    catch (e) { failed++; console.error(`  ✗ ${name}: ${e.message}`); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
