/* Unit tests for #1303 M4: "Who hears me" and the map panel's data.
 *
 *   - public/geo-distance.js: the one haversine of the frontend (it was
 *     three copies: hop-resolver.js, route-render.js, route-view.js) and
 *     the distance text;
 *   - public/my-mesh-reach.js: the hearer rows of a card and the map
 *     panel's nodes, observers and lines, from ONE summary answer and the
 *     /observers index the page already has (no request of its own).
 *
 * The real my-mesh-observers.js is loaded beside them (its full-key match
 * is how an observer row is found), and the three old callers are checked
 * against the shared function.
 *
 * Run: node test-issue-1303-reach.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ctx = { console, Date, Math, Number, JSON, Map, Set, isFinite, setTimeout, clearTimeout };
ctx.window = ctx;
vm.createContext(ctx);
const load = (f) => vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), ctx, { filename: f });
['geo-distance.js', 'my-mesh-observers.js', 'my-mesh-reach.js'].forEach(load);
const G = ctx.GeoDistance;
const R = ctx.MyMeshReach;
const O = ctx.MyMeshObservers;
const deps = { observers: O, geo: G };
const eq = (a, b, m) => assert.deepStrictEqual(JSON.parse(JSON.stringify(a)), b, m);

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

const k = (c) => c.repeat(64);
const obsRow = (id, extra) => Object.assign({ id: id.toUpperCase(), name: 'Obs ' + id.slice(0, 2) }, extra);
const idx = (rows) => O.index({ observers: rows });

console.log('\n=== geo-distance.js ===');

test('haversineKm: Copenhagen to Aarhus is about 157 km; the same point is 0', () => {
  const d = G.haversineKm(55.6761, 12.5683, 56.1629, 10.2039);
  assert(d > 155 && d < 159, 'CPH-AAR ' + d);
  assert.strictEqual(G.haversineKm(55, 12, 55, 12), 0);
});

test('haversineKm casts at the boundary: numeric strings count, null / "" / NaN / booleans do not', () => {
  assert.strictEqual(G.haversineKm('55', '12', 55, 12), 0);
  for (const bad of [null, undefined, '', 'x', NaN, Infinity, true]) {
    assert.strictEqual(G.haversineKm(bad, 12, 55, 12), null, 'lat ' + String(bad));
    assert.strictEqual(G.haversineKm(55, 12, 55, bad), null, 'lon2 ' + String(bad));
  }
});

test('formatKm: metres under 1 km, one decimal under 10 km, whole km above', () => {
  assert.strictEqual(G.formatKm(0), '0 m');
  assert.strictEqual(G.formatKm(0.004), '0 m');
  assert.strictEqual(G.formatKm(0.856), '860 m');
  assert.strictEqual(G.formatKm(0.996), '1.0 km', '995+ m rounds up to a kilometre, never "1000 m"');
  assert.strictEqual(G.formatKm(1), '1.0 km');
  assert.strictEqual(G.formatKm(4.24), '4.2 km');
  assert.strictEqual(G.formatKm(9.96), '10 km', 'never "10.0 km"');
  assert.strictEqual(G.formatKm(37.4), '37 km');
  assert.strictEqual(G.formatKm('12.6'), '13 km', 'a string is cast');
  for (const bad of [null, undefined, '', -1, NaN, 'far']) assert.strictEqual(G.formatKm(bad), '', String(bad));
});

test('the three old copies now give the shared distance (hop-resolver km; route-render / route-view whole km)', () => {
  const c2 = { console, Math, Object, Array, Number, Date, Map, Set, JSON, String, Boolean, parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, setTimeout, clearTimeout };
  c2.window = c2;
  vm.createContext(c2);
  for (const f of ['geo-distance.js', 'hop-resolver.js']) vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), c2);
  const want = G.haversineKm(55.6761, 12.5683, 56.1629, 10.2039);
  assert.strictEqual(c2.HopResolver.haversineKm(55.6761, 12.5683, 56.1629, 10.2039), want);
  // HopResolver keeps the coercion of the copy it replaced (PR #1346 nit 4):
  // undefined / NaN / 'abc' give NaN (its sorts rank them last), while null
  // and '' count as 0, as the old arithmetic on the raw arguments did. The
  // reference is that old formula, verbatim.
  const oldHop = (lat1, lon1, lat2, lon2) => {
    const R = 6371;
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) ** 2 +
      Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
      Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  };
  for (const bad of [undefined, NaN, 'abc']) {
    assert(Number.isNaN(c2.HopResolver.haversineKm(bad, 12, 55, 12)), 'HopResolver gives NaN for lat ' + String(bad));
    assert(Number.isNaN(c2.HopResolver.haversineKm(55, 12, 55, bad)), 'HopResolver gives NaN for lon2 ' + String(bad));
  }
  for (const zero of [null, '']) {
    const got = c2.HopResolver.haversineKm(zero, 12, 55, 12);
    assert(Math.abs(got - oldHop(zero, 12, 55, 12)) < 1e-9 && Math.abs(got - 6115.7) < 0.1,
      'HopResolver counts lat ' + JSON.stringify(zero) + ' as 0, as before the move: ' + got);
    assert(Math.abs(c2.HopResolver.haversineKm(55, 12, 55, zero) - oldHop(55, 12, 55, zero)) < 1e-9, 'lon2 ' + JSON.stringify(zero));
  }
  assert.strictEqual(c2.HopResolver.haversineKm('55', '12', 55, 12), 0, 'numeric strings still count');
  // route-render.js exports its wrapper for tests; route-view.js keeps it
  // private, so its body is checked to call the shared one.
  const rr = fs.readFileSync(path.join(__dirname, 'public', 'route-render.js'), 'utf8');
  const rv = fs.readFileSync(path.join(__dirname, 'public', 'route-view.js'), 'utf8');
  const hr = fs.readFileSync(path.join(__dirname, 'public', 'hop-resolver.js'), 'utf8');
  const an = fs.readFileSync(path.join(__dirname, 'public', 'analytics.js'), 'utf8');
  assert(!/atan2\(\s*Math\.sqrt/.test(an), 'analytics.js carries no inline haversine fallback');
  for (const [name, src] of [['route-render.js', rr], ['route-view.js', rv], ['hop-resolver.js', hr]]) {
    assert(/GeoDistance\.haversineKm\(/.test(src), name + ' calls GeoDistance.haversineKm');
    // hop-resolver.js keeps its equirectangular pointKm (a deliberate fast
    // approximation for the path model, not a haversine); no file keeps the
    // haversine's atan2 form.
    assert(!/atan2\(\s*Math\.sqrt/.test(src), name + ' carries no haversine of its own');
  }
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  assert(html.indexOf('geo-distance.js') > 0 && html.indexOf('geo-distance.js') < html.indexOf('hop-resolver.js'),
    'index.html loads geo-distance.js before hop-resolver.js');
});

test('NodeShare.shortURL: the #772 8-character link, one helper for the node page and the My Mesh card', () => {
  const c3 = { console };
  c3.window = c3;
  vm.createContext(c3);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', 'node-share.js'), 'utf8'), c3);
  assert.strictEqual(c3.NodeShare.shortURL({ origin: 'https://m.example' }, k('a')), 'https://m.example/#/nodes/aaaaaaaa');
  const nodes = fs.readFileSync(path.join(__dirname, 'public', 'nodes.js'), 'utf8');
  // #1770: through shortCopyURL, read at copy time with the role.
  assert(/NodeShare\.shortCopyURL\(n\.public_key, n\.role\)/.test(nodes), 'nodes.js uses it');
  assert(!/'\/#\/nodes\/' \+ n\.public_key\.slice\(0, 8\)/.test(nodes), 'nodes.js keeps no copy');
});

console.log('\n=== my-mesh-reach.js: positions ===');

test('observerPoint: GPS only (hasPosition true, finite, not 0,0); a ≈ estimate or a string flag is no point', () => {
  eq(R.observerPoint({ hasPosition: true, lat: 55.1, lon: '12.2' }), [55.1, 12.2]);
  assert.strictEqual(R.observerPoint({ hasPosition: true, lat: 0, lon: 0 }), null, '0,0');
  assert.strictEqual(R.observerPoint({ hasPosition: 'true', lat: 55, lon: 12 }), null, 'string flag');
  assert.strictEqual(R.observerPoint({ hasPosition: false, lat: 55, lon: 12 }), null, 'flag false');
  assert.strictEqual(R.observerPoint({ hasPosition: false, positionSource: 'postnummer', approxLat: 55, approxLon: 12 }), null, '≈');
  assert.strictEqual(R.observerPoint({ hasPosition: true, lat: null, lon: 12 }), null, 'null lat');
  assert.strictEqual(R.observerPoint({ hasPosition: true, lat: 95, lon: 12 }), null, 'out of range');
  assert.strictEqual(R.observerPoint(null), null);
});

test('nodePoint: the summary lat/lon only with hasPosition; a not-found entry has none', () => {
  eq(R.nodePoint({ found: true, hasPosition: true, lat: 55.6, lon: 12.5 }), [55.6, 12.5]);
  assert.strictEqual(R.nodePoint({ found: true, hasPosition: false, lat: 55.6, lon: 12.5 }), null);
  assert.strictEqual(R.nodePoint({ found: true, hasPosition: true }), null, 'an older server without lat/lon');
  assert.strictEqual(R.nodePoint({ key: k('a'), found: false }), null);
});

console.log('\n=== my-mesh-reach.js: who hears me ===');

const node = (extra) => Object.assign({ key: k('a'), found: true, hasPosition: true, lat: 55.0, lon: 12.0 }, extra);
const top = (n) => Array.from({ length: n }, (_, i) => ({ id: k(String(i + 1)), name: 'O' + (i + 1), snr: 5 - i, count: 10 - i, lastHeard: null }));

test('hearers: the top direct observers in the server order, with SNR and a distance from the /observers position', () => {
  const s = node({ heard: { directCount: 2, top: [
    { id: k('1'), name: 'North', snr: 7.25, count: '12', lastHeard: '2026-12-16T10:00:00Z' },
    { id: k('2'), name: 'Nowhere', snr: null, count: 3, lastHeard: null },
  ] } });
  const rows = R.hearers(s, idx([obsRow(k('1'), { hasPosition: true, lat: 55.1, lon: 12.0 }), obsRow(k('2'), { hasPosition: false })]), deps);
  assert.strictEqual(rows.length, 2);
  assert.strictEqual(rows[0].id, k('1'));
  assert.strictEqual(rows[0].name, 'North');
  assert.strictEqual(rows[0].snr, 7.25);
  assert.strictEqual(rows[0].count, 12, 'count cast to a number');
  assert(Math.abs(rows[0].km - 11.12) < 0.05, 'km ' + rows[0].km);
  eq(rows[0].point, [55.1, 12]);
  assert.strictEqual(rows[1].km, null, 'an observer with no GPS position has no distance');
  assert.strictEqual(rows[1].snr, null);
  eq(R.hearerMeta(rows[0], G), 'SNR 7.3 dB · 11 km · 12 receptions');
  eq(R.hearerMeta(rows[1], G), 'no SNR · position unknown · 3 receptions');
});

test('hearers: at most 5, even when the server sends more; no top -> []', () => {
  assert.strictEqual(R.hearers(node({ heard: { directCount: 9, top: top(7) } }), idx([]), deps).length, 5);
  eq(R.hearers(node({ heard: null }), idx([]), deps), []);
  eq(R.hearers({ key: k('a'), found: false }, idx([]), deps), []);
});

test('hearers: no distance when MY node has no position; an unavailable index gives names and SNR only', () => {
  const s = node({ hasPosition: false, heard: { directCount: 1, top: top(1) } });
  const rows = R.hearers(s, idx([obsRow(k('1'), { hasPosition: true, lat: 56, lon: 12 })]), deps);
  assert.strictEqual(rows[0].km, null);
  const off = R.hearers(node({ heard: { directCount: 1, top: top(1) } }), O.index(null), deps);
  assert.strictEqual(off[0].km, null);
  assert.strictEqual(off[0].point, null);
  assert.strictEqual(off[0].name, 'O1');
});

test('hearers: a missing name falls back to the id; a markup name stays a plain string', () => {
  const rows = R.hearers(node({ heard: { directCount: 2, top: [{ id: k('1'), name: '', snr: 1, count: 1 }, { id: k('2'), name: '<img src=x onerror=alert(1)>', snr: 1, count: 1 }] } }), idx([]), deps);
  assert.strictEqual(rows[0].name, k('1'));
  assert.strictEqual(rows[1].name, '<img src=x onerror=alert(1)>');
});

console.log('\n=== my-mesh-reach.js: map data ===');

test('mapData: one line per positioned direct observer, observers drawn once, nodes without a position counted', () => {
  const observers = idx([
    obsRow(k('1'), { hasPosition: true, lat: 55.2, lon: 12.1 }),
    obsRow(k('2'), { hasPosition: true, lat: 55.3, lon: 12.2 }),
    obsRow(k('3'), { hasPosition: false, positionSource: 'postnummer', approxLat: 55.4, approxLon: 12.3, approxPostnummer: { code: '2100' } }),
  ]);
  const a = node({ key: k('a'), name: 'A', heard: { directCount: 3, top: top(3) } });
  const b = node({ key: k('b'), name: 'B', lat: 56, lon: 10, heard: { directCount: 1, top: [top(2)[1]] } });
  const c = node({ key: k('c'), name: 'C', hasPosition: false, heard: { directCount: 1, top: top(1) } });
  const d = { key: k('d'), found: false };
  const m = R.mapData([
    { key: k('a'), name: 'A', s: a }, { key: k('b'), name: 'B', s: b },
    { key: k('c'), name: 'C', s: c }, { key: k('d'), name: 'D', s: d },
  ], observers, deps);
  eq(m.nodes.map((n) => n.key), [k('a'), k('b')]);
  assert.strictEqual(m.unplaced, 2, 'C (no position) and D (not found)');
  // A: observers 1 and 2 (3 is only ≈, no line). B: observer 2. C: none.
  eq(m.lines.map((l) => l.key + '>' + l.id.slice(0, 1)), [k('a') + '>1', k('a') + '>2', k('b') + '>2']);
  eq(m.observers.map((o) => o.id.slice(0, 1)), ['1', '2'], 'observer 2 once although it hears two nodes');
  eq(m.lines[0].from, [55, 12]);
  eq(m.lines[0].to, [55.2, 12.1]);
  assert(m.lines[0].km > 0);
  eq(m.bounds.length, 4, 'bounds: two nodes and two observers');
});

test('mapData: at most 5 lines per node, and an observer missing from the index (hidden or gone) draws nothing', () => {
  const rows = Array.from({ length: 7 }, (_, i) => obsRow(k(String(i + 1)), { hasPosition: true, lat: 55 + i / 10, lon: 12 }));
  const s = node({ heard: { directCount: 7, top: top(7) } });
  assert.strictEqual(R.mapData([{ key: k('a'), name: 'A', s }], idx(rows), deps).lines.length, 5);
  const m = R.mapData([{ key: k('a'), name: 'A', s: node({ heard: { directCount: 2, top: top(2) } }) }], idx([rows[1]]), deps);
  eq(m.lines.map((l) => l.id), [k('2')]);
});

test('mapData: 200 nodes x 5 observers in one pass, well under 20 ms', () => {
  const rows = Array.from({ length: 300 }, (_, i) => obsRow(String(i).padStart(64, '0'), { hasPosition: true, lat: 55 + (i % 30) / 10, lon: 10 + (i % 17) / 10 }));
  const index = idx(rows);
  const list = Array.from({ length: 200 }, (_, n) => {
    const t = Array.from({ length: 5 }, (_, j) => ({ id: rows[(n * 5 + j) % 300].id.toLowerCase(), name: 'o', snr: 1, count: 1 }));
    return { key: String(n).padStart(64, 'a'), name: 'N' + n, s: node({ key: String(n).padStart(64, 'a'), heard: { directCount: 5, top: t } }) };
  });
  let best = Infinity;
  for (let r = 0; r < 5; r++) { const t0 = process.hrtime.bigint(); R.mapData(list, index, deps); best = Math.min(best, Number(process.hrtime.bigint() - t0) / 1e6); }
  const m = R.mapData(list, index, deps);
  assert.strictEqual(m.lines.length, 1000);
  assert(best < 20, 'mapData 200x5 took ' + best.toFixed(2) + ' ms');
  console.log('     (mapData 200 nodes x 5: best ' + best.toFixed(2) + ' ms)');
});


console.log('\n=== my-mesh-overview.js: the card model ===');

{
  const c4 = {
    console, Date, URLSearchParams, Map, Set, JSON, Math, Number, isFinite, fetch: async () => ({ json: async () => ({}) }),
    document: { readyState: 'complete', createElement: () => ({}), head: { appendChild() {} }, getElementById: () => null, addEventListener() {} },
  };
  c4.window = c4;
  vm.createContext(c4);
  for (const f of ['roles.js', 'heard-by.js', 'my-mesh-observers.js', 'recommended-adverts.js', 'my-mesh-activity.js', 'my-mesh-attention.js',
    'geo-distance.js', 'my-mesh-reach.js', 'my-mesh-overview.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), c4, { filename: f });
  }
  const NOW = Date.parse('2026-12-16T12:00:00Z');
  const baseDeps = {
    attention: c4.MyMeshAttention, activity: c4.MyMeshActivity, observers: c4.MyMeshObservers, recommended: c4.RecommendedAdverts,
    truncate: (x, n) => String(x).slice(0, n), timeAgo: () => '1m ago',
  };
  const withReach = Object.assign({}, baseDeps, { reach: c4.MyMeshReach, geo: c4.GeoDistance });
  const summary = { generatedAt: '2026-12-16T12:00:00Z', nodes: [
    { key: k('a'), found: true, name: 'A', role: 'repeater', hasPosition: true, lat: 55, lon: 12, stats: {}, heard: { directCount: 1, relayCount: 0, top: [{ id: k('1'), name: 'One', snr: 4, count: 2 }] } },
    { key: k('b'), found: false },
  ] };
  const at = (lat) => c4.MyMeshObservers.index({ observers: [obsRow(k('1'), { hasPosition: true, lat, lon: 12 })] });
  const build = (d, index) => c4.MyMeshOverview.buildModel({
    myNodes: [{ pubkey: k('a'), name: 'A' }, { pubkey: k('b'), name: 'B' }], summary, observerIndex: index,
    recCfg: null, linkFor: () => null, scores: null, nowMs: NOW,
  }, d);

  test('buildModel: each found card carries its hearers (with distance) and its own position; a missing node none', () => {
    const m = build(withReach, at(55.1));
    const a = m.cards[0].model, b = m.cards[1].model;
    assert.strictEqual(a.hears.length, 1);
    assert.strictEqual(a.hears[0].name, 'One');
    assert(Math.abs(a.hears[0].km - 11.12) < 0.05, 'km ' + a.hears[0].km);
    eq(a.point, [55, 12]);
    eq(b.hears, []);
    assert.strictEqual(b.point, null);
  });

  test('buildModel without the M4 deps (an older caller) draws no hearers', () => {
    const m = build(baseDeps, at(55.1));
    eq(m.cards[0].model.hears, []);
    assert.strictEqual(m.cards[0].model.point, null);
  });

  test('cardSig: an equal render keeps the card; an observer that moves (the distance changes) rebuilds it', () => {
    const s1 = build(withReach, at(55.1)).cards[0].sig;
    assert.strictEqual(build(withReach, at(55.1)).cards[0].sig, s1, 'same inputs, same card');
    assert.notStrictEqual(build(withReach, at(55.3)).cards[0].sig, s1, 'a new distance is a new card');
  });
}

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
