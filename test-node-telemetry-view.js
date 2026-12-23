/* test-node-telemetry-view.js — unit tests for the Telemetry view
 * (public/node-telemetry-view.js) and the drawing it
 * shares with the node page (public/node-telemetry.js): the address
 * (range, end, topic), the arrows and Now, the ranges a repeater's history
 * allows, the grid (5 topics, 12 graphs, 18 lines) and the table's 17
 * columns in the same order, each series once, the axes and their
 * widening, the tiles, the footnotes, and drawing ten years cheaply:
 * at most two vertices a pixel column per line and per band, the column's
 * highest and lowest reading kept, nearest() on the real readings, and a
 * timing budget.
 *
 * The combined graph "Received and sent an hour" (its
 * five lines, the sent ones dashed, no bands, the flood footnote), drawn by
 * the page's own init with a small DOM (tests/fake-dom.js), and a stored
 * "which graphs" list from before it (received, sent) read as recvsent.
 *
 * One marker across the graphs and the closer look: the closer
 * look's rules (a long range opens the week around the
 * moment, a week the day, 24 h stays; clamped to now and to the history's
 * start), the marker's moment across lines read at different rates (the
 * sensors every 3 hours) with each line's own nearest reading, interact's
 * one update a frame, Enter on a focused graph, a click, Escape and
 * leaving, app.js following the view's own address in place (Back after a
 * closer look) instead of mounting it again, and a timing budget for one
 * marker update across 12 graphs.
 *
 * The page itself (requests, layout, keys, taps) is tested in a browser by
 * test-node-telemetry-view-e2e.js.
 */
'use strict';

// Labels and ticks are in local time; a fixed zone keeps them the
// same on every machine.
process.env.TZ = 'UTC';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

let passed = 0;
let failed = 0;
function assert(cond, msg) {
  if (cond) { passed++; console.log('  ✓ ' + msg); }
  else { failed++; console.error('  ✗ ' + msg); }
}
function eq(actual, expected, msg) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  assert(ok, msg + (ok ? '' : ' (got ' + JSON.stringify(actual) + ', want ' + JSON.stringify(expected) + ')'));
}

const ctx = { window: {}, console: console, URLSearchParams: URLSearchParams };
vm.createContext(ctx);
for (const f of ['public/url-state.js', 'public/mesh-session.js', 'public/node-remote.js', 'public/node-telemetry.js', 'public/node-telemetry-view.js']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, f), 'utf8'), ctx);
}
const NT = ctx.window.NodeTelemetry;
const V = ctx.window.NodeTelemetryView;
const US = ctx.window.URLState;
const plain = (x) => JSON.parse(JSON.stringify(x));
const DAY = 86400;
const NOW = 1796385600 + 1234; // a fixed "now", not on a bucket edge
const PK = 'AB'.repeat(32);

console.log('\n=== node-telemetry-view.js ===\n');

console.log('-- the address --');
eq(plain(V.parseState({})), { range: '7d', end: null, topic: '' }, 'no query: 7 days up to now, no topic');
eq(plain(V.parseState({ range: '90d', end: '1700000000', topic: 'traffic' })), { range: '90d', end: 1700000000, topic: 'traffic' }, 'a full link');
eq(plain(V.parseState({ range: '2y', end: 'soon', topic: 'weather' })), { range: '7d', end: null, topic: '' }, 'an unknown range, end and topic fall back');
eq(plain(V.parseState({ range: '30d', end: '-5' })), { range: '30d', end: null, topic: '' }, 'a negative end is ignored');
eq(plain(V.parseState({ range: 'all', end: '1700000000' })), { range: 'all', end: null, topic: '' }, 'All has no end');
eq(plain(V.stateParams({ range: '7d', end: null, topic: '' })), { range: '7d', end: '', topic: '' }, 'now and no topic drop their keys');
eq(plain(V.stateParams({ range: '365d', end: 1700000000, topic: 'power' })), { range: '365d', end: '1700000000', topic: 'power' }, 'end as whole seconds');
eq(plain(V.stateParams({ range: 'all', end: 1700000000, topic: '' })), { range: 'all', end: '', topic: '' }, 'All writes no end');
{
  const start = '#/nodes/' + PK + '/telemetry?other=1';
  const st = { range: '180d', end: 1790000000, topic: 'errors' };
  const h = US.updateHashParams(V.stateParams(st), start);
  eq(h, '#/nodes/' + PK + '/telemetry?other=1&range=180d&end=1790000000&topic=errors', 'written into the hash, other keys kept');
  eq(plain(V.parseState(US.parseHash(h).params)), st, 'and read back the same');
  const h2 = US.updateHashParams(V.stateParams({ range: '7d', end: null, topic: '' }), h);
  eq(h2, '#/nodes/' + PK + '/telemetry?other=1&range=7d', 'back to now drops end and topic');
}
eq(V.seriesUrl(PK, { range: '7d', end: null }), '/api/gateway/telemetry/' + PK.toLowerCase() + '/series?range=7d', 'the period GET for now');
eq(V.seriesUrl(PK, { range: '30d', end: 1790000000 }), '/api/gateway/telemetry/' + PK.toLowerCase() + '/series?range=30d&end=1790000000', 'with an end');
eq(V.seriesUrl(PK, { range: 'all', end: 1790000000 }), '/api/gateway/telemetry/' + PK.toLowerCase() + '/series?range=all', 'All never sends an end');

console.log('-- the ranges, as the server has them --');
eq(V.RANGES.map((r) => r.id), ['24h', '7d', '30d', '90d', '180d', '365d', 'all'], 'seven ranges in order');
eq(V.RANGES.map((r) => r.label), ['24 h', '7 d', '30 d', '90 d', '180 d', '365 d', 'All'], 'their labels');
eq(V.RANGES.map((r) => r.bucket), [0, 0, 21600, DAY, DAY, DAY, DAY], 'every reading, then 6-hour and daily averages');

console.log('-- the arrows and Now --');
for (const r of V.RANGES.filter((x) => x.id !== 'all')) {
  const p0 = V.periodOf(r.id, null, NOW);
  const back = V.stepBack(r.id, null, NOW);
  const p1 = V.periodOf(r.id, back, NOW);
  assert(p1.to === p0.from, r.id + ': ◀ ends the period where the current one starts (' + p1.to + ' = ' + p0.from + ')');
  assert(p1.to - p1.from >= r.span && p1.to - p1.from <= r.span + 2 * (r.bucket || 0), r.id + ': and covers the range (' + (p1.to - p1.from) / DAY + ' d)');
  eq(V.stepForward(r.id, back, NOW), null, r.id + ': ▶ after one ◀ is now again');
  // Ten steps back: each period touches the next, none overlaps.
  let end = null;
  const ends = [];
  let ok = true;
  for (let i = 0; i < 10; i++) {
    const cur = V.periodOf(r.id, end, NOW);
    end = V.stepBack(r.id, end, NOW);
    ends.push(end);
    if (V.periodOf(r.id, end, NOW).to !== cur.from) ok = false;
  }
  assert(ok, r.id + ': ten steps back, each period ends where the later one starts');
  // And ten steps forward retrace them, then now.
  let fwdOk = true;
  for (let i = 9; i > 0; i--) if (V.stepForward(r.id, ends[i], NOW) !== ends[i - 1]) fwdOk = false;
  assert(fwdOk && V.stepForward(r.id, ends[0], NOW) === null, r.id + ': ▶ retraces them to now');
}
eq(V.stepForward('7d', null, NOW), null, '▶ at now stays at now');
// Now moves on between the two clicks: within the slack (every reading: 1 %
// of the range) ▶ is now again; well after it, a period that ends then.
for (const [id, slack] of [['24h', 864], ['7d', 6048]]) {
  const back = V.stepBack(id, null, NOW);
  eq(V.stepForward(id, back, NOW + 5), null, id + ': ◀ then ▶ five seconds on is now again');
  eq(V.stepForward(id, back, NOW + slack), null, id + ': and at the slack (' + slack + ' s)');
  eq(V.stepForward(id, back, NOW + slack + 60), NOW, id + ': past it, the period that ended where ◀ began');
}
for (const id of ['30d', '90d']) eq(V.stepForward(id, V.stepBack(id, null, NOW), NOW + 3600), null, id + ': ◀ then ▶ an hour on is now again');
eq(V.stepBack('7d', null, NOW), NOW - 7 * DAY, '7 d: ◀ from now ends 7 days earlier');
{
  const p = V.periodOf('30d', null, NOW);
  assert(p.from % 21600 === 0 && p.to % 21600 === 0, '30 d: whole six-hour buckets in UTC');
  const q = V.periodOf('365d', NOW - 400 * DAY, NOW);
  assert(q.from % DAY === 0 && q.to % DAY === 0 && q.to - q.from === 366 * DAY, '365 d a year back: whole UTC days, the end day included');
}

console.log('-- ranges a repeater’s history allows --');
const avail = (firstAt) => { const a = V.rangesAvailable(firstAt, NOW); return V.RANGES.filter((r) => a[r.id]).map((r) => r.id); };
eq(avail(null), ['24h', 'all'], 'no readings: 24 h and All');
eq(avail(NOW - 3 * DAY), ['24h', '7d', 'all'], '3 days: 7 d shows more than 24 h, 30 d no more than 7 d');
eq(avail(NOW - 10 * DAY), ['24h', '7d', '30d', 'all'], '10 days');
eq(avail(NOW - 31 * DAY), ['24h', '7d', '30d', '90d', 'all'], '31 days');
eq(avail(NOW - 200 * DAY), ['24h', '7d', '30d', '90d', '180d', '365d', 'all'], '200 days: every range');
eq(avail(NOW - 3650 * DAY), ['24h', '7d', '30d', '90d', '180d', '365d', 'all'], 'ten years');

console.log('-- the grid: 5 topics, 12 graphs, 18 lines --');
const findGraph = (id) => { for (const t of V.TOPICS) for (const g of t.graphs) if (g.id === id) return g; return null; };
eq(V.TOPICS.map((t) => t.id), ['power', 'load', 'radio', 'traffic', 'errors'], 'five topics in order');
eq(V.TOPICS.map((t) => t.graphs.map((g) => g.id)), [['battery', 'temperature'], ['airtime', 'queue'], ['noise', 'activity', 'rssi', 'snr'],
  ['recvsent', 'packets', 'dups'], ['errors']], 'twelve graphs in order, Received and sent first in Traffic');
assert(!findGraph('received') && !findGraph('sent'), 'Received an hour and Sent an hour are gone');
const lines = V.gridLines();
eq(lines.map((l) => l.name), ['voltage', 'temperature', 'tx_air_pct', 'tx_queue', 'noise_floor_dbm', 'rx_air_pct', 'last_rssi_dbm', 'last_snr_db',
  'recv_flood_per_hour', 'recv_direct_per_hour', 'sent_flood_per_hour', 'sent_direct_per_hour', 'recv_errors_per_hour',
  'recv_per_hour', 'sent_per_hour', 'flood_dups_per_hour', 'direct_dups_per_hour', 'recv_errors_per_hour'], 'eighteen lines in order');
eq(new Set(lines.map((l) => l.name + '/' + l.channel)).size, 17, '17 different readings: Receive errors is drawn in two graphs');
eq(lines.map((l) => l.colour).join(' '), 'c1 c1 c1 c1 c1 c1 c1 c1 flood direct flood direct c1 c1 c2 flood direct c1', 'colours: line 1, line 2, flood and direct');

console.log('-- the new graph: Received and sent an hour --');
{
  const g = findGraph('recvsent');
  eq([g.title, g.hint, g.foot, g.bands], ['Received and sent an hour', 'by flood and direct, with receive errors', 'flood', false],
    'its title, hint, the flood footnote, and no bands');
  eq(g.lines.map((l) => [l.name, l.channel, l.key, l.col, l.colour, l.dash]), [
    ['recv_flood_per_hour', 0, 'Received flood', 'Received by flood', 'flood', false],
    ['recv_direct_per_hour', 0, 'Received direct', 'Received direct', 'direct', false],
    ['sent_flood_per_hour', 0, 'Sent flood', 'Sent by flood', 'flood', true],
    ['sent_direct_per_hour', 0, 'Sent direct', 'Sent direct', 'direct', true],
    ['recv_errors_per_hour', 0, 'Receive errors', 'Receive errors', 'c1', false],
  ], 'five lines: colour is the route, a dash the sent ones');
  eq(lines.filter((l) => l.dash).length, 2, 'no other line in the grid is dashed');
  eq(lines.map((l) => typeof l.dash).filter((t) => t !== 'boolean').length, 0, 'dash is a boolean on every line');
  const noBands = [];
  for (const t of V.TOPICS) for (const x of t.graphs) if (x.bands === false) noBands.push(x.id);
  eq(noBands, ['recvsent'], 'only the new graph turns its bands off');
  const feet = [];
  for (const t of V.TOPICS) for (const x of t.graphs) if (x.foot) feet.push(x.id + ':' + x.foot);
  eq(feet, ['airtime:restarts', 'recvsent:flood', 'errors:flags'], 'the flood footnote sits under the new graph');
  eq(V.TOPICS.find((t) => t.id === 'traffic').graphs.filter((x) => x.id === 'activity' || x.id === 'traffic').length, 0,
    'its id is neither Channel activity’s nor the topic’s');
}

console.log('-- the table: 17 columns, each series once, in the grid’s order --');
{
  const cols = V.tableLines();
  const firsts = lines.filter((l, i) => lines.findIndex((x) => x.name === l.name && x.channel === l.channel) === i);
  eq(cols.length, 17, 'tableLines: 17');
  eq(cols.map((l) => l.name + '/' + l.channel), firsts.map((l) => l.name + '/' + l.channel), 'the grid’s lines, each series at its first place');
  eq(new Set(cols.map((l) => l.name + '/' + l.channel)).size, 17, 'each series once');
  const m = V.tableModel({ bucketSecs: 0, from: 0, to: 1, series: [] });
  eq(m.head.length, 18, 'the table: the time and 17 columns');
  eq(m.head.slice(1), cols.map((l) => l.col), 'its columns are tableLines’');
  eq(m.head.slice(1), ['Battery', 'Temperature', 'Transmit airtime', 'Packets waiting to send', 'Noise floor', 'Channel activity',
    'Last packet’s RSSI', 'Last packet’s SNR', 'Received by flood', 'Received direct', 'Sent by flood', 'Sent direct', 'Receive errors',
    'Received', 'Sent', 'Flood duplicates', 'Direct duplicates'], 'named as designed');
  const noNew = V.tableLines(['recvsent']);
  eq(noNew.map((l) => l.col).slice(-5), ['Received', 'Sent', 'Flood duplicates', 'Direct duplicates', 'Receive errors'],
    'the new graph hidden: Receive errors comes from its own graph, last');
  eq(noNew.length, 13, 'and 13 columns');
  eq(V.tableLines(['errors']).map((l) => l.col), m.head.slice(1), 'Receive errors hidden: still a column, from the new graph');
  eq(V.tableLines(['recvsent', 'errors']).map((l) => l.col).indexOf('Receive errors'), -1, 'both hidden: no Receive errors column');
  eq(V.tableLines(['recvsent', 'errors']).length, 12, 'and 12 columns');
  eq(V.gridLines(['errors']).length, 17, 'gridLines keeps every line of the graphs shown');
  const t = 1796385600;
  const one = V.tableModel({ bucketSecs: 0, from: t - DAY, to: t + 1, series: [{ name: 'recv_errors_per_hour', channel: 0, points: [[t, 3]] }] });
  eq(one.rows.map((r) => r.filter((c) => c === '3/h').length), [1], 'a reading in two graphs is one cell');
}

console.log('-- axes --');
const pts = (vals) => vals.map((v, i) => [1000 + i, v]);
const spec = (id) => { for (const t of V.TOPICS) for (const g of t.graphs) if (g.id === id) return g.axis; };
eq(plain(NT.axis(spec('battery'), [pts([3.9, 4.1])])), { y: [3, 4.5], step: 0.5, ticks: [3, 3.5, 4, 4.5] }, 'battery: 3.0 to 4.5 V in steps of 0.5');
eq(plain(NT.axis(spec('battery'), [pts([4.6, 4.1])])).y, [3, 5], 'battery widened to a whole step above a high reading');
eq(plain(NT.axis(spec('battery'), [pts([2.8])])).y, [2.5, 4.5], 'and below a low one');
eq(plain(NT.axis(spec('noise'), [pts([-112, -105])])), { y: [-130, -90], step: 10, ticks: [-130, -120, -110, -100, -90] }, 'noise floor: −130 to −90 dBm in steps of 10');
eq(plain(NT.axis(spec('noise'), [pts([-85])])).y, [-130, -80], 'noise floor widened');
{
  const a = NT.axis(spec('airtime'), [pts([0.8, 2.5])]);
  eq(plain(a), { y: [0, 12], step: 4, ticks: [0, 4, 8, 12] }, 'transmit airtime: 0 to 12 % in steps of 4');
  assert(a.y[0] < NT.TX_LIMIT && NT.TX_LIMIT < a.y[1], 'so the 10 % line is inside the axis');
  const b = NT.axis(spec('airtime'), [pts([13.5])]);
  assert(b.y[1] === 16 && b.y[0] < NT.TX_LIMIT && NT.TX_LIMIT < b.y[1], 'widened above 12 %, the 10 % line still inside (' + b.y + ')');
}
eq(plain(NT.axis(spec('temperature'), [pts([12, 19])])).y, [10, 25], 'temperature: padded to whole 5 degrees');
eq(plain(NT.axis(spec('rssi'), [pts([-95, -70])])).y, [-100, -60], 'RSSI: padded to whole 10 dBm');
eq(plain(NT.axis(spec('snr'), [pts([-3, 7])])).y, [-5, 10], 'SNR: padded to whole 5 dB');
eq(plain(NT.axis(spec('packets'), [pts([100, 140]), pts([25, 35])])).y, [0, 150], 'counts from zero, both lines counted');
eq(plain(NT.axis(spec('errors'), [pts([0, 0])])).y, [0, 1], 'no errors: 0 to 1');
{
  const q = NT.axis(spec('queue'), [pts([0, 1, 3])]);
  eq(plain(q), { y: [0, 3], step: 1, ticks: [0, 1, 2, 3] }, 'packets waiting: whole steps');
  const q2 = NT.axis(spec('queue'), [pts([0, 1])]);
  assert(q2.ticks.every((t) => t === Math.floor(t)) && q2.step === 1, 'a queue of at most 1: still whole steps (' + q2.ticks + ')');
  const q3 = NT.axis(spec('queue'), [[[0, 0.4, 0, 2, 6]]], true);
  assert(q3.ticks.every((t) => t === Math.floor(t)) && q3.y[1] >= 2, 'averaged: the band’s highest counts, whole steps (' + q3.ticks + ')');
}
eq(plain(NT.axis(spec('rssi'), [[[0, -80, -101, -62, 24]]], true)).y, [-120, -60], 'averaged: the band’s lowest and highest count (−110 to −60 padded, then whole steps of 20)');
assert(NT.axis(spec('battery'), [pts([12])]).ticks.length <= 7, 'a reading far outside the fixed axis takes a coarser step, not 19 ticks');
eq(plain(NT.axis(spec('battery'), [])).y, [3, 4.5], 'no readings: the fixed axis as it is');

console.log('-- time ticks, local time --');
{
  const t0 = Date.UTC(2026, 11, 7, 3, 0) / 1000;
  const day = NT.timeTicks(t0, t0 + DAY, 600);
  eq(day.map((k) => k.label), ['06:00', '12:00', '18:00', 'Tue 8'], '24 h: every 6 hours, midnight as the day');
  const week = NT.timeTicks(t0, t0 + 7 * DAY, 600);
  eq(week.map((k) => k.label), ['Tue 8', 'Wed 9', 'Thu 10', 'Fri 11', 'Sat 12', 'Sun 13', 'Mon 14'], '7 d: days');
  const q = NT.timeTicks(t0, t0 + 90 * DAY, 600);
  assert(q.every((k) => new Date(k.t * 1000).getUTCDay() === 1), '90 d: Mondays');
  const y = NT.timeTicks(Date.UTC(2026, 0, 15) / 1000, Date.UTC(2027, 0, 15) / 1000, 658);
  eq(y.map((k) => k.label).join(' '), 'Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec 2027', '365 d: months, the year at January');
  const ten = NT.timeTicks(Date.UTC(2017, 0, 1) / 1000, Date.UTC(2026, 11, 15) / 1000, 658);
  eq(ten.map((k) => k.label).join(' '), '2018 2019 2020 2021 2022 2023 2024 2025 2026', 'ten years: years');
  const narrow = NT.timeTicks(Date.UTC(2017, 0, 1) / 1000, Date.UTC(2026, 11, 15) / 1000, 240);
  const span = Date.UTC(2026, 11, 15) / 1000 - Date.UTC(2017, 0, 1) / 1000;
  assert(narrow.length < ten.length && narrow.every((k, i) => !i || (k.t - narrow[i - 1].t) / span * 240 >= 48), 'thinned so the labels have 48 px each (' + narrow.length + ')');
  assert(narrow[narrow.length - 1].label === '2026', 'thinned from the newest end');
}

console.log('-- tiles --');
{
  const hours = Array.from({ length: 168 }, (_, i) => NOW - (167 - i) * 3600);
  const series = [
    { name: 'voltage', channel: 1, points: hours.map((t, i) => [t, 4 + (i % 24) / 100]) },
    { name: 'temperature', channel: 1, points: hours.slice(0, 100).map((t) => [t, 20]) },
    { name: 'noise_floor_dbm', channel: 0, points: hours.map((t, i) => [t, -110 - (i % 3)]) },
    { name: 'tx_air_pct', channel: 0, points: hours.map((t) => [t, 2.5]) },
    { name: 'uptime_secs', channel: 0, points: hours.map((t) => [t, t - (NOW - 40 * DAY)]) },
  ];
  const m = NT.tileModel(series, NOW);
  eq(m.map((t) => t.id), ['battery', 'temperature', 'noise', 'airtime', 'uptime'], 'five tiles in order');
  eq(m.map((t) => t.topic), ['power', 'power', 'radio', 'load', 'load'], 'each links to its topic');
  eq([m[0].label, m[0].value], ['Battery', '4.23 V'], 'battery: the latest reading');
  eq(m[0].sub, '4 to 4.23 V in 24 h', 'and its lowest and highest in the last 24 h');
  eq(m[0].points.length, 168, 'the curve: the last 7 days');
  eq(m[0].from, NOW - DAY, 'its last 24 h marked');
  eq(m[1].sub, 'No reading in the last 24 h', 'a reading quiet for a day says so');
  eq([m[2].value, m[2].sub], ['-112 dBm', '-112 to -110 dBm in 24 h'], 'noise floor');
  eq([m[3].value, m[3].meter, m[3].sub], ['2.5 %', 25, 'of 10 % allowed'], 'transmit airtime: a share of the 10 % limit');
  eq([m[4].label, m[4].value, m[4].sub], ['Uptime', NT.clockSpan(40 * DAY), 'No restart since ' + NT.when(NOW - 40 * DAY)], 'uptime: how long, and since when');
  const few = NT.tileModel(series.filter((s) => s.name !== 'temperature' && s.name !== 'uptime_secs'), NOW);
  eq(few.map((t) => t.id), ['battery', 'noise', 'airtime'], 'a reading it does not have: no tile');
  eq(NT.tileModel([], NOW).length, 0, 'no readings: no tiles');
  eq(NT.tileModel([{ name: 'voltage', channel: 1, points: [[NOW - 9 * DAY, 4]] }], NOW).length, 0, 'a reading older than 7 days: no tile');
  assert(m.every((t) => !/low|high|ok|good|bad|warn/i.test(t.value)), 'no verdicts');
}

console.log('-- the period’s words --');
{
  eq(V.bucketLabel(Date.UTC(2026, 11, 7) / 1000, DAY), '2026-12-07', 'a day by its date');
  eq(V.bucketLabel(Date.UTC(2026, 11, 7, 6) / 1000, 21600), '2026-12-07 06:00–12:00', 'six hours by their hours');
  const from = Date.UTC(2026, 11, 1) / 1000;
  eq(V.periodNote({ from: from, to: from + 7 * DAY, bucketSecs: 0, firstAt: from - 30 * DAY }), '1 Dec 2026 – 7 Dec 2026 · every reading · history since 1 Nov 2026', 'every reading');
  assert(/6-hour average/.test(V.periodNote({ from: from, to: from + 30 * DAY, bucketSecs: 21600 })), 'six-hour averages');
  assert(/a day’s average, the band that day’s lowest and highest/.test(V.periodNote({ from: from, to: from + 90 * DAY, bucketSecs: DAY })), 'daily averages and their band');
  assert(/oldest of this period are left out/.test(V.periodNote({ from: from, to: from + DAY, bucketSecs: 0, truncated: true })), 'a cut answer says so');
  eq(V.restartsFoot([from + 100, from + 200], null), '2 restarts in this period (▾), the latest ' + NT.when(from + 200) + '.', 'restarts named');
  eq(V.restartsFoot([], 3 * DAY), 'No restart in this period; it has run for 3 d.', 'none, and how long it has run');
  eq(V.restartsFoot([], null), 'No restart in this period.', 'none, an older period');
  const ans = { from: from - DAY, to: from + 1, series: [
    { name: 'recv_per_hour', channel: 0, latest: [from, 120] },
    { name: 'recv_flood_per_hour', channel: 0, latest: [from, 90] },
    { name: 'radio_error_flags', channel: 0, latest: [from, 2] },
  ] };
  eq(V.floodFoot(ans, true), '75 % of what it received in the latest hour came by flood.', 'the flood share');
  eq(V.floodFoot(ans, false), '75 % of what it received in the last hour of this period came by flood.', 'at an older period’s end');
  eq(V.floodFoot({ series: [] }, true), '', 'no share without readings');
  // latest is the newest reading before the period's end, however old: a
  // repeater silent for longer than the range has no share for the period.
  eq(V.floodFoot(Object.assign({}, ans, { from: from + 1, to: from + 1 + DAY }), true), '', 'no share from a reading before the period');
  assert(V.inPeriod(ans, from) && !V.inPeriod(ans, from + 1) && !V.inPeriod(ans, from - DAY - 1), 'in the period: from up to, not including, to');
  eq(V.flagsFoot(ans), 'Radio errors since it started or its stats were cleared: ' + NT.errFlagsText(2) + ' (as of ' + NT.when(from) + ').', 'the error flags as text');
  eq(V.flagsFoot({ series: [] }), '', 'no flags, no footnote');
}

console.log('-- the table --');
{
  const t = Date.UTC(2026, 11, 7, 10) / 1000;
  const raw = V.tableModel({ bucketSecs: 0, from: t - DAY, to: t + 1, series: [
    { name: 'recv_per_hour', channel: 0, points: [[t - 3600, 100], [t, 110]] },
    { name: 'voltage', channel: 1, points: [[t - 3600 + 20, 4.1], [t - 9000, 4.05]] },
  ] });
  eq(raw.head[0], 'Time', 'every reading: by time');
  eq(raw.rows.length, 3, 'a sensor reading joins the status answer within 30 min, else a row of its own');
  const recvCol = 1 + V.tableLines().findIndex((l) => l.name === 'recv_per_hour');
  eq([raw.rows[1][0], raw.rows[1][1], raw.rows[1][recvCol]], [NT.when(t - 3600), '4.1 V', '100/h'], 'the joined row');
  eq(raw.rows[0][0], NT.when(t), 'newest first');
  const daily = V.tableModel({ bucketSecs: DAY, from: t, to: t + 2 * DAY, series: [
    { name: 'tx_queue', channel: 0, buckets: [[Date.UTC(2026, 11, 7) / 1000, 0.5, 0, 2, 24], [Date.UTC(2026, 11, 8) / 1000, 1, 0, 3, 24]] },
  ] });
  eq(daily.head[0], 'Day', 'daily averages: by day');
  eq(daily.rows.map((r) => [r[0], r[4]]), [['2026-12-08', '1'], ['2026-12-07', '0.5']], 'one row a bucket, its mean');
}

console.log('-- drawing ten years --');
const PAD = V.PAD;
function tenYears(n, seed) {
  const t0 = Date.UTC(2017, 0, 1) / 1000;
  const out = [];
  let s = seed || 1;
  for (let i = 0; i < n; i++) {
    s = (s * 16807) % 2147483647;
    const mean = 50 + 30 * Math.sin(i / 40) + (s % 1000) / 100;
    out.push([t0 + i * DAY, mean, mean - (s % 7), mean + (s % 11), 24]);
  }
  return out;
}
function vertices(d) {
  const out = [];
  const re = /([MLZ])([^MLZ]*)/g;
  let m;
  while ((m = re.exec(d))) {
    if (m[1] === 'Z') continue;
    const [x, y] = m[2].trim().split(/\s+/).map(Number);
    out.push([x, y]);
  }
  return out;
}
for (const plotW of [240, 658]) {
  const days = tenYears(3650, plotW);
  const t0 = days[0][0];
  const t1 = days[days.length - 1][0] + DAY;
  const w = plotW + PAD.l + PAD.r;
  const L = NT.layout(days, t0, t1, w, V.GRAPH_H, PAD, { y: [0, 100], band: true, mid: DAY / 2, gap: DAY * 1.5 });
  eq(L.cols, plotW, plotW + ' px: ' + plotW + ' pixel columns');
  const lv = vertices(L.d);
  const bv = vertices(L.band);
  assert(lv.length <= 2 * plotW, plotW + ' px: the line has at most 2 vertices a column (' + lv.length + ' for 3,650 days)');
  assert(bv.length <= 2 * plotW, plotW + ' px: the band too (' + bv.length + ')');
  eq(L.lines[0].lineVertices, lv.length, 'the count layout gives is the path’s');
  // Each column's stroke spans the lowest and highest mean of its days; the
  // band its lowest min and highest max.
  const byCol = new Map();
  for (const p of days) {
    const c = Math.min(plotW - 1, Math.floor((p[0] + DAY / 2 - t0) / (t1 - t0) * plotW));
    const e = byCol.get(c) || { lo: Infinity, hi: -Infinity, bLo: Infinity, bHi: -Infinity };
    e.lo = Math.min(e.lo, p[1]); e.hi = Math.max(e.hi, p[1]); e.bLo = Math.min(e.bLo, p[2]); e.bHi = Math.max(e.bHi, p[3]);
    byCol.set(c, e);
  }
  const xOf = (c) => Math.round((PAD.l + (c + 0.5) * plotW / plotW) * 10) / 10;
  let lineOk = true;
  let bandOk = true;
  for (const [c, e] of byCol) {
    const x = xOf(c);
    const ys = lv.filter((v) => v[0] === x).map((v) => v[1]);
    if (!ys.length || Math.min(...ys) !== L.y(e.hi) || Math.max(...ys) !== L.y(e.lo)) lineOk = false;
    const bs = bv.filter((v) => v[0] === x).map((v) => v[1]);
    if (bs.length !== 2 || Math.min(...bs) !== L.y(e.bHi) || Math.max(...bs) !== L.y(e.bLo)) bandOk = false;
  }
  assert(lineOk, plotW + ' px: every column’s stroke runs from its lowest to its highest reading (' + byCol.size + ' columns)');
  assert(bandOk, plotW + ' px: every column’s band from its lowest to its highest');
  eq([L.xs.length, L.ts.length], [3650, 3650], plotW + ' px: every real reading kept for the readout');
  let nearOk = true;
  for (let k = 0; k < 200; k++) {
    const t = t0 + (k * 7919 % 3650) * DAY + (k * 3301 % DAY);
    const j = NT.nearest(L.ts, t);
    let best = 0;
    for (let i = 1; i < L.ts.length; i++) if (Math.abs(L.ts[i] - t) < Math.abs(L.ts[best] - t)) best = i;
    if (Math.abs(L.ts[j] - t) !== Math.abs(L.ts[best] - t)) nearOk = false;
  }
  assert(nearOk, plotW + ' px: nearest() finds the real reading nearest a time (200 times)');
}
{
  // Fewer readings than columns: every reading drawn as it is.
  const few = tenYears(100, 7).map((p) => p.slice(0, 2));
  const t0 = few[0][0];
  const t1 = few[99][0];
  const L = NT.layout(few, t0, t1, 658 + PAD.l + PAD.r, V.GRAPH_H, PAD, { y: [0, 100] });
  eq(vertices(L.d), L.xs.map((x, i) => [x, L.ys[i]]), '100 readings in 658 px: drawn reading by reading');
}
{
  // Two lines on one axis, a gap breaks the line.
  const a = [[0, 1], [3600, 2], [7200, 3], [5 * 3600, 4], [6 * 3600, 5]];
  const b = [[0, 10], [3600, 20]];
  const L = NT.layout(a, 0, 6 * 3600, 400, 140, PAD, { y: [0, 20], more: [b], gap: 2 * 3600 });
  eq(L.lines.length, 2, 'two lines laid out');
  eq((L.lines[0].d.match(/M/g) || []).length, 2, 'a gap longer than allowed breaks the line');
  eq([L.lo, L.hi], [1, 20], 'lowest and highest over both lines');
  eq(L.y(20), PAD.t, 'the fixed axis’s top at the plot’s top');
  eq(L.y(0), 140 - PAD.b, 'its bottom at the plot’s bottom');
}

console.log('-- timing budget: 12 graphs, 18 lines, ten years of days at 720 px --');
{
  // Timed in this process's own context, not the vm sandbox above: in a
  // sandbox every global the code reads (Math, Array, isFinite) goes
  // through the sandbox's interceptor, about ten times slower than in a
  // browser or here. The same files, read again.
  const saved = global.window;
  global.window = {};
  for (const f of ['public/mesh-session.js', 'public/node-remote.js', 'public/node-telemetry.js', 'public/node-telemetry-view.js']) {
    vm.runInThisContext(fs.readFileSync(path.join(__dirname, f), 'utf8'), { filename: f });
  }
  const NTx = global.window.NodeTelemetry;
  const Vx = global.window.NodeTelemetryView;
  global.window = saved;
  const answer = { bucketSecs: DAY, series: [] };
  const days = tenYears(3650, 11);
  const t0 = days[0][0];
  const t1 = days[days.length - 1][0] + DAY;
  // One series per reading (17); Receive errors is drawn in two graphs.
  Vx.tableLines().forEach((l, i) => answer.series.push({ name: l.name, channel: l.channel, buckets: tenYears(3650, 100 + i) }));
  // As the page does for an answer: each line's readings, then each
  // graph's axis and layout, banded unless the graph turns bands off.
  let drawnLines = 0;
  let bandedLines = 0;
  function drawAll(NTm, Vm) {
    let vertexCount = 0;
    drawnLines = 0;
    bandedLines = 0;
    for (const tp of Vm.TOPICS) {
      for (const g of tp.graphs) {
        const banded = g.bands !== false;
        const ptsOf = g.lines.map((l) => Vm.lineData(answer, l).pts);
        const ax = NTm.axis(g.axis, ptsOf, banded);
        const L = NTm.layout(ptsOf[0], t0, t1, 720, Vm.GRAPH_H, PAD, { y: ax.y, more: ptsOf.slice(1), band: banded, mid: DAY / 2, gap: Vm.gapOf(ptsOf[0], DAY) });
        L.lines.forEach((ln) => { vertexCount += ln.lineVertices + ln.bandVertices; });
        drawnLines += L.lines.length;
        if (banded) bandedLines += L.lines.length;
      }
    }
    return vertexCount;
  }
  function bestOf5(NTm, Vm) {
    const runs = [];
    let count = 0;
    for (let i = 0; i < 5; i++) {
      const s = process.hrtime.bigint();
      count = drawAll(NTm, Vm);
      runs.push(Number(process.hrtime.bigint() - s) / 1e6);
    }
    return { runs: runs, best: Math.min(...runs), count: count };
  }
  const r = bestOf5(NTx, Vx);
  const sandbox = bestOf5(NT, V);
  console.log('    runs (ms): ' + r.runs.map((x) => x.toFixed(1)).join(', ') + '; best ' + r.best.toFixed(1) + ' ms; ' + r.count + ' vertices' +
    ' (in the vm sandbox, for comparison: best ' + sandbox.best.toFixed(1) + ' ms)');
  assert(r.best < 50, 'laid out in under 50 ms, best of 5 (' + r.best.toFixed(1) + ' ms)');
  assert(r.count === sandbox.count, 'the same drawing in both contexts');
  eq([drawnLines, bandedLines], [18, 13], '18 lines drawn, 13 with a band (the new graph’s five have none)');
  assert(r.count <= (13 * 4 + 5 * 2) * (720 - PAD.l - PAD.r), 'at most 4 vertices a column a banded line, 2 an unbanded one (' + r.count + ')');
}

// The first line once collecting is off: no "last 7 days" in a view whose range reaches back years.
{
  const off = V.introParts({ enabled: false, via: null });
  eq(off.before, 'MeshView no longer asks this repeater for its readings, at its owner\u2019s request.', 'off: only that MeshView no longer asks');
  assert(!/7 days/.test(off.before + off.after), 'off: no 7 days in the view');
  const on = V.introParts({ enabled: true, intervalMinutes: 60, lastOkAt: null, via: { id: 'abc', key: 'ABCDEF0123', name: 'Hill' } });
  assert(on.via && on.via.label === 'Hill' && /^Asked every hour through $/.test(on.before), 'on: the node page\u2019s line, unchanged (' + on.before + ')');
}

// A graph's time line: from the newest reading of any of its lines, so a
// first line with none does not say the period is empty.
{
  eq(V.restWhen([null, null], true), 'No readings in this period', 'no line has a reading');
  eq(V.restWhen([null, [NOW - 3600, 0]], false), 'At the end · ' + NT.when(NOW - 3600), 'only the second line has one');
  eq(V.restWhen([[NOW - 7200, 1], [NOW - 3600, 0]], false), 'At the end · ' + NT.when(NOW - 3600), 'the newer of two');
  assert(/^Latest · /.test(V.restWhen([null, [NOW - 60, 0]], true)), 'live: Latest');
}

// A lone reading between two gaps is drawn as a dot (a zero-length stroke
// with round caps), not a bare move that draws nothing.
{
  const H = 3600;
  const pts = [[0, 5], [H, 6], [5 * H, 7], [9 * H, 8], [10 * H, 9]];
  const L = NT.layout(pts, 0, 10 * H, 400, 140, PAD, { y: [0, 20], gap: 2 * H });
  const segs = L.d.split('M').filter(Boolean).map((s) => s.trim());
  eq(segs.length, 3, 'three segments around the two gaps');
  const lone = segs[1].split('L').map((p) => p.trim());
  eq(lone.length, 2, 'the lone reading has two vertices (' + segs[1] + ')');
  eq(lone[0], lone[1], 'at the same place: a dot');
  assert(L.lines[0].lineVertices <= 2 * pts.length, 'still at most two vertices a column');
  const one = NT.layout([[0, 5]], 0, H, 400, 140, PAD, { y: [0, 20], gap: 2 * H });
  assert(!/L/.test(one.d), 'a line of one point stays a move (its end dot shows it)');
}

// ── One marker across the graphs, and the closer look ──

console.log('-- the closer look: which range, and the period around the moment --');
{
  eq(Object.keys(V.CLOSER).sort(), ['180d', '30d', '365d', '7d', '90d', 'all'], 'every range but 24 h can look closer');
  const t = NOW - 200 * DAY + 12 * 3600;     // a day's middle, 200 days back
  const FIRST = NOW - 3000 * DAY;
  for (const id of ['30d', '90d', '180d', '365d', 'all']) {
    const c = V.closerLook(id, t, NOW, FIRST);
    eq(plain(c), { range: '7d', end: t + 3.5 * DAY }, id + ' → the week around the moment');
  }
  const wk = V.closerLook('365d', t, NOW, FIRST);
  const p = V.periodOf(wk.range, wk.end, NOW);
  eq(p.to - p.from, 7 * DAY, '365 d → a period of exactly 7 days');
  assert(t - p.from === 3.5 * DAY - 1 && p.to - t === 3.5 * DAY + 1, 'with the moment in its middle (' + (t - p.from) / DAY + ' d before, ' + (p.to - t) / DAY + ' d after)');
  const day = V.closerLook('7d', t, NOW, FIRST);
  eq(plain(day), { range: '24h', end: t + 12 * 3600 }, '7 d → the day around the moment, with every reading');
  const pd = V.periodOf(day.range, day.end, NOW);
  assert(pd.to - pd.from === DAY && pd.from <= t && t < pd.to, 'a period of 24 h holding the moment');
  eq(V.closerLook('24h', t, NOW, FIRST), null, '24 h stays');
  eq(V.closerLook('2y', t, NOW, FIRST), null, 'an unknown range stays');
  // Clamped to now: the period would reach past now, so it ends now.
  eq(plain(V.closerLook('365d', NOW - DAY, NOW, FIRST)), { range: '7d', end: null }, 'a moment a day ago: the week up to now');
  eq(plain(V.closerLook('7d', NOW - 3600, NOW, FIRST)), { range: '24h', end: null }, 'an hour ago: the 24 h up to now');
  eq(plain(V.closerLook('7d', NOW - 12 * 3600 - 1, NOW, FIRST)), { range: '24h', end: NOW - 1 }, 'just before: ends a second before now');
  // Clamped to the history's start: the period starts at the first reading.
  const first = NOW - 100 * DAY + 777;
  const early = V.closerLook('365d', first + 3600, NOW, first);
  eq(plain(early), { range: '7d', end: first + 7 * DAY - 1 }, 'the history’s first day: the week from its first reading');
  eq(V.periodOf('7d', early.end, NOW).from, first, 'which starts at the first reading');
  const e24 = V.closerLook('7d', first + 60, NOW, first);
  eq(V.periodOf('24h', e24.end, NOW).from, first, '7 d at its first reading: the 24 h from it');
  eq(plain(V.closerLook('all', NOW - 2 * DAY, NOW, NOW - 3 * DAY)), { range: '7d', end: null }, 'a history shorter than a week: the week up to now');
  eq(plain(V.closerLook('365d', first + 3600, NOW, null)), { range: '7d', end: first + 3600 + 3.5 * DAY }, 'no first reading known: no clamp');
  assert(/ · click a graph to look closer · /.test(V.periodNote({ range: '365d', from: NOW - 365 * DAY, to: NOW, bucketSecs: DAY })), 'the note says a click looks closer');
  assert(!/look closer/.test(V.periodNote({ range: '24h', from: NOW - DAY, to: NOW, bucketSecs: 0 })), 'not at 24 h');
}

// Fake page elements: attributes and text only, as a marker update may
// touch (each counts its writes).
function fakeEl() {
  const attrs = new Map();
  let txt = '';
  const e = {
    writes: 0,
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    setAttribute: (k, val) => { e.writes++; attrs.set(k, String(val)); },
  };
  Object.defineProperty(e, 'textContent', { get: () => txt, set: (s) => { e.writes++; txt = String(s); } });
  return e;
}
// A graph's panel as drawPlot leaves it, without a page.
function fakePanel(Vm, g, answer, w) {
  const pts = g.lines.map((l) => Vm.lineData(answer, l).pts);
  const m = Vm.plotModel(g, pts, answer, w);
  m.hair = fakeEl();
  m.dots = g.lines.map(() => fakeEl());
  return {
    graph: g, m: m, vals: g.lines.map(() => ({ strong: fakeEl(), range: fakeEl() })), when: fakeEl(),
    rest: g.lines.map(() => ({ value: 'rest', range: '' })), restWhen: 'Latest · now',
  };
}
const graphOf = (Vm, id) => { for (const t of Vm.TOPICS) for (const g of t.graphs) if (g.id === id) return g; };
const writes = (panels) => panels.reduce((n, p) => n + p.m.hair.writes + p.m.dots.reduce((a, d) => a + d.writes, 0) + p.when.writes +
  p.vals.reduce((a, x) => a + x.strong.writes + x.range.writes, 0), 0);

console.log('-- the marker’s moment across lines read at different rates --');
{
  const H = 3600;
  const t0 = NOW - 7 * DAY;
  // The status every hour at :02; the sensors every 3 hours at :05, silent
  // for 12 hours in the middle of the week.
  const status = [];
  for (let t = t0 + 120; t < NOW; t += H) status.push(t);
  const sensor = [];
  for (let t = t0 + 300; t < NOW; t += 3 * H) if (!(t > t0 + 3 * DAY && t < t0 + 3 * DAY + 12 * H)) sensor.push(t);
  eq(V.tolOf(status.map((t) => [t, 1]), 0), 2700, 'hourly: three quarters of an hour');
  eq(V.tolOf(sensor.map((t) => [t, 1]), 0), 8100, 'every 3 hours: two and a quarter hours');
  eq(V.tolOf([[t0, 1]], 0), 2700, 'a lone reading: as for hourly');
  eq(V.tolOf(Array.from({ length: 50 }, (_, i) => [t0 + i * 900, 1]), 0), 2400, 'every 15 minutes: at least 40 minutes');
  eq(V.tolOf([], DAY), DAY / 2, 'averaged: its own bucket');
  // Outside its silence the sensor always has a reading within 1.5 h of a
  // status hour: the one found must be the nearest (found here by a scan).
  let every = true;
  let hoursChecked = 0;
  for (const t of status) {
    let best = 0;
    for (let i = 1; i < sensor.length; i++) if (Math.abs(sensor[i] - t) < Math.abs(sensor[best] - t)) best = i;
    if (Math.abs(sensor[best] - t) > 1.5 * H) continue;
    hoursChecked++;
    const j = V.readingAt(sensor, t, V.tolOf(sensor.map((x) => [x, 1]), 0));
    if (j < 0 || Math.abs(sensor[j] - t) !== Math.abs(sensor[best] - t)) every = false;
  }
  assert(every && hoursChecked > 150, 'at every status hour outside its silence the sensor shows its nearest reading (' + hoursChecked + ' hours)');
  eq(V.readingAt(sensor, t0 + 3 * DAY + 6 * H, 8100), -1, 'in its 12 silent hours the sensor shows none');
  eq(V.readingAt(status, status[10] + 1500, 2700), 10, 'the status its own hour');
  eq(V.readingAt([], NOW, 2700), -1, 'a line with no readings shows none');

  // Two graphs on one marker: Battery (the sensor) and Noise floor (the status).
  const answer = { range: '7d', from: t0, to: NOW + 1, bucketSecs: 0, series: [
    { name: 'voltage', channel: 1, points: sensor.map((t, i) => [t, 3.9 + (i % 10) / 100]) },
    { name: 'noise_floor_dbm', channel: 0, points: status.map((t, i) => [t, -110 - (i % 5)]) },
  ] };
  const bat = fakePanel(V, graphOf(V, 'battery'), answer, 300);
  const noise = fakePanel(V, graphOf(V, 'noise'), answer, 300);
  const v = { mark: { t: null, src: null, updates: 0 }, panels: [bat, noise] };
  const at = status[50];
  V.setMarker(v, at, noise);
  const js = V.readingAt(sensor, at, 8100);
  eq(noise.vals[0].strong.textContent, String(-110 - (50 % 5)) + ' dBm', 'the noise floor at the marker: its own reading');
  eq(noise.when.textContent, NT.when(at), 'and its time');
  eq(bat.vals[0].strong.textContent, NT.fmt(3.9 + (js % 10) / 100) + ' V', 'the battery at the same marker: its nearest reading');
  eq(bat.when.textContent, NT.when(sensor[js]), 'and when that came');
  eq([bat.m.hair.getAttribute('x1'), bat.m.hair.getAttribute('visibility')], [String(bat.m.L.x(at)), 'visible'], 'the hairline at the moment in both');
  eq(noise.m.hair.getAttribute('x1'), String(noise.m.L.x(at)), 'and in the graph the marker came from');
  eq(bat.m.dots[0].getAttribute('cx'), String(bat.m.L.lines[0].xs[js]), 'the battery’s dot on its own reading');
  const silent = status.find((t) => t > t0 + 3 * DAY + 5 * H);
  V.setMarker(v, silent, noise);
  eq([bat.vals[0].strong.textContent, bat.m.dots[0].getAttribute('visibility')], ['—', 'hidden'], 'in the sensor’s silence: no value, no dot');
  eq(bat.when.textContent, 'No reading, ' + NT.when(silent), 'and the time line says so');
  eq(v.mark.updates, 2, 'one update a moment');
  const before = writes(v.panels);
  V.setMarker(v, silent, noise);
  eq([v.mark.updates, writes(v.panels)], [2, before], 'the same moment again: nothing written');
  V.setMarker(v, null, bat);
  eq(v.mark.t, silent, 'another graph leaving does not clear the marker this one set');
  V.setMarker(v, null, noise);
  eq([v.mark.t, bat.vals[0].strong.textContent, bat.when.textContent, bat.m.hair.getAttribute('visibility')], [null, 'rest', 'Latest · now', 'hidden'],
    'its own graph leaving clears it: the values at rest');
  V.setMarker(v, status[3], noise);
  V.setMarker(v, null, bat, true);
  eq(v.mark.t, null, 'Escape clears it from any graph');
  // Averaged: a day's bucket in each line, the band's lowest and highest.
  const d0 = alignDay(NOW) - 10 * DAY;
  const daily = { range: '90d', from: d0, to: d0 + 10 * DAY, bucketSecs: DAY, series: [
    { name: 'recv_per_hour', channel: 0, buckets: Array.from({ length: 10 }, (_, i) => [d0 + i * DAY, 100 + i, 90, 130, 24]) },
    { name: 'sent_per_hour', channel: 0, buckets: Array.from({ length: 10 }, (_, i) => [d0 + i * DAY, 30, 20, 40, 24]).filter((_, i) => i !== 4) },
  ] };
  const pk = fakePanel(V, graphOf(V, 'packets'), daily, 300);
  const vd = { mark: { t: null, src: null, updates: 0 }, panels: [pk] };
  V.setMarker(vd, d0 + 4 * DAY + DAY / 2, pk);
  eq([pk.vals[0].strong.textContent, pk.vals[0].range.textContent], ['104/h', '90 to 130'], 'a day: its mean, and its lowest to highest');
  eq([pk.vals[1].strong.textContent, pk.m.dots[1].getAttribute('visibility')], ['—', 'hidden'], 'a line without that day shows none');
  eq(pk.when.textContent, V.bucketLabel(d0 + 4 * DAY, DAY), 'the time line names the day');
}
function alignDay(x) { return x - (x % DAY); }

console.log('-- interact: one update a frame, Enter, a click, Escape (node-telemetry.js) --');
{
  ctx.window.document = { activeElement: null };
  function fakePlot(width) {
    const ls = {};
    return {
      addEventListener(type, fn) { (ls[type] = ls[type] || []).push(fn); },
      fire(type, e) {
        const ev = Object.assign({ prevented: false, preventDefault() { ev.prevented = true; } }, e || {});
        (ls[type] || []).forEach((fn) => fn(ev));
        return ev;
      },
      getBoundingClientRect: () => ({ left: 0, width: width }),
    };
  }
  // 100 readings across a plot 500 units wide, drawn at 250 px.
  const xs = Array.from({ length: 100 }, (_, i) => i * 5);
  const indexAt = (px) => NT.nearest(xs, px);
  // Coalesced to one show a frame.
  const frames = [];
  const frame = (fn) => frames.push(fn);
  const flush = () => { const f = frames.splice(0); f.forEach((fn) => fn()); return f.length; };
  let marker = -1; // the index the shared marker shows in this plot
  const shown = [];
  const entered = [];
  const g = fakePlot(250);
  NT.interact(g, 500, 100, indexAt, (i, how) => { marker = i; shown.push([i, how]); }, {
    frame: frame, current: () => marker, enter: (i, how) => entered.push([i, how]),
  });
  for (let k = 0; k < 60; k++) g.fire('pointermove', { clientX: 2 * k });
  eq([shown.length, frames.length], [0, 1], '60 moves: nothing shown yet, one frame asked');
  eq(flush(), 1, 'one frame');
  eq(plain(shown), [[NT.nearest(xs, 2 * 59 * 2), 'pointer']], 'one update, at the last move');
  g.fire('pointermove', { clientX: 100 });
  g.fire('pointerleave');
  flush();
  eq(plain(shown.slice(1)), [[-1, 'leave']], 'leaving drops a move waiting for its frame, and clears');
  ctx.window.document.activeElement = g;
  shown.length = 0;
  g.fire('focus');
  eq(plain(shown), [[99, 'focus']], 'focus: the latest');
  g.fire('keydown', { key: 'ArrowLeft' });
  g.fire('keydown', { key: 'ArrowLeft' });
  eq(marker, 97, 'two steps back');
  marker = 40; // another graph moved the marker
  g.fire('keydown', { key: 'ArrowRight' });
  eq(marker, 41, 'a key steps from where the shared marker is');
  const ent = g.fire('keydown', { key: 'Enter' });
  eq(plain(entered), [[41, 'key']], 'Enter on a focused graph: looks closer at the reading shown');
  assert(ent.prevented, 'and takes the key');
  g.fire('pointerleave');
  eq(marker, -1, 'the view: leaving clears even while focused (one marker for all)');
  g.fire('keydown', { key: 'ArrowLeft' });
  g.fire('keydown', { key: 'Escape' });
  eq(plain(shown.slice(-1)), [[-1, 'escape']], 'Escape clears');
  const none = g.fire('keydown', { key: 'Enter' });
  eq([entered.length, none.prevented], [1, false], 'Enter with no marker: nothing');
  g.fire('click', { clientX: 125 });
  eq(plain(shown.slice(-1)), [[50, 'click']], 'a click shows the reading under it');
  eq(plain(entered.slice(-1)), [[50, 'click']], 'and looks closer there');
  g.fire('blur');
  eq(marker, -1, 'blur clears');
  ctx.window.document.activeElement = null;
}

console.log('-- app.js: the page shown follows its own address in place --');
{
  const appPath = path.join(__dirname, 'public', 'app.js');
  let hash = '#/home';
  const classList = { add() {}, remove() {}, toggle() {} };
  const appEl = { classList, offsetWidth: 0, setAttribute() {}, focus() {}, querySelector: () => null };
  const doc = {
    readyState: 'complete', body: { classList }, head: { appendChild() {} },
    createElement: () => ({ id: '', textContent: '', innerHTML: '' }),
    getElementById: (id) => (id === 'app' ? appEl : null),
    addEventListener() {}, querySelectorAll: () => [], querySelector: () => null,
  };
  const loc = {};
  Object.defineProperty(loc, 'hash', { get: () => hash, set: (h) => { hash = h; } });
  const win = { addEventListener() {}, dispatchEvent() {}, document: doc, location: loc };
  const sb = {
    window: win, document: doc, location: loc, history: { replaceState() {}, pushState() {} }, console, Date, Infinity, Math, Array, Object, String,
    Number, JSON, RegExp, Error, TypeError, parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent,
    setTimeout() {}, clearTimeout() {}, setInterval() {}, clearInterval() {}, fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
    performance: { now: () => 0 }, localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, CustomEvent: class {}, Map, Promise,
    URLSearchParams, addEventListener() {}, dispatchEvent() {}, requestAnimationFrame() {}, cancelAnimationFrame() {},
  };
  vm.createContext(sb);
  vm.runInContext(fs.readFileSync(appPath, 'utf8'), sb, { filename: appPath });
  const log = [];
  let follow = true;
  sb.registerPage('node-telemetry', {
    init: (c, r) => log.push('init ' + r), destroy: () => log.push('destroy'),
    update: (r) => { log.push('update ' + r); return follow; },
  });
  sb.registerPage('node-analytics', { init: (c, r) => log.push('init ' + r), destroy: () => log.push('destroy') });
  const route = '#/nodes/' + PK + '/telemetry';
  hash = route;
  sb.navigate();
  hash = route + '?range=24h&end=1790000000';
  sb.navigate();
  hash = route;
  sb.navigate();
  eq(log, ['init ' + PK + '/telemetry', 'update ' + PK + '/telemetry', 'update ' + PK + '/telemetry'],
    'mounted once; two changes of its own address (a closer look’s Back and Forward) followed in place');
  log.length = 0;
  follow = false;
  hash = route + '?range=7d';
  sb.navigate();
  eq(log, ['update ' + PK + '/telemetry', 'destroy', 'init ' + PK + '/telemetry'], 'a page that cannot follow it is mounted again');
  log.length = 0;
  hash = '#/nodes/' + PK + '/analytics';
  sb.navigate();
  hash = '#/nodes/' + PK + '/analytics?days=7';
  sb.navigate();
  eq(log, ['destroy', 'init ' + PK + '/analytics', 'destroy', 'init ' + PK + '/analytics'], 'another page, and a page without update(): mounted again, as always');
}

console.log('-- timing budget: one marker update across 12 graphs --');
{
  // In this process's own context, as the drawing budget above (the vm
  // sandbox is about ten times slower than a browser).
  const saved = global.window;
  global.window = {};
  for (const f of ['public/mesh-session.js', 'public/node-remote.js', 'public/node-telemetry.js', 'public/node-telemetry-view.js']) {
    vm.runInThisContext(fs.readFileSync(path.join(__dirname, f), 'utf8'), { filename: f });
  }
  const Vx = global.window.NodeTelemetryView;
  global.window = saved;
  // The 17 readings, one series each (18 lines draw them).
  const lines17 = Vx.tableLines();
  // 365 days of daily averages, and 7 days of every reading: the status
  // every 15 minutes, the sensors every 3 hours.
  const d0 = alignDay(NOW) - 365 * DAY;
  const year = { range: '365d', from: d0, to: d0 + 366 * DAY, bucketSecs: DAY, series: lines17.map((l, k) => ({ name: l.name, channel: l.channel,
    buckets: Array.from({ length: 366 }, (_, i) => [d0 + i * DAY, 50 + Math.sin(i / 9 + k) * 20, 20, 80, 24]) })) };
  const w0 = NOW - 7 * DAY;
  const week = { range: '7d', from: w0, to: NOW + 1, bucketSecs: 0, series: lines17.map((l, k) => {
    const step = l.channel ? 3 * 3600 : 900;
    const pts = [];
    for (let t = w0 + 60; t < NOW; t += step) pts.push([t, 50 + Math.sin(t / 7000 + k) * 20]);
    return { name: l.name, channel: l.channel, points: pts };
  }) };
  for (const [label, answer] of [['365 d, daily', year], ['7 d, every reading', week]]) {
    const panels = [];
    for (const tp of Vx.TOPICS) for (const g of tp.graphs) panels.push(fakePanel(Vx, g, answer, 300));
    eq(panels.length, 12, label + ': 12 graphs');
    eq(panels.reduce((a, p) => a + p.vals.length, 0), 18, label + ': 18 lines');
    const v = { mark: { t: null, src: null, updates: 0 }, panels: panels };
    // Moments as a pointer gives them: one graph's readings, in turn.
    const times = [];
    for (let k = 0; k < 1000; k++) {
      const p = panels[k % 12];
      const ts = p.m.ref.ts;
      times.push(ts[(k * 7919) % ts.length]);
    }
    const runs = [];
    for (let r = 0; r < 5; r++) {
      const s = process.hrtime.bigint();
      for (let k = 0; k < times.length; k++) Vx.setMarker(v, times[k], panels[k % 12]);
      runs.push(Number(process.hrtime.bigint() - s) / 1e6 / times.length);
    }
    const best = Math.min(...runs);
    const n = answer.bucketSecs ? 366 : Math.max(...panels.map((p) => p.m.ref.ts.length));
    console.log('    ' + label + ' (' + n + ' readings a line): per update (ms) ' + runs.map((x) => x.toFixed(4)).join(', ') + '; best ' + best.toFixed(4) + ' ms');
    assert(best < 1, label + ': one marker update across 12 graphs in under 1 ms, best of 5 (' + (best * 1000).toFixed(1) + ' µs)');
    const shownAll = panels.every((p) => p.m.hair.getAttribute('visibility') === 'visible');
    const valued = panels.reduce((a, p) => a + p.vals.filter((x) => x.strong.textContent !== '—').length, 0);
    assert(shownAll, label + ': the marker in all 12 graphs');
    if (!answer.bucketSecs) {
      // A status moment: the 16 status lines their own reading, the 2 sensors their nearest.
      const t = panels[2].m.ref.ts[200];
      Vx.setMarker(v, t, panels[2]);
      const vals = panels.reduce((a, p) => a.concat(p.vals.map((x) => x.strong.textContent)), []);
      eq(vals.filter((x) => x === '—').length, 0, label + ': every one of the 18 lines has a value at a status moment, sensors included');
    } else {
      assert(valued === 18, label + ': and a value on every line (' + valued + ')');
      // The new graph has no bands: its values say no lowest to highest.
      const rs = panels.find((p) => p.graph.id === 'recvsent');
      const pk = panels.find((p) => p.graph.id === 'packets');
      eq([rs.m.banded, rs.vals.map((x) => x.range.textContent).join('')], [false, ''], label + ': Received and sent shows no min to max');
      assert(pk.m.banded && pk.vals.every((x) => / to /.test(x.range.textContent)), label + ': Packets still does (' + pk.vals.map((x) => x.range.textContent) + ')');
    }
    const w = writes(panels);
    Vx.setMarker(v, null, null, true);
    Vx.setMarker(v, times[5], panels[5]);
    const per = writes(panels) - w;
    // At most: a clear, the hairline's visibility and each dot's, the values
    // and the time line (12 x 2 + 18 x 3); an update, the hairline's x1, x2
    // and visibility and the time line, each dot's cx, cy and visibility and
    // each value's two texts (12 x 4 + 18 x 5).
    assert(per > 0 && per <= 12 * 2 + 18 * 3 + 12 * 4 + 18 * 5, label + ': a clear and an update write only attributes and texts (' + per + ' writes)');
  }
}

// ── The page drawn, with a small DOM ──────────────
// The view mounted by its page's own init in a fresh context: the fake
// document of tests/fake-dom.js, a fetch that answers the period GET with
// answer (today's GET: 404), and the viewer's settings from SITE_CONFIG.
const { El, makeDoc, flush } = require('./tests/fake-dom');
async function mountView(answer, nodeTelemetry) {
  const doc = makeDoc();
  doc.createTextNode = (t) => { const n = new El('#text'); n.textContent = t; return n; };
  doc.activeElement = null;
  const pages = {};
  const isSeries = (url) => /\/series\?/.test(url);
  const win = {
    document: doc, location: { hash: '#/nodes/' + PK + '/telemetry?range=' + answer.range }, history: { replaceState() {}, pushState() {} },
    addEventListener() {}, removeEventListener() {}, MeshConfigReady: Promise.resolve(), MC_GATEWAY_TELEMETRY: true,
    SITE_CONFIG: nodeTelemetry ? { nodeTelemetry: nodeTelemetry } : {},
    registerPage: (name, p) => { pages[name] = p; },
    fetch: (url) => Promise.resolve({
      status: isSeries(url) ? 200 : 404, headers: { get: () => null },
      json: () => Promise.resolve(isSeries(url) ? JSON.parse(JSON.stringify(answer)) : { error: 'not found' }),
    }),
  };
  const c = { window: win, document: doc, console: console, URLSearchParams: URLSearchParams, setTimeout: setTimeout, clearTimeout: clearTimeout };
  vm.createContext(c);
  for (const f of ['public/url-state.js', 'public/mesh-session.js', 'public/node-remote.js', 'public/node-telemetry.js', 'public/node-telemetry-view.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, f), 'utf8'), c, { filename: f });
  }
  const box = new El('div');
  pages['node-telemetry'].init(box, PK + '/telemetry');
  for (let i = 0; i < 6; i++) await flush();
  pages['node-telemetry'].destroy();
  return box;
}
const graphEl = (box, id) => box.all().find((e) => e.attrs && e.attrs['data-graph'] === id);
const byClass = (root, cls) => root.all().filter((e) => (' ' + (e.attrs && e.attrs.class || e.className || '') + ' ').indexOf(' ' + cls + ' ') >= 0);

(async () => {
  console.log('-- the new graph drawn: dashed sent lines, five legend keys, no bands --');
  {
    const from = alignDay(NOW) - 30 * DAY;
    const to = from + 30 * DAY;
    const B = 21600;
    const at = to - 3600;
    const value = (l) => (l.name === 'recv_per_hour' ? 120 : l.name === 'recv_flood_per_hour' ? 90 : 10);
    const answer = { name: 'Hill', range: '30d', from: from, to: to, bucketSecs: B, firstAt: from - 400 * DAY, restarts: [],
      series: V.tableLines().map((l) => ({ name: l.name, channel: l.channel, latest: [at, value(l)],
        buckets: Array.from({ length: 30 * DAY / B }, (_, i) => [from + i * B, value(l), value(l) - 2, value(l) + 3, 6]) })) };
    answer.series.push({ name: 'radio_error_flags', channel: 0, latest: [at, 2] });
    const box = await mountView(answer);
    const graphs = box.all().filter((e) => e.attrs && e.attrs['data-testid'] === 'node-telemetry-graph');
    eq(graphs.map((g) => g.attrs['data-graph']), ['battery', 'temperature', 'airtime', 'queue', 'noise', 'activity', 'rssi', 'snr', 'recvsent', 'packets', 'dups', 'errors'],
      'the page draws the 12 graphs');
    eq(byClass(box, 'ntv-line').length, 18, '18 line paths');
    const rs = graphEl(box, 'recvsent');
    const paths = byClass(rs, 'ntv-line');
    eq(paths.map((p) => p.parentNode.attrs.class + (/\bntv-dashed\b/.test(p.attrs.class) ? ' dashed' : '')),
      ['ntv-s-flood', 'ntv-s-direct', 'ntv-s-flood dashed', 'ntv-s-direct dashed', 'ntv-s-c1'], 'its five lines, the two sent ones dashed');
    eq(byClass(box, 'ntv-dashed').length, 2, 'no other path is dashed');
    const keys = byClass(rs, 'ntv-key');
    eq(keys.map((k) => k.className), ['ntv-key ntv-s-flood', 'ntv-key ntv-s-direct', 'ntv-key ntv-s-flood ntv-key-dashed', 'ntv-key ntv-s-direct ntv-key-dashed', 'ntv-key ntv-s-c1'],
      'a legend of five, the sent keys dashed');
    eq(byClass(rs, 'ntv-val-name').map((n) => n.textContent.trim()), ['Received flood', 'Received direct', 'Sent flood', 'Sent direct', 'Receive errors'], 'every line named');
    eq(byClass(box, 'ntv-key-dashed').length, 2, 'no other key is dashed');
    eq(byClass(rs, 'ntv-band').length, 0, 'averaged: no band in the new graph');
    eq(byClass(graphEl(box, 'packets'), 'ntv-band').length, 2, 'while Packets keeps its two');
    eq(byClass(box, 'ntv-band').length, 13, '13 bands in all: every other line’s');
    const foot = box.all().find((e) => e.attrs && e.attrs['data-testid'] === 'node-telemetry-foot-flood');
    const sib = foot.parentNode.children;
    assert(sib[sib.indexOf(foot) - 1] === rs, 'the flood footnote follows the new graph');
    eq([foot.hidden, foot.textContent], [false, '75 % of what it received in the latest hour came by flood.'], 'and says the share');
  }

  console.log('-- a stored list from before the combined graph: received and sent read as recvsent --');
  {
    const from = alignDay(NOW) - 7 * DAY;
    const answer = { name: 'Hill', range: '7d', from: from, to: NOW + 1, bucketSecs: 0, firstAt: from - DAY, restarts: [],
      series: V.tableLines().map((l) => ({ name: l.name, channel: l.channel, latest: [NOW - 60, 5], points: [[NOW - 7200, 4], [NOW - 60, 5]] })) };
    const box = await mountView(answer, { perRow: 2, hiddenGraphs: ['received', 'sent'] });
    const off = box.all().filter((e) => e.attrs && e.attrs['data-testid'] === 'node-telemetry-graph' && e.hidden).map((e) => e.attrs['data-graph']);
    eq(off, ['recvsent'], 'the new graph hidden, every other shown');
    const foot = box.all().find((e) => e.attrs && e.attrs['data-testid'] === 'node-telemetry-foot-flood');
    eq(foot.hidden, true, 'its footnote too');
    eq(byClass(graphEl(box, 'recvsent'), 'ntv-line').length, 0, 'nothing drawn in it');
    eq(byClass(box, 'ntv-line').length, 13, 'the other 11 graphs’ 13 lines drawn');
    eq(box.all().find((e) => e.attrs && e.attrs['data-testid'] === 'node-telemetry-topics').attrs['data-per-row'], '2', 'the other setting kept');
    const one = await mountView(answer, { hiddenGraphs: ['received', 'dups'] });
    eq(one.all().filter((e) => e.attrs && e.attrs['data-testid'] === 'node-telemetry-graph' && e.hidden).map((e) => e.attrs['data-graph']), ['dups'],
      'only received hidden: the new graph is shown');
  }
})().then(() => {
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}, (e) => {
  console.error(e);
  process.exit(1);
});
