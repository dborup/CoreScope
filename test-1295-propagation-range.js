#!/usr/bin/env node
/* #1295 — Propagation openings: a range that crosses midnight keeps the
 * end's date. Unit tests against the real public/app.js formatter
 * (formatChartAxisLabel, the viewer's timezone and preset settings) and
 * public/analytics-propagation.js in one vm context (no copies).
 *
 * Covers: a same-day range, a range crossing one midnight, a range
 * crossing two midnights, the UTC and local timezone settings, the iso and
 * locale presets, the no-formatter UTC fallback, and the timeline band's
 * title using the same helper.
 *
 * The process runs in a fixed non-UTC zone so "local" and "UTC" disagree
 * about which calendar day an hour falls on.
 *
 * Usage: node test-1295-propagation-range.js
 */
'use strict';
process.env.TZ = 'America/New_York'; // UTC-5 in December
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); } catch (e) { failed++; console.log('  ❌ ' + name + '\n     ' + e.message); }
}
function eq(a, b, m) { assert.strictEqual(a, b, (m ? m + ': ' : '') + JSON.stringify(a) + ' !== ' + JSON.stringify(b)); }

function sandbox() {
  const store = {};
  const ctx = {
    window: { addEventListener() {}, dispatchEvent() {} },
    document: {
      readyState: 'complete', createElement: () => ({}), head: { appendChild() {} }, getElementById: () => null,
      addEventListener() {}, querySelectorAll: () => [], querySelector: () => null,
    },
    localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } },
    console, Date, Math, Number, String, JSON, Array, Object, Set, Map, Promise, RegExp, Error, TypeError, Infinity,
    isFinite, isNaN, parseInt, parseFloat, encodeURIComponent, decodeURIComponent, URLSearchParams, AbortController,
    setTimeout() {}, clearTimeout() {}, setInterval() {}, clearInterval() {},
    fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }), performance: { now: () => Date.now() },
  };
  ctx.self = ctx.window;
  vm.createContext(ctx);
  ['roles.js', 'app.js', 'analytics-propagation.js'].forEach((f) => {
    vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), ctx, { filename: 'public/' + f });
  });
  return ctx;
}

const ctx = sandbox();
const P = ctx.window.AnalyticsPropagation;
const label = ctx.formatChartAxisLabel;
const tz = () => ctx.getTimestampTimezone();
function settings(zone, preset) {
  ctx.localStorage.setItem('meshcore-timestamp-timezone', zone);
  ctx.localStorage.setItem('meshcore-timestamp-format', preset);
}
// An opening as the server sends it: end is the start of its last hour.
function opening(start, end, hours) {
  return { start, end, hours, peakHour: start, peakPackets: 12, peakHubEdges: 6, distinctEdges: 7, maxKm: 340 };
}
function when(o) { return P.openingCard(o, label, tz).when; }
function hourAfter(iso) { return new Date(Date.parse(iso) + 3600000); }

console.log('\n=== #1295 opening ranges ===');

assert.strictEqual(new Date('2026-12-04T12:00:00Z').getTimezoneOffset(), 300, 'TZ fixed to UTC-5');

test('UTC, iso: a same-day range keeps the short end', () => {
  settings('utc', 'iso');
  eq(when(opening('2026-12-08T13:00:00Z', '2026-12-08T17:00:00Z', 5)), '12-08 13:00 – 18:00');
});

test('UTC, iso: a range crossing one midnight shows the end date (issue example)', () => {
  settings('utc', 'iso');
  eq(when(opening('2026-12-08T13:00:00Z', '2026-12-09T00:00:00Z', 12)), '12-08 13:00 – 12-09 01:00');
});

test('UTC, iso: a range crossing two midnights shows the end date (issue example)', () => {
  settings('utc', 'iso');
  eq(when(opening('2026-12-04T16:00:00Z', '2026-12-06T00:00:00Z', 33)), '12-04 16:00 – 12-06 01:00');
});

test('UTC, iso: an end at exactly midnight belongs to the next day', () => {
  settings('utc', 'iso');
  eq(when(opening('2026-12-08T20:00:00Z', '2026-12-08T23:00:00Z', 4)), '12-08 20:00 – 12-09 00:00');
});

test('local: the calendar day is the viewer\'s, not UTC\'s', () => {
  settings('local', 'iso');
  // 16:00Z–00:00Z crosses midnight in UTC, but is 11:00–19:00 on one day in UTC-5.
  eq(when(opening('2026-12-04T16:00:00Z', '2026-12-04T23:00:00Z', 8)), '12-04 11:00 – 19:00');
  settings('utc', 'iso');
  eq(when(opening('2026-12-04T16:00:00Z', '2026-12-04T23:00:00Z', 8)), '12-04 16:00 – 12-05 00:00');
  // 13:00Z–18:00Z is one UTC day, but crosses local midnight (03:00Z = 22:00 the day before).
  settings('local', 'iso');
  eq(when(opening('2026-12-04T03:00:00Z', '2026-12-04T05:00:00Z', 3)), '12-03 22:00 – 12-04 01:00');
  settings('utc', 'iso');
  eq(when(opening('2026-12-04T03:00:00Z', '2026-12-04T05:00:00Z', 3)), '12-04 03:00 – 06:00');
});

test('local: crossing two local midnights', () => {
  settings('local', 'iso');
  eq(when(opening('2026-12-04T21:00:00Z', '2026-12-06T05:00:00Z', 33)), '12-04 16:00 – 12-06 01:00');
});

test('locale preset: short end on the same day, dated end across midnight', () => {
  ['utc', 'local'].forEach((zone) => {
    settings(zone, 'locale');
    const same = opening('2026-12-08T15:00:00Z', '2026-12-08T17:00:00Z', 3);
    eq(when(same), label(new Date(same.start), false) + ' – ' + label(hourAfter(same.end), true), zone + ' same day');
    const two = opening('2026-12-04T21:00:00Z', '2026-12-06T05:00:00Z', 33);
    const w = when(two);
    eq(w, label(new Date(two.start), false) + ' – ' + label(hourAfter(two.end), false), zone + ' two midnights');
    assert.notStrictEqual(label(hourAfter(two.end), false), label(hourAfter(two.end), true), 'long and short locale forms differ');
  });
});

test('iso-seconds preset follows the same rule', () => {
  settings('utc', 'iso-seconds');
  eq(when(opening('2026-12-08T13:00:00Z', '2026-12-08T17:00:00Z', 5)), '12-08 13:00:00 – 18:00:00');
  eq(when(opening('2026-12-08T13:00:00Z', '2026-12-09T00:00:00Z', 12)), '12-08 13:00:00 – 12-09 01:00:00');
});

test('the timezone setting is read per call, not once', () => {
  const o = opening('2026-12-04T16:00:00Z', '2026-12-04T23:00:00Z', 8);
  settings('utc', 'iso');
  const a = when(o);
  settings('local', 'iso');
  const b = when(o);
  eq(a, '12-04 16:00 – 12-05 00:00');
  eq(b, '12-04 11:00 – 19:00');
});

test('no formatter: the UTC ISO fallback dates the end across UTC midnight only', () => {
  eq(P.openingCard(opening('2026-12-08T13:00:00Z', '2026-12-08T17:00:00Z', 5), null).when, '12-08 13:00Z – 18:00Z');
  eq(P.openingCard(opening('2026-12-04T16:00:00Z', '2026-12-06T00:00:00Z', 33), null).when, '12-04 16:00Z – 12-06 01:00Z');
  // tz is ignored without the app's formatter: the fallback is always UTC.
  eq(P.openingCard(opening('2026-12-04T16:00:00Z', '2026-12-04T23:00:00Z', 8), null, () => 'local').when, '12-04 16:00Z – 12-05 00:00Z');
});

test('bad input: a dash, never a throw', () => {
  eq(P.openingCard(opening('nope', '2026-12-04T23:00:00Z', 1), null).when, '— – 12-05 00:00Z');
  eq(P.openingCard(opening('2026-12-04T16:00:00Z', 'nope', 1), null).when, '12-04 16:00Z – —');
  eq(P.rangeText('2026-12-04T16:00:00Z', '2026-12-04T18:00:00Z', null), '12-04 16:00Z – 18:00Z');
});

test('one helper: the timeline band title uses the same range text', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public', 'analytics-propagation.js'), 'utf8');
  assert.ok(!/Opening period from/.test(src), 'band title is a range, not "from"');
  const ranges = src.match(/' – '/g) || [];
  eq(ranges.length, 1, 'one place joins a range');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
