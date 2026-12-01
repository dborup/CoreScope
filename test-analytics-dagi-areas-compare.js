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
  return Object.assign({ code, name, areaKm2: 100, nodes: 0, repeaters: 0, rooms: 0, companions: 0, sensors: 0, otherRoles: 0, active: 0, degraded: 0,
    silent: 0, new7d: 0, observers: 0, heard: 0, relayed: 0, avgHopsHeard: null, avgHopsRelayed: null, repeatersPer100Km2: 0, observersPer100Km2: 0, gaps: ['no-nodes'] }, over || {});
}

function kommuner() {
  return {
    layer: 'kommune', param: 'kommune', generatedAt: '2026-12-01T10:00:00Z', windowFrom: '2026-11-30T10:00:00Z', windowTo: '2026-12-01T10:00:00Z',
    partialWindow: false, coveredHours: 24, credit: 'DAGI credit', totals: { nodes: 120, unpositioned: 3, outsideDenmark: 2 },
    rows: [
      row('0101', 'København', { nodes: 30, repeaters: 22, areaKm2: 90.1, repeatersPer100Km2: 22 / 0.901, observers: 4, heard: 900, active: 20, gaps: undefined }),
      row('0147', 'Frederiksberg', { nodes: 5, repeaters: 4, areaKm2: 8.7, repeatersPer100Km2: 4 / 0.087, heard: 300, active: 4, gaps: ['no-observer'] }),
      row('0411', 'Christiansø', { outsideKommune: true, nodes: 1, repeaters: 1, areaKm2: 0.35, repeatersPer100Km2: null, observersPer100Km2: null, gaps: ['no-observer', 'nothing-heard'] }),
      row('0751', 'Aarhus', { nodes: 80, repeaters: 71, areaKm2: 468.9, repeatersPer100Km2: 71 / 4.689, observers: 12, heard: 14233, active: 64, avgHopsHeard: 4.24, gaps: undefined }),
      row('0580', 'Aabenraa', { nodes: 4, repeaters: 4, areaKm2: 940, repeatersPer100Km2: 4 / 9.4, heard: 0, gaps: ['no-observer', 'nothing-heard'] }),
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
  w.dagi = dagi;
  const fetch = (url) => {
    calls.push(url);
    const m = /dagi-areas\?layer=(\w+)/.exec(url);
    let body;
    if (m) body = w.answers[m[1]] || Object.assign(kommuner(), { layer: m[1] });
    else body = overviewOf(kommuner().rows[3]);
    if (opts.holdComparison && m) return new Promise(() => {});
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(JSON.parse(JSON.stringify(body))) });
  };
  const perf = [];
  w.mod = loadPublic('analytics-dagi-areas.js', { document: doc, URLState, performance: { now: () => Date.now(), mark() {}, measure(n) { perf.push(n); } } }).AnalyticsDagiAreas;
  w.perf = perf;
  w.box = doc.createElement('div');
  w.render = () => w.mod.render(w.box, { doc, dagi, fetch, urlState: URLState, getHash: () => w.hash, setHash: (h) => { w.hash = h; } });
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
  const s = t.densityTitle({ repeaters: 83, areaKm2: 8649.2, repeatersPer100Km2: 83 / 86.492 });
  assert.ok(s.includes(t.DENSITY_HOW), s);
  assert.ok(/every repeater with a position in the area, active or silent/.test(t.DENSITY_HOW), t.DENSITY_HOW);
  assert.ok(/DAGI land area in units of 100 km²/.test(t.DENSITY_HOW), t.DENSITY_HOW);
  assert.ok(s.includes('83 repeaters ÷ 86.49 (8,649 km²) = 0.96'), s);
  assert.ok(/unrounded/.test(s), s);
  assert.ok(t.densityTitle({ repeaters: 1, areaKm2: 200, repeatersPer100Km2: 0.5 }).includes('1 repeater ÷ 2.00 (200 km²) = 0.50'));
  const chr = t.densityTitle({ outsideKommune: true, repeaters: 1, areaKm2: 0.35, repeatersPer100Km2: null });
  assert.ok(/Christiansø is outside the kommune division/.test(chr), chr);
});

test('the overview density card uses the same convention and the tooltip', async () => {
  const w = world({ entry: { layer: 'kommune', param: 'kommune', code: '0751', name: 'Aarhus', label: 'Aarhus', title: 'Kommune' } });
  await w.render();
  await settle();
  const card = w.box.all().find((e) => e.getAttribute('data-stat') === 'density');
  assert.strictEqual(card.children[0].textContent, (71 / 4.689).toFixed(2));
  assert.ok(card.getAttribute('title').includes('71 repeaters ÷ 4.69 (469 km²)'), card.getAttribute('title'));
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
    for (const m of t.METRICS) {
      const hash = URLState.updateHashParams(t.viewParams({ layer, sort: m.key }), '#/analytics?tab=dagi-areas&kommune=0751');
      const v = t.parseView(hash, null);
      assert.deepStrictEqual([v.layer, v.sort], [layer, m.key], hash);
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
  assert.strictEqual(w.cell('0101', 'repeatersPer100Km2').textContent, (22 / 0.901).toFixed(2));
  assert.strictEqual(w.cell('0411', 'repeatersPer100Km2').textContent, '—');
  assert.ok(w.cell('0751', 'repeatersPer100Km2').getAttribute('title').includes('71 repeaters ÷ 4.69'));
  assert.strictEqual(w.cell('0751', 'heard').textContent, '14,233');
  assert.strictEqual(w.cell('0580', 'gaps').textContent, 'No observerNothing heard');
  assert.strictEqual(w.cell('0751', 'gaps').textContent, '');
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
  const name = w.cell('1050', 'name').textContent;
  assert.ok(name.includes('1050') && name.includes('København K'), name);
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

let finished = 0;
process.on('exit', (code) => {
  if (code === 0 && finished !== queue.length) {
    console.error(`only ${finished} of ${queue.length} tests finished`);
    process.exitCode = 1;
  }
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
