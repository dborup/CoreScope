/**
 * #951 M3 — the layered layout of the relay graph. The real
 * public/layered-layout.js in a vm sandbox: a pure function, no DOM.
 *
 * Input: the nodes and edges of GET /api/observers/{id}/relays and
 * /api/nodes/{pubkey}/relays (cmd/server/relay_graph.go): node.layer is the
 * median hop distance from the anchor, edges carry from/to keys and counts,
 * and the anchor (the observer or node) is an edge end that is not a node.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

let passed = 0, failed = 0;
function t(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}

const SRC = path.join(__dirname, 'public/layered-layout.js');
const ctx = { window: {}, Math, Number, String, Array, Object, JSON };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(SRC, 'utf8'), ctx);
const L = ctx.window.LayeredLayout;
const plain = v => JSON.parse(JSON.stringify(v));

const ANCHOR = 'OBS';
function n(key, layer) { return { key: key, layer: layer }; }
function e(from, to, count) { return { from: from, to: to, count: count }; }
function graph(nodes, edges) { return { anchor: ANCHOR, nodes: nodes, edges: edges }; }
function byKey(res) { const m = {}; res.nodes.forEach(x => { m[x.key] = x; }); return m; }
function shuffle(a, seed) {
  const out = a.slice();
  let s = seed;
  for (let i = out.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) % 2147483648;
    const j = s % (i + 1);
    const tmp = out[i]; out[i] = out[j]; out[j] = tmp;
  }
  return out;
}

// A two-column graph whose key order crosses: hop 2 a1 feeds hop 1 b2, a2
// feeds b1, so ordering both columns by key draws a1-b2 across a2-b1.
const CROSS = graph(
  [n('b1', 1), n('b2', 1), n('a1', 2), n('a2', 2)],
  [e('a1', 'b2', 10), e('a2', 'b1', 10), e('b1', ANCHOR, 12), e('b2', ANCHOR, 12)]
);

console.log('\n=== #951 M3 layered layout ===');

t('module exports layout, crossings and the caps', () => {
  assert.strictEqual(typeof L.layout, 'function');
  assert.strictEqual(typeof L.crossings, 'function');
  assert.ok(L.MAX_NODES > 0 && L.MAX_EDGES > 0);
});

t('the anchor is column 0 on the right; one column per hop distance, farther hops to the left', () => {
  const res = L.layout(graph([n('x', 1), n('y', 2), n('z', 3)], [e('z', 'y', 5), e('y', 'x', 5), e('x', ANCHOR, 5)]));
  const k = byKey(res);
  assert.strictEqual(k[ANCHOR].col, 0);
  assert.strictEqual(k[ANCHOR].anchor, true);
  assert.deepStrictEqual(plain(res.columns.map(c => c.layer)), [0, 1, 2, 3]);
  assert.strictEqual(k.x.col, 1); assert.strictEqual(k.y.col, 2); assert.strictEqual(k.z.col, 3);
  assert.ok(k[ANCHOR].x > k.x.x && k.x.x > k.y.x && k.y.x > k.z.x, 'x falls with the hop distance');
  assert.ok(k[ANCHOR].x + res.box.width <= res.width, 'the anchor fits on the right');
  assert.ok(k.z.x >= 0);
});

t('an empty hop distance takes no column, and the column keeps its real hop number', () => {
  const res = L.layout(graph([n('x', 1), n('far', 5)], [e('far', 'x', 4), e('x', ANCHOR, 4)]));
  assert.deepStrictEqual(plain(res.columns.map(c => c.layer)), [0, 1, 5]);
  assert.strictEqual(byKey(res).far.col, 2);
});

t('a missing, zero or non-numeric layer counts as hop 1', () => {
  const res = L.layout(graph([n('a', 0), n('b', undefined), n('c', 'x')], [e('a', ANCHOR, 3), e('b', ANCHOR, 3), e('c', ANCHOR, 3)]));
  const k = byKey(res);
  assert.strictEqual(k.a.col, 1); assert.strictEqual(k.b.col, 1); assert.strictEqual(k.c.col, 1);
  assert.deepStrictEqual(plain(res.columns.map(c => c.layer)), [0, 1]);
});

t('the same data gives the same picture, whatever order it arrives in', () => {
  const nodes = [], edges = [];
  for (let i = 0; i < 30; i++) nodes.push(n('k' + String(i).padStart(2, '0'), 1 + (i % 5)));
  for (let i = 0; i < 30; i++) {
    edges.push(e(nodes[i].key, i % 5 === 0 ? ANCHOR : nodes[(i + 7) % 30].key, 3 + (i * 7) % 11));
    edges.push(e(nodes[i].key, nodes[(i + 3) % 30].key, 3 + (i * 5) % 13));
  }
  const first = JSON.stringify(L.layout(graph(nodes, edges)));
  for (let s = 1; s <= 5; s++) {
    assert.strictEqual(JSON.stringify(L.layout(graph(shuffle(nodes, s), shuffle(edges, s + 10)))), first, 'shuffle ' + s);
  }
  assert.strictEqual(JSON.stringify(L.layout(graph(nodes, edges))), first, 'a second run');
});

t('crossings counts edges that swap order between the same two columns', () => {
  const pos = { b1: { col: 1, row: 0 }, b2: { col: 1, row: 1 }, a1: { col: 2, row: 0 }, a2: { col: 2, row: 1 } };
  const edges = [e('a1', 'b2', 1), e('a2', 'b1', 1)];
  assert.strictEqual(L.crossings(edges, pos), 1);
  assert.strictEqual(L.crossings([e('a1', 'b1', 1), e('a2', 'b2', 1)], pos), 0);
  assert.strictEqual(L.crossings([e('a1', 'b2', 1), e('b1', 'a2', 1)], pos), 1, 'direction does not matter');
});

t('barycenter ordering removes the crossing that key order draws', () => {
  const res = L.layout(CROSS);
  const k = byKey(res);
  assert.strictEqual(res.crossings, 0);
  assert.strictEqual(L.crossings(res.edges, k), 0);
  // key order alone would cross:
  const keyOrder = { b1: { col: 1, row: 0 }, b2: { col: 1, row: 1 }, a1: { col: 2, row: 0 }, a2: { col: 2, row: 1 } };
  assert.strictEqual(L.crossings(CROSS.edges, keyOrder), 1);
});

t('with no crossing to remove, a column reads in key order, not in count order', () => {
  const res = L.layout(graph([n('c', 1), n('a', 1), n('b', 1)], [e('c', ANCHOR, 9), e('b', ANCHOR, 7), e('a', ANCHOR, 5)]));
  const col1 = res.nodes.filter(x => x.col === 1).sort((x, y) => x.row - y.row).map(x => x.key);
  assert.deepStrictEqual(plain(col1), ['a', 'b', 'c']);
});

t('rows sit inside the height, one box per row, no two boxes on one spot', () => {
  const res = L.layout(CROSS);
  const seen = {};
  res.nodes.forEach(x => {
    assert.ok(x.y >= 0 && x.y + res.box.height <= res.height, x.key + ' inside the height');
    const spot = x.x + ',' + x.y;
    assert.ok(!seen[spot], 'two boxes at ' + spot);
    seen[spot] = true;
  });
});

t('edges keep their direction and get a width that grows with the count, within bounds', () => {
  const res = L.layout(graph([n('a', 1), n('b', 1), n('c', 2)], [e('a', ANCHOR, 100), e('b', ANCHOR, 4), e('c', 'a', 25)]));
  const w = {};
  res.edges.forEach(x => { w[x.from + '>' + x.to] = x.width; });
  assert.ok(w['a>OBS'] > w['c>a'] && w['c>a'] > w['b>OBS']);
  res.edges.forEach(x => assert.ok(x.width >= 1 && x.width <= L.MAX_EDGE_WIDTH, x.from + ' width ' + x.width));
  assert.ok(res.edges.some(x => x.from === 'c' && x.to === 'a'), 'from and to as given');
});

t('node mode: edges leave the anchor; the anchor is still column 0 on the right', () => {
  const res = L.layout({ anchor: 'pk', nodes: [n('h1', 1), n('h2', 2)], edges: [e('pk', 'h1', 9), e('h1', 'h2', 6)] });
  const k = byKey(res);
  assert.strictEqual(k.pk.col, 0);
  assert.ok(k.pk.x > k.h1.x && k.h1.x > k.h2.x);
  assert.strictEqual(res.edges.length, 2);
});

t('edges to an unknown key or to themselves are not drawn and not counted as left out', () => {
  const res = L.layout(graph([n('a', 1)], [e('a', ANCHOR, 5), e('a', 'gone', 9), e('a', 'a', 9), e('gone', ANCHOR, 9)]));
  assert.strictEqual(res.edges.length, 1);
  assert.strictEqual(res.total.edges, 1);
  assert.strictEqual(res.left.edges, 0);
});

t('a node on no drawn edge is left out and counted, the anchor never counts', () => {
  const res = L.layout(graph([n('a', 1), n('lonely', 2)], [e('a', ANCHOR, 5)]));
  assert.deepStrictEqual(plain(res.nodes.map(x => x.key).sort()), [ANCHOR, 'a']);
  assert.deepStrictEqual(plain(res.total), { nodes: 2, edges: 1 });
  assert.deepStrictEqual(plain(res.left), { nodes: 1, edges: 0, unlinked: 1 });
});

t('caps: the heaviest edges are drawn first, at most maxNodes nodes and maxEdges edges, the rest counted', () => {
  const nodes = [], edges = [];
  for (let i = 0; i < 50; i++) {
    nodes.push(n('r' + String(i).padStart(2, '0'), 1 + (i % 3)));
    edges.push(e('r' + String(i).padStart(2, '0'), ANCHOR, 100 - i));
  }
  const res = L.layout(graph(nodes, edges), { maxNodes: 10, maxEdges: 8 });
  assert.strictEqual(res.edges.length, 8);
  assert.strictEqual(res.nodes.length, 8 + 1, 'eight nodes and the anchor');
  assert.deepStrictEqual(plain(res.edges.map(x => x.count).sort((a, b) => b - a)), [100, 99, 98, 97, 96, 95, 94, 93]);
  assert.deepStrictEqual(plain(res.left), { nodes: 42, edges: 42, unlinked: 0 });
  assert.deepStrictEqual(plain(res.limits), { nodes: 10, edges: 8 });

  const res2 = L.layout(graph(nodes, edges), { maxNodes: 5, maxEdges: 100 });
  assert.strictEqual(res2.nodes.length, 5 + 1);
  assert.strictEqual(res2.edges.length, 5);
  assert.deepStrictEqual(plain(res2.left), { nodes: 45, edges: 45, unlinked: 0 });
});

t('the node cap skips an edge that needs two new nodes but keeps a lighter one between drawn nodes', () => {
  const res = L.layout(graph([n('a', 1), n('b', 2), n('c', 2), n('d', 3)],
    [e('a', ANCHOR, 50), e('b', 'a', 40), e('d', 'c', 30), e('b', ANCHOR, 5)]), { maxNodes: 2, maxEdges: 10 });
  assert.deepStrictEqual(plain(res.edges.map(x => x.from + '>' + x.to)), ['a>OBS', 'b>a', 'b>OBS']);
  assert.deepStrictEqual(plain(res.left), { nodes: 2, edges: 1, unlinked: 0 });
});

t('left.unlinked: repeaters on no link of the answer, apart from those the caps leave out (review F3)', () => {
  // lonely: no link at all. gone: only a link to a key not in nodes, so none either.
  // c: on a link, but left out by the node cap.
  const res = L.layout(graph([n('a', 1), n('b', 2), n('c', 2), n('lonely', 1), n('gone', 3)],
    [e('a', ANCHOR, 50), e('b', 'a', 40), e('c', 'a', 3), e('gone', 'nowhere', 99)]), { maxNodes: 2 });
  assert.deepStrictEqual(plain(res.left), { nodes: 3, edges: 1, unlinked: 2 });
  assert.deepStrictEqual(plain(res.limits), { nodes: 2, edges: L.MAX_EDGES });
  const all = L.layout(graph([n('a', 1)], [e('a', ANCHOR, 5)]));
  assert.deepStrictEqual(plain(all.left), { nodes: 0, edges: 0, unlinked: 0 });
  assert.deepStrictEqual(plain(all.limits), { nodes: L.MAX_NODES, edges: L.MAX_EDGES });
});

t('no edges: nothing but the anchor, a usable size', () => {
  const res = L.layout(graph([n('a', 1)], []));
  assert.strictEqual(res.edges.length, 0);
  assert.strictEqual(res.nodes.length, 1);
  assert.ok(res.width > 0 && res.height > 0);
  const res2 = L.layout(null);
  assert.strictEqual(res2.edges.length, 0);
});

t('the input is not modified', () => {
  const g = graph([n('b', 1), n('a', 1)], [e('b', ANCHOR, 3), e('a', ANCHOR, 9)]);
  const before = JSON.stringify(g);
  L.layout(g);
  assert.strictEqual(JSON.stringify(g), before);
});

t('performance: the server caps (200 nodes, 300 edges) lay out in well under 50 ms', () => {
  const nodes = [], edges = [];
  for (let i = 0; i < 200; i++) nodes.push(n('n' + String(i).padStart(3, '0'), 1 + (i % 12)));
  for (let i = 0; i < 300; i++) {
    const a = nodes[(i * 37) % 200], b = nodes[(i * 91 + 13) % 200];
    edges.push(e(a.key, i % 9 === 0 ? ANCHOR : b.key, 3 + (i * 13) % 97));
  }
  const g = graph(nodes, edges);
  L.layout(g, { maxNodes: 200, maxEdges: 300 }); // warm
  const runs = 5, t0 = process.hrtime.bigint();
  for (let i = 0; i < runs; i++) L.layout(g, { maxNodes: 200, maxEdges: 300 });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6 / runs;
  console.log('    layout of 200 nodes / 300 edges: ' + ms.toFixed(2) + ' ms per run');
  assert.ok(ms < 50, ms + ' ms');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
