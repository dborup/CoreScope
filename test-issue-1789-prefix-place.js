/**
 * #1789 — Prefix Tool: check and generate a prefix by place.
 *
 * Unit tests for public/prefix-place.js, the place logic of the Prefix
 * Tool (Analytics › Prefix Tool). Runs the real file (and the real
 * geo-distance.js and prefix-reserved.js it uses) in a vm context.
 *
 * Usage: node test-issue-1789-prefix-place.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

function load(files) {
  const sandbox = { window: {}, console, URLSearchParams };
  sandbox.window.window = sandbox.window;
  vm.createContext(sandbox);
  for (const f of files) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), sandbox, { filename: f });
  }
  return sandbox.window;
}

const W = load(['geo-distance.js', 'prefix-reserved.js', 'prefix-place.js']);
const PP = W.PrefixPlace;

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}

function key(prefixHex, fill) {
  return (prefixHex + (fill || '0').repeat(64)).slice(0, 64).toLowerCase();
}
function rep(prefixHex, lat, lon, name, fill) {
  return { public_key: key(prefixHex, fill), name: name || prefixHex, role: 'repeater', lat: lat, lon: lon };
}
// Rows' names as an array of this realm (vm arrays fail deepStrictEqual).
function names(rows) { return Array.from(rows, r => r.node.name); }
// A fixed rng: returns the values in turn, then 0.
function seq(values) { let i = 0; return () => (i < values.length ? values[i++] : 0); }

// A place in the middle of Denmark; 1 degree of latitude is ~111 km.
const HERE = { lat: 56.0, lon: 10.0 };

console.log('\n=== loads ===');
test('PrefixPlace is exported on window', () => assert.ok(PP && typeof PP.classify === 'function'));

console.log('\n=== default reach: 50 km, never above the site limit (maxHopDist, degrees; #1807) ===');
test('unset maxHopDist (client default 1.8 deg = 200 km) gives 50 km', () => assert.strictEqual(PP.defaultReachKm(undefined), 50));
test('maxHopDist 1.0 deg (111 km) gives 50 km', () => assert.strictEqual(PP.defaultReachKm(1.0), 50));
test('maxHopDist 0.4 deg (45 km) gives the site limit, 45 km', () => assert.strictEqual(PP.defaultReachKm(0.4), 45));
test('maxHopDist 0.2 deg (22 km) gives the site limit, 22 km', () => assert.strictEqual(PP.defaultReachKm(0.2), 22));
test('the site limit itself is still known: siteReachKm', () => {
  assert.strictEqual(PP.siteReachKm(undefined), 200);
  assert.strictEqual(PP.siteReachKm(0.9), 100);
  assert.strictEqual(PP.DEFAULT_REACH_KM, 50);
});
test('invalid maxHopDist (0, -1, NaN, string) falls back to the client default, so 50 km', () => {
  [0, -1, NaN, '1.0', null].forEach(v => assert.strictEqual(PP.defaultReachKm(v), 50));
});
test('the maximum reach stays the server limit (10 deg)', () => assert.strictEqual(PP.REACH_MAX_KM, 1113));
test('a reach in the address still wins over the default', () => {
  assert.strictEqual(PP.parseState(new URLSearchParams('near=' + 'a'.repeat(64) + '&reach=150')).reach, 150);
});

console.log('\n=== the address: rounding and parsing ===');
test('a point is rounded to 3 decimals (~100 m) in the address', () => {
  const pairs = PP.serializeState({ at: { lat: 55.676098, lon: 12.568337 }, near: null, reach: null });
  const m = new Map(pairs);
  assert.strictEqual(m.get('at'), '55.676,12.568');
  assert.strictEqual(m.get('near'), '');
  assert.strictEqual(m.get('reach'), '');
});
test('a point read from the address is rounded too', () => {
  const st = PP.parseState(new URLSearchParams('at=55.6760981,12.5683371'));
  assert.deepStrictEqual(JSON.parse(JSON.stringify(st.at)), { lat: 55.676, lon: 12.568 });
});
test('an out-of-range or malformed point is ignored', () => {
  ['91,10', '50,181', 'abc', '55.6', '55.6,', ',12', '1e3,2', '0,0'].forEach(v => {
    assert.strictEqual(PP.parseState(new URLSearchParams('at=' + encodeURIComponent(v))).at, null, v);
  });
});
test('near takes a full 64-hex key only, lower-cased', () => {
  const k = key('AB', 'C').toUpperCase();
  assert.strictEqual(PP.parseState(new URLSearchParams('near=' + k)).near, k.toLowerCase());
  assert.strictEqual(PP.parseState(new URLSearchParams('near=abcd')).near, null);
});
test('near wins over at when both are given', () => {
  const st = PP.parseState(new URLSearchParams('near=' + key('AB') + '&at=55,10'));
  assert.strictEqual(st.near, key('AB'));
  assert.strictEqual(st.at, null);
});
test('reach is whole km within bounds, else ignored', () => {
  assert.strictEqual(PP.parseState(new URLSearchParams('reach=25')).reach, 25);
  assert.strictEqual(PP.parseState(new URLSearchParams('reach=25.6')).reach, 26);
  ['0', '-3', 'x', '99999', ''].forEach(v => assert.strictEqual(PP.parseState(new URLSearchParams('reach=' + v)).reach, null, v));
});
test('serializeState writes near and reach, drops at', () => {
  const m = new Map(PP.serializeState({ at: null, near: key('AB'), reach: 40 }));
  assert.strictEqual(m.get('near'), key('AB'));
  assert.strictEqual(m.get('at'), '');
  assert.strictEqual(m.get('reach'), '40');
});
test('withParams keeps the other keys of the hash', () => {
  const h = PP.withParams('#/analytics?tab=prefix-tool&prefix=A3&region=CPH', [['near', key('AB')], ['at', ''], ['reach', '40']]);
  const q = new URLSearchParams(h.split('?')[1]);
  assert.strictEqual(h.split('?')[0], '#/analytics');
  assert.strictEqual(q.get('tab'), 'prefix-tool');
  assert.strictEqual(q.get('prefix'), 'A3');
  assert.strictEqual(q.get('region'), 'CPH');
  assert.strictEqual(q.get('near'), key('AB'));
  assert.strictEqual(q.get('reach'), '40');
  assert.ok(!q.has('at'));
});

console.log('\n=== positions ===');
test('hasPosition: 0,0, null, empty and out of range are no position', () => {
  assert.strictEqual(PP.hasPosition({ lat: 55, lon: 10 }), true);
  assert.strictEqual(PP.hasPosition({ lat: '55.1', lon: '10.2' }), true);
  [{ lat: 0, lon: 0 }, { lat: null, lon: 10 }, { lat: '', lon: '' }, {}, { lat: 95, lon: 10 }, null].forEach(n =>
    assert.strictEqual(PP.hasPosition(n), false, JSON.stringify(n)));
});

console.log('\n=== two hops in the neighbour graph ===');
const A = key('A1', '1'), B = key('B1', '1'), C = key('C1', '1'), D = key('D1', '1'), E = key('E1', '1');
const edges = [
  { source: A, target: B, ambiguous: false },
  { source: B.toUpperCase(), target: C, ambiguous: false },
  { source: C, target: D, ambiguous: false },
  { source: A, target: 'prefix:e1', ambiguous: true },
  { source: A, target: E, ambiguous: true },
];
test('neighbours at 1 and 2 hops; 3 hops is out', () => {
  const h = PP.twoHopNeighbours(edges, A);
  assert.strictEqual(h.get(B), 1);
  assert.strictEqual(h.get(C), 2);
  assert.strictEqual(h.has(D), false);
});
test('ambiguous edges and prefix: endpoints never count', () => {
  const h = PP.twoHopNeighbours(edges, A);
  assert.strictEqual(h.has(E), false);
  assert.strictEqual(h.has('prefix:e1'), false);
});
test('the picked node itself is not its own neighbour', () => {
  assert.strictEqual(PP.twoHopNeighbours(edges, A).has(A), false);
});
test('no edges, or a key not in the graph, gives an empty map', () => {
  assert.strictEqual(PP.twoHopNeighbours(null, A).size, 0);
  assert.strictEqual(PP.twoHopNeighbours(edges, key('99')).size, 0);
});

console.log('\n=== classify: in reach, outside, no position ===');
const near1 = rep('AA', 56.1, 10.0, 'near-11km');           // ~11 km
const near2 = rep('AA11', 56.3, 10.0, 'near-33km', '2');    // ~33 km
const far1 = rep('AA22', 58.0, 10.0, 'far-222km', '3');     // ~222 km
const far2 = rep('BB', 59.0, 10.0, 'far-333km');            // ~333 km
const nopos = rep('AA33', 0, 0, 'no-pos', '4');
const list = [far2, nopos, far1, near2, near1];

test('by distance: within the reach is in, nearest first; the rest is outside, nearest first', () => {
  const c = PP.classify(list, { position: HERE, hops: null, reachKm: 50 });
  assert.deepStrictEqual(names(c.reach), ['near-11km', 'near-33km']);
  assert.deepStrictEqual(names(c.far), ['far-222km', 'far-333km']);
  assert.deepStrictEqual(names(c.unknown), ['no-pos']);
});
test('each row says which rule made it count, and its distance', () => {
  const c = PP.classify(list, { position: HERE, hops: null, reachKm: 50 });
  assert.strictEqual(c.reach[0].byDistance, true);
  assert.strictEqual(c.reach[0].byNeighbours, false);
  assert.ok(Math.abs(c.reach[0].km - 11.1) < 0.2, String(c.reach[0].km));
  assert.strictEqual(c.unknown[0].km, null);
});
test('a node without a position is never far: it is listed apart', () => {
  const c = PP.classify([nopos], { position: HERE, hops: null, reachKm: 50 });
  assert.strictEqual(c.far.length, 0);
  assert.strictEqual(c.reach.length, 0);
  assert.strictEqual(c.unknown.length, 1);
});
test('a heard neighbour counts even beyond the distance, and says so', () => {
  const hops = new Map([[far1.public_key, 2]]);
  const c = PP.classify(list, { position: HERE, hops: hops, reachKm: 50 });
  const r = c.reach.find(x => x.node === far1);
  assert.ok(r, 'far1 should be in reach');
  assert.strictEqual(r.byNeighbours, true);
  assert.strictEqual(r.byDistance, false);
  assert.strictEqual(r.hops, 2);
});
test('a heard neighbour without a position is in reach by neighbours, with no distance', () => {
  const hops = new Map([[nopos.public_key, 1]]);
  const c = PP.classify(list, { position: HERE, hops: hops, reachKm: 50 });
  const r = c.reach.find(x => x.node === nopos);
  assert.ok(r);
  assert.strictEqual(r.km, null);
  assert.strictEqual(c.unknown.length, 0);
});
test('a place with no position: only neighbours count; others are not judged', () => {
  const hops = new Map([[near1.public_key, 1]]);
  const c = PP.classify(list, { position: null, hops: hops, reachKm: 50 });
  assert.deepStrictEqual(names(c.reach), ['near-11km']);
  assert.strictEqual(c.far.length, 0);
  assert.strictEqual(c.unknown.length, 4);
});
test('the three groups add up to the list (no row lost or doubled)', () => {
  const c = PP.classify(list, { position: HERE, hops: new Map([[far1.public_key, 1]]), reachKm: 50 });
  assert.strictEqual(c.reach.length + c.far.length + c.unknown.length, list.length);
});

console.log('\n=== check a prefix by place ===');
test('holders of a prefix keep the groups; far holders are still listed', () => {
  const c = PP.classify(list, { position: HERE, hops: null, reachKm: 50 });
  const h = PP.holders(c, 'AA', 1);
  assert.deepStrictEqual(names(h.reach), ['near-11km', 'near-33km']);
  assert.deepStrictEqual(names(h.far), ['far-222km']);
  assert.deepStrictEqual(names(h.unknown), ['no-pos']);
  const h2 = PP.holders(c, 'AA22', 2);
  assert.deepStrictEqual(h2.reach.length, 0);
  assert.deepStrictEqual(names(h2.far), ['far-222km']);
});
test('holders can leave out one key (a pasted full key is not its own collision)', () => {
  const c = PP.classify(list, { position: HERE, hops: null, reachKm: 50 });
  const h = PP.holders(c, 'AA', 1, near1.public_key.toUpperCase());
  assert.deepStrictEqual(names(h.reach), ['near-11km', 'near-33km'].slice(1));
});

console.log('\n=== generate by place ===');
test('blocked prefixes are those of repeaters in reach or without a position', () => {
  const c = PP.classify(list, { position: HERE, hops: null, reachKm: 50 });
  const b1 = PP.blocked(c, 1);
  assert.deepStrictEqual([...b1].sort(), ['AA']);
  const b2 = PP.blocked(c, 2);
  assert.deepStrictEqual([...b2].sort(), ['AA00', 'AA11', 'AA33']);
});
test('ACCEPTANCE: a prefix held only by repeaters outside the reach is offered as free', () => {
  // Every 1-byte prefix but BB is held by a near repeater; BB is held only
  // by far2 (333 km away). The generator must offer BB.
  const nodes = [far2];
  for (let i = 1; i < 255; i++) {
    const p = i.toString(16).toUpperCase().padStart(2, '0');
    if (p !== 'BB') nodes.push(rep(p, 56.01, 10.0, 'n' + p));
  }
  const c = PP.classify(nodes, { position: HERE, hops: null, reachKm: 50 });
  const g = PP.generate(1, PP.blocked(c, 1), Math.random);
  assert.strictEqual(g.prefix, 'BB');
  assert.strictEqual(g.available, 1);
  assert.deepStrictEqual(names(PP.holders(c, "BB", 1).far), ['far-333km']);
});
test('generate never offers 00 or FF as a first byte', () => {
  const g1 = PP.generate(1, new Set(), seq([0, 255 / 256]));
  assert.ok(g1.prefix !== '00' && g1.prefix !== 'FF', g1.prefix);
  assert.strictEqual(g1.available, 254);
  for (let i = 0; i < 50; i++) {
    const g2 = PP.generate(2, new Set(), seq([0, 0.999999, 0.5]));
    assert.ok(!/^(00|FF)/.test(g2.prefix), g2.prefix);
  }
});
test('generate at 2 and 3 bytes skips blocked prefixes, with a fallback to enumeration', () => {
  // The rng always lands on 0101, which is blocked: the fallback enumerates.
  const g = PP.generate(2, new Set(['0101', '0100']), () => 0x0101 / 65536);
  assert.strictEqual(g.prefix, '0102');
  assert.strictEqual(g.available, 65536 - 512 - 2);
  const g3 = PP.generate(3, new Set(['ABCDEF']), seq([0xABCDEF / 16777216, 0x123456 / 16777216]));
  assert.strictEqual(g3.prefix, '123456');
});
test('availableCount: the space minus reserved minus blocked non-reserved prefixes', () => {
  assert.strictEqual(PP.availableCount(1, new Set()), 254);
  assert.strictEqual(PP.availableCount(1, new Set(['AA', '00'])), 253);
  assert.strictEqual(PP.availableCount(2, new Set(['AA00', 'FF12'])), 65536 - 512 - 1);
});
test('generate says none when every non-reserved prefix is blocked', () => {
  const all = new Set();
  for (let i = 1; i < 255; i++) all.add(i.toString(16).toUpperCase().padStart(2, '0'));
  const g = PP.generate(1, all, Math.random);
  assert.strictEqual(g.prefix, null);
  assert.strictEqual(g.available, 0);
});

console.log('\n=== summary: first bytes free near the place and network-wide ===');
test('free first bytes: 254 minus the held non-reserved first bytes', () => {
  assert.strictEqual(PP.freeFirstBytes(new Set()), 254);
  assert.strictEqual(PP.freeFirstBytes(new Set(['AA', 'BB', '00', 'FF'])), 252);
});
test('near the place counts only blocked first bytes; the network counts all', () => {
  const c = PP.classify(list, { position: HERE, hops: null, reachKm: 50 });
  const s = PP.summary(c, list);
  assert.strictEqual(s.freeHere, 253);     // AA blocked (near + no position)
  assert.strictEqual(s.freeNetwork, 252);  // AA and BB held
  assert.strictEqual(s.reachCount, 2);
  assert.strictEqual(s.farCount, 2);
  assert.strictEqual(s.unknownCount, 1);
  assert.strictEqual(s.reachCount + s.farCount + s.unknownCount, list.length);
});

console.log('\n=== #1807: the headline splits off the first bytes held only by unjudged repeaters ===');
test('heldOnlyUnknown: first bytes no repeater in reach uses but one with no position does', () => {
  const ccNopos = rep('CC', 0, 0, 'cc-no-pos', '5');
  const ffNopos = rep('FF', 0, 0, 'ff-no-pos', '6'); // reserved: never counted
  const l = list.concat([ccNopos, ffNopos]);
  const c = PP.classify(l, { position: HERE, hops: null, reachKm: 50 });
  const s = PP.summary(c, l);
  // AA is held in reach (and by no-pos AA33 too: not "only"); CC only by a no-pos one.
  assert.strictEqual(s.heldOnlyUnknown, 1);
  assert.strictEqual(s.freeHere, 252);
  // freeHere + heldOnlyUnknown = the first bytes free by distance alone.
  const byDistance = PP.freeFirstBytes(new Set(c.reach.map(r => String(r.node.public_key).toUpperCase().slice(0, 2))));
  assert.strictEqual(s.freeHere + s.heldOnlyUnknown, byDistance);
});
test('heldOnlyUnknown is 0 when every unjudged repeater shares a first byte with one in reach', () => {
  const c = PP.classify(list, { position: HERE, hops: null, reachKm: 50 });
  assert.strictEqual(PP.summary(c, list).heldOnlyUnknown, 0);
});
test('heldOnlyUnknown for a picked node without a position: everyone not heard is unjudged', () => {
  const self = rep('5C', 0, 0, 'picked');
  const heard = rep('DD', 57.0, 10.0, 'heard');
  const l = [self, heard, near1, far2];
  const hops = new Map([[String(heard.public_key).toLowerCase(), 1]]);
  const c = PP.classify(l, { position: null, hops: hops, reachKm: 50, selfKey: String(self.public_key).toUpperCase() });
  const s = PP.summary(c, l);
  assert.deepStrictEqual(names(c.unknown).sort(), ['far-333km', 'near-11km']);
  assert.strictEqual(s.heldOnlyUnknown, 2); // AA and BB
  assert.strictEqual(s.freeHere, 250);      // 5C, DD, AA, BB
});

console.log('\n=== round 2: the Check verdict ===');
test('verdict: a repeater in reach makes the prefix taken', () => {
  const c = PP.classify(list, { position: HERE, hops: null, reachKm: 50 });
  const v = PP.verdict(PP.holders(c, 'AA', 1));
  assert.strictEqual(v.kind, 'taken');
  assert.strictEqual(v.count, 2);
});
test('verdict: held only outside reach is free here', () => {
  const c = PP.classify(list, { position: HERE, hops: null, reachKm: 50 });
  const v = PP.verdict(PP.holders(c, 'BB', 1));
  assert.strictEqual(v.kind, 'free');
});
test('verdict: held only by a repeater with no known distance is not judged (never free)', () => {
  const c = PP.classify(list, { position: HERE, hops: null, reachKm: 50 });
  const v = PP.verdict(PP.holders(c, 'AA33', 2));
  assert.strictEqual(v.kind, 'unjudged');
  assert.strictEqual(v.count, 1);
  // and the generator agrees: AA33 is blocked
  assert.ok(PP.blocked(c, 2).has('AA33'));
});
test('verdict: a picked node with no position: a repeater not heard is not judged', () => {
  const c = PP.classify(list, { position: null, hops: new Map([[near1.public_key, 1]]), reachKm: 50 });
  assert.strictEqual(PP.verdict(PP.holders(c, 'BB', 1)).kind, 'unjudged');
  assert.strictEqual(PP.verdict(PP.holders(c, 'AA00', 2)).kind, 'taken');
});
test('verdict: no holder at all is free', () => {
  const c = PP.classify(list, { position: HERE, hops: null, reachKm: 50 });
  assert.strictEqual(PP.verdict(PP.holders(c, '77', 1)).kind, 'free');
});

console.log('\n=== round 2: the reach limit ===');
test('a repeater exactly at the reach is in reach (<=, not <)', () => {
  const km = W.GeoDistance.haversineKm(HERE.lat, HERE.lon, near1.lat, near1.lon);
  const c = PP.classify([near1], { position: HERE, hops: null, reachKm: km });
  assert.strictEqual(c.reach.length, 1);
  assert.strictEqual(c.reach[0].byDistance, true);
});
test('distanceText: an outside row never shows the reach itself', () => {
  const fmt = W.GeoDistance.formatKm;
  assert.strictEqual(PP.distanceText(11.12, 11, fmt), '11.1 km');
  assert.strictEqual(PP.distanceText(11.04, 11, fmt), '11.04 km');
  assert.strictEqual(PP.distanceText(5.04, 5, fmt), '5.04 km');
  assert.strictEqual(PP.distanceText(1.0004, 1, fmt), 'just over 1 km');
  assert.strictEqual(PP.distanceText(222.4, 50, fmt), '222 km');
  assert.strictEqual(PP.distanceText(11.6, 11, fmt), '12 km');
});
test('distanceText: an in-reach row keeps the plain distance', () => {
  const fmt = W.GeoDistance.formatKm;
  assert.strictEqual(PP.distanceText(10.96, 11, fmt), '11 km');
  assert.strictEqual(PP.distanceText(3.21, 11, fmt), '3.2 km');
});
test('the AA row 11.1 km away with reach 11 is outside and says 11.1 km', () => {
  const c = PP.classify([near1], { position: HERE, hops: null, reachKm: 11 });
  assert.strictEqual(c.far.length, 1);
  assert.strictEqual(PP.distanceText(c.far[0].km, 11, W.GeoDistance.formatKm), '11.1 km');
});

console.log('\n=== round 2: the picked node itself ===');
test('the picked node is in reach as itself, also with no position', () => {
  const self = rep('AA44', null, null, 'picked-nopos', '5');
  const c = PP.classify([self, far2], { position: null, hops: new Map(), reachKm: 50, selfKey: self.public_key.toUpperCase() });
  assert.strictEqual(c.reach.length, 1);
  assert.strictEqual(c.reach[0].self, true);
  assert.strictEqual(c.unknown.length, 1);
});
test('the picked node with a position is in reach as itself (not by distance only)', () => {
  const c = PP.classify(list, { position: HERE, hops: null, reachKm: 5, selfKey: near1.public_key });
  const r = c.reach.find(x => x.node === near1);
  assert.ok(r && r.self === true);
});

console.log('\n=== round 2: would a smaller reach help? ===');
test('smallerReachHelps: yes when a distance-counted repeater blocks the last free prefixes', () => {
  const nodes = [];
  for (let i = 1; i < 255; i++) nodes.push(rep(i.toString(16).toUpperCase().padStart(2, '0'), 56.3, 10.0, 'n' + i));
  const c = PP.classify(nodes, { position: HERE, hops: null, reachKm: 50 });
  assert.strictEqual(PP.generate(1, PP.blocked(c, 1), Math.random).prefix, null);
  assert.strictEqual(PP.smallerReachHelps(c, 1), true);
});
test('smallerReachHelps: no when only repeaters with no known distance block', () => {
  const nodes = [];
  for (let i = 1; i < 255; i++) nodes.push(rep(i.toString(16).toUpperCase().padStart(2, '0'), null, null, 'n' + i));
  const c = PP.classify(nodes, { position: HERE, hops: null, reachKm: 50 });
  assert.strictEqual(PP.smallerReachHelps(c, 1), false);
});
test('smallerReachHelps: no when only heard neighbours block', () => {
  const nodes = [], hops = new Map();
  for (let i = 1; i < 255; i++) {
    const n = rep(i.toString(16).toUpperCase().padStart(2, '0'), 59.0, 10.0, 'n' + i);
    nodes.push(n); hops.set(n.public_key, 1);
  }
  const c = PP.classify(nodes, { position: HERE, hops: hops, reachKm: 50 });
  assert.strictEqual(PP.smallerReachHelps(c, 1), false);
});

console.log('\n=== performance ===');
test('classify + blocked + summary on 3000 repeaters and 20000 edges stays under 100 ms', () => {
  const nodes = [];
  const es = [];
  for (let i = 0; i < 3000; i++) {
    const hex = (i * 2654435761 >>> 0).toString(16).padStart(8, '0');
    nodes.push(rep(hex, 54 + (i % 300) / 100, 8 + (i % 700) / 100, 'r' + i, String(i % 10)));
  }
  for (let i = 0; i < 20000; i++) {
    es.push({ source: nodes[i % 3000].public_key, target: nodes[(i * 7 + 1) % 3000].public_key, ambiguous: false });
  }
  const t0 = process.hrtime.bigint();
  const hops = PP.twoHopNeighbours(es, nodes[0].public_key);
  const c = PP.classify(nodes, { position: HERE, hops: hops, reachKm: 200 });
  PP.blocked(c, 1); PP.blocked(c, 2); PP.blocked(c, 3);
  PP.summary(c, nodes);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log('    (' + ms.toFixed(1) + ' ms)');
  assert.ok(ms < 100, ms + ' ms');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
