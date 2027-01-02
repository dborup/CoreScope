#!/usr/bin/env node
/* #1966 M1 — Analytics › Airtime, "Where the airtime goes": unit tests for
 * public/analytics-airtime-groups.js, run in a vm context with the real
 * analytics-airtime.js and the files its render() needs (no copies).
 *
 * Covers:
 *   1. largestRemainder: whole figures that add up to their total;
 *   2. model(): the states (off, empty, no relay, short for a short window,
 *      a server that holds less than a day and sparse packets, counting), the three
 *      figures, wardriving, "Cannot be told", the pairs line averaged over
 *      the hours with data, the adverts line with points that add up to
 *      their figure, the thresholds' words from the answer (one a day too),
 *      the days (labels, hours in one unit, shares that add up to 100.0,
 *      older days left out);
 *   3. draw(): the order on the page, the graph hidden from screen readers
 *      and the sr-only table with every figure (wardriving in a column of
 *      its own), the legend with its own class, the Requests and Wardriving
 *      links, the short and counting notes; nothing drawn when the answer
 *      has no groups;
 *   4. render(): the section first in the tab once an answer carries
 *      groups, one request shared with What uses the airtime; while
 *      loading, on an error (one Retry) and switched off the tab is as
 *      without the section;
 *   5. the source: no HTML sinks, no hardcoded colour, no second airtime
 *      formula, neutral words; analytics.js and index.html wire it in;
 *      style.css has the colours in all three theme blocks, three patterns,
 *      and the customizer maps them.
 *
 * share-words.js (#1972) is loaded when it exists, so the tests pass with
 * and without it.
 *
 * Usage: node test-1966-airtime-groups.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { El, makeDoc } = require('./tests/fake-dom');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }
function eq(a, b, m) { const x = JSON.stringify(a), y = JSON.stringify(b); assert.ok(x === y, (m ? m + ': ' : '') + x + ' !== ' + y); }

// render() drops an answer for a body no longer in the page.
class Conn extends El {
  get isConnected() { let n = this; while (n.parentNode) n = n.parentNode; return n.tagName === 'BODY'; }
}
const doc = makeDoc();
doc.body = new Conn('body');
doc.createElement = (t) => new Conn(t);
const texts = doc.createTextNode;
doc.createTextNode = (t) => { const n = texts(t); Object.setPrototypeOf(n, Conn.prototype); return n; };

const ctx = { console, Math, JSON, Object, Array, String, Number, Set, Map, Promise, Date, isFinite, isNaN, Intl, URLSearchParams, location: { hash: '' }, document: doc };
ctx.window = ctx;
vm.createContext(ctx);
const FILES = ['share-words.js', 'observer-airtime.js', 'busiest-repeaters.js', 'url-state.js', 'node-requests.js', 'analytics-requests.js', 'analytics-airtime.js', 'analytics-airtime-groups.js'];
for (const f of FILES) {
  const p = path.join(__dirname, 'public', f);
  if (f === 'share-words.js' && !fs.existsSync(p)) continue; // #1972 not in this tree
  vm.runInContext(fs.readFileSync(p, 'utf8'), ctx, { filename: p });
}
const AA = ctx.AnalyticsAirtime;
const AG = ctx.AnalyticsAirtimeGroups;
const SRC = fs.readFileSync(path.join(__dirname, 'public', 'analytics-airtime-groups.js'), 'utf8');
const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

const KEYS = ['fetch_often', 'fetch', 'adverts_beyond', 'adverts', 'readable', 'wardriving', 'unknown', 'paths', 'other'];
const T = 1e12; // a share of 1000 units: the plan's seven-day shares
const NOW = Date.UTC(2026, 11, 30, 12); // "today" for the day labels
const Z9 = [0, 0, 0, 0, 0, 0, 0, 0, 0];
// The answer's real shape (cmd/server/airtime_groups.go AirtimeGroups).
function answer(over) {
  const g = Object.assign({
    state: 'ok', totalScore: 1000 * T, coveredHours: 168, shortWindow: false, shortSpan: false, keys: KEYS,
    totals: [104, 154, 45, 114, 129, 8, 324, 111, 11].map(v => v * T),
    days: [
      { date: '2026-12-23', partial: true, total: 100 * T, scores: [10, 15, 5, 10, 13, 2, 32, 11, 2].map(v => v * T) },
      { date: '2026-12-24', partial: false, total: 7.56e12 * 1000, scores: Z9 },
      { date: '2026-12-29', partial: false, total: 0, scores: Z9 },
      { date: '2026-12-30', partial: true, total: 3 * T, scores: [1, 0, 0, 2, 0, 0, 0, 0, 0].map(v => v * T) },
    ],
    daysLeftOut: 0,
    fetch: { pairs: 911, oftenPairs: 61, perDay: 48 },
    adverts: { nodes: 1614, nodesBeyond: 351, perDay: 2 },
  }, over || {});
  // keep the second day's scores in step with its total
  if (!(over && over.days)) g.days[1].scores = [1, 2, 1, 1, 0.5, 0, 0.2, 0.04, 0.02].map(v => v * T);
  if (!(over && over.days)) g.days[1].total = g.days[1].scores.reduce((a, b) => a + b, 0);
  return { rows: [{ payload_type: 'REQ', type: 0, count: 10, score: 1, airtime_pct: 100 }], total_count: 300000, total_score: g.totalScore, groups: g };
}

// ---- 1. largestRemainder ----
test('largestRemainder: whole figures that add up to the total', () => {
  eq(AG.largestRemainder([25.8, 15.9, 12.9, 32.4, 13.0], 100), [26, 16, 13, 32, 13]);
  eq(AG.largestRemainder([104, 154], 26), [10, 16]);
  eq(AG.largestRemainder([45, 114], 160), [45, 115]);
  eq(AG.largestRemainder([1, 1, 1], 100), [34, 33, 33], 'ties go to the first');
  eq(AG.largestRemainder([0, 0], 100), [0, 0], 'nothing to share');
  eq(AG.largestRemainder([5, 0, 0], 7), [7, 0, 0]);
  for (let i = 0; i < 200; i++) {
    const v = [Math.random() * 9, Math.random(), Math.random() * 1e6, 0, Math.random() * 3];
    assert.strictEqual(AG.largestRemainder(v, 1000).reduce((a, b) => a + b, 0), 1000);
  }
});

// ---- 2. model() ----
test('model: off, empty and no relay', () => {
  eq(AG.model({ rows: [], total_count: 0 }).state, 'off', 'no groups field: switched off');
  eq(AG.model({ groups: { keys: KEYS } }).state, 'off', 'no totals: off');
  eq(AG.model({ rows: [], total_count: 0, total_score: 0, groups: answer().groups }).state, 'empty');
  eq(AG.model({ rows: [{}], total_count: 3, total_score: 0, groups: answer().groups }).state, 'norelay');
  eq(AG.model(null).state, 'off');
});

test('model: the three figures and Cannot be told add up with the rest to 100', () => {
  const m = AG.model(answer());
  eq(m.state, 'ok');
  eq(m.tiles.map(t => [t.key, t.label, t.text]), [
    ['fetch', 'Fetching data and logging in', '26%'],
    ['adverts', 'Adverts that spread', '16%'],
    ['readable', 'Written in readable channels', '13%'],
  ]);
  eq(m.tiles[0].desc, 'requests to nodes for status, telemetry and the like, their answers, and logins');
  eq(m.tiles[2].desc, 'messages in channels the server can read; bot answers are still in this figure, #wardriving is counted on its own');
  eq(m.unknown.text, '32% is private messages, group data and channels the server cannot read. People and programs both send them.');
  eq(m.tiles.reduce((a, t) => a + t.pct, 0) + m.unknown.pct + m.restPct, 100);
});

test('model: the pairs line, points that add up to the fetching figure', () => {
  const m = AG.model(answer());
  eq(m.pairs.heading, 'A few pairs do much of the fetching');
  eq(m.pairs.text, 'Pairs that ask at least every half hour on average over the 168 hours with data (48 times a day or more): 61 of 911 pairs, about 10 of these 26 points. ' +
    'A pair is one node that asks and one that is asked. The server sees only the first byte of each node\'s key, so one pair can stand for several nodes. Asking often does not mean a program asks.');
  const none = AG.model(answer({ fetch: { pairs: 30, oftenPairs: 0, perDay: 48 }, totals: [0, 258, 45, 114, 129, 8, 324, 111, 11].map(v => v * T) }));
  eq(none.pairs.heading, 'Pairs that ask often');
  assert.ok(none.pairs.text.startsWith('No pair asked at least every half hour on average over the 168 hours with data (48 times a day or more), of 30 pairs. A pair is one node'), none.pairs.text);
  eq(AG.model(answer({ fetch: { pairs: 0, oftenPairs: 0, perDay: 48 } })).pairs.text, 'No pair of nodes fetched data in this time window.');
  // a tiny often part reads "less than 1", not 0
  const tiny = AG.model(answer({ totals: [0.1, 257.9, 45, 114, 129, 8, 324, 111, 11].map(v => v * T) }));
  assert.ok(/pairs, less than 1 of these 26 points\./.test(tiny.pairs.text), tiny.pairs.text);
});

test('model: the thresholds\' words come from the answer', () => {
  const m = AG.model(answer({ fetch: { pairs: 9, oftenPairs: 2, perDay: 24 }, adverts: { nodes: 5, nodesBeyond: 1, perDay: 3 } }));
  assert.ok(m.pairs.text.startsWith('Pairs that ask at least every hour on average over the 168 hours with data (24 times a day or more): 2 of 9 pairs'), m.pairs.text);
  eq(m.adverts.heading, 'Adverts beyond three a day');
  eq(AG.everyText(96), '15 minutes');
  eq(AG.everyText(1440), 'minute');
  eq(AG.everyText(12), '2 hours');
  eq(AG.everyText(7), '3.4 hours');
  eq(AG.model(answer({ adverts: { nodes: 5, nodesBeyond: 1, perDay: 12 } })).adverts.heading, 'Adverts beyond 12 a day');
});

test('model: the adverts line, one decimal that adds up to the adverts figure', () => {
  const m = AG.model(answer());
  eq(m.adverts.heading, 'Adverts beyond two a day');
  eq(m.adverts.text, 'Adverts beyond two a day per node: 4.5 of the 16 points, from 351 of 1,614 nodes that sent adverts that spread. A repeater sends one every 47 hours unless it is set otherwise.');
  const none = AG.model(answer({ adverts: { nodes: 40, nodesBeyond: 0, perDay: 2 }, totals: [104, 154, 0, 159, 129, 8, 324, 111, 11].map(v => v * T) }));
  eq(none.adverts.text, 'No node counted here sent more than two adverts that spread in one UTC day, of 40 nodes that sent them. A repeater sends one every 47 hours unless it is set otherwise.');
});

// #1975 F8: the words with advertsPerDay 1.
test('model and draw: one advert a day reads right', () => {
  const totals = [104, 154, 0, 159, 129, 8, 324, 111, 11].map(v => v * T);
  const m = AG.model(answer({ adverts: { nodes: 40, nodesBeyond: 0, perDay: 1 }, totals }));
  eq(m.adverts.heading, 'Adverts beyond one a day');
  eq(m.adverts.text, 'No node counted here sent more than one advert that spread in one UTC day, of 40 nodes that sent them. A repeater sends one every 47 hours unless it is set otherwise.');
  eq(m.parts[2].label, 'Adverts beyond one a day');
  const how = drawn(answer({ adverts: { nodes: 40, nodesBeyond: 3, perDay: 1 } })).body.find('air-an-how')[0].textContent;
  assert.ok(how.includes('Up to one advert a node sends in a UTC day is within one a day; the rest are beyond.'), how);
  const two = drawn(answer()).body.find('air-an-how')[0].textContent;
  assert.ok(two.includes('Up to two adverts a node sends in a UTC day are within two a day; the rest are beyond.'), two);
});

// #1975 F4, P1: the averages run over the hours with data, and the
// sentence counts hours, so it cannot disagree with the number of day bars
// (170 hours over 8 partly covered days read "7.1 days" before).
test('model: the hours with data in the pairs sentence', () => {
  eq(AG.hoursWithData(168), 'the 168 hours with data');
  eq(AG.hoursWithData(24), 'the 24 hours with data');
  eq(AG.hoursWithData(2160), 'the 2,160 hours with data');
  const m = AG.model(answer({ coveredHours: 170 }));
  assert.ok(m.pairs.text.includes('on average over the 170 hours with data (48 times a day or more)'), m.pairs.text);
  assert.ok(!/\bdays? with data\b/.test(m.pairs.text), 'no count of days: ' + m.pairs.text);
});

test('model: the days, their labels, hours and shares', () => {
  const m = AG.model(answer(), NOW);
  eq(m.days.map(d => d.label), ['Wed 23 Dec (part of the day)', 'Thu 24 Dec', 'Tue 29 Dec', 'Wed 30 Dec (so far)']);
  // a partial last day that is not today is part of a day, not "so far"
  eq(AG.model(answer(), Date.UTC(2027, 0, 2)).days[3].label, 'Wed 30 Dec (part of the day)');
  eq(m.days.map(d => d.hoursText), ['28 h', '1.6 h', '0 h', '0.8 h']);
  eq(m.parts.map(p => p.label), ['Pairs that ask often', 'Other fetching', 'Adverts beyond two a day', 'Other adverts', 'Readable channels', 'Cannot be told', 'Paths, wardriving and the rest']);
  eq(m.columns.map(p => p.label), ['Pairs that ask often', 'Other fetching', 'Adverts beyond two a day', 'Other adverts', 'Readable channels', 'Cannot be told', 'Wardriving', 'Paths and the rest']);
  const d0 = m.days[0];
  eq(d0.pcts, ['10.0', '15.0', '5.0', '10.0', '13.0', '32.0', '2.0', '13.0'], 'wardriving in a column of its own, paths and the rest together');
  eq(d0.fracs.length, 7, 'the graph keeps seven parts');
  assert.ok(Math.abs(d0.fracs[6] - 0.15) < 1e-9, 'wardriving is in the last part of the graph');
  m.days.filter(d => d.total > 0).forEach(d => {
    const sum = d.pcts.reduce((a, p) => a + Math.round(Number(p) * 10), 0);
    eq(sum, 1000, d.label + ' adds up to 100.0');
    const f = d.fracs.reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(f - 1) < 1e-9, d.label + ' bar is whole');
  });
  eq(m.days[2].pcts, ['—', '—', '—', '—', '—', '—', '—', '—'], 'a day without airtime');
  // #1975 F9: one unit in the hours column
  eq(AG.hoursText(0), '0 h');
  eq(AG.hoursText(1e9), '<0.1 h');
  eq(AG.hoursText(60e9), '<0.1 h');
  eq(AG.hoursText(0.25 * 3.6e12), '0.3 h');
  eq(AG.hoursText(9.97 * 3.6e12), '10 h');
  eq(AG.hoursText(12.4 * 3.6e12), '12 h');
  for (const v of [0, 1, 1e9, 3e11, 1e12, 5e13, 1e15]) assert.ok(/ h$/.test(AG.hoursText(v)) && !/min/.test(AG.hoursText(v)), 'hours only: ' + AG.hoursText(v));
});

test('model: older days left out are said', () => {
  eq(AG.model(answer({ daysLeftOut: 9 })).notes.leftOut, '9 older days with packets are left out; only the newest days are shown.');
  eq(AG.model(answer({ daysLeftOut: 1 })).notes.leftOut, '1 older day with packets is left out; only the newest days are shown.');
  eq(AG.model(answer()).notes.leftOut, undefined);
  const b = drawn(answer({ daysLeftOut: 4 })).body;
  eq(b.find('air-g-left-out')[0].textContent, '4 older days with packets are left out; only the newest days are shown.');
  assert.ok(b.find('air-g-days')[0].find('air-g-left-out').length === 1, 'under the graph');
  // #1975 P5: the legend sits right under the chart, the note after it
  const order = b.find('air-g-days')[0].children.map(c => c.className.split(' ').find(k => /^air-g-|^air-an-h5$/.test(k)));
  eq(order, ['air-an-h5', 'air-g-chart', 'air-g-legend', 'air-g-left-out', 'air-g-sr']);
});

// The owner's addition to the #1975 round: wardriving on its own.
test('model: the wardriving line in its three states', () => {
  const some = AG.model(answer());
  eq(some.wardriving.text, '0.8% of airtime is messages in #wardriving, from people who measure coverage. Other packets a wardriving app sends in other ways cannot be told apart and are not in this figure.');
  const tiny = AG.model(answer({ totals: [104, 154, 45, 114, 129, 0.5, 324, 111, 18.5].map(v => v * T) }));
  eq(tiny.wardriving.text, 'Less than 0.1% of airtime is messages in #wardriving, from people who measure coverage. Other packets a wardriving app sends in other ways cannot be told apart and are not in this figure.');
  const none = AG.model(answer({ totals: [104, 154, 45, 114, 129, 0, 324, 111, 19].map(v => v * T) }));
  eq(none.wardriving.text, 'No messages in #wardriving in this time window.');
  // 0.1 % exactly is not "less than"
  eq(AG.model(answer({ totals: [104, 154, 45, 114, 129, 1, 324, 111, 18].map(v => v * T) })).wardriving.text.slice(0, 5), '0.1% ');
  // the figures still add up: wardriving is part of the rest
  eq(some.tiles.reduce((a, t) => a + t.pct, 0) + some.unknown.pct + some.restPct, 100);
});

test('draw: the Wardriving part, before Cannot be told, with a link to its tab', () => {
  for (const [label, totals, start] of [
    ['some', null, '0.8% of airtime is messages in #wardriving'],
    ['tiny', [104, 154, 45, 114, 129, 0.5, 324, 111, 18.5], 'Less than 0.1% of airtime'],
    ['none', [104, 154, 45, 114, 129, 0, 324, 111, 19], 'No messages in #wardriving in this time window.'],
  ]) {
    const b = drawn(totals ? answer({ totals: totals.map(v => v * T) }) : answer()).body;
    const order = blocks(b);
    eq(order.indexOf('Wardriving') + 1, order.indexOf('Cannot be told'), label + ': right before Cannot be told');
    const p = b.find('air-g-wardriving')[0].find('air-g-text')[0];
    assert.ok(p.textContent.startsWith(start), label + ': ' + p.textContent);
    assert.ok(p.textContent.endsWith(' See the Wardriving tab.'), label + ': ' + p.textContent);
    const a = p.all().find(n => n.tagName === 'A');
    eq([a.textContent, a.href], ['Wardriving tab', '#/analytics?tab=wardriving']);
  }
});

test('words: share-words.js is used when the page has it (#1972)', () => {
  const had = ctx.ShareWords;
  ctx.ShareWords = { OF_AIRTIME: 'OF-AIRTIME-WORDS' };
  try {
    const b = drawn(answer()).body;
    assert.ok(b.find('air-g-tile-of')[0].textContent === ' OF-AIRTIME-WORDS', 'tile');
    assert.ok(b.find('air-g-wardriving')[0].textContent.includes('0.8% OF-AIRTIME-WORDS is messages'), 'wardriving');
    assert.ok(b.textContent.includes('Share OF-AIRTIME-WORDS per day'), 'graph heading');
  } finally {
    if (had) ctx.ShareWords = had; else delete ctx.ShareWords;
  }
  assert.ok(!/['"]of airtime['"]\s*;/.test(code(SRC).replace("|| 'of airtime'", '')), 'no second copy of the words beside the fallback');
});

test('model: short and counting', () => {
  const s = AG.model(answer({ state: 'short', coveredHours: 12, shortWindow: true, days: [{ date: '2026-12-30', partial: true, total: 0, scores: Z9 }] }));
  eq(s.short, true);
  eq(s.pairs, null);
  eq(s.adverts, null);
  eq(s.days, []);
  eq(s.notes.short, 'This time window is shorter than a day. Pick 24 hours or more to see how often pairs ask, adverts beyond two a day, the days and the hours of the day.');
  // #1975 F5: a long window on a server that holds less than a day
  const held = AG.model(answer({ state: 'short', coveredHours: 10, shortWindow: false, shortSpan: true, days: [] }));
  eq(held.notes.short, 'The server holds less than a day of packets in this time window so far, so how often pairs ask, adverts beyond two a day, the days and the hours of the day are not shown yet.');
  // #1975 P2: a longer time whose packets fall in under 24 hours: waiting
  // does not help, so no "so far"; an older server without shortSpan too.
  const sparse = 'The packets in this time window fall in fewer than 24 different hours, so how often pairs ask, adverts beyond two a day, the days and the hours of the day are not shown.';
  eq(AG.model(answer({ state: 'short', coveredHours: 3, shortWindow: false, shortSpan: false, days: [] })).notes.short, sparse);
  eq(AG.model(answer({ state: 'short', coveredHours: 3, shortWindow: false, days: [] })).notes.short, sparse);
  const c = AG.model(answer({ state: 'counting' }));
  eq(c.notes.counting, 'Still counting after a restart: the oldest days are not all read yet, so their shares can change.');
  eq(c.short, false);
  assert.ok(c.days.length === 4 && c.pairs && c.adverts, 'counting still draws');
  const cs = AG.model(answer({ state: 'counting', coveredHours: 5 }));
  assert.ok(cs.notes.counting && cs.notes.short, 'counting and short together');
  eq(AG.model(answer()).notes, {});
  // Exactly 24 covered hours is a full day: not short; 23 is short.
  const one = AG.model(answer({ coveredHours: 24 }));
  eq(one.short, false);
  assert.ok(one.pairs && one.days.length === 4, '24 covered hours draw pairs and days');
  eq(AG.model(answer({ coveredHours: 23 })).short, true);
});

test('model: a part that is there but rounds to nothing reads <1%', () => {
  const m = AG.model(answer({ totals: [500, 300, 0, 100, 1, 0, 99, 0, 0].map(v => v * T), totalScore: 1000 * T }));
  eq(m.tiles.map(t => t.text), ['80%', '10%', '<1%'], 'readable channels: 0.1 % of airtime');
  eq(m.tiles[2].pct, 0);
  const none = AG.model(answer({ totals: [500, 300, 0, 100, 0, 0, 100, 0, 0].map(v => v * T) }));
  eq(none.tiles[2].text, '0%', 'nothing at all reads 0%');
  const tiny = AG.model(answer({ totals: [600, 300, 0, 99, 0, 0, 1, 0, 0].map(v => v * T) }));
  assert.ok(tiny.unknown.text.startsWith('<1% is private messages'), tiny.unknown.text);
});

test('model: keys and totals that do not match are read as no groups', () => {
  eq(AG.model(answer({ totals: [1, 2, 3, 4, 5, 6, 7, 8].map(v => v * T) })).state, 'off');
  eq(AG.model(answer({ keys: KEYS.slice(0, 8) })).state, 'off');
});

// ---- 3. draw() ----
function drawn(d, opts) {
  const body = doc.createElement('div');
  doc.body.appendChild(body);
  const kept = AG.draw(body, d, Object.assign({ span: 'Time span: the time window above, last 7 days.', requestsLink: true, ui: AA.ui, now: NOW }, opts || {}));
  return { body, kept };
}
const blocks = (body) => body.children.map(c => {
  const head = c.all().find(n => /^H[45]$/.test(n.tagName) || n.tagName === 'SUMMARY');
  return (head ? head.textContent : c.className.split(' ')[0]);
});

test('draw: the order of the sketch', () => {
  const { body, kept } = drawn(answer());
  eq(kept, true);
  // #1977: the figures first, the time span after them.
  eq(blocks(body), ['air-g-tiles', 'air-an-span', 'A few pairs do much of the fetching', 'Adverts beyond two a day', 'Wardriving', 'Cannot be told',
    'Share of airtime per day', 'What you can do', 'How it is counted']);
  eq(body.find('air-an-span')[0].textContent, 'Time span: the time window above, last 7 days. Days are UTC days.');
  assert.ok(body.find('air-an-how')[0].textContent.includes('The Region, Area and Danish area filters do not apply to this part.'), 'the filters note is in How it is counted');
  const tiles = body.find('air-g-tile');
  eq(tiles.map(t => t.dataset.group), ['fetch', 'adverts', 'readable']);
  eq(tiles[0].textContent, 'Fetching data and logging in26% of airtimerequests to nodes for status, telemetry and the like, their answers, and logins');
  const code = body.all().find(n => n.tagName === 'CODE');
  eq(code.textContent, 'set flood.advert.interval');
  assert.ok(body.find('air-g-advice')[0].textContent.includes('the default is 47 hours'));
});

test('draw: the graph is hidden from screen readers; the table carries every figure', () => {
  const { body } = drawn(answer());
  const chart = body.find('air-g-chart')[0];
  eq(chart.getAttribute('aria-hidden'), 'true');
  const rows = chart.find('air-g-day');
  eq(rows.length, 4);
  eq(rows[0].find('air-g-day-label')[0].textContent, 'Wed 23 Dec (part of the day)');
  eq(rows[0].find('air-g-day-hours')[0].textContent, '28 h');
  const segs = rows[0].find('air-g-seg');
  eq(segs.map(s => s.dataset.key), ['fetch_often', 'fetch', 'adverts_beyond', 'adverts', 'readable', 'unknown', 'rest']);
  eq(segs.map(s => s.style.flexGrow), ['0.1', '0.15', '0.05', '0.1', '0.13', '0.32', '0.15']);
  eq(rows[2].find('air-g-seg').length, 0, 'an empty day has no parts');
  // #1975 F10: the legend has its own class, apart from What's legend
  eq(body.find('air-an-legend').length + body.find('air-an-legend-item').length, 0, 'no What legend classes');
  const legend = body.find('air-g-legend')[0];
  eq(legend.getAttribute('aria-hidden'), 'true');
  eq(legend.find('air-g-legend-item').map(i => i.textContent), ['Pairs that ask often', 'Other fetching', 'Adverts beyond two a day', 'Other adverts', 'Readable channels', 'Cannot be told', 'Paths, wardriving and the rest']);
  const srBox = body.find('air-g-sr')[0];
  assert.ok(srBox && srBox.className.split(' ').includes('sr-only'), 'the table is for screen readers, in an sr-only box');
  const table = srBox.all().find(n => n.tagName === 'TABLE');
  assert.ok(table, 'a table in the sr-only box');
  eq(table.all().find(n => n.tagName === 'CAPTION').textContent, 'Share of airtime per day and group, in percent');
  eq(table.all().filter(n => n.tagName === 'TH' && n.getAttribute('scope') === 'col').map(n => n.textContent),
    ['Day', 'Airtime in all', 'Pairs that ask often', 'Other fetching', 'Adverts beyond two a day', 'Other adverts', 'Readable channels', 'Cannot be told', 'Wardriving', 'Paths and the rest']);
  const trs = table.all().filter(n => n.tagName === 'TR').slice(1);
  eq(trs.length, 4);
  eq(trs[0].children.map(c => c.textContent), ['Wed 23 Dec (part of the day)', '28 h', '10.0', '15.0', '5.0', '10.0', '13.0', '32.0', '2.0', '13.0']);
  eq(trs[0].children[0].tagName, 'TH');
  eq(trs[0].children[0].getAttribute('scope'), 'row');
});

test('draw: the Requests link only while the Requests tab exists; both links keep the time window', () => {
  const links = (b) => b.all().filter(n => n.tagName === 'A').map(n => [n.textContent, n.href]);
  // #1977: the advice links to Tools › What does a message cost?, which has
  // its own period, so it takes no window.
  const cost = ['What does a message cost?', '#/tools/message-cost'];
  eq(links(drawn(answer()).body), [['Requests', '#/analytics?tab=requests'], ['Wardriving tab', '#/analytics?tab=wardriving'], cost]);
  eq(links(drawn(answer(), { requestsLink: false }).body), [['Wardriving tab', '#/analytics?tab=wardriving'], cost]);
  // #1975 P3: window= stays, so the select does not fall back to All data
  eq(links(drawn(answer(), { windowValue: '7d' }).body), [['Requests', '#/analytics?tab=requests&window=7d'], ['Wardriving tab', '#/analytics?tab=wardriving&window=7d'], cost]);
  eq(links(drawn(answer({ state: 'short', coveredHours: 1, shortWindow: true }), { windowValue: '1h' }).body), [['Wardriving tab', '#/analytics?tab=wardriving&window=1h'], cost]);
  eq(AG.tabHref('wardriving', 'a&b'), '#/analytics?tab=wardriving&window=a%26b');
});

test('draw: short, counting, empty, no relay and off', () => {
  const s = drawn(answer({ coveredHours: 10, shortWindow: true, state: 'short' })).body;
  eq(blocks(s), ['air-g-tiles', 'air-an-span', 'air-an-note', 'Wardriving', 'Cannot be told', 'What you can do', 'How it is counted']);
  eq(s.find('air-g-short')[0].textContent, 'This time window is shorter than a day. Pick 24 hours or more to see how often pairs ask, adverts beyond two a day, the days and the hours of the day.');
  const held = drawn(answer({ coveredHours: 10, shortWindow: false, shortSpan: true, state: 'short' })).body;
  eq(held.find('air-g-short')[0].textContent, 'The server holds less than a day of packets in this time window so far, so how often pairs ask, adverts beyond two a day, the days and the hours of the day are not shown yet.');
  const sparse = drawn(answer({ coveredHours: 3, shortWindow: false, shortSpan: false, state: 'short' })).body;
  eq(sparse.find('air-g-short')[0].textContent, 'The packets in this time window fall in fewer than 24 different hours, so how often pairs ask, adverts beyond two a day, the days and the hours of the day are not shown.');
  const c = drawn(answer({ state: 'counting' })).body;
  const note = c.find('air-g-counting')[0];
  eq(note.getAttribute('role'), 'status');
  eq(c.children.indexOf(note), 0, 'first, above the figures it is about');
  const e = drawn({ rows: [], total_count: 0, total_score: 0, groups: answer().groups }).body;
  eq(e.find('air-an-empty')[0].textContent, 'No packets in this time window.');
  const n = drawn({ rows: [{}], total_count: 4, total_score: 0, groups: answer().groups }).body;
  eq(n.find('air-an-empty')[0].textContent, 'No packet in this time window was seen passing a repeater, so there is no airtime to share out.');
  const off = drawn({ rows: [], total_count: 9, total_score: 9 });
  eq(off.kept, false);
  eq(off.body.children.length, 0);
});

test('draw: How it is counted says what is measured, estimated and cannot be told', () => {
  const how = drawn(answer()).body.find('air-an-how')[0];
  const t = how.textContent;
  for (const w of ['Each packet counts once, in one group, with the same airtime as in What uses the airtime below',
    'The groups add up to 100% of that total.', 'some figures are estimates and some cannot be told',
    'REQ, RESPONSE and ANON_REQ. What is asked is encrypted. A pair\'s answers and logins count with it.',
    'requests or more per 24 hours with data, the hours of the time window that hold at least one packet.',
    'GRP_TXT the server decrypted, except #wardriving, which is counted on its own. Bot answers are still in it.',
    'GRP_TXT in #wardriving, the channel the Wardriving tab counts. Other packets a wardriving app sends in other ways cannot be told apart.',
    'TXT_MSG, GRP_DATA, and GRP_TXT it could not decrypt.', 'PATH, which follows requests or messages',
    'Hidden nodes are in no count of nodes. Their pairs and airtime are counted like any other, as a pair is two first bytes of keys and names no one.', 'packets no observer heard']) {
    assert.ok(t.includes(w), 'missing: ' + w + '\n' + t);
  }
  eq(how.tagName, 'DETAILS');
  eq(how.getAttribute('open'), null, 'folded');
});

// ---- 4. render() ----
function harness(opts) {
  opts = opts || {};
  const calls = { what: 0 };
  let fail = opts.fail || 0;
  let inflight = null;
  const deps = {
    // as the app's api(): one request for callers that ask at the same time
    loadWhat: () => inflight || (inflight = Promise.resolve().then(() => {
      calls.what++;
      if (fail-- > 0) throw Object.assign(new Error('HTTP 500'), { status: 500 });
      return opts.share || answer();
    }).finally(() => { setTimeout(() => { inflight = null; }, 0); })),
    loadWhere: () => Promise.resolve([{ nodes: [] }, []]),
    windowLabel: 'Last 7 days',
    windowValue: '7d',
    requestStatsOff: () => !!opts.off,
    groups: opts.noGroups ? undefined : AG,
  };
  const fetchJSON = () => Promise.resolve({ senders: { rows: [], total: 0 }, receivers: { rows: [], total: 0 } });
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  return { el, calls, deps, fetchJSON };
}
const part = (el, key) => el.all().find(n => n.dataset && n.dataset.part === key);
const tick = () => new Promise(r => setTimeout(r, 0));

test('render: the section comes first and shares one request with What uses the airtime', async () => {
  const h = harness();
  await AA.render(h.el, h.fetchJSON, () => true, h.deps);
  const parts = h.el.all().filter(n => n.dataset && n.dataset.part).map(n => n.dataset.part);
  eq(parts, ['groups', 'what', 'who', 'where']);
  eq(part(h.el, 'groups').all().find(n => n.tagName === 'H4').textContent, 'Where the airtime goes');
  eq(part(h.el, 'groups').getAttribute('aria-labelledby'), 'air-an-groups');
  eq(h.calls.what, 1, 'one request');
  assert.ok(part(h.el, 'groups').textContent.includes('A few pairs do much of the fetching'));
  assert.ok(h.el.textContent.includes('The first two parts show shares and averages'), 'the intro names both share parts');
  // the tab passes the window on to the section's links (#1975 P3); the
  // message cost page (#1977) has its own period
  eq(part(h.el, 'groups').all().filter(n => n.tagName === 'A').map(n => n.href), ['#/analytics?tab=requests&window=7d', '#/analytics?tab=wardriving&window=7d', '#/tools/message-cost']);
});

// The tab as on master: the same render without the module (analytics.js
// before #1966 passed no groups).
async function masterTab(opts) {
  const m = harness(Object.assign({}, opts, { noGroups: true }));
  await AA.render(m.el, m.fetchJSON, () => true, m.deps);
  for (let i = 0; i < 3; i++) await tick();
  return m.el.textContent;
}
// #1977: the intro is one sentence; its warnings are in How it is counted.
const MASTER_INTRO = 'What uses the airtime in the mesh, who asks for it, and which repeaters spend the most of it passing packets on for others.';

// #1975 F6: with analytics.airtimeGroups.enabled false (no groups field)
// the tab is as on master in every state.
test('render: switched off on the server, or no module, is the tab as on master', async () => {
  const share = answer();
  delete share.groups;
  const master = await masterTab({ share });
  const h = harness({ share });
  await AA.render(h.el, h.fetchJSON, () => true, h.deps);
  for (let i = 0; i < 3; i++) await tick();
  eq(part(h.el, 'groups'), undefined, 'no section');
  assert.ok(part(h.el, 'what'), 'What uses the airtime stands');
  assert.ok(h.el.textContent.includes(MASTER_INTRO), 'the intro as on master');
  eq(h.el.textContent, master, 'the whole tab as on master');
  const n = harness({ noGroups: true });
  await AA.render(n.el, n.fetchJSON, () => true, n.deps);
  eq(part(n.el, 'groups'), undefined);
});

test('render: while loading the tab is as on master; the section comes with the answer', async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  const h = harness();
  const load = h.deps.loadWhat;
  h.deps.loadWhat = () => gate.then(load);
  const done = AA.render(h.el, h.fetchJSON, () => true, h.deps);
  await tick();
  eq(part(h.el, 'groups'), undefined, 'no section while loading');
  assert.ok(h.el.textContent.includes(MASTER_INTRO), 'the intro as on master while loading');
  eq(part(h.el, 'what').find('air-an-loading').length, 1, 'What is loading');
  release();
  await done;
  eq(h.el.all().filter(n => n.dataset && n.dataset.part).map(n => n.dataset.part)[0], 'groups', 'first once loaded');
  assert.ok(h.el.textContent.includes('The first two parts show shares and averages'));
});

test('render: a failed request shows one Retry, as on master; Retry draws both parts from one request', async () => {
  // render() keeps only the newest tab live, so the tab as on master is
  // drawn first.
  const master = await masterTab({ fail: 1 });
  const h = harness({ fail: 1 });
  await AA.render(h.el, h.fetchJSON, () => true, h.deps);
  eq(part(h.el, 'groups'), undefined, 'no section on an error');
  eq(part(h.el, 'what').find('air-an-error')[0].textContent, 'Could not load the airtime share.');
  eq(h.el.all().filter(n => n.tagName === 'BUTTON').length, 1, 'one Retry');
  assert.ok(h.el.textContent.includes(MASTER_INTRO), 'the intro as on master');
  eq(h.el.textContent, master, 'the whole tab as on master');
  eq(h.calls.what, 1);
  await tick();
  h.el.all().find(n => n.tagName === 'BUTTON').click();
  for (let i = 0; i < 5; i++) await tick();
  eq(h.calls.what, 2, 'one more request for both');
  assert.ok(part(h.el, 'groups').textContent.includes('Cannot be told'), 'groups drawn');
  eq(h.el.all().filter(n => n.dataset && n.dataset.part).map(n => n.dataset.part), ['groups', 'what', 'who', 'where']);
  assert.ok(part(h.el, 'what').find('air-an-error').length === 0, 'what drawn too');
  assert.ok(h.el.textContent.includes('The first two parts show shares and averages'));
});

test('render: request statistics off leave the Requests link out', async () => {
  const h = harness({ off: true });
  await AA.render(h.el, h.fetchJSON, () => true, h.deps);
  assert.ok(!part(h.el, 'groups').all().some(n => n.tagName === 'A' && n.href === '#/analytics?tab=requests'), 'no link to a tab that is not there');
});

// ---- 5. the source and the wiring ----
test('the source: no HTML sinks, no hardcoded colour, no airtime formula, neutral words', () => {
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(SRC), 'no HTML sinks');
  assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i.test(code(SRC)), 'no hardcoded colour');
  assert.ok(!/TimeOnAir|preamble|symbol/i.test(code(SRC)), 'no time-on-air formula');
  assert.ok(!/\bbots?\b(?! answers)|automat|abuse|spam|offender|culprit|blame/i.test(code(SRC).replace(/bot answers are still in this figure|Bot answers are still in it/g, '').replace(/AnalyticsAutomaticSenders/g, '')), 'neutral words; nothing called automation');
  assert.ok(/Asking often does not mean a program asks/.test(SRC));
});

test('wiring: analytics.js passes the module; index.html loads it after analytics-airtime.js', () => {
  const an = fs.readFileSync(path.join(__dirname, 'public', 'analytics.js'), 'utf8');
  const deps = an.slice(an.indexOf('function _airtimeDeps'), an.indexOf('function _airtimeDeps') + 1100);
  assert.ok(/groups: window\.AnalyticsAirtimeGroups/.test(deps), 'deps.groups');
  assert.ok(/windowValue: tw \? tw\.value : ''/.test(deps), 'deps.windowValue, for links that keep the window (#1975 P3)');
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  const a = html.indexOf('src="analytics-airtime.js?v=__BUST__"'), g = html.indexOf('src="analytics-airtime-groups.js?v=__BUST__"');
  assert.ok(a > 0 && g > a, 'loaded after analytics-airtime.js');
});

test('colours: CSS variables in :root and both dark blocks, mapped in the customizer', () => {
  const css = fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8');
  const vars = ['--air-fetch', '--air-adverts', '--air-readable', '--air-unknown', '--air-rest'];
  for (const v of vars) {
    const n = (css.match(new RegExp('\\s' + v + ':\\s*#', 'g')) || []).length;
    eq(n, 3, v + ' in :root, the dark media block and [data-theme="dark"]');
  }
  const cust = fs.readFileSync(path.join(__dirname, 'public', 'customize-v2.js'), 'utf8');
  for (const [k, v] of [['airFetch', '--air-fetch'], ['airAdverts', '--air-adverts'], ['airReadable', '--air-readable'], ['airUnknown', '--air-unknown'], ['airRest', '--air-rest']]) {
    assert.ok(cust.includes(k + ": '" + v + "'"), 'THEME_CSS_MAP ' + k);
  }
  assert.ok(/var AIRTIME_COLOR_KEYS = \['airFetch', 'airAdverts', 'airReadable', 'airUnknown', 'airRest'\]/.test(cust));
  // the parts draw with those variables only
  const ruleOf = (cls) => (css.match(new RegExp('\\.' + cls + '\\s*\\{[^}]*\\}')) || [''])[0];
  for (const cls of ['air-g-fetch-often', 'air-g-fetch', 'air-g-adverts-beyond', 'air-g-adverts', 'air-g-readable', 'air-g-unknown', 'air-g-rest']) {
    const rule = ruleOf(cls);
    assert.ok(rule && /var\(--air-/.test(rule) && !/#[0-9a-f]{3,8}/i.test(rule), cls + ' uses an --air- variable');
  }
  // #1975 F9: Pairs that ask often (solid) and Cannot be told (dotted)
  // differ without colour; the second parts are hatched.
  assert.ok(!/gradient/.test(ruleOf('air-g-fetch-often')), 'pairs that ask often: solid');
  assert.ok(/radial-gradient/.test(ruleOf('air-g-unknown')), 'cannot be told: dotted');
  assert.ok(/repeating-linear-gradient/.test(ruleOf('air-g-fetch')) && /repeating-linear-gradient/.test(ruleOf('air-g-adverts')), 'other fetching and other adverts: hatched');
  assert.ok(/\.air-g-legend-item\s*\{/.test(css), 'the legend has its own class');
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e && e.stack || e)); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
