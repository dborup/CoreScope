/* Unit tests for #1303 M2: public/my-mesh-attention.js, the My Mesh
 * attention list and summary strip, and the DOM-free model of
 * public/my-mesh-overview.js (buildModel, directRows).
 *
 * The real roles.js and my-mesh-activity.js are loaded beside it, so the
 * "Silent" rule and the strip's counts are checked against the shipped
 * liveness thresholds, not a copy of them.
 *
 * Run: node test-issue-1303-attention.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function load() {
  const ctx = {
    console, Date, URLSearchParams, fetch: async () => ({ json: async () => ({}) }),
    document: { readyState: 'complete', createElement: () => ({}), head: { appendChild() {} }, getElementById: () => null, addEventListener() {} },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const f of ['roles.js', 'heard-by.js', 'my-mesh-observers.js', 'recommended-adverts.js', 'my-mesh-activity.js', 'my-mesh-attention.js', 'my-mesh-overview.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), ctx, { filename: f });
  }
  return ctx;
}
const ctx = load();
const A = ctx.MyMeshAttention;

// Values from the vm realm have its own Array/Object prototypes.
const eq = (a, b, m) => assert.deepStrictEqual(JSON.parse(JSON.stringify(a)), b, m);

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

const NOW = Date.parse('2026-12-15T12:00:00Z');
const K = c => c.repeat(64);
const iso = agoMs => new Date(NOW - agoMs).toISOString();
const deps = { nowMs: NOW };

// A summary entry heard agoMs ago by its own advert.
function node(key, role, agoMs, more) {
  const at = agoMs == null ? null : iso(agoMs);
  return Object.assign({ key, found: true, name: 'N-' + key.slice(0, 4), role, hasPosition: true,
    stats: { lastHeard: at, lastAdvert: at }, clockSkew: null }, more || {});
}
const entry = (s, extras) => A.entryOf(s, extras, deps);
const rules = e => A.itemsOf(e).map(i => i.rule);

console.log('\n=== #1303 M2: my-mesh-attention.js ===');

test('F3: no_clock is muted information from the shared roles.js mapping (severity label and colour)', () => {
  assert.strictEqual(A.SKEW_SEVERITY.no_clock, undefined, 'no attention severity of its own');
  const info = A.clockInfo(entry(node(K('e'), 'repeater', 1000, { clockSkew: { severity: 'no_clock', skewSec: -2e7 } })));
  eq(info, { severity: 'no_clock', label: ctx.SKEW_SEVERITY_LABELS.no_clock, color: ctx.SKEW_SEVERITY_COLORS.no_clock, text: 'clock never set' });
  assert.strictEqual(info.color, 'var(--text-muted)', 'muted, as the Nodes page shows it');
  // A real problem is an item, not information; no skew is neither.
  assert.strictEqual(A.clockInfo(entry(node(K('e'), 'repeater', 1000, { clockSkew: { severity: 'critical', skewSec: 7200 } }))), null);
  assert.strictEqual(A.clockInfo(entry(node(K('e'), 'repeater', 1000))), null);
});

test('silent: just under the role threshold is no item, at it is one (repeater and companion)', () => {
  for (const role of ['repeater', 'companion']) {
    const t = ctx.getHealthThresholds(role);
    assert.ok(t.silentMs > 0, role + ' threshold');
    const under = entry(node(K('a'), role, t.silentMs - 1000));
    const at = entry(node(K('a'), role, t.silentMs));
    assert.notStrictEqual(under.status, 'silent', role + ' just under');
    eq(rules(under), [], role + ' just under: no item');
    assert.strictEqual(at.status, 'silent', role + ' at the threshold');
    eq(rules(at), ['silent'], role + ' at the threshold: one item');
    assert.strictEqual(A.itemsOf(at)[0].severity, 'high');
  }
});

test('silent: a fresh observer report keeps a radio-silent node off the list (the card rule, #902)', () => {
  const t = ctx.getHealthThresholds('repeater');
  const e = entry(node(K('b'), 'repeater', t.silentMs + 60000), { observerReportedAt: iso(60000) });
  assert.strictEqual(e.status, 'healthy');
  eq(rules(e), []);
});

test('silent: no evidence at all is silent; an unknown key is no item and status null', () => {
  eq(rules(entry(node(K('c'), 'repeater', null))), ['silent']);
  const missing = entry({ key: K('d').toUpperCase(), found: false }, { name: 'Mine' });
  assert.strictEqual(missing.key, K('d'), 'keys are lower-cased at the boundary');
  assert.strictEqual(missing.status, null);
  assert.strictEqual(missing.name, 'Mine', 'the My nodes name is the fallback');
  eq(A.itemsOf(missing), []);
});

test('clock: ok, unknown and no_clock severities are no item; warning/bimodal medium; critical/absurd high', () => {
  const sev = s => A.itemsOf(entry(node(K('e'), 'repeater', 1000, { clockSkew: { severity: s, skewSec: '400' } })));
  eq(sev('ok'), []);
  eq(sev('nonsense'), []);
  assert.strictEqual(sev('warning')[0].severity, 'medium');
  assert.strictEqual(sev('bimodal_clock')[0].severity, 'medium');
  // PR #1332 F3 (owner decision): no_clock is muted information, as on the
  // Nodes page and in Analytics, never an attention item.
  eq(sev('no_clock'), [], 'an RTC never set is not an attention item');
  for (const s of ['critical', 'absurd']) assert.strictEqual(sev(s)[0].severity, 'high', s);
  assert.strictEqual(sev('WARNING')[0].rule, 'clock', 'severity is case-folded');
  assert.strictEqual(entry(node(K('e'), 'repeater', 1000, { clockSkew: { severity: 'warning', skewSec: '400' } })).skewSec, 400, 'string seconds cast');
});

test('adverts: only a deviation verdict is an item; null (check off), ok, provisional are not', () => {
  const v = status => rules(entry(node(K('f'), 'repeater', 1000), { advertVerdict: status == null ? null : { status } }));
  eq(v(null), []);
  eq(v('ok'), []);
  eq(v('provisional'), []);
  eq(v('insufficient'), []);
  eq(v('deviation'), ['adverts']);
  const it = A.itemsOf(entry(node(K('f'), 'repeater', 1000), { advertVerdict: { status: 'deviation' } }))[0];
  eq({ key: it.key, severity: it.severity }, { key: K('f'), severity: 'medium' });
  // The overview's attention list and its in-page fixes are gone (owner
  // decision, 2026-12-16): an item carries no link, only what the List's
  // marker and sort read.
  assert.ok(!('link' in it), 'an item has no link');
});

test('score: at the floor is no item, just under it is; strings cast; null/garbage ignored', () => {
  const s = score => rules(entry(node(K('g'), 'repeater', 1000), { score }));
  eq(s(A.SCORE_FLOOR), []);
  eq(s(A.SCORE_FLOOR - 0.5), ['score']);
  eq(s(String(A.SCORE_FLOOR - 1)), ['score']);
  eq(s(String(A.SCORE_FLOOR)), []);
  eq(s(null), []);
  eq(s(''), []);
  eq(s('n/a'), []);
  eq(s(true), [], 'a boolean is not a score');
  eq(s(0), ['score'], 'zero is a score');
});

test('position: repeaters and rooms without one; companions never; owned or watched alike', () => {
  const p = (role, has, link) => A.itemsOf(entry(node(K('h'), role, 1000, { hasPosition: has }), { link }));
  eq(p('repeater', true).map(i => i.rule), []);
  eq(p('repeater', false).map(i => i.rule), ['position']);
  eq(p('room', false).map(i => i.rule), ['position']);
  eq(p('companion', false).map(i => i.rule), []);
  eq(p('sensor', false).map(i => i.rule), []);
  // PR #1349 N2: an item holds only what the List reads (no name, owner or tier).
  eq(Object.keys(p('repeater', false, { tier: 'verified' })[0]).sort(), ['detail', 'key', 'rule', 'severity', 'title']);
  assert.strictEqual(p('repeater', false)[0].severity, 'low');
  // The summary always sends the boolean; anything but true reads as false.
  const e = entry(node(K('h'), 'repeater', 1000, { hasPosition: undefined }));
  assert.strictEqual(e.hasPosition, false, 'hasPosition is the boolean true or false only');
});

test('null fields everywhere: no throw, no item', () => {
  const e = entry({ key: K('i'), found: true, name: null, role: null, stats: null, clockSkew: null, hasPosition: true }, null);
  assert.strictEqual(e.role, '');
  assert.strictEqual(e.score, null);
  eq(A.itemsOf(null), []);
  eq(A.build(null), { split: false, owned: [], watched: [] });
  assert.doesNotThrow(() => A.entryOf(null, null, deps));
});

test('order: severity, then rule, then key; stable across input orders', () => {
  const t = ctx.getHealthThresholds('repeater');
  const list = [
    node(K('1'), 'repeater', 1000, { name: 'Bravo', hasPosition: false }),                           // low position
    node(K('2'), 'repeater', t.silentMs + 1, { name: 'Alpha' }),                                     // high silent
    node(K('3'), 'repeater', 1000, { name: 'Charlie', clockSkew: { severity: 'critical' } }),        // high clock
    node(K('4'), 'repeater', 1000, { name: 'Alpha', clockSkew: { severity: 'warning' } }),           // medium clock
    node(K('5'), 'repeater', 1000, { name: 'Delta' }),                                               // medium score
    node(K('6'), 'repeater', t.silentMs + 1, { name: 'Able' }),                                      // high silent
    node(K('7'), 'repeater', 1000, { name: 'Aardvark', clockSkew: { severity: 'absurd' } }),         // high clock, A-name
  ];
  const extras = { [K('5')]: { score: 10 } };
  const order = l => A.build(l.map(s => entry(s, extras[s.key]))).owned.map(i => i.rule + ':' + i.key[0]);
  // Within a severity the rule order wins over the key: silent before clock.
  const want = ['silent:2', 'silent:6', 'clock:3', 'clock:7', 'clock:4', 'score:5', 'position:1'];
  eq(order(list), want);
  eq(order(list.slice().reverse()), want, 'input order does not matter');
});

test('split: owned first and watched apart; no owned node means no split (Q4)', () => {
  const t = ctx.getHealthThresholds('repeater');
  const mine = entry(node(K('a'), 'repeater', t.silentMs + 1, { name: 'Mine' }), { link: { tier: 'self_reported' } });
  const theirs = entry(node(K('b'), 'repeater', t.silentMs + 1, { name: 'Theirs' }));
  assert.strictEqual(mine.owned, true);
  assert.strictEqual(mine.tier, 'self_reported', 'every tier counts as owned');
  const b = A.build([theirs, mine]);
  assert.strictEqual(b.split, true);
  eq(b.owned.map(i => i.key), [K('a')]);
  eq(b.watched.map(i => i.key), [K('b')]);
  // Signed out (no links): everything is primary, nothing in a collapsed group.
  const signedOut = A.build([entry(node(K('a'), 'repeater', t.silentMs + 1)), entry(node(K('b'), 'repeater', t.silentMs + 1))]);
  assert.strictEqual(signedOut.split, false);
  assert.strictEqual(signedOut.owned.length, 2);
  assert.strictEqual(signedOut.watched.length, 0);
  // Owning a node with no problem still splits the watched problems off.
  const okMine = entry(node(K('c'), 'repeater', 1000), { link: { tier: 'verified' } });
  const split = A.build([okMine, theirs]);
  assert.strictEqual(split.split, true);
  eq([split.owned.length, split.watched.length], [0, 1]);
});

test('strip: counts by the card status, quiet apart, unknown apart, newest time', () => {
  const t = ctx.getHealthThresholds('repeater');
  const c = ctx.getHealthThresholds('companion');
  const list = [
    entry(node(K('1'), 'repeater', 1000)),
    entry(node(K('2'), 'repeater', 60000)),
    entry(node(K('3'), 'repeater', t.degradedMs)),
    entry(node(K('4'), 'companion', c.degradedMs)),
    entry(node(K('5'), 'repeater', t.silentMs)),
    entry({ key: K('6'), found: false }),
  ];
  assert.strictEqual(list[3].quiet, ctx.isQuietHealthRole('companion'), 'quiet follows roles.js');
  assert.strictEqual(list[3].quiet, true, 'a degraded companion is quiet');
  const s = A.strip(list);
  eq(
    { total: s.total, healthy: s.healthy, degraded: s.degraded + s.quiet, silent: s.silent, unknown: s.unknown },
    { total: 6, healthy: 2, degraded: 2, silent: 1, unknown: 1 });
  assert.strictEqual(s.lastHeardAt, iso(1000));
  eq([s.degraded, s.quiet], [1, 1], 'quiet is counted apart from degraded');
  const parts = A.stripParts({ total: 6, healthy: 5, degraded: 1, quiet: 0, silent: 0, unknown: 0 });
  eq(parts, ['5 of 6 active', '1 degraded', '0 silent']);
  eq(A.stripParts({ total: 3, healthy: 0, degraded: 0, quiet: 1, silent: 1, unknown: 1 }),
    ['0 of 3 active', '0 degraded', '1 quiet', '1 silent', '1 not heard yet']);
  assert.strictEqual(A.strip([]).lastHeardAt, null);
});

test('decision 2: no completeness rule exists, whatever the station says', () => {
  const s = node(K('j'), 'repeater', 1000, { station: { stale: true, height: false, hardware: false, power: false, photo: false, publicContact: false } });
  eq(rules(entry(s, { link: { tier: 'verified' } })), []);
  eq(A.reasonsByKey(A.build([entry(s, { link: { tier: 'verified' } })])), {});
});

test('reasonsByKey: each node\'s "title: detail", worst first (owner decision 2026-12-16, the List marker)', () => {
  const t = ctx.getHealthThresholds('repeater');
  const owned = { link: { tier: 'verified' } };
  const a = entry(node(K('1'), 'repeater', 1000, { hasPosition: false, clockSkew: { severity: 'critical', skewSec: 7200 } }), Object.assign({ score: 42 }, owned));
  const b = entry(node(K('2'), 'room', t.silentMs + 1));
  const ok = entry(node(K('3'), 'repeater', 1000));
  const r = A.reasonsByKey(A.build([ok, b, a]));
  eq(r, {
    [K('1')]: ['Clock skewed: clock off by hours or days', 'Observer score low: score 42 % (below 60 %)', 'Position missing: no position in its adverts'],
    [K('2')]: ['Silent: longer than the room threshold'],
  });
  // The floors reach the words: a higher score floor names itself.
  eq(A.reasonsByKey(A.build([a], { scoreFloor: 80, skewFloor: 'absurd' }))[K('1')],
    ['Observer score low: score 42 % (below 80 %)', 'Position missing: no position in its adverts']);
  eq(A.reasonsByKey(null), {});
  eq(A.reasonsByKey({ owned: [], watched: [] }), {});
});

console.log('\n=== #1303 M2: my-mesh-overview.js model (no DOM) ===');

const O = ctx.MyMeshOverview;
const odeps = {
  attention: A, activity: ctx.MyMeshActivity, observers: ctx.MyMeshObservers, recommended: ctx.RecommendedAdverts,
  truncate: (s, n) => String(s).slice(0, n) + '…', timeAgo: (iso) => (iso ? String(iso) : '—'),
};

test('directRows: SNR sample counts only when the top list is the whole direct list', () => {
  const top = [{ id: 'A', name: 'a', snr: 3, count: 4 }, { id: 'B', name: 'b', snr: '1', count: 6 }];
  eq(O.directRows({ directCount: 2, top }).map(r => r.packetCount), [4, 6]);
  eq(O.directRows({ directCount: 51, top }).map(r => r.packetCount), [null, null]);
  eq(O.directRows({ directCount: 2, top }).map(r => [r.observer_id, r.observer_name, r.avgSnr]), [['A', 'a', 3], ['B', 'b', '1']]);
  eq(O.directRows(null), []);
  const snr = ctx.MyMeshActivity.snr({ avgSnr: 2 }, O.directRows({ directCount: 2, top }));
  assert.strictEqual(snr.samples, 10);
});

test('buildModel: My nodes order and key case, summary matched case-insensitively, names', () => {
  const up = K('a').toUpperCase();
  const m = O.buildModel({
    myNodes: [{ pubkey: up, name: '' }, { pubkey: K('b'), name: 'Mine' }, { pubkey: K('c'), name: '' }],
    summary: { nodes: [node(K('a'), 'repeater', 1000, { name: null }), { key: K('b'), found: false }] },
    observerIndex: ctx.MyMeshObservers.index({ observers: [] }), recCfg: null, linkFor: () => null, scores: null,
  }, odeps);
  eq(m.cards.map(c => c.key), [up, K('b'), K('c')], 'the stored key case is kept');
  eq(m.entries.map(e => e.found), [true, false, false]);
  eq(m.entries.map(e => e.name), [up.slice(0, 12) + '…', 'Mine', K('c').slice(0, 12) + '…'], 'nameless: the truncated key');
  assert.strictEqual(m.cards[0].model.failed, false);
  const failedModel = O.buildModel({ myNodes: [{ pubkey: K('a') }], summary: null, observerIndex: null, linkFor: null }, odeps);
  assert.strictEqual(failedModel.cards[0].model.failed, true, 'no summary: the card says it could not load');
  assert.strictEqual(failedModel.observersAvailable, true, 'no index object is not an unavailable list');
  const noObs = O.buildModel({ myNodes: [{ pubkey: K('a') }], summary: null, observerIndex: ctx.MyMeshObservers.index(null) }, odeps);
  assert.strictEqual(noObs.observersAvailable, false);
});

test('buildModel: the signature ignores the observer score (cards are not rebuilt when it lands)', () => {
  const input = {
    myNodes: [{ pubkey: K('a') }], summary: { nodes: [node(K('a'), 'repeater', 1000)] },
    observerIndex: ctx.MyMeshObservers.index({ observers: [{ id: K('a').toUpperCase(), name: 'o', last_seen: iso(1000) }] }),
    linkFor: () => null, scores: null,
  };
  const a = O.buildModel(input, odeps);
  const b = O.buildModel(Object.assign({}, input, { scores: new Map([[K('a').toUpperCase(), { score: 10 }]]) }), odeps);
  assert.strictEqual(a.cards[0].sig, b.cards[0].sig);
  // (buildModel reads the real clock, so only the score rule is compared.)
  const score = m => m.attention.owned.filter(i => i.rule === 'score').length;
  eq([score(a), score(b)], [0, 1], 'the score reaches the attention list');
});

test('review N1: strip counts a loadError entry as failed, never as unknown or healthy', () => {
  const ok = entry(node(K('1'), 'repeater', 1000));
  const notSent = Object.assign(entry({ key: K('2'), found: false }), { loadError: 'invalid' });
  const failedLoad = Object.assign(entry(node(K('3'), 'repeater', 1000)), { loadError: 'failed' });
  const s = A.strip([ok, notSent, failedLoad]);
  eq([s.total, s.healthy, s.failed, s.unknown], [3, 1, 2, 0]);
  eq(A.strip([Object.assign(entry({ key: K('4'), found: false }), { loadError: 'over' })]).failed, 1);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
