/**
 * #1916: while the server holds less than 24 h of traffic (partialWindow,
 * coveredHours), a kommune's "Seen relay airtime, at least" figures are
 * shares of a full 24 h and so too low. The card's partial-window note names
 * the list, and the list says so too, also when it is empty; the figures are
 * not scaled. The sentence is BusiestRepeaters.PARTIAL_AIRTIME_TEXT, the one
 * shared helper. A full 24 h shows neither.
 *
 * The real files in a vm sandbox (tests/fake-dom.js), as in
 * test-issue-1829-relay-airtime.js, whose answer shape and world() this
 * file uses.
 */
'use strict';
const assert = require('assert');
const { makeDoc, loadPublic, flush } = require('./tests/fake-dom');
const URLState = require('./public/url-state.js');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }

const pk = (i) => (i.toString(16).padStart(2, '0')).repeat(32);

function repeaters(n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push({ publicKey: pk(i + 1), name: 'Relay ' + String(i + 1).padStart(2, '0'), seenAirtimePct: 3 - i * 0.2, observers: i % 4 });
  }
  return out;
}

function overview(over) {
  return Object.assign({
    layer: 'kommune', param: 'kommune', generatedAt: '2026-12-29T10:00:00Z', windowFrom: '2026-12-28T10:00:00Z', windowTo: '2026-12-29T10:00:00Z',
    partialWindow: false, coveredHours: 24, credit: 'DAGI credit',
    row: { code: '0751', name: 'Aarhus', areaKm2: 468.9, nodes: 7, repeaters: 5, activeRepeaters: 4, rooms: 1, companions: 1, sensors: 0, otherRoles: 0,
      active: 6, degraded: 1, silent: 1, new7d: 1, observers: 2, heard: 3, relayed: 1, avgHopsHeard: 1, avgHopsRelayed: 2, repeatersPer100Km2: 0.85 },
    heardPerHour: Array(24).fill(0), relayedPerHour: Array(24).fill(0),
    busiestRepeaters: [{ publicKey: 'ab'.repeat(32), name: 'AAR-Rptr-01', relayed: 12, passedOn: 10 }],
    relayAirtime: { minPct: 0.5, windowHours: 24, windowTo: '2026-12-29T09:58:00Z', repeaters: [
      { publicKey: pk(1), name: 'Relay B', seenAirtimePct: 1.1378, observers: 3 },
      { publicKey: pk(2), name: 'Relay A', seenAirtimePct: 0.6741, observers: 2, reportedTxAirtimePct: 3, reportedHours: 23.83 },
      { publicKey: pk(3), name: 'Amb A', seenAirtimePct: 0.5899, observers: 1 },
    ] },
    totals: { nodes: 20, unpositioned: 0, outsideDenmark: 0 },
  }, over || {});
}

// The shared airtime helpers, loaded as the page loads them, then the tab.
function loadTab(doc) {
  const win = loadPublic('observer-airtime.js');
  loadPublic('busiest-repeaters.js', { window: win });
  return loadPublic('analytics-dagi-areas.js', { window: Object.assign(win, { document: doc }), document: doc, URLState, AbortController }).AnalyticsDagiAreas;
}

function world(opts) {
  opts = opts || {};
  const doc = makeDoc();
  const w = { doc, calls: [], entry: { layer: 'kommune', param: 'kommune', code: '0751', name: 'Aarhus', label: 'Aarhus', title: 'Kommune' },
    release: {}, answer: overview(opts.overview), hash: '#/analytics?tab=dagi-areas&kommune=0751', box: doc.createElement('div') };
  const dagi = {
    enabled: () => Promise.resolve(true),
    ready: () => Promise.resolve(),
    selectedEntry: () => w.entry,
    queryString: () => '&' + w.entry.param + '=' + w.entry.code,
    creditElement: () => null,
    compareNames: (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  };
  const fetch = (url) => {
    const ok = (body) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    // opts.gated: the comparison table's answer and the overview's wait for
    // w.release.areas / w.release.area, so a test picks which lands last.
    // The table's answer has no relayAirtime, as the server sends it.
    if (/\/dagi-areas\?/.test(url)) {
      const body = Object.assign({ layer: 'kommune', param: 'kommune', rows: [], totals: {} }, opts.areas);
      if (!opts.gated) return ok(body);
      return new Promise((res, rej) => { w.release.areas = (fail) => (fail ? rej(new Error('down')) : res(ok(body))); });
    }
    w.calls.push(url);
    if (/\/dagi-area\/nodes/.test(url)) return ok({ layer: 'kommune', code: '0751', kind: 'quiet', generatedAt: w.answer.generatedAt, total: 0, rows: [] });
    // As in a browser: an element taken out of the page (the "Loading…"
    // put up before this request) loses the focus.
    let el = doc.activeElement;
    while (el && el !== w.box) el = el.parentNode;
    if (!el) doc.activeElement = null;
    if (opts.gated && !/\/dagi-area\/nodes/.test(url)) {
      const answer = w.answer;
      return new Promise((res, rej) => { w.release.area = (fail) => (fail ? rej(new Error('down')) : res(ok(answer))); });
    }
    return ok(w.answer);
  };
  w.mod = loadTab(doc);
  w.render = async () => { const p = w.mod.render(w.box, { doc, dagi, fetch, urlState: URLState, getHash: () => w.hash, setHash: (h) => { w.hash = h; }, reveal() {} }); if (opts.gated) { w.pending = p; await settle(); return; } await p; await settle(); };
  w.find = (cls) => w.box.find(cls);
  w.section = () => w.find('analytics-dagi-airtime')[0];
  w.rows = () => w.find('analytics-dagi-airtime-row');
  w.shown = () => w.rows().filter((r) => !r.hidden);
  w.toggle = () => w.find('analytics-dagi-airtime-toggle')[0];
  return w;
}

async function settle() { for (let i = 0; i < 8; i++) await flush(); }


const PARTIAL = { partialWindow: true, coveredHours: 6.04 };
const notes = (w) => w.find('analytics-dagi-notices')[0] ? w.find('analytics-dagi-notices')[0].children.map((p) => p.textContent) : [];
const partialLine = (w) => w.find('analytics-dagi-airtime-partial').map((p) => p.textContent);

test('the shared sentence: short, says it is a share of 24 h and too low until 24 h are held', () => {
  const w = world();
  const B = w.mod && loadPublic('busiest-repeaters.js', { window: loadPublic('observer-airtime.js') }).BusiestRepeaters;
  assert.strictEqual(B.PARTIAL_AIRTIME_TEXT, 'Seen airtime is a share of a full 24 h, so it is too low until the server holds 24 h.');
});

test('partial with a list: the note names the list, the list has the sentence, the figures are not scaled', async () => {
  const full = world();
  await full.render();
  const fullPct = full.rows().map((r) => r.find('analytics-dagi-airtime-pct')[0].textContent);
  const w = world({ overview: PARTIAL });
  await w.render();
  const n = notes(w).find((t) => /not 24 h/.test(t)) || '';
  assert.ok(/^The server holds 6\.0 h of traffic, not 24 h: the packet numbers and per-hour rates cover those hours/.test(n), 'hours note ' + n);
  assert.ok(/seen relay airtime list is too low until 24 h are loaded\.$/.test(n), 'the note does not name the airtime list: ' + n);
  assert.deepStrictEqual(partialLine(w), ['Seen airtime is a share of a full 24 h, so it is too low until the server holds 24 h.']);
  assert.deepStrictEqual(w.rows().map((r) => r.find('analytics-dagi-airtime-pct')[0].textContent), fullPct, 'the figures changed');
  assert.deepStrictEqual(fullPct, ['≥1.1%', '≥0.7%', '≥0.6%']);
  // The sentence sits under the "at least" note, above the table.
  const kids = w.section().children.map((c) => c.className);
  assert.ok(kids.indexOf('text-muted analytics-dagi-airtime-partial') === kids.indexOf('text-muted analytics-dagi-airtime-note') + 1, 'order ' + kids.join(' | '));
});

test('partial with an empty list: the sentence and the empty line, so it does not read as "nobody"', async () => {
  const w = world({ overview: Object.assign({}, PARTIAL, { relayAirtime: { minPct: 0.5, windowHours: 24, windowTo: '2026-12-29T09:58:00Z', repeaters: [] } }) });
  await w.render();
  assert.deepStrictEqual(partialLine(w), ['Seen airtime is a share of a full 24 h, so it is too low until the server holds 24 h.']);
  assert.strictEqual(w.find('analytics-dagi-airtime-empty').length, 1);
  assert.ok(notes(w).some((t) => /seen relay airtime list is too low until 24 h are loaded/.test(t)), 'note ' + notes(w).join(' / '));
});

test('a full 24 h: no partial note, no sentence in the list', async () => {
  const w = world();
  await w.render();
  assert.ok(!notes(w).some((t) => /not 24 h|too low/.test(t)), 'notes ' + notes(w).join(' / '));
  assert.strictEqual(partialLine(w).length, 0);
});

test('partial without an airtime list (postnummer, an older server): the hours note as before, no list named', async () => {
  const over = Object.assign({}, PARTIAL);
  const w = world({ overview: over });
  delete w.answer.relayAirtime;
  await w.render();
  const n = notes(w).find((t) => /not 24 h/.test(t)) || '';
  assert.strictEqual(n, 'The server holds 6.0 h of traffic, not 24 h: the packet numbers and per-hour rates cover those hours.');
  assert.strictEqual(partialLine(w).length, 0);
});

// #1916 review F1: the notices area has two writers (the overview, the
// comparison table). The note is the same in both orders of arrival.
const HOURS = 'The server holds 6.0 h of traffic, not 24 h: the packet numbers and per-hour rates cover those hours';
const WITH = HOURS + ', and the seen relay airtime list is too low until 24 h are loaded.';
const WITHOUT = HOURS + '.';
const hoursNote = (w) => notes(w).filter((t) => /not 24 h/.test(t));
const AREAS_PARTIAL = { areas: { partialWindow: true, coveredHours: 6.04 } };

for (const order of [['area', 'areas'], ['areas', 'area']]) {
  test('both answers partial, ' + order.join(' then ') + ' last: the note names the airtime list', async () => {
    const w = world(Object.assign({ gated: true, overview: PARTIAL }, AREAS_PARTIAL));
    await w.render();
    for (const k of order) { w.release[k](); await settle(); }
    await w.pending; await settle();
    assert.deepStrictEqual(hoursNote(w), [WITH]);
  });
}

test('the table answers first and fails/the overview answers: the clause stays; the overview fails: no clause, no stale state', async () => {
  const w = world(Object.assign({ gated: true, overview: PARTIAL }, AREAS_PARTIAL));
  await w.render();
  w.release.areas(); await settle();
  w.release.area(); await settle();
  await w.pending; await settle();
  assert.deepStrictEqual(hoursNote(w), [WITH]);
  const t = world(Object.assign({ gated: true, overview: PARTIAL }, AREAS_PARTIAL));
  await t.render();
  t.release.area(); await settle();
  t.release.areas(true); await settle();   // the table fails: the overview's note stays
  assert.deepStrictEqual(hoursNote(t), [WITH]);
  const o = world(Object.assign({ gated: true, overview: PARTIAL }, AREAS_PARTIAL));
  await o.render();
  o.release.area(true); await settle();   // the overview fails
  o.release.areas(); await settle();
  assert.deepStrictEqual(hoursNote(o), [WITHOUT], 'the table alone must not name a list nobody drew');
});

test('another kommune: the old overview does not put the clause on the new area', async () => {
  const w = world({ overview: PARTIAL });
  await w.render();
  assert.deepStrictEqual(hoursNote(w), [WITH]);
  // The next area has no list (as a postnummer): nothing from before stays.
  w.entry = { layer: 'postnummer', param: 'postnummer', code: '8000', name: '8000', label: '8000', title: 'Postnummer' };
  w.answer = overview(Object.assign({ layer: 'postnummer', param: 'postnummer' }, PARTIAL));
  delete w.answer.relayAirtime;
  await w.render();
  assert.deepStrictEqual(hoursNote(w), [WITHOUT]);
});

test('areas without relayAirtime: the table\'s answer adds no clause in either order', async () => {
  for (const order of [['area', 'areas'], ['areas', 'area']]) {
    const w = world(Object.assign({ gated: true, overview: PARTIAL }, AREAS_PARTIAL));
    delete w.answer.relayAirtime;
    await w.render();
    for (const k of order) { w.release[k](); await settle(); }
    await w.pending; await settle();
    assert.deepStrictEqual(hoursNote(w), [WITHOUT], order.join());
  }
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✓ ' + name); } catch (e) { failed++; console.log('  ✗ ' + name + '\n    ' + (e && e.stack || e)); }
  }
  console.log('\n#1916 partial airtime note: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
