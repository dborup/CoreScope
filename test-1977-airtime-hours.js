#!/usr/bin/env node
/* #1977 part 3 — Analytics › Airtime: the hours of the day. Unit tests for
 * public/analytics-airtime-groups.js with the Bots tab's hour shift
 * (public/analytics-automatic-senders.js hourProfile, one rule), run in a
 * vm context with the real files (no copies).
 *
 * Covers:
 *   1. the 24 UTC hours from the answer, each group's airtime over the
 *      days that hold a packet in that hour;
 *   2. the reader's offset: shifted by whole hours, in UTC for an offset
 *      that is not whole hours, and the words for both and for a change to
 *      or from summer time;
 *   3. the chart: 24 columns stacked by group in the days chart's colours,
 *      after the days, a table for screen readers; none for a short window
 *      or an answer without hours;
 *   4. one implementation: the module uses the Bots tab's hourProfile,
 *      offset and summer time, and reads no clock offset of its own;
 *   5. (#1992 review F3) which part follows the time of day and which runs
 *      day and night, from each part's busiest and quietest six hours in a
 *      row; nothing when an hour has fewer than three days of data; parts
 *      under 5 % of the airtime not named; the same words for screen
 *      readers;
 *   6. (F6) the summer-time sentence only where the zone has summer time;
 *      (F8) the chart says what its height is, and the axis ends at no
 *      "24".
 *
 * Usage: node test-1977-airtime-hours.js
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

class Conn extends El {
  get isConnected() { let n = this; while (n.parentNode) n = n.parentNode; return n.tagName === 'BODY'; }
}
const doc = makeDoc();
doc.body = new Conn('body');
doc.createElement = (t) => new Conn(t);
const texts = doc.createTextNode;
doc.createTextNode = (t) => { const n = texts(t); Object.setPrototypeOf(n, Conn.prototype); return n; };

const ctx = { console, Math, JSON, Object, Array, String, Number, Set, Map, Promise, Date, isFinite, isNaN, Intl, URLSearchParams, setTimeout, clearTimeout, location: { hash: '' }, document: doc };
ctx.window = ctx;
vm.createContext(ctx);
for (const f of ['share-words.js', 'observer-airtime.js', 'busiest-repeaters.js', 'url-state.js', 'node-requests.js', 'analytics-requests.js', 'analytics-airtime.js', 'analytics-airtime-groups.js', 'analytics-automatic-senders.js']) {
  const p = path.join(__dirname, 'public', f);
  if (f === 'share-words.js' && !fs.existsSync(p)) continue;
  vm.runInContext(fs.readFileSync(p, 'utf8'), ctx, { filename: p });
}
const AA = ctx.AnalyticsAirtime;
const AG = ctx.AnalyticsAirtimeGroups;
const AS = ctx.AnalyticsAutomaticSenders;

const KEYS = ['fetch_often', 'fetch', 'adverts_beyond', 'adverts', 'readable', 'wardriving', 'unknown', 'paths', 'other'];
const T = 1e12;
const MIN = 60e9;
const NOW = Date.UTC(2026, 11, 30, 12);
// 24 UTC hours: fetching 6 min an hour on each of two days, readable
// channels 2 min in UTC 18:00-20:59 on each day, 30 min of adverts at
// 03:00 on the one day with packets then.
function hours() {
  const scores = [], days = [];
  for (let h = 0; h < 24; h++) {
    scores.push([12 * MIN, h === 3 ? 30 * MIN : 0, h >= 18 && h <= 20 ? 4 * MIN : 0, 0, 2 * MIN]);
    days.push(h === 3 ? 1 : 2);
  }
  return { keys: ['fetch', 'adverts', 'readable', 'unknown', 'rest'], scores, days };
}
function answer(over) {
  const g = Object.assign({
    state: 'ok', totalScore: 1000 * T, coveredHours: 47, shortWindow: false, keys: KEYS,
    totals: [104, 154, 45, 114, 129, 8, 324, 111, 11].map(v => v * T),
    days: [{ date: '2026-12-28', partial: true, total: 500 * T, scores: [52, 77, 22, 57, 65, 4, 162, 55, 6].map(v => v * T) },
      { date: '2026-12-29', partial: false, total: 500 * T, scores: [52, 77, 23, 57, 64, 4, 162, 56, 5].map(v => v * T) }],
    daysLeftOut: 0, fetch: { pairs: 911, oftenPairs: 61, perDay: 48 }, adverts: { nodes: 1614, nodesBeyond: 351, perDay: 2 },
    hours: hours(),
  }, over || {});
  return { rows: [{ payload_type: 'REQ', type: 0, count: 1, score: 1000 * T, airtime_pct: 100, count_pct: 100 }], total_count: 300000, total_score: g.totalScore, groups: g };
}
const blocks = (body) => body.children.map(c => {
  const h5 = c.children && c.children.find(x => x.tagName === 'H5');
  return h5 ? h5.textContent : c.className.split(' ')[0];
});
function drawn(d, opts) {
  const body = doc.createElement('div');
  doc.body.appendChild(body);
  AG.draw(body, d, Object.assign({ ui: AA.ui, span: AA.whatSpan('Last 7 days'), requestsLink: true, now: NOW, offsetMin: 0 }, opts || {}));
  return body;
}

// ---- 1. the hours ----
test('hoursModel: each group\'s airtime over the days with data in that hour, in UTC', () => {
  const x = AG.hoursModel(answer().groups, 0);
  eq(x.label, 'UTC');
  eq(x.columns.length, 24);
  eq(x.columns.map(c => c.hour).slice(0, 3), ['00', '01', '02']);
  eq(x.columns[0].values.map(v => v / MIN), [6, 0, 0, 0, 1]);
  eq(x.columns[3].values.map(v => v / MIN), [12, 30, 0, 0, 2], 'one day with data at 03');
  eq(x.columns[19].values.map(v => v / MIN), [6, 0, 2, 0, 1]);
  eq(x.columns[3].text, '44 min');
  eq(x.columns[19].texts, ['6.0 min', '0 min', '2.0 min', '0 min', '1.0 min']);
  eq(x.max, 44 * MIN);
  eq(x.text, 'The busiest hour is 03:00, with about 44 min of airtime on a day with data, added up over the repeaters.');
  eq(x.zone, 'The hours are in UTC.');
  eq(x.parts.map(p => [p.key, p.cls]), [['fetch', 'air-g-fetch-often'], ['adverts', 'air-g-adverts-beyond'], ['readable', 'air-g-readable'], ['unknown', 'air-g-unknown'], ['rest', 'air-g-rest']]);
});

test('hoursModel: an hour with no day of data is empty; keys in any order', () => {
  const g = answer().groups;
  g.hours.days[5] = 0;
  g.hours.keys = ['rest', 'unknown', 'readable', 'adverts', 'fetch'];
  g.hours.scores = g.hours.scores.map(r => r.slice().reverse());
  const x = AG.hoursModel(g, 0);
  eq(x.columns[5].total, 0);
  eq(x.columns[3].values.map(v => v / MIN), [12, 30, 0, 0, 2]);
  eq(AG.hoursModel(answer({ hours: undefined }).groups, 0), null);
  eq(AG.hoursModel(answer({ hours: { keys: [], scores: [], days: [] } }).groups, 0), null);
});

// ---- 2. the reader's offset ----
test('offset: shifted by whole hours, the label names the offset, summer time said', () => {
  const plus = AG.hoursModel(answer().groups, 60, true);
  eq(plus.label, 'UTC+1');
  eq(plus.columns[4].values.map(v => v / MIN), [12, 30, 0, 0, 2], 'UTC 03:00 is 04:00 at UTC+1');
  eq(plus.columns[0].values, AG.hoursModel(answer().groups, 0).columns[23].values);
  eq(plus.text, 'The busiest hour is 04:00, with about 44 min of airtime on a day with data, added up over the repeaters.');
  eq(plus.zone, 'The hours are shifted to UTC+1, the offset of this device today. Days before a change to or from summer time had another offset, so their hours are one off.');
  const west = AG.hoursModel(answer().groups, -300);
  eq(west.label, 'UTC−5');
  eq(west.columns[22].values.map(v => v / MIN), [12, 30, 0, 0, 2], 'UTC 03:00 is 22:00 at UTC−5');
});

test('offset: not whole hours (UTC+5:30, UTC−3:30, UTC+5:45) stays in UTC and says why', () => {
  for (const off of [330, -210, 345]) {
    const x = AG.hoursModel(answer().groups, off);
    eq(x.label, 'UTC');
    eq(x.columns[3].values.map(v => v / MIN), [12, 30, 0, 0, 2]);
    eq(x.zone, 'The hours are in UTC: this device is not a whole number of hours from UTC, and the server counts whole UTC hours.');
  }
});

// ---- 3. the chart ----
test('draw: 24 stacked columns after the days, a legend, the zone, and a table for screen readers', () => {
  const body = drawn(answer(), { offsetMin: 60, summerTime: true });
  const b = blocks(body);
  eq(b.slice(b.indexOf('Share of airtime per day'), b.indexOf('Share of airtime per day') + 3), ['Share of airtime per day', 'Airtime per hour of the day (UTC+1)', 'What you can do']);
  const box = body.find('air-g-hours')[0];
  const cols = box.find('air-g-hour');
  eq(cols.length, 24);
  eq(cols[4].dataset.hour, '04');
  const stack = cols[4].find('air-g-hour-stack')[0];
  eq(stack.style.height, '100%');
  eq(stack.children.map(s => s.dataset.key), ['fetch', 'adverts', 'rest']);
  eq(stack.children.map(s => s.className.split(' ')[1]), ['air-g-fetch-often', 'air-g-adverts-beyond', 'air-g-rest']);
  eq(cols[0].find('air-g-hour-stack')[0].style.height, '15.9%');
  eq(box.find('air-g-hour-chart')[0].getAttribute('aria-hidden'), 'true');
  eq(box.find('air-g-hour-zone')[0].textContent, AG.hoursModel(answer().groups, 60, true).zone);
  const table = box.find('air-g-sr')[0].all().find(n => n.tagName === 'TABLE');
  const rows = table.all().filter(n => n.tagName === 'TR');
  eq(rows.length, 25);
  eq(rows[0].children.map(c => c.textContent), ['Hour', 'Airtime in all', 'Fetching data', 'Adverts that spread', 'Readable channels', 'Cannot be told', 'Paths, wardriving and the rest']);
  eq(rows[5].children.map(c => c.textContent), ['04:00', '44 min', '12 min', '30 min', '0 min', '0 min', '2.0 min']);
  eq(rows[5].children[0].getAttribute('scope'), 'row');
});

test('draw: no hours for a short window or an answer without them; the short note says so', () => {
  const short = drawn(answer({ coveredHours: 10, state: 'short', shortWindow: true, days: [] }));
  eq(short.find('air-g-hours').length, 0);
  assert.ok(short.find('air-g-short')[0].textContent.includes('the days and the hours of the day'));
  eq(drawn(answer({ hours: undefined })).find('air-g-hours').length, 0);
});

// ---- 4. one implementation ----
test('one rule: the Bots tab\'s hourProfile and offset; no clock offset read here', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public', 'analytics-airtime-groups.js'), 'utf8');
  assert.ok(!/getTimezoneOffset|Intl\.DateTimeFormat|getHours\(/.test(src), 'reads the clock itself');
  assert.ok(src.includes('AS.hourProfile') && src.includes('AS.offsetMinutes'));
  eq(typeof AS.offsetMinutes, 'function');
  const shifted = AS.hourProfile([1].concat(Array(23).fill(0)), 120);
  eq([shifted.label, shifted.hours[2]], ['UTC+2', 1]);
  // draw without offsetMin asks the Bots tab's offset (the site's setting).
  ctx.getTimestampTimezone = () => 'utc';
  const body = doc.createElement('div');
  doc.body.appendChild(body);
  AG.draw(body, answer(), { ui: AA.ui, span: '', requestsLink: true, now: NOW });
  assert.ok(body.find('air-g-hours')[0].textContent.includes('Airtime per hour of the day (UTC)'));
  delete ctx.getTimestampTimezone;
});

// ---- 5. which part follows the time of day (#1992 review F3) ----
// Seven days in every hour. Fetching 6 min an hour all day; adverts 3 min,
// a little more at night; readable channels 4 min from UTC 12:00 to 17:59
// and 0.5 min otherwise; cannot be told 0.1 min (under 5 %); the rest 2 min
// an hour, 3.3 min from 08:00 to 13:59 (1.65 times: neither).
function steadyHours(over) {
  const scores = [], days = [];
  for (let h = 0; h < 24; h++) {
    const readable = h >= 12 && h < 18 ? 4 : 0.5;
    const adverts = h < 6 ? 3.6 : 3;
    const rest = h >= 8 && h < 14 ? 3.3 : 2;
    scores.push([6, adverts, readable, 0.1, rest].map(m => m * 7 * MIN));
    days.push(7);
  }
  return Object.assign({ keys: ['fetch', 'adverts', 'readable', 'unknown', 'rest'], scores, days }, over || {});
}

test('pattern: the part that follows the time of day and the parts that run day and night', () => {
  const x = AG.hoursModel(answer({ hours: steadyHours() }).groups, 0);
  eq(x.pattern, 'Readable channel messages follow the time of day: their busiest six hours in a row (12:00 to 18:00) use 8.0 times the airtime of their quietest six, on average over these days. ' +
    'Fetching data and adverts that spread run day and night: in each, the busiest six hours in a row use at most 1.2 times the airtime of the quietest six, on average over these days.');
  const by = Object.fromEntries(x.patternParts.map(p => [p.key, p]));
  eq([by.readable.kind, by.fetch.kind, by.adverts.kind, by.unknown.kind, by.rest.kind], ['day', 'flat', 'flat', null, null]);
  assert.ok(by.unknown.share < 0.05, 'under 5 %: not named');
  eq(Math.round(by.rest.ratio * 100) / 100, 1.65, 'the rest: 19.8 / 12 min');
  // The limits are inclusive: the rest at exactly 1.5 times runs day and
  // night, readable channels at exactly 2 times follow the day.
  const h = steadyHours();
  for (let u = 8; u < 14; u++) h.scores[u][4] = 3 * 7 * MIN;
  for (let u = 0; u < 24; u++) h.scores[u][2] = (u >= 12 && u < 18 ? 2 : 1) * 7 * MIN;
  const kinds = Object.fromEntries(AG.hoursModel(answer({ hours: h }).groups, 0).patternParts.map(p => [p.key, p.kind]));
  eq([kinds.rest, kinds.readable], ['flat', 'day']);
});

test('pattern: the hours follow the reader\'s offset; around midnight; two parts; nothing quiet', () => {
  eq(/\(13:00 to 19:00\)/.test(AG.hoursModel(answer({ hours: steadyHours() }).groups, 60).pattern), true, 'UTC+1');
  eq(/\(07:00 to 13:00\)/.test(AG.hoursModel(answer({ hours: steadyHours() }).groups, -300).pattern), true, 'UTC−5');
  // Busy from 21:00 to 02:59, around midnight; fetching then follows the
  // day too, with nothing in its quietest six hours.
  const h = steadyHours();
  for (let u = 0; u < 24; u++) {
    h.scores[u][2] = (u >= 21 || u < 3 ? 4 : 0.5) * 7 * MIN;
    h.scores[u][0] = (u >= 9 && u < 21 ? 6 : 0) * 7 * MIN;
  }
  const x = AG.hoursModel(answer({ hours: h }).groups, 0);
  eq(x.pattern, 'Fetching data and readable channel messages follow the time of day: in each, the busiest six hours in a row use at least 8.0 times the airtime of the quietest six, on average over these days. ' +
    'Adverts that spread run day and night: their busiest six hours in a row use only 1.2 times the airtime of their quietest six, on average over these days.');
  // Both over ten times: "over 10 times", not "at least over 10 times".
  for (let u = 0; u < 24; u++) h.scores[u][2] = (u >= 21 || u < 3 ? 40 : 0.5) * 7 * MIN;
  eq(/in each, the busiest six hours in a row use over 10 times the airtime/.test(AG.hoursModel(answer({ hours: h }).groups, 0).pattern), true, 'both over ten times');
  const one = steadyHours();
  for (let u = 0; u < 24; u++) one.scores[u][2] = (u >= 21 || u < 3 ? 4 : 0) * 7 * MIN;
  assert.ok(/\(21:00 to 03:00\) use over 10 times/.test(AG.hoursModel(answer({ hours: one }).groups, 0).pattern), AG.hoursModel(answer({ hours: one }).groups, 0).pattern);
});

// PR#1992 re-review N2, N3: one part named agrees in verb and pronoun
// ("Fetching data" is singular, the other parts are plural); the sums are
// averages over the days, and the sentence says so.
test('pattern: one part named agrees in number; the figures are averages over the days (N2, N3)', () => {
  const only = (fetchAt, others) => {
    const h = steadyHours();
    for (let u = 0; u < 24; u++) {
      h.scores[u] = [fetchAt(u), others, others, others, others].map(m => m * 7 * MIN);
    }
    return AG.hoursModel(answer({ hours: h }).groups, 0).pattern;
  };
  eq(only((u) => (u >= 9 && u < 15 ? 6 : 0.5), 0.1),
    'Fetching data follows the time of day: its busiest six hours in a row (09:00 to 15:00) use over 10 times the airtime of its quietest six, on average over these days.');
  eq(only(() => 6, 0.1),
    'Fetching data runs day and night: its busiest six hours in a row use only 1.0 times the airtime of its quietest six, on average over these days.');
  // A plural part keeps its verb and pronoun.
  const h = steadyHours();
  eq(AG.hoursModel(answer({ hours: h }).groups, 0).pattern.startsWith('Readable channel messages follow the time of day: their busiest'), true);
});

// PR#1992 re-review F7: the hours count every day, the days chart lists the
// newest ones.
test('hours: say that they count older days than the days chart lists, but no day apart (F7)', () => {
  const x = AG.hoursModel(answer({ daysLeftOut: 3 }).groups, 0);
  // daysLeftOut also counts days apart, which the hours leave out: no number.
  eq(x.daysNote, 'The hours are not limited to the days in the days chart: they can count older days with data too, except days that stand apart from the others.');
  eq(AG.hoursModel(answer().groups, 0).daysNote, '', 'no day left out: nothing to say');
  const box = drawn(answer({ daysLeftOut: 3 })).find('air-g-hours')[0];
  eq(box.find('air-g-hour-days')[0].textContent, x.daysNote);
  eq(drawn(answer()).find('air-g-hours')[0].find('air-g-hour-days').length, 0);
});

test('pattern: nothing said when the data is thin (an hour with under three days) or nothing is named', () => {
  const h = steadyHours();
  h.days[4] = 2;
  eq(AG.hoursModel(answer({ hours: h }).groups, 0).pattern, '', 'two days in one hour');
  eq(AG.hoursModel(answer().groups, 0).pattern, '', 'the first answer: one and two days');
  // Every part between 1.5 and 2: nothing to say.
  const mid = steadyHours();
  for (let u = 0; u < 24; u++) mid.scores[u] = [1, 1, 1, 1, 1].map(v => v * (u < 6 ? 1.8 : 1) * 7 * MIN);
  eq(AG.hoursModel(answer({ hours: mid }).groups, 0).pattern, '');
  const none = steadyHours({ scores: Array.from({ length: 24 }, () => [0, 0, 0, 0, 0]) });
  eq(AG.hoursModel(answer({ hours: none }).groups, 0).pattern, '');
});

test('draw: the pattern sentence is on the page for everyone, and absent when thin', () => {
  const body = drawn(answer({ hours: steadyHours() }));
  const box = body.find('air-g-hours')[0];
  const p = box.find('air-g-hour-pattern');
  eq(p.length, 1);
  eq(p[0].textContent, AG.hoursModel(answer({ hours: steadyHours() }).groups, 0).pattern);
  eq(p[0].getAttribute('aria-hidden'), null, 'screen readers read it');
  let n = p[0];
  while (n && n !== box) { assert.ok(n.getAttribute('aria-hidden') !== 'true', 'not inside a hidden box'); n = n.parentNode; }
  eq(drawn(answer()).find('air-g-hours')[0].find('air-g-hour-pattern').length, 0);
});

// ---- 6. summer time, the scale and the axis ----
test('summer time: said only where the zone has it (F6)', () => {
  const g = answer().groups;
  eq(AG.hoursModel(g, 540, false).zone, 'The hours are shifted to UTC+9, the offset of this device today.');
  eq(AG.hoursModel(g, 540).zone, 'The hours are shifted to UTC+9, the offset of this device today.', 'unknown: not said');
  assert.ok(/summer time/.test(AG.hoursModel(g, 60, true).zone));
  eq(AG.hoursModel(g, 0, true).zone, 'The hours are in UTC.');
  eq(drawn(answer(), { offsetMin: 540, summerTime: false }).find('air-g-hour-zone')[0].textContent, 'The hours are shifted to UTC+9, the offset of this device today.');
  // The Bots tab's summerTime: 1 January against 1 July, from the clock.
  const RealDate = ctx.Date;
  const fake = (jan, jul) => class extends RealDate { getTimezoneOffset() { return this.getMonth() === 0 ? jan : this.getMonth() === 6 ? jul : RealDate.prototype.getTimezoneOffset.call(this); } };
  try {
    ctx.Date = fake(-60, -120);
    vm.runInContext('Date = window.Date', ctx);
    eq(AS.summerTime(), true, 'Europe: UTC+1 and UTC+2');
    ctx.Date = fake(-540, -540);
    vm.runInContext('Date = window.Date', ctx);
    eq(AS.summerTime(), false, 'UTC+9 all year');
    ctx.Date = fake(-60, -120);
    vm.runInContext('Date = window.Date', ctx);
    ctx.getTimestampTimezone = () => 'utc';
    eq(AS.summerTime(), false, 'the site shows UTC');
    delete ctx.getTimestampTimezone;
    const body = doc.createElement('div');
    doc.body.appendChild(body);
    AG.draw(body, answer(), { ui: AA.ui, span: '', requestsLink: true, now: NOW, offsetMin: 60 });
    assert.ok(/summer time/.test(body.find('air-g-hour-zone')[0].textContent), 'draw asks the Bots tab');
  } finally {
    ctx.Date = RealDate;
    vm.runInContext('Date = window.Date', ctx);
  }
});

test('the chart says what its height is, and the axis has no "24" (F8)', () => {
  const box = drawn(answer()).find('air-g-hours')[0];
  const scale = box.find('air-g-hour-scale')[0];
  eq(scale.textContent, 'Column height: the airtime in that hour on a day with data; the tallest column is 44 min.');
  eq(scale.getAttribute('aria-hidden'), 'true');
  const axis = box.find('air-g-hour-axis')[0].children.map(c => c.textContent);
  eq(axis.length, 24, 'one cell per column');
  eq(axis.filter(Boolean), ['00', '06', '12', '18']);
  eq([axis[0], axis[6], axis[12], axis[18]], ['00', '06', '12', '18'], 'under their columns');
  eq(AG.hoursModel(answer({ hours: steadyHours({ scores: Array.from({ length: 24 }, () => [0, 0, 0, 0, 0]) }) }).groups, 0).scale, '');
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✓ ' + name); } catch (e) { failed++; console.log('  ✗ ' + name + '\n    ' + (e && e.stack || e)); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
