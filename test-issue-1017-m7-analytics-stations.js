#!/usr/bin/env node
/* #1017 M7 — the Analytics Hardware and Power cut tabs: unit tests for the
 * view models in public/analytics-stations.js, the real production file
 * loaded into a vm context (no copies of the code under test).
 *
 * Covers: the group and class order, labels and CSS variables (no hard-coded
 * colours), bar segments (zero counts left out, widths summing to 100), the
 * role order and labels, claims and observers labelled apart, device rows,
 * the power list (units, missing values, node links, truncation note),
 * malformed answers, and the tab keys the deep links use. */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC_PATH = path.join(__dirname, 'public', 'analytics-stations.js');
// The Power list formats Wh and W with AntennaClaims.fmtAmount (the station
// card's one copy), so the real antenna-claims.js and what it loads with go
// in first, as index.html orders them.
const SRC = fs.readFileSync(SRC_PATH, 'utf8');
const FILES = ['antenna-height.js', 'admin-key.js', 'hardware.js', 'station-photos.js', 'antenna-claims.js']
  .map((f) => path.join(__dirname, 'public', f)).concat([SRC_PATH]);

function load() {
  const ctx = { console, Promise, Math, JSON, Object, Array, String, Number, Date, isFinite, encodeURIComponent, URLSearchParams };
  ctx.window = ctx;
  ctx.setTimeout = setTimeout;
  ctx.clearTimeout = clearTimeout;
  vm.createContext(ctx);
  for (const f of FILES) vm.runInContext(fs.readFileSync(f, 'utf8'), ctx, { filename: f });
  return ctx.AnalyticsStations;
}
const AS = load();
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
function eq(a, b, m) { const x = JSON.stringify(a), y = JSON.stringify(b); assert.ok(x === y, (m ? m + ': ' : '') + x + ' !== ' + y); }

const CLAIMS = {
  total: 7,
  byRole: [
    { role: 'repeater', esp: 2, nrf: 2, other: 1, unknown: 0, total: 5 },
    { role: 'room', esp: 0, nrf: 0, other: 1, unknown: 0, total: 1 },
    { role: 'companion', esp: 0, nrf: 0, other: 0, unknown: 1, total: 1 },
  ],
  devices: [
    { key: 'heltec-v3', name: 'Heltec v3', group: 'esp', count: 2 },
    { key: 'rak-4631', name: 'RAK WisBlock / WisMesh (RAK 4631)', group: 'nrf', count: 2 },
    { key: 'other', name: 'Other / not listed', group: 'other', count: 1 },
  ],
};
const POWER = {
  totals: { independent: 2, ridesThrough: 1, batteryOnly: 1, daylightOnly: 1, goesDown: 1, unknown: 1 },
  byRole: [{ role: 'repeater', independent: 2, ridesThrough: 1, batteryOnly: 0, daylightOnly: 0, goesDown: 1, unknown: 1 }],
  total: 7,
  stations: [
    { pubkey: 'aa', name: 'Roof A', role: 'repeater', class: 'independent', batteryWh: 33.3, solarW: 20 },
    { pubkey: 'bb', name: 'Hill B', role: 'repeater', class: 'rides-through', batteryWh: 50 },
    { pubkey: 'c"<x>', name: '', role: 'room', class: 'goes-down' },
  ],
  truncated: false,
};

test('the tabs are hardware and power', () => {
  eq(AS.TABS, ['hardware', 'power']);
});

test('groups: ESP32, nRF52, Other, then the unknown bucket, each on its own CSS variable', () => {
  eq(AS.GROUPS.map((g) => [g.key, g.cssVar]), [['esp', '--hw-esp'], ['nrf', '--hw-nrf'], ['other', '--hw-other'], ['unknown', '--hw-unknown']]);
  eq(AS.GROUPS.slice(0, 3).map((g) => g.label), ['ESP32', 'nRF52', 'Other']);
});

test('classes: best first, each with a hint and its own CSS variable', () => {
  eq(AS.CLASSES.map((c) => [c.key, c.field, c.cssVar]), [
    ['independent', 'independent', '--power-independent'],
    ['rides-through', 'ridesThrough', '--power-rides-through'],
    ['battery-only', 'batteryOnly', '--power-battery-only'],
    ['daylight-only', 'daylightOnly', '--power-daylight-only'],
    ['goes-down', 'goesDown', '--power-goes-down'],
    ['unknown', 'unknown', '--power-unknown'],
  ]);
  AS.CLASSES.forEach((c) => assert.ok(c.label && c.hint, c.key + ' lacks a label or hint'));
});

test('segments leave zero counts out and their widths sum to 100', () => {
  const s = AS.segments({ esp: 2, nrf: 2, other: 1, unknown: 0 }, AS.GROUPS);
  eq(s.map((x) => x.key), ['esp', 'nrf', 'other']);
  eq(s.map((x) => x.count), [2, 2, 1]);
  eq(s.map((x) => x.pct), [40, 40, 20]);
  eq(AS.segments({}, AS.GROUPS), []);
  eq(AS.segments({ esp: -1, nrf: 'x', other: NaN }, AS.GROUPS), [], 'bad counts');
});

test('the claims view: roles in order with labels, the counts line, devices with their group colour', () => {
  const v = AS.hardwareView(CLAIMS, 'claims');
  assert.strictEqual(v.total, 7);
  assert.strictEqual(v.empty, false);
  eq(v.roles.map((r) => [r.label, r.total]), [['Repeaters', 5], ['Room servers', 1], ['Companions', 1]]);
  assert.strictEqual(v.roles[0].text, 'ESP32 2 · nRF52 2 · Other 1');
  assert.strictEqual(v.roles[2].text, 'Not given 1');
  eq(v.devices.map((d) => [d.name, d.groupLabel, d.cssVar, d.count]), [
    ['Heltec v3', 'ESP32', '--hw-esp', 2],
    ['RAK WisBlock / WisMesh (RAK 4631)', 'nRF52', '--hw-nrf', 2],
    ['Other / not listed', 'Other', '--hw-other', 1],
  ]);
});

test('the observers view names its unknown bucket differently from claims', () => {
  const v = AS.hardwareView({ total: 1, byRole: [{ role: 'unknown', esp: 0, nrf: 0, other: 0, unknown: 1, total: 1 }], devices: [] }, 'observers');
  assert.strictEqual(v.roles[0].label, 'Not a known node');
  assert.strictEqual(v.roles[0].text, 'Model not in the list 1');
  assert.notStrictEqual(AS.sourceInfo('claims').title, AS.sourceInfo('observers').title);
});

test('an empty or malformed source is empty, never a throw', () => {
  [null, undefined, {}, { total: 'x' }, { total: 0, byRole: null, devices: 5 }].forEach((src) => {
    const v = AS.hardwareView(src, 'claims');
    assert.strictEqual(v.empty, true, JSON.stringify(src));
    eq(v.roles, []);
    eq(v.devices, []);
  });
});

test('the power view: totals in class order, roles, and the list with units, dashes and node links', () => {
  const v = AS.powerView(POWER);
  assert.strictEqual(v.total, 7);
  eq(v.totals.map((t) => [t.key, t.count]), [['independent', 2], ['rides-through', 1], ['battery-only', 1], ['daylight-only', 1], ['goes-down', 1], ['unknown', 1]]);
  eq(v.bar.map((s) => s.key), ['independent', 'rides-through', 'battery-only', 'daylight-only', 'goes-down', 'unknown']);
  eq(v.roles.map((r) => [r.label, r.total, r.segs.length]), [['Repeaters', 5, 4]]);
  eq(v.stations[0], { name: 'Roof A', href: '#/nodes/aa', roleLabel: 'Repeater', classKey: 'independent', classLabel: 'Independent', cssVar: '--power-independent', battery: '33.3 Wh', solar: '20 W' });
  // rc4 QA F12: the same rule as the station card: no trailing ".0".
  eq(AS.powerView({ total: 1, totals: { independent: 1 }, stations: [{ pubkey: 'dd', name: 'Big', role: 'repeater', class: 'independent', batteryWh: 3300, solarW: 48.2 }] }).stations.map((x) => [x.battery, x.solar]), [['3300 Wh', '48.2 W']]);
  assert.strictEqual(v.stations[1].solar, '—');
  assert.strictEqual(v.stations[2].name, 'c"<x>'.slice(0, 8), 'a nameless node shows its key');
  assert.strictEqual(v.stations[2].href, '#/nodes/' + encodeURIComponent('c"<x>'));
  assert.strictEqual(v.truncatedNote, '');
});

test('the power view notes a capped list', () => {
  const v = AS.powerView(Object.assign({}, POWER, { total: 1500, truncated: true }));
  assert.strictEqual(v.truncatedNote, 'Showing the first 3 of 1500 stations.');
});

test('the power list leaves out bad values and unknown classes fall back to Unknown', () => {
  const v = AS.powerView({ totals: {}, byRole: [], total: 1, stations: [{ pubkey: 'dd', name: 'D', role: 'x', class: 'nope', batteryWh: 'big', solarW: -3 }] });
  eq([v.stations[0].classKey, v.stations[0].battery, v.stations[0].solar, v.stations[0].roleLabel], ['unknown', '—', '—', 'x']);
  const empty = AS.powerView(null);
  assert.strictEqual(empty.empty, true);
  eq(empty.stations, []);
});

test('the module sets no colour of its own: every colour is a CSS variable', () => {
  assert.ok(!/['"]#[0-9a-fA-F]{3,8}['"]/.test(SRC), 'a hex colour in the module');
  assert.ok(!/rgba?\(/.test(SRC), 'an rgb() colour in the module');
  assert.ok(!/innerHTML\s*=\s*[^'"]/.test(SRC.replace(/innerHTML = ''/g, '')), 'innerHTML built from data');
});

let failed = 0;
for (const t of tests) {
  try { t.fn(); console.log('  ✅ ' + t.name); }
  catch (e) { failed++; console.log('  ❌ ' + t.name + ': ' + e.message); }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
