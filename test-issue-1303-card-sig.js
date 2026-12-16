/* Unit tests for the #1303 M2 review round (PR #1332), on the real
 * public/my-mesh-overview.js and my-mesh-attention.js:
 *
 *   F1  cardSig: two consecutive REAL summaries of the same nodes give the
 *       same signature (the server rebuilds every window bound from its own
 *       clock, so the raw entries always differ), while a change the card
 *       shows (a count, a status crossing, a time text) changes it.
 *   F2  requestKeys: keys the server would refuse (not 64 hex: 400; past
 *       accounts.maxMyNodes: 413) are left out of the POST; buildModel draws
 *       them as their own failed cards; the strip says "could not load".
 *   F5  snrRows: heard.directReceptions keeps "· N receptions" past the
 *       summary's top 5 direct observers.
 *
 * test-fixtures/my-mesh-summary-pair-1303.json holds two answers of a local
 * Go server on the CI-prepared e2e-fixture.db, 3 s apart.
 *
 * Run: node test-issue-1303-card-sig.js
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
const O = ctx.MyMeshOverview;
const A = ctx.MyMeshAttention;
const eq = (a, b, m) => assert.deepStrictEqual(JSON.parse(JSON.stringify(a)), b, m);

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

const PAIR = JSON.parse(fs.readFileSync(path.join(__dirname, 'test-fixtures', 'my-mesh-summary-pair-1303.json'), 'utf8'));

// app.js timeAgo, relative to a pinned clock (the real one reads Date.now).
function timeAgoAt(now) {
  return (iso) => {
    const ms = new Date(iso).getTime();
    if (!iso || !isFinite(ms)) return '—';
    const s = Math.floor((now - ms) / 1000), abs = Math.abs(s);
    const [v, u] = abs < 60 ? [abs, 's'] : abs < 3600 ? [Math.floor(abs / 60), 'm'] : abs < 86400 ? [Math.floor(abs / 3600), 'h'] : [Math.floor(abs / 86400), 'd'];
    return s < 0 ? 'in ' + v + u : v + u + ' ago';
  };
}
function depsAt(now) {
  return {
    attention: A, activity: ctx.MyMeshActivity, observers: ctx.MyMeshObservers, recommended: ctx.RecommendedAdverts,
    truncate: (s, n) => String(s).slice(0, n) + '…', timeAgo: timeAgoAt(now),
  };
}
// One render of the summary as home.js builds it, at the summary's own time.
function modelOf(summary, nowMs, more) {
  const now = nowMs == null ? Date.parse(summary.generatedAt) : nowMs;
  return O.buildModel(Object.assign({
    myNodes: PAIR.keys.map((k) => ({ pubkey: k, name: '' })), summary,
    observerIndex: ctx.MyMeshObservers.index({ observers: PAIR.observers }), recCfg: null,
    linkFor: () => null, scores: null, nowMs: now,
  }, more || {}), depsAt(now));
}
const clone = (v) => JSON.parse(JSON.stringify(v));

console.log('\n=== #1303 M2 review: card signature, request keys, receptions ===');

test('F1 fixture: two real answers whose raw entries differ in every node (window bounds only)', () => {
  const t = (s) => Date.parse(s.generatedAt);
  assert.ok(t(PAIR.b) - t(PAIR.a) >= 1000, 'the answers are seconds apart');
  eq(PAIR.a.nodes.map((n) => n.key), PAIR.keys);
  PAIR.a.nodes.forEach((n, i) => {
    assert.notStrictEqual(JSON.stringify(n), JSON.stringify(PAIR.b.nodes[i]), n.key.slice(0, 8) + ': raw entries equal, the fixture lost its point');
    assert.strictEqual(n.activity24h.windowEnd, PAIR.a.generatedAt, 'the window ends at the server clock');
  });
  assert.ok(PAIR.observers.length >= 1, 'one of the keys is an observer');
});

test('F1: an unchanged node keeps its signature across the two real answers (every card reused)', () => {
  const a = modelOf(PAIR.a), b = modelOf(PAIR.b);
  eq(a.cards.map((c) => c.model.found), PAIR.keys.map(() => true), 'every key is found');
  assert.ok(a.cards.some((c) => c.model.observer), 'the observer card is in the comparison');
  a.cards.forEach((c, i) => assert.strictEqual(b.cards[i].sig, c.sig, c.key.slice(0, 8) + ' would be rebuilt'));
});

test('F1: a changed hourly count changes that node\'s signature only', () => {
  const b = clone(PAIR.b);
  b.nodes[2].activity24h.buckets[23].count += 1;
  const sa = modelOf(PAIR.a).cards.map((c) => c.sig), sb = modelOf(b).cards.map((c) => c.sig);
  eq(sa.map((s, i) => s === sb[i]), [true, true, false, true, true, true]);
});

test('F1 (stale reuse): a node that crosses its silent threshold gets a new signature, as the strip counts it', () => {
  const a = modelOf(PAIR.a);
  const later = Date.parse(PAIR.a.generatedAt) + 30 * 86400e3; // every node silent by now
  const b = modelOf(PAIR.a, later);
  a.entries.forEach((e, i) => {
    const card = b.cards[i].model.ev.status, strip = b.entries[i].status;
    assert.strictEqual(card, strip, 'card and strip agree');
    if (e.status !== strip) assert.notStrictEqual(b.cards[i].sig, a.cards[i].sig, e.key.slice(0, 8) + ' kept a stale status');
  });
  assert.ok(a.entries.some((e, i) => e.status !== b.entries[i].status), 'some status crossed');
  eq(A.stripParts(A.strip(b.entries)), ['0 of 6 active', '0 degraded', '6 silent']);
});

test('F1 (stale reuse): the status alone changes the signature, even when no time text changes', () => {
  const t0 = Date.parse(PAIR.a.generatedAt);
  const fixedText = (now) => Object.assign(depsAt(now), { timeAgo: () => 'a while ago' });
  const input = (now) => ({
    myNodes: PAIR.keys.map((k) => ({ pubkey: k, name: '' })), summary: PAIR.a,
    observerIndex: null, recCfg: null, linkFor: () => null, scores: null, nowMs: now,
  });
  const a = O.buildModel(input(t0), fixedText(t0));
  const later = t0 + 30 * 86400e3;
  const b = O.buildModel(input(later), fixedText(later));
  let crossed = 0;
  a.cards.forEach((c, i) => {
    if (c.model.ev.status === b.cards[i].model.ev.status) return;
    crossed++;
    assert.notStrictEqual(b.cards[i].sig, c.sig, c.key.slice(0, 8) + ': status changed, sig did not');
  });
  assert.ok(crossed > 0, 'a status crossed');
});

test('F1: a time text that ticks over ("14m ago" → "15m ago") rebuilds the card', () => {
  const t0 = Date.parse(PAIR.a.generatedAt);
  const a = modelOf(PAIR.a, t0), b = modelOf(PAIR.a, t0 + 60e3), c = modelOf(PAIR.a, t0 + 1e3);
  assert.notStrictEqual(a.cards[0].sig, b.cards[0].sig, 'a minute later');
  assert.strictEqual(a.cards[0].sig, c.cards[0].sig, 'a second later, nothing the card shows changed');
});

test('F1: the window hour caps how old a reused card\'s bounds can be', () => {
  const b = clone(PAIR.b);
  const shift = (iso) => new Date(Date.parse(iso) + 3600e3).toISOString();
  b.nodes.forEach((n) => { n.activity24h.windowEnd = shift(n.activity24h.windowEnd); });
  const t = Date.parse(PAIR.b.generatedAt);
  assert.notStrictEqual(modelOf(b, t).cards[0].sig, modelOf(PAIR.b, t).cards[0].sig);
});

test('F2 requestKeys: invalid keys and keys past the limit are left out, in My nodes order', () => {
  const K = (c) => c.repeat(64);
  const r = O.requestKeys([{ pubkey: K('A') }, { pubkey: 'kpabap' }, { pubkey: K('a') }, { pubkey: K('b') }, { pubkey: K('c') }, { pubkey: K('g') }, { pubkey: '' }, null], 2);
  eq(r.keys, [K('a'), K('b')], 'lower case, each once, at most 2');
  eq([...r.skipped], [['kpabap', 'invalid'], [K('c'), 'over'], [K('g'), 'invalid'], ['', 'invalid']]);
  eq(O.requestKeys([{ pubkey: K('d') }], 0).keys, [K('d')], 'no limit known: nothing capped here');
  eq(O.requestKeys(null, 5), { keys: [], skipped: {} });
});

test('F2 buildModel: skipped keys are their own failed cards; the others load; the strip says "could not load"', () => {
  const K = (c) => c.repeat(64);
  const keys = PAIR.keys.slice(0, 2);
  const myNodes = [{ pubkey: keys[0] }, { pubkey: 'kpabap', name: 'Odd' }, { pubkey: keys[1] }, { pubkey: K('e') }];
  const req = O.requestKeys(myNodes, 3);
  eq(req.keys, [keys[0], keys[1], K('e')]);
  const req2 = O.requestKeys(myNodes, 2);
  eq(req2.keys, keys);
  const now = Date.parse(PAIR.a.generatedAt);
  const summary = { nodes: PAIR.a.nodes.filter((n) => keys.includes(n.key)) };
  const m = O.buildModel({ myNodes, summary, observerIndex: null, linkFor: () => null, nowMs: now, skipped: req2.skipped, keyLimit: 2 }, depsAt(now));
  eq(m.cards.map((c) => [c.model.found, c.model.failed, c.model.loadError]),
    [[true, false, ''], [false, true, 'invalid'], [true, false, ''], [false, true, 'over']]);
  eq(m.entries.map((e) => e.loadError || ''), ['', 'invalid', '', 'over']);
  const strip = A.strip(m.entries);
  eq([strip.total, strip.failed, strip.unknown], [4, 2, 0]);
  assert.ok(A.stripParts(strip).includes('2 could not load'), A.stripParts(strip).join(' · '));
  assert.ok(!A.stripParts(strip).some((p) => /not heard yet/.test(p)));
  // A whole-request failure: every node "could not load", none "not heard yet".
  const all = O.buildModel({ myNodes, summary: null, observerIndex: null, linkFor: () => null, nowMs: now }, depsAt(now));
  eq(A.stripParts(A.strip(all.entries)), ['0 of 4 active', '0 degraded', '0 silent', '4 could not load']);
  // The failed card's signature differs by reason, so a key that later
  // loads (or fails for another reason) is redrawn.
  assert.notStrictEqual(m.cards[1].sig, all.cards[1].sig);
});

test('F2: a key the server does not know (found:false) is still "not heard yet", not a failure', () => {
  const now = Date.parse(PAIR.a.generatedAt);
  const k = 'e'.repeat(64);
  const m = O.buildModel({ myNodes: [{ pubkey: k }], summary: { nodes: [{ key: k, found: false }] }, linkFor: () => null, nowMs: now }, depsAt(now));
  eq(A.stripParts(A.strip(m.entries)), ['0 of 1 active', '0 degraded', '0 silent', '1 not heard yet']);
});

test('F5 snrRows: directReceptions gives the reception count past the top 5', () => {
  const top = [1, 2, 3, 4, 5].map((i) => ({ id: 'O' + i, name: 'o', snr: 1, count: 10 - i }));
  const heard = { directCount: 7, relayCount: 0, directReceptions: 49, top };
  const direct = O.directRows(heard);
  const snr = ctx.MyMeshActivity.snr({ avgSnr: 3 }, O.snrRows(heard, direct));
  assert.strictEqual(snr.label, 'Direct SNR · 49 receptions');
  // An older server without the field: no count (never an undercount).
  const old = Object.assign({}, heard, { directReceptions: undefined });
  assert.strictEqual(ctx.MyMeshActivity.snr({ avgSnr: 3 }, O.snrRows(old, O.directRows(old))).label, 'Direct SNR');
  // No direct observer: no SNR, whatever the total says.
  const none = { directCount: 0, directReceptions: 5, top: [] };
  assert.strictEqual(ctx.MyMeshActivity.snr({ avgSnr: 3 }, O.snrRows(none, [])).available, false);
  assert.strictEqual(ctx.MyMeshActivity.snr({ avgSnr: 3 }, O.snrRows({ directReceptions: '9', top }, direct)).label, 'Direct SNR', 'a string is not a count');
});

test('review N3: a My nodes key with surrounding whitespace is trimmed, sent and loads', () => {
  const key = PAIR.keys[0];
  const padded = '  ' + key.toUpperCase() + ' \t';
  const r = O.requestKeys([{ pubkey: padded }, { pubkey: ' ' + key }], 5);
  eq(r.keys, [key], 'trimmed, lower case, once');
  eq([...r.skipped], []);
  const now = Date.parse(PAIR.a.generatedAt);
  const summary = { nodes: PAIR.a.nodes.filter((n) => n.key === key) };
  const m = O.buildModel({ myNodes: [{ pubkey: padded }], summary, observerIndex: null, linkFor: () => null, nowMs: now, skipped: r.skipped }, depsAt(now));
  eq(m.cards.map((c) => [c.key, c.model.found, c.model.failed, c.model.loadError]), [[key.toUpperCase(), true, false, '']]);
  eq(m.entries.map((e) => [e.key, e.loadError || '']), [[key.toUpperCase(), '']]);
  eq([A.strip(m.entries).failed, A.strip(m.entries).unknown], [0, 0]);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
