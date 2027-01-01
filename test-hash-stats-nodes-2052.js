/* test-hash-stats-nodes-2052.js
 *
 * #2052 Hash Stats "Nodes by hash size", on the REAL analytics.js in a vm:
 * - the size, role and evidence filters each narrow the rows, and they
 *   intersect (evidence included: rows of the same size and role that differ
 *   only in evidence);
 * - an unknown size (0, or anything but 1–3) is its own size, not 1-byte;
 *   a role outside the four, or none, is "other";
 * - every count the page shows is the number of rows the table lists after
 *   pressing that control, with the other filters as they are: each filter
 *   button, and each matrix cell (which sets size and role and keeps the
 *   evidence filter), for every combination of filters;
 * - the matrix has an Other row and the role filter an Other button only
 *   when a node has another role; the section's markup holds no node data;
 * - 50 filter changes over 2,500 nodes stay fast.
 * The sort contract is in test-hash-stats-sort-226.js, the page in a browser
 * in test-issue-1788-one-byte-nodes-e2e.js.
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const vm = require('vm');
const { performance } = require('perf_hooks');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.log('  ✗ ' + name + ': ' + (e && e.message || e)); }
}
const window = { safeCollator: () => new Intl.Collator('en'), addEventListener() {} };
const ctx = { window, registerPage() {}, document: { addEventListener() {} }, console,
  Map, Set, URLSearchParams, Date, Number, String, Object, Array, Math, JSON, Intl,
  setTimeout() {}, clearTimeout() {} };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync('public/analytics.js', 'utf8'), ctx);
const view = window._analyticsHashNodeView;

console.log('\n=== #2052 Nodes by hash size: filters and counts ===');
test('the view helpers are exposed', () => {
  assert.equal(typeof view, 'object');
  for (const k of ['filter', 'counts', 'sort', 'nextSort', 'cellText', 'sectionHtml']) assert.equal(typeof view[k], 'function', k);
});

// Two 1-byte repeaters that differ only in evidence (a, f), unknown sizes
// written three ways (d, h, i), a role outside the four (g) and none (i),
// an evidence value the page does not know (h).
const rows = [
  { pubkey: 'a', name: 'Zulu', role: 'repeater', hashSize: 1, evidence: 'unknown', adverts: 3 },
  { pubkey: 'b', name: 'Alpha', role: 'Repeater', hashSize: 2, evidence: 'confirmed', adverts: 1 },
  { pubkey: 'c', name: 'Beta', role: 'companion', hashSize: 3, evidence: 'suspected', adverts: 0 },
  { pubkey: 'd', name: 'Kitchen', role: 'room', hashSize: 0, evidence: 'unknown', adverts: 2 },
  { pubkey: 'e', name: 'Probe', role: 'sensor', hashSize: 1, evidence: 'unknown', adverts: 4 },
  { pubkey: 'f', name: 'Yankee', role: 'repeater', hashSize: 1, evidence: 'suspected', adverts: 5 },
  { pubkey: 'g', name: 'Gateway', role: 'gateway', hashSize: 2, evidence: 'confirmed', adverts: 1 },
  { pubkey: 'h', name: 'Odd', role: 'repeater', hashSize: 7, evidence: 'maybe', adverts: 1 },
  { pubkey: 'i', name: 'Nobody', role: '', evidence: 'suspected', adverts: 0 },
];
const keys = (a) => Array.from(a, (n) => n.pubkey).join('');
const st = (hs, role, ev) => ({ hs, role, ev });

test('all filters return every row in the API order', () => assert.equal(keys(view.filter(rows, st('all', 'all', 'all'))), 'abcdefghi'));
for (const [hs, want] of [['1', 'aef'], ['2', 'bg'], ['3', 'c'], ['0', 'dhi']]) {
  test('size ' + hs + ' lists ' + want, () => assert.equal(keys(view.filter(rows, st(hs, 'all', 'all'))), want));
}
for (const [role, want] of [['repeater', 'abfh'], ['companion', 'c'], ['room', 'd'], ['sensor', 'e'], ['other', 'gi']]) {
  test('role ' + role + ' lists ' + want, () => assert.equal(keys(view.filter(rows, st('all', role, 'all'))), want));
}
for (const [ev, want] of [['confirmed', 'bg'], ['suspected', 'cfi'], ['unknown', 'adeh']]) {
  test('evidence ' + ev + ' lists ' + want, () => assert.equal(keys(view.filter(rows, st('all', 'all', ev))), want));
}
test('size, role and evidence intersect: evidence splits two 1-byte repeaters', () => {
  assert.equal(keys(view.filter(rows, st('1', 'repeater', 'all'))), 'af');
  assert.equal(keys(view.filter(rows, st('1', 'repeater', 'unknown'))), 'a');
  assert.equal(keys(view.filter(rows, st('1', 'repeater', 'suspected'))), 'f');
  assert.equal(keys(view.filter(rows, st('1', 'repeater', 'confirmed'))), '');
});
test('an unknown size is distinct from 1-byte, and an unknown evidence value is Unknown', () => {
  assert.equal(keys(view.filter(rows, st('0', 'repeater', 'unknown'))), 'h');
  assert.equal(view.cellText(rows[7], 'hashSize'), 'Unknown');
  assert.equal(view.cellText(rows[7], 'evidence'), 'Unknown');
  assert.equal(view.cellText(rows[0], 'hashSize'), '1-byte');
});

// Every state the URL can hold.
const STATES = [];
for (const hs of ['all', '1', '2', '3', '0']) for (const role of ['all', 'repeater', 'companion', 'room', 'sensor', 'other']) for (const ev of ['all', 'confirmed', 'suspected', 'unknown']) STATES.push(st(hs, role, ev));

test('every filter button counts the rows its press lists, in all ' + STATES.length + ' filter states', () => {
  for (const s of STATES) {
    const c = view.counts(rows, s);
    for (const [axis, values] of [['hs', ['all', '0', '1', '2', '3']], ['role', ['all', 'repeater', 'companion', 'room', 'sensor', 'other']], ['ev', ['all', 'confirmed', 'suspected', 'unknown']]]) {
      for (const v of values) {
        const pressed = Object.assign({}, s, { [axis]: v });
        assert.equal(c[axis][v], view.filter(rows, pressed).length, JSON.stringify(s) + ' button ' + axis + '=' + v);
      }
    }
  }
});

test('every matrix cell counts the rows its press lists (size and role set, evidence kept), in every filter state', () => {
  for (const s of STATES) {
    const c = view.counts(rows, s);
    for (const role of ['repeater', 'companion', 'room', 'sensor', 'other']) {
      for (const hs of ['0', '1', '2', '3']) {
        assert.equal(c.matrix[role][hs], view.filter(rows, st(hs, role, s.ev)).length, JSON.stringify(s) + ' cell ' + role + '/' + hs);
      }
    }
  }
});

test('the matrix counts under the evidence filter, and with All its cells add up to every row', () => {
  const suspected = view.counts(rows, st('all', 'all', 'suspected')).matrix;
  assert.equal(suspected.repeater[1], 1, 'only the suspected 1-byte repeater');
  assert.equal(view.counts(rows, st('all', 'all', 'all')).matrix.repeater[1], 2);
  const m = view.counts(rows, st('1', 'room', 'all')).matrix;
  let sum = 0;
  for (const role of Object.keys(m)) for (const hs of Object.keys(m[role])) sum += m[role][hs];
  assert.equal(sum, rows.length, 'nodes outside the four roles are counted too (Other)');
  assert.equal(m.other[0] + m.other[2], 2);
});

test('the matrix has an Other row and the role filter an Other button only when asked', () => {
  const s = { hs: 'all', role: 'all', ev: 'all', sort: 'none', dir: 'asc' };
  const without = view.sectionHtml(s, false), withOther = view.sectionHtml(s, true);
  assert.ok(!/data-hash-role="other"/.test(without) && !/data-hash-filter="role" data-value="other"/.test(without));
  assert.ok(/<th scope="row">Other<\/th>/.test(withOther));
  assert.equal((withOther.match(/data-hash-role="other"/g) || []).length, 4, 'one Other cell per size');
  assert.ok(/data-hash-filter="role" data-value="other"/.test(withOther));
});

test('the section frame is the same whatever the nodes: no node data in its markup', () => {
  const html = view.sectionHtml({ hs: '1', role: 'repeater', ev: 'suspected', sort: 'name', dir: 'asc' }, true);
  for (const r of rows) assert.ok(html.indexOf(r.name) < 0, r.name);
  assert.ok(/data-hash-filter="ev" data-value="suspected" aria-pressed="true"/.test(html));
  assert.ok(/ph-check-circle/.test(html) && /ph-warning/.test(html) && /ph-question/.test(html), 'evidence buttons lost their icons');
});

// The By Repeaters heading says what is counted: the repeaters with a known
// hash size out of all the repeaters (distributionByRepeaters holds the
// unknown ones under "0").
const hashRole = (r) => String(r.role || '').toLowerCase();
const headingOf = (dr) => view.repeaterSummary(dr);
test('the By Repeaters heading: singular, plural, none known, all known, none at all', () => {
  assert.equal(typeof view.repeaterSummary, 'function');
  assert.equal(headingOf({ 0: 1, 1: 1, 2: 0, 3: 0 }), '1 of 2 repeaters has a known hash size across the retained history');
  assert.equal(headingOf({ 0: 0, 1: 1, 2: 0, 3: 0 }), '1 of 1 repeater has a known hash size across the retained history');
  assert.equal(headingOf({ 0: 1, 1: 1, 2: 1, 3: 0 }), '2 of 3 repeaters have a known hash size across the retained history');
  assert.equal(headingOf({ 0: 2, 1: 0, 2: 0, 3: 0 }), 'None of 2 repeaters has a known hash size across the retained history');
  assert.equal(headingOf({ 0: 1, 1: 0, 2: 0, 3: 0 }), 'None of 1 repeater has a known hash size across the retained history');
  assert.equal(headingOf({ 0: 0, 1: 2, 2: 1, 3: 1 }), 'All 4 repeaters have a known hash size across the retained history');
  assert.equal(headingOf({ 1: 3 }), 'All 3 repeaters have a known hash size across the retained history');
  assert.equal(headingOf({ 1: 1 }), '1 of 1 repeater has a known hash size across the retained history');
  assert.equal(headingOf({ 0: 0, 1: 0, 2: 0, 3: 0 }), 'No repeaters across the retained history');
  assert.equal(headingOf({ 1: 1200, 0: 34 }), '1,200 of 1,234 repeaters have a known hash size across the retained history');
});

test('the heading agrees with the matrix repeater row and the repeater filter button under every filter state', () => {
  // the page sends distributionByRepeaters counting exactly the repeater rows per hashSize
  const dr = { 0: 0, 1: 0, 2: 0, 3: 0 };
  for (const r of rows) if (hashRole(r) === 'repeater') dr[Number(r.hashSize) >= 1 && Number(r.hashSize) <= 3 ? Number(r.hashSize) : 0]++;
  const known = dr[1] + dr[2] + dr[3], all = known + dr[0];
  const text = headingOf(dr);
  assert.ok(text.indexOf(known + ' of ' + all + ' repeaters have') === 0, text);
  const c = view.counts(rows, st('all', 'all', 'all'));
  const m = c.matrix.repeater;
  assert.equal(m[1] + m[2] + m[3], known, 'matrix known');
  assert.equal(m[0] + m[1] + m[2] + m[3], all, 'matrix all');
  assert.equal(c.role.repeater, all, 'repeater button');
  // the heading does not move with the filters; the repeater button and the matrix row
  // are the same numbers once evidence is All, whatever size and role are pressed
  for (const hs of ['all', '0', '1', '2', '3']) for (const role of ['all', 'repeater', 'companion', 'room', 'sensor', 'other']) {
    const cc = view.counts(rows, st(hs, role, 'all'));
    assert.equal(cc.matrix.repeater[0] + cc.matrix.repeater[1] + cc.matrix.repeater[2] + cc.matrix.repeater[3], all, hs + '/' + role);
    assert.equal(cc.matrix.repeater[1] + cc.matrix.repeater[2] + cc.matrix.repeater[3], known, hs + '/' + role);
  }
  // Other-role rows are not repeaters and stay out of the heading
  assert.equal(c.matrix.other[2] + c.matrix.other[0], 2);
});

test('50 filter changes and counts over 2,500 nodes stay bounded', () => {
  const fleet = Array.from({ length: 2500 }, (_, i) => rows[i % rows.length]);
  const start = performance.now();
  for (let i = 0; i < 50; i++) {
    const s = st(['all', '0', '1', '2', '3'][i % 5], 'all', ['all', 'suspected'][i % 2]);
    view.filter(fleet, s);
    view.counts(fleet, s);
  }
  const ms = performance.now() - start;
  assert.ok(ms < 250, `50 filters + counts of 2,500 nodes took ${ms.toFixed(1)} ms`);
  console.log(`    50 filters + counts × 2,500 nodes: ${ms.toFixed(1)} ms`);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
