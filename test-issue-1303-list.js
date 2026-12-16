/* Unit tests for #1303 M3: the List view's pure parts.
 *
 *   - MyMeshAttention.worstByKey: each node's worst attention severity, the
 *     input of the "attention" sort;
 *   - MyMeshViewState.effectiveView: view=list shows the List only on a wide
 *     screen (> 768 px, Q6); below it the Overview, with the key kept;
 *   - MyMeshList.order: the rows in sort order, every key with ties broken
 *     by name (then key), owned and watched together;
 *   - MyMeshList.rowSig: what decides whether a row is reused.
 *
 * The real modules run in a vm context (AGENTS.md: test the real code).
 *
 * Run: node test-issue-1303-list.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ctx = { console, URLSearchParams, Date, Math, JSON };
ctx.window = ctx;
vm.createContext(ctx);
for (const f of ['url-state.js', 'my-mesh-attention.js', 'my-mesh-view-state.js', 'my-mesh-trends.js', 'my-mesh-list.js']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), ctx, { filename: f });
}
const AT = ctx.MyMeshAttention, V = ctx.MyMeshViewState, L = ctx.MyMeshList;
const eq = (a, b, m) => assert.deepStrictEqual(JSON.parse(JSON.stringify(a)), b, m);

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}
const K = (c) => c.repeat(64);
const deps = { viewState: V, attention: AT };

console.log('\n=== #1303 M3: List view (order, worst, mode) ===');

test('worstByKey: the worst severity per key over owned and watched items', () => {
  const att = {
    split: true,
    owned: [{ key: K('1'), severity: 'low' }, { key: K('1'), severity: 'high' }, { key: K('2'), severity: 'medium' }],
    watched: [{ key: K('3'), severity: 'low' }, { key: K('3'), severity: 'medium' }],
  };
  eq(AT.worstByKey(att), { [K('1')]: 'high', [K('2')]: 'medium', [K('3')]: 'medium' });
  eq(AT.worstByKey(null), {});
  eq(AT.worstByKey({ owned: [], watched: [] }), {});
});

test('markerText: the reasons as the title, count and worst added for the label (owner decision 2026-12-16)', () => {
  const att = { owned: [{ key: K('1'), severity: 'high', title: 'Clock skewed', detail: 'clock off by hours or days' },
    { key: K('1'), severity: 'medium', title: 'Observer score low', detail: 'score 42 % (below 60 %)' }], watched: [] };
  const r = AT.reasonsByKey(att)[K('1')];
  eq(L.markerText(r, 'high'), {
    title: 'Clock skewed: clock off by hours or days · Observer score low: score 42 % (below 60 %)',
    label: '2 items need attention, worst high: Clock skewed: clock off by hours or days · Observer score low: score 42 % (below 60 %)',
  });
  eq(L.markerText(['Position missing: no position in its adverts'], 'low').label, '1 item needs attention, worst low: Position missing: no position in its adverts');
  eq(L.markerText([], 'low'), null);
  eq(L.markerText(undefined, 'low'), null);
  // The words are in the row's signature: a new detail (a score that moved)
  // rebuilds the row, the same words reuse it.
  const e = { name: 'n', key: K('1') };
  assert.notStrictEqual(L.rowSig(e, null, 'medium', ['Observer score low: score 42 % (below 60 %)']), L.rowSig(e, null, 'medium', ['Observer score low: score 41 % (below 60 %)']));
  assert.strictEqual(L.rowSig(e, null, 'medium', ['a']), L.rowSig(e, null, 'medium', ['a']));
});

test('effectiveView: list only when wide; the Overview below 769 px', () => {
  eq(V.effectiveView({ view: 'list' }, true), 'list');
  eq(V.effectiveView({ view: 'list' }, false), 'overview');
  eq(V.effectiveView({ view: 'overview' }, true), 'overview');
  eq(V.effectiveView(null, true), 'overview');
  // review 7: the List's query is the exact complement of the CSS query
  // that hides the toggle, so no fractional width falls into neither.
  eq(V.NARROW_QUERY, '(max-width: 768px)');
  eq(V.WIDE_QUERY, 'not all and ' + V.NARROW_QUERY);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'home.css'), 'utf8');
  assert.ok(new RegExp('@media ' + V.NARROW_QUERY.replace(/[()]/g, '\\$&') + ' \\{\\s*\\.mm-view-toggle \\{ display: none; \\}').test(css), 'home.css hides the toggle under NARROW_QUERY');
});

test('the List keys survive on a phone: view=list stays in the URL state', () => {
  // A cold #/home?view=list at 375 px shows the Overview but writes nothing:
  // the parsed state still says list, so the link works on a desktop.
  const s = V.parse({ view: 'list', sort: 'name' });
  eq([s.view, s.sort], ['list', 'name']);
  eq(V.toParams(s).view, 'list');
});

// Two of each tie, so every sort key has to fall back to the name.
const E = (key, name, status, statusAt, score, owned) => ({ key, name, status, statusAt, score, owned: !!owned, found: true });
const entries = [
  E(K('a'), 'Zulu', 'healthy', '2026-12-15T10:00:00Z', 70),
  E(K('b'), 'alpha', 'healthy', '2026-12-15T10:00:00Z', 70, true),
  E(K('c'), 'Mike', 'silent', '2026-12-01T10:00:00Z', null),
  E(K('d'), 'bravo', 'silent', '2026-12-01T10:00:00Z', null, true),
  E(K('e'), 'Echo', 'degraded', null, 30),
];
const att = { split: true, owned: [{ key: K('d'), severity: 'high' }], watched: [{ key: K('c'), severity: 'high' }, { key: K('e'), severity: 'medium' }] };
const order = (sort) => L.order(entries, att, sort, deps).map((e) => e.name);

test('order: attention — owned nodes first, then watched; each by worst item, status, name (owner decision, PR #1336 finding 5)', () => {
  eq(order('attention'), ['bravo', 'alpha', 'Mike', 'Echo', 'Zulu']);
});
test('order: attention — a watched node\'s high item stays below an owned node\'s medium item', () => {
  const two = [E(K('1'), 'Watched', 'silent', null, null), E(K('2'), 'Owned', 'healthy', '2026-12-15T10:00:00Z', null, true)];
  const a2 = { split: true, owned: [{ key: K('2'), severity: 'medium' }], watched: [{ key: K('1'), severity: 'high' }] };
  eq(L.order(two, a2, 'attention', deps).map((e) => e.name), ['Owned', 'Watched']);
  // With nothing owned (signed out, Q4) there is no split: severity alone.
  const none = two.map((e) => Object.assign({}, e, { owned: false }));
  eq(L.order(none, { split: false, owned: a2.watched.concat(a2.owned), watched: [] }, 'attention', deps).map((e) => e.name), ['Watched', 'Owned']);
});
test('order: Name, Last heard and Score mix owned and watched nodes', () => {
  // The order does not depend on who owns what...
  const flipped = entries.map((e) => Object.assign({}, e, { owned: !e.owned }));
  const attFlipped = { split: true, owned: att.watched, watched: att.owned };
  for (const sort of ['name', 'heard', 'score']) {
    eq(L.order(flipped, attFlipped, sort, deps).map((e) => e.name), order(sort), sort + ' ignores ownership');
  }
  // ...so owned and watched interleave (alpha owned, Zulu watched, bravo owned).
  eq(L.order(entries, att, 'heard', deps).map((e) => e.owned), [true, false, true, false, false]);
  eq(L.order(entries, att, 'score', deps).map((e) => e.owned), [false, true, false, true, false]);
  // The attention sort does depend on it.
  assert.notDeepStrictEqual(L.order(flipped, attFlipped, 'attention', deps).map((e) => e.name), order('attention'));
});
test('order: name — A to Z, case-insensitive', () => {
  eq(order('name'), ['alpha', 'bravo', 'Echo', 'Mike', 'Zulu']);
});
test('order: heard — newest first, equal times by name, never heard last', () => {
  eq(order('heard'), ['alpha', 'Zulu', 'bravo', 'Mike', 'Echo']);
});
test('order: score — lowest first, equal scores by name, no score last (by name)', () => {
  eq(order('score'), ['Echo', 'alpha', 'Zulu', 'bravo', 'Mike']);
});
test('order: an unknown sort is attention; the input is not reordered', () => {
  eq(order('bogus'), order('attention'));
  eq(entries.map((e) => e.name), ['Zulu', 'alpha', 'Mike', 'bravo', 'Echo']);
});
test('order: same name, different key — the key decides, so the order is stable', () => {
  const twins = [E(K('9'), 'Twin', 'healthy', null, null), E(K('8'), 'Twin', 'healthy', null, null)];
  eq(L.order(twins, null, 'name', deps).map((e) => e.key), [K('8'), K('9')]);
});

test('rowSig: changes with the score, the worst item and the summary; not with unrelated keys', () => {
  const s = { key: K('1'), activity24h: { complete: true }, days7: null };
  const e = E(K('1'), 'One', 'healthy', '2026-12-15T10:00:00Z', 70);
  const base = L.rowSig(e, s, 'low', 1);
  assert.strictEqual(L.rowSig(Object.assign({}, e), Object.assign({}, s), 'low', 1), base, 'equal inputs, equal sig');
  assert.notStrictEqual(L.rowSig(Object.assign({}, e, { score: 50 }), s, 'low', 1), base, 'score');
  assert.notStrictEqual(L.rowSig(e, s, 'high', 1), base, 'worst');
  assert.notStrictEqual(L.rowSig(e, s, 'low', 2), base, 'item count');
  assert.notStrictEqual(L.rowSig(e, Object.assign({}, s, { days7: { days: [] } }), 'low', 1), base, 'summary');
});

test('rowSig (review F1 of #1332): two real consecutive summaries give equal row signatures', () => {
  const PAIR = JSON.parse(fs.readFileSync(path.join(__dirname, 'test-fixtures', 'my-mesh-summary-pair-1303.json'), 'utf8'));
  ctx.SKEW_SEVERITY_COLORS = {}; // (roles.js is not loaded here)
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', 'my-mesh-overview.js'), 'utf8'), ctx, { filename: 'my-mesh-overview.js' });
  const stable = ctx.MyMeshOverview.parts.stableSig;
  const e = E(K('1'), 'One', 'healthy', '2026-12-15T10:00:00Z', 70);
  PAIR.a.nodes.forEach((n, i) => {
    assert.notStrictEqual(JSON.stringify(n), JSON.stringify(PAIR.b.nodes[i]), 'raw entries differ');
    assert.strictEqual(L.rowSig(e, stable(n), 'low', 1, false, '5m ago'), L.rowSig(e, stable(PAIR.b.nodes[i]), 'low', 1, false, '5m ago'), n.key.slice(0, 8));
  });
  const b = JSON.parse(JSON.stringify(PAIR.b.nodes[0]));
  b.days7.days[6].count += 1;
  assert.notStrictEqual(L.rowSig(e, stable(PAIR.a.nodes[0]), 'low', 1, false, '5m ago'), L.rowSig(e, stable(b), 'low', 1, false, '5m ago'), 'a changed day count');
  assert.notStrictEqual(L.rowSig(e, stable(PAIR.a.nodes[0]), 'low', 1, false, '5m ago'), L.rowSig(e, stable(PAIR.a.nodes[0]), 'low', 1, false, '6m ago'), 'the Last heard text');
});

test('matchKey: node= (lower-case in the URL) finds a key stored upper-case; no match is empty', () => {
  const keys = ['ABCD'.repeat(16), K('1')];
  eq(L.matchKey(keys, 'abcd'.repeat(16)), 'ABCD'.repeat(16));
  eq(L.matchKey(keys, K('1').toUpperCase()), K('1'));
  eq(L.matchKey(keys, K('2')), '');
  eq(L.matchKey(keys, ''), '');
});

test('the List module makes no request and builds no HTML string', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public', 'my-mesh-list.js'), 'utf8');
  assert.ok(!/\bapi\(|fetch\(|XMLHttpRequest/.test(src), 'no request');
  assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML/.test(src), 'no HTML sink');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
