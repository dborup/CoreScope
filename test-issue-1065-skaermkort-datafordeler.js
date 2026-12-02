/* test-issue-1065-skaermkort-datafordeler.js — #1065 M6: the Skærmkort
 * base maps from Datafordeleren's WMS, with a browser key of their own.
 *
 * Dataforsyningen closed topo_skaermkort_DAF on 2026-11-30; the same three
 * layers (dtk_skaermkort, dtk_skaermkort_graa, dtk_skaermkort_daempet) are
 * served in EPSG:3857 by wms.datafordeler.dk/Dkskaermkort/topo_skaermkort/
 * 1.0.0/wms, which takes an API key only as the `apikey` query parameter.
 * Owner decision Q2 (a): the browser fetches the tiles itself with a key
 * from a separate IT-system, map.tiles.providers.datafordeler.apiKey, never
 * the server's map.datafordeler.apiKey (the Go tests pin that side).
 *
 * Contract under test:
 *   G  The Skærmkort styles exist only with map.tiles.providers.datafordeler
 *      .enabled === true and a non-blank string apiKey (exact-case keys).
 *      The Dataforsyningen gate no longer offers them.
 *   W  Each variant is an L.tileLayer.wms at the Datafordeleren service with
 *      the key on the base URL (apikey, URL-encoded, trimmed, once) and the
 *      allow-listed options: its own layer, styles '', image/png,
 *      TRANSPARENT FALSE, WMS 1.3.0, EPSG:3857, 512 px tiles, zoom 6-19.
 *   N  Natur- og Friluftskort is untouched: still api.dataforsyningen.dk
 *      with the Dataforsyningen token, never the Datafordeleren key.
 *   C  The credit links the live Datafordeleren product page.
 *   D  A default naming a Skærmkort style while the gate is off is skipped
 *      and the warning names the Datafordeleren switch.
 *
 * Nothing is fetched and no real key is used.
 *
 * Runs via: node test-issue-1065-skaermkort-datafordeler.js
 */
'use strict';
const vm = require('vm');
const assert = require('assert');
const { makeSandbox, buildControl } = require('./tests/map-overlay-sandbox');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

function plain(v) {
  if (Array.isArray(v)) return Array.from(v, plain);
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v)) o[k] = plain(v[k]);
    return o;
  }
  return v;
}

const KEY = 'e2e-1065-dummy-client-key';
const TOKEN = 'e2e-741-dummy-token';
const SERVICE = 'https://wms.datafordeler.dk/Dkskaermkort/topo_skaermkort/1.0.0/wms';
const NATUR_SERVICE = 'https://api.dataforsyningen.dk/wms/natur_friluftskort';
const DATASET_URL = 'https://datafordeler.dk/dataoversigt/skaermkortet/skaermkortet-klassisk-plus-daempet-plus-graa-wms/';
const LICENSE_URL = 'https://creativecommons.org/licenses/by/4.0/';
const CREDIT = 'Indeholder data fra Klimadatastyrelsen og GeoDanmark, Skærmkort, CC BY 4.0';
const BOUNDS = [[53.015, 2.47842], [58.6403, 17.5578]];
const LAYERS = {
  'dataforsyningen-skaermkort': 'dtk_skaermkort',
  'dataforsyningen-skaermkort-graa': 'dtk_skaermkort_graa',
  'dataforsyningen-skaermkort-daempet': 'dtk_skaermkort_daempet',
  'dataforsyningen-skaermkort-graa-dark': 'dtk_skaermkort_graa',
};
const SK_IDS = Object.keys(LAYERS).sort();
const DARK_IDS = ['dataforsyningen-skaermkort-graa-dark'];
const NATUR_ID = 'dataforsyningen-natur-friluft';
const DAF = { enabled: true, apiKey: KEY };
const DFS = { enabled: true, token: TOKEN };
const cfg = (providers, extra) => ({ tiles: Object.assign({ providers }, extra || {}) });

const offered = (mapCfg) => Object.keys(makeSandbox({ mapCfg }).window.MC_TILE_PROVIDERS)
  .filter(id => id.indexOf('dataforsyningen-') === 0).sort();

// ── G ─────────────────────────────────────────────────────────────────────
console.log('\n── #1065 M6 G: Skærmkort only with the Datafordeleren key ──');

test('G on: the four Skærmkort styles, and not Natur', () => {
  assert.deepStrictEqual(offered(cfg({ datafordeler: DAF })), SK_IDS);
});

test('G the Dataforsyningen gate alone no longer offers Skærmkort (its service is closed)', () => {
  assert.deepStrictEqual(offered(cfg({ dataforsyningen: DFS })), [NATUR_ID]);
});

test('G both gates: Skærmkort and Natur', () => {
  assert.deepStrictEqual(offered(cfg({ dataforsyningen: DFS, datafordeler: DAF })), SK_IDS.concat([NATUR_ID]).sort());
});

const NEAR_MISSES = {
  'no key': { enabled: true },
  'empty key': { enabled: true, apiKey: '' },
  'blank key': { enabled: true, apiKey: '   ' },
  'numeric key': { enabled: true, apiKey: 42 },
  'key object': { enabled: true, apiKey: { value: KEY } },
  'enabled false': { enabled: false, apiKey: KEY },
  'no enabled': { apiKey: KEY },
  'enabled "true"': { enabled: 'true', apiKey: KEY },
  'enabled 1': { enabled: 1, apiKey: KEY },
  'apikey (wrong case)': { enabled: true, apikey: KEY },
  'ApiKey (wrong case)': { enabled: true, ApiKey: KEY },
  'APIKEY (wrong case)': { enabled: true, APIKEY: KEY },
  'token instead of apiKey': { enabled: true, token: KEY },
  'Enabled (wrong case)': { Enabled: true, apiKey: KEY },
};
for (const name of Object.keys(NEAR_MISSES)) {
  test('G ' + name + ' → hidden', () => {
    assert.deepStrictEqual(offered(cfg({ datafordeler: NEAR_MISSES[name] })), []);
  });
}

test('G a wrong-case or malformed provider block → hidden, and the registry still loads', () => {
  for (const k of ['Datafordeler', 'DATAFORDELER', 'dataFordeler']) {
    const providers = {}; providers[k] = DAF;
    assert.deepStrictEqual(offered(cfg(providers)), [], k);
  }
  for (const d of ['x', 5, true, null, [KEY]]) {
    const ctx = makeSandbox({ mapCfg: cfg({ datafordeler: d }) });
    assert.deepStrictEqual(Object.keys(ctx.window.MC_TILE_PROVIDERS).filter(id => id.indexOf('dataforsyningen-') === 0), [], JSON.stringify(d));
    assert.ok(ctx.window.MC_TILE_PROVIDERS['osm-standard'], 'fallback offered for ' + JSON.stringify(d));
  }
});

test('G the gate follows config that lands after load, both ways', () => {
  const ctx = makeSandbox({ mapCfg: { tiles: {} } });
  assert.ok(!ctx.window.MC_TILE_PROVIDERS['dataforsyningen-skaermkort']);
  ctx.window.MC_MAP_CFG = cfg({ datafordeler: DAF });
  ctx.window.MC_initTileRegistry(true);
  assert.ok(ctx.window.MC_TILE_PROVIDERS['dataforsyningen-skaermkort'], 'on once the key arrives');
  ctx.window.MC_MAP_CFG = cfg({ datafordeler: { enabled: true, apiKey: '' } });
  ctx.window.MC_initTileRegistry(true);
  assert.ok(!ctx.window.MC_TILE_PROVIDERS['dataforsyningen-skaermkort'], 'hidden again without it');
});

test('G every Skærmkort style is a datafordeler style; Natur stays dataforsyningen', () => {
  const reg = makeSandbox({ mapCfg: cfg({ dataforsyningen: DFS, datafordeler: DAF }) }).window.MC_TILE_PROVIDERS;
  for (const id of SK_IDS) assert.strictEqual(reg[id].provider, 'datafordeler', id);
  assert.strictEqual(reg[NATUR_ID].provider, 'dataforsyningen');
});

test('G the layer control keeps Skærmkort in the Denmark group, next to Natur (#845)', () => {
  const w = makeSandbox({ mapCfg: cfg({ dataforsyningen: DFS, datafordeler: DAF }) }).window;
  for (const id of SK_IDS.concat([NATUR_ID])) {
    assert.strictEqual(w.MC_LayerGroups.isDenmarkBase(id, w.MC_TILE_PROVIDERS), true, id);
  }
  assert.deepStrictEqual(Array.from(w.MC_LayerGroups.themeBaseIds(w.MC_TILE_PROVIDERS, false).denmark).sort(),
    [NATUR_ID, 'dataforsyningen-skaermkort', 'dataforsyningen-skaermkort-daempet', 'dataforsyningen-skaermkort-graa']);
});

// ── W ─────────────────────────────────────────────────────────────────────
console.log('\n── #1065 M6 W: each variant is the Datafordeleren WMS with apikey ──');

function controlOf(id, mapCfg) {
  const ctx = makeSandbox({ mapCfg, theme: DARK_IDS.includes(id) ? 'dark' : 'light' });
  return { ctx, layer: buildControl(ctx, true).ctl.base[id] };
}
function expectedOptions(ctx, id) {
  return {
    attribution: ctx.window.MC_TILE_PROVIDERS[id].attribution,
    maxZoom: 19, layers: LAYERS[id], styles: '', format: 'image/png', transparent: 'FALSE',
    version: '1.3.0', crs: ctx.L.CRS.EPSG3857, tileSize: 512, zoomOffset: -1, minZoom: 6,
    bounds: ctx.L.latLngBounds(BOUNDS),
  };
}

for (const id of SK_IDS) {
  test('W ' + id + ': ' + LAYERS[id] + ' at the Datafordeleren WMS, 512 px, EPSG:3857, WMS 1.3.0', () => {
    const { ctx, layer } = controlOf(id, cfg({ dataforsyningen: DFS, datafordeler: DAF }));
    assert.ok(layer, id + ' is in the layer control');
    assert.strictEqual(layer.kind, 'wms');
    assert.strictEqual(layer._url, SERVICE + '?apikey=' + KEY);
    assert.deepStrictEqual(plain(layer.options), plain(expectedOptions(ctx, id)));
  });
}

test('W the key is URL-encoded, trimmed and on the base URL exactly once; no token', () => {
  const raw = ' a b&c=d/é?apikey=x ';
  const { layer } = controlOf('dataforsyningen-skaermkort', cfg({ dataforsyningen: DFS, datafordeler: { enabled: true, apiKey: raw } }));
  const url = layer._url;
  assert.strictEqual(url, SERVICE + '?apikey=' + encodeURIComponent(raw.trim()));
  assert.strictEqual(url.split('?').length, 2, 'one query string');
  assert.strictEqual((url.match(/[?&]apikey=/gi) || []).length, 1, 'one apikey parameter');
  assert.ok(!/token/i.test(url), 'the Dataforsyningen token is never sent to Datafordeleren: ' + url);
});

test('W the key is not a Leaflet option (it would become a second, renamed parameter)', () => {
  for (const id of SK_IDS) {
    const o = controlOf(id, cfg({ datafordeler: DAF })).layer.options;
    for (const k of Object.keys(o)) assert.ok(!/key|token/i.test(k), id + ': option ' + k);
  }
});

test('W getTileSpec() of a selected style carries the same resolved descriptor', () => {
  for (const [theme, id] of [['light', 'dataforsyningen-skaermkort-graa'], ['dark', 'dataforsyningen-skaermkort-graa-dark']]) {
    const ctx = makeSandbox({ theme, mapCfg: cfg({ datafordeler: DAF }, theme === 'light' ? { lightDefault: id } : { darkDefault: id }) });
    const spec = ctx.window.MC_getTileSpec(theme);
    assert.strictEqual(spec.id, id);
    assert.deepStrictEqual(plain(spec.wms), {
      url: SERVICE + '?apikey=' + KEY, layers: 'dtk_skaermkort_graa',
      tileSize: 512, zoomOffset: -1, minZoom: 6, maxZoom: 19, bounds: BOUNDS,
    }, theme);
    ctx.__spec = spec;
    const layer = vm.runInContext('window.MC_createBaseLayer(__spec, { maxZoom: 19 })', ctx);
    assert.strictEqual(layer._url, SERVICE + '?apikey=' + KEY, theme);
    assert.strictEqual(layer.options.crs, ctx.L.CRS.EPSG3857, theme);
    assert.strictEqual(layer.options.tileSize, 512, theme);
  }
});

test('W a rotated key applies on the next config, with no stale URL', () => {
  const ctx = makeSandbox({ mapCfg: cfg({ datafordeler: DAF }, { lightDefault: 'dataforsyningen-skaermkort' }) });
  ctx.window.MC_MAP_CFG = cfg({ datafordeler: { enabled: true, apiKey: 'rotated' } }, { lightDefault: 'dataforsyningen-skaermkort' });
  ctx.window.MC_initTileRegistry(true);
  assert.strictEqual(ctx.window.MC_getTileSpec('light').wms.url, SERVICE + '?apikey=rotated');
});

// ── N ─────────────────────────────────────────────────────────────────────
console.log('\n── #1065 M6 N: Natur- og Friluftskort is untouched ──');

test('N Natur stays on Dataforsyningen with the token, never the Datafordeleren key', () => {
  const { layer } = controlOf(NATUR_ID, cfg({ dataforsyningen: DFS, datafordeler: DAF }));
  assert.strictEqual(layer._url, NATUR_SERVICE + '?token=' + TOKEN);
  assert.strictEqual(layer.options.layers, 'Natur_Friluft_basis');
  assert.ok(layer._url.indexOf(KEY) < 0 && !/apikey/i.test(layer._url), layer._url);
});

test('N the Datafordeleren key alone does not offer Natur', () => {
  assert.ok(!makeSandbox({ mapCfg: cfg({ datafordeler: DAF }) }).window.MC_TILE_PROVIDERS[NATUR_ID]);
});

// ── C ─────────────────────────────────────────────────────────────────────
console.log('\n── #1065 M6 C: the credit links the live product page ──');

test('C every Skærmkort style credits Klimadatastyrelsen and GeoDanmark with the Datafordeleren page', () => {
  const ctx = makeSandbox({ mapCfg: cfg({ datafordeler: DAF }) });
  const want = 'Indeholder data fra Klimadatastyrelsen og GeoDanmark, ' +
    '<a href="' + DATASET_URL + '" target="_blank" rel="noopener noreferrer">Skærmkort</a>, ' +
    '<a href="' + LICENSE_URL + '" target="_blank" rel="noopener noreferrer license">CC BY 4.0</a>';
  for (const id of SK_IDS) {
    const html = ctx.window.MC_TILE_PROVIDERS[id].attribution;
    assert.strictEqual(html, want, id);
    assert.strictEqual(html.replace(/<[^>]+>/g, ''), CREDIT, id);
    assert.ok(html.indexOf('dataforsyningen.dk/data/962') < 0, 'the dead page is gone');
  }
});

const GEODANMARK = { sourceName: '@geodanmark', sourceUrl: 'https://www.geodanmark.dk/home/vejledninger/vilkaar-for-data-anvendelse/' };

test('C with the server\'s GeoDanmark source the handle leads the links, to the terms page, as on the orthophoto', () => {
  const ctx = makeSandbox({ mapCfg: cfg({ datafordeler: DAF }), geoDanmark: GEODANMARK });
  const want = 'Indeholder data fra Klimadatastyrelsen og GeoDanmark (' +
    '<a href="' + GEODANMARK.sourceUrl + '" target="_blank" rel="noopener noreferrer">@geodanmark</a>), ' +
    '<a href="' + DATASET_URL + '" target="_blank" rel="noopener noreferrer">Skærmkort</a>, ' +
    '<a href="' + LICENSE_URL + '" target="_blank" rel="noopener noreferrer license">CC BY 4.0</a>';
  for (const id of SK_IDS) assert.strictEqual(ctx.window.MC_TILE_PROVIDERS[id].attribution, want, id);
});

test('C the GeoDanmark source leaves the Natur credit alone', () => {
  const plainCtx = makeSandbox({ mapCfg: cfg({ dataforsyningen: DFS }) });
  const ctx = makeSandbox({ mapCfg: cfg({ dataforsyningen: DFS }), geoDanmark: GEODANMARK });
  assert.strictEqual(ctx.window.MC_TILE_PROVIDERS[NATUR_ID].attribution, plainCtx.window.MC_TILE_PROVIDERS[NATUR_ID].attribution);
  assert.ok(ctx.window.MC_TILE_PROVIDERS[NATUR_ID].attribution.indexOf('geodanmark') < 0);
});

test('C a malformed GeoDanmark source keeps the credit as it was (no link, no handle)', () => {
  for (const g of [null, {}, { sourceName: '' , sourceUrl: GEODANMARK.sourceUrl }, { sourceName: 5, sourceUrl: GEODANMARK.sourceUrl },
    { sourceName: '@geodanmark', sourceUrl: 'javascript:alert(1)' }, { sourceName: '@geodanmark' }, 'x']) {
    const ctx = makeSandbox({ mapCfg: cfg({ datafordeler: DAF }), geoDanmark: g });
    const html = ctx.window.MC_TILE_PROVIDERS['dataforsyningen-skaermkort'].attribution;
    assert.strictEqual(html.replace(/<[^>]+>/g, ''), CREDIT, JSON.stringify(g));
  }
});

test('C the handle is text, never markup', () => {
  const ctx = makeSandbox({ mapCfg: cfg({ datafordeler: DAF }), geoDanmark: { sourceName: '<b>x</b>', sourceUrl: GEODANMARK.sourceUrl } });
  const html = ctx.window.MC_TILE_PROVIDERS['dataforsyningen-skaermkort'].attribution;
  assert.ok(html.indexOf('<b>') < 0 && html.indexOf('&lt;b&gt;x&lt;/b&gt;') > 0, html);
});

// ── D ─────────────────────────────────────────────────────────────────────
console.log('\n── #1065 M6 D: a gated-off Skærmkort default names the Datafordeleren switch ──');

function warningsFor(mapCfg) {
  const warned = [];
  const orig = console.warn;
  console.warn = (m) => warned.push(String(m));
  let ctx;
  try { ctx = makeSandbox({ mapCfg }); } finally { console.warn = orig; }
  return { ctx, warned };
}

test('D a Skærmkort default with only the Dataforsyningen token falls back and names the key', () => {
  const { ctx, warned } = warningsFor(cfg({ dataforsyningen: DFS },
    { darkDefault: 'dataforsyningen-skaermkort-graa-dark', lightDefault: 'dataforsyningen-skaermkort' }));
  assert.strictEqual(ctx.window.MC_getTileSpec('light').id, 'osm-standard');
  assert.strictEqual(ctx.window.MC_getTileSpec('dark').id, 'osm-dark');
  assert.strictEqual(warned.length, 2, warned.join('\n'));
  for (const w of warned) {
    assert.ok(w.indexOf('map.tiles.providers.datafordeler.enabled') >= 0, w);
    assert.ok(w.indexOf('map.tiles.providers.datafordeler.apiKey') >= 0, w);
    assert.ok(w.indexOf('dataforsyningen.token') < 0, w);
  }
});

test('D a Natur default still names the Dataforsyningen switch', () => {
  const { warned } = warningsFor(cfg({ datafordeler: DAF }, { lightDefault: NATUR_ID }));
  assert.strictEqual(warned.length, 1, warned.join('\n'));
  assert.ok(warned[0].indexOf('map.tiles.providers.dataforsyningen.token') >= 0, warned[0]);
});

test('D an enabled Skærmkort default is used, with no warning', () => {
  const { ctx, warned } = warningsFor(cfg({ datafordeler: DAF }, { lightDefault: 'dataforsyningen-skaermkort-daempet' }));
  assert.strictEqual(ctx.window.MC_getTileSpec('light').id, 'dataforsyningen-skaermkort-daempet');
  assert.deepStrictEqual(warned, []);
});

console.log('\n═══════════════════════════════════════');
console.log('  #1065 M6 Skærmkort (Datafordeleren): ' + passed + ' passed, ' + failed + ' failed');
console.log('═══════════════════════════════════════');
if (failed) process.exit(1);
