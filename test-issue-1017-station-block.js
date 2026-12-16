#!/usr/bin/env node
/* #1017 — the public Station block on the node page shows every approved
 * public station value (M1-M3 fields): unit tests for the formatting in
 * public/antenna-claims.js, the real production file loaded into a vm
 * context (no copies of the code under test).
 *
 * Covers: units and wording, the compass point from degrees, missing values
 * omitted (no empty rows), rounding to the 0.1 grid without "-0.0", values
 * of the wrong type left out, the EIRP sum, owner-only fields never shown,
 * and the admin row unchanged (no duplicated M3 values). */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC_PATH = path.join(__dirname, 'public', 'antenna-claims.js');
const HEIGHT_SRC_PATH = path.join(__dirname, 'public', 'antenna-height.js');
const ADMIN_KEY_PATH = path.join(__dirname, 'public', 'admin-key.js');
const HARDWARE_SRC_PATH = path.join(__dirname, 'public', 'hardware.js');
const HW_ENTRIES = JSON.parse(fs.readFileSync(path.join(__dirname, 'internal', 'channelregistry', 'hardware', 'catalogue.json'), 'utf8')).entries;

function load() {
  const ctx = { console, Promise, Math, JSON, Object, Array, String, Number, encodeURIComponent, URLSearchParams };
  ctx.window = ctx;
  ctx.setTimeout = setTimeout;
  ctx.clearTimeout = clearTimeout;
  vm.createContext(ctx);
  for (const p of [HEIGHT_SRC_PATH, ADMIN_KEY_PATH, HARDWARE_SRC_PATH, SRC_PATH]) {
    vm.runInContext(fs.readFileSync(p, 'utf8'), ctx, { filename: p });
  }
  return ctx.AntennaClaims;
}

const AC = load();
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
// Values from the vm context are from another realm: compare as JSON.
function eq(a, b, m) { const x = JSON.stringify(a), y = JSON.stringify(b); assert.ok(x === y, (m ? m + ": " : "") + x + " !== " + y); }
const rows = (details, entries) => {
  const v = AC.stationView({ details, approvedAt: 1700000000000 }, entries);
  return v ? v.rows : null;
};

// Every approved public value, in display order.
const FULL = {
  hardware: 'heltec-v3', antennaType: 'yagi', gainDbi: 9, azimuthDeg: 135, beamwidthDeg: 40,
  txPowerDbm: 27.5, cableLossDb: 1.5, power: ['solar', 'battery'], batteryWh: 33.3, solarW: 20,
  installation: 'mast', contactPublic: 'OZ1ABC'
};

test('every approved public value has a row, in order, with units', () => {
  eq(rows(FULL, HW_ENTRIES), [
    ['Hardware', 'Heltec v3 · ESP32-S3 · SX1262'],
    ['Antenna', 'Yagi'],
    ['Gain', '9.0 dBi'],
    ['Direction', '135° (SE) · 40° beam'],
    ['Radio', '27.5 dBm at the antenna port · cable loss 1.5 dB · ≈ 35.0 dBm EIRP'],
    ['Power', 'Solar + Battery · 33.3 Wh battery · 20 W solar panel'],
    ['Installation', 'Mast'],
    ['Owner contact', 'OZ1ABC']
  ]);
});

test('compassPoint: eight points, the boundaries, wrap-around and bad input', () => {
  const C = AC.compassPoint;
  const cases = { 0: 'N', 22: 'N', 23: 'NE', 45: 'NE', 67: 'NE', 68: 'E', 90: 'E', 135: 'SE', 180: 'S',
    225: 'SW', 270: 'W', 315: 'NW', 337: 'NW', 338: 'N', 359: 'N' };
  for (const k of Object.keys(cases)) assert.strictEqual(C(Number(k)), cases[k], k + '°');
  for (const bad of [-1, 360, 12.5, NaN, Infinity, null, undefined, '90']) assert.strictEqual(C(bad), '', String(bad));
});

test('direction: due north is a value; no beam without a direction; a bad direction no row', () => {
  eq(rows({ antennaType: 'panel', azimuthDeg: 0 }), [['Antenna', 'Panel'], ['Direction', '0° (N)']]);
  eq(rows({ antennaType: 'yagi', azimuthDeg: 270, beamwidthDeg: 60 }), [['Antenna', 'Yagi'], ['Direction', '270° (W) · 60° beam']]);
  eq(rows({ antennaType: 'yagi', beamwidthDeg: 60 }), [['Antenna', 'Yagi']], 'a beam alone says nothing');
  eq(rows({ antennaType: 'yagi', azimuthDeg: 360, beamwidthDeg: 60 }), [['Antenna', 'Yagi']]);
  eq(rows({ antennaType: 'yagi', azimuthDeg: '135' }), [['Antenna', 'Yagi']], 'a string is not a value');
  eq(rows({ antennaType: 'yagi', azimuthDeg: 90, beamwidthDeg: 'wide' }), [['Antenna', 'Yagi'], ['Direction', '90° (E)']]);
});

test('radio: each part only when given; EIRP only with TX power, gain taken as 0 dBi and said so', () => {
  eq(rows({ txPowerDbm: 22 }), [['Radio', '22.0 dBm at the antenna port · ≈ 22.0 dBm EIRP (0 dBi antenna assumed)']]);
  eq(rows({ cableLossDb: 1.5 }), [['Radio', 'cable loss 1.5 dB']], 'no EIRP without TX power');
  eq(rows({ cableLossDb: 0 }), [['Radio', 'cable loss 0.0 dB']], 'no cable loss is a value');
  eq(rows({ gainDbi: 5.8, txPowerDbm: 20, cableLossDb: 0 }), [['Gain', '5.8 dBi'], ['Radio', '20.0 dBm at the antenna port · cable loss 0.0 dB · ≈ 25.8 dBm EIRP']]);
  eq(rows({ gainDbi: -2, txPowerDbm: -9 }), [['Gain', '-2.0 dBi'], ['Radio', '-9.0 dBm at the antenna port · ≈ -11.0 dBm EIRP']]);
});

test('rounding: one decimal, float noise rounded, never "-0.0"', () => {
  eq(rows({ txPowerDbm: 27.549999999 }), [['Radio', '27.5 dBm at the antenna port · ≈ 27.5 dBm EIRP (0 dBi antenna assumed)']]);
  // 27.3 - 1.1 + 5.8 is 31.999999999999996 in floating point.
  eq(rows({ gainDbi: 5.8, txPowerDbm: 27.3, cableLossDb: 1.1 })[1], ['Radio', '27.3 dBm at the antenna port · cable loss 1.1 dB · ≈ 32.0 dBm EIRP']);
  eq(rows({ txPowerDbm: -0.04 }), [['Radio', '0.0 dBm at the antenna port · ≈ 0.0 dBm EIRP (0 dBi antenna assumed)']]);
  eq(rows({ power: ['battery'], batteryWh: 1234.56 }), [['Power', 'Battery · 1234.6 Wh battery']]);
});

test('power: battery and panel sizes join the sources; each only when given', () => {
  eq(rows({ power: ['mains'] }), [['Power', 'Mains']]);
  eq(rows({ power: ['mains', 'battery'], batteryWh: 100 }), [['Power', 'Mains + Battery · 100 Wh battery']]);
  eq(rows({ power: ['solar'], solarW: 0.5 }), [['Power', 'Solar · 0.5 W solar panel']]);
  eq(rows({ batteryWh: 33.3 }), [['Power', '33.3 Wh battery']], 'a size without the source list still shows');
  eq(rows({ power: ['solar'], solarW: '20' }), [['Power', 'Solar']], 'a string is not a value');
});

// rc4 QA F12: "3300.0 Wh battery" read as a false precision. Energy and
// power are whole numbers when whole; a tenth stays.
test('power sizes: no trailing ".0"; a tenth kept; float noise rounded; never "-0"', () => {
  eq(rows({ power: ['mains', 'battery'], batteryWh: 3300 }), [['Power', 'Mains + Battery · 3300 Wh battery']]);
  eq(rows({ batteryWh: 48.2, solarW: 48 }), [['Power', '48.2 Wh battery · 48 W solar panel']]);
  eq(rows({ batteryWh: 99.96, solarW: 0.1 }), [['Power', '100 Wh battery · 0.1 W solar panel']]);
  eq(rows({ solarW: 20.04 }), [['Power', '20 W solar panel']]);
  eq(rows({ batteryWh: -0.04 }), [['Power', '0 Wh battery']]);
});

test('missing or broken values give no row and no empty text', () => {
  eq(rows({ txPowerDbm: null, cableLossDb: undefined, azimuthDeg: NaN, batteryWh: Infinity, solarW: -Infinity, antennaType: 'omni' }), [['Antenna', 'Omni']]);
  assert.strictEqual(rows({ txPowerDbm: '22', azimuthDeg: null }), null, 'nothing to show is no block');
  for (const r of rows(FULL, HW_ENTRIES)) assert.ok(r[1] && !/undefined|null|NaN|\(\)/.test(r[1]), JSON.stringify(r));
});

test('stale, missing or null answers show nothing, whatever fields they carry', () => {
  assert.strictEqual(AC.stationView({ details: FULL, stale: true, approvedAt: 1 }, HW_ENTRIES), null);
  assert.strictEqual(AC.stationView({ details: null }), null);
  assert.strictEqual(AC.stationView(null), null);
});

test('owner-only fields never show, even if an answer leaked them', () => {
  const leaked = Object.assign({}, FULL, { contactAdmin: 'ZZADMIN9', status: 'pending', proofHash: 'ZZPROOF' });
  const text = JSON.stringify(AC.stationView({ details: leaked, approvedAt: 1 }, HW_ENTRIES));
  assert.ok(!/ZZADMIN9|ZZPROOF|pending/.test(text), text);
});

test('the admin row is unchanged: the M3 values listed once, no Direction or Radio label', () => {
  const p = AC.adminParts({ status: 'approved', detailsOp: 'set', detailsInForce: true, details: FULL }, HW_ENTRIES);
  const t = p.lines[0].text;
  assert.strictEqual((t.match(/33\.3 Wh/g) || []).length, 1, t);
  assert.strictEqual((t.match(/27\.5 dBm/g) || []).length, 1, t);
  assert.ok(/^Yagi · 9\.0 dBi · Solar \+ Battery · Mast · TX 27\.5 dBm/.test(t), t);
});

let passed = 0;
for (const { name, fn } of tests) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { console.error('  ✗ ' + name + '\n    ' + (e && e.message)); }
}
console.log('\n' + passed + '/' + tests.length + ' passed');
if (passed !== tests.length) process.exit(1);
