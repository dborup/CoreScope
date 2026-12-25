/**
 * #951 M3 — the drawn relay graph. The real public/layered-layout.js and
 * public/relay-graph.js in one vm sandbox, with a minimal DOM stub
 * (createElement / createElementNS / textContent / setAttribute /
 * appendChild only; innerHTML throws: node names are text, never markup).
 *
 * Input: GET /api/observers/{id}/relays and /api/nodes/{pubkey}/relays
 * (cmd/server/relay_graph.go), after the server dropped hidden repeaters
 * and their edges (relayVisible).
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

// ---- DOM stub ----
let made = 0;
function makeEl(tag, ns) {
  made++;
  const el = {
    tagName: ns ? tag : tag.toUpperCase(), namespaceURI: ns || 'http://www.w3.org/1999/xhtml', className: '', textContent: '',
    title: '', href: '', type: '', id: '', hidden: false, disabled: false, tabIndex: 0, style: {}, attrs: {}, children: [],
    listeners: {}, parent: null,
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
    appendChild(c) { c.parent = this; this.children.push(c); return c; },
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
    click() { (this.listeners.click || []).forEach(fn => fn()); },
  };
  Object.defineProperty(el, 'innerHTML', { set() { throw new Error('innerHTML used'); }, get() { return ''; } });
  return el;
}
const doc = { createElement: (t) => makeEl(t), createElementNS: (ns, t) => makeEl(t, ns) };
function all(root, pred, out = []) {
  if (pred(root)) out.push(root);
  root.children.forEach(c => all(c, pred, out));
  return out;
}
const byTestId = (root, id) => all(root, e => e.attrs['data-testid'] === id);
const byTag = (root, tag) => all(root, e => e.tagName === tag);
const text = (root) => (root.textContent || '') + root.children.map(text).join(' ');
const cls = (e) => (e.attrs.class || e.className || '');

const ctx = { window: {}, URLSearchParams, Math, Number, String, Array, Object, JSON, encodeURIComponent };
vm.createContext(ctx);
// The list's wording helpers (label, pct, count) come from observer-relays.js.
vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/observer-relays.js'), 'utf8'), ctx);
const LAYOUT_SRC = fs.readFileSync(path.join(__dirname, 'public/layered-layout.js'), 'utf8');
const GRAPH_SRC = fs.readFileSync(path.join(__dirname, 'public/relay-graph.js'), 'utf8');
vm.runInContext(LAYOUT_SRC, ctx);
vm.runInContext(GRAPH_SRC, ctx);
const G = ctx.window.RelayGraph;

const HOSTILE = '<img src=x onerror="window.__pwn951=1">';
const OBS = 'OBSERVER01';
function key(p) { return (p + '0'.repeat(64)).slice(0, 64); }
function node(k, extra) {
  return Object.assign({ key: k, prefix: k.slice(0, 4).toUpperCase(), name: 'R-' + k.slice(0, 4), role: 'repeater', lat: 56, lon: 10,
    resolved: true, layer: 1, packets: 100, share: 0.5, sole_packets: 10, sole_share: 0.05, sender_areas: 3, dependency: false }, extra || {});
}
function resp(extra, totals) {
  const a = key('aa11'), b = key('bb22'), c = key('cc33');
  return Object.assign({
    anchor: { kind: 'observer', id: OBS, name: 'My observer' },
    window: { hours: 24, since: '2026-12-23T00:00:00Z', max_hours: 168 },
    totals: Object.assign({ packets: 300, observations: 900, flood_observations: 880, direct_observations: 20, direct_packets: 5,
      zero_hop_packets: 1, hops: 2000, unresolved_hops: 80, one_byte_packets: 40, withheld_hops: 0, withheld_dependency: false, truncated: false }, totals || {}),
    rules: { dependency_min_sole_share: 0.2, dependency_min_packets: 50, dependency_min_sender_areas: 2, min_edge_count: 3 },
    nodes: [
      node(a, { name: 'Ebeltoft', layer: 2, dependency: true, sole_share: 0.24, sole_packets: 72 }),
      node(b, { name: HOSTILE, layer: 1, share: 0.8 }),
      node('?EF', { key: '?EF', prefix: 'EF', name: undefined, role: undefined, resolved: false, layer: 1, lat: null, lon: null }),
      node(c, { name: 'No links', layer: 3 }),
    ],
    edges: [
      { from: a, to: b, count: 40 },
      { from: b, to: OBS, count: 120 },
      { from: '?EF', to: OBS, count: 9 },
    ],
  }, extra || {});
}

console.log('\n=== #951 M3 relay graph ===');

t('module exports the panel and its pure helpers', () => {
  for (const k of ['panel', 'drawing', 'note', 'linkText', 'graphOf']) assert.strictEqual(typeof G[k], 'function', k);
  assert.strictEqual(G.BUTTON_OPEN, 'Show as a graph');
});

t('no timer and no animation frame anywhere in the drawing code', () => {
  for (const src of [GRAPH_SRC, LAYOUT_SRC]) {
    assert.ok(!/setTimeout|setInterval|requestAnimationFrame/.test(src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')));
  }
});

t('graphOf hands the layout the anchor, the nodes and the edges', () => {
  const g = G.graphOf(resp());
  assert.strictEqual(g.anchor, OBS);
  assert.strictEqual(g.nodes.length, 4);
  assert.strictEqual(g.edges.length, 3);
  assert.strictEqual(G.graphOf(null).edges.length, 0);
});

t('closed by default: one button, aria-expanded false, nothing drawn', () => {
  made = 0;
  const p = G.panel(resp(), {}, doc);
  const btn = byTestId(p, 'obs-relays-graph-toggle')[0];
  assert.ok(btn, 'toggle');
  assert.strictEqual(btn.tagName, 'BUTTON');
  assert.strictEqual(btn.textContent, 'Show as a graph');
  assert.strictEqual(btn.getAttribute('aria-expanded'), 'false');
  const body = byTestId(p, 'obs-relays-graph-body')[0];
  assert.strictEqual(body.hidden, true);
  assert.strictEqual(btn.getAttribute('aria-controls'), body.id);
  assert.ok(body.id, 'the body has an id');
  assert.strictEqual(byTag(p, 'svg').length, 0, 'no svg before the tap');
  assert.ok(made <= 4, 'only the button and the empty body are built, made ' + made);
});

t('a tap draws once; closing hides it, opening again does not redraw', () => {
  const calls = [];
  const p = G.panel(resp(), { onToggle: (open) => calls.push(open) }, doc);
  const btn = byTestId(p, 'obs-relays-graph-toggle')[0];
  const body = byTestId(p, 'obs-relays-graph-body')[0];
  btn.click();
  assert.strictEqual(btn.getAttribute('aria-expanded'), 'true');
  assert.strictEqual(btn.textContent, 'Hide the graph');
  assert.strictEqual(body.hidden, false);
  assert.strictEqual(byTag(p, 'svg').length, 1);
  const svg = byTag(p, 'svg')[0];
  made = 0;
  btn.click();
  assert.strictEqual(body.hidden, true);
  assert.strictEqual(btn.getAttribute('aria-expanded'), 'false');
  btn.click();
  assert.strictEqual(made, 0, 'no element built on close or reopen');
  assert.strictEqual(byTag(p, 'svg')[0], svg, 'the same drawing');
  assert.deepStrictEqual(calls, [true, false, true]);
});

t('opts.open draws at once', () => {
  const p = G.panel(resp(), { open: true }, doc);
  assert.strictEqual(byTag(p, 'svg').length, 1);
  assert.strictEqual(byTestId(p, 'obs-relays-graph-toggle')[0].getAttribute('aria-expanded'), 'true');
});

t('the drawing scrolls in its own box, which the keyboard can reach', () => {
  const d = G.drawing(resp(), {}, doc);
  const box = byTestId(d, 'obs-relays-graph-box')[0];
  assert.ok(box);
  assert.strictEqual(box.getAttribute('tabindex'), '0');
  assert.ok(box.getAttribute('aria-label'), 'named');
  const svg = byTag(box, 'svg')[0];
  assert.ok(svg, 'the svg is inside the box');
  assert.ok(Number(svg.getAttribute('width')) > 0 && Number(svg.getAttribute('height')) > 0);
});

t('node names are text: a hostile name stays text in the label and the title', () => {
  const d = G.drawing(resp(), {}, doc);
  const nodes = byTestId(d, 'obs-relays-graph-node');
  const host = nodes.find(n => n.getAttribute('data-key') === key('bb22'));
  assert.ok(host, 'drawn');
  assert.ok(text(host).includes('<img'), 'kept as text');
  assert.strictEqual(byTag(d, 'img').length, 0);
});

t('a named repeater is a link to its node page; an unnamed hash is a dashed box and no link', () => {
  const d = G.drawing(resp(), {}, doc);
  const nodes = byTestId(d, 'obs-relays-graph-node');
  const named = nodes.find(n => n.getAttribute('data-key') === key('aa11'));
  const unk = nodes.find(n => n.getAttribute('data-key') === '?EF');
  assert.strictEqual(named.tagName, 'a');
  assert.strictEqual(named.getAttribute('href'), '#/nodes/' + key('aa11'));
  assert.notStrictEqual(unk.tagName, 'a');
  assert.ok(/obs-relays-graph-unknown/.test(cls(unk)), cls(unk));
  assert.ok(text(unk).includes('?EF'));
});

t('a dependency has its outline class; the anchor is drawn and labelled', () => {
  const d = G.drawing(resp(), {}, doc);
  const nodes = byTestId(d, 'obs-relays-graph-node');
  assert.ok(/obs-relays-graph-dep/.test(cls(nodes.find(n => n.getAttribute('data-key') === key('aa11')))));
  assert.ok(!/obs-relays-graph-dep/.test(cls(nodes.find(n => n.getAttribute('data-key') === key('bb22')))));
  const anchor = nodes.find(n => n.getAttribute('data-key') === OBS);
  assert.ok(/obs-relays-graph-anchor/.test(cls(anchor)));
  assert.ok(text(anchor).includes('My observer'));
});

t('every drawn edge is a path with its width, and is listed as text', () => {
  const d = G.drawing(resp(), {}, doc);
  const paths = byTestId(d, 'obs-relays-graph-edge');
  assert.strictEqual(paths.length, 3);
  paths.forEach(p => { assert.ok(/^M/.test(p.getAttribute('d'))); assert.ok(Number(p.getAttribute('stroke-width')) >= 1); });
  const links = byTestId(d, 'obs-relays-graph-links')[0];
  assert.ok(links, 'the text list');
  const items = links.children.map(text);
  assert.strictEqual(items.length, 3);
  assert.ok(items[0].includes('this observer') && items[0].includes('120'), items[0]);
  assert.ok(items.some(s => s.includes('Ebeltoft') && s.includes('40')), items.join(' | '));
  assert.ok(items.some(s => s.includes('?EF')), items.join(' | '));
});

t('each arrow head is in its line\'s own colour: a dashed unnamed link gets the muted head (review F5)', () => {
  const d = G.drawing(resp(), {}, doc);
  const markers = {};
  byTag(d, 'marker').forEach(m => { markers[m.getAttribute('id')] = m; });
  const paths = byTestId(d, 'obs-relays-graph-edge');
  let unknown = 0;
  paths.forEach(p => {
    const id = (p.getAttribute('marker-end').match(/^url\(#(.+)\)$/) || [])[1];
    assert.ok(markers[id], 'the marker exists: ' + p.getAttribute('marker-end'));
    const head = cls(byTag(markers[id], 'path')[0]);
    const dashed = /obs-relays-graph-edge-unknown/.test(cls(p));
    if (dashed) unknown++;
    assert.strictEqual(/obs-relays-graph-arrow-unknown/.test(head), dashed, cls(p) + ' has head ' + head);
    assert.ok(/obs-relays-graph-arrow/.test(head), head);
  });
  assert.strictEqual(unknown, 1, 'the ?EF link is dashed');
  assert.strictEqual(byTag(d, 'marker').length, 2, 'one marker per line kind');
});

t('linkText words an edge with its count, the anchor in the answer\'s own words', () => {
  const r = resp();
  assert.strictEqual(G.linkText({ from: '?EF', to: OBS, count: 9 }, r), '?EF → this observer · seen 9 times');
  assert.strictEqual(G.linkText({ from: key('aa11'), to: key('bb22'), count: 1 }, r), 'Ebeltoft → ' + HOSTILE + ' · seen 1 time');
  const nr = resp({ anchor: { kind: 'node', id: key('ff00'), name: 'Me' } });
  assert.strictEqual(G.linkText({ from: key('ff00'), to: key('aa11'), count: 1200 }, nr), 'this node → Ebeltoft · seen 1,200 times');
});

t('note: one line when something is left out, nothing when all is drawn', () => {
  const r = resp();
  const L = ctx.window.LayeredLayout;
  const res = L.layout(G.graphOf(r));
  // "No links" has no edge: left out, and said why (review F3).
  assert.strictEqual(G.note(r, res), 'Drawn: 3 of 4 repeaters and 3 of 3 links. 1 repeater has no link seen 3 or more times. Every repeater is in the list above.');
  const all = resp({ nodes: resp().nodes.slice(0, 3) });
  assert.strictEqual(G.note(all, L.layout(G.graphOf(all))), '');
  const withheld = resp({ nodes: resp().nodes.slice(0, 3) }, { withheld_hops: 2 });
  assert.strictEqual(G.note(withheld, L.layout(G.graphOf(withheld))), '2 withheld hops are not drawn.');
  const capped = L.layout(G.graphOf(r), { maxNodes: 1, maxEdges: 1 });
  assert.strictEqual(G.note(r, capped), 'Drawn: 1 of 4 repeaters and 1 of 3 links. 1 repeater has no link seen 3 or more times.'
    + " 2 repeaters and 2 links are left out by the drawing's limit of 1 repeater and 1 link. Every repeater is in the list above.");
});

t('note says apart why repeaters are missing: no link, the drawing\'s limit, the server\'s limit (review F3, F4)', () => {
  const L = ctx.window.LayeredLayout;
  // Only the drawing's limit: one link between drawn repeaters left out, no repeater.
  const a = key('aa11'), b = key('bb22');
  const linked = resp({ nodes: resp().nodes.slice(0, 2), edges: [{ from: a, to: OBS, count: 50 }, { from: b, to: OBS, count: 40 }, { from: a, to: b, count: 3 }] });
  const oneEdge = L.layout(G.graphOf(linked), { maxEdges: 2 });
  assert.strictEqual(G.note(linked, oneEdge), "Drawn: 2 of 2 repeaters and 2 of 3 links. 1 link is left out by the drawing's limit of 60 repeaters and 2 links."
    + ' Every repeater is in the list above.');
  // Repeaters and links over the default caps.
  const big = resp({ nodes: [], edges: [] });
  for (let i = 0; i < 70; i++) {
    big.nodes.push(node(key('d' + String(i).padStart(3, '0')), { name: 'R' + i }));
    big.edges.push({ from: key('d' + String(i).padStart(3, '0')), to: OBS, count: 100 - i });
  }
  assert.strictEqual(G.note(big, L.layout(G.graphOf(big))), "Drawn: 60 of 70 repeaters and 60 of 70 links. 10 repeaters and 10 links are left out by the drawing's limit"
    + ' of 60 repeaters and 120 links. Every repeater is in the list above.');
  // The rule's own number, as the answer gives it.
  const rule = resp(); rule.rules = Object.assign({}, rule.rules, { min_edge_count: 5 });
  assert.ok(G.note(rule, L.layout(G.graphOf(rule))).includes('1 repeater has no link seen 5 or more times.'));
  const noRule = resp(); delete noRule.rules;
  assert.ok(G.note(noRule, L.layout(G.graphOf(noRule))).includes('1 repeater has no link in the answer.'));
  // The server cut its answer: said even when the drawing holds all it sent, so "of N" is not read as the full total.
  const cut = resp({ nodes: resp().nodes.slice(0, 3) }, { truncated: true });
  assert.strictEqual(G.note(cut, L.layout(G.graphOf(cut))), 'The server cut its answer to stay fast, so more repeaters and links may exist than it sent.');
  const cutAndLeft = resp({}, { truncated: true, withheld_hops: 1 });
  assert.strictEqual(G.note(cutAndLeft, L.layout(G.graphOf(cutAndLeft))), 'Drawn: 3 of 4 repeaters and 3 of 3 links. 1 repeater has no link seen 3 or more times.'
    + ' Every repeater is in the list above. The server cut its answer to stay fast, so more repeaters and links may exist than it sent. 1 withheld hop is not drawn.');
});

t('the note line is shown in the drawing when something is left out', () => {
  const d = G.drawing(resp(), {}, doc);
  const n = byTestId(d, 'obs-relays-graph-note');
  assert.strictEqual(n.length, 1);
  assert.ok(text(n[0]).startsWith('Drawn: 3 of 4'));
});

t('node mode: arrows leave the node, the anchor reads "this node"', () => {
  const pk = key('ff00');
  const r = resp({ anchor: { kind: 'node', id: pk, name: 'Me' },
    edges: [{ from: pk, to: key('bb22'), count: 50 }, { from: key('bb22'), to: key('aa11'), count: 30 }] });
  const d = G.drawing(r, {}, doc);
  const anchor = byTestId(d, 'obs-relays-graph-node').find(n => n.getAttribute('data-key') === pk);
  assert.ok(anchor && text(anchor).includes('Me'));
  assert.ok(text(byTestId(d, 'obs-relays-graph-links')[0]).includes('this node → '));
});

// A lone UTF-16 surrogate: the browser draws a replacement glyph for it.
const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/;
function boxText(r, k) {
  const g = byTestId(G.drawing(r, {}, doc), 'obs-relays-graph-node').find(n => n.getAttribute('data-key') === k);
  return byTag(g, 'text')[0].textContent;
}

t('a long name is cut by whole characters: an emoji at the cut stays whole (review F2)', () => {
  const r = resp();
  r.nodes[0].name = 'ABCDEFGHIJKLMNO\u{1F9A6}xyz';   // the otter is the 16th character, code units 16 and 17
  const shown = boxText(r, key('aa11'));
  assert.ok(!LONE.test(shown), 'half a surrogate pair: ' + JSON.stringify(shown));
  assert.strictEqual(shown, 'ABCDEFGHIJKLMNO\u{1F9A6}…');
  // 17 characters fit, even though they are 18 code units.
  r.nodes[0].name = 'ABCDEFGHIJKLMNOP\u{1F9A6}';
  assert.strictEqual(boxText(r, key('aa11')), 'ABCDEFGHIJKLMNOP\u{1F9A6}');
  // A flag is one character of two code points: never split in two.
  r.nodes[0].name = 'ABCDEFGHIJKLMNO\u{1F1E9}\u{1F1F0} Ebeltoft';
  assert.strictEqual(boxText(r, key('aa11')), 'ABCDEFGHIJKLMNO\u{1F1E9}\u{1F1F0}…');
  // The full name stays in the box's title.
  const g = byTestId(G.drawing(r, {}, doc), 'obs-relays-graph-node').find(n => n.getAttribute('data-key') === key('aa11'));
  assert.ok(byTag(g, 'title')[0].textContent.includes('\u{1F1E9}\u{1F1F0} Ebeltoft'));
});

t('without Intl.Segmenter a long name is still cut by code point, never inside a surrogate pair', () => {
  const c2 = { window: {}, URLSearchParams, Math, Number, String, Array, Object, JSON, encodeURIComponent };
  vm.createContext(c2);
  vm.runInContext('delete Intl.Segmenter;', c2);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/observer-relays.js'), 'utf8'), c2);
  vm.runInContext(LAYOUT_SRC, c2);
  vm.runInContext(GRAPH_SRC, c2);
  const r = resp();
  r.nodes[0].name = 'ABCDEFGHIJKLMNO\u{1F9A6}xyz';
  const g = byTestId(c2.window.RelayGraph.drawing(r, {}, doc), 'obs-relays-graph-node').find(n => n.getAttribute('data-key') === key('aa11'));
  const shown = byTag(g, 'text')[0].textContent;
  assert.ok(!LONE.test(shown), JSON.stringify(shown));
  assert.strictEqual(shown, 'ABCDEFGHIJKLMNO\u{1F9A6}…');
});

t('no edge to draw: no panel at all', () => {
  assert.strictEqual(G.panel(resp({ edges: [] }), {}, doc), null);
  assert.strictEqual(G.panel(null, {}, doc), null);
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
