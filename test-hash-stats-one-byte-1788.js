/* Hash Stats #1788/#2052: the old one-byte list is now part of one node table. */
'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const vm = require('vm');
let passed = 0;
function test(name, fn) { fn(); passed++; console.log('  ✓ ' + name); }
function env(hash) {
  const window = { safeCollator: () => new Intl.Collator('en'), addEventListener() {} };
  const ctx = { window, registerPage() {}, document: { addEventListener() {}, documentElement: { style: {} } },
    console, Map, Set, URLSearchParams, Date, Number, String, Object, Array, Math, JSON, Intl,
    location: { hash: hash || '#/analytics?tab=hashsizes' },
    history: { state: null, replaceState(st, _title, url) { this.state = st; ctx.location.hash = url; } },
    setTimeout() {}, clearTimeout() {}, requestAnimationFrame() {} };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/url-state.js', 'utf8'), ctx);
  ctx.URLState = window.URLState;
  vm.runInContext(fs.readFileSync('public/analytics.js', 'utf8'), ctx);
  const el = { innerHTML: '', querySelector: () => null };
  const data = { total: 0, distribution: {}, distributionByRepeaters: {}, hourly: [], topHops: [],
    nodes: [
      { pubkey: 'a', name: 'One byte', role: 'repeater', hashSize: 1, evidence: 'unknown', adverts: 2 },
      { pubkey: 'b', name: 'New size', role: 'companion', hashSize: 2, evidence: 'confirmed', adverts: 1 },
      { pubkey: 'c', name: 'Mystery', role: 'room', hashSize: 0, evidence: 'unknown', adverts: 1 },
    ] };
  window._analyticsRenderHashSizes(el, data);
  return { html: el.innerHTML, hash: ctx.location.hash, data, ctx, el };
}
const params = (hash) => Object.fromEntries(new URLSearchParams(hash.split('?')[1] || ''));
console.log('\n=== #2052 unified Hash Stats view ===');
test('one Nodes by hash size section is shown', () => assert.equal((env().html.match(/Nodes by hash size/g) || []).length, 1));
test('old Multi-Byte Hash Adopters table is absent', () => assert.ok(!env().html.includes('Multi-Byte Hash Adopters')));
test('old Still on 1-byte table is absent', () => assert.ok(!env().html.includes('Still on 1-byte')));
test('new table has one stable id', () => assert.ok(env().html.includes('id="hashNodesTable"')));
test('summary matrix follows four roles', () => { const h = env().html; ['Repeater', 'Companion', 'Room', 'Sensor'].forEach(r => assert.ok(h.includes('<th scope="row">' + r + '</th>'))); });
test('summary matrix has 1, 2, 3 and unknown columns', () => { const h = env().html; ['1-byte', '2-byte', '3-byte', 'Unknown'].forEach(v => assert.ok(h.includes('<th scope="col">' + v + '</th>'))); });
// The cells are in the markup; their counts are filled in from the same
// rows by the page's count helper (test-hash-stats-nodes-2052.js pins that
// each count is the rows its press lists).
const cellCount = (e, role, size) => {
  assert.match(e.html, new RegExp('data-hash-size="' + size + '" data-hash-role="' + role + '"'));
  return e.ctx.window._analyticsHashNodeView.counts(e.data.nodes, { hs: 'all', role: 'all', ev: 'all' }).matrix[role][size];
};
test('matrix counts one-byte repeater and two-byte companion', () => { const e = env(); assert.equal(cellCount(e, 'repeater', '1'), 1); assert.equal(cellCount(e, 'companion', '2'), 1); });
test('matrix counts unknown room', () => assert.equal(cellCount(env(), 'room', '0'), 1));
test('new table has all eight sortable columns', () => { const h = env().html; ['name', 'role', 'hashSize', 'evidence', 'kommune', 'postnummer', 'adverts', 'lastAdvert'].forEach(v => assert.ok(h.includes('data-hash-sort="' + v + '"'))); });
test('new table has a Show all control', () => assert.ok(env().html.includes('id="hashNodesShowAll"')));
test('old mbf and obf links are accepted and removed', () => assert.equal(env('#/analytics?tab=hashsizes&mbf=confirmed&obf=suspected').hash, '#/analytics?tab=hashsizes'));
test('hash-size filter deep link is retained', () => assert.equal(params(env('#/analytics?tab=hashsizes&hs=1').hash).hs, '1'));
test('role filter deep link is retained', () => assert.equal(params(env('#/analytics?tab=hashsizes&role=repeater').hash).role, 'repeater'));
test('role=other (another or no role) deep link is retained', () => assert.equal(params(env('#/analytics?tab=hashsizes&role=other').hash).role, 'other'));
test('evidence filter deep link is retained', () => assert.equal(params(env('#/analytics?tab=hashsizes&ev=suspected').hash).ev, 'suspected'));
test('sort deep link is retained', () => { const p = params(env('#/analytics?tab=hashsizes&hssort=kommune&hsdir=desc').hash); assert.equal(p.hssort, 'kommune'); assert.equal(p.hsdir, 'desc'); });
test('invalid filter values are removed', () => assert.equal(env('#/analytics?tab=hashsizes&hs=%3Cimg%3E&role=admin&ev=bad').hash, '#/analytics?tab=hashsizes'));
test('DAGI and window keys survive canonicalization', () => { const p = params(env('#/analytics?tab=hashsizes&kommune=0751&postnr=8000&window=24h&hs=1').hash); assert.equal(p.kommune, '0751'); assert.equal(p.postnr, '8000'); assert.equal(p.window, '24h'); assert.equal(p.hs, '1'); });
test('node table precedes Top Path Hops', () => { const h = env().html; assert.ok(h.indexOf('Nodes by hash size') < h.indexOf('Top Path Hops')); });
test('node names are not interpolated into section markup', () => { const e = env(); e.data.nodes[0].name = '<img src=x onerror=alert(1)>'; e.ctx.window._analyticsRenderHashSizes(e.el, e.data); assert.ok(!e.el.innerHTML.includes('onerror')); });
console.log(`${passed} passed, 0 failed`);
