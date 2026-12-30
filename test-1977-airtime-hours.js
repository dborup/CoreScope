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
 *   4. one implementation: the module uses the Bots tab's hourProfile and
 *      offset, and reads no clock offset of its own.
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
  const plus = AG.hoursModel(answer().groups, 60);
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
  const body = drawn(answer(), { offsetMin: 60 });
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
  eq(box.find('air-g-hour-zone')[0].textContent, AG.hoursModel(answer().groups, 60).zone);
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

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✓ ' + name); } catch (e) { failed++; console.log('  ✗ ' + name + '\n    ' + (e && e.stack || e)); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
