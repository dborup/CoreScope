/**
 * #1959 — Prefix Tool: a 2-byte or 3-byte suggestion also has a free first
 * byte near the place (the same rule as the 1-byte generator: held by a
 * repeater in reach, or by one with no known position), and says when it
 * does not. Unit tests for the pure rule in public/prefix-place.js; the
 * real file runs in a vm context.
 *
 * Usage: node test-issue-1959-first-byte.js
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
function key(prefixHex, fill) { return (prefixHex + (fill || '0').repeat(64)).slice(0, 64).toLowerCase(); }
function rep(prefixHex, lat, lon, name, fill) {
  return { public_key: key(prefixHex, fill), name: name || prefixHex, role: 'repeater', lat: lat, lon: lon };
}
function hex(i, b) { return i.toString(16).toUpperCase().padStart(b * 2, '0'); }
function seq(values) { let i = 0; return () => (i < values.length ? values[i++] : 0); }
function lcg(seed) { let s = seed; return () => { s = (s * 1664525 + 1013904223) % 4294967296; return s / 4294967296; }; }

const HERE = { lat: 56.0, lon: 10.0 };
function classified(repeaters, reachKm) {
  return PP.classify(repeaters, { position: HERE, hops: null, reachKm: reachKm || 50, selfKey: null });
}

console.log('#1959 first byte of a 2/3-byte suggestion');

test('firstByteShare counts holders in reach and with no position, not far ones', () => {
  const c = classified([
    rep('FE01', 56.1, 10.0), rep('FE02', 56.1, 10.1), // in reach
    rep('AA01', 60.0, 10.0),                           // far
    rep('BB01', null, null),                           // no position: counts
  ]);
  const s = PP.firstByteShare(c);
  assert.strictEqual(s.get('FE'), 2);
  assert.strictEqual(s.get('BB'), 1);
  assert.strictEqual(s.has('AA'), false);
});

test('firstByteShare keys are exactly the 1-byte blocked set (one rule)', () => {
  const c = classified([rep('FE01', 56.1, 10.0), rep('AA01', 60.0, 10.0), rep('BB01', null, null), rep('1001', 56.0, 10.1)]);
  const b1 = PP.blocked(c, 1);
  const keys = new Set(PP.firstByteShare(c).keys());
  assert.deepStrictEqual([...keys].sort(), [...b1].sort());
});

test('the own key counts: its first byte is held, as in the 1-byte rule', () => {
  const me = rep('3C11', 56.0, 10.0);
  const c = PP.classify([me, rep('FE01', 56.1, 10.0)], { position: HERE, hops: null, reachKm: 50, selfKey: me.public_key });
  assert.strictEqual(PP.firstByteShare(c).get('3C'), 1);
  assert.ok(PP.blocked(c, 1).has('3C'));
});

test('generate 2-byte: the first byte is free when one exists (never FE here)', () => {
  const c = classified([rep('FE01', 56.1, 10.0)]);
  const share = PP.firstByteShare(c);
  const blocked = PP.blocked(c, 2);
  for (let seed = 1; seed <= 200; seed++) {
    const g = PP.generate(2, blocked, lcg(seed), share);
    assert.ok(g.prefix, 'a prefix');
    assert.notStrictEqual(g.prefix.slice(0, 2), 'FE');
    assert.ok(!['00', 'FF'].includes(g.prefix.slice(0, 2)));
    assert.strictEqual(g.shared, 0);
  }
});

test('the issue case: FEA0 is unused but FE is held 39 km away -> FEA0 is not offered', () => {
  const c = classified([rep('FE77', 56.35, 10.0)]); // about 39 km north
  const km = c.reach[0].km;
  assert.ok(km > 38 && km < 40, 'km ' + km);
  assert.strictEqual(PP.blocked(c, 2).has('FEA0'), false); // the old rule said free
  const share = PP.firstByteShare(c);
  // forced to the FE first byte by an rng that picks it: still not offered
  const g = PP.generate(2, PP.blocked(c, 2), seq([(0xFE - 1) / 256 + 0.001, 0.5]), share);
  assert.notStrictEqual(g.prefix.slice(0, 2), 'FE');
});

test('generate 3-byte: free first byte too', () => {
  const c = classified([rep('1234AB', 56.1, 10.0), rep('77AAAA', 56.1, 10.0)]);
  const share = PP.firstByteShare(c);
  for (let seed = 1; seed <= 100; seed++) {
    const g = PP.generate(3, PP.blocked(c, 3), lcg(seed), share);
    assert.ok(!['12', '77', '00', 'FF'].includes(g.prefix.slice(0, 2)), g.prefix);
    assert.strictEqual(g.prefix.length, 6);
  }
});

test('no first byte free: picks among the least shared first bytes, reports the level', () => {
  // every usable first byte held in reach once, except 2A and 2B held 3 times and 2C twice? build: all 254 once...
  const reps = [];
  for (let i = 1; i <= 254; i++) reps.push(rep(hex(i, 1) + '00', 56.01, 10.0, 'r' + i, 'a'));
  // 10 gets two more holders; 20 gets one more: the least shared are all the others (1)
  reps.push(rep('1001', 56.02, 10.0, 'x1', 'b'), rep('1002', 56.02, 10.0, 'x2', 'b'), rep('2001', 56.02, 10.0, 'x3', 'b'));
  const c = classified(reps);
  const share = PP.firstByteShare(c);
  assert.strictEqual(PP.bestShare(share), 1);
  for (let seed = 1; seed <= 200; seed++) {
    const g = PP.generate(2, PP.blocked(c, 2), lcg(seed), share);
    assert.ok(g.prefix, 'never an error: a free 2-byte prefix is still a good choice');
    assert.strictEqual(g.shared, 1);
    assert.ok(!['10', '20'].includes(g.prefix.slice(0, 2)), g.prefix);
    assert.ok(!PP.blocked(c, 2).has(g.prefix));
  }
});

test('generate without share keeps the old behaviour (1-byte and plain 2-byte)', () => {
  const g1 = PP.generate(1, new Set(['AA']), seq([0]), null);
  assert.strictEqual(g1.prefix, '01');
  const g2 = PP.generate(2, new Set(['AAAA']), seq([0.5, 0.5, 0.5]), null);
  assert.ok(g2.prefix);
  const g1s = PP.generate(1, new Set(), seq([0]), new Map([['01', 5]]));
  assert.strictEqual(g1s.prefix, '01'); // share is for 2/3 bytes only
});

test('keepable: a shown prefix stays while its first byte is still among the best', () => {
  const c = classified([rep('FE01', 56.1, 10.0)]);
  const share = PP.firstByteShare(c);
  const blocked = PP.blocked(c, 2);
  assert.strictEqual(PP.keepable('AA11', 2, blocked, share), true);
  assert.strictEqual(PP.keepable('FEA0', 2, blocked, share), false); // FE is shared, others free
  assert.strictEqual(PP.keepable('FE01', 2, blocked, share), false);
  assert.strictEqual(PP.keepable('00AA', 2, blocked, share), false);
  // nothing free: the least shared level is 1, so a once-shared byte stays
  const reps = [];
  for (let i = 1; i <= 254; i++) reps.push(rep(hex(i, 1) + '00', 56.01, 10.0, 'r' + i, 'a'));
  const c2 = classified(reps);
  assert.strictEqual(PP.keepable('AB12', 2, PP.blocked(c2, 2), PP.firstByteShare(c2)), true);
});

test('hidden and blacklisted repeaters are never in the list: the rule only sees the list it is given', () => {
  const visible = [rep('AA01', 56.1, 10.0)];
  const share = PP.firstByteShare(classified(visible));
  assert.strictEqual(share.has('BB'), false);
});

test('firstByteVerdict: free / taken / unjudged by the same verdict as the check', () => {
  const c = classified([rep('FE01', 56.1, 10.0), rep('BB01', null, null), rep('AA01', 60.0, 10.0)]);
  assert.strictEqual(PP.verdict(PP.holders(c, 'FEA0', 1)).kind, 'taken');
  assert.strictEqual(PP.verdict(PP.holders(c, 'BB12', 1)).kind, 'unjudged');
  assert.strictEqual(PP.verdict(PP.holders(c, 'AA12', 1)).kind, 'free');
  assert.strictEqual(PP.verdict(PP.holders(c, 'CC12', 1)).kind, 'free');
});

test('allInReach: no place, every repeater counts (the 1-byte generator rule)', () => {
  const reps = [rep('FE01', 56.1, 10.0), rep('FE02', null, null), rep('AB01', 10, 10)];
  const c = PP.allInReach(reps);
  assert.strictEqual(c.reach.length, 3);
  assert.strictEqual(c.far.length + c.unknown.length, 0);
  assert.strictEqual(PP.firstByteShare(c).get('FE'), 2);
  assert.strictEqual(PP.holders(c, 'FE01', 2, key('FE01')).reach.length, 0); // the pasted key itself is left out
  assert.strictEqual(PP.holders(c, 'FE01', 1, key('FE01')).reach.length, 1); // its first byte: the other FE repeater
});

test('a real-looking case counted directly: 400 repeaters, 2-byte', () => {
  const rnd = lcg(42);
  const reps = [];
  for (let i = 0; i < 400; i++) {
    const near = i % 3 === 0;
    const k = Math.floor(rnd() * 65536);
    reps.push(rep(hex(k, 2), near ? 56.0 + rnd() * 0.3 : 58.0 + rnd(), 10.0 + rnd() * 0.2, 'r' + i, 'c'));
  }
  reps.push(rep('AAAA', null, null, 'nopos', 'd'));
  const c = classified(reps);
  const g = PP.generate(2, PP.blocked(c, 2), lcg(7), PP.firstByteShare(c));
  // the count, done by hand: walk all 65536, keep the ones the rule allows
  const heldFirst = new Set(), heldFull = new Set();
  for (const r of reps) {
    const km = r.lat == null ? null : require(path.join(__dirname, 'public', 'geo-distance.js')) && W.GeoDistance.haversineKm(HERE.lat, HERE.lon, r.lat, r.lon);
    if (km === null || km <= 50) { heldFirst.add(r.public_key.slice(0, 2).toUpperCase()); heldFull.add(r.public_key.slice(0, 4).toUpperCase()); }
  }
  let free = 0, freeFirst = 0;
  for (let i = 0; i < 65536; i++) {
    const p = hex(i, 2), f = p.slice(0, 2);
    if (f === '00' || f === 'FF') continue;
    if (!heldFull.has(p)) free++;
    if (!heldFull.has(p) && !heldFirst.has(f)) freeFirst++;
  }
  assert.strictEqual(g.available, free);
  assert.strictEqual(g.availableFirstFree, freeFirst);
  assert.ok(freeFirst > 0 && freeFirst < free);
  assert.ok(!heldFirst.has(g.prefix.slice(0, 2)));
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
