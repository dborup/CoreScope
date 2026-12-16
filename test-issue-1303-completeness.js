/* Unit tests for #1303 M5: the completeness meter and the Owned / Watched
 * card sections, on the real modules:
 *
 *   - public/station-completeness.js: the ONE completeness count, shared
 *     with #1306 M3 (owner decision B on #1306: six items, height,
 *     hardware, antenna, battery, solar and photo; no contact). An item
 *     that does not apply counts as done (battery or solar not among the
 *     named power sources, #1306 decision 5); a stale station counts as
 *     missing; a held or pending claim is not in the summary's flags at
 *     all (cmd/server/my_mesh_summary_m5_test.go pins that side).
 *   - public/my-mesh-overview.js buildModel: owned cards first under
 *     "Your nodes", watched cards after under "Nodes you watch", the meter
 *     on owned cards only, and no split and no meter when the viewer owns
 *     nothing (Q4).
 *
 * Run: node test-issue-1303-completeness.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ctx = {
  console, Date, URLSearchParams, fetch: async () => ({ json: async () => ({}) }),
  document: { readyState: 'complete', createElement: () => ({}), head: { appendChild() {} }, getElementById: () => null, addEventListener() {} },
};
ctx.window = ctx;
vm.createContext(ctx);
for (const f of ['roles.js', 'heard-by.js', 'my-mesh-observers.js', 'recommended-adverts.js', 'my-mesh-activity.js',
  'my-mesh-attention.js', 'station-completeness.js', 'my-mesh-overview.js']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), ctx, { filename: f });
}
const C = ctx.StationCompleteness;
const O = ctx.MyMeshOverview;
// Never pass an undefined message: Node 26 rejects it (ERR_INVALID_ARG_TYPE)
// instead of printing the diff (review PR#1347 N2).
const eq = (a, b, m) => {
  const got = JSON.parse(JSON.stringify(a));
  if (m === undefined) assert.deepStrictEqual(got, b);
  else assert.deepStrictEqual(got, b, m);
};

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

// A full station as the summary serves it (POST /api/my-mesh/summary).
const FULL = { stale: false, height: true, hardware: true, antenna: true, power: true, powerSolar: true, powerBattery: true,
  batteryWh: true, solarW: true, photo: true, publicContact: false };
const ALL = ['height', 'hardware', 'antenna', 'battery', 'solar', 'photo'];

console.log('\n=== #1303 M5: station completeness (shared with #1306 M3) ===');

test('the six items, in order, with labels; no contact item (#1306 decision B)', () => {
  eq(C.ITEMS.map((i) => i.key), ALL);
  C.ITEMS.forEach((i) => assert.ok(typeof i.label === 'string' && i.label.length > 2, i.key));
  assert.ok(!C.ITEMS.some((i) => /contact/i.test(i.key + i.label)));
  assert.strictEqual(C.TOTAL, 6);
});

test('a full station is 6 of 6 with nothing missing, and is not shown', () => {
  const r = C.compute(C.fromSummary(FULL));
  eq(r, { done: 6, total: 6, missing: [], stale: false });
  assert.strictEqual(C.shown(r), false);
});

test('each item missing in turn costs exactly that item', () => {
  const unset = { height: ['height'], hardware: ['hardware'], antenna: ['antenna'], battery: ['batteryWh'], solar: ['solarW'], photo: ['photo'] };
  ALL.forEach((key) => {
    const s = Object.assign({}, FULL);
    unset[key].forEach((f) => { s[f] = false; });
    const r = C.compute(C.fromSummary(s));
    eq([r.done, r.missing], [5, [key]], key);
    assert.strictEqual(C.shown(r), true, key);
  });
});

test('mains only: battery and solar do not apply, so they count as done (decision 5)', () => {
  const s = Object.assign({}, FULL, { powerSolar: false, powerBattery: false, batteryWh: false, solarW: false });
  eq(C.compute(C.fromSummary(s)), { done: 6, total: 6, missing: [], stale: false });
});

test('battery only: no "Solar" chip; battery counts once its Wh is given', () => {
  const s = Object.assign({}, FULL, { powerSolar: false, solarW: false, batteryWh: false });
  eq(C.compute(C.fromSummary(s)).missing, ['battery']);
  s.batteryWh = true;
  eq(C.compute(C.fromSummary(s)).missing, []);
});

test('solar and battery named without values: both missing', () => {
  const s = Object.assign({}, FULL, { batteryWh: false, solarW: false });
  eq(C.compute(C.fromSummary(s)).missing, ['battery', 'solar']);
});

test('no power named yet: battery and solar are both still to give', () => {
  const s = Object.assign({}, FULL, { power: false, powerSolar: false, powerBattery: false, batteryWh: false, solarW: false });
  eq(C.compute(C.fromSummary(s)).missing, ['battery', 'solar']);
});

test('an empty station (nothing approved, e.g. a claim held for review or pending) is 0 of 6', () => {
  const none = { stale: false, height: false, hardware: false, antenna: false, power: false, powerSolar: false,
    powerBattery: false, batteryWh: false, solarW: false, photo: false, publicContact: false };
  eq(C.compute(C.fromSummary(none)), { done: 0, total: 6, missing: ALL, stale: false });
});

test('a stale station counts every item as missing, whatever its flags say', () => {
  const r = C.compute(C.fromSummary(Object.assign({}, FULL, { stale: true })));
  eq(r, { done: 0, total: 6, missing: ALL, stale: true });
});

test('null station (details off, no position) and junk give no meter', () => {
  [null, undefined, 'x', 3, []].forEach((v) => assert.strictEqual(C.fromSummary(v), null, String(v)));
  assert.strictEqual(C.compute(null), null);
  assert.strictEqual(C.shown(null), false);
});

test('flags are cast at the boundary: only true counts ("true", 1 do not)', () => {
  const s = { height: 'true', hardware: 1, antenna: true, power: true, powerSolar: false, powerBattery: false, photo: 'yes' };
  eq(C.compute(C.fromSummary(s)).missing, ['height', 'hardware', 'photo']);
});

test('fieldHash: the node page owner form at that field; key encoded; unknown field refused', () => {
  const pk = 'ab'.repeat(32);
  assert.strictEqual(C.fieldHash(pk, 'battery'), '#/nodes/' + pk + '?section=node-antenna&field=battery');
  assert.strictEqual(C.fieldHash('a b<', 'photo'), '#/nodes/a%20b%3C?section=node-antenna&field=photo');
  assert.strictEqual(C.fieldHash(pk, 'contact'), '');
  assert.strictEqual(C.fieldHash(pk, 'constructor'), '');
  ALL.forEach((k) => assert.strictEqual(C.isField(k), true, k));
  ['', 'toString', '__proto__', 'contactPublic'].forEach((k) => assert.strictEqual(C.isField(k), false, k));
});

console.log('\n=== #1303 M5: Owned / Watched card sections in buildModel ===');

const key = (c) => c.repeat(64);
// One clock reading: the card signature includes the summary entry, so a
// lastHeard read per model() made the "stable" check flaky (1 ms apart).
const HEARD = new Date(Date.now() - 60e3).toISOString();
const node = (k, extra) => Object.assign({ key: k, found: true, name: 'N ' + k.slice(0, 2), role: 'repeater', hasPosition: true,
  stats: { lastHeard: HEARD }, heard: {} }, extra);
const deps = {
  attention: ctx.MyMeshAttention, activity: ctx.MyMeshActivity, observers: ctx.MyMeshObservers, recommended: ctx.RecommendedAdverts,
  completeness: C, truncate: (s, n) => String(s).slice(0, n), timeAgo: () => '1m ago',
};
function model(links, stations) {
  const keys = [key('a'), key('b'), key('c'), key('d'), key('e')];
  const summary = { nodes: keys.map((k, i) => node(k, { station: stations ? stations[i] : FULL })) };
  return O.buildModel({ myNodes: keys.map((k) => ({ pubkey: k, name: '' })), summary, observerIndex: null, recCfg: null,
    linkFor: (k) => links[k] || null, scores: null }, deps);
}

test('owned cards first ("Your nodes"), then watched, each in My nodes order', () => {
  const m = model({ [key('b')]: { tier: 'verified' }, [key('d')]: { tier: 'self_reported' } });
  eq(m.cards.map((c) => c.key[0]), ['b', 'd', 'a', 'c', 'e']);
  eq(m.cards.map((c) => c.model.section), ['owned', 'owned', 'watched', 'watched', 'watched']);
  eq(m.sections, { split: true, owned: 2, watched: 3 });
  eq(m.cards.map((c) => c.model.tier), ['verified', 'self_reported', '', '', '']);
});

test('the meter is on owned cards only, from the summary station', () => {
  const half = Object.assign({}, FULL, { hardware: false, photo: false, batteryWh: false });
  const m = model({ [key('b')]: { tier: 'verified' } }, [half, half, half, half, half]);
  const b = m.cards.find((c) => c.key[0] === 'b').model;
  eq(b.meter, { done: 3, total: 6, missing: ['hardware', 'battery', 'photo'], stale: false });
  m.cards.filter((c) => c.key[0] !== 'b').forEach((c) => assert.strictEqual(c.model.meter, null, c.key[0]));
});

test('an owned node without a station (details off, no position) or not found has no meter', () => {
  const m = model({ [key('a')]: { tier: 'verified' } }, [null, FULL, FULL, FULL, FULL]);
  assert.strictEqual(m.cards[0].model.meter, null);
});

test('signed out or no links: no split, My nodes order, no section and no meter (Q4)', () => {
  const m = model({});
  eq(m.cards.map((c) => c.key[0]), ['a', 'b', 'c', 'd', 'e']);
  eq(m.sections, { split: false, owned: 0, watched: 0 });
  m.cards.forEach((c) => { assert.strictEqual(c.model.section, null); assert.strictEqual(c.model.meter, null); });
});

test('the meter is not an attention item (decision 2), however incomplete', () => {
  const none = { height: false, hardware: false, antenna: false, power: false, photo: false };
  const m = model({ [key('a')]: { tier: 'verified' } }, [none, none, none, none, none]);
  const rules = [];
  ['owned', 'watched'].forEach((g) => m.attention[g].forEach((it) => rules.push(it.rule)));
  assert.ok(!rules.some((r) => /station|complete|photo|hardware|antenna/i.test(r)), rules.join(','));
  eq(m.cards[0].model.meter.done, 0);
});

test('the card signature changes with the meter and the section, so a changed card is redrawn', () => {
  const a = model({ [key('a')]: { tier: 'verified' } });
  const b = model({ [key('a')]: { tier: 'verified' } }, [Object.assign({}, FULL, { photo: false }), FULL, FULL, FULL, FULL]);
  const c = model({});
  assert.notStrictEqual(a.cards[0].sig, b.cards[0].sig, 'meter');
  assert.notStrictEqual(a.cards[0].sig, c.cards[0].sig, 'owned → watched');
  assert.strictEqual(a.cards[0].sig, model({ [key('a')]: { tier: 'verified' } }).cards[0].sig, 'stable');
});

console.log('\n=== #1303 M5: the node page opens the owner form at field= ===');

// The real antenna-claims.js, loaded as test-antenna-claims.js loads it.
const ac = { console, Promise, Math, JSON, Object, Array, String, Number, encodeURIComponent, URLSearchParams, setTimeout, clearTimeout };
ac.window = ac;
vm.createContext(ac);
['antenna-height.js', 'admin-key.js', 'hardware.js', 'station-photos.js', 'antenna-claims.js'].forEach((f) =>
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), ac, { filename: f }));
const AC = ac.AntennaClaims;

test('fieldParam reads every meter item from the chip link, and nothing else', () => {
  const pk = 'ab'.repeat(32);
  ALL.forEach((k) => assert.strictEqual(AC.fieldParam(C.fieldHash(pk, k)), k, k));
  ['', '#/nodes/x?section=node-antenna', '#/nodes/x?field=contactAdmin', '#/nodes/x?field=toString', '#/nodes/x?field=__proto__']
    .forEach((h) => assert.strictEqual(AC.fieldParam(h), null, h));
});

test('withoutField drops field= once used and keeps the rest of the link', () => {
  assert.strictEqual(AC.withoutField('#/nodes/ab?section=node-antenna&field=battery'), '#/nodes/ab?section=node-antenna');
  assert.strictEqual(AC.withoutField('#/nodes/ab?field=photo'), '#/nodes/ab');
  assert.strictEqual(AC.withoutField('#/nodes/ab?section=node-antenna&claim=X&field=height'), '#/nodes/ab?section=node-antenna&claim=X');
  assert.strictEqual(AC.withoutField('#/nodes/ab?section=node-antenna'), '#/nodes/ab?section=node-antenna');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
