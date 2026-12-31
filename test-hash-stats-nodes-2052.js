/* Hash Stats #2052: exercise the real analytics.js filter and sort helpers. */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const vm = require('vm');
const { performance } = require('perf_hooks');

let passed = 0;
function test(name, fn) { fn(); passed++; console.log('  ✓ ' + name); }
const window = { safeCollator: () => new Intl.Collator('en'), addEventListener() {} };
const ctx = { window, registerPage() {}, document: { addEventListener() {} }, console,
  Map, Set, URLSearchParams, Date, Number, String, Object, Array, Math, JSON, Intl,
  setTimeout() {}, clearTimeout() {} };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync('public/analytics.js', 'utf8'), ctx);
const view = window._analyticsHashNodeView;
test('filter and matrix helpers are exposed', () => assert.equal(typeof view, 'object'));

const rows = [
  { pubkey: 'a', name: 'Zulu', role: 'repeater', hashSize: 1, evidence: 'unknown', adverts: 3, lastAdvert: '2026-01-03T00:00:00Z', kommune: { code: '0751', name: 'Aarhus' }, postnummer: { code: '8000', name: 'Aarhus C' } },
  { pubkey: 'b', name: 'Alpha', role: 'repeater', hashSize: 2, evidence: 'confirmed', adverts: 1, lastAdvert: '2026-01-01T00:00:00Z', kommune: { code: '0101', name: 'Copenhagen' }, postnummer: { code: '1050', name: 'København K' } },
  { pubkey: 'c', name: 'Beta', role: 'companion', hashSize: 3, evidence: 'suspected', adverts: 0, lastAdvert: '', kommune: null, postnummer: null },
  { pubkey: 'd', name: 'Room', role: 'room', hashSize: 0, evidence: 'unknown', adverts: 2, lastAdvert: '2026-01-02T00:00:00Z', kommune: null, postnummer: null },
  { pubkey: 'e', name: 'Sensor', role: 'sensor', hashSize: 1, evidence: 'unknown', adverts: 4, lastAdvert: '2026-01-04T00:00:00Z', kommune: null, postnummer: null },
];
const keys = (a) => Array.from(a, n => n.pubkey);
test('size, role and evidence intersect', () => assert.deepEqual(keys(view.filter(rows, { hs: '1', role: 'repeater', ev: 'unknown' })), ['a']));
test('unknown size is distinct from 1 byte', () => assert.deepEqual(keys(view.filter(rows, { hs: '0', role: 'all', ev: 'all' })), ['d']));
test('all filters return the input rows', () => assert.deepEqual(keys(view.filter(rows, { hs: 'all', role: 'all', ev: 'all' })), keys(rows)));
test('matrix counts size by role, including unknown', () => {
  const m = view.matrix(rows);
  assert.equal(m.repeater[1], 1); assert.equal(m.repeater[2], 1);
  assert.equal(m.companion[3], 1); assert.equal(m.room[0], 1); assert.equal(m.sensor[1], 1);
});
test('text sort is stable and missing places sort last', () => assert.deepEqual(keys(view.sort(rows, 'kommune', 'asc')), ['a', 'b', 'c', 'd', 'e']));
test('postnummer sorts by code', () => assert.deepEqual(keys(view.sort(rows, 'postnummer', 'desc')), ['a', 'b', 'c', 'd', 'e']));
test('numeric and date sorts work', () => {
  assert.deepEqual(keys(view.sort(rows, 'adverts', 'desc')), ['e', 'a', 'd', 'b', 'c']);
  assert.deepEqual(keys(view.sort(rows, 'lastAdvert', 'asc')), ['b', 'd', 'a', 'e', 'c']);
});
test('unknown sort column retains API order', () => assert.deepEqual(keys(view.sort(rows, '__proto__', 'asc')), keys(rows)));
test('2,500-node filter changes stay bounded', () => {
  const fleet = Array.from({ length: 2500 }, (_, i) => rows[i % rows.length]);
  const start = performance.now();
  for (let i = 0; i < 50; i++) view.filter(fleet, { hs: String(i % 4), role: 'all', ev: 'all' });
  const ms = performance.now() - start;
  assert.ok(ms < 250, `50 filters of 2,500 nodes took ${ms.toFixed(1)} ms`);
  console.log(`  50 filters × 2,500 nodes: ${ms.toFixed(1)} ms`);
});
console.log(`${passed} passed, 0 failed`);
