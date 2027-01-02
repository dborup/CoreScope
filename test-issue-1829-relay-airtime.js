/**
 * #1829 M2: Analytics › Areas (DAGI), a kommune's card lists "Seen relay
 * airtime, at least" from GET /api/analytics/dagi-area's relayAirtime
 * (cmd/server/dagi_area_relay_airtime.go). The real files run in a vm
 * sandbox (tests/fake-dom.js): observer-airtime.js and busiest-repeaters.js
 * (the shared airtime format) and analytics-dagi-areas.js. Answers are in
 * the server's shape, names synthetic.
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
    answer: overview(opts.overview), hash: '#/analytics?tab=dagi-areas&kommune=0751', box: doc.createElement('div') };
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
    if (/\/dagi-areas\?/.test(url)) return ok({ layer: 'kommune', param: 'kommune', rows: [], totals: {} });
    w.calls.push(url);
    if (/\/dagi-area\/nodes/.test(url)) return ok({ layer: 'kommune', code: '0751', kind: 'quiet', generatedAt: w.answer.generatedAt, total: 0, rows: [] });
    // As in a browser: an element taken out of the page (the "Loading…"
    // put up before this request) loses the focus.
    let el = doc.activeElement;
    while (el && el !== w.box) el = el.parentNode;
    if (!el) doc.activeElement = null;
    return ok(w.answer);
  };
  w.mod = loadTab(doc);
  w.render = async () => { await w.mod.render(w.box, { doc, dagi, fetch, urlState: URLState, getHash: () => w.hash, setHash: (h) => { w.hash = h; }, reveal() {} }); await settle(); };
  w.find = (cls) => w.box.find(cls);
  w.section = () => w.find('analytics-dagi-airtime')[0];
  w.rows = () => w.find('analytics-dagi-airtime-row');
  w.shown = () => w.rows().filter((r) => !r.hidden);
  w.toggle = () => w.find('analytics-dagi-airtime-toggle')[0];
  return w;
}

async function settle() { for (let i = 0; i < 8; i++) await flush(); }

test('the texts: the observer mark under three observers, minutes per day, the "at least" sentence', () => {
  const t = world().mod._test;
  assert.strictEqual(t.observerMark(1), 'mostly seen by one observer');
  assert.strictEqual(t.observerMark(2), 'seen by two observers');
  assert.strictEqual(t.observerMark(3), '');
  assert.strictEqual(t.observerMark(17), '');
  assert.strictEqual(t.airtimeMinutesText(1.1378), '16.4 min/day', '1.1378 % of 1,440 minutes');
  assert.strictEqual(t.airtimeMinutesText(0.5), '7.2 min/day');
  assert.strictEqual(t.AIRTIME_TITLE, 'Seen relay airtime, at least');
  assert.ok(/only what reaches an observer is counted/i.test(t.AIRTIME_NOTE) && /far from observers looks quiet/i.test(t.AIRTIME_NOTE), t.AIRTIME_NOTE);
  assert.strictEqual(t.reportedText(3, 23.83), 'Reported by the node: 3.0% of the last 24 h, all it sends, not only relaying');
  assert.strictEqual(t.reportedText(0.04, 2.5), 'Reported by the node: <0.1% of the last 2.5 h, all it sends, not only relaying');
});

test('the list: heading, note, one row per repeater with link, seen airtime, minutes, observers and mark; no rank', async () => {
  const w = world();
  await w.render();
  const sec = w.section();
  assert.ok(sec, 'the section is drawn');
  assert.strictEqual(sec.id, 'dagiRelayAirtime', 'an id a link can point at');
  assert.strictEqual(sec.find('analytics-dagi-airtime-title')[0].textContent, 'Seen relay airtime, at least');
  assert.strictEqual(sec.find('analytics-dagi-airtime-note')[0].textContent, w.mod._test.AIRTIME_NOTE);
  const rows = w.rows();
  assert.strictEqual(rows.length, 3);
  const name = rows[0].find('analytics-dagi-airtime-name')[0];
  assert.strictEqual(name.textContent, 'Relay B');
  assert.strictEqual(name.href, '#/nodes/' + pk(1));
  assert.strictEqual(rows[0].find('analytics-dagi-airtime-pct')[0].textContent, '≥1.1%');
  assert.strictEqual(rows[0].find('analytics-dagi-airtime-min')[0].textContent, '16.4 min/day');
  assert.strictEqual(rows[0].find('analytics-dagi-airtime-obs')[0].textContent, '3');
  assert.strictEqual(rows[0].find('analytics-dagi-airtime-mark').length, 0, 'three observers: no mark');
  assert.strictEqual(rows[1].find('analytics-dagi-airtime-mark')[0].textContent, 'seen by two observers');
  assert.strictEqual(rows[2].find('analytics-dagi-airtime-mark')[0].textContent, 'mostly seen by one observer');
  // The node's own report: beside the seen figure, only where it reports.
  assert.strictEqual(rows[0].find('analytics-dagi-airtime-reported').length, 0);
  assert.strictEqual(rows[1].find('analytics-dagi-airtime-reported')[0].textContent, 'Reported by the node: 3.0% of the last 24 h, all it sends, not only relaying');
  // No rank, no crown, no winner words; an unnumbered list of rows.
  const text = sec.textContent;
  assert.ok(!/busiest|winner|crown|\btop\b|#1/i.test(text), text);
  assert.ok(!sec.all().some((e) => e.children.length === 0 && /^\s*\d+\.\s*$/.test(e.textContent)), 'no rank number');
  assert.strictEqual(sec.find('analytics-dagi-busiest-rank').length, 0);
  assert.ok(!sec.all().some((e) => e.tagName === 'OL'), 'no ordered list');
  const heads = sec.all().filter((e) => e.tagName === 'TH').map((e) => e.textContent);
  assert.deepStrictEqual(heads, ['Repeater', 'Seen airtime', 'Observers']);
  // Still the passed-on list beside it.
  assert.strictEqual(w.find('analytics-dagi-busiest').length, 1);
});

test('the first 10 with "Show all N"; a click shows all and "Show fewer" folds it again', async () => {
  const w = world({ overview: { relayAirtime: { minPct: 0.5, windowHours: 24, repeaters: repeaters(13) } } });
  await w.render();
  assert.strictEqual(w.rows().length, 13);
  assert.strictEqual(w.shown().length, 10);
  const t = w.toggle();
  assert.strictEqual(t.textContent, 'Show all 13 repeaters');
  assert.strictEqual(t.getAttribute('aria-expanded'), 'false');
  assert.strictEqual(t.type, 'button');
  t.click();
  assert.strictEqual(w.shown().length, 13);
  assert.strictEqual(w.toggle().textContent, 'Show fewer');
  assert.strictEqual(w.toggle().getAttribute('aria-expanded'), 'true');
  w.toggle().click();
  assert.strictEqual(w.shown().length, 10);
  assert.strictEqual(w.calls.length, 1, 'no request for a toggle');
});

test('ten or fewer: no toggle', async () => {
  const w = world({ overview: { relayAirtime: { minPct: 0.5, windowHours: 24, repeaters: repeaters(10) } } });
  await w.render();
  assert.strictEqual(w.shown().length, 10);
  assert.strictEqual(w.toggle(), undefined);
});

test('"Show all" stays open when the same area is drawn again, and folds for another area', async () => {
  const w = world({ overview: { relayAirtime: { minPct: 0.5, windowHours: 24, repeaters: repeaters(13) } } });
  await w.render();
  w.toggle().click();
  await w.render(); // the same area again (a settings change, a re-pick)
  assert.strictEqual(w.shown().length, 13, 'kept open');
  assert.strictEqual(w.toggle().textContent, 'Show fewer');
  w.entry = Object.assign({}, w.entry, { code: '0101', name: 'København', label: 'København' });
  await w.render();
  assert.strictEqual(w.shown().length, 10, 'another area starts folded');
  w.entry = Object.assign({}, w.entry, { code: '0751', name: 'Aarhus', label: 'Aarhus' });
  await w.render();
  assert.strictEqual(w.shown().length, 10, 'back on the first: folded, it was left');
});

test('the redraw gives the focus back to the "Show all" button that had it', async () => {
  const w = world({ overview: { relayAirtime: { minPct: 0.5, windowHours: 24, repeaters: repeaters(13) } } });
  await w.render();
  const proto = Object.getPrototypeOf(w.toggle());
  const focus = proto.focus;
  proto.focus = function () { w.doc.activeElement = this; };
  try {
    w.toggle().click();
    w.toggle().focus();
    const old = w.toggle();
    await w.render();
    assert.notStrictEqual(w.toggle(), old, 'a new button');
    assert.strictEqual(w.doc.activeElement, w.toggle(), 'the new button has the focus');
    w.doc.activeElement = null;
    await w.render();
    assert.strictEqual(w.doc.activeElement, null, 'no focus taken when it was elsewhere');
  } finally { proto.focus = focus; }
});

test('a card list and "Back to repeater rankings" bring the list back as it was', async () => {
  const w = world({ overview: { relayAirtime: { minPct: 0.5, windowHours: 24, repeaters: repeaters(13) } } });
  await w.render();
  w.toggle().click();
  const quiet = w.box.all().find((e) => e.getAttribute('data-stat') === 'quiet');
  quiet.click();
  await settle();
  assert.strictEqual(w.section(), undefined, 'the card list takes the panel');
  w.find('analytics-dagi-list-back')[0].click();
  assert.ok(w.section(), 'back');
  assert.strictEqual(w.shown().length, 13, 'still open');
});

test('an empty list says so; no block (another layer, an older server) draws nothing', async () => {
  const w = world({ overview: { relayAirtime: { minPct: 0.5, windowHours: 24, repeaters: [] } } });
  await w.render();
  assert.strictEqual(w.rows().length, 0);
  assert.strictEqual(w.find('analytics-dagi-airtime-empty')[0].textContent, 'No repeater here was seen using 0.5% or more of the last 24 h relaying.');
  const v = world({ overview: { relayAirtime: undefined } });
  await v.render();
  assert.strictEqual(v.section(), undefined);
});

// #2115: every repeater the node answers give at least the limit is listed;
// one no observer the page may show saw relaying comes without a count
// (observers absent, never 0), and the row shows a dash, not "0".
test('#2115: a row without an observer count shows a dash and no mark', async () => {
  const t = world().mod._test;
  assert.strictEqual(t.observerCountText(undefined), '—');
  assert.strictEqual(t.observerCountText(null), '—');
  assert.strictEqual(t.observerCountText(3), '3');
  assert.strictEqual(t.observerCountText(1234), '1,234');
  const w = world({ overview: { relayAirtime: { minPct: 0.5, windowHours: 24, repeaters: [
    { publicKey: pk(1), name: 'Relay B', seenAirtimePct: 1.1, observers: 2 },
    { publicKey: pk(2), name: 'Relay Q', seenAirtimePct: 0.9 },
  ] } } });
  await w.render();
  const rows = w.rows();
  assert.strictEqual(rows.length, 2);
  assert.strictEqual(rows[0].find('analytics-dagi-airtime-obs')[0].textContent, '2');
  assert.strictEqual(rows[1].find('analytics-dagi-airtime-obs')[0].textContent, '—');
  assert.strictEqual(rows[1].find('analytics-dagi-airtime-mark').length, 0, 'no observer mark without a count');
  assert.strictEqual(rows[1].find('analytics-dagi-airtime-pct')[0].textContent, '≥0.9%', 'the at-least figure as for any row');
});

test('names and keys from the network stay text', async () => {
  const w = world({ overview: { relayAirtime: { minPct: 0.5, windowHours: 24, repeaters: [
    { publicKey: 'x"><script>', name: '<img src=x onerror=alert(1)>', seenAirtimePct: 2, observers: 3 },
  ] } } });
  await w.render();
  const a = w.find('analytics-dagi-airtime-name')[0];
  assert.strictEqual(a.textContent, '<img src=x onerror=alert(1)>');
  assert.strictEqual(a.children.length, 0);
  assert.strictEqual(a.href, '#/nodes/x%22%3E%3Cscript%3E');
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✓ ' + name); } catch (e) { failed++; console.log('  ✗ ' + name + '\n    ' + (e && e.stack || e)); }
  }
  console.log('\n#1829 relay airtime list: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
