/**
 * #1976: Map -> Important links, "Colour by: How often" starts with 200 links
 * (the top 50 by importance are all "Often heard", so one colour showed under
 * a legend of three); Importance keeps 50. A number the reader has chosen
 * (moved in this visit, or stored) stays, in both colourings.
 *
 * Runs the REAL public/map.js in a vm sandbox.
 * Usage: node test-issue-1976-often-start-number.js
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const src = fs.readFileSync(path.join(__dirname, 'public', 'map.js'), 'utf8');
let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  \u2713 ' + name); }
  catch (e) { failed++; console.log('  \u2717 ' + name + ': ' + e.message); }
}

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
      hasLayer() { return false; },
    };
  };
  L.polyline = (points, opts) => ({ _isPolyline: true, points, options: opts || {}, bindPopup() { return this; }, addTo() { return this; } });
  L.marker = (latlng, opts) => ({ _isMarker: true, _latlng: latlng, options: opts || {}, getLatLng() { return this._latlng; }, bindPopup() { return this; }, bindTooltip() { return this; } });
  function MarkerClusterGroup(opts) { this.options = opts || {}; }
  MarkerClusterGroup.prototype.addLayer = function () { return this; };
  MarkerClusterGroup.prototype.addLayers = function () { return this; };
  MarkerClusterGroup.prototype.clearLayers = function () { return this; };
  L.MarkerClusterGroup = MarkerClusterGroup;
  L.markerClusterGroup = (opts) => new MarkerClusterGroup(opts);
  return L;
}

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
    createElement() { return { id: '', textContent: '', innerHTML: '', style: {}, appendChild() {}, addEventListener() {}, setAttribute() {}, classList: { add() {}, remove() {}, toggle() {} } }; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
    head: { appendChild() {} },
    body: { appendChild() {} },
  };
  let apiCalls = 0;
  const ctx = {
    window: {}, document: doc, console, Math, String, Number, JSON, Promise, Error, Date,
    setTimeout, clearTimeout, parseInt, parseFloat, isFinite, isNaN, Array, Object,
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    escapeHtml: (s) => (s == null ? '' : String(s)),
    api: (...a) => { apiCalls++; return apiImpl(...a); },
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
  ctx.getApiCallCount = () => apiCalls;
  return ctx;
}


const FAKE_MAP = { removeLayer() {}, hasLayer() { return false; }, remove() {},
  getBounds: () => ({ getSouth: () => -90, getWest: () => -180, getNorth: () => 90, getEast: () => 180 }) };

// 300 repeater pairs = 300 links, each with a different score.
const NODES = [], EDGES = [];
for (let i = 0; i < 300; i++) {
  const a = 'a' + String(i).padStart(3, '0'), b = 'b' + String(i).padStart(3, '0');
  NODES.push({ public_key: a, lat: 56 + i * 0.001, lon: 9, role: 'repeater', hash_size: 1, usefulness_score: 0.9, name: a });
  NODES.push({ public_key: b, lat: 56 + i * 0.001, lon: 9.1, role: 'repeater', hash_size: 1, usefulness_score: 0.9, name: b });
  EDGES.push({ source: a, target: b, score: 1 - i / 300 });
}

function setup() {
  const elements = makeFakeElements();
  elements.mcTopRoutesN.value = '50';
  elements.mcTopRoutesNVal = { textContent: '50' };
  const ctx = makeSandbox(() => Promise.resolve({ edges: EDGES }), elements);
  const m = ctx.window.__meshcoreMapInternals;
  m.setMapForTesting(FAKE_MAP);
  m.setNodesForTesting(NODES);
  return { elements, m };
}
const drawn = (m) => m.getTopRoutesLayerForTesting()._layers.length;

(async () => {
  console.log('\n=== #1976 start number follows the colouring ===');
  await test('How often draws 200 links (400 lines) when the reader has not chosen a number', async () => {
    const { elements, m } = setup();
    await m.loadTopRoutes();
    assert.strictEqual(drawn(m), 50, 'Importance: 50 links as before');
    m.setTopRoutesColour('often');
    assert.strictEqual(elements.mcTopRoutesN.value, '200');
    assert.strictEqual(elements.mcTopRoutesNVal.textContent, '200', 'the number beside the slider says what is drawn');
    assert.strictEqual(drawn(m), 400);
  });
  await test('switching back and forth goes 200 <-> 50, slider and label follow', async () => {
    const { elements, m } = setup();
    await m.loadTopRoutes();
    m.setTopRoutesColour('often');
    m.setTopRoutesColour('importance');
    assert.strictEqual(elements.mcTopRoutesN.value, '50');
    assert.strictEqual(elements.mcTopRoutesNVal.textContent, '50');
    assert.strictEqual(drawn(m), 50);
    m.setTopRoutesColour('often');
    assert.strictEqual(elements.mcTopRoutesN.value, '200');
  });
  await test('a chosen number stays in both colourings', async () => {
    const { elements, m } = setup();
    await m.loadTopRoutes();
    elements.mcTopRoutesN.value = '80';
    m.setTopRoutesNChosenForTesting(true);
    m.setTopRoutesColour('often');
    assert.strictEqual(elements.mcTopRoutesN.value, '80');
    assert.strictEqual(drawn(m), 160);
    m.setTopRoutesColour('importance');
    assert.strictEqual(elements.mcTopRoutesN.value, '80');
    assert.strictEqual(drawn(m), 80);
  });
  await test('a redraw after a map move does not put the old number back', async () => {
    const { elements, m } = setup();
    await m.loadTopRoutes();
    m.setTopRoutesColour('often');
    m.renderTopRoutes(); // what the move timer calls
    assert.strictEqual(elements.mcTopRoutesN.value, '200');
    assert.strictEqual(drawn(m), 400);
  });
  // #2081 point 1: with the whole country in view the 200 links picked by
  // importance are all "Often heard" (seen on real data in the v0.2.15
  // walk), so a line under the legend says so instead of three colours
  // with one drawn. The pick does not change.
  await test('#2081: the one-band line\'s words', () => {
    const { m } = setup();
    const at = (score) => ({ edge: { score } });
    const many = (n, score) => Array.from({ length: n }, () => at(score));
    assert.strictEqual(m.topRoutesOneBandText(many(200, 0.9), 200), 'All 200 links shown are often heard. Zoom in to see links heard less often.');
    // Fewer than the slider allows: every link in view is drawn, zooming in shows no weaker one.
    assert.strictEqual(m.topRoutesOneBandText(many(12, 0.9), 200), 'All 12 links shown are often heard.');
    assert.strictEqual(m.topRoutesOneBandText(many(1, 0.9), 50), 'The one link shown is often heard.');
    assert.strictEqual(m.topRoutesOneBandText(many(50, 0.4), 50), 'All 50 links shown are sometimes heard.');
    assert.strictEqual(m.topRoutesOneBandText(many(50, 0.1), 50), 'All 50 links shown are rarely heard.');
    // Nearly all in one band (at least 95 %) looks the same to a visitor: the
    // phone's 199 of 200 in the v0.2.15 walk. 94 % is not nearly all.
    const mix = (n, inBand, band, other) => many(inBand, band).concat(many(n - inBand, other));
    assert.strictEqual(m.topRoutesOneBandText(mix(200, 199, 0.9, 0.5), 200), 'Nearly all of the 200 links shown are often heard. Zoom in to see links heard less often.');
    assert.strictEqual(m.topRoutesOneBandText(mix(200, 190, 0.9, 0.1), 200), 'Nearly all of the 200 links shown are often heard. Zoom in to see links heard less often.', '95 %');
    assert.strictEqual(m.topRoutesOneBandText(mix(200, 188, 0.9, 0.5), 200), '', '94 %');
    assert.strictEqual(m.topRoutesOneBandText(mix(60, 57, 0.9, 0.5), 60), 'Nearly all of the 60 links shown are often heard. Zoom in to see links heard less often.', 'exactly 95 % of 60');
    assert.strictEqual(m.topRoutesOneBandText(mix(200, 200, 0.9, 0.5), 200), 'All 200 links shown are often heard. Zoom in to see links heard less often.', '200 of 200');
    // The zoom advice keeps its rule: only while the slider's number is reached.
    assert.strictEqual(m.topRoutesOneBandText(mix(100, 96, 0.9, 0.5), 200), 'Nearly all of the 100 links shown are often heard.');
    assert.strictEqual(m.topRoutesOneBandText(mix(100, 97, 0.4, 0.9), 100), 'Nearly all of the 100 links shown are sometimes heard.');
    // The band that is nearly all can be any of the three, in any order.
    assert.strictEqual(m.topRoutesOneBandText(many(1, 0.5).concat(many(99, 0.1)), 100), 'Nearly all of the 100 links shown are rarely heard.');
    // Under 95 %, or nothing drawn: no line.
    assert.strictEqual(m.topRoutesOneBandText(mix(200, 150, 0.9, 0.5), 200), '');
    assert.strictEqual(m.topRoutesOneBandText([], 200), '');
  });
  await test('#2081: the line follows the drawn links and the colouring; the pick does not change', async () => {
    const elements = makeFakeElements();
    elements.mcTopRoutesN.value = '50';
    elements.mcTopRoutesNVal = { textContent: '50' };
    elements.mcTopRoutesOneBand = { textContent: '', hidden: true, style: {} };
    let edges = EDGES.map((e) => Object.assign({}, e, { score: 0.6 + (e.score * 0.39) })); // every link often heard
    const ctx = makeSandbox(() => Promise.resolve({ edges }), elements);
    const mm = ctx.window.__meshcoreMapInternals;
    mm.setMapForTesting(FAKE_MAP);
    mm.setNodesForTesting(NODES);
    await mm.loadTopRoutes();
    const line = elements.mcTopRoutesOneBand;
    assert.strictEqual(line.hidden, true, 'Importance: no line');
    mm.setTopRoutesColour('often');
    assert.strictEqual(drawn(mm), 400, '200 links drawn, as before');
    assert.deepEqual([line.hidden, line.textContent], [false, 'All 200 links shown are often heard. Zoom in to see links heard less often.']);
    mm.setTopRoutesColour('importance');
    assert.strictEqual(line.hidden, true, 'back to Importance: no line');
    // The same view with links in all three bands: no line.
    edges = EDGES;
    mm.setTopRoutesColour('often');
    mm.invalidateTopRoutesRequests();
    await mm.loadTopRoutes();
    assert.strictEqual(line.hidden, true, 'three bands drawn: no line');
  });
  await test('#2081: a load that fails clears the line with the links', async () => {
    const elements = makeFakeElements();
    elements.mcTopRoutesN.value = '200';
    elements.mcTopRoutesNVal = { textContent: '200' };
    elements.mcTopRoutesOneBand = { textContent: '', hidden: true, style: {} };
    let fail = false;
    const edges = EDGES.map((e) => Object.assign({}, e, { score: 0.6 + (e.score * 0.39) }));
    const ctx = makeSandbox(() => (fail ? Promise.reject(new Error('down')) : Promise.resolve({ edges })), elements);
    const mm = ctx.window.__meshcoreMapInternals;
    mm.setMapForTesting(FAKE_MAP);
    mm.setNodesForTesting(NODES);
    mm.setTopRoutesColour('often');
    await mm.loadTopRoutes();
    const line = elements.mcTopRoutesOneBand;
    assert.strictEqual(line.hidden, false, 'shown after a good load');
    fail = true;
    await mm.loadTopRoutes();
    assert.deepEqual([line.hidden, line.textContent], [true, ''], 'no line about links that are not drawn');
  });
  await test('the slider handler and the stored number mark the number as chosen (source)', () => {
    assert.ok(/nSlider\.addEventListener\('input'[\s\S]{0,300}topRoutesNChosen = true/.test(src), 'input handler');
    assert.ok(/topRoutesNChosen = !!savedN/.test(src), 'stored number');
    assert.ok(/syncTopRoutesStartN\(\); \/\/ before any load/.test(src), 'start number is set before the first load');
  });
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
