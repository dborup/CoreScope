#!/usr/bin/env node
/* #1017 M2 — unit tests for public/hardware.js, the real production file
 * loaded into a vm context. The entries are the real embedded catalogue
 * (internal/channelregistry/hardware/catalogue.json, what GET /api/hardware
 * serves) plus synthetic retired and unknown-group entries. The picker and
 * the node page in a browser are in test-issue-1017-m2-e2e.js. */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC_PATH = path.join(__dirname, 'public', 'hardware.js');
const CATALOGUE = JSON.parse(fs.readFileSync(path.join(__dirname, 'internal', 'channelregistry', 'hardware', 'catalogue.json'), 'utf8'));
const ENTRIES = CATALOGUE.entries;

function load(fetchImpl) {
  const ctx = { console, Promise, Math, JSON, Object, Array, String, Number };
  ctx.window = ctx;
  if (fetchImpl) ctx.fetch = fetchImpl;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(SRC_PATH, 'utf8'), ctx, { filename: SRC_PATH });
  return ctx.MCHardware;
}

const HW = load();
let passed = 0;
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
// Values from the vm context are from another realm: compare as JSON.
function eq(a, b, m) { assert.strictEqual(JSON.stringify(a), JSON.stringify(b), m); }
const byKey = (k) => ENTRIES.find((e) => e.key === k);
const keys = (list) => list.map((e) => e.key);

const RETIRED = { key: 'old-board', name: 'Old Board', maker: 'Acme', group: 'esp', mcu: 'esp32', radio: 'SX1276', repeaterCapable: true, retired: true };
const FUTURE = { key: 'stm-board', name: 'STM Board', maker: 'Acme', group: 'stm', mcu: 'stm32wl', radio: 'SX1262', repeaterCapable: true };

// ── label ─────────────────────────────────────────────────────────────────
test('label: name · MCU · radio, with the display MCU names', () => {
  assert.strictEqual(HW.label(byKey('heltec-v3')), 'Heltec v3 · ESP32-S3 · SX1262');
  assert.strictEqual(HW.label(byKey('seeed-sensecap-t1000e')), 'Seeed Studio SenseCAP T1000-E · nRF52840 · LR1110');
  assert.strictEqual(HW.label(byKey('heltec-v2')), 'Heltec v2 · ESP32 · SX1276');
  assert.strictEqual(HW.label(byKey('seeed-xiao-c3')), 'Seeed Studio Xiao C3 · ESP32-C3 · SX1262');
  assert.strictEqual(HW.label(byKey('rpi-pico-w-rp2350')), 'RPI Pico W (rp2350) + WaveShare SX1262 · RP2350 · SX1262');
});

test('label: a missing MCU falls back to the group family, a missing radio is left out', () => {
  assert.strictEqual(HW.label({ key: 'a', name: 'A', group: 'esp' }), 'A · ESP32');
  assert.strictEqual(HW.label({ key: 'b', name: 'B', group: 'nrf', radio: 'LR1110' }), 'B · nRF52 · LR1110');
  // An MCU this file has no display name for is shown as given, never dropped.
  assert.strictEqual(HW.label(FUTURE), 'STM Board · stm32wl · SX1262');
  assert.strictEqual(HW.label({ key: 'c', name: 'C', group: 'other' }), 'C');
});

test('label: other is "Other", with the reviewed free-text model after it', () => {
  assert.strictEqual(HW.label(byKey('other')), 'Other');
  assert.strictEqual(HW.label(byKey('other'), 'Heltec CT62'), 'Other · Heltec CT62');
  assert.strictEqual(HW.label(byKey('other'), ''), 'Other');
  // A model belongs to `other` only.
  assert.strictEqual(HW.label(byKey('heltec-v3'), 'X'), 'Heltec v3 · ESP32-S3 · SX1262');
});

test('label: nothing for no entry; a retired entry still has its label', () => {
  assert.strictEqual(HW.label(null), '');
  assert.strictEqual(HW.label(undefined), '');
  assert.strictEqual(HW.label(RETIRED), 'Old Board · ESP32 · SX1276');
});

test('mcuLabel covers every MCU of the catalogue', () => {
  const mcus = Array.from(new Set(ENTRIES.map((e) => e.mcu).filter(Boolean)));
  eq(mcus.sort().map(HW.mcuLabel), ['ESP32', 'ESP32-C3', 'ESP32-S3', 'nRF52840', 'RP2040', 'RP2350']);
  assert.strictEqual(HW.mcuLabel(''), '');
  assert.strictEqual(HW.mcuLabel(undefined), '');
});

// ── find ──────────────────────────────────────────────────────────────────
test('find: an entry by key, null for an unknown key or no list', () => {
  assert.strictEqual(HW.find(ENTRIES, 'heltec-v4').name, 'Heltec v4');
  assert.strictEqual(HW.find(ENTRIES, 'no-such-board'), null);
  assert.strictEqual(HW.find(ENTRIES, ''), null);
  assert.strictEqual(HW.find(null, 'heltec-v4'), null);
  assert.strictEqual(HW.find([RETIRED], 'old-board').key, 'old-board');
});

// ── pickable ──────────────────────────────────────────────────────────────
test('pickable: the 60 repeater-capable devices plus other, at most 61 options', () => {
  const p = HW.pickable(ENTRIES);
  assert.strictEqual(p.length, 61);
  assert.ok(p.every((e) => e.repeaterCapable && !e.retired), 'a non-repeater or retired entry offered');
  assert.ok(keys(p).indexOf('other') >= 0, 'other missing');
  assert.ok(keys(p).indexOf('lilygo-t-deck-pro') < 0, 'a GUI-only device offered');
});

test('pickable: a retired entry is not offered, unless it is the current value', () => {
  const list = ENTRIES.concat([RETIRED]);
  assert.ok(keys(HW.pickable(list)).indexOf('old-board') < 0, 'a retired entry offered');
  assert.ok(keys(HW.pickable(list, 'old-board')).indexOf('old-board') >= 0, 'the current retired value dropped');
  assert.strictEqual(HW.pickable(list, 'old-board').length, 62);
  // An unknown current key adds nothing.
  assert.strictEqual(HW.pickable(list, 'no-such-board').length, 61);
  eq(HW.pickable(null), []);
});

// ── filter ────────────────────────────────────────────────────────────────
test('filter: an empty query keeps everything, in order', () => {
  const p = HW.pickable(ENTRIES);
  eq(keys(HW.filter(p, '')), keys(p));
  eq(keys(HW.filter(p, '   ')), keys(p));
  eq(keys(HW.filter(p, null)), keys(p));
});

test('filter: name, maker, MCU (as shown and as stored), radio and aliases, case-folded', () => {
  const p = HW.pickable(ENTRIES);
  assert.ok(keys(HW.filter(p, 'T114')).indexOf('heltec-t114') >= 0, 'by name');
  assert.ok(HW.filter(p, 'elecrow').filter((e) => e.key !== 'other').every((e) => e.maker === 'Elecrow'), 'by maker');
  assert.strictEqual(HW.filter(p, 'ELECROW').length, HW.filter(p, 'elecrow').length, 'case');
  eq(keys(HW.filter(p, 'lr2021')), ['seeed-sensecap-meshtracker-x1', 'other'], 'by radio');
  assert.ok(HW.filter(p, 'esp32-c3').some((e) => e.key === 'seeed-xiao-c3'), 'by stored MCU');
  assert.ok(HW.filter(p, 'nRF52840').filter((e) => e.key !== 'other').every((e) => e.group === 'nrf'), 'by shown MCU');
  // "Heltec V4.3 OLED" is an alias only (the name is "Heltec v4").
  eq(keys(HW.filter(p, 'v4.3 oled')), ['heltec-v4', 'other'], 'by alias');
});

test('filter: every word must match, in any order, spaces collapsed', () => {
  const p = HW.pickable(ENTRIES);
  const got = keys(HW.filter(p, '  heltec   s3 lr1110 '));
  eq(got, ['other'], 'no Heltec has an LR1110');
  const s3 = HW.filter(p, 's3 heltec');
  assert.ok(s3.length > 2 && s3.filter((e) => e.key !== 'other').every((e) => e.maker === 'Heltec' && e.mcu === 'esp32-s3'), keys(s3).join());
});

test('filter: other always stays, so a search that finds nothing still offers it', () => {
  const p = HW.pickable(ENTRIES);
  eq(keys(HW.filter(p, 'zzzz-nothing')), ['other']);
  eq(keys(HW.filter([byKey('heltec-v3')], 'zzzz')), []);
});

// ── groups ────────────────────────────────────────────────────────────────
test('groups: ESP32, nRF52, Other MCU, then Other / not listed, in that order', () => {
  const g = HW.groups(HW.pickable(ENTRIES));
  eq(g.map((x) => [x.key, x.label, x.entries.length]),
    [['esp', 'ESP32', 28], ['nrf', 'nRF52', 30], ['other', 'Other MCU', 2], ['unlisted', 'Other / not listed', 1]]);
  eq(keys(g[3].entries), ['other']);
  eq(keys(g[2].entries), ['rpi-pico-w-rp2040', 'rpi-pico-w-rp2350']);
});

test('groups: empty groups are left out; catalogue order is kept inside a group', () => {
  const g = HW.groups(HW.filter(HW.pickable(ENTRIES), 'heltec t1'));
  eq(g.map((x) => x.key), ['nrf', 'unlisted']);
  const esp = HW.groups(HW.pickable(ENTRIES))[0].entries;
  eq(keys(esp), keys(ENTRIES.filter((e) => e.group === 'esp' && e.repeaterCapable)));
  eq(HW.groups([]), []);
  eq(HW.groups(null), []);
});

test('groups: an unknown group goes under Other MCU, a retired current value under its group', () => {
  const g = HW.groups([FUTURE, RETIRED, byKey('other')]);
  eq(g.map((x) => [x.key, keys(x.entries)]), [['esp', ['old-board']], ['other', ['stm-board']], ['unlisted', ['other']]]);
});

test('optionLabel: the picker reads "Other / not listed" for other, the label otherwise', () => {
  assert.strictEqual(HW.optionLabel(byKey('other')), 'Other / not listed');
  assert.strictEqual(HW.optionLabel(byKey('heltec-v3')), 'Heltec v3 · ESP32-S3 · SX1262');
});

// ── load ──────────────────────────────────────────────────────────────────
test('load: one GET /api/hardware per page, shared; a failure is retried next time and resolves null', async () => {
  const calls = [];
  let fail = true;
  const H = load((url, opts) => {
    calls.push([url, opts && opts.method]);
    if (fail) return Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) });
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(CATALOGUE) });
  });
  assert.strictEqual(await H.load(), null, 'a 500 must resolve null');
  fail = false;
  const [a, b] = await Promise.all([H.load(), H.load()]);
  assert.strictEqual(a.length, ENTRIES.length);
  assert.strictEqual(a, b, 'two callers must share one answer');
  await H.load();
  eq(calls.map((c) => c[0]), ['/api/hardware', '/api/hardware']);
  // A body without entries is no catalogue.
  const H2 = load(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ version: 'x' }) }));
  assert.strictEqual(await H2.load(), null);
  // No fetch at all (an old browser, a vm): null, never a throw.
  assert.strictEqual(await load().load(), null);
});

(async () => {
  for (const t of tests) {
    try { await t.fn(); passed++; console.log('  ✓ ' + t.name); }
    catch (e) { console.error('  ✗ ' + t.name + '\n    ' + (e && e.stack || e)); process.exitCode = 1; }
  }
  console.log(`\nhardware.js: ${passed}/${tests.length} passed`);
})();
