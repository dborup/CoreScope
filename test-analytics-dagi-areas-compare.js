/**
 * Unit tests for the #1002 M2 comparison in public/analytics-dagi-areas.js:
 * the table of every DAGI area of one layer, its sort, its deep link, the
 * row tap, and the one repeater-density convention.
 *
 * The real file runs in a vm sandbox (tests/fake-dom.js) with the real
 * url-state.js and the real DagiFilter.compareNames (dagi-filter.js). The
 * API answers are in GET /api/analytics/dagi-areas' shape (curled from a
 * local server, synthetic numbers).
 */
'use strict';
const assert = require('assert');
const URLState = require('./public/url-state.js');
const { makeDoc, loadPublic, flush } = require('./tests/fake-dom');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }

// The real Danish collation helper, from the real dagi-filter.js.
const realDagi = loadPublic('dagi-filter.js', { document: makeDoc(), Intl, fetch: () => new Promise(() => {}), localStorage: { getItem: () => null, setItem() {}, removeItem() {} } }).DagiFilter;

function row(code, name, over) {
  return Object.assign({ code, name, areaKm2: 100, nodes: 0, repeaters: 0, activeRepeaters: 0, rooms: 0, companions: 0, sensors: 0, otherRoles: 0, active: 0, degraded: 0,
    silent: 0, new7d: 0, observers: 0, heard: 0, relayed: 0, avgHopsHeard: null, avgHopsRelayed: null, repeatersPer100Km2: 0, observersPer100Km2: 0, gaps: ['no-nodes', 'no-repeater', 'no-observer'] }, over || {}); // #1034: an empty area misses both
}

function kommuner() {
  return {
    layer: 'kommune', param: 'kommune', generatedAt: '2026-12-01T10:00:00Z', windowFrom: '2026-11-30T10:00:00Z', windowTo: '2026-12-01T10:00:00Z',
    partialWindow: false, coveredHours: 24, credit: 'DAGI credit', totals: { nodes: 120, unpositioned: 3, outsideDenmark: 2 },
    rows: [
      row('0101', 'København', { nodes: 30, repeaters: 22, activeRepeaters: 19, areaKm2: 90.1, repeatersPer100Km2: 19 / 0.901, observers: 4, heard: 900, active: 20, gaps: undefined }),
      row('0147', 'Frederiksberg', { nodes: 5, repeaters: 4, activeRepeaters: 4, areaKm2: 8.7, repeatersPer100Km2: 4 / 0.087, heard: 300, active: 4, gaps: ['no-observer'] }),
      row('0411', 'Christiansø', { outsideKommune: true, nodes: 1, repeaters: 1, activeRepeaters: 1, areaKm2: 0.35, repeatersPer100Km2: null, observersPer100Km2: null, gaps: ['no-observer', 'nothing-heard'] }),
      row('0751', 'Aarhus', { nodes: 80, repeaters: 71, activeRepeaters: 60, areaKm2: 468.9, repeatersPer100Km2: 60 / 4.689, observers: 12, heard: 14233, active: 64, avgHopsHeard: 4.24, gaps: undefined }),
      row('0580', 'Aabenraa', { nodes: 4, repeaters: 4, activeRepeaters: 4, areaKm2: 940, repeatersPer100Km2: 4 / 9.4, heard: 0, gaps: ['no-observer', 'nothing-heard'] }),
      row('0727', 'Odder', { areaKm2: 224 }),
      row('0400', 'Bornholm', { areaKm2: 588 }),
    ],
  };
}

function overviewOf(r) {
  return { layer: 'kommune', param: 'kommune', generatedAt: '', windowFrom: '', windowTo: '', partialWindow: false, coveredHours: 24, credit: 'c', row: r,
    heardPerHour: new Array(24).fill(0), relayedPerHour: new Array(24).fill(0), busiestRepeaters: [], totals: { nodes: 120, unpositioned: 3, outsideDenmark: 2 } };
}

// A world: the module, a container, a fake DagiFilter, a fetch that answers
// from a table, and a hash.
function world(opts) {
  opts = opts || {};
  const doc = makeDoc();
  let made = 0;
  const create = doc.createElement;
  doc.createElement = (t) => { if (t === 'tr') made++; return create(t); };
  const calls = [];
  const picks = [];
  const w = {
    doc, calls, picks, hash: opts.hash || '#/analytics?tab=dagi-areas',
    entry: opts.entry === undefined ? null : opts.entry,
    answers: opts.answers || {},
    hold: false, held: [], // w.hold: comparison answers wait in w.held until called
    get made() { return made; },
  };
  const dagi = {
    enabled: () => Promise.resolve(true),
    ready: () => Promise.resolve(),
    selectedEntry: () => w.entry,
    queryString: () => (w.entry ? '&' + w.entry.param + '=' + w.entry.code : ''),
    creditElement: () => { const c = doc.createElement('div'); c.className = 'dagi-credit'; return c; },
    compareNames: realDagi.compareNames,
    select: (sel) => { picks.push(sel); return true; },
  };
  if (opts.labelFor) dagi.labelFor = opts.labelFor;
  if (opts.gapLinks) dagi.gapLinks = () => opts.gapLinks;
  w.dagi = dagi;
  w.fetch = (url) => fetch(url);
  const fetch = (url) => {
    calls.push(url);
    const m = /dagi-areas\?layer=(\w+)/.exec(url);
    let body;
    if (m) body = w.answers[m[1]] || Object.assign(kommuner(), { layer: m[1] });
    else body = Object.assign(overviewOf(kommuner().rows[3]), opts.overviewGeneratedAt ? { generatedAt: opts.overviewGeneratedAt } : {});
    if (opts.holdComparison && m) return new Promise(() => {});
    if (w.fail && m) return Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) });
    if (w.hold && m) return new Promise((res) => { w.held.push(() => res({ ok: true, status: 200, json: () => Promise.resolve(JSON.parse(JSON.stringify(body))) })); });
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(JSON.parse(JSON.stringify(body))) });
  };
  const perf = [];
  const perfOpts = [];
  w.mod = loadPublic('analytics-dagi-areas.js', Object.assign({ document: doc, URLState, performance: { now: () => 1000, mark() {}, measure(n, o) { perf.push(n); perfOpts.push(o); } } }, opts.globals || {})).AnalyticsDagiAreas;
  w.perf = perf;
  w.perfOpts = perfOpts;
  w.revealed = [];
  w.box = doc.createElement('div');
  w.render = () => w.mod.render(w.box, { doc, dagi, fetch, urlState: URLState, getHash: () => w.hash, setHash: (h) => { w.hash = h; }, reveal: (n) => w.revealed.push(n) });
  w.trs = () => w.box.find('analytics-dagi-row');
  w.codes = () => w.trs().map((tr) => tr.getAttribute('data-code'));
  w.cell = (code, k) => {
    const tr = w.trs().find((t) => t.getAttribute('data-code') === code);
    const td = tr && tr.children.find((c) => c.getAttribute('data-k') === k);
    return td || null;
  };
  // Events do not bubble in the fake DOM: a tap is fired on the tbody (the
  // delegate) with the tapped element as its target, as a browser does.
  w.tap = (code, cls) => {
    const tr = w.trs().find((t) => t.getAttribute('data-code') === code);
    const target = cls ? tr.find(cls)[0] : tr.children[tr.children.length - 1];
    tr.parentNode.fire('click', { target });
  };
  w.header = (k) => w.box.all().find((e) => e.tagName === 'TH' && e.getAttribute('data-k') === k);
  return w;
}

async function settle() { for (let i = 0; i < 8; i++) await flush(); }

/* ---------- the density convention ---------- */

test('density: two decimals everywhere, a dash for none', () => {
  const t = world().mod._test;
  assert.strictEqual(t.fmtDensity(83 / 86.49), '0.96');
  assert.strictEqual(t.fmtDensity(15.1414), '15.14');
  assert.strictEqual(t.fmtDensity(0), '0.00');
  assert.strictEqual(t.fmtDensity(null), '—');
  assert.strictEqual(t.fmtDensity(undefined), '—');
});

test('density tooltip: how it is computed, with the area\'s own numbers', () => {
  const t = world().mod._test;
  const s = t.densityTitle({ repeaters: 90, activeRepeaters: 83, areaKm2: 8649.2, repeatersPer100Km2: 83 / 86.492 });
  assert.ok(s.includes(t.DENSITY_HOW), s);
  assert.ok(/the active repeaters with a position in the area \(not degraded or silent\)/.test(t.DENSITY_HOW), t.DENSITY_HOW);
  assert.ok(/DAGI land area in units of 100 km²/.test(t.DENSITY_HOW), t.DENSITY_HOW);
  assert.ok(s.includes('83 active repeaters ÷ 86.49 (8,649 km²) = 0.96'), s);
  assert.ok(s.includes('7 inactive'), 'the inactive ones are named: ' + s);
  assert.ok(/unrounded/.test(s), s);
  assert.ok(t.densityTitle({ repeaters: 1, activeRepeaters: 1, areaKm2: 200, repeatersPer100Km2: 0.5 }).includes('1 active repeater ÷ 2.00 (200 km²) = 0.50'));
  const chr = t.densityTitle({ outsideKommune: true, repeaters: 1, areaKm2: 0.35, repeatersPer100Km2: null });
  assert.ok(/Christiansø is outside the kommune division/.test(chr), chr);
});

test('N2: the Christiansø text is keyed on the area, not on a missing density', () => {
  const t = world().mod._test;
  const other = t.densityTitle({ name: 'Nowhere', repeaters: 0, areaKm2: 0, repeatersPer100Km2: null });
  assert.ok(!/Christiansø/.test(other), other);
  assert.ok(/No density for this area/.test(other) && other.includes(t.DENSITY_HOW), other);
  // Christiansø keeps its text even if a density ever came with it.
  assert.ok(/Christiansø/.test(t.densityTitle({ outsideKommune: true, repeaters: 1, areaKm2: 0.35, repeatersPer100Km2: 285.7 })));
});

test('the overview density card uses the same convention and the tooltip', async () => {
  const w = world({ entry: { layer: 'kommune', param: 'kommune', code: '0751', name: 'Aarhus', label: 'Aarhus', title: 'Kommune' } });
  await w.render();
  await settle();
  const card = w.box.all().find((e) => e.getAttribute('data-stat') === 'density');
  assert.strictEqual(card.children[0].textContent, (60 / 4.689).toFixed(2));
  assert.ok(card.getAttribute('title').includes('60 active repeaters ÷ 4.69 (469 km²)'), card.getAttribute('title'));
});

/* ---------- active-only density, no density for postnumre (owner, 2026-12-02) ---------- */

function postnumre() {
  return Object.assign(kommuner(), {
    layer: 'postnummer', param: 'postnr',
    rows: [
      row('8000', 'Aarhus C', { nodes: 12, repeaters: 12, activeRepeaters: 9, areaKm2: 12.3, repeatersPer100Km2: null, observersPer100Km2: null, heard: 500, gaps: undefined }),
      row('1050', 'København K', { group: true, nodes: 3, repeaters: 2, activeRepeaters: 2, areaKm2: 6.6, repeatersPer100Km2: null, observersPer100Km2: null, heard: 900, gaps: undefined }),
      row('4970', 'Rødby', { nodes: 1, repeaters: 1, activeRepeaters: 0, areaKm2: 210, repeatersPer100Km2: null, observersPer100Km2: null, heard: 0 }),
    ],
  });
}

test('the repeaters cell keeps the total and names the inactive ones; it sorts on the total', async () => {
  const w = world();
  await w.render();
  await settle();
  assert.strictEqual(w.cell('0101', 'repeaters').textContent, '22 (3 inactive)');
  assert.strictEqual(w.cell('0751', 'repeaters').textContent, '71 (11 inactive)');
  assert.strictEqual(w.cell('0147', 'repeaters').textContent, '4', 'none inactive: the plain count');
  assert.strictEqual(w.cell('0727', 'repeaters').textContent, '0');
  w.header('repeaters').children[0].click();
  assert.deepStrictEqual(w.codes().slice(0, 2), ['0751', '0101'], 'sorted on the total');
  const t = w.mod._test;
  assert.strictEqual(t.metricFormat('repeaters')(12), '12', 'a legend value has no inactive part');
  assert.strictEqual(t.inactiveRepeaters({ repeaters: 5, activeRepeaters: 7 }), 0, 'never negative');
  assert.strictEqual(t.inactiveRepeaters({ repeaters: 5 }), 0, 'no active count: no inactive part');
});

test('the overview: the repeaters card names the inactive ones; a postnummer has no density card', async () => {
  const kom = world({ entry: { layer: 'kommune', param: 'kommune', code: '0751', name: 'Aarhus', label: 'Aarhus', title: 'Kommune' } });
  await kom.render();
  await settle();
  const card = (w, k) => w.box.all().find((e) => e.getAttribute('data-stat') === k);
  assert.ok(card(kom, 'repeaters').textContent.includes('11 inactive'), card(kom, 'repeaters').textContent);
  assert.strictEqual(card(kom, 'repeaters').children[0].textContent, '71');
  assert.ok(card(kom, 'density'));
  const t = kom.mod._test;
  const pn = Object.assign({}, postnumre().rows[0]);
  const keys = t.statCards({ layer: 'postnummer', coveredHours: 24, row: pn }).map((c) => c[0]);
  assert.ok(keys.indexOf('density') < 0, 'a postnummer density card: ' + keys);
  assert.ok(keys.indexOf('repeaters') >= 0);
  const kkeys = t.statCards({ layer: 'kommune', coveredHours: 24, row: kommuner().rows[0] }).map((c) => c[0]);
  assert.ok(kkeys.indexOf('density') >= 0, 'a kommune lost its density card');
});

test('postnummer layer: no density column, sort option or map metric; the counts, sorting and note still work', async () => {
  const w = world({ hash: '#/analytics?tab=dagi-areas&layer=postnummer&sort=repeatersPer100Km2', answers: { postnummer: postnumre() } });
  await w.render();
  await settle();
  const t = w.mod._test;
  const table = w.box.find('analytics-dagi-table')[0];
  assert.strictEqual(table.getAttribute('data-layer'), 'postnummer');
  assert.strictEqual(table.getAttribute('data-sort'), 'repeaters', 'a density link falls back to the repeater count');
  assert.deepStrictEqual(w.codes(), ['8000', '1050', '4970']);
  assert.strictEqual(w.cell('8000', 'repeaters').textContent, '12 (3 inactive)');
  assert.strictEqual(w.cell('4970', 'repeaters').textContent, '1 (1 inactive)');
  const sel = w.box.find('analytics-dagi-sort-select')[0].children.find((c) => c.tagName === 'SELECT');
  const opt = sel.children.find((o) => o.value === 'repeatersPer100Km2');
  assert.ok(opt.hidden && opt.disabled, 'the density option is offered for postnumre');
  // #1034 M2: the gap columns are offered only with a gap filter.
  const gapOnly = t.METRICS.filter((m) => m.gap).map((m) => m.key);
  assert.ok(sel.children.filter((o) => o.value !== 'repeatersPer100Km2' && !gapOnly.includes(o.value)).every((o) => !o.hidden && !o.disabled));
  assert.ok(sel.children.filter((o) => gapOnly.includes(o.value)).every((o) => o.hidden && o.disabled), 'a gap column offered without a gap');
  const note = w.box.find('analytics-dagi-density-note')[0].textContent;
  assert.ok(/Postnumre have no density/.test(note) && !note.includes(t.DENSITY_HOW), note);
  // A density sort cannot be reached; the other sorts work.
  w.header('repeatersPer100Km2').children[0].click();
  assert.strictEqual(table.getAttribute('data-sort'), 'repeaters');
  w.header('heard').children[0].click();
  assert.deepStrictEqual(w.codes(), ['1050', '8000', '4970']);
  assert.strictEqual(t.mapMetric('name', 'postnummer'), 'repeaters');
  assert.strictEqual(t.mapMetric('repeatersPer100Km2', 'postnummer'), 'repeaters');
  assert.strictEqual(t.mapMetric('heard', 'postnummer'), 'heard');
  assert.strictEqual(t.mapMetric('name', 'kommune'), 'repeatersPer100Km2');
  assert.strictEqual(t.mapMetric('repeatersPer100Km2', 'region'), 'repeatersPer100Km2');
  assert.strictEqual(t.LAYERS.filter(t.hasDensity).join(','), 'region,landsdel,kommune');
  // Back to kommuner: the density is there again.
  w.box.all().find((e) => e.getAttribute && e.getAttribute('data-layer') === 'kommune' && e.tagName === 'BUTTON').click();
  await settle();
  assert.strictEqual(table.getAttribute('data-layer'), 'kommune');
  assert.ok(!opt.hidden && !opt.disabled);
  assert.ok(w.box.find('analytics-dagi-density-note')[0].textContent.includes(t.DENSITY_HOW));
  sel.value = 'repeatersPer100Km2';
  sel.fire('change', { target: sel });
  assert.strictEqual(table.getAttribute('data-sort'), 'repeatersPer100Km2');
  // A switch to postnumre with the density sort writes the fallback.
  w.box.all().find((e) => e.getAttribute && e.getAttribute('data-layer') === 'postnummer' && e.tagName === 'BUTTON').click();
  await settle();
  assert.strictEqual(table.getAttribute('data-sort'), 'repeaters');
  assert.ok(/layer=postnummer/.test(w.hash) && /sort=repeaters(&|$)/.test(w.hash), w.hash);
});

test('style.css hides the density column for the postnummer layer (header and cells)', () => {
  const css = require('fs').readFileSync(require('path').join(__dirname, 'public/style.css'), 'utf8');
  assert.ok(/\.analytics-dagi-table\[data-layer="postnummer"\] \[data-k="repeatersPer100Km2"\]\s*\{\s*display:\s*none;?\s*\}/.test(css), 'no hide rule');
});

/* ---------- sorting ---------- */

test('sort: ties by name with Danish collation, stable; numbers high first; null density last', () => {
  const t = world().mod._test;
  const rows = [row('1', 'Aabenraa'), row('2', 'Ærø'), row('3', 'Odder'), row('4', 'Østerbro'), row('5', 'Zealand')];
  const order = (key, rs) => JSON.parse(JSON.stringify(t.sortOrder(rs, key, realDagi.compareNames))).map((i) => rs[i].name);
  assert.deepStrictEqual(order('nodes', rows), ['Odder', 'Zealand', 'Ærø', 'Østerbro', 'Aabenraa'], 'ties by Danish collation (aa is å, last)');
  assert.deepStrictEqual(order('name', rows), ['Odder', 'Zealand', 'Ærø', 'Østerbro', 'Aabenraa']);
  const k = kommuner().rows;
  assert.deepStrictEqual(order('repeatersPer100Km2', k), ['Frederiksberg', 'København', 'Aarhus', 'Aabenraa', 'Bornholm', 'Odder', 'Christiansø']);
  assert.deepStrictEqual(order('heard', k).slice(0, 3), ['Aarhus', 'København', 'Frederiksberg']);
  // Two names that tie on collation keep their code order (stable).
  const same = [row('0002', 'Same'), row('0001', 'Same')];
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.sortOrder(same, 'nodes', realDagi.compareNames))), [1, 0]);
});

test('sort on the unrounded value: 0.9649 above 0.9601, both shown as 0.96', () => {
  const t = world().mod._test;
  const rs = [row('1', 'A', { repeatersPer100Km2: 0.9601 }), row('2', 'B', { repeatersPer100Km2: 0.9649 })];
  assert.strictEqual(t.fmtDensity(rs[0].repeatersPer100Km2), t.fmtDensity(rs[1].repeatersPer100Km2));
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.sortOrder(rs, 'repeatersPer100Km2', realDagi.compareNames))), [1, 0]);
});

/* ---------- deep link ---------- */

test('layer and sort round-trip through the URL; bad values fall back', () => {
  const t = world().mod._test;
  for (const layer of t.LAYERS) {
    for (const m of t.METRICS.filter((x) => !x.gap)) { // the gap columns: the #1034 round-trip test
      const hash = URLState.updateHashParams(t.viewParams({ layer, sort: m.key }), '#/analytics?tab=dagi-areas&kommune=0751');
      const v = t.parseView(hash, null);
      // Postnumre have no density: that sort falls back to the count.
      const want = layer === 'postnummer' && m.key === 'repeatersPer100Km2' ? 'repeaters' : m.key;
      assert.deepStrictEqual([v.layer, v.sort], [layer, want], hash);
      assert.ok(hash.includes('kommune=0751') && hash.includes('tab=dagi-areas'), hash);
    }
  }
  assert.ok(!/sort=/.test(URLState.updateHashParams(t.viewParams({ layer: 'kommune', sort: t.DEFAULT_SORT }), '#/analytics')), 'the default sort stays out of the URL');
  const bad = t.parseView('#/analytics?tab=dagi-areas&layer=%3Cx%3E&sort=constructor', null);
  assert.deepStrictEqual([bad.layer, bad.sort], ['kommune', t.DEFAULT_SORT]);
});

test('the default layer is one finer than the selection', () => {
  const t = world().mod._test;
  const d = (layer) => t.parseView('#/analytics?tab=dagi-areas', layer ? { layer } : null).layer;
  assert.deepStrictEqual([d(null), d('region'), d('landsdel'), d('kommune'), d('postnummer')], ['kommune', 'landsdel', 'kommune', 'postnummer', 'postnummer']);
  assert.strictEqual(t.parseView('#/analytics?layer=region', { layer: 'kommune' }).layer, 'region', 'a link wins');
});

/* ---------- the table ---------- */

test('no selection: the kommune comparison, every row, values and gaps as text', async () => {
  const w = world();
  await w.render();
  await settle();
  assert.deepStrictEqual(w.calls, ['/api/analytics/dagi-areas?layer=kommune']);
  assert.deepStrictEqual(w.codes(), ['0400', '0411', '0147', '0101', '0727', '0580', '0751'], 'name order (Danish: aa is å, last)');
  assert.strictEqual(w.cell('0101', 'repeatersPer100Km2').textContent, (19 / 0.901).toFixed(2));
  assert.strictEqual(w.cell('0411', 'repeatersPer100Km2').textContent, '—');
  assert.ok(w.cell('0751', 'repeatersPer100Km2').getAttribute('title').includes('60 active repeaters ÷ 4.69'));
  assert.strictEqual(w.cell('0751', 'heard').textContent, '14,233');
  assert.strictEqual(w.cell('0580', 'gaps').textContent, 'No observerNothing heard');
  assert.strictEqual(w.cell('0751', 'gaps').textContent, '');
  // #1034: the server sets no-repeater and no-observer on an empty area
  // too (one definition for the badges and the gap list); the badge says
  // only "No nodes", which implies both, as before.
  assert.strictEqual(w.cell('0727', 'gaps').textContent, 'No nodes');
  assert.strictEqual(w.cell('0727', 'gaps').children.length, 1);
  const badges = (g) => JSON.stringify(w.mod._test.gapBadges(g)); // a vm-realm array
  assert.strictEqual(badges(['no-nodes', 'no-repeater', 'no-observer']), '["no-nodes"]');
  assert.strictEqual(badges(['no-repeater', 'no-observer', 'nothing-heard']), '["no-repeater","no-observer","nothing-heard"]');
  assert.strictEqual(badges(undefined), '[]');
  assert.ok(w.header('repeatersPer100Km2').getAttribute('title').includes(w.mod._test.DENSITY_HOW));
  assert.strictEqual(w.header('name').getAttribute('aria-sort'), 'ascending');
  const notes = w.box.find('analytics-dagi-notices')[0].children.map((p) => p.textContent);
  assert.ok(notes[0].startsWith('3 nodes have no position'), notes.join('|'));
  assert.ok(w.perf.includes('dagi-areas:render'), 'no render measure');
});

test('a header click re-sorts by moving the same row nodes, and writes sort= to the URL', async () => {
  const w = world();
  await w.render();
  await settle();
  const before = new Map(w.trs().map((tr) => [tr.getAttribute('data-code'), tr]));
  const made = w.made;
  w.header('heard').children[0].click();
  assert.deepStrictEqual(w.codes().slice(0, 3), ['0751', '0101', '0147']);
  assert.strictEqual(w.made, made, 'rows were rebuilt');
  w.trs().forEach((tr) => assert.strictEqual(tr, before.get(tr.getAttribute('data-code')), 'a new row node'));
  assert.strictEqual(w.trs().length, before.size);
  assert.strictEqual(w.header('heard').getAttribute('aria-sort'), 'descending');
  assert.strictEqual(w.header('name').getAttribute('aria-sort'), null);
  assert.ok(/sort=heard/.test(w.hash), w.hash);
  assert.strictEqual(w.box.find('analytics-dagi-table')[0].getAttribute('data-sort'), 'heard');
  assert.ok(w.perf.includes('dagi-areas:sort'));
});

test('the phone sort select re-sorts the same way', async () => {
  const w = world();
  await w.render();
  await settle();
  const sel = w.box.find('analytics-dagi-sort-select')[0].children.find((c) => c.tagName === 'SELECT');
  const made = w.made;
  sel.value = 'repeatersPer100Km2';
  sel.fire('change', { target: sel });
  assert.deepStrictEqual(w.codes()[0], '0147');
  assert.strictEqual(w.codes()[w.codes().length - 1], '0411', 'Christiansø (no density) last');
  assert.strictEqual(w.made, made);
  assert.ok(/sort=repeatersPer100Km2/.test(w.hash), w.hash);
});

test('a link\'s layer and sort are used; the select and headers agree', async () => {
  const w = world({ hash: '#/analytics?tab=dagi-areas&layer=region&sort=heard' });
  await w.render();
  await settle();
  assert.deepStrictEqual(w.calls, ['/api/analytics/dagi-areas?layer=region']);
  const sel = w.box.find('analytics-dagi-sort-select')[0].children.find((c) => c.tagName === 'SELECT');
  assert.strictEqual(sel.value, 'heard');
  assert.strictEqual(w.codes()[0], '0751');
  const pressed = w.box.find('analytics-dagi-layer').filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.getAttribute('data-layer'));
  assert.deepStrictEqual(pressed, ['region']);
});

test('a row tap picks the area through DagiFilter and pins the layer in the URL', async () => {
  const w = world();
  await w.render();
  await settle();
  w.tap('0751');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(w.picks)), [{ param: 'kommune', code: '0751' }]);
  assert.ok(/layer=kommune/.test(w.hash), w.hash);
  // The name button (the keyboard path: Enter clicks it) picks the same way.
  w.tap('0147', 'analytics-dagi-pick');
  assert.deepStrictEqual(w.picks[1].code, '0147');
  // A tap on the area already picked does nothing more.
  w.entry = { layer: 'kommune', param: 'kommune', code: '0147' };
  w.tap('0147');
  assert.strictEqual(w.picks.length, 2);
});

test('#1236 F2: with the viewer\'s control off the prompt says so, the rows are plain and a tap picks nothing', async () => {
  const w = world();
  let shown = false;
  w.dagi.controlShown = () => shown;
  await w.render();
  await settle();
  const prompt = w.box.find('analytics-dagi-prompt')[0];
  assert.strictEqual(prompt.textContent, w.mod._test.PROMPT_NO_CONTROL);
  assert.ok(/turned off in Customize › Display/.test(prompt.textContent), prompt.textContent);
  assert.ok(!/above/.test(prompt.textContent), prompt.textContent);
  assert.strictEqual(w.box.find('analytics-dagi-nopick').length, 1, 'no plain-rows marker');
  assert.ok(w.codes().length > 0, 'the list is gone');
  const before = w.hash;
  w.tap('0751');
  w.tap('0147', 'analytics-dagi-pick');
  assert.deepStrictEqual(w.picks, [], 'a tap picked');
  assert.strictEqual(w.hash, before, 'a tap wrote the hash');
  // On again: the usual prompt, rows pick.
  shown = true;
  await w.render();
  await settle();
  assert.strictEqual(w.box.find('analytics-dagi-prompt')[0].textContent, w.mod._test.PROMPT);
  assert.strictEqual(w.box.find('analytics-dagi-nopick').length, 0);
  w.tap('0751');
  assert.strictEqual(w.picks.length, 1);
});

test('#1236 N1: dagi-settings-changed redraws the open tab with no saved choice (prompt and plain rows follow the switch)', async () => {
  const { Target } = require('./tests/fake-dom');
  const win = new Target();
  const w = world({ globals: { window: win } });
  let shown = true;
  w.dagi.controlShown = () => shown;
  // The listener re-renders with no deps: it reads window's own.
  win.DagiFilter = w.dagi;
  win.fetch = w.fetch;
  win.location = { hash: w.hash };
  assert.strictEqual(win.count('dagi-settings-changed'), 1, 'one live-redraw listener');
  await w.render();
  await settle();
  const prompt = () => w.box.find('analytics-dagi-prompt')[0].textContent;
  assert.strictEqual(prompt(), w.mod._test.PROMPT);
  assert.strictEqual(w.box.find('analytics-dagi-nopick').length, 0);
  // Off while the tab shows: no navigation, no render() call of the test's own.
  shown = false;
  win.fire('dagi-settings-changed');
  await settle();
  assert.strictEqual(prompt(), w.mod._test.PROMPT_NO_CONTROL, 'the prompt did not follow the switch off');
  assert.strictEqual(w.box.find('analytics-dagi-nopick').length, 1, 'the rows still look pickable');
  w.tap('0751');
  assert.deepStrictEqual(w.picks, [], 'a tap picked');
  // On again: the usual prompt and pickable rows.
  shown = true;
  win.fire('dagi-settings-changed');
  await settle();
  assert.strictEqual(prompt(), w.mod._test.PROMPT, 'the prompt did not follow the switch on');
  assert.strictEqual(w.box.find('analytics-dagi-nopick').length, 0);
  // Gone from the page: the event draws nothing.
  w.mod.leave();
  w.box.textContent = '';
  win.fire('dagi-settings-changed');
  await settle();
  assert.strictEqual(w.box.find('analytics-dagi-areas').length, 0, 'drew into a tab that was left');
});

test('after a pick the tab re-renders: the overview loads, the table keeps its rows and marks the area', async () => {
  const w = world();
  await w.render();
  await settle();
  const before = w.trs().slice();
  const made = w.made;
  w.tap('0751');
  w.entry = { layer: 'kommune', param: 'kommune', code: '0751', name: 'Aarhus', label: 'Aarhus', title: 'Kommune' };
  await w.render(); // what analytics.js does on DagiFilter.onChange
  await settle();
  assert.deepStrictEqual(w.calls, ['/api/analytics/dagi-areas?layer=kommune', '/api/analytics/dagi-area?kommune=0751'], 'the layer was pinned: no new table');
  assert.strictEqual(w.made, made);
  w.trs().forEach((tr, i) => assert.strictEqual(tr, before[i]));
  const cur = w.trs().filter((t) => t.getAttribute('aria-current') === 'true').map((t) => t.getAttribute('data-code'));
  assert.deepStrictEqual(cur, ['0751']);
  assert.strictEqual(w.box.find('analytics-dagi-card').length, 1);
});

test('a layer button loads that layer once and builds its rows', async () => {
  const w = world();
  await w.render();
  await settle();
  const pn = { layer: 'postnummer', param: 'postnr', rows: [row('8000', 'Aarhus C'), row('1050', 'København K', { group: true })], totals: {} };
  w.answers.postnummer = Object.assign(kommuner(), pn);
  w.box.find('analytics-dagi-layer').find((b) => b.getAttribute('data-layer') === 'postnummer').click();
  await settle();
  assert.deepStrictEqual(w.calls.slice(1), ['/api/analytics/dagi-areas?layer=postnummer']);
  assert.deepStrictEqual(w.codes(), ['1050', '8000'], 'by name: Aarhus C is Å, after København K');
  assert.ok(/layer=postnummer/.test(w.hash), w.hash);
  // No DagiFilter.labelFor here: the name (the label itself is the R2 test).
  assert.strictEqual(w.cell('1050', 'name').textContent, 'København K');
});

test('R2: a row reads as the DAGI filter labels the area (DagiFilter.labelFor), else its name', async () => {
  const asked = [];
  const labels = { '1050': '1050–1473 København K', '8000': '8000 Aarhus C' };
  const pn = Object.assign(kommuner(), { layer: 'postnummer', param: 'postnr', rows: [row('1050', 'København K', { group: true }), row('8000', 'Aarhus C'), row('9999', 'Unknown')] });
  const w = world({ hash: '#/analytics?tab=dagi-areas&layer=postnummer', answers: { postnummer: pn }, labelFor: (p, c) => { asked.push(p + ':' + c); return labels[c] || ''; } });
  await w.render();
  await settle();
  assert.strictEqual(w.cell('1050', 'name').textContent, '1050–1473 København K', 'the group label, as the trigger reads');
  assert.strictEqual(w.cell('8000', 'name').textContent, '8000 Aarhus C');
  assert.strictEqual(w.cell('9999', 'name').textContent, 'Unknown', 'no label: the name');
  assert.deepStrictEqual(asked.slice().sort(), ['postnr:1050', 'postnr:8000', 'postnr:9999'], 'one lookup per row, with the layer\'s param');
});

test('R1: after a row tap the drawn overview is brought into view; a tap on the shown area reveals it at once', async () => {
  const w = world();
  await w.render();
  await settle();
  w.tap('0751');
  assert.strictEqual(w.revealed.length, 0, 'nothing to show before the overview');
  w.entry = { layer: 'kommune', param: 'kommune', code: '0751', name: 'Aarhus', label: 'Aarhus', title: 'Kommune' };
  await w.render(); // analytics.js on DagiFilter.onChange
  await settle();
  const card = w.box.find('analytics-dagi-card')[0];
  assert.strictEqual(w.revealed.length, 1);
  assert.strictEqual(w.revealed[0], card, 'the overview card');
  // A re-render that is not from a tap (a theme change) does not scroll.
  await w.render();
  await settle();
  assert.strictEqual(w.revealed.length, 1, 'scrolled without a tap');
  // The area already shown: its card at once, no pick.
  w.tap('0751');
  assert.strictEqual(w.picks.length, 1);
  assert.strictEqual(w.revealed.length, 2);
  assert.strictEqual(w.revealed[1], w.box.find('analytics-dagi-card')[0]);
});

test('R1: a tap whose pick is cleared before the overview arrives scrolls nowhere', async () => {
  const w = world();
  await w.render();
  await settle();
  w.tap('0751');
  w.entry = null; // cleared again
  await w.render();
  await settle();
  w.entry = { layer: 'kommune', param: 'kommune', code: '0147', name: 'Frederiksberg', label: 'Frederiksberg', title: 'Kommune' };
  await w.render(); // picked in the DAGI panel, not from a row
  await settle();
  assert.strictEqual(w.revealed.length, 0);
});

test('R1: revealNode scrolls only a card that is out of view, smooth unless reduced motion, and focuses its heading', async () => {
  const doc = makeDoc();
  const card = doc.createElement('section');
  const h = doc.createElement('h3');
  h.className = 'analytics-dagi-title';
  card.appendChild(h);
  let focused = null;
  h.focus = (o) => { focused = o; };
  card.querySelector = (sel) => (sel === '.analytics-dagi-title' ? h : null);
  let top = -1096;
  card.getBoundingClientRect = () => ({ top, bottom: top + 900 });
  let reduce = false;
  const win = { innerHeight: 560, matchMedia: () => ({ matches: reduce }) };
  const reveal = world().mod._test.revealNode;
  assert.strictEqual(reveal(card, win), true);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(card.scrolls.map((x) => x.opts))), [{ block: 'start', behavior: 'smooth' }]);
  assert.strictEqual(h.getAttribute('tabindex'), '-1');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(focused)), { preventScroll: true });
  reduce = true;
  top = 900; // below the viewport
  reveal(card, win);
  assert.strictEqual(card.scrolls[1].opts.behavior, 'auto', 'reduced motion: no animation');
  top = 70; // in view already
  assert.strictEqual(reveal(card, win), false);
  assert.strictEqual(card.scrolls.length, 2);
  // F3: a top in the lower half of the screen is not "in view": only the
  // card's first lines would show, so it is scrolled up as well.
  top = 279; // just above half of 560
  assert.strictEqual(reveal(card, win), false, 'upper half: left alone');
  top = 281; // just below half
  assert.strictEqual(reveal(card, win), true, 'lower half: scrolled up');
  top = 500;
  assert.strictEqual(reveal(card, win), true);
  assert.strictEqual(card.scrolls.length, 4);
});

test('N1: an overview from a newer pass patches the same row nodes and re-sorts; the same pass fetches nothing', async () => {
  const newer = kommuner();
  newer.generatedAt = '2026-12-01T10:05:00Z';
  newer.rows[0] = row('0101', 'København', { nodes: 31, repeaters: 23, activeRepeaters: 23, areaKm2: 90.1, repeatersPer100Km2: 23 / 0.901, observers: 4, heard: 99999, active: 20, gaps: ['no-observer'] });
  newer.rows[1].gaps = ['nothing-heard']; // Frederiksberg: No observer -> Nothing heard
  newer.rows[4].gaps = []; // F4: Aabenraa loses its gaps
  const w = world({ hash: '#/analytics?tab=dagi-areas&sort=heard', overviewGeneratedAt: '2026-12-01T10:05:00Z' });
  await w.render();
  await settle();
  const before = new Map(w.trs().map((tr) => [tr.getAttribute('data-code'), tr]));
  const made = w.made;
  assert.strictEqual(w.codes()[0], '0751');
  const cls = (code) => w.trs().find((t) => t.getAttribute('data-code') === code).className;
  assert.strictEqual(cls('0580'), 'analytics-dagi-row analytics-dagi-row-gaps', 'Aabenraa starts with gaps');
  w.answers.kommune = newer; // the next pass
  w.tap('0101');
  w.entry = { layer: 'kommune', param: 'kommune', code: '0101', name: 'København', label: 'København', title: 'Kommune' };
  await w.render();
  await settle();
  assert.deepStrictEqual(w.calls, ['/api/analytics/dagi-areas?layer=kommune', '/api/analytics/dagi-area?kommune=0101', '/api/analytics/dagi-areas?layer=kommune']);
  assert.strictEqual(w.cell('0101', 'heard').textContent, '99,999', 'the cell was not patched');
  assert.strictEqual(w.cell('0101', 'repeatersPer100Km2').textContent, (23 / 0.901).toFixed(2));
  assert.ok(w.cell('0101', 'repeatersPer100Km2').getAttribute('title').includes('23 active repeaters'));
  assert.strictEqual(w.cell('0101', 'gaps').textContent, 'No observer');
  assert.strictEqual(w.cell('0147', 'gaps').textContent, 'Nothing heard', 'the old gaps were kept');
  assert.strictEqual(cls('0101'), 'analytics-dagi-row analytics-dagi-row-gaps', 'a row that gained gaps');
  assert.strictEqual(w.cell('0580', 'gaps').textContent, '');
  assert.strictEqual(cls('0580'), 'analytics-dagi-row', 'F4: a row that lost its gaps keeps the taller gaps estimate');
  assert.strictEqual(cls('0751'), 'analytics-dagi-row', 'a row with none');
  assert.strictEqual(w.codes()[0], '0101', 'not re-sorted on the new values');
  assert.strictEqual(w.made, made, 'rows were rebuilt');
  w.trs().forEach((tr) => assert.strictEqual(tr, before.get(tr.getAttribute('data-code'))));
  assert.deepStrictEqual(w.trs().filter((t) => t.getAttribute('aria-current') === 'true').map((t) => t.getAttribute('data-code')), ['0101']);
  // The overview of the same pass again: no request.
  w.entry = { layer: 'kommune', param: 'kommune', code: '0751', name: 'Aarhus', label: 'Aarhus', title: 'Kommune' };
  await w.render();
  await settle();
  assert.strictEqual(w.calls.filter((c) => /dagi-areas\?/.test(c)).length, 2);
});

test('N1: an overview from the table\'s own pass does not fetch the table again', async () => {
  const w = world({ overviewGeneratedAt: '2026-12-01T10:00:00Z' });
  await w.render();
  await settle();
  w.tap('0751');
  w.entry = { layer: 'kommune', param: 'kommune', code: '0751', name: 'Aarhus', label: 'Aarhus', title: 'Kommune' };
  await w.render();
  await settle();
  assert.deepStrictEqual(w.calls, ['/api/analytics/dagi-areas?layer=kommune', '/api/analytics/dagi-area?kommune=0751']);
});

test('F5: a second newer overview while the table refresh is in flight sends no second request', async () => {
  const newer = kommuner();
  newer.generatedAt = '2026-12-01T10:05:00Z';
  newer.rows[3].heard = 77777; // Aarhus
  const w = world({ hash: '#/analytics?tab=dagi-areas&layer=kommune', overviewGeneratedAt: '2026-12-01T10:05:00Z' });
  await w.render();
  await settle();
  w.answers.kommune = newer;
  w.hold = true;
  w.entry = { layer: 'kommune', param: 'kommune', code: '0751', name: 'Aarhus', label: 'Aarhus', title: 'Kommune' };
  await w.render();
  await settle(); // the overview is newer: the refresh is sent and waits
  w.entry = { layer: 'kommune', param: 'kommune', code: '0101', name: 'København', label: 'København', title: 'Kommune' };
  await w.render();
  await settle(); // a second overview of that pass, the refresh still out
  assert.deepStrictEqual(w.calls, ['/api/analytics/dagi-areas?layer=kommune', '/api/analytics/dagi-area?kommune=0751',
    '/api/analytics/dagi-areas?layer=kommune', '/api/analytics/dagi-area?kommune=0101'], 'one refresh per pass, not one per overview');
  assert.strictEqual(w.held.length, 1);
  w.held[0]();
  await settle();
  assert.strictEqual(w.cell('0751', 'heard').textContent, '77,777', 'the refresh in flight still patches the table');
  // That pass is now the table's: a third overview of it fetches nothing.
  w.entry = { layer: 'kommune', param: 'kommune', code: '0147', name: 'Frederiksberg', label: 'Frederiksberg', title: 'Kommune' };
  await w.render();
  await settle();
  assert.strictEqual(w.calls.filter((c) => /dagi-areas\?/.test(c)).length, 2);
});

test('N1: a newer pass whose rows no longer match by code rebuilds the table', async () => {
  const w = world({ hash: '#/analytics?tab=dagi-areas&layer=kommune', overviewGeneratedAt: '2026-12-01T10:05:00Z' });
  await w.render();
  await settle();
  const fewer = kommuner();
  fewer.generatedAt = '2026-12-01T10:05:00Z';
  fewer.rows = fewer.rows.slice(0, 3);
  w.answers.kommune = fewer;
  w.entry = { layer: 'kommune', param: 'kommune', code: '0101', name: 'København', label: 'København', title: 'Kommune' };
  await w.render();
  await settle();
  await settle(); // overview, then the newer table, then its rebuild
  assert.deepStrictEqual(w.calls, ['/api/analytics/dagi-areas?layer=kommune', '/api/analytics/dagi-area?kommune=0101', '/api/analytics/dagi-areas?layer=kommune', '/api/analytics/dagi-areas?layer=kommune']);
  assert.deepStrictEqual(w.codes().slice().sort(), ['0101', '0147', '0411']);
});

test('R3: the render and a re-sort are measured to the next painted frame too', async () => {
  const frames = [];
  const timers = [];
  const w = world({ globals: { requestAnimationFrame: (fn) => frames.push(fn), setTimeout: (fn) => timers.push(fn) } });
  await w.render();
  await settle();
  assert.ok(w.perf.includes('dagi-areas:render') && !w.perf.includes('dagi-areas:render:frame'), w.perf.join());
  frames.splice(0).forEach((fn) => fn());
  assert.ok(!w.perf.includes('dagi-areas:render:frame'), 'measured inside the frame callback, before layout');
  timers.splice(0).forEach((fn) => fn());
  assert.ok(w.perf.includes('dagi-areas:render:frame'), w.perf.join());
  const i = w.perf.indexOf('dagi-areas:render:frame');
  assert.strictEqual(w.perfOpts[i].start, w.perfOpts[w.perf.indexOf('dagi-areas:render')].start, 'the two measures share their start');
  w.header('heard').children[0].click();
  frames.splice(0).forEach((fn) => fn());
  timers.splice(0).forEach((fn) => fn());
  assert.ok(w.perf.includes('dagi-areas:sort') && w.perf.includes('dagi-areas:sort:frame'), w.perf.join());
});

test('N3: style.css labels every shown phone number with its column header', () => {
  const css = require('fs').readFileSync(require('path').join(__dirname, 'public', 'style.css'), 'utf8');
  const t = world().mod._test;
  const start = css.indexOf('.analytics-dagi-table td::before');
  assert.ok(start > 0, 'no phone label rule');
  const phone = css.lastIndexOf('@media (max-width: 600px)', start);
  assert.ok(phone > 0 && css.indexOf('}\n}', phone) > start, 'the labels are not in the phone block');
  t.METRICS.filter((m) => m.key !== 'name').forEach((m) => {
    const rule = '.analytics-dagi-table td[data-k="' + m.key + '"]::before { content: "' + m.label + '"; }';
    assert.ok(css.includes(rule), 'missing or out of step: ' + rule);
  });
  const block = css.slice(phone, css.indexOf('}\n}', phone));
  assert.ok(!/analytics-dagi-table thead \{ display: none/.test(block), 'the header row is display:none on a phone');
});

test('names and codes are text, never markup', async () => {
  const w = world({ answers: { kommune: Object.assign(kommuner(), { rows: [row('<b>1</b>', '<img src=x onerror=alert(1)>')] }) } });
  await w.render();
  await settle();
  const tags = w.box.all().map((e) => e.tagName);
  assert.ok(!tags.includes('IMG') && !tags.includes('B'), tags.join(','));
  assert.ok(w.trs()[0].textContent.includes('<img src=x onerror=alert(1)>'));
});

test('leaving the tab drops a comparison still on its way', async () => {
  const w = world({ holdComparison: true });
  w.render();
  await settle();
  w.mod.leave();
  assert.strictEqual(w.trs().length, 0);
  assert.ok(w.box.find('analytics-dagi-compare-status')[0].textContent.includes('Loading'));
});

/* ---------- #1034 M2: the gap list ---------- */

// The M1 fields on the kommune rows (GET /api/analytics/dagi-areas since
// #1117): gaps on the shared definition, nearest distances on gap rows
// only, population, the stale-repeater hint, the unpositioned observers
// and the population credit.
const POP_CREDIT = 'Kilde: Danmarks Statistik, Statistikbanken FOLK1A og POSTNR1, befolkningen 1. januar 2026';
function gapKommuner() {
  const k = kommuner();
  const extra = {
    '0101': { population: 667000 },
    '0147': { population: 105000, nearestObserverKm: 2.4 },
    '0411': { population: 90, nearestObserverKm: 18.3 },
    '0751': { population: 375000 },
    '0580': { population: 58000, nearestObserverKm: 12 },
    '0727': { population: 23000, nearestRepeaterKm: 4.1, nearestObserverKm: 9.9 },
    '0400': { population: 39000, nearestRepeaterKm: 37.5, nearestObserverKm: 37.5 },
  };
  k.rows.forEach((r) => Object.assign(r, extra[r.code]));
  // Rødovre: one repeater, none active: not a repeater gap (owner Q1), but
  // the hint says when it was last seen (nodes.last_seen, #1117 F7).
  k.rows.push(row('0175', 'Rødovre', { nodes: 1, repeaters: 1, activeRepeaters: 0, areaKm2: 12, repeatersPer100Km2: 0, population: 41000,
    staleRepeaterLastSeen: '2026-11-25T08:00:00Z', nearestObserverKm: 3.3, gaps: ['no-observer', 'nothing-heard'] }));
  k.totals.observersUnpositioned = 19;
  k.population = { credit: POP_CREDIT, owner: 'Danmarks Statistik', referenceDate: '2026-01-01', termsUrl: 'https://www.dst.dk/en/Statistik/brug-statistikken/kildeangivelse',
    tableLinks: [{ id: 'FOLK1A', period: '2026K1', url: 'https://www.statistikbanken.dk/FOLK1A' }] };
  return k;
}
const shown = (w) => w.trs().filter((tr) => !tr.hidden).map((tr) => tr.getAttribute('data-code'));
const gapSelect = (w) => w.box.find('analytics-dagi-gap-select')[0].children.find((c) => c.tagName === 'SELECT');
const gapInfo = (w) => w.box.find('analytics-dagi-gapinfo')[0];

test('#1034 gap filter helpers: gap=, membership on the server flags, default sorts, gap columns only with their gap', () => {
  const t = world().mod._test;
  assert.deepStrictEqual(['repeater', 'observer', '', 'x', null, 'constructor'].map(t.gapKey), ['repeater', 'observer', '', '', '', '']);
  const r = row('1', 'A', { gaps: ['no-observer', 'nothing-heard'] });
  assert.strictEqual(t.inGap(r, 'observer'), true);
  assert.strictEqual(t.inGap(r, 'repeater'), false);
  assert.strictEqual(t.inGap(r, ''), true, 'no filter: every row');
  assert.strictEqual(t.inGap(row('2', 'B', { gaps: undefined }), 'observer'), false);
  assert.strictEqual(t.inGap(row('3', 'C'), 'repeater'), true, 'an empty area misses a repeater (the server flag)');
  assert.deepStrictEqual(['', 'repeater', 'observer'].map(t.defaultSort), ['name', 'nearestRepeaterKm', 'repeaters']);
  assert.strictEqual(t.sortFor('kommune', '', 'population'), 'population', '#1119: population is a sort without a gap too');
  assert.strictEqual(t.sortFor('kommune', '', 'nearestRepeaterKm'), 'name', 'a gap column without a gap');
  assert.strictEqual(t.sortFor('kommune', 'repeater', 'population'), 'population');
  assert.strictEqual(t.sortFor('kommune', 'observer', 'population'), 'population');
  assert.strictEqual(t.sortFor('kommune', 'observer', 'nearestRepeaterKm'), 'repeaters', 'the other gap\'s distance');
  assert.strictEqual(t.sortFor('kommune', 'repeater', 'nearestObserverKm'), 'nearestRepeaterKm');
  assert.strictEqual(t.sortFor('kommune', 'observer', 'nearestObserverKm'), 'nearestObserverKm');
  assert.strictEqual(t.sortFor('kommune', 'repeater', 'bogus'), 'nearestRepeaterKm');
  assert.strictEqual(t.sortFor('postnummer', 'observer', 'repeatersPer100Km2'), 'repeaters', 'no density for postnumre');
  assert.strictEqual(t.sortFor('kommune', '', 'heard'), 'heard');
});

test('#1034 formats: population and distance cells, a dash for none; the stale hint; the count and note texts', () => {
  const t = world().mod._test;
  assert.strictEqual(t.cellText({ population: 58000 }, 'population'), '58,000');
  assert.strictEqual(t.cellText({ population: 0 }, 'population'), '0');
  assert.strictEqual(t.cellText({}, 'population'), '—');
  assert.strictEqual(t.cellText({ population: null }, 'population'), '—');
  assert.strictEqual(t.cellText({ nearestRepeaterKm: 4.149 }, 'nearestRepeaterKm'), '4.1');
  assert.strictEqual(t.cellText({ nearestObserverKm: 37.5 }, 'nearestObserverKm'), '37.5');
  assert.strictEqual(t.cellText({}, 'nearestObserverKm'), '—');
  assert.strictEqual(t.agoText('2026-11-25T08:00:00Z', '2026-12-01T10:00:00Z'), '6 d');
  assert.strictEqual(t.agoText('2026-11-29T10:00:00Z', '2026-12-01T10:00:00Z'), '2 d', 'from 48 h on: days');
  assert.strictEqual(t.agoText('2026-11-29T10:30:00Z', '2026-12-01T10:00:00Z'), '48 h', 'under 48 h: hours');
  assert.strictEqual(t.agoText('2026-12-01T09:50:00Z', '2026-12-01T10:00:00Z'), '1 h', 'at least 1 h');
  assert.strictEqual(t.agoText('2026-12-02T10:00:00Z', '2026-12-01T10:00:00Z'), '', 'ahead of the pass');
  assert.strictEqual(t.agoText('nonsense', '2026-12-01T10:00:00Z'), '');
  assert.strictEqual(t.staleHint({ repeaters: 1, staleRepeaterLastSeen: '2026-11-25T08:00:00Z' }, '2026-12-01T10:00:00Z'), '1 repeater, last seen 6 d ago');
  assert.strictEqual(t.staleHint({ repeaters: 3, staleRepeaterLastSeen: '2026-12-01T05:00:00Z' }, '2026-12-01T10:00:00Z'), '3 repeaters, last seen 5 h ago');
  assert.strictEqual(t.staleHint({ repeaters: 0, staleRepeaterLastSeen: '2026-11-25T08:00:00Z' }, '2026-12-01T10:00:00Z'), '');
  assert.strictEqual(t.staleHint({ repeaters: 2 }, '2026-12-01T10:00:00Z'), '');
  assert.strictEqual(t.gapCountText(6, 8, 'kommune', 'observer'), '6 of 8 kommuner have no observer.');
  assert.strictEqual(t.gapCountText(357, 605, 'postnummer', 'repeater'), '357 of 605 postnumre have no repeater.');
  assert.strictEqual(t.gapCountText(0, 11, 'landsdel', 'repeater'), 'No gaps: every landsdel has a repeater.');
  assert.strictEqual(t.gapCountText(3, 5, 'region', ''), '');
  assert.strictEqual(t.unpositionedText(19), '19 observers have no position, so they count in no area: an area can show No observer while one runs there.');
  assert.strictEqual(t.unpositionedText(1), '1 observer has no position, so it counts in no area: an area can show No observer while one runs there.');
  assert.strictEqual(t.unpositionedText(0), '');
  assert.strictEqual(t.unpositionedText(undefined), '');
});

test('#1034 recruiting links: http(s) URLs and site paths only; none by default', () => {
  const t = world().mod._test;
  ['https://meshview.dk/observer/', 'http://example.org/hw', '/observer/', '/hardware/?a=1#x', '  /observer/  '].forEach((u) => assert.strictEqual(t.safeLink(u), u.trim(), u));
  ['javascript:alert(1)', 'JAVASCRIPT:alert(1)', '//evil.example/', '/\\evil.example', 'data:text/html,x', 'observer/', 'https://', 'https:///x', 'https://a b', '', ' ', '/a b', null, undefined, 7, {}].forEach((u) => {
    assert.strictEqual(t.safeLink(u), '', String(u));
  });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.gapLinkList(undefined))), []);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.gapLinkList({ observerGuideUrl: '', hardwareUrl: '' }))), []);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.gapLinkList({ observerGuideUrl: '/observer/', hardwareUrl: 'javascript:alert(1)' }))), [['Set up an observer', '/observer/']]);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.gapLinkList({ observerGuideUrl: '/observer/', hardwareUrl: 'https://x.example/hw' }))),
    [['Set up an observer', '/observer/'], ['Recommended hardware', 'https://x.example/hw']]);
});

test('#1034 sort: the distance sorts nearest first, an area without one last', () => {
  const t = world().mod._test;
  const rs = [row('1', 'A', { nearestRepeaterKm: 37.5 }), row('2', 'B', { nearestRepeaterKm: null }), row('3', 'C', { nearestRepeaterKm: 4.1 }), row('4', 'D', { nearestRepeaterKm: 4.1 })];
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.sortOrder(rs, 'nearestRepeaterKm', realDagi.compareNames))), [2, 3, 0, 1]);
  const ps = [row('1', 'A', { population: 90 }), row('2', 'B', { population: 58000 }), row('3', 'C')];
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.sortOrder(ps, 'population', realDagi.compareNames))), [1, 0, 2], 'population high first, none last');
});

test('#1034 a gap=observer link: only the observer gaps, most repeaters first, the gap columns, the notes and the credit, one request', async () => {
  const w = world({ hash: '#/analytics?tab=dagi-areas&layer=kommune&gap=observer', answers: { kommune: gapKommuner() } });
  await w.render();
  await settle();
  assert.deepStrictEqual(w.calls, ['/api/analytics/dagi-areas?layer=kommune']);
  assert.strictEqual(w.trs().length, 8, 'every row is built once, the others hidden');
  assert.deepStrictEqual(shown(w), ['0147', '0580', '0411', '0175', '0400', '0727']);
  const table = w.box.find('analytics-dagi-table')[0];
  assert.strictEqual(table.getAttribute('data-gap'), 'observer');
  assert.strictEqual(table.getAttribute('data-sort'), 'repeaters');
  assert.strictEqual(gapSelect(w).value, 'observer');
  assert.strictEqual(w.cell('0147', 'population').textContent, '105,000');
  assert.strictEqual(w.cell('0147', 'nearestObserverKm').textContent, '2.4');
  assert.strictEqual(w.cell('0175', 'gaps').textContent, 'No observerNothing heard1 repeater, last seen 6 d ago');
  assert.strictEqual(w.cell('0175', 'gaps').find('analytics-dagi-stale').length, 1);
  assert.strictEqual(w.cell('0751', 'gaps').find('analytics-dagi-stale').length, 0);
  const info = gapInfo(w);
  assert.strictEqual(info.hidden, false);
  assert.strictEqual(info.find('analytics-dagi-gap-count')[0].textContent, '6 of 8 kommuner have no observer.');
  const un = info.find('analytics-dagi-gap-unpositioned')[0];
  assert.ok(un.textContent.startsWith('19 observers have no position'), un.textContent);
  const a = un.children.find((c) => c.tagName === 'A');
  assert.strictEqual(a.href, w.mod._test.POSITION_HELP);
  assert.strictEqual(a.rel, 'noopener');
  assert.strictEqual(info.find('analytics-dagi-pop-credit').length, 0, '#1119: the credit is under the table, not in the gap notes');
  assert.strictEqual(w.box.find('analytics-dagi-pop-credit')[0].textContent, 'Population: ' + POP_CREDIT);
  assert.strictEqual(info.find('analytics-dagi-gap-links').length, 0, 'links without dagi.gapLinks');
  assert.ok(w.perf.includes('dagi-areas:gap'));
  const opts = (k) => w.box.find('analytics-dagi-sort-select')[0].children.find((c) => c.tagName === 'SELECT').children.find((o) => o.value === k);
  assert.ok(!opts('population').hidden && !opts('nearestObserverKm').hidden, 'the gap columns are offered');
  assert.ok(opts('nearestRepeaterKm').hidden && opts('nearestRepeaterKm').disabled, 'the other gap\'s distance is offered');
});

test('#1034 the Gaps select: switching hides and shows the same rows, re-sorts to the list\'s default, writes gap=, sends nothing', async () => {
  const w = world({ answers: { kommune: gapKommuner() } });
  await w.render();
  await settle();
  const made = w.made, calls = w.calls.length;
  const table = w.box.find('analytics-dagi-table')[0];
  assert.strictEqual(table.getAttribute('data-gap'), null);
  assert.strictEqual(gapInfo(w).hidden, true);
  assert.strictEqual(shown(w).length, 8);
  const sel = gapSelect(w);
  assert.deepStrictEqual(sel.children.map((o) => [o.value, o.textContent]), [['', 'All areas'], ['repeater', 'No repeater'], ['observer', 'No observer']]);
  sel.value = 'repeater';
  sel.fire('change', { target: sel });
  assert.deepStrictEqual(shown(w), ['0727', '0400'], 'the nearest repeater first; a stale-only area (Rødovre) is not a gap');
  assert.strictEqual(table.getAttribute('data-gap'), 'repeater');
  assert.strictEqual(table.getAttribute('data-sort'), 'nearestRepeaterKm');
  assert.strictEqual(w.header('nearestRepeaterKm').getAttribute('aria-sort'), 'ascending');
  assert.ok(/[?&]gap=repeater(&|$)/.test(w.hash) && !/sort=/.test(w.hash), w.hash);
  assert.strictEqual(gapInfo(w).find('analytics-dagi-gap-count')[0].textContent, '2 of 8 kommuner have no repeater.');
  // A sort of the user's own survives a gap change.
  w.header('population').children[0].click();
  assert.deepStrictEqual(shown(w), ['0400', '0727']);
  assert.ok(/sort=population/.test(w.hash), w.hash);
  sel.value = 'observer';
  sel.fire('change', { target: sel });
  assert.strictEqual(table.getAttribute('data-sort'), 'population');
  assert.deepStrictEqual(shown(w), ['0147', '0580', '0175', '0400', '0727', '0411']);
  // Back to all areas: every row, no gap columns or notes, gap= gone; the
  // population sort stays (#1119: a column on every view) ...
  sel.value = '';
  sel.fire('change', { target: sel });
  assert.strictEqual(shown(w).length, 8);
  assert.strictEqual(table.getAttribute('data-gap'), null);
  assert.strictEqual(table.getAttribute('data-sort'), 'population');
  assert.ok(!/gap=/.test(w.hash) && /sort=population/.test(w.hash), w.hash);
  // ... and a gap column sort falls back to the default.
  sel.value = 'observer';
  sel.fire('change', { target: sel });
  w.header('nearestObserverKm').children[0].click();
  assert.strictEqual(table.getAttribute('data-sort'), 'nearestObserverKm');
  sel.value = '';
  sel.fire('change', { target: sel });
  assert.strictEqual(table.getAttribute('data-sort'), 'name');
  assert.strictEqual(gapInfo(w).hidden, true);
  assert.ok(!/gap=/.test(w.hash) && !/sort=/.test(w.hash), w.hash);
  assert.strictEqual(w.made, made, 'rows were rebuilt');
  assert.strictEqual(w.calls.length, calls, 'a request on a gap change');
});

test('#1034 gap, layer and sort round-trip through the URL; a bad gap falls back to all areas', () => {
  const t = world().mod._test;
  for (const layer of t.LAYERS) {
    for (const gap of ['', 'repeater', 'observer']) {
      for (const m of t.METRICS) {
        const hash = URLState.updateHashParams(t.viewParams({ layer, sort: m.key, gap }), '#/analytics?tab=dagi-areas&kommune=0751');
        const v = t.parseView(hash, null);
        assert.deepStrictEqual([v.layer, v.gap, v.sort], [layer, gap, t.sortFor(layer, gap, m.key)], hash);
        assert.strictEqual(/[?&]gap=/.test(hash), !!gap, hash);
      }
    }
  }
  // The gap's default sort stays out of the link.
  assert.ok(!/sort=/.test(URLState.updateHashParams(t.viewParams({ layer: 'kommune', sort: 'nearestRepeaterKm', gap: 'repeater' }), '#/analytics')));
  assert.ok(/sort=name/.test(URLState.updateHashParams(t.viewParams({ layer: 'kommune', sort: 'name', gap: 'observer' }), '#/analytics')), 'name is not the observer list\'s default');
  const bad = t.parseView('#/analytics?tab=dagi-areas&gap=%3Cx%3E&sort=nearestRepeaterKm', null);
  assert.deepStrictEqual([bad.gap, bad.sort], ['', 'name']);
  assert.strictEqual(t.parseView('#/analytics?gap=repeater&sort=nearestObserverKm', null).sort, 'nearestRepeaterKm');
});

test('#1034 recruiting links from dagi.gapLinks: shown with a gap filter, unsafe ones dropped, text only', async () => {
  const w = world({ hash: '#/analytics?tab=dagi-areas&gap=observer', answers: { kommune: gapKommuner() },
    gapLinks: { observerGuideUrl: '/observer/', hardwareUrl: 'javascript:alert(1)' } });
  await w.render();
  await settle();
  const lp = gapInfo(w).find('analytics-dagi-gap-links')[0];
  const as = lp.find('analytics-dagi-gap-link');
  assert.deepStrictEqual(as.map((a) => [a.textContent, a.href]), [['Set up an observer', '/observer/']]);
  const w2 = world({ hash: '#/analytics?tab=dagi-areas&gap=repeater', answers: { kommune: gapKommuner() },
    gapLinks: { observerGuideUrl: '', hardwareUrl: '' } });
  await w2.render();
  await settle();
  assert.strictEqual(gapInfo(w2).find('analytics-dagi-gap-links').length, 0, 'empty gapLinks still linked');
  assert.strictEqual(gapInfo(w2).find('analytics-dagi-gap-unpositioned').length, 0, 'the observer note on the repeater list');
});

test('#1034 postnumre: the same filter on the postnummer layer; a layer with no gaps says so', async () => {
  const pn = postnumre();
  pn.rows[0].gaps = ['no-observer']; pn.rows[0].nearestObserverKm = 6.5;
  pn.rows[1].gaps = undefined;
  pn.rows[2].gaps = ['no-repeater', 'no-observer']; pn.rows[2].nearestRepeaterKm = 2; pn.rows[2].nearestObserverKm = 8;
  const lands = Object.assign(kommuner(), { layer: 'landsdel', param: 'landsdel' });
  lands.rows.forEach((r) => { r.gaps = undefined; });
  const w = world({ hash: '#/analytics?tab=dagi-areas&layer=postnummer&gap=observer', answers: { postnummer: pn, landsdel: lands } });
  await w.render();
  await settle();
  assert.deepStrictEqual(shown(w), ['8000', '4970']);
  assert.strictEqual(gapInfo(w).find('analytics-dagi-gap-count')[0].textContent, '2 of 3 postnumre have no observer.');
  w.box.all().find((e) => e.getAttribute && e.getAttribute('data-layer') === 'landsdel' && e.tagName === 'BUTTON').click();
  await settle();
  assert.deepStrictEqual(shown(w), []);
  assert.strictEqual(gapInfo(w).find('analytics-dagi-gap-count')[0].textContent, 'No gaps: every landsdel has an observer.');
  assert.ok(/layer=landsdel/.test(w.hash) && /gap=observer/.test(w.hash), w.hash);
});

test('#1034 a newer pass moves a row into or out of the gap list (the same rows)', async () => {
  const first = gapKommuner();
  const w = world({ hash: '#/analytics?tab=dagi-areas&gap=repeater', answers: { kommune: first }, overviewGeneratedAt: '2026-12-01T10:05:00Z' });
  w.entry = { layer: 'kommune', param: 'kommune', code: '0751', label: 'Aarhus' };
  w.hash = '#/analytics?tab=dagi-areas&kommune=0751&layer=kommune&gap=repeater';
  await w.render();
  await settle();
  assert.deepStrictEqual(shown(w), ['0727', '0400']);
  const next = gapKommuner();
  next.generatedAt = '2026-12-01T10:05:00Z';
  next.rows.find((r) => r.code === '0727').gaps = ['no-observer'];
  w.answers.kommune = next;
  const made = w.made;
  await w.render();
  await settle();
  assert.deepStrictEqual(shown(w), ['0400'], 'Odder got a repeater');
  assert.strictEqual(gapInfo(w).find('analytics-dagi-gap-count')[0].textContent, '1 of 8 kommuner have no repeater.');
  assert.strictEqual(w.made, made);
});

let finished = 0;
process.on('exit', (code) => {
  if (code === 0 && finished !== queue.length) {
    console.error(`only ${finished} of ${queue.length} tests finished`);
    process.exitCode = 1;
  }
});
/* ---------- #1119 fix round: population everywhere, the labels ---------- */

const sortSelect = (w) => w.box.find('analytics-dagi-sort-select')[0].children.find((c) => c.tagName === 'SELECT');
const sortOpt = (w, k) => sortSelect(w).children.find((o) => o.value === k);
// The credit under the table: the element right after the table's wrap.
const tableCredit = (w) => {
  const wrap = w.box.find('analytics-dagi-table-wrap')[0];
  const sib = wrap.parentNode.children;
  return sib[sib.indexOf(wrap) + 1];
};

test('#1119 Population without a gap: a column and a sort, high first; the linked DST credit under the table', async () => {
  const w = world({ answers: { kommune: gapKommuner() } });
  await w.render();
  await settle();
  const table = w.box.find('analytics-dagi-table')[0];
  assert.strictEqual(table.getAttribute('data-gap'), null, 'no gap filter');
  assert.ok(w.header('population'), 'no Population header');
  assert.strictEqual(w.cell('0751', 'population').textContent, '375,000');
  assert.ok(!sortOpt(w, 'population').hidden && !sortOpt(w, 'population').disabled, 'Population is not offered as a sort');
  assert.ok(sortOpt(w, 'nearestRepeaterKm').hidden, 'a gap distance is offered without its gap');
  const calls = w.calls.length;
  w.header('population').find('analytics-dagi-sort')[0].fire('click');
  await settle();
  assert.strictEqual(table.getAttribute('data-sort'), 'population');
  assert.ok(/[?&]sort=population(&|$)/.test(w.hash), 'sort= not in the URL: ' + w.hash);
  assert.ok(!/gap=/.test(w.hash), 'a gap in the URL: ' + w.hash);
  assert.deepStrictEqual(w.codes().slice(0, 3), ['0101', '0751', '0147'], 'not high first');
  assert.strictEqual(w.calls.length, calls, 'a sort sent a request');
  // The credit: under the table, linked to the table's StatBank page.
  const c = tableCredit(w);
  assert.ok(c && String(c.className).includes('analytics-dagi-pop-credit'), 'no credit right under the table: ' + (c && c.className));
  assert.strictEqual(c.hidden, false);
  assert.strictEqual(c.textContent, 'Population: ' + POP_CREDIT);
  const a = c.find('analytics-dagi-pop-link')[0];
  assert.ok(a && a.tagName === 'A', 'the credit is not a link');
  assert.strictEqual(a.href, 'https://www.statistikbanken.dk/FOLK1A');
  assert.strictEqual(a.textContent, POP_CREDIT);
  assert.strictEqual(a.rel, 'noopener');
  assert.strictEqual(gapInfo(w).hidden, true, 'the gap notes show without a gap');
});

test('#1119 the credit link: the layer\'s table, else the terms page; an unsafe URL is not linked; no population source, no credit', () => {
  const t = world().mod._test;
  const doc = makeDoc();
  const one = (pop) => t.popCredit(doc, pop);
  const linkOf = (el) => (el.find('analytics-dagi-pop-link')[0] || {}).href || '';
  assert.strictEqual(linkOf(one({ credit: 'C', tableLinks: [{ id: 'POSTNR1', url: 'https://www.statistikbanken.dk/POSTNR1' }], termsUrl: 'https://www.dst.dk/t' })), 'https://www.statistikbanken.dk/POSTNR1');
  assert.strictEqual(linkOf(one({ credit: 'C', termsUrl: 'https://www.dst.dk/t' })), 'https://www.dst.dk/t', 'no table: the terms page');
  const bad = one({ credit: 'C', tableLinks: [{ id: 'X', url: 'javascript:alert(1)' }], termsUrl: '//evil.example' });
  assert.strictEqual(bad.find('analytics-dagi-pop-link').length, 0, 'an unsafe URL became a link');
  assert.strictEqual(bad.textContent, 'Population: C', 'the credit text stays');
  assert.strictEqual(one(null), null);
  assert.strictEqual(one({ credit: '' }), null);
  // Several tables: the credit links the first, the rest follow by id.
  const two = one({ credit: 'C', tableLinks: [{ id: 'A', url: 'https://x.example/A' }, { id: 'B', url: 'https://x.example/B' }] });
  assert.deepStrictEqual(two.find('analytics-dagi-pop-link').map((e) => e.href), ['https://x.example/A', 'https://x.example/B']);
  assert.strictEqual(two.textContent, 'Population: C · B');
});

test('#1119 the credit follows the layer; a layer without a population source has none', async () => {
  const pn = gapKommuner();
  pn.layer = 'postnummer'; pn.param = 'postnr';
  pn.population = Object.assign({}, pn.population, { tableLinks: [{ id: 'POSTNR1', period: '2026', url: 'https://www.statistikbanken.dk/POSTNR1' }] });
  const none = Object.assign(kommuner(), { layer: 'region', param: 'dkregion' });
  delete none.population;
  const w = world({ answers: { kommune: gapKommuner(), postnummer: pn, region: none } });
  await w.render();
  await settle();
  // The table's credit (the map's sits in the hidden map box).
  const credits = () => [tableCredit(w)].filter((e) => !e.hidden);
  const layerBtn = (l) => w.box.find('analytics-dagi-layer').find((b) => b.getAttribute('data-layer') === l);
  layerBtn('postnummer').fire('click');
  await settle();
  assert.deepStrictEqual(credits().map((c) => c.find('analytics-dagi-pop-link')[0].href), ['https://www.statistikbanken.dk/POSTNR1']);
  layerBtn('region').fire('click');
  await settle();
  assert.strictEqual(credits().length, 0, 'a credit without a population source');
});

test('#1117 F9: the nearest-repeater label says it counts repeaters of any status; F7: the hint says "last seen"', async () => {
  const w = world({ hash: '#/analytics?tab=dagi-areas&layer=kommune&gap=repeater', answers: { kommune: gapKommuner() } });
  await w.render();
  await settle();
  assert.ok(/any status/.test(sortOpt(w, 'nearestRepeaterKm').textContent), 'option: ' + sortOpt(w, 'nearestRepeaterKm').textContent);
  const th = w.header('nearestRepeaterKm');
  assert.ok(/any status/.test(th.textContent), 'header: ' + th.textContent);
  assert.ok(/any status/.test(th.getAttribute('title') || ''), 'header title: ' + th.getAttribute('title'));
  const css = require('fs').readFileSync(require('path').join(__dirname, 'public/style.css'), 'utf8');
  const before = /td\[data-k="nearestRepeaterKm"\]::before \{ content: "([^"]*)"/.exec(css);
  assert.ok(before && /any status/.test(before[1]), 'the phone label: ' + (before && before[1]));
  assert.ok(!/:not\(\[data-gap\]\) \[data-k="population"\]/.test(css), 'style.css still hides Population without a gap');
  assert.ok(!/last heard/.test(w.box.textContent), 'a "last heard" left in the table');
});


test('#1119 R1: analytics.js drops gap= with layer=, sort= and map= when another tab is chosen', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, 'public', 'analytics.js'), 'utf8');
  const m = /'dagi-areas': \[([^\]]*)\]/.exec(src);
  assert.ok(m, 'no TAB_URL_PARAMS entry for dagi-areas');
  const keys = m[1].split(',').map((k) => k.trim().replace(/'/g, '')).sort();
  // Every key the tab writes (viewParams) belongs to the tab, and only those.
  const t = world().mod._test;
  const written = Object.keys(t.viewParams({ layer: 'kommune', sort: 'heard', map: true, gap: 'repeater' })).sort();
  assert.deepStrictEqual(keys, written, 'TAB_URL_PARAMS[\'dagi-areas\'] is out of step with viewParams');
  assert.ok(keys.includes('gap'), 'gap= is not dropped on a tab switch');
});

test('#1119 R3: the gap notes go while a new layer loads, come back for it, and stay gone if its fetch fails', async () => {
  const lands = Object.assign(kommuner(), { layer: 'landsdel', param: 'landsdel' });
  lands.rows.forEach((r, i) => { r.gaps = i === 0 ? ['no-observer'] : undefined; });
  const w = world({ hash: '#/analytics?tab=dagi-areas&layer=kommune&gap=observer', answers: { kommune: gapKommuner(), landsdel: lands } });
  await w.render();
  await settle();
  assert.strictEqual(gapInfo(w).hidden, false);
  assert.strictEqual(gapInfo(w).find('analytics-dagi-gap-count')[0].textContent, '6 of 8 kommuner have no observer.');
  const layerBtn = (l) => w.box.all().find((e) => e.getAttribute && e.getAttribute('data-layer') === l && e.tagName === 'BUTTON');
  w.hold = true;
  layerBtn('landsdel').click();
  await settle();
  assert.strictEqual(w.held.length, 1, 'the landsdel request is not in flight');
  assert.strictEqual(gapInfo(w).hidden, true, 'the kommune notes show under "Loading…"');
  assert.strictEqual(gapInfo(w).textContent, '', 'the kommune notes are still there');
  w.hold = false;
  w.held.splice(0).forEach((f) => f());
  await settle();
  assert.strictEqual(gapInfo(w).hidden, false);
  assert.strictEqual(gapInfo(w).find('analytics-dagi-gap-count')[0].textContent, '1 of ' + lands.rows.length + ' landsdele have no observer.');
  w.fail = true;
  layerBtn('region').click();
  await settle();
  assert.ok(/Could not load the comparison/.test(w.box.textContent), 'no failure message');
  assert.strictEqual(gapInfo(w).hidden, true, 'the landsdel notes stay after a failed fetch');
  assert.strictEqual(gapInfo(w).textContent, '');
});

test('#1119 R4 (V6): style.css shows the sorted number on a phone for every sort, Population included', () => {
  const css = require('fs').readFileSync(require('path').join(__dirname, 'public', 'style.css'), 'utf8');
  const t = world().mod._test;
  const start = css.indexOf('.analytics-dagi-table td::before');
  const phone = css.lastIndexOf('@media (max-width: 600px)', start);
  const block = css.slice(phone, css.indexOf('}\n}', phone));
  t.METRICS.filter((m) => m.key !== 'name').forEach((m) => {
    const sel = '.analytics-dagi-table[data-sort="' + m.key + '"] td[data-k="' + m.key + '"]';
    assert.ok(block.includes(sel), 'the phone list shows no number when sorted by ' + m.option + ': ' + sel);
  });
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e && e.stack || e)); }
    finished++;
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
