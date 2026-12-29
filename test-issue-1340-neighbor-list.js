/**
 * #1340 M2: an honest "unknown" in the neighbour list.
 *
 * Tests the real public/neighbor-list.js (and its use in public/nodes.js) in
 * a vm sandbox:
 * - classifyNeighbor: a resolved neighbour, an ambiguous hop with its visible
 *   candidates ("ambiguous: N possible"), and a hop with no visible match
 *   ("unknown node", with its prefix). An ambiguous entry whose candidates the
 *   server removed (hidden or blacklisted) is "unknown node", never
 *   "ambiguous: 0 possible", and no candidate without a key is listed;
 * - isWeakNeighbor (owner decision on review F4): an ambiguous or unknown
 *   hop seen at most WEAK_OBS_MAX times; a resolved neighbour is never weak,
 *   however rarely seen; the score plays no part; missing data is never weak;
 * - partitionNeighbors / headingText / hiddenNoteText: what is hidden, the
 *   heading's "V of T", the note that names the hidden rows per kind, and
 *   the all-weak case that explains the empty list;
 * - showAllFromHash / hashWithShowAll: the deep link (?neighbors=all) keeps
 *   every other hash param;
 * - nameCellHtml escapes names that come from the air, and the candidates
 *   link to their node pages;
 * - nodes.js renders through the shared helper: rows, heading, note, toggle,
 *   the pane URL keeps ?neighbors=all, and a re-render reads the URL;
 * - several hundred neighbours stay cheap (no request per row, timed).
 *
 * Usage: node test-issue-1340-neighbor-list.js
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + (e && e.message)); }
}

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function loadList() {
  const ctx = { window: {}, console, URLSearchParams, encodeURIComponent, Number, String, Math, isFinite };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/neighbor-list.js', 'utf8'), ctx, { filename: 'public/neighbor-list.js' });
  return ctx.window.NeighborList;
}

const NL = loadList();
const PK_A = 'a3aeaa1af3670000000000000000000000000000000000000000000000000000';
const PK_B = 'a3bbbbbbbbbb0000000000000000000000000000000000000000000000000000';
const PK_C = 'a3cccccccccc0000000000000000000000000000000000000000000000000000';

const resolved = (o) => Object.assign({ pubkey: PK_A, prefix: 'a3', name: 'Alpha', role: 'repeater', count: 11, score: 0.4, ambiguous: false }, o);
const ambiguous = (o) => Object.assign({ pubkey: null, prefix: 'a3', name: null, role: null, count: 9, score: 0.3, ambiguous: true,
  candidates: [{ pubkey: PK_B, name: 'Bravo', role: 'repeater' }, { pubkey: PK_C, name: 'Charlie', role: 'companion' }] }, o);
const unknown = (o) => Object.assign({ pubkey: null, prefix: 'be12', name: null, role: null, count: 4, score: 0.2, ambiguous: true, unresolved: true }, o);

console.log('\n=== #1340 M2: classification ===');

test('named constants: 2 observations, ?neighbors=all; no score limit', () => {
  assert.strictEqual(NL.WEAK_OBS_MAX, 2);
  assert.strictEqual(NL.WEAK_SCORE_MAX, undefined, 'the score limit is gone (F4)');
  assert.strictEqual(NL.SHOW_ALL_PARAM, 'neighbors');
  assert.strictEqual(NL.SHOW_ALL_VALUE, 'all');
});

test('a neighbour with a key is resolved', () => {
  assert.strictEqual(NL.classifyNeighbor(resolved()).kind, 'resolved');
  assert.strictEqual(NL.neighborLabel(resolved()), 'Alpha');
});

test('a resolved neighbour with no name is labelled by its key, not "unknown"', () => {
  const nb = resolved({ name: null });
  assert.strictEqual(NL.classifyNeighbor(nb).kind, 'resolved');
  assert.strictEqual(NL.neighborLabel(nb), PK_A.slice(0, 8));
});

test('an ambiguous hop with candidates is "ambiguous: N possible"', () => {
  const c = NL.classifyNeighbor(ambiguous());
  assert.strictEqual(c.kind, 'ambiguous');
  assert.strictEqual(c.candidates.length, 2);
  assert.strictEqual(NL.neighborLabel(ambiguous()), 'ambiguous: 2 possible');
});

test('a hop with no match is "unknown node"', () => {
  assert.strictEqual(NL.classifyNeighbor(unknown()).kind, 'unknown');
  assert.strictEqual(NL.neighborLabel(unknown()), 'unknown node');
});

test('an ambiguous hop whose candidates were all hidden by the server is "unknown node"', () => {
  // The server drops hidden/blacklisted candidates and sets unresolved
  // (hidden_aggregates_1023_test.go NeighbourCandidates); candidates is then
  // omitted (omitempty) or empty.
  for (const nb of [ambiguous({ candidates: undefined, unresolved: true }), ambiguous({ candidates: [], unresolved: true })]) {
    assert.strictEqual(NL.classifyNeighbor(nb).kind, 'unknown');
    assert.strictEqual(NL.neighborLabel(nb), 'unknown node');
  }
});

test('one visible candidate left: "ambiguous" with no count, the candidate still listed', () => {
  // The server only sends one candidate when it removed the others (hidden
  // or blacklisted); the page must not tell how many were removed.
  const nb = ambiguous({ candidates: [{ pubkey: PK_B, name: 'Bravo', role: 'repeater' }] });
  assert.strictEqual(NL.classifyNeighbor(nb).kind, 'ambiguous');
  assert.strictEqual(NL.neighborLabel(nb), 'ambiguous');
  const html = NL.nameCellHtml(nb, escapeHtml);
  assert(!/possible|\b1\b/.test(html.replace(/href="[^"]*"/g, '')), html);
  assert(html.includes('href="#/nodes/' + PK_B + '"') && html.includes('Bravo'), html);
});

test('a candidate without a key is never listed or counted', () => {
  const nb = ambiguous({ candidates: [{ pubkey: '', name: 'Ghost' }, null, { pubkey: PK_B, name: 'Bravo' }] });
  const c = NL.classifyNeighbor(nb);
  assert.strictEqual(c.kind, 'ambiguous');
  assert.deepStrictEqual(Array.from(c.candidates, x => x.pubkey), [PK_B]);
  assert.strictEqual(NL.neighborLabel(nb), 'ambiguous');
  assert(!NL.nameCellHtml(nb, escapeHtml).includes('Ghost'));
});

console.log('\n=== #1340 M2: hide rule ===');

test('a resolved neighbour is never weak, however rarely seen (owner decision, F4)', () => {
  assert.strictEqual(NL.isWeakNeighbor(resolved({ score: 0.01, count: 1 })), false);
  assert.strictEqual(NL.isWeakNeighbor(resolved({ score: 0, count: 0 })), false);
  assert.strictEqual(NL.isWeakNeighbor(resolved({ name: null, score: 0.01, count: 1 })), false, 'a known node without a name');
});

test('an ambiguous or unknown hop seen at most twice is weak; 3 is not', () => {
  for (const make of [ambiguous, unknown]) {
    assert.strictEqual(NL.isWeakNeighbor(make({ count: 0 })), true);
    assert.strictEqual(NL.isWeakNeighbor(make({ count: 1 })), true);
    assert.strictEqual(NL.isWeakNeighbor(make({ count: 2 })), true);
    assert.strictEqual(NL.isWeakNeighbor(make({ count: 3 })), false, '3 observations is not weak');
  }
  // An ambiguous hop whose candidates were all hidden reads unknown, and is weak by the same limit.
  assert.strictEqual(NL.isWeakNeighbor(ambiguous({ candidates: [], unresolved: true, count: 2 })), true);
});

test('the score never decides', () => {
  assert.strictEqual(NL.isWeakNeighbor(unknown({ score: 0.9, count: 1 })), true, 'a high score does not save a 1-sighting hop');
  assert.strictEqual(NL.isWeakNeighbor(unknown({ score: 0, count: 3 })), false, 'a zero score does not hide a 3-sighting hop');
  assert.strictEqual(NL.isWeakNeighbor(unknown({ score: undefined, count: 1 })), true, 'a missing score does not matter');
});

test('a missing or non-numeric count is never weak (review F5, mutant M9)', () => {
  assert.strictEqual(NL.isWeakNeighbor(unknown({ count: undefined })), false);
  assert.strictEqual(NL.isWeakNeighbor(unknown({ count: null })), false);
  assert.strictEqual(NL.isWeakNeighbor(unknown({ count: '' })), false);
  assert.strictEqual(NL.isWeakNeighbor(unknown({ count: 'x' })), false);
  assert.strictEqual(NL.isWeakNeighbor(unknown({ count: '2' })), true, 'a string from JSON is cast');
  assert.strictEqual(NL.isWeakNeighbor(null), false);
});

test('partition hides weak ambiguous and unknown rows, never resolved ones', () => {
  const list = [resolved(), resolved({ score: 0.02, count: 1 }), ambiguous({ count: 1 }), unknown({ count: 2 }), unknown()];
  const p = NL.partitionNeighbors(list, false);
  assert.strictEqual(p.total, 5);
  assert.strictEqual(p.weak, 2);
  assert.strictEqual(p.hiddenCount, 2);
  assert.deepStrictEqual(Array.from(p.rows), [list[0], list[1], list[4]]);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(p.hiddenByKind)), { ambiguous: 1, unknown: 1 });
});

test('show all keeps every row in order and hides nothing', () => {
  const list = [unknown({ count: 1 }), resolved({ count: 1 })];
  const p = NL.partitionNeighbors(list, true);
  assert.deepStrictEqual(Array.from(p.rows), list);
  assert.strictEqual(p.hiddenCount, 0);
  assert.strictEqual(p.weak, 1);
  assert.strictEqual(p.showAll, true);
});

test('partition tolerates a missing list', () => {
  const p = NL.partitionNeighbors(null, false);
  assert.strictEqual(p.total, 0);
  assert.strictEqual(p.rows.length, 0);
});

console.log('\n=== #1340 M2: heading, note and toggle ===');

test('heading: "Neighbors (T)" when nothing is hidden', () => {
  assert.strictEqual(NL.headingText(NL.partitionNeighbors([resolved(), unknown()], false)), 'Neighbors (2)');
  assert.strictEqual(NL.headingText(NL.partitionNeighbors([], false)), 'Neighbors (0)');
});

test('heading: "Neighbors (V of T)" when rows are hidden; "(T)" again with show all', () => {
  const list = [resolved(), resolved({ count: 1 }), unknown({ count: 2 })];
  assert.strictEqual(NL.headingText(NL.partitionNeighbors(list, false)), 'Neighbors (2 of 3)');
  assert.strictEqual(NL.headingText(NL.partitionNeighbors(list, true)), 'Neighbors (3)');
});

test('the note names the hidden kinds and the rule, and never "resolved"', () => {
  const list = [resolved(), resolved({ count: 1 }), ambiguous({ count: 2 }), unknown({ count: 1 }), unknown({ count: 2 })];
  const note = NL.hiddenNoteText(NL.partitionNeighbors(list, false));
  assert(/^3 weak neighbors hidden: 1 ambiguous, 2 unknown/.test(note), note);
  assert(/seen at most twice/.test(note), note);
  assert(!/resolved|score/.test(note), note);
});

test('only unknown and ambiguous rows, all weak: the note explains the empty list', () => {
  const list = [unknown({ count: 1 }), ambiguous({ count: 2 })];
  const p = NL.partitionNeighbors(list, false);
  assert.strictEqual(p.rows.length, 0);
  const note = NL.hiddenNoteText(p);
  assert(/^All 2 neighbors are weak, so they are hidden: 1 ambiguous, 1 unknown/.test(note), note);
  assert.strictEqual(NL.headingText(p), 'Neighbors (0 of 2)');
});

test('one neighbor, weak: correct grammar (review F7)', () => {
  const note = NL.hiddenNoteText(NL.partitionNeighbors([ambiguous({ count: 1 })], false));
  assert(/^The only neighbor is weak, so it is hidden: 1 ambiguous \(/.test(note), note);
  assert(!/All 1|are weak/.test(note), note);
  assert(/^1 weak neighbor hidden:/.test(NL.hiddenNoteText(NL.partitionNeighbors([resolved(), unknown({ count: 1 })], false))));
});

test('no weak rows: no note and no toggle', () => {
  const p = NL.partitionNeighbors([resolved()], false);
  assert.strictEqual(NL.hiddenNoteText(p), '');
  assert.strictEqual(NL.toggleLabel(p), '');
});

test('toggle: "Include N weak" when hidden, "Hide N weak" when shown (review F2)', () => {
  const list = [resolved(), ambiguous({ count: 1 }), unknown({ count: 2 })];
  assert.strictEqual(NL.toggleLabel(NL.partitionNeighbors(list, false)), 'Include 2 weak');
  assert.strictEqual(NL.toggleLabel(NL.partitionNeighbors(list, true)), 'Hide 2 weak');
});

console.log('\n=== #1340 M2: deep link ===');

test('showAllFromHash reads ?neighbors=all on any nodes hash', () => {
  assert.strictEqual(NL.showAllFromHash('#/nodes/' + PK_A + '?section=node-neighbors&neighbors=all'), true);
  assert.strictEqual(NL.showAllFromHash('#/nodes?node=' + PK_A + '&neighbors=all'), true);
  assert.strictEqual(NL.showAllFromHash('#/nodes/' + PK_A + '?section=node-neighbors'), false);
  assert.strictEqual(NL.showAllFromHash('#/nodes/' + PK_A + '?neighbors=some'), false);
  assert.strictEqual(NL.showAllFromHash(''), false);
  assert.strictEqual(NL.showAllFromHash(undefined), false);
});

test('hashWithShowAll sets and clears the param and keeps the others', () => {
  const base = '#/nodes/' + PK_A + '?section=node-neighbors';
  const on = NL.hashWithShowAll(base, true);
  assert.strictEqual(on, base + '&neighbors=all');
  assert.strictEqual(NL.hashWithShowAll(on, true), on, 'idempotent');
  assert.strictEqual(NL.hashWithShowAll(on, false), base);
  assert.strictEqual(NL.hashWithShowAll('#/nodes/' + PK_A, true), '#/nodes/' + PK_A + '?neighbors=all');
  assert.strictEqual(NL.hashWithShowAll('#/nodes/' + PK_A + '?neighbors=all', false), '#/nodes/' + PK_A);
  const pane = '#/nodes?tab=repeater&node=' + PK_A;
  assert.strictEqual(NL.hashWithShowAll(pane, true), pane + '&neighbors=all');
});

console.log('\n=== #1340 M2: name cell ===');

const EVIL = '<img src=x onerror=alert(1)>"\'';

test('a resolved name from the air is escaped and links to its node page', () => {
  const html = NL.nameCellHtml(resolved({ name: EVIL }), escapeHtml);
  assert(!html.includes('<img'), html);
  assert(html.includes('&lt;img src=x onerror=alert(1)&gt;'), html);
  assert(html.includes('href="#/nodes/' + PK_A + '"'), html);
});

test('ambiguous: expands to its candidates, each escaped and linked', () => {
  const nb = ambiguous({ candidates: [{ pubkey: PK_B, name: EVIL, role: '<b>r</b>' }, { pubkey: PK_C, name: '', role: 'room' }] });
  const html = NL.nameCellHtml(nb, escapeHtml);
  assert(/<details[^>]*class="[^"]*nb-candidates/.test(html), html);
  assert(/<summary[^>]*>[\s\S]*ambiguous: 2 possible[\s\S]*<\/summary>/.test(html), html);
  assert(html.includes('href="#/nodes/' + PK_B + '"') && html.includes('href="#/nodes/' + PK_C + '"'), html);
  assert(!html.includes('<img') && !html.includes('<b>r'), html);
  assert(html.includes(PK_C.slice(0, 8)), 'a candidate with no name shows its key: ' + html);
  assert(html.includes('>a3<'), 'shows the prefix: ' + html);
});

test('unknown: "unknown node" with its prefix, no link', () => {
  const html = NL.nameCellHtml(unknown({ prefix: 'be12' }), escapeHtml);
  assert(html.includes('unknown node'), html);
  assert(html.includes('>be12<'), html);
  assert(!html.includes('<a '), html);
});

test('every node name is isolated with <bdi> (review F9: an RTL override cannot flip the role)', () => {
  const rlo = '\u202Eevil';
  const res = NL.nameCellHtml(resolved({ name: rlo }), escapeHtml);
  assert(res.includes('<bdi>' + rlo + '</bdi>'), res);
  const amb = NL.nameCellHtml(ambiguous({ candidates: [{ pubkey: PK_B, name: rlo, role: 'repeater' }, { pubkey: PK_C, name: 'C', role: 'room' }] }), escapeHtml);
  assert(/<bdi>\u202Eevil<\/bdi><\/a> <span class="text-muted">repeater<\/span>/.test(amb), amb);
  assert(amb.includes('<bdi>C</bdi>'), amb);
});

test('an escaped prefix (defence in depth: the server sends hex)', () => {
  const html = NL.nameCellHtml(unknown({ prefix: '<x>' }), escapeHtml);
  assert(!html.includes('<x>'), html);
});

// ─── nodes.js through the shared helper ────────────────────────────────────

function fakeEl() {
  return {
    innerHTML: '', textContent: '', listeners: {},
    querySelector: () => null, querySelectorAll: () => [],
    addEventListener(t, fn) { (this.listeners[t] || (this.listeners[t] = [])).push(fn); },
  };
}

function loadNodes(hash) {
  const noop = () => {};
  const els = {};
  const ctx = {
    window: { addEventListener: noop, removeEventListener: noop, dispatchEvent: noop },
    document: {
      readyState: 'complete',
      createElement: () => ({ id: '', textContent: '', innerHTML: '', style: {} }),
      head: { appendChild: noop },
      getElementById: (id) => els[id] || null,
      addEventListener: noop, removeEventListener: noop,
      querySelectorAll: () => [],
      querySelector: (sel) => els[sel] || null,
    },
    console, Date, Math, Array, Object, String, Number, JSON, RegExp, Error, TypeError,
    Map, Set, Promise, URLSearchParams, parseInt, parseFloat, isNaN, isFinite,
    encodeURIComponent, decodeURIComponent,
    setTimeout: noop, clearTimeout: noop, setInterval: noop, clearInterval: noop,
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    performance: { now: () => Date.now() },
    localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    location: { hash: hash || '' },
    history: { replaceState(_s, _t, h) { ctx.location.hash = h; } },
    CustomEvent: class CustomEvent {},
    requestAnimationFrame: noop,
    ROLE_COLORS: {}, ROLE_STYLE: {}, TYPE_COLORS: {},
    getNodeStatus: () => 'active',
    getHealthThresholds: () => ({ staleMs: 1, degradedMs: 2, silentMs: 3 }),
    timeAgo: () => '', truncate: (s) => s, escapeHtml,
    payloadTypeName: () => '', payloadTypeColor: () => '',
    registerPage: noop,
    RegionFilter: { init: noop, onChange: () => noop, getRegionParam: () => '' },
    debouncedOnWS: () => null, onWS: noop, offWS: noop, debounce: (fn) => fn,
    api: () => { ctx.apiCalls++; return Promise.resolve({}); }, apiCalls: 0, invalidateApiCache: noop,
    CLIENT_TTL: { nodeList: 1, nodeDetail: 1, nodeHealth: 1 },
    initTabBar: noop, getFavorites: () => [], favStar: () => '', bindFavStars: noop,
    makeColumnsResizable: noop,
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/neighbor-list.js', 'utf8'), ctx, { filename: 'public/neighbor-list.js' });
  ctx.NeighborList = ctx.window.NeighborList;
  vm.runInContext(fs.readFileSync('public/nodes.js', 'utf8'), ctx, { filename: 'public/nodes.js' });
  loadNodes.last = { ctx, w: ctx.window, els };
  return loadNodes.last;
}

const SAMPLE = { node: PK_A, total_observations: 30, neighbors: [
  resolved(), ambiguous(), unknown(),
  resolved({ pubkey: PK_B, name: 'OnceRes', score: 0.01, count: 1 }),
  ambiguous({ prefix: 'c1', count: 2 }),
  unknown({ prefix: 'cafe01', score: 0.01, count: 1 }),
] };

console.log('\n=== #1340 M2: nodes.js uses the shared helper ===');

test('nodes.js rows: kinds, labels and the confidence column', () => {
  const { w } = loadNodes();
  assert.strictEqual(typeof w._nodesRenderNeighborRows, 'function', 'nodes.js exposes _nodesRenderNeighborRows');
  const html = w._nodesRenderNeighborRows(SAMPLE.neighbors, 0);
  assert.strictEqual((html.match(/<tr /g) || []).length, 6, html);
  assert(html.includes('data-kind="resolved"') && html.includes('data-kind="ambiguous"') && html.includes('data-kind="unknown"'), html);
  assert(html.includes('ambiguous: 2 possible'), html);
  assert(html.includes('unknown node'), html);
  assert(!html.includes('(unknown)'), 'the old "(unknown)" label is gone: ' + html);
  assert(html.includes('title="AMBIGUOUS"') && /title="(HIGH|MEDIUM|LOW)"/.test(html), 'Conf column kept');
  // The name cell sorts by its label.
  assert(html.includes('data-value="ambiguous: 2 possible"') && html.includes('data-value="unknown node"'), html);
});

test('render: weak rows hidden, heading "V of T", note and toggle; no request', () => {
  const { ctx, w, els } = loadNodes('#/nodes/' + PK_A + '?section=node-neighbors');
  els.c = fakeEl(); els['#h'] = fakeEl();
  w._nodesRenderNeighborData(SAMPLE, 'c', 0, '#h');
  assert.strictEqual(els['#h'].textContent, 'Neighbors (4 of 6)');
  const html = els.c.innerHTML;
  assert(html.includes('OnceRes'), 'a resolved neighbour seen once stays visible');
  assert(!html.includes('cafe01') && !html.includes('>c1<'), 'weak hops hidden');
  assert(html.includes('2 weak neighbors hidden: 1 ambiguous, 1 unknown'), html);
  assert(/class="[^"]*neighbor-weak-toggle[^"]*"[^>]*>Include 2 weak</.test(html), html);
  assert.strictEqual(ctx.apiCalls, 0);
});

test('render: ?neighbors=all shows every row and offers to hide the weak ones', () => {
  const { w, els } = loadNodes('#/nodes/' + PK_A + '?section=node-neighbors&neighbors=all');
  els.c = fakeEl(); els['#h'] = fakeEl();
  w._nodesRenderNeighborData(SAMPLE, 'c', 0, '#h');
  assert.strictEqual(els['#h'].textContent, 'Neighbors (6)');
  assert(els.c.innerHTML.includes('OnceRes') && els.c.innerHTML.includes('cafe01') && els.c.innerHTML.includes('>c1<'));
  assert(/Hide 2 weak</.test(els.c.innerHTML), els.c.innerHTML);
});

test('render: all rows weak is explained, not an empty table', () => {
  const { w, els } = loadNodes('#/nodes/' + PK_A);
  els.c = fakeEl(); els['#h'] = fakeEl();
  w._nodesRenderNeighborData({ neighbors: [ambiguous({ count: 1 }), unknown({ score: 0.01, count: 2 })] }, 'c', 0, '#h');
  assert.strictEqual(els['#h'].textContent, 'Neighbors (0 of 2)');
  assert(els.c.innerHTML.includes('All 2 neighbors are weak'), els.c.innerHTML);
  assert(!els.c.innerHTML.includes('<table'), 'no empty table');
  assert(/Include 2 weak</.test(els.c.innerHTML));
});

test('render: the side pane limit counts visible rows only', () => {
  const many = [];
  for (let i = 0; i < 8; i++) many.push(resolved({ pubkey: PK_A.slice(0, 60) + String(1000 + i), name: 'R' + i }));
  for (let i = 0; i < 4; i++) many.push(unknown({ prefix: 'dd0' + i, score: 0.01, count: 1 }));
  const { w, els } = loadNodes('#/nodes?node=' + PK_A);
  els.c = fakeEl(); els['#h'] = fakeEl();
  w._nodesRenderNeighborData({ neighbors: many }, 'c', 5, '#h');
  assert.strictEqual(els['#h'].textContent, 'Neighbors (8 of 12)');
  assert.strictEqual((els.c.innerHTML.match(/<tr /g) || []).length, 5);
  assert(els.c.innerHTML.includes('Show 3 more'), 'the #855 expander adds the visible rows past the limit');
  assert(!/Show all \d+ neighbors/.test(els.c.innerHTML), 'no second "Show all"');
});

test('render: no #855 expander when the visible rows fit the pane limit (review F6, mutant M10)', () => {
  // 4 visible + 3 weak = 7 rows: only the 4 visible count against limit 5.
  const list = [];
  for (let i = 0; i < 4; i++) list.push(resolved({ pubkey: PK_A.slice(0, 60) + String(2000 + i), name: 'V' + i }));
  for (let i = 0; i < 3; i++) list.push(unknown({ prefix: 'ee0' + i, score: 0.01, count: 1 }));
  const { w, els } = loadNodes('#/nodes?node=' + PK_A);
  els.c = fakeEl(); els['#h'] = fakeEl();
  w._nodesRenderNeighborData({ neighbors: list }, 'c', 5, '#h');
  assert.strictEqual((els.c.innerHTML.match(/<tr /g) || []).length, 4);
  assert(!els.c.innerHTML.includes('show-all-neighbors-btn'), els.c.innerHTML);
});

test('render: one Map click listener per container, however often it re-renders (review F6, mutant M11)', () => {
  const { w, els } = loadNodes('#/nodes/' + PK_A);
  els.c = fakeEl(); els['#h'] = fakeEl();
  for (let i = 0; i < 4; i++) w._nodesRenderNeighborData(SAMPLE, 'c', 0, '#h');
  assert.strictEqual((els.c.listeners.click || []).length, 1);
  // One click on a Map button navigates once: count the listener's writes
  // to the sandbox's location.hash.
  let sets = 0;
  const btn = { getAttribute: () => PK_B };
  const ev = { target: { closest: (sel) => (sel === '.neighbor-show-map' ? btn : null) } };
  const { ctx } = loadNodes.last;
  let h = ctx.location.hash;
  Object.defineProperty(ctx.location, 'hash', { get: () => h, set: (v) => { sets++; h = v; }, configurable: true });
  els.c.listeners.click.forEach((fn) => fn(ev));
  assert.strictEqual(sets, 1);
  assert.strictEqual(h, '#/map?node=' + PK_B);
});

test('the pane URL keeps ?neighbors=all when the list rewrites it', () => {
  const { w } = loadNodes('#/nodes?node=' + PK_A + '&neighbors=all');
  assert.strictEqual(typeof w._nodesPaneHash, 'function');
  assert(NL.showAllFromHash(w._nodesPaneHash(PK_A)), w._nodesPaneHash(PK_A));
  const { w: w2 } = loadNodes('#/nodes?node=' + PK_A);
  assert(!NL.showAllFromHash(w2._nodesPaneHash(PK_A)), w2._nodesPaneHash(PK_A));
});

console.log('\n=== #1340 M2: performance ===');

test('600 neighbours: partition + rows render well under 50 ms, no request', () => {
  const { ctx, w } = loadNodes('#/nodes/' + PK_A);
  const list = [];
  for (let i = 0; i < 600; i++) {
    const k = i % 3;
    list.push(k === 0 ? resolved({ pubkey: (i.toString(16) + PK_A).slice(0, 64), name: 'N' + i, score: (i % 7) / 100, count: i % 5 })
      : k === 1 ? ambiguous({ prefix: (i & 255).toString(16), score: (i % 7) / 100, count: i % 4 })
        : unknown({ prefix: i.toString(16), score: (i % 7) / 100, count: i % 3 }));
  }
  // Warm up (JIT), then take the best of 5 so a loaded machine does not flake.
  w._nodesRenderNeighborRows(NL.partitionNeighbors(list, false).rows, 0);
  let best = Infinity;
  for (let r = 0; r < 5; r++) {
    const t0 = process.hrtime.bigint();
    w._nodesRenderNeighborRows(NL.partitionNeighbors(list, false).rows, 0);
    w._nodesRenderNeighborRows(NL.partitionNeighbors(list, true).rows, 0);
    best = Math.min(best, Number(process.hrtime.bigint() - t0) / 1e6);
  }
  console.log('     (600 rows, hidden + shown render: best ' + best.toFixed(2) + ' ms)');
  assert(best < 50, best + ' ms');
  assert.strictEqual(ctx.apiCalls, 0);
});

// #1877: a redraw of the node page (theme-refresh, a timestamp-mode or
// customizer change) replaces the list; the "ambiguous: N possible" lists
// that were open are open again, found by their hop prefix.
console.log('\n=== #1877: a redraw keeps the open candidate lists ===');

// A container whose <details> come from the HTML written into it, so the
// real renderNeighborData, openCandidateLists and reopenCandidateLists run.
function detailsEl() {
  const el = fakeEl();
  let html = '';
  el.details = [];
  Object.defineProperty(el, 'innerHTML', {
    get() { return html; },
    set(h) {
      html = h;
      el.details = Array.from(h.matchAll(/<details class="nb-candidates" data-prefix="([^"]*)"/g), (m) => ({
        open: false, getAttribute: (k) => (k === 'data-prefix' ? m[1] : null),
      }));
    },
  });
  el.querySelectorAll = (sel) => sel === 'details.nb-candidates' ? el.details
    : sel === 'details.nb-candidates[open]' ? el.details.filter((d) => d.open) : [];
  return el;
}
const openState = (el) => el.details.map((d) => d.getAttribute('data-prefix') + (d.open ? ':open' : ':closed'));

test('#1877 nameCellHtml names the row\'s hop prefix on its candidate list, escaped', () => {
  assert(NL.nameCellHtml(ambiguous({ prefix: 'c0' }), escapeHtml).includes('<details class="nb-candidates" data-prefix="c0">'));
  const evil = NL.nameCellHtml(ambiguous({ prefix: '"><img src=x>' }), escapeHtml);
  assert(!evil.includes('<img') && evil.includes('data-prefix="&quot;&gt;&lt;img src=x&gt;"'), evil);
});

test('#1877 render: the lists open before the redraw are open again, the others closed', () => {
  const { w, els } = loadNodes('#/nodes/' + PK_A + '?section=node-neighbors&neighbors=all');
  els.c = detailsEl(); els['#h'] = fakeEl();
  w._nodesRenderNeighborData(SAMPLE, 'c', 0, '#h', null, ['c1']);
  assert.deepStrictEqual(openState(els.c), ['a3:closed', 'c1:open']);
  assert.deepStrictEqual(Array.from(w._nodesOpenCandidateLists(els.c)), ['c1'], 'read back for the next redraw');
});

test('#1877 render: nothing open, or a first render, opens nothing', () => {
  const { w, els } = loadNodes('#/nodes/' + PK_A + '?neighbors=all');
  els.c = detailsEl(); els['#h'] = fakeEl();
  w._nodesRenderNeighborData(SAMPLE, 'c', 0, '#h');
  assert.deepStrictEqual(openState(els.c), ['a3:closed', 'c1:closed']);
  assert.strictEqual(w._nodesOpenCandidateLists(els.c), null);
  assert.strictEqual(w._nodesOpenCandidateLists(null), null, 'no list on the page');
});

test('#1877 render: a list that is no longer shown (weak rows hidden again) is not an error', () => {
  const { w, els } = loadNodes('#/nodes/' + PK_A);
  els.c = detailsEl(); els['#h'] = fakeEl();
  w._nodesRenderNeighborData(SAMPLE, 'c', 0, '#h', null, ['c1']);
  assert.deepStrictEqual(openState(els.c), ['a3:closed']);
});

test('#1877 a list still on its way keeps what it is to open, for a second redraw before it comes', () => {
  const { w, els } = loadNodes('#/nodes/' + PK_A + '?neighbors=all');
  els.c = detailsEl(); els['#h'] = fakeEl();
  els.c._openCandidates = ['c1']; // the spinner a fetch left, with the first redraw's open lists
  assert.deepStrictEqual(Array.from(w._nodesOpenCandidateLists(els.c)), ['c1']);
  w._nodesRenderNeighborData(SAMPLE, 'c', 0, '#h', null, ['c1']);
  assert.strictEqual(els.c._openCandidates, null, 'the drawn list is read from its <details> again');
  els.c.details[0].open = true; els.c.details[1].open = false; // the reader opens a3, closes c1
  assert.deepStrictEqual(Array.from(w._nodesOpenCandidateLists(els.c)), ['a3']);
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
