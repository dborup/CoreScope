/* Unit tests for #1303 M6 (AGENTS rule 8): the My Mesh values that move
 * into the customizer, and the modules that read them.
 *
 * The real public files run in a vm sandbox; nothing is copied:
 *   1. public/my-mesh-settings.js (MyMeshSettings.SETTINGS): keys,
 *      defaults, bounds, valid(), resolve(), current() before and after
 *      the customizer's pipeline, the List columns per trend window;
 *   2. public/my-mesh-attention.js: the clock-skew floor and the observer
 *      score floor, each at its boundary; no floor given is the built-in;
 *   3. public/my-mesh-view-state.js: a customized default view and map
 *      panel; the URL names only what differs from the viewer's default
 *      (map=0 closes an open-by-default panel), and the round trip;
 *   4. public/my-mesh-overview.js buildModel: input.floors reaches the
 *      attention list, the cards are unchanged by it;
 *   5. public/my-mesh-list.js: the hidden trend columns are a class on the
 *      table (no row rebuilt);
 *   6. public/my-mesh-map.js: a close inside a zoom transition (a
 *      customizer change can close the panel at any time) is safe.
 *
 * Run: node test-issue-1303-m6-settings.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function load(extra) {
  const ctx = {
    console, Date, URLSearchParams, fetch: async () => ({ json: async () => ({}) }),
    document: { readyState: 'complete', createElement: () => ({}), head: { appendChild() {} }, getElementById: () => null, addEventListener() {} },
  };
  ctx.window = ctx;
  if (extra) extra(ctx);
  vm.createContext(ctx);
  for (const f of ['url-state.js', 'roles.js', 'heard-by.js', 'my-mesh-observers.js', 'recommended-adverts.js', 'my-mesh-activity.js',
    'my-mesh-settings.js', 'my-mesh-attention.js', 'my-mesh-view-state.js', 'my-mesh-overview.js', 'my-mesh-list.js', 'my-mesh-map.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), ctx, { filename: f });
  }
  return ctx;
}
const ctx = load();
const S = ctx.MyMeshSettings;
const R = S && S.SETTINGS;
const A = ctx.MyMeshAttention;
const V = ctx.MyMeshViewState;
const O = ctx.MyMeshOverview;

// Both sides plain: values (and R.DEFAULTS) come from the vm realm.
const plain = (v) => JSON.parse(JSON.stringify(v === undefined ? null : v));
const eq = (a, b, m) => assert.deepStrictEqual(plain(a), plain(b), m);

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

const NOW = Date.parse('2026-12-15T12:00:00Z');
const K = (c) => c.repeat(64);
const iso = (agoMs) => new Date(NOW - agoMs).toISOString();
function node(key, role, agoMs, more) {
  const at = agoMs == null ? null : iso(agoMs);
  return Object.assign({ key, found: true, name: 'N-' + key.slice(0, 4), role, hasPosition: true,
    stats: { lastHeard: at, lastAdvert: at }, clockSkew: null }, more || {});
}
const entry = (s, extras) => A.entryOf(s, extras, { nowMs: NOW });

console.log('\n=== #1303 M6: my-mesh-settings.js and its readers ===');

// ── 1. The rule ─────────────────────────────────────────────────────────────

test('SETTINGS: five keys; the defaults are today\'s behaviour (M2–M5)', () => {
  assert.ok(R, 'MyMeshSettings.SETTINGS is missing');
  eq(R.KEYS, ['defaultView', 'mapOpen', 'trends', 'skewFloor', 'scoreFloor']);
  eq(R.DEFAULTS, { defaultView: 'overview', mapOpen: false, trends: 'both', skewFloor: 'warning', scoreFloor: 60 });
  eq(R.VIEWS, ['overview', 'list']);
  eq(R.TRENDS, ['both', '24h', '7d']);
  eq(R.SKEW_FLOORS, ['warning', 'critical', 'absurd']);
  eq(R.LIMITS.scoreFloor, [0, 100]);
  // One built-in each: the rule's defaults are what the readers fall back to.
  assert.strictEqual(R.DEFAULTS.scoreFloor, A.SCORE_FLOOR, 'two score floors');
  assert.strictEqual(R.DEFAULTS.defaultView, V.DEFAULTS.view, 'two default views');
  assert.strictEqual(R.DEFAULTS.mapOpen, V.DEFAULTS.map, 'two map defaults');
  ['defaultView', 'trends', 'skewFloor'].forEach((k) => assert.ok(R.LABELS[k], 'labels for ' + k));
});

test('valid: enums exactly, mapOpen a boolean, scoreFloor a whole number 0–100', () => {
  const ok = (k, v) => R.valid(k, v);
  assert.ok(ok('defaultView', 'list') && ok('defaultView', 'overview'));
  assert.ok(!ok('defaultView', 'LIST') && !ok('defaultView', 'grid') && !ok('defaultView', null));
  assert.ok(ok('mapOpen', true) && ok('mapOpen', false));
  assert.ok(!ok('mapOpen', 'true') && !ok('mapOpen', 1) && !ok('mapOpen', null));
  ['both', '24h', '7d'].forEach((v) => assert.ok(ok('trends', v), v));
  assert.ok(!ok('trends', '30d') && !ok('trends', ''));
  ['warning', 'critical', 'absurd'].forEach((v) => assert.ok(ok('skewFloor', v), v));
  assert.ok(!ok('skewFloor', 'bimodal_clock') && !ok('skewFloor', 'no_clock') && !ok('skewFloor', 'ok'));
  [0, 1, 60, 99, 100].forEach((v) => assert.ok(ok('scoreFloor', v), String(v)));
  [-1, 101, 59.5, '60', NaN, Infinity, null, true].forEach((v) => assert.ok(!ok('scoreFloor', v), String(v)));
  assert.ok(!ok('nope', 1), 'an unknown key');
});

test('resolve: a section over the defaults, a bad or unknown value ignored', () => {
  eq(R.resolve(null), R.DEFAULTS);
  eq(R.resolve({ defaultView: 'list', scoreFloor: 75, trends: 'nope', other: 1 }),
    { defaultView: 'list', mapOpen: false, trends: 'both', skewFloor: 'warning', scoreFloor: 75 });
  eq(R.resolve('list'), R.DEFAULTS, 'a non-object section');
});

test('current(cfg, stored): SITE_CONFIG wins; before the customizer\'s first run the stored overrides count', () => {
  // A cold Home can render before /api/config/theme lands and the pipeline
  // fills SITE_CONFIG; the viewer's stored values must already apply.
  eq(S.current({}, { defaultView: 'list' }).defaultView, 'list', 'stored, pipeline not run');
  eq(S.current({ myMesh: { defaultView: 'list' } }, null).defaultView, 'list');
  eq(S.current({ myMesh: { scoreFloor: 40 } }, { scoreFloor: 70 }).scoreFloor, 40, 'the effective config wins');
  eq(S.current(null, null), R.DEFAULTS);
  eq(S.current(undefined, { mapOpen: 'yes' }).mapOpen, false, 'a bad stored value is ignored');
});

test('viewDefaults, floors, hiddenColumns: what each reader takes', () => {
  const s = R.resolve({ defaultView: 'list', mapOpen: true, trends: '24h', skewFloor: 'critical', scoreFloor: 30 });
  eq(S.viewDefaults(s), { view: 'list', map: true });
  eq(S.floors(s), { skewFloor: 'critical', scoreFloor: 30 });
  eq(S.hiddenColumns('both'), []);
  eq(S.hiddenColumns('24h'), ['d7', 'snr'], 'the SNR trend is the 7 daily means');
  eq(S.hiddenColumns('7d'), ['h24']);
  eq(S.hiddenColumns('bogus'), []);
  // Every hidden id is a real List column.
  const ids = ctx.MyMeshList.COLUMNS.map((c) => c.id);
  ['24h', '7d'].forEach((t) => S.hiddenColumns(t).forEach((id) => assert.ok(ids.indexOf(id) >= 0, id)));
});

test('signature: equal settings give an equal string (Home re-renders only on a change)', () => {
  assert.strictEqual(S.signature(R.resolve({})), S.signature(R.resolve({ trends: 'x' })));
  assert.notStrictEqual(S.signature(R.resolve({})), S.signature(R.resolve({ scoreFloor: 61 })));
});

// ── 2. Attention floors ─────────────────────────────────────────────────────

test('changes(before, after): only a floor change asks for a rebuild (PR #1349 N2)', () => {
  const base = R.resolve({});
  eq(S.changes(base, R.resolve({})), { floors: false, trends: false, view: false }, 'nothing changed');
  eq(S.changes(base, R.resolve({ scoreFloor: 61 })), { floors: true, trends: false, view: false }, 'score floor');
  eq(S.changes(base, R.resolve({ skewFloor: 'critical' })), { floors: true, trends: false, view: false }, 'clock floor');
  eq(S.changes(base, R.resolve({ trends: '24h' })), { floors: false, trends: true, view: false }, 'trend-only');
  eq(S.changes(base, R.resolve({ defaultView: 'list' })), { floors: false, trends: false, view: true }, 'view-only');
  eq(S.changes(base, R.resolve({ mapOpen: true })), { floors: false, trends: false, view: true }, 'map-only');
  eq(S.changes(null, base), { floors: true, trends: true, view: true }, 'no previous settings: everything');
});

test('score floor: at the floor no item, just under it one; 0 turns the rule off; the detail names the floor', () => {
  const rules = (score, floors) => A.itemsOf(entry(node(K('g'), 'repeater', 1000), { score }), floors).map((i) => i.rule);
  eq(rules(59, undefined), ['score'], 'no floors: the built-in 60');
  eq(rules(60, undefined), []);
  eq(rules(74, { scoreFloor: 75 }), ['score']);
  eq(rules(75, { scoreFloor: 75 }), []);
  eq(rules(0, { scoreFloor: 0 }), [], 'floor 0: no score is below it');
  eq(rules(59, { scoreFloor: 'garbage' }), ['score'], 'a bad floor is the built-in');
  const it = A.itemsOf(entry(node(K('g'), 'repeater', 1000), { score: 70 }), { scoreFloor: 80 })[0];
  assert.ok(/below 80 %/.test(it.detail), it.detail);
});

test('clock floor: warning lists all four; critical drops warning and bimodal; absurd keeps only absurd', () => {
  const sevs = ['warning', 'bimodal_clock', 'critical', 'absurd', 'no_clock', 'ok'];
  const listed = (floor) => sevs.filter((s) =>
    A.itemsOf(entry(node(K('e'), 'repeater', 1000, { clockSkew: { severity: s, skewSec: 400 } })), floor && { skewFloor: floor })
      .some((i) => i.rule === 'clock'));
  eq(listed(undefined), ['warning', 'bimodal_clock', 'critical', 'absurd']);
  eq(listed('warning'), ['warning', 'bimodal_clock', 'critical', 'absurd']);
  eq(listed('critical'), ['critical', 'absurd']);
  eq(listed('absurd'), ['absurd']);
  eq(listed('nonsense'), ['warning', 'bimodal_clock', 'critical', 'absurd'], 'a bad floor is the built-in');
  // The item's severity does not change with the floor.
  const it = A.itemsOf(entry(node(K('e'), 'repeater', 1000, { clockSkew: { severity: 'critical' } })), { skewFloor: 'critical' })[0];
  assert.strictEqual(it.severity, 'high');
});

test('build(entries, floors): the floors reach every entry, owned and watched', () => {
  const es = [
    Object.assign(entry(node(K('a'), 'repeater', 1000, { clockSkew: { severity: 'warning' } }), { score: 65, link: { tier: 'verified' } })),
    entry(node(K('b'), 'repeater', 1000), { score: 65 }),
  ];
  const n = (att) => att.owned.length + att.watched.length;
  eq(n(A.build(es)), 1, 'built-in: only the warning clock');
  eq(n(A.build(es, { scoreFloor: 70 })), 3, 'both scores under 70');
  eq(n(A.build(es, { scoreFloor: 70, skewFloor: 'critical' })), 2);
  eq(A.build(es, { scoreFloor: 70 }).watched.map((i) => i.rule), ['score']);
});

// ── 3. View-state defaults ──────────────────────────────────────────────────

const P = (hash) => ctx.URLState.parseHash(hash).params;
test('parse with defaults: an omitted key is the viewer\'s default; the URL still wins', () => {
  const defs = { view: 'list', map: true };
  eq([V.parse(P('#/home'), null, defs).view, V.parse(P('#/home'), null, defs).map], ['list', true]);
  eq([V.parse(P('#/home?view=overview&map=0'), null, defs).view, V.parse(P('#/home?view=overview&map=0'), null, defs).map], ['overview', false]);
  eq(V.parse(P('#/home?map=1'), null, null).map, true);
  eq(V.parse(P('#/home?map=0'), null, null).map, false);
  eq(V.parse(P('#/home?map=2'), null, defs).map, true, 'an unknown map value is the default');
  eq(V.parse(P('#/home?view=grid'), null, defs).view, 'list', 'an unknown view is the default');
  eq(V.parse(P('#/home'), null, { view: 'bogus', map: 'yes' }).view, 'overview', 'bad defaults are the built-ins');
  eq(V.parse(P('#/home'), null, { view: 'bogus', map: 'yes' }).map, false);
});

test('toParams with defaults: only what differs from the viewer\'s default is written', () => {
  const defs = { view: 'list', map: true };
  const t = (st, d) => { const p = V.toParams(Object.assign({ sort: 'attention', node: '', watched: false }, st), d); return [p.view, p.map]; };
  eq(t({ view: 'list', map: true }, defs), ['', '']);
  eq(t({ view: 'overview', map: false }, defs), ['overview', '0']);
  eq(t({ view: 'overview', map: false }, undefined), ['', ''], 'built-in defaults: M2–M5 URLs unchanged');
  eq(t({ view: 'list', map: true }, undefined), ['list', '1']);
});

test('round trip with defaults, postnr kept', () => {
  const defs = { view: 'list', map: true };
  const h = V.hashWith('#/home?postnr=8000', { view: 'overview', map: false, sort: 'name', node: '', watched: true }, defs);
  const back = V.fromHash(h, null, defs);
  eq([back.view, back.map, back.sort, back.watched], ['overview', false, 'name', true]);
  assert.ok(/postnr=8000/.test(h), h);
  eq(V.hashWith('#/home', { view: 'list', map: true, sort: 'attention', node: '', watched: false }, defs), '#/home');
});

// ── 4. buildModel ───────────────────────────────────────────────────────────

const odeps = {
  attention: A, activity: ctx.MyMeshActivity, observers: ctx.MyMeshObservers, recommended: ctx.RecommendedAdverts,
  truncate: (s, n) => String(s).slice(0, n) + '…', timeAgo: (x) => (x ? String(x) : '—'),
};
test('buildModel: input.floors reaches the attention list; the cards\' signatures do not change', () => {
  const input = {
    myNodes: [{ pubkey: K('a') }],
    summary: { nodes: [node(K('a'), 'repeater', 1000, { clockSkew: { severity: 'warning' } })] },
    observerIndex: ctx.MyMeshObservers.index({ observers: [] }), linkFor: () => null, scores: null,
  };
  const a = O.buildModel(input, odeps);
  const b = O.buildModel(Object.assign({}, input, { floors: { skewFloor: 'critical' } }), odeps);
  eq([a.attention.owned.length, b.attention.owned.length], [1, 0]);
  assert.strictEqual(a.cards[0].sig, b.cards[0].sig, 'a floor change rebuilt a card');
});

// ── 5. List columns ─────────────────────────────────────────────────────────

test('list: hidden trend columns are classes on the table, set on create and by setHidden', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public/my-mesh-list.js'), 'utf8');
  assert.ok(/setHidden/.test(src), 'no setHidden in my-mesh-list.js');
  const css = fs.readFileSync(path.join(__dirname, 'public/home.css'), 'utf8');
  ['h24', 'd7', 'snr'].forEach((id) => assert.ok(new RegExp('\\.mm-list\\.mm-hide-' + id + ' \\.mm-col-' + id).test(css), 'home.css hides ' + id));
});

// ── 6. The map panel closes safely mid-zoom ─────────────────────────────────

test('map panel: a close during a zoom transition clears _animatingZoom before map.remove() (Leaflet 1.9.4)', () => {
  // M6 closes the panel from a customizer change (or Reset All), which can
  // land inside a zoom's 250 ms transition. Leaflet ends that transition
  // from a setTimeout remove() does not cancel; it then reads the removed
  // pane ("_leaflet_pos"), unless _animatingZoom is false (map.js #4404).
  function node(tag) {
    return { tagName: tag, children: [], attrs: {}, style: {}, hidden: false, textContent: '',
      setAttribute(n, v) { this.attrs[n] = v; }, appendChild(c) { this.children.push(c); return c; },
      append(...c) { this.children.push(...c); }, replaceChildren(...c) { this.children = c; },
      addEventListener() {} };
  }
  const doc = { createElement: node, createElementNS: (_ns, t) => node(t), createTextNode: (t) => ({ t }), documentElement: { getAttribute: () => '' } };
  const log = [];
  const fakeMap = {
    _animatingZoom: false,
    remove() { log.push('remove:' + this._animatingZoom); },
    setView() { return this; }, removeLayer() {},
  };
  const L = { map: () => fakeMap, featureGroup: () => ({ addTo() { return this; }, clearLayers() {} }) };
  const panel = ctx.MyMeshMap.create({ doc, host: node('div'), open: false, deps: { L, applyTiles: () => null } });
  panel.setOpen(true);
  fakeMap._animatingZoom = true; // a zoom is in its transition
  panel.setOpen(false);
  eq(log, ['remove:false']);
  panel.setOpen(true);
  fakeMap._animatingZoom = true;
  panel.destroy();
  eq(log, ['remove:false', 'remove:false'], 'destroy() takes the same path');
});

test('index.html: my-mesh-settings.js loads before app.js (the customizer validates with it at boot)', () => {
  const html = fs.readFileSync(path.join(__dirname, 'public/index.html'), 'utf8');
  const s = html.indexOf('my-mesh-settings.js'), app = html.indexOf('src="app.js');
  assert.ok(s > 0 && app > 0 && s < app, 'order');
  assert.ok(html.indexOf('customize-v2.js') < s, 'after customize-v2.js like the other rules');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
