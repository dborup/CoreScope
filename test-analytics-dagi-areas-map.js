/**
 * Unit tests for the #1002 M3 "Show map" in public/analytics-dagi-areas.js:
 * the choropleth of the comparison's layer.
 *
 * The real tab file runs in a vm sandbox (tests/fake-dom.js) with the real
 * url-state.js, the real DagiFilter.compareNames and decodeRings
 * (dagi-filter.js) and the real public/dagi-choropleth.js on a recording
 * Leaflet stub (tests/fake-leaflet.js). The API answers are in the shape of
 * GET /api/analytics/dagi-areas and GET /api/config/dagi/polygons.
 */
'use strict';
const assert = require('assert');
const URLState = require('./public/url-state.js');
const { makeDoc, loadPublic, flush } = require('./tests/fake-dom');
const { fakeLeaflet } = require('./tests/fake-leaflet');

let passed = 0, failed = 0, finished = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }

const realDagi = loadPublic('dagi-filter.js', { document: makeDoc(), Intl, fetch: () => new Promise(() => {}), localStorage: { getItem: () => null, setItem() {}, removeItem() {} } }).DagiFilter;
const Choro = loadPublic('dagi-choropleth.js', { document: makeDoc() }).DagiChoropleth;

function row(code, name, over) {
  return Object.assign({ code, name, areaKm2: 100, nodes: 0, repeaters: 0, rooms: 0, companions: 0, sensors: 0, otherRoles: 0, active: 0, degraded: 0,
    silent: 0, new7d: 0, observers: 0, heard: 0, relayed: 0, avgHopsHeard: null, avgHopsRelayed: null, repeatersPer100Km2: 0, observersPer100Km2: 0 }, over || {});
}

function kommuner() {
  return {
    layer: 'kommune', param: 'kommune', coveredHours: 24, credit: 'DAGI credit', totals: { nodes: 120, unpositioned: 3, outsideDenmark: 2 },
    rows: [
      row('0101', 'København', { nodes: 30, repeaters: 22, areaKm2: 90.1, repeatersPer100Km2: 22 / 0.901, heard: 900 }),
      row('0147', 'Frederiksberg', { nodes: 5, repeaters: 4, areaKm2: 8.7, repeatersPer100Km2: 4 / 0.087, heard: 300 }),
      row('0411', 'Christiansø', { outsideKommune: true, nodes: 1, repeaters: 1, areaKm2: 0.35, repeatersPer100Km2: null, heard: 99999 }),
      row('0751', 'Aarhus', { nodes: 80, repeaters: 71, areaKm2: 468.9, repeatersPer100Km2: 71 / 4.689, heard: 14233 }),
      row('0580', 'Aabenraa', { nodes: 4, repeaters: 4, areaKm2: 940, repeatersPer100Km2: 4 / 9.4, heard: 0 }),
    ],
  };
}

const sq = (lon, lat) => [lon, lat, 10, 0, 0, 10, -10, 0];
function polygons(layer) {
  const codes = layer === 'region' ? ['1081', '1084'] : ['0101', '0147', '0411', '0751', '0580'];
  return { layer, param: layer, credit: 'Indeholder data fra Klimadatastyrelsen, DAGI', quantum: 0.001, encoding: 'rings',
    features: codes.map((c, i) => ({ code: c, name: 'n' + c, rings: [sq(10000 + i * 100, 55000 + i * 100)] })) };
}

function overviewOf(r) {
  return { layer: 'kommune', param: 'kommune', coveredHours: 24, credit: 'c', row: r, heardPerHour: new Array(24).fill(0),
    relayedPerHour: new Array(24).fill(0), busiestRepeaters: [], totals: { nodes: 120, unpositioned: 3, outsideDenmark: 2 } };
}

// The real public/theme-watch.js on a recording window: fire() sends a window
// event, flipDarkMode() calls its data-theme MutationObserver (the toggle
// sends no event). Timers run at once.
function themeWatch() {
  const listeners = {};
  let observer = null;
  const win = {
    addEventListener: (t, f) => { (listeners[t] = listeners[t] || []).push(f); },
    removeEventListener: (t, f) => { listeners[t] = (listeners[t] || []).filter((x) => x !== f); },
  };
  function MO(cb) { observer = cb; this.observe = (el, o) => { assert.deepStrictEqual(JSON.parse(JSON.stringify(o.attributeFilter)), ['data-theme']); }; }
  const TW = loadPublic('theme-watch.js', { window: win, document: { documentElement: { nodeType: 1 } }, MutationObserver: MO,
    setTimeout: (f) => { f(); return 1; }, clearTimeout() {} }).ThemeWatch;
  return {
    watch: TW.watch,
    fire: (t) => (listeners[t] || []).slice().forEach((f) => f()),
    flipDarkMode: () => observer([]),
    subscribed: () => (listeners['theme-changed'] || []).length + (listeners['cb-preset-changed'] || []).length,
  };
}

const VARS = { '--dagi-choro-1': 'c1', '--dagi-choro-2': 'c2', '--dagi-choro-3': 'c3', '--dagi-choro-4': 'c4', '--dagi-choro-5': 'c5', '--dagi-choro-none': 'cn' };

function world(opts) {
  opts = opts || {};
  const doc = makeDoc();
  const calls = [];
  const picks = [];
  const leaflet = [];
  const theme = themeWatch();
  const w = { theme, doc, calls, picks, leaflet, hash: opts.hash || '#/analytics?tab=dagi-areas', entry: opts.entry || null, vars: Object.assign({}, VARS) };
  const dagi = {
    enabled: () => Promise.resolve(true),
    ready: () => Promise.resolve(),
    selectedEntry: () => w.entry,
    queryString: () => (w.entry ? '&' + w.entry.param + '=' + w.entry.code : ''),
    creditElement: () => { const c = doc.createElement('div'); c.className = 'dagi-credit'; return c; },
    compareNames: realDagi.compareNames,
    decodeRings: realDagi.decodeRings,
    // As analytics.js: DagiFilter.onChange re-renders the tab at once,
    // inside select() (opts.syncRender).
    select: (sel) => {
      picks.push(sel);
      if (opts.syncRender) { w.entry = { layer: 'kommune', param: sel.param, code: sel.code, name: sel.code, label: sel.code, title: 'Kommune' }; w.render(); }
      return true;
    },
  };
  const json = (body) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(JSON.parse(JSON.stringify(body))) });
  const fetch = (url) => {
    calls.push(url);
    let m = /dagi-areas\?layer=(\w+)/.exec(url);
    if (m) {
      const body = Object.assign(kommuner(), { layer: m[1], param: m[1] });
      if (opts.gaps) body.rows.forEach((r) => { r.gaps = opts.gaps[r.code]; }); // #1034 M2
      if (opts.population) { // #1119
        body.rows.forEach((r) => { if (opts.population[r.code] != null) r.population = opts.population[r.code]; });
        body.population = { credit: 'Kilde: Danmarks Statistik', termsUrl: 'https://www.dst.dk/t',
          tableLinks: [{ id: 'FOLK1A', period: '2026K1', url: 'https://www.statistikbanken.dk/FOLK1A' }] };
      }
      return json(body);
    }
    m = /dagi\/polygons\?layer=(\w+)/.exec(url);
    if (m && opts.holdPolygons) return new Promise((res) => w.held.push(() => res({ ok: true, status: 200, json: () => Promise.resolve(polygons(m[1])) })));
    if (m) return opts.failPolygons ? Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) }) : json(polygons(m[1]));
    return json(overviewOf(kommuner().rows[3]));
  };
  // The map factory: the real choropleth on a recording Leaflet.
  const makeMap = (o) => {
    const fl = fakeLeaflet();
    leaflet.push(fl);
    const choro = Choro.create({ L: fl.L, map: fl.map, doc, fetchJson: o.fetchJson, decode: o.decode, readVar: (n) => w.vars[n] || '', escape: (s) => s, onPick: o.onPick });
    return { map: fl.map, choro };
  };
  w.mod = loadPublic('analytics-dagi-areas.js', { document: doc, URLState, performance: { now: () => Date.now(), mark() {}, measure() {} } }).AnalyticsDagiAreas;
  w.box = doc.createElement('div');
  w.held = [];
  w.revealed = [];
  w.scrolls = [];
  w.scrollY = 0;
  w.win = { scrollBy: (o) => { w.scrolls.push(o); w.scrollY += o.top; } };
  w.render = () => w.mod.render(w.box, { doc, dagi, fetch, makeMap, watchTheme: theme.watch, urlState: URLState, getHash: () => w.hash, setHash: (h) => { w.hash = h; },
    reveal: (n) => w.revealed.push(n), win: w.win });
  w.q = (cls) => w.box.find(cls)[0] || null;
  w.toggle = () => w.q('analytics-dagi-map-toggle');
  w.polyCalls = () => calls.filter((u) => /\/api\/config\/dagi\/polygons/.test(u));
  w.shapes = () => (leaflet[0] ? leaflet[0].made : []);
  w.fill = (key) => { const p = w.shapes().find((s) => s.key === key); return p ? p.style.fillColor : undefined; };
  w.header = (k) => w.box.all().find((e) => e.tagName === 'TH' && e.getAttribute('data-k') === k);
  return w;
}

async function settle() { for (let i = 0; i < 10; i++) await flush(); }

test('no map and no polygon request until "Show map" is tapped; the button says it is off', async () => {
  const w = world();
  await w.render(); await settle();
  assert.ok(w.toggle(), 'no Show map button');
  assert.strictEqual(w.toggle().textContent, 'Show map');
  assert.strictEqual(w.toggle().getAttribute('aria-pressed'), 'false');
  assert.strictEqual(w.polyCalls().length, 0);
  assert.strictEqual(w.leaflet.length, 0, 'a Leaflet map was made before the tap');
  assert.ok(w.q('analytics-dagi-map').hidden, 'the map box shows');
});

test('the tap loads the layer\'s polygons once, draws them, and writes map=1', async () => {
  const w = world();
  await w.render(); await settle();
  w.toggle().click(); await settle();
  assert.deepStrictEqual(w.polyCalls(), ['/api/config/dagi/polygons?layer=kommune']);
  assert.strictEqual(w.leaflet.length, 1);
  assert.strictEqual(w.shapes().length, 5);
  assert.ok(!w.q('analytics-dagi-map').hidden);
  assert.strictEqual(w.toggle().getAttribute('aria-pressed'), 'true');
  assert.strictEqual(w.toggle().textContent, 'Hide map');
  assert.ok(/[?&]map=1\b/.test(w.hash), w.hash);
});

test('with the default sort (name) the map colours by repeater density; Christiansø is no data', async () => {
  const w = world();
  await w.render(); await settle();
  w.toggle().click(); await settle();
  assert.strictEqual(w.fill('0147'), 'c5', 'Frederiksberg, the densest, is not the top step');
  assert.strictEqual(w.fill('0580'), 'c1', 'Aabenraa, the sparsest, is not the bottom step');
  assert.strictEqual(w.fill('0411'), 'cn');
  const title = w.q('analytics-dagi-legend-title').textContent;
  assert.ok(/Repeaters \/ 100 km²/.test(title), title);
});

test('a metric change restyles the same shapes and makes no request', async () => {
  const w = world();
  await w.render(); await settle();
  w.toggle().click(); await settle();
  const before = w.calls.length, shapes = w.shapes().slice();
  w.header('heard').children[0].click(); await settle();
  assert.strictEqual(w.calls.length, before, 'a request on a metric change: ' + w.calls.slice(before).join(' '));
  assert.strictEqual(w.shapes().length, shapes.length, 'new shapes');
  assert.strictEqual(w.fill('0751'), 'c5', 'Aarhus heard the most');
  assert.strictEqual(w.fill('0580'), 'c1');
  assert.strictEqual(w.fill('0411'), 'cn', 'Christiansø entered the heard scale');
  assert.ok(/Packets heard/.test(w.q('analytics-dagi-legend-title').textContent));
});

test('the legend: one swatch per class from the ramp tokens, the metric\'s format, then no data and the Christiansø note', async () => {
  const w = world();
  await w.render(); await settle();
  w.toggle().click(); await settle();
  const items = w.box.find('analytics-dagi-legend-item');
  assert.ok(items.length >= 2, 'legend items: ' + items.length);
  const last = items[items.length - 1];
  assert.strictEqual(last.textContent, 'No data');
  assert.ok(last.find('analytics-dagi-swatch')[0].classList.contains('swatch-dagi-choro-none'));
  const first = items[0];
  assert.ok(first.find('analytics-dagi-swatch')[0].classList.contains('swatch-dagi-choro-1'));
  assert.ok(/^\d+\.\d\d( – \d+\.\d\d)?$/.test(first.textContent), 'density is not two decimals: ' + first.textContent);
  assert.ok(/Christiansø/.test(w.q('analytics-dagi-legend-note').textContent));
});

test('a click on a shape picks that area, as a row tap does', async () => {
  const w = world();
  await w.render(); await settle();
  w.toggle().click(); await settle();
  w.shapes().find((s) => s.key === '0751').handlers.click();
  assert.deepStrictEqual(JSON.parse(JSON.stringify(w.picks)), [{ param: 'kommune', code: '0751' }]);
});

test('#1071 N2: a map tap scrolls nowhere: no reveal, and the map stays put while the overview above it changes', async () => {
  const w = world({ syncRender: true });
  await w.render(); await settle();
  w.toggle().click(); await settle();
  // A layout: the overview above the table is 400 px with a card, 20 px
  // with "Loading…" or the prompt; the page is scrolled by w.scrollY.
  const sec = w.q('analytics-dagi-compare');
  sec.getBoundingClientRect = () => ({ top: 100 + (w.q('analytics-dagi-card') ? 400 : 20) - w.scrollY });
  w.scrollY = 50; // the map in view
  const top0 = sec.getBoundingClientRect().top;
  w.shapes().find((s) => s.key === '0751').handlers.click(); // prompt -> Loading: same height
  assert.strictEqual(sec.getBoundingClientRect().top, top0);
  await settle(); // the card is in: +380 px above the table
  assert.ok(w.q('analytics-dagi-card'), 'no overview');
  assert.strictEqual(sec.getBoundingClientRect().top, top0, 'the table moved by the overview');
  assert.deepStrictEqual(w.scrolls.map((o) => o.top), [380]);
  assert.strictEqual(w.scrolls[0].behavior, 'instant');
  // A second map pick: the card goes (Loading…, -380) inside select(),
  // and comes back; the table stays at each step.
  w.shapes().find((s) => s.key === '0101').handlers.click();
  assert.strictEqual(sec.getBoundingClientRect().top, top0, 'moved while loading');
  await settle();
  assert.strictEqual(sec.getBoundingClientRect().top, top0);
  assert.deepStrictEqual(w.scrolls.map((o) => o.top), [380, -380, 380]);
  assert.strictEqual(w.revealed.length, 0, 'a map tap revealed the overview');
  // A tap on the area already shown does nothing at all.
  w.shapes().find((s) => s.key === '0101').handlers.click(); await settle();
  assert.strictEqual(w.picks.length, 2);
  assert.strictEqual(w.revealed.length, 0);
  // A scroll of the user's own while the overview loads is not undone:
  // only the overview's own change is made up for.
  w.shapes().find((s) => s.key === '0147').handlers.click();
  w.scrollY += 200;
  const mine = sec.getBoundingClientRect().top;
  await settle();
  assert.strictEqual(sec.getBoundingClientRect().top, mine, 'the user\'s scroll was undone');
  // A row tap still reveals the overview (#1069 R1), with no hold.
  const n = w.scrolls.length;
  const tr = w.box.find('analytics-dagi-row').find((t) => t.getAttribute('data-code') === '0580');
  tr.parentNode.fire('click', { target: tr.children[0] });
  await settle();
  assert.strictEqual(w.revealed.length, 1);
  assert.strictEqual(w.scrolls.length, n, 'a row tap was held');
});

test('hide and show again: no new request, the map is kept and resized', async () => {
  const w = world();
  await w.render(); await settle();
  w.toggle().click(); await settle();
  w.toggle().click(); await settle();
  assert.ok(w.q('analytics-dagi-map').hidden);
  assert.ok(!/[?&]map=/.test(w.hash), 'map= kept after hide: ' + w.hash);
  w.toggle().click(); await settle();
  assert.strictEqual(w.polyCalls().length, 1);
  assert.strictEqual(w.leaflet.length, 1, 'a second Leaflet map');
  assert.ok(w.leaflet[0].map.invalidated >= 1, 'not resized after showing');
});

test('a layer change with the map shown loads that layer\'s polygons; without the map it loads none', async () => {
  const w = world();
  await w.render(); await settle();
  const btn = (l) => w.box.all().find((e) => e.getAttribute && e.getAttribute('data-layer') === l);
  btn('region').click(); await settle();
  assert.strictEqual(w.polyCalls().length, 0, 'polygons fetched with the map off');
  w.toggle().click(); await settle();
  assert.deepStrictEqual(w.polyCalls(), ['/api/config/dagi/polygons?layer=region']);
  btn('kommune').click(); await settle();
  assert.deepStrictEqual(w.polyCalls(), ['/api/config/dagi/polygons?layer=region', '/api/config/dagi/polygons?layer=kommune']);
  btn('postnummer').click(); await settle();
  assert.strictEqual(w.polyCalls().length, 3);
  // Postnumre are clipped to land since #1032: their density does not read low from sea.
  const note = w.q('analytics-dagi-legend-note').textContent;
  assert.ok(!/sea/i.test(note), 'a stale "include sea" legend note: ' + note);
});

test('postnumre have no density (owner, 2026-12-02): sorted by name, the map colours by the repeater count', async () => {
  const w = world({ hash: '#/analytics?tab=dagi-areas&layer=postnummer&map=1' });
  await w.render(); await settle();
  const title = w.q('analytics-dagi-legend-title').textContent;
  assert.ok(/^Colour: Repeaters \(/.test(title) && !/100 km²/.test(title), title);
  assert.strictEqual(w.fill('0751'), 'c5', 'Aarhus has the most repeaters');
});

test('a link with map=1 shows the map with the table (the choice is in the URL)', async () => {
  const w = world({ hash: '#/analytics?tab=dagi-areas&layer=kommune&map=1' });
  await w.render(); await settle();
  assert.strictEqual(w.polyCalls().length, 1);
  assert.strictEqual(w.toggle().getAttribute('aria-pressed'), 'true');
});

test('a pick re-renders the tab: the map stays, no new polygon request', async () => {
  const w = world();
  await w.render(); await settle();
  w.toggle().click(); await settle();
  w.entry = { layer: 'kommune', param: 'kommune', code: '0751', name: 'Aarhus', label: 'Aarhus', title: 'Kommune' };
  w.hash = '#/analytics?tab=dagi-areas&layer=kommune&map=1&kommune=0751';
  await w.render(); await settle();
  assert.strictEqual(w.polyCalls().length, 1);
  assert.strictEqual(w.leaflet.length, 1);
});

test('the dark-mode toggle (data-theme, no event) restyles the drawn map: fills and outline follow, no request (F1)', async () => {
  const w = world();
  await w.render(); await settle();
  assert.strictEqual(w.theme.subscribed(), 0, 'subscribed before the map exists');
  w.toggle().click(); await settle();
  assert.strictEqual(w.fill('0147'), 'c5');
  Object.assign(w.vars, { '--dagi-choro-1': 'd1', '--dagi-choro-5': 'd5', '--dagi-choro-none': 'dn', '--text-muted': 'dm' });
  w.theme.flipDarkMode(); await settle();
  assert.strictEqual(w.fill('0147'), 'd5', 'the map kept the light ramp');
  assert.strictEqual(w.fill('0580'), 'd1');
  assert.strictEqual(w.fill('0411'), 'dn');
  assert.ok(w.shapes().every((p) => p.style.color === 'dm'), 'the outline kept the old theme');
  assert.strictEqual(w.polyCalls().length, 1, 'a theme change fetched polygons');
  assert.strictEqual(w.shapes().length, 5, 'a theme change redrew instead of restyling');
});

test('a customizer edit (theme-changed) or a colour-blind preset (cb-preset-changed) restyles the map; an unrelated one does nothing (F1)', async () => {
  const w = world();
  await w.render(); await settle();
  w.toggle().click(); await settle();
  const calls = () => w.shapes().map((p) => p.styleCalls);
  const before = calls();
  w.theme.fire('theme-changed'); await settle();
  assert.deepStrictEqual(calls(), before, 'a theme event that moved no map colour restyled');
  w.vars['--dagi-choro-5'] = 'red';
  w.theme.fire('theme-changed'); await settle();
  assert.strictEqual(w.fill('0147'), 'red', 'a customizer colour did not reach the map');
  w.vars['--dagi-choro-1'] = 'cb1';
  w.theme.fire('cb-preset-changed'); await settle();
  assert.strictEqual(w.fill('0580'), 'cb1', 'a preset colour did not reach the map');
  assert.strictEqual(w.polyCalls().length, 1);
});

test('Show → Hide → Show while the polygons load sends one request, and the map is drawn once (F2)', async () => {
  const w = world({ holdPolygons: true });
  await w.render(); await settle();
  w.toggle().click(); await settle();
  w.toggle().click(); await settle();
  w.toggle().click(); await settle();
  assert.strictEqual(w.polyCalls().length, 1, 'a second polygon request: ' + w.polyCalls());
  w.held.forEach((f) => f()); await settle();
  assert.strictEqual(w.polyCalls().length, 1);
  assert.strictEqual(w.shapes().length, 5, 'drawn twice');
  assert.ok(w.q('analytics-dagi-map-status').hidden, 'still loading');
});

test('a failed polygon request says so and the next tap asks again', async () => {
  const w = world({ failPolygons: true });
  await w.render(); await settle();
  w.toggle().click(); await settle();
  assert.ok(/Could not load the map/.test(w.q('analytics-dagi-map-status').textContent));
  w.toggle().click(); await settle();
  w.toggle().click(); await settle();
  assert.strictEqual(w.polyCalls().length, 2);
});

test('leaving the tab removes the map', async () => {
  const w = world();
  await w.render(); await settle();
  w.toggle().click(); await settle();
  assert.strictEqual(w.theme.subscribed(), 2, 'the map does not watch the theme');
  w.mod.leave();
  assert.ok(w.leaflet[0].map.gone, 'the Leaflet map was not removed');
  assert.strictEqual(w.theme.subscribed(), 0, 'the theme watch outlived the map');
});

test('#1034 a Gaps filter colours the gap areas in --dagi-gap and the rest neutral; a filter change restyles with no request', async () => {
  const w = world({ hash: '#/analytics?tab=dagi-areas&gap=observer&map=1', gaps: { '0147': ['no-observer'], '0580': ['no-observer', 'nothing-heard'], '0411': ['no-observer'] } });
  w.vars['--dagi-gap'] = 'gp';
  await w.render(); await settle();
  assert.deepStrictEqual(w.polyCalls(), ['/api/config/dagi/polygons?layer=kommune']);
  const fills = () => ['0101', '0147', '0411', '0751', '0580'].map(w.fill);
  assert.deepStrictEqual(fills(), ['cn', 'gp', 'gp', 'cn', 'gp']);
  assert.strictEqual(w.q('analytics-dagi-legend-title').textContent, 'Colour: No observer (the gap list)');
  const legend = () => w.box.find('analytics-dagi-legend-item').map((li) => [li.textContent, li.find('analytics-dagi-swatch')[0].classList.contains('swatch-dagi-gap')]);
  assert.deepStrictEqual(legend(), [['No observer (3)', true], ['Has an observer', false]]);
  assert.strictEqual(w.box.find('analytics-dagi-legend-note').length, 0, 'the quantile note in the gap mode');
  const shapes = w.shapes().slice(), calls = w.calls.length;
  const sel = w.box.find('analytics-dagi-gap-select')[0].children.find((c) => c.tagName === 'SELECT');
  sel.value = 'repeater';
  sel.fire('change', { target: sel });
  await settle();
  assert.deepStrictEqual(fills(), ['cn', 'cn', 'cn', 'cn', 'cn'], 'no area here lacks a repeater');
  assert.deepStrictEqual(legend()[0], ['No repeater (0)', true]);
  // A theme change reaches the gap colour too.
  sel.value = 'observer';
  sel.fire('change', { target: sel });
  w.vars['--dagi-gap'] = 'gp2';
  w.theme.fire('theme-changed');
  await settle();
  assert.strictEqual(w.fill('0147'), 'gp2');
  // All areas: the metric ramp again.
  sel.value = '';
  sel.fire('change', { target: sel });
  await settle();
  assert.strictEqual(w.fill('0147'), 'c5');
  assert.ok(/Repeaters \/ 100 km²/.test(w.q('analytics-dagi-legend-title').textContent));
  assert.strictEqual(w.calls.length, calls, 'a request on a gap change: ' + w.calls.slice(calls).join(' '));
  assert.strictEqual(w.shapes().length, shapes.length, 'new shapes');
  assert.ok(w.shapes().every((p, i) => p === shapes[i]), 'a shape was replaced');
  assert.strictEqual(w.leaflet.length, 1, 'a second map');
});

test('#1119 R2: a gap change while the polygons load: when they arrive, the map and the legend show the same (the new) colouring', async () => {
  const gaps = { '0147': ['no-observer', 'no-repeater'], '0580': ['no-observer'] };
  const w = world({ holdPolygons: true, gaps });
  w.vars['--dagi-gap'] = 'gp';
  await w.render(); await settle();
  w.toggle().click(); await settle();
  assert.strictEqual(w.polyCalls().length, 1);
  const sel = w.box.find('analytics-dagi-gap-select')[0].children.find((c) => c.tagName === 'SELECT');
  sel.value = 'repeater';
  sel.fire('change', { target: sel });
  await settle();
  w.held.forEach((f) => f()); await settle();
  assert.strictEqual(w.polyCalls().length, 1, 'a second polygon request');
  const fills = ['0101', '0147', '0411', '0751', '0580'].map(w.fill);
  assert.deepStrictEqual(fills, ['cn', 'gp', 'cn', 'cn', 'cn'], 'the map is not coloured as the gap list');
  assert.strictEqual(w.q('analytics-dagi-legend-title').textContent, 'Colour: No repeater (the gap list)');
  const legend = w.box.find('analytics-dagi-legend-item').map((li) => [li.textContent, li.find('analytics-dagi-swatch')[0].classList.contains('swatch-dagi-gap')]);
  assert.deepStrictEqual(legend, [['No repeater (1)', true], ['Has a repeater', false]], 'the legend does not describe the map');
  assert.strictEqual(w.box.find('analytics-dagi-legend-note').length, 0, 'the quantile note in the gap mode');
});

test('#1119 R2: with no change during the load, the legend is the drawn one (one colouring, no extra restyle)', async () => {
  const w = world({ holdPolygons: true });
  await w.render(); await settle();
  w.toggle().click(); await settle();
  w.held.forEach((f) => f()); await settle();
  assert.strictEqual(w.fill('0147'), 'c5');
  assert.ok(/Repeaters \/ 100 km²/.test(w.q('analytics-dagi-legend-title').textContent));
  assert.ok(w.box.find('analytics-dagi-legend-item').length > 2, 'no ramp in the legend');
});

test('#1119 the map\'s tooltip shows the row\'s population from the table\'s own answer (no request), and the linked credit is under the map', async () => {
  const w = world({ population: { '0751': 375000, '0101': 671714 } });
  await w.render(); await settle();
  w.toggle().click(); await settle();
  const comparisons = w.calls.filter((u) => /dagi-areas\?/.test(u)).length;
  const grp = w.leaflet[0].map.layers.find((l) => l.list);
  const tip = (k) => grp.tooltip(w.shapes().find((p) => p.key === k)).children.map((c) => c.textContent);
  assert.strictEqual(tip('0751')[2], 'Population: 375,000');
  assert.strictEqual(tip('0147')[2], 'Population: —', 'no population: a dash');
  assert.strictEqual(w.calls.filter((u) => /dagi-areas\?/.test(u)).length, comparisons, 'a hover sent a request');
  const mapBox = w.q('analytics-dagi-map');
  const credit = mapBox.find('analytics-dagi-pop-credit')[0];
  assert.ok(credit && !credit.hidden, 'no credit under the map');
  assert.strictEqual(credit.find('analytics-dagi-pop-link')[0].href, 'https://www.statistikbanken.dk/FOLK1A');
  assert.strictEqual(credit.textContent, 'Population: Kilde: Danmarks Statistik');
});

test('index.html loads theme-watch.js and dagi-choropleth.js after dagi-filter.js and before the tab', () => {
  const html = require('fs').readFileSync(require('path').join(__dirname, 'public/index.html'), 'utf8');
  const at = (f) => html.indexOf('<script src="' + f + '?v=__BUST__"');
  assert.ok(at('dagi-choropleth.js') > 0, 'not loaded');
  assert.ok(at('theme-watch.js') > 0 && at('theme-watch.js') < at('heat-gradient.js') && at('theme-watch.js') < at('analytics-dagi-areas.js'), 'theme-watch.js load order');
  assert.ok(at('dagi-filter.js') < at('dagi-choropleth.js') && at('dagi-choropleth.js') < at('analytics-dagi-areas.js'), 'load order');
});

process.on('exit', (code) => {
  if (code === 0 && finished !== queue.length) {
    console.error(`only ${finished} of ${queue.length} tests finished`);
    process.exitCode = 1;
  }
});
(async () => {
  console.log('\n=== Areas (DAGI) Show map (#1002 M3) ===');
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e && e.stack || e)); }
    finished++;
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
