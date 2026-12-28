/* Unit tests for #1303 M2: public/my-mesh-view-state.js, the My Mesh deep
 * link (#/home?view=&map=&sort=&node=), sorting and paging. An old link's
 * watched= (the dropped overview attention list) is ignored and cleared.
 *
 * The real url-state.js and home-area.js are loaded beside it, so the
 * round trip is checked against the shipped hash helpers and the
 * Find-your-area postnr= is shown to survive.
 *
 * Run: node test-issue-1303-view-state.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ctx = { console, URLSearchParams, Date };
ctx.window = ctx;
vm.createContext(ctx);
for (const f of ['url-state.js', 'home-area.js', 'my-mesh-view-state.js']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), ctx, { filename: f });
}
const V = ctx.MyMeshViewState;
const eq = (a, b, m) => assert.deepStrictEqual(JSON.parse(JSON.stringify(a)), b, m);

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

const K = c => c.repeat(64);
const DEFAULT = { view: 'overview', map: false, sort: 'my-order', node: '', find: '' };

console.log('\n=== #1303 M2: my-mesh-view-state.js ===');

test('a plain #/home is the default state and writes nothing', () => {
  eq(V.fromHash('#/home'), DEFAULT);
  assert.strictEqual(V.hashWith('#/home', DEFAULT), '#/home');
  eq(V.toParams(DEFAULT), { view: '', map: '', sort: '', node: '', find: '', watched: '' });
});

test('an old link\'s watched=1 is ignored and removed on the next write (owner decision 2026-12-16)', () => {
  eq(V.fromHash('#/home?watched=1'), DEFAULT);
  assert.strictEqual(V.hashWith('#/home?watched=1&postnr=8000', DEFAULT), '#/home?postnr=8000');
});

test('round trip of every key', () => {
  const s = Object.assign({}, DEFAULT, { view: 'list', map: true, sort: 'heard', node: K('a') });
  const h = V.hashWith('#/home', s);
  assert.strictEqual(h, '#/home?view=list&map=1&sort=heard&node=' + K('a'));
  eq(V.fromHash(h, [K('a')]), s);
  for (const sort of V.SORTS) eq(V.fromHash(V.hashWith('#/home', Object.assign({}, DEFAULT, { sort })), []).sort, sort);
});

test('unknown values are dropped to the default', () => {
  eq(V.fromHash('#/home?view=grid&map=yes&sort=random&watched=true&node=xyz'), DEFAULT);
  eq(V.fromHash('#/home?view=LIST&sort=Name'), Object.assign({}, DEFAULT, { view: 'list', sort: 'name' }), 'case-folded');
  eq(V.parse(null), DEFAULT);
  eq(V.toParams(null), { view: '', map: '', sort: '', node: '', find: '', watched: '' });
});

test('node= must be a pubkey in My nodes when the list is given', () => {
  const h = '#/home?node=' + K('b').toUpperCase();
  assert.strictEqual(V.fromHash(h).node, K('b'), 'no list: any well-formed key, lower-cased');
  assert.strictEqual(V.fromHash(h, [K('b').toUpperCase()]).node, K('b'), 'in My nodes');
  assert.strictEqual(V.fromHash(h, [K('c')]).node, '', 'not in My nodes: dropped');
  assert.strictEqual(V.fromHash('#/home?node=' + K('b').slice(1)).node, '', 'short key dropped');
});

test('coexists with postnr= in both directions', () => {
  const withArea = ctx.HomeArea.hashWith('#/home?sort=name', '8000');
  eq(V.fromHash(withArea), Object.assign({}, DEFAULT, { sort: 'name' }));
  const back = V.hashWith(withArea, DEFAULT);
  assert.strictEqual(ctx.HomeArea.hashCode(back), '8000', 'postnr kept when the My Mesh keys are cleared');
  assert.strictEqual(back, '#/home?postnr=8000');
  const both = V.hashWith('#/home?postnr=8000&other=x', { sort: 'name' });
  assert.strictEqual(ctx.HomeArea.hashCode(both), '8000');
  assert.ok(both.includes('other=x'), 'unrelated keys kept: ' + both);
  assert.ok(both.includes('sort=name'));
});

const E = (key, name, status, statusAt, score) => ({ key, name, status, statusAt, score });
const list = [
  E(K('1'), 'delta', 'healthy', '2026-12-15T11:00:00Z', 90),
  E(K('2'), 'Alpha', 'silent', '2026-12-10T11:00:00Z', null),
  E(K('3'), 'charlie', 'degraded', null, 40),
  E(K('4'), 'bravo', 'healthy', '2026-12-15T11:30:00Z', 40),
  E(K('5'), 'echo', null, null, null),
];
const names = l => l.map(e => e.name);

test('#1763: the Overview filter round-trips independently of area, view and sort', () => {
  const h = V.hashWith('#/home?postnr=8000&other=x', { sort: 'name', find: '  Sø & Hill ' });
  assert.strictEqual(V.fromHash(h).find, 'Sø & Hill');
  assert.strictEqual(V.fromHash(h).sort, 'name');
  assert.strictEqual(ctx.HomeArea.hashCode(h), '8000');
  assert.ok(h.includes('other=x'));
  assert.ok(!V.hashWith(h, Object.assign({}, V.fromHash(h), { find: '' })).includes('find='));
  assert.strictEqual(V.parse({ find: 'x'.repeat(200) }).find.length, 100);
});

test('#1763: Overview starts in My order; explicit Attention survives reload and view changes', () => {
  assert.strictEqual(V.fromHash('#/home').sort, 'my-order');
  assert.strictEqual(V.toParams({ view: 'overview', sort: 'my-order' }).sort, '');
  const attention = V.hashWith('#/home', { view: 'overview', sort: 'attention' });
  assert.strictEqual(attention, '#/home?sort=attention');
  const listLink = V.hashWith(attention, Object.assign(V.fromHash(attention), { view: 'list' }));
  assert.strictEqual(V.fromHash(listLink).sort, 'attention');
  assert.strictEqual(V.listSort(V.fromHash('#/home?view=list').sort), 'attention', 'List defaults to Attention');
  assert.strictEqual(V.listSort('heard'), 'heard', 'List still accepts an explicit sort');
});

test('#1763: a filter matches displayed names and keys, case-insensitively and before paging', () => {
  const entries = list.concat(Array.from({ length: 60 }, (_, i) => E('extra-' + i, 'Repeater ' + i)));
  eq(names(V.matches(entries, ' ALP ')), ['Alpha']);
  eq(names(V.matches(entries, K('2').slice(0, 7))), ['Alpha']);
  eq(names(V.matches(entries, 'Repeater 59')), ['Repeater 59']);
  eq(names(V.matches(entries, '<img>')), []);
  eq(names(V.matches(entries, ' ')), names(entries));
  assert.strictEqual(entries.length, 65);
});

test('#1763: My order keeps the saved order through filtering', () => {
  const filtered = V.matches(list, 'a');
  const ordered = V.sorted(filtered, 'my-order', { [K('4')]: 'high' });
  eq(names(ordered), ['delta', 'Alpha', 'charlie', 'bravo']);
  assert.notStrictEqual(ordered, filtered, 'return a copy as for the other sorts');
});

test('sort: name A to Z, case-insensitive', () => {
  eq(names(V.sorted(list, 'name')), ['Alpha', 'bravo', 'charlie', 'delta', 'echo']);
});
test('sort: heard newest first, never heard last (ties by name)', () => {
  eq(names(V.sorted(list, 'heard')), ['bravo', 'delta', 'Alpha', 'charlie', 'echo']);
});
test('sort: score lowest first, no score last, ties by name', () => {
  eq(names(V.sorted(list, 'score')), ['bravo', 'charlie', 'delta', 'Alpha', 'echo']);
});
test('sort: attention by worst item, then status, then name; unknown sort = attention', () => {
  const worst = { [K('4')]: 'medium', [K('1')]: 'low' };
  eq(names(V.sorted(list, 'attention', worst)), ['bravo', 'delta', 'Alpha', 'charlie', 'echo']);
  eq(names(V.sorted(list, 'bogus', worst)), names(V.sorted(list, 'attention', worst)));
  eq(names(V.sorted(list, 'attention')), ['Alpha', 'charlie', 'bravo', 'delta', 'echo']);
  assert.notStrictEqual(V.sorted(list, 'name'), list, 'a new array; the input is not reordered');
  assert.strictEqual(list[0].name, 'delta');
});

test('page: 24 cards, Show more adds 24, short lists whole (moved from MyNodes.gridPage)', () => {
  const all = Array.from({ length: 200 }, (_, i) => i);
  assert.strictEqual(V.PAGE, 24);
  let p = V.page(all, V.PAGE);
  eq([p.visible.length, p.more], [24, 176]);
  p = V.page(all, 48);
  eq([p.visible.length, p.more], [48, 152]);
  p = V.page(all.slice(0, 10), 0);
  eq([p.visible.length, p.more], [10, 0]);
  eq(V.page(null, 24), { visible: [], more: 0 });
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
