/**
 * "Important Links" map overlay (issue #672 / D, ported from upstream
 * Kpa-clawbot/CoreScope PR #1771) — a public, B-weighted top-routes layer in
 * public/map.js. It joins the loaded nodes (coords + the #672 usefulness/
 * bridge/redundancy/traffic scores from /api/nodes) with the public
 * neighbor-graph edges, ranks edges by a chosen axis, and draws the top-N
 * weighted polylines so geographic chokepoints stand out.
 *
 * Three layers of coverage, all executing the REAL public/map.js in a vm
 * sandbox (same pattern as test-map-scope-filter.js / test-map-clustering.js)
 * rather than a hand-copied reimplementation:
 *
 *  - structural pins (file-grep) for the DOM wiring that needs Leaflet/DOM
 *    (toggle, rank-by select, slider, load/clear/render handlers);
 *  - BEHAVIORAL tests for the pure ranking core computeTopRouteEdges against
 *    fixtures, asserting on importance, ordering, top-N and skips;
 *  - RACE-CONDITION regression tests for loadTopRoutes's generation-guard
 *    fix (review round after the initial #1771 port), using controlled/
 *    deferred Promises to drive exact interleavings: toggle-off before
 *    resolve, two overlapping requests resolving out of order, an old
 *    request failing after a newer one already succeeded, and destroy()
 *    firing while a request is in flight.
 */
'use strict';

const vm = require('vm');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}
async function testAsync(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

const src = fs.readFileSync(path.join(__dirname, 'public', 'map.js'), 'utf8');

console.log('\n=== overlay wiring (structural — needs Leaflet/DOM) ===');
test('controls template has the #mcTopRoutes toggle', () => {
  assert.ok(/<input type="checkbox" id="mcTopRoutes">/.test(src));
});
['usefulness', 'bridge', 'redundancy', 'traffic', 'affinity'].forEach(ax => {
  test('rank-by select offers "' + ax + '"', () => {
    assert.ok(new RegExp('value="' + ax + '"').test(src));
  });
});
test('top-N slider present', () => {
  assert.ok(/id="mcTopRoutesN"/.test(src) && /type="range"/.test(src));
});
test('loadTopRoutes fetches the public neighbor-graph endpoint', () => {
  assert.ok(/function loadTopRoutes[\s\S]{0,600}\/analytics\/neighbor-graph/.test(src));
});
test('toggle wires loadTopRoutes on check', () => {
  assert.ok(/if \(e\.target\.checked\) \{\s*loadTopRoutes\(\);\s*\} else \{/.test(src));
});
test('toggle-off invalidates in-flight requests before clearing (race fix)', () => {
  assert.ok(/invalidateTopRoutesRequests\(\);\s*clearTopRoutes\(\);/.test(src));
});
test('renderTopRoutes builds a dedicated layer group', () => {
  assert.ok(/renderTopRoutes\(\)/.test(src) && /topRoutesLayer = L\.layerGroup\(\)/.test(src));
});
test('a generation counter guards loadTopRoutes against stale responses', () => {
  assert.ok(/topRoutesGeneration\+\+/.test(src));
});
// #1886: the hidden Affinity Debug overlay is removed (its ideas live in
// Important Links); the server's /api/debug/affinity and the node page's
// debug card stay.
test('#1886: the hidden affinity overlay is gone from map.js', () => {
  const left = ['mcAffinityDebug', 'initAffinityDebug', 'clearAffinityOverlay', 'loadAffinityDebugOverlay',
    'renderAffinityOverlay', 'affinityLayer', 'affinityData', '/api/debug/affinity', 'meshcore-affinity-debug',
    'debugAffinity', 'affinity-unresolved'].filter(t => src.includes(t));
  assert.deepStrictEqual(left, [], 'still in public/map.js: ' + left.join(', '));
});

test('#1886: the map redraws Important Links on moveend (debounced), and holds it for an open link popup', () => {
  assert.ok(/map\.on\('moveend', onTopRoutesMapMove\)/.test(src), 'moveend → onTopRoutesMapMove');
  assert.ok(/map\.on\('popupopen popupclose', onTopRoutesPopup\)/.test(src), 'popupopen/close → onTopRoutesPopup');
  assert.ok(!/map\.on\('move'/.test(src) && !/map\.on\('[^']*\bmove\b/.test(src.replace(/movestart|moveend/g, '')), 'nothing runs on every move event');
});

test('#1886: "Colour by" offers Importance (pressed by default) and How often, under the slider', () => {
  const opts = src.slice(src.indexOf('id="mcTopRoutesOpts"'), src.indexOf('</fieldset>', src.indexOf('id="mcTopRoutesOpts"')));
  assert.ok(opts.indexOf('id="mcTopRoutesN"') < opts.indexOf('id="mcTopRoutesColour"'), 'the choice is under the slider');
  assert.ok(/data-colour="importance"[^>]*>Importance</.test(opts), 'an Importance button');
  assert.ok(/data-colour="often"[^>]*>How often</.test(opts), 'a How often button');
  assert.ok(/id="mcTopRoutesLegend"[^>]*hidden/.test(opts), 'the legend starts hidden');
});
test('#1886: the words say how often, never how certain', () => {
  const ui = src.slice(src.indexOf('// ─── Important Links'), src.indexOf('// ─── End Important Links'));
  assert.ok(!/certain|confiden/i.test(ui.replace(/\/\/.*$/gm, '')), 'a word of certainty in the Important Links UI');
});
test('#1886: the choice is in the URL hash (links=) through URLState, and saved like the other choices', () => {
  assert.ok(/updateHashParams\(\{ links: /.test(src), 'links= written with URLState.updateHashParams');
  assert.ok(/urlParams\.get\('links'\)/.test(src), 'a link with links= is read on load');
  assert.ok(/localStorage\.setItem\('meshcore-top-routes-colour'/.test(src), 'the choice is saved');
});

// --- sandbox: load the REAL map.js (and roles.js, its usual companion) in a vm ---
function makeLeafletShim() {
  const L = {};
  L.point = (x, y) => ({ x, y });
  L.latLng = (a, b) => ({ lat: a, lng: b });
  L.divIcon = (opts) => ({ _isDivIcon: true, options: opts });
  L.layerGroup = () => {
    const layers = [];
    return {
      _isLayerGroup: true,
      _layers: layers,
      addLayer(l) { layers.push(l); return this; },
      removeLayer() { return this; },
      clearLayers() { layers.length = 0; return this; },
      eachLayer(fn) { layers.forEach(fn); },
      addTo() { return this; },
      hasLayer(l) { return layers.includes(l); },
    };
  };
  L.polyline = (points, opts) => ({ _isPolyline: true, points, options: opts || {}, bindPopup(html) { this._popup = html; return this; }, addTo() { return this; } });
  L.marker = (latlng, opts) => ({ _isMarker: true, _latlng: latlng, options: opts || {}, getLatLng() { return this._latlng; }, bindPopup() { return this; }, bindTooltip() { return this; } });
  function MarkerClusterGroup(opts) { this.options = opts || {}; }
  MarkerClusterGroup.prototype.addLayer = function () { return this; };
  MarkerClusterGroup.prototype.addLayers = function () { return this; };
  MarkerClusterGroup.prototype.clearLayers = function () { return this; };
  L.MarkerClusterGroup = MarkerClusterGroup;
  L.markerClusterGroup = (opts) => new MarkerClusterGroup(opts);
  return L;
}

// Minimal fake DOM: only the specific elements the Top Routes code queries by
// id. Each is a plain mutable object (checked/value/style/textContent) —
// enough for loadTopRoutes/renderTopRoutes/clearTopRoutes without needing a
// full DOM tree (init()'s markup-building is never invoked by these tests).
function makeFakeElements() {
  const el = (over) => Object.assign({ style: {}, textContent: '', checked: false, value: '' }, over);
  return {
    mcTopRoutes: el({ checked: true }),
    mcTopRoutesRankBy: el({ value: 'usefulness' }),
    mcTopRoutesN: el({ value: '50' }),
    mcTopRoutesHint: el({}),
  };
}

function makeSandbox(apiImpl, elements) {
  const doc = {
    documentElement: { style: {} },
    getElementById(id) { return elements[id] || null; },
    // roles.js's top-level syncBadgeColors() (and other one-off init code
    // that isn't part of what these tests exercise) needs a minimally
    // functional createElement/head/body — same shim shape as
    // test-map-scope-filter.js's sandbox.
    createElement() { return { id: '', textContent: '', innerHTML: '', style: {}, appendChild() {}, addEventListener() {}, setAttribute() {}, classList: { add() {}, remove() {}, toggle() {} } }; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
    head: { appendChild() {} },
    body: { appendChild() {} },
  };
  const ctx = {
    window: {}, document: doc, console, Math, String, Number, JSON, Promise, Error, Date,
    setTimeout, clearTimeout, parseInt, parseFloat, isFinite, isNaN, Array, Object,
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    escapeHtml: (s) => (s == null ? '' : String(s)),
    api: apiImpl,
    CLIENT_TTL: { analyticsRF: 300000 },
    registerPage: () => {}, onWS: () => {}, offWS: () => {},
    localStorage: (() => { const s = {}; return { getItem: k => (k in s ? s[k] : null), setItem: (k, v) => { s[k] = String(v); }, removeItem: k => { delete s[k]; } }; })(),
    fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
    addEventListener() {}, dispatchEvent() {},
    navigator: { userAgent: '' },
    L: makeLeafletShim(),
  };
  ctx.window.L = ctx.L;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', 'roles.js'), 'utf8'), ctx);
  for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
  vm.runInContext(src, ctx);
  for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
  return ctx;
}

// A deferred promise the test resolves/rejects on its own schedule, so
// interleavings (which request resolves first) are deterministic rather than
// timing-dependent.
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// The whole world in view (#1886: renderTopRoutes picks among the links in
// map.getBounds()).
function fakeBounds(v) {
  return { getSouth: () => v.south, getWest: () => v.west, getNorth: () => v.north, getEast: () => v.east };
}
const WORLD = { south: -90, west: -180, north: 90, east: 180 };
const FAKE_MAP = { removeLayer() {}, hasLayer() { return false; }, remove() {}, getBounds: () => fakeBounds(WORLD) };

console.log('\n=== ranking core (behavioral, executes the real computeTopRouteEdges) ===');
{
  const elements = makeFakeElements();
  const ctx = makeSandbox(() => Promise.resolve({ edges: [] }), elements);
  const internals = ctx.window.__meshcoreMapInternals;

  test('exposes computeTopRouteEdges test hook', () => {
    assert.ok(internals, 'window.__meshcoreMapInternals not exposed by map.js');
    assert.ok(typeof internals.computeTopRouteEdges === 'function', 'computeTopRouteEdges not exported');
  });

  const nodes = [
    { public_key: 'AA', lat: 50.0, lon: 7.0, usefulness_score: 0.9, bridge_score: 0.1 },
    { public_key: 'BB', lat: 50.1, lon: 7.1, usefulness_score: 0.8, bridge_score: 0.9 },
    { public_key: 'CC', lat: 50.2, lon: 7.2, usefulness_score: 0.1, bridge_score: 0.1 },
    { public_key: 'DD', lat: null, lon: null, usefulness_score: 0.9 },                  // no GPS
    { public_key: 'FF', lat: 50.4, lon: 7.4, usefulness_score: 0 },                     // zero score
    { public_key: 'GG', lat: 50.5, lon: 7.5, usefulness_score: 0 },                     // zero score
  ];
  const edges = [
    { source: 'AA', target: 'BB', score: 0.5 },
    { source: 'AA', target: 'CC', score: 0.8 },
    { source: 'BB', target: 'CC', score: 0.3 },
    { source: 'AA', target: 'DD', score: 0.9 }, // DD has no GPS → skipped
    { source: 'FF', target: 'GG', score: 0.6 }, // both zero usefulness → skipped on usefulness axis
  ];

  const u = internals.computeTopRouteEdges(edges, nodes, 'usefulness', 50);
  const key = t => t.a + '-' + t.b;
  test('usefulness: top link is AA↔BB, importance = edge.score × mean(endpoint scores)', () => {
    assert.strictEqual(key(u[0]), 'aa-bb');
    assert.ok(Math.abs(u[0].importance - 0.425) < 1e-9, 'importance=' + u[0].importance);
  });
  test('usefulness: GPS-less (AA-DD) and zero-score (FF-GG) edges dropped → 3 remain', () => {
    assert.strictEqual(u.length, 3);
  });
  test('edge with a GPS-less endpoint is skipped', () => {
    assert.ok(!u.some(t => t.a === 'aa' && t.b === 'dd'));
  });
  test('zero-importance edge skipped on a score axis', () => {
    assert.ok(!u.some(t => t.a === 'ff' || t.b === 'gg'));
  });
  test('edges sorted by importance desc', () => {
    assert.ok(u.every((t, i) => i === 0 || u[i - 1].importance >= t.importance));
  });

  const b = internals.computeTopRouteEdges(edges, nodes, 'bridge', 50);
  test('switching axis (usefulness→bridge) reorders the 2nd-ranked link', () => {
    assert.strictEqual(key(b[1]), 'bb-cc');
    assert.strictEqual(key(u[1]), 'aa-cc');
  });

  const aff = internals.computeTopRouteEdges(edges, nodes, 'affinity', 50);
  test('affinity axis: importance is the raw edge affinity (top = AA↔CC at 0.8)', () => {
    assert.strictEqual(key(aff[0]), 'aa-cc');
    assert.ok(Math.abs(aff[0].importance - 0.8) < 1e-9);
  });
  test('zero-score nodes still link on the affinity axis (no endpoint weighting)', () => {
    assert.ok(aff.some(t => t.a === 'ff' && t.b === 'gg'));
  });
  const capped = internals.computeTopRouteEdges(edges, nodes, 'usefulness', 2);
  test('top-N caps the result to N highest-importance links', () => {
    assert.strictEqual(capped.length, 2);
    assert.strictEqual(key(capped[0]), 'aa-bb');
  });
}

console.log('\n=== #1886: links are picked among those in the map view ===');
// The view is a box; an endpoint on its border is in it.
const VIEW = { south: 54.5, west: 9.5, north: 55.5, east: 10.5 };
const VIEW_NODES = [
  { public_key: 'IN1', lat: 55.0, lon: 10.0, name: 'In one' },
  { public_key: 'IN2', lat: 55.2, lon: 10.2, name: 'In two' },
  { public_key: 'OUT1', lat: 57.0, lon: 12.0, name: 'Out one' },
  { public_key: 'OUT2', lat: 57.2, lon: 12.2, name: 'Out two' },
  { public_key: 'BORDER', lat: 55.5, lon: 10.5, name: 'On the corner' },
  { public_key: 'WEST', lat: 55.0, lon: 9.4999, name: 'Just west' },
  { public_key: 'NOGPS', lat: null, lon: null, name: 'No position' },
];
const VIEW_EDGES = [
  { source: 'OUT1', target: 'OUT2', score: 0.99 },     // the mesh's best: no end in view
  { source: 'IN1', target: 'OUT1', score: 0.7 },       // one end in view
  { source: 'IN1', target: 'IN2', score: 0.5 },        // both ends in view
  { source: 'BORDER', target: 'OUT2', score: 0.4 },    // one end on the view's corner
  { source: 'WEST', target: 'OUT1', score: 0.35 },     // just outside, both ends
  { source: 'IN2', target: 'NOGPS', score: 0.9 },      // one end has no position
  { source: 'IN1', target: 'prefix:ab', score: 0.95, ambiguous: true }, // a neighbour with no name
];
{
  const ctx = makeSandbox(() => Promise.resolve({ edges: [] }), makeFakeElements());
  const pick = ctx.window.__meshcoreMapInternals.computeTopRouteEdges;
  // Array.from: an array made in this realm, so deepStrictEqual compares values.
  const keys = r => Array.from(r, t => t.a + '-' + t.b);
  const inView = keys(pick(VIEW_EDGES, VIEW_NODES, 'affinity', 50, VIEW));
  test('in view: a link with both ends in the view is picked', () => {
    assert.ok(inView.includes('in1-in2'), JSON.stringify(inView));
  });
  test('one end in view: the link counts as in view', () => {
    assert.ok(inView.includes('in1-out1'), JSON.stringify(inView));
  });
  test('an end on the border of the view is in it', () => {
    assert.ok(inView.includes('border-out2'), JSON.stringify(inView));
  });
  test('none in view: a link with no end in the view is left out, also the mesh\'s best', () => {
    assert.ok(!inView.includes('out1-out2') && !inView.includes('west-out1'), JSON.stringify(inView));
  });
  test('missing coordinates: a link to a node without a position, or to a neighbour with no name, is not drawn', () => {
    assert.ok(!inView.includes('in2-nogps') && !inView.some(k => k.includes('prefix:')), JSON.stringify(inView));
  });
  test('exactly those three, best first', () => {
    assert.deepStrictEqual(inView, ['in1-out1', 'in1-in2', 'border-out2']);
  });
  test('N limit: the top N is of the links in view, not of the whole mesh', () => {
    assert.deepStrictEqual(keys(pick(VIEW_EDGES, VIEW_NODES, 'affinity', 2, VIEW)), ['in1-out1', 'in1-in2']);
  });
  test('N limit: 0 picks nothing', () => {
    assert.deepStrictEqual(keys(pick(VIEW_EDGES, VIEW_NODES, 'affinity', 0, VIEW)), []);
  });
  test('a view with no node in it picks nothing', () => {
    assert.deepStrictEqual(keys(pick(VIEW_EDGES, VIEW_NODES, 'affinity', 50, { south: 0, west: 0, north: 1, east: 1 })), []);
  });
  test('without a view the whole mesh is ranked (as before)', () => {
    assert.deepStrictEqual(keys(pick(VIEW_EDGES, VIEW_NODES, 'affinity', 1)), ['out1-out2']);
  });
}

console.log('\n=== #1886: "How often" bands (score = count × age, cmd/server/neighbor_graph.go) ===');
{
  const ctx = makeSandbox(() => Promise.resolve({ edges: [] }), makeFakeElements());
  const m = ctx.window.__meshcoreMapInternals;
  test('the borders live in one named place: 0.6 and 0.3', () => {
    assert.deepStrictEqual(Array.from(m.LINK_OFTEN_BANDS, b => [b.id, b.min, b.label]),
      [['often', 0.6, 'Often heard'], ['sometimes', 0.3, 'Sometimes'], ['rarely', -Infinity, 'Rarely']]);
  });
  [[1, 'often'], [0.6, 'often'], [0.5999, 'sometimes'], [0.3, 'sometimes'], [0.2999, 'rarely'], [0, 'rarely'],
    [null, 'rarely'], [undefined, 'rarely'], ['0.65', 'often'], [NaN, 'rarely']].forEach(([score, want]) => {
    test('score ' + String(score) + ' is ' + want, () => assert.strictEqual(m.linkOftenBand(score).id, want));
  });
  test('the legend: the three lines in band order, each with its line class, and no "?"', () => {
    const html = m.topRoutesLegendHtml();
    const rows = html.match(/<li\b[\s\S]*?<\/li>/g) || [];
    assert.strictEqual(rows.length, 3, html);
    ['often', 'sometimes', 'rarely'].forEach((id, i) => {
      assert.ok(rows[i].includes('class="mc-imp-link-edge"') && rows[i].includes('class="mc-imp-link-' + id + '"'), rows[i]);
    });
    assert.deepStrictEqual(rows.map(r => r.replace(/<[^>]*>/g, '').trim()), ['Often heard', 'Sometimes', 'Rarely']);
    assert.ok(!html.includes('?'), 'no unknown-neighbour row');
  });
}

(async () => {
  console.log('\n=== renderTopRoutes: end-to-end draw against the real module (Leaflet-shimmed) ===');

  await testAsync('loadTopRoutes → renderTopRoutes populates the layer group and hides the empty-state hint', async () => {
    const elements = makeFakeElements();
    const ctx = makeSandbox(() => Promise.resolve({
      edges: [{ source: 'AA', target: 'BB', score: 0.9, avg_snr: 4.2 }],
    }), elements);
    const internals = ctx.window.__meshcoreMapInternals;
    internals.setMapForTesting(FAKE_MAP);
    internals.setNodesForTesting([
      { public_key: 'AA', lat: 50.0, lon: 7.0, usefulness_score: 0.9, name: 'Alpha' },
      { public_key: 'BB', lat: 50.1, lon: 7.1, usefulness_score: 0.8, name: 'Bravo' },
    ]);
    elements.mcTopRoutes.checked = true;

    await internals.loadTopRoutes();

    const layer = internals.getTopRoutesLayerForTesting();
    assert.ok(layer, 'renderTopRoutes should have built a layer group');
    assert.strictEqual(layer._layers.length, 1, 'one edge with both endpoints geo-located should draw one polyline');
    assert.strictEqual(elements.mcTopRoutesHint.style.display, 'none', 'the empty-state hint must be hidden when links are drawn');
  });

  await testAsync('loadTopRoutes with no drawable edges shows the empty-state hint instead of a populated layer', async () => {
    const elements = makeFakeElements();
    // Edge references a node with no GPS -> computeTopRouteEdges drops it -> nothing to draw.
    const ctx = makeSandbox(() => Promise.resolve({
      edges: [{ source: 'AA', target: 'BB', score: 0.9 }],
    }), elements);
    const internals = ctx.window.__meshcoreMapInternals;
    internals.setMapForTesting(FAKE_MAP);
    internals.setNodesForTesting([
      { public_key: 'AA', lat: null, lon: null, usefulness_score: 0.9 },
      { public_key: 'BB', lat: 50.1, lon: 7.1, usefulness_score: 0.8 },
    ]);
    elements.mcTopRoutes.checked = true;

    await internals.loadTopRoutes();

    const layer = internals.getTopRoutesLayerForTesting();
    assert.ok(layer, 'renderTopRoutes still builds an (empty) layer group');
    assert.strictEqual(layer._layers.length, 0);
    assert.strictEqual(elements.mcTopRoutesHint.style.display, '', 'the empty-state hint must be shown when nothing is drawable');
  });

  console.log('\n=== #1886: redraw after pan and zoom ===');

  await testAsync('renderTopRoutes draws only the links in map.getBounds(); the widest line is the best in view', async () => {
    const elements = makeFakeElements();
    elements.mcTopRoutesRankBy.value = 'affinity';
    const ctx = makeSandbox(() => Promise.resolve({ edges: VIEW_EDGES }), elements);
    const internals = ctx.window.__meshcoreMapInternals;
    internals.setMapForTesting(Object.assign({}, FAKE_MAP, { getBounds: () => fakeBounds(VIEW) }));
    internals.setNodesForTesting(VIEW_NODES);
    elements.mcTopRoutes.checked = true;
    await internals.loadTopRoutes();
    const lines = internals.getTopRoutesLayerForTesting()._layers;
    assert.strictEqual(lines.length, 3, 'three links have an end in view');
    assert.deepStrictEqual(Array.from(lines, l => l.points[0].concat(l.points[1]).join(',')),
      ['55,10,57,12', '55,10,55.2,10.2', '55.5,10.5,57.2,12.2']);
    // Importance widths are relative to the best link in view (0.7), not
    // to the mesh's best (0.99): the first line is the widest, 7 px.
    assert.strictEqual(lines[0].options.weight, 7);
  });

  // A sandbox with the overlay on and drawn for view A, counting the
  // neighbour-graph requests and the layer groups built.
  async function movedSandbox() {
    const elements = makeFakeElements();
    elements.mcTopRoutesRankBy.value = 'affinity';
    let requests = 0;
    const ctx = makeSandbox(() => { requests++; return Promise.resolve({ edges: VIEW_EDGES }); }, elements);
    const internals = ctx.window.__meshcoreMapInternals;
    let groups = 0;
    const layerGroup = ctx.L.layerGroup;
    ctx.L.layerGroup = () => { groups++; return layerGroup(); };
    const at = { view: VIEW };
    internals.setMapForTesting(Object.assign({}, FAKE_MAP, { getBounds: () => fakeBounds(at.view) }));
    internals.setNodesForTesting(VIEW_NODES);
    elements.mcTopRoutes.checked = true;
    await internals.loadTopRoutes();
    return { elements, internals, at, requests: () => requests, groups: () => groups };
  }
  const settle = (internals) => new Promise(r => setTimeout(r, internals.TOP_ROUTES_MOVE_DEBOUNCE_MS + 60));
  // Out one and Out two only.
  const VIEW_B = { south: 56.9, west: 11.9, north: 57.3, east: 12.3 };

  await testAsync('a burst of map moves redraws once, after the debounce, with no new request', async () => {
    const t = await movedSandbox();
    assert.ok(t.internals.TOP_ROUTES_MOVE_DEBOUNCE_MS > 0, 'a named debounce for map moves');
    const before = t.groups();
    t.at.view = VIEW_B;
    for (let i = 0; i < 5; i++) t.internals.onTopRoutesMapMove();
    assert.strictEqual(t.groups(), before, 'nothing is drawn on the move event itself');
    await settle(t.internals);
    assert.strictEqual(t.groups(), before + 1, 'five moves give one redraw');
    assert.strictEqual(t.requests(), 1, 'a pan does not fetch the neighbour graph again');
    const lines = t.internals.getTopRoutesLayerForTesting()._layers;
    assert.deepStrictEqual(Array.from(lines, l => l.points[0].concat(l.points[1]).join(',')),
      ['57,12,57.2,12.2', '55,10,57,12', '55.5,10.5,57.2,12.2', '55,9.4999,57,12'], 'the pick follows the new view');
  });

  await testAsync('a map move with the overlay off draws nothing', async () => {
    const t = await movedSandbox();
    t.elements.mcTopRoutes.checked = false;
    t.internals.invalidateTopRoutesRequests();
    t.internals.clearTopRoutes();
    const before = t.groups();
    t.internals.onTopRoutesMapMove();
    await settle(t.internals);
    assert.strictEqual(t.groups(), before);
    assert.strictEqual(t.internals.getTopRoutesLayerForTesting(), null);
  });

  await testAsync('an open link popup holds the redraw (its own auto-pan would close it); closing it redraws', async () => {
    const t = await movedSandbox();
    const layer = t.internals.getTopRoutesLayerForTesting();
    const line = layer._layers[0];
    t.internals.onTopRoutesPopup({ type: 'popupopen', popup: { _source: line } });
    t.at.view = VIEW_B;
    t.internals.onTopRoutesMapMove();
    await settle(t.internals);
    assert.strictEqual(t.internals.getTopRoutesLayerForTesting(), layer, 'the layer with the open popup stays');
    t.internals.onTopRoutesPopup({ type: 'popupclose', popup: { _source: line } });
    await settle(t.internals);
    assert.notStrictEqual(t.internals.getTopRoutesLayerForTesting(), layer, 'the held redraw runs once the popup closes');
    assert.strictEqual(t.requests(), 1);
  });

  await testAsync('a popup of something else does not hold the redraw', async () => {
    const t = await movedSandbox();
    const layer = t.internals.getTopRoutesLayerForTesting();
    t.internals.onTopRoutesPopup({ type: 'popupopen', popup: { _source: { _nodeKey: 'in1' } } });
    t.at.view = VIEW_B;
    t.internals.onTopRoutesMapMove();
    await settle(t.internals);
    assert.notStrictEqual(t.internals.getTopRoutesLayerForTesting(), layer);
  });

  console.log('\n=== #1886: "Colour by" How often draws ===');

  // The mesh of the view tests, with scores on the bands' borders.
  const BAND_EDGES = [
    { source: 'IN1', target: 'IN2', score: 0.6, weight: 40, avg_snr: 5.25 },
    { source: 'IN1', target: 'OUT1', score: 0.5999, weight: 30 },
    { source: 'BORDER', target: 'OUT2', score: 0.3, weight: 12 },
    { source: 'IN2', target: 'OUT2', score: 0.2999, weight: 6 },
    { source: 'IN1', target: 'prefix:ab', score: 0.9, weight: 20, ambiguous: true },
    { source: 'IN2', target: 'HIDDENPK', score: 0.85, weight: 30 },
  ];
  async function colourSandbox(colour) {
    const elements = makeFakeElements();
    elements.mcTopRoutesRankBy.value = 'affinity';
    const ctx = makeSandbox(() => Promise.resolve({ edges: BAND_EDGES }), elements);
    const internals = ctx.window.__meshcoreMapInternals;
    let markers = 0;
    const marker = ctx.L.marker;
    ctx.L.marker = function () { markers++; return marker.apply(this, arguments); };
    internals.setMapForTesting(Object.assign({}, FAKE_MAP, { getBounds: () => fakeBounds(VIEW) }));
    internals.setNodesForTesting(VIEW_NODES);
    if (colour) internals.setTopRoutesColour(colour);
    elements.mcTopRoutes.checked = true;
    await internals.loadTopRoutes();
    return { ctx, internals, markers: () => markers, layers: () => internals.getTopRoutesLayerForTesting()._layers };
  }
  const ends = l => l.points[0].concat(l.points[1]).join(',');

  await testAsync('Importance stays the default and looks as before: one accent line per link, width by importance', async () => {
    const t = await colourSandbox(null);
    const ls = t.layers();
    assert.strictEqual(ls.length, 4);
    ls.forEach(l => assert.ok(!l.options.className && !l.options.dashArray, JSON.stringify(l.options)));
    assert.strictEqual(ls[0].options.weight, 7);
    assert.ok(ls[0].options.color, 'the accent colour');
    assert.ok(/Important link/.test(ls[0]._popup), ls[0]._popup);
  });

  await testAsync('How often: each link is a white edge under a band line; rarely drawn first, often on top', async () => {
    const t = await colourSandbox('often');
    const ls = t.layers();
    assert.strictEqual(ls.length, 8, 'two paths for each of the four links in view');
    const pairs = [];
    for (let i = 0; i < ls.length; i += 2) {
      assert.strictEqual(ls[i].options.className, 'mc-imp-link-edge');
      assert.strictEqual(ends(ls[i]), ends(ls[i + 1]), 'the edge and its line share their ends');
      assert.ok(ls[i].options.weight > ls[i + 1].options.weight, 'the white edge is wider');
      pairs.push([ends(ls[i + 1]), ls[i + 1].options.className]);
    }
    assert.deepStrictEqual(pairs, [
      ['55.2,10.2,57.2,12.2', 'mc-imp-link-rarely'],
      ['55,10,57,12', 'mc-imp-link-sometimes'],
      ['55.5,10.5,57.2,12.2', 'mc-imp-link-sometimes'],
      ['55,10,55.2,10.2', 'mc-imp-link-often'],
    ]);
    ls.forEach(l => assert.ok(!l.options.color && !l.options.dashArray, 'colour and pattern come from CSS: ' + JSON.stringify(l.options)));
  });

  await testAsync('How often popup: the band, both names and one plain sentence of what it is built from', async () => {
    const t = await colourSandbox('often');
    const often = t.layers()[7];
    assert.strictEqual(often._popup, t.layers()[6]._popup, 'the white edge opens the same popup');
    const text = often._popup.replace(/<br>/g, '\n').replace(/<[^>]*>/g, '');
    assert.strictEqual(text, 'Often heard\nIn one ↔ In two\nBuilt from how many times these two were heard as neighbours (40) and how recently: score 0.600.\nAvg SNR: 5.3 dB');
  });

  await testAsync('How often: no "?" and no text for a neighbour with no name or one not in the node list', async () => {
    const t = await colourSandbox('often');
    assert.strictEqual(t.markers(), 0, 'a marker was drawn');
    assert.ok(!t.layers().some(l => /prefix:|hiddenpk/i.test(String(l._popup))), 'a popup names an unknown neighbour');
  });

  await testAsync('a theme change redraws Importance (it reads --accent) but not How often (CSS colours it), so an open popup stays', async () => {
    const t = await colourSandbox('often');
    const layer = t.internals.getTopRoutesLayerForTesting();
    t.internals.onTopRoutesThemeRefresh();
    assert.strictEqual(t.internals.getTopRoutesLayerForTesting(), layer, 'How often was redrawn on a theme change');
    t.internals.setTopRoutesColour('importance');
    const imp = t.internals.getTopRoutesLayerForTesting();
    t.internals.onTopRoutesThemeRefresh();
    assert.notStrictEqual(t.internals.getTopRoutesLayerForTesting(), imp, 'Importance must pick up the new accent');
  });

  await testAsync('setTopRoutesColour saves the choice and redraws the drawn overlay; an unknown value is Importance', async () => {
    const t = await colourSandbox(null);
    t.internals.setTopRoutesColour('often');
    assert.strictEqual(t.ctx.localStorage.getItem('meshcore-top-routes-colour'), 'often');
    assert.strictEqual(t.layers().length, 8, 'redrawn as How often');
    t.internals.setTopRoutesColour('certainty');
    assert.strictEqual(t.ctx.localStorage.getItem('meshcore-top-routes-colour'), 'importance');
    assert.strictEqual(t.layers().length, 4, 'back to Importance');
  });

  console.log('\n=== async race-condition regression (#1771 review fix) ===');

  await testAsync('scenario 1: toggle on → request starts → toggle off before resolve → NO layer is (re)added', async () => {
    const elements = makeFakeElements();
    const d = deferred();
    const ctx = makeSandbox(() => d.promise, elements);
    const internals = ctx.window.__meshcoreMapInternals;
    internals.setMapForTesting(FAKE_MAP);
    internals.setNodesForTesting([{ public_key: 'AA', lat: 1, lon: 1, usefulness_score: 1 }, { public_key: 'BB', lat: 2, lon: 2, usefulness_score: 1 }]);

    elements.mcTopRoutes.checked = true;
    const p = internals.loadTopRoutes(); // gen=1, awaiting d.promise

    // Toggle off before the response arrives — exactly what the real
    // change-handler does on uncheck.
    elements.mcTopRoutes.checked = false;
    internals.invalidateTopRoutesRequests();
    internals.clearTopRoutes();

    d.resolve({ edges: [{ source: 'AA', target: 'BB', score: 0.9 }] });
    await p;

    assert.strictEqual(internals.getTopRoutesLayerForTesting(), null,
      'a layer must not be added once the overlay has been toggled off');
  });

  await testAsync('scenario 2: two requests overlap and the OLDEST resolves LAST — it must not overwrite the newest', async () => {
    const elements = makeFakeElements();
    const deferreds = [deferred(), deferred()];
    let call = 0;
    const ctx = makeSandbox(() => deferreds[call++].promise, elements);
    const internals = ctx.window.__meshcoreMapInternals;
    internals.setMapForTesting(FAKE_MAP);
    internals.setNodesForTesting([
      { public_key: 'AA', lat: 1, lon: 1, usefulness_score: 1 },
      { public_key: 'BB', lat: 2, lon: 2, usefulness_score: 1 },
      { public_key: 'CC', lat: 3, lon: 3, usefulness_score: 1 },
    ]);
    elements.mcTopRoutes.checked = true;

    const p1 = internals.loadTopRoutes(); // gen=1
    const p2 = internals.loadTopRoutes(); // gen=2 (e.g. the node-reload sync hook firing again)

    // Newer request resolves FIRST.
    deferreds[1].resolve({ edges: [{ source: 'BB', target: 'CC', score: 0.9 }] });
    await p2;
    const afterNewer = internals.getTopRoutesEdgesForTesting();
    assert.strictEqual(afterNewer.length, 1);
    assert.strictEqual(afterNewer[0].source, 'BB');

    // Older request resolves LAST — must be a no-op against current state.
    deferreds[0].resolve({ edges: [{ source: 'AA', target: 'BB', score: 0.1 }] });
    await p1;
    const afterOlder = internals.getTopRoutesEdgesForTesting();
    assert.strictEqual(afterOlder, afterNewer, 'the older, later-resolving response must not replace the newer edges');
  });

  await testAsync('scenario 3: an old request fails AFTER a newer one succeeded — checkbox stays checked, layer preserved', async () => {
    const elements = makeFakeElements();
    const deferreds = [deferred(), deferred()];
    let call = 0;
    const ctx = makeSandbox(() => deferreds[call++].promise, elements);
    const internals = ctx.window.__meshcoreMapInternals;
    internals.setMapForTesting(FAKE_MAP);
    internals.setNodesForTesting([
      { public_key: 'AA', lat: 1, lon: 1, usefulness_score: 1 },
      { public_key: 'BB', lat: 2, lon: 2, usefulness_score: 1 },
    ]);
    elements.mcTopRoutes.checked = true;

    const p1 = internals.loadTopRoutes(); // gen=1 — will fail
    const p2 = internals.loadTopRoutes(); // gen=2 — will succeed

    deferreds[1].resolve({ edges: [{ source: 'AA', target: 'BB', score: 0.9 }] });
    await p2;
    const layerAfterSuccess = internals.getTopRoutesLayerForTesting();
    assert.ok(layerAfterSuccess, 'the newer, successful request should have rendered a layer');
    assert.strictEqual(elements.mcTopRoutes.checked, true);

    deferreds[0].reject(new Error('old request: network down'));
    await p1; // must not throw (loadTopRoutes catches internally)

    assert.strictEqual(elements.mcTopRoutes.checked, true,
      'an old failure arriving after a newer success must NOT uncheck the checkbox');
    assert.strictEqual(internals.getTopRoutesLayerForTesting(), layerAfterSuccess,
      'an old failure arriving after a newer success must NOT clear the current layer');
  });

  await testAsync('scenario 4: destroy() fires while a request is pending — the response renders nothing and throws nothing', async () => {
    const elements = makeFakeElements();
    const d = deferred();
    const ctx = makeSandbox(() => d.promise, elements);
    const internals = ctx.window.__meshcoreMapInternals;
    internals.setMapForTesting(FAKE_MAP);
    internals.setNodesForTesting([{ public_key: 'AA', lat: 1, lon: 1, usefulness_score: 1 }, { public_key: 'BB', lat: 2, lon: 2, usefulness_score: 1 }]);
    elements.mcTopRoutes.checked = true;

    const p = internals.loadTopRoutes(); // gen=1, pending
    internals.destroyForTesting(); // sets map=null, bumps generation, nulls layer/edges

    d.resolve({ edges: [{ source: 'AA', target: 'BB', score: 0.9 }] });
    await assert.doesNotReject(p, undefined, 'a response arriving after destroy() must not throw uncaught');

    assert.strictEqual(internals.getTopRoutesLayerForTesting(), null,
      'no layer must be rendered against a destroyed map page');
  });

  console.log('\n────────────────────────────────────────');
  console.log('  ' + passed + ' passed, ' + failed + ' failed');
  if (failed) process.exit(1);
})();
