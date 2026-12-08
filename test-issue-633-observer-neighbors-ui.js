/* #633 M2 — the neighbour count, SNR and last-heard time of an observer's
 * latest /neighbors report, in the observer list cell, its slide-over and
 * the observer page's Direct Neighbors table.
 *
 * Runs the real public/observer-neighbor-report.js, observers.js and
 * observer-detail.js in a vm context (no copies).
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ✅ ${name}`); }
  catch (e) { failed++; console.log(`  ❌ ${name}: ${e.message}`); }
}

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
}

function baseCtx() {
  const ctx = {
    window: { addEventListener: () => {}, dispatchEvent: () => {} },
    document: {
      readyState: 'complete',
      createElement: () => ({ id: '', textContent: '', innerHTML: '' }),
      head: { appendChild: () => {} },
      getElementById: () => null,
      addEventListener: () => {},
      querySelectorAll: () => [],
      querySelector: () => null,
    },
    console, Date, Math, Array, Object, String, Number, Boolean, JSON, Promise, URLSearchParams,
    setInterval: () => 0, clearInterval: () => {},
    setTimeout: () => 0, clearTimeout: () => {},
    encodeURIComponent, decodeURIComponent, isFinite, isNaN,
    location: { hash: '' },
  };
  ctx.registerPage = () => {};
  ctx.timeAgo = (iso) => 'TIME_AGO(' + iso + ')';
  ctx.escapeHtml = escapeHtml;
  ctx.RegionFilter = { init: () => {}, onChange: () => () => {}, getSelected: () => null };
  ctx.makeColumnsResizable = () => {};
  ctx.debouncedOnWS = (fn) => fn;
  ctx.offWS = () => {};
  ctx.api = () => Promise.resolve({ observers: [] });
  ctx.CLIENT_TTL = {};
  ctx.Chart = function () { return { destroy() {} }; };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/observer-neighbor-report.js', 'utf8'), ctx);
  return ctx;
}

const ctx = baseCtx();
vm.runInContext(fs.readFileSync('public/observers.js', 'utf8'), ctx);
vm.runInContext(fs.readFileSync('public/observer-detail.js', 'utf8'), ctx);
const R = ctx.window.ObserverNeighborReport;
const ago = (iso) => 'AGO(' + iso + ')';
const AT = '2026-12-07T06:00:00Z';

console.log('\n=== #633 M2 — ObserverNeighborReport (pure helpers) ===');

test('a never-reporting observer has no summary text, whatever count is sent', () => {
  const s = R.neighborsSummary({ id: 'x', last_neighbors_report_at: null, neighbors_count: 5 });
  assert.strictEqual(s.reported, false);
  assert.strictEqual(s.countText, '');
  assert.strictEqual(R.reportText(s, ago, true), '');
  assert.strictEqual(R.reportTitle(s, ago), '');
  assert.strictEqual(R.headingText(s, ago), '');
});

test('count only: "3h ago · 12", title names the listed count', () => {
  const s = R.neighborsSummary({ last_neighbors_report_at: AT, neighbors_count: 12 });
  assert.strictEqual(R.reportText(s, ago, false), 'AGO(' + AT + ') · 12');
  assert.strictEqual(R.reportText(s, ago, true), 'AGO(' + AT + ') · 12');
  assert.strictEqual(R.reportTitle(s, ago), 'Last /neighbors report AGO(' + AT + '); 12 neighbors listed');
  assert.strictEqual(R.headingText(s, ago), '12 neighbors · report AGO(' + AT + ')');
});

test('count + total: "12 of 34 listed" in the long form, heading and title', () => {
  const s = R.neighborsSummary({ last_neighbors_report_at: AT, neighbors_count: 12, neighbors_total: 34 });
  assert.strictEqual(s.countText, '12 of 34');
  assert.strictEqual(R.reportText(s, ago, true), 'AGO(' + AT + ') · 12 of 34 listed');
  assert.strictEqual(R.reportTitle(s, ago), 'Last /neighbors report AGO(' + AT + '); 12 neighbors listed of 34 reported');
  assert.strictEqual(R.headingText(s, ago), '12 of 34 listed · report AGO(' + AT + ')');
});

test('a total not above the count is not shown (no invented "of")', () => {
  const s = R.neighborsSummary({ last_neighbors_report_at: AT, neighbors_count: 12, neighbors_total: 12 });
  assert.strictEqual(s.total, null);
  assert.strictEqual(R.reportText(s, ago, true), 'AGO(' + AT + ') · 12');
});

test('one neighbour reads singular', () => {
  const s = R.neighborsSummary({ last_neighbors_report_at: AT, neighbors_count: 1 });
  assert.strictEqual(R.headingText(s, ago), '1 neighbor · report AGO(' + AT + ')');
});

test('a report without a count (server lookup failed) shows the age only', () => {
  const s = R.neighborsSummary({ last_neighbors_report_at: AT });
  assert.strictEqual(R.reportText(s, ago, true), 'AGO(' + AT + ')');
  assert.strictEqual(R.reportTitle(s, ago), 'Last /neighbors report AGO(' + AT + ')');
});

test('neighborHeardAt: null heard is unknown, never "0 s ago"', () => {
  assert.strictEqual(R.neighborHeardAt(AT, null), null);
  assert.strictEqual(R.neighborHeardAt(AT, undefined), null);
  assert.strictEqual(R.neighborHeardAt(AT, ''), null);
  assert.strictEqual(R.neighborHeardAt('', 42), null);
  assert.strictEqual(R.neighborHeardAt('not a date', 42), null);
  assert.strictEqual(R.neighborHeardAt(AT, -1), null);
});

test('neighborHeardAt: reportedAt minus heardSecsAgo', () => {
  assert.strictEqual(R.neighborHeardAt(AT, 42), Date.parse(AT) - 42000);
  assert.strictEqual(R.neighborHeardAt(AT, 0), Date.parse(AT));
});

test('statusNote: send_failed gets its own text, timeout keeps "no reply"', () => {
  assert.strictEqual(R.statusNote('send_failed').text, 'query not sent');
  assert.strictEqual(R.statusNote('timeout').text, 'no reply');
  assert.strictEqual(R.statusNote('responded'), null);
  assert.strictEqual(R.statusNote('<img src=x onerror=alert(1)>'), null);
});

test('sortBySnr: strongest first, null last, ties keep server order, input untouched', () => {
  const list = [
    { pubkey: 'a', snr: null }, { pubkey: 'b', snr: -3.5 }, { pubkey: 'c', snr: 9.75 },
    { pubkey: 'd', snr: 4 }, { pubkey: 'e', snr: 4 }, { pubkey: 'f' },
  ];
  const out = R.sortBySnr(list).map((n) => n.pubkey).join('');
  assert.strictEqual(out, 'cdebaf');
  assert.strictEqual(list[0].pubkey, 'a', 'must not sort the caller\'s array');
});

// TableSort's sortDOM multiplies the comparator by the direction (asc 1,
// desc -1); a numeric column's first click is desc.
const sortDir = (vals, dir) => vals.slice().sort((a, b) => dir * R.compareReport(a, b));

test('compareReport: by time, ties by count', () => {
  const sv = (at, c) => R.sortValue(R.neighborsSummary({ last_neighbors_report_at: at, neighbors_count: c }));
  const older = sv('2026-12-06T06:00:00Z', 50);
  const few = sv(AT, 3);
  const many = sv(AT, 12);
  assert.deepStrictEqual(sortDir([many, older, few], 1), [older, few, many]);
  assert.deepStrictEqual(sortDir([few, older, many], -1), [many, few, older]);
});

// #1212 review F2: the column sorted a never-reporting observer as 0 before
// (data-type="numeric", Number('') = 0), the lowest value in both directions.
test('compareReport: never-reported sorts lowest in both directions, as before', () => {
  const sv = (at, c) => R.sortValue(R.neighborsSummary({ last_neighbors_report_at: at, neighbors_count: c }));
  const older = sv('2026-12-06T06:00:00Z', 50);
  const newest = sv(AT, 3);
  const noCount = sv('2026-12-05T06:00:00Z');
  const never = R.sortValue(R.neighborsSummary({}));
  assert.strictEqual(never, '');
  const vals = [never, newest, never, noCount, older];
  assert.deepStrictEqual(sortDir(vals, -1), [newest, older, noCount, never, never], 'desc (first click): newest report on top');
  assert.deepStrictEqual(sortDir(vals, 1), [never, never, noCount, older, newest], 'asc: never-reporting first');
});

test('compareReport: an unknown count ties below a known one, in both directions', () => {
  const sv = (c) => R.sortValue(R.neighborsSummary({ last_neighbors_report_at: AT, neighbors_count: c }));
  const none = sv(undefined), zero = sv(0), some = sv(4);
  assert.deepStrictEqual(sortDir([zero, some, none], -1), [some, zero, none]);
  assert.deepStrictEqual(sortDir([zero, some, none], 1), [none, zero, some]);
});

console.log('\n=== #633 M2 — observer list cell (observers.js) ===');

test('the list cell reads "<age> · 12" and the title carries the total', () => {
  const html = ctx.window.neighborsReportBadge({ id: 'x', last_neighbors_report_at: AT, neighbors_count: 12, neighbors_total: 34 });
  assert.ok(html.includes('TIME_AGO(' + AT + ') · 12<'), html);
  assert.ok(html.includes('12 neighbors listed of 34 reported'), 'expected the total in the title');
  assert.ok(/ph-share-network/.test(html));
  assert.ok(!/ph-warning/.test(html), 'never a warning');
});

test('the never state stays a neutral dash, even with a stray count', () => {
  const html = ctx.window.neighborsReportBadge({ id: 'x', last_neighbors_report_at: null, neighbors_count: 3 });
  assert.ok(/text-muted/.test(html));
  assert.ok(!/ph-warning/.test(html));
  assert.ok(!/·/.test(html), 'no count for a never-reporting observer');
});

test('the slide-over row spells out "<age> · 12 of 34 listed" (no title on touch)', () => {
  const t = ctx.window.observerSlideOverNeighbors({ last_neighbors_report_at: AT, neighbors_count: 12, neighbors_total: 34 });
  assert.strictEqual(t, 'TIME_AGO(' + AT + ') \u00b7 12 of 34 listed');
  assert.strictEqual(ctx.window.observerSlideOverNeighbors({ last_neighbors_report_at: AT, neighbors_count: 3 }), 'TIME_AGO(' + AT + ') \u00b7 3');
});

test('the slide-over row is a neutral dash for a never-reporting observer', () => {
  const t = ctx.window.observerSlideOverNeighbors({ last_neighbors_report_at: '' });
  assert.ok(/text-muted/.test(t) && /—/.test(t));
  assert.ok(!/ph-warning/.test(t));
});

console.log('\n=== #633 M2 — Direct Neighbors table (observer-detail.js) ===');

const DATA = {
  reportedAt: AT,
  totalNeighbors: 33,
  neighbors: [
    { pubkey: '14531bd262bd', name: 'SKCE_RS', role: 'room', scopes: '#den', status: 'responded', seenViaPackets: false, snr: 9.75, heardSecsAgo: 42 },
    { pubkey: '300ddc9e145d', name: 'R5-D4', role: 'repeater', scopes: null, status: 'timeout', seenViaPackets: false, snr: -3.5, heardSecsAgo: null },
    { pubkey: 'f13bb9481d89', name: 'CLTR', role: 'repeater', scopes: '#sea', status: 'responded', seenViaPackets: true, snr: null, heardSecsAgo: 600 },
    { pubkey: 'dc501dc0eb5c', name: 'DBLS', role: 'repeater', scopes: null, status: 'send_failed', seenViaPackets: false, snr: 12, heardSecsAgo: 5 },
  ],
};

function rowsOf(html) {
  return html.split('<tr').slice(2); // [0] before the table, [1] the header row
}

test('the table has SNR and Last heard columns', () => {
  const html = ctx.window.renderDirectNeighbors(DATA);
  assert.ok(/<th[^>]*>SNR<\/th>/.test(html), 'expected an SNR column');
  assert.ok(/<th[^>]*>Last heard<\/th>/.test(html), 'expected a Last heard column');
});

test('the SNR column shows the report\'s own value; null is a dash, never 0', () => {
  const html = ctx.window.renderDirectNeighbors(DATA);
  const rows = rowsOf(html);
  assert.ok(rows[1].includes('9.8 dB'), 'SKCE_RS SNR');
  const cltr = rows.find((r) => r.includes('CLTR'));
  assert.ok(!/0\.0 dB/.test(cltr), 'null SNR must not render as 0.0 dB');
  assert.ok(cltr.includes('data-testid="obs-dn-snr"'), 'SNR cell marked');
});

test('rows are sorted by SNR, strongest first, null last', () => {
  const rows = rowsOf(ctx.window.renderDirectNeighbors(DATA));
  const order = rows.map((r) => (r.match(/(SKCE_RS|R5-D4|CLTR|DBLS)/) || [])[1]);
  assert.deepStrictEqual(order, ['DBLS', 'SKCE_RS', 'R5-D4', 'CLTR']);
});

test('Last heard: reportedAt − heardSecsAgo as time ago; null reads "unknown", never 0 s', () => {
  const rows = rowsOf(ctx.window.renderDirectNeighbors(DATA));
  const skce = rows.find((r) => r.includes('SKCE_RS'));
  const iso = new Date(Date.parse(AT) - 42000).toISOString();
  assert.ok(skce.includes('TIME_AGO(' + iso + ')'), 'expected the heard time');
  const r5 = rows.find((r) => r.includes('R5-D4'));
  assert.ok(/>unknown</.test(r5), 'expected "unknown"');
  assert.ok(r5.includes(R.HEARD_UNKNOWN_TITLE), 'expected the firmware meaning in a title');
  assert.ok(!r5.includes('TIME_AGO(' + AT + ')'), 'null must not become the report time (0 s ago)');
});

test('send_failed renders "query not sent", timeout keeps "no reply"', () => {
  const rows = rowsOf(ctx.window.renderDirectNeighbors(DATA));
  assert.ok(rows.find((r) => r.includes('DBLS')).includes('query not sent'));
  assert.ok(rows.find((r) => r.includes('R5-D4')).includes('no reply'));
});

test('no inline style= in the rendered table (classes in style.css)', () => {
  const html = ctx.window.renderDirectNeighbors(DATA);
  assert.ok(!/style="/.test(html), 'inline style found');
  assert.ok(!/style="/.test(ctx.window.renderDirectNeighbors({ neighbors: [] })), 'inline style in the empty note');
});

test('the SNR-trend column has the lowest priority (behind "+N hidden" on phones)', () => {
  const html = ctx.window.renderDirectNeighbors(DATA);
  const ths = html.match(/<th[^>]*>/g);
  const prio = (th) => Number((th.match(/data-priority="(\d+)"/) || [])[1] || 1);
  const trend = ths.find((t) => /SNR trend/i.test(t));
  assert.ok(trend, 'SNR trend header');
  assert.ok(ths.every((t) => prio(t) <= prio(trend)), 'SNR trend must drop first');
  assert.ok(prio(trend) > 1);
});

// #1212 review F3: with five columns the table is 356 px in a 317 px card
// at 375 px; Packet Evidence goes behind "+N hidden" with the SNR trend.
test('on phones (priority 5, <= 768 px) Packet Evidence hides too; Neighbor, SNR, Last heard and Scope stay', () => {
  const ths = ctx.window.renderDirectNeighbors(DATA).match(/<th[^>]*>[^<]*/g);
  const prio = (re) => {
    const th = ths.find((t) => re.test(t));
    assert.ok(th, 'header ' + re);
    return Number((th.match(/data-priority="(\d+)"/) || [])[1] || 1);
  };
  assert.strictEqual(prio(/Packet Evidence/), 5);
  assert.strictEqual(prio(/SNR Trend/), 5);
  [/>Neighbor$/, />SNR$/, />Last heard$/, />Configured Scope$/].forEach((re) => assert.strictEqual(prio(re), 1, String(re)));
});

test('XSS: name, scopes and status payloads are escaped or never rendered', () => {
  const P = '<img src=x onerror=alert(1)>';
  const html = ctx.window.renderDirectNeighbors({
    reportedAt: AT,
    neighbors: [
      { pubkey: 'aa11', name: P, role: 'repeater', scopes: P, status: P, snr: 1, heardSecsAgo: 1 },
      { pubkey: 'bb22', name: null, role: null, scopes: null, status: P, snr: '<b>', heardSecsAgo: '<b>' },
    ],
  });
  assert.ok(!html.includes('<img'), 'raw payload in the table');
  assert.ok(!html.includes('<b>'), 'raw SNR/heard payload in the table');
  assert.ok(html.includes('&lt;img'), 'expected the escaped name/scopes');
});

test('the heading summary: "3 of 33 listed · report <age>"', () => {
  const t = ctx.window.directNeighborsHeading(DATA);
  assert.strictEqual(t, '4 of 33 listed · report TIME_AGO(' + AT + ')');
  assert.strictEqual(ctx.window.directNeighborsHeading({ reportedAt: AT, neighbors: DATA.neighbors.slice(0, 2) }),
    '2 neighbors · report TIME_AGO(' + AT + ')');
  assert.strictEqual(ctx.window.directNeighborsHeading({ neighbors: [], reportedAt: '' }), '');
});

// #1212 review F4: a report with no visible neighbour. /neighbors then has
// no row to date the report by (reportedAt ""), but the observer row has
// the time, so the page says what the list and the slide-over say.
const D_ROW = { id: 'D', last_neighbors_report_at: AT, neighbors_count: 0, neighbors_total: 5 };
const D_NEIGHBORS = { neighbors: [], reportedAt: '', totalNeighbors: 5 };

test('a report with 0 visible neighbors reads "0 of 5" in the list, the slide-over and the observer page', () => {
  const ago = 'TIME_AGO(' + AT + ')';
  assert.ok(ctx.window.neighborsReportBadge(D_ROW).includes(ago + ' · 0<'), 'list cell');
  assert.ok(ctx.window.neighborsReportBadge(D_ROW).includes('0 neighbors listed of 5 reported'), 'list title');
  assert.strictEqual(ctx.window.observerSlideOverNeighbors(D_ROW), ago + ' · 0 of 5 listed');
  assert.strictEqual(ctx.window.directNeighborsHeading(D_NEIGHBORS, D_ROW), '0 of 5 listed · report ' + ago);
  const html = ctx.window.renderDirectNeighbors(D_NEIGHBORS, D_ROW);
  assert.ok(!/reported yet/.test(html), 'the page must not say "not reported yet" for a report: ' + html);
  assert.ok(/The latest report lists no neighbors/.test(html), html);
  assert.ok(html.includes('As of ' + ago), 'the report time under the note');
  assert.ok(!/<table/.test(html), 'no empty table');
});

test('a report with 0 neighbors and no total reads "0 neighbors" on the page', () => {
  const row = { last_neighbors_report_at: AT, neighbors_count: 0 };
  assert.strictEqual(ctx.window.directNeighborsHeading({ neighbors: [], reportedAt: '' }, row), '0 neighbors · report TIME_AGO(' + AT + ')');
});

test('never reported, or the /neighbors request failed: no summary, the "not reported yet" note', () => {
  const never = { id: 'N', last_neighbors_report_at: null };
  assert.strictEqual(ctx.window.directNeighborsHeading({ neighbors: [], reportedAt: '' }, never), '');
  assert.ok(/reported yet/.test(ctx.window.renderDirectNeighbors({ neighbors: [], reportedAt: '' }, never)));
  // A failed request is no evidence of an empty report.
  assert.strictEqual(ctx.window.directNeighborsHeading(null, D_ROW), '');
  assert.ok(/reported yet/.test(ctx.window.renderDirectNeighbors(null, D_ROW)));
});

console.log('\n=== #633 M2 — deep link #/observers/{id}?section=neighbors ===');

test('?section=neighbors targets the Direct Neighbors heading', () => {
  assert.strictEqual(ctx.window.observerDetailSectionId('#/observers/ABC?section=neighbors'), 'obsNeighborsHeading');
  assert.strictEqual(ctx.window.observerDetailSectionId('#/observers/ABC?days=3&section=neighbors'), 'obsNeighborsHeading');
});

test('no or unknown ?section= targets nothing', () => {
  assert.strictEqual(ctx.window.observerDetailSectionId('#/observers/ABC'), null);
  assert.strictEqual(ctx.window.observerDetailSectionId('#/observers/ABC?section=obsTitle'), null);
  assert.strictEqual(ctx.window.observerDetailSectionId(''), null);
});

console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
