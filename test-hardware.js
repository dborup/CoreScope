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

// #1851: the MeshPager X2 (GUI builds only, no firmware variant) shows like
// the Wio Tracker L2 Pro: name and the ESP32 family, findable by name and
// maker, and not offered by the claim picker.
test('#1851 MeshPager X2: label, search and picker like the other GUI-only devices', () => {
  const x2 = byKey('seeed-meshpager-x2');
  assert.ok(x2, 'seeed-meshpager-x2 missing from catalogue.json');
  assert.strictEqual(HW.label(x2), 'Seeed Studio MeshPager X2 · ESP32');
  assert.strictEqual(HW.label(x2), HW.label(byKey('seeed-wio-tracker-l2-pro')).replace('Wio Tracker L2 Pro', 'MeshPager X2'));
  assert.strictEqual(HW.find(ENTRIES, 'seeed-meshpager-x2').maker, 'Seeed Studio');
  eq(keys(HW.filter(ENTRIES, 'meshpager')), ['seeed-meshpager-x2', 'other']); // other always stays
  assert.ok(keys(HW.filter(ENTRIES, 'seeed x2')).indexOf('seeed-meshpager-x2') >= 0, 'not found by maker + name');
  assert.ok(keys(HW.pickable(ENTRIES)).indexOf('seeed-meshpager-x2') < 0, 'a GUI-only device offered');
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

// ── kits (#1302 M2) ───────────────────────────────────────────────────────
// The real catalogue carries the in-box battery and panel of the SenseCAP
// Solar Node P1 as kits (plan D2/D3 on #1300). M2 is data only: the helpers
// treat the P1 exactly as before, and nothing reads the kits yet (M3).
const P1 = 'seeed-sensecap-solar-p1';
test('kits: the P1 serves p1 (5 W, no battery) and p1-pro (48.2 Wh, 5 W); no other entry has kits', () => {
  const p1 = byKey(P1);
  assert.ok(p1 && Array.isArray(p1.kits), 'the P1 has no kits');
  eq(p1.kits.map((k) => k.id), ['p1', 'p1-pro']);
  const [panel, pro] = p1.kits;
  assert.strictEqual(panel.solarW, 5);
  assert.ok(!('batteryWh' in panel) && !('battery' in panel), 'the p1 kit names a battery: ' + JSON.stringify(panel));
  assert.strictEqual(pro.batteryWh, 48.2);
  assert.strictEqual(pro.solarW, 5);
  eq(pro.battery, { cells: 4, cellMah: 3350, cellV: 3.6, cellVAssumed: true,
    cellVSource: 'https://wiki.seeedstudio.com/get_started_with_meshtastic_solar_node/' });
  for (const k of p1.kits) assert.ok(/^https:\/\/[a-z0-9.-]+\//.test(k.source), k.id + ' source ' + k.source);
  eq(ENTRIES.filter((e) => e.kits).map((e) => e.key), [P1]);
  assert.ok(ENTRIES.filter((e) => e.key !== P1).every((e) => !('kits' in e)), 'an entry without kits serves a kits key');
});

test('kits: each batteryWh is cells × mAh × V ÷ 1000 on the 0.1 grid, within the form\'s 0.1–5000 Wh and 0.1–500 W', () => {
  for (const e of ENTRIES) {
    for (const k of e.kits || []) {
      if (k.battery) {
        const b = k.battery;
        assert.strictEqual(k.batteryWh, Math.round(b.cells * b.cellMah * b.cellV / 100) / 10, e.key + '/' + k.id);
        assert.ok(k.batteryWh >= 0.1 && k.batteryWh <= 5000, e.key + '/' + k.id + ' ' + k.batteryWh);
      }
      if (k.solarW != null) assert.ok(k.solarW >= 0.1 && k.solarW <= 500, e.key + '/' + k.id + ' ' + k.solarW);
    }
  }
});

test('kits: the P1 is labelled, offered, found and grouped exactly as without kits', () => {
  const p1 = byKey(P1);
  const bare = Object.assign({}, p1);
  delete bare.kits;
  assert.strictEqual(HW.label(p1), 'Seeed Studio SenseCAP Solar Node P1 · nRF52840 · SX1262');
  assert.strictEqual(HW.label(p1), HW.label(bare));
  assert.strictEqual(HW.optionLabel(p1), HW.optionLabel(bare));
  assert.ok(keys(HW.pickable(ENTRIES)).includes(P1), 'the P1 is not offered');
  eq(keys(HW.filter(ENTRIES, 'solar node p1')), [P1, 'other']);
  const nrf = HW.groups(HW.pickable(ENTRIES)).find((g) => g.key === 'nrf');
  assert.ok(keys(nrf.entries).includes(P1), 'the P1 left the nRF52 group');
});

// ── kits in the form (#1302 M3) ───────────────────────────────────────────
// kits(), kitNote() and searchKit() on the real catalogue: the claim form's
// Kit row, its note, and the search that lands on the P1 with the P1-Pro
// kit (plan D4/D6 on #1300).
test('kits(): the entry\'s kits, or [] for none, a bad value or no entry', () => {
  eq(HW.kits(byKey(P1)).map((k) => k.id), ['p1', 'p1-pro']);
  eq(HW.kits(byKey('heltec-v3')), []);
  eq(HW.kits(null), []);
  eq(HW.kits({ key: 'x', kits: 'p1' }), []);
  eq(HW.kits({ key: 'x', kits: [null, { name: 'no id' }, { id: 'ok', name: 'Ok' }] }).map((k) => k.id), ['ok']);
});

test('kitNote(): what the kit filled in, from its battery and panel, per field', () => {
  const [panel, pro] = byKey(P1).kits;
  assert.strictEqual(HW.kitNote(pro), 'Filled in from the P1-Pro spec (4 × 3350 mAh at 3.6 V, 5 W panel). Change it if you modified the node.');
  assert.strictEqual(HW.kitNote(pro, 'batteryWh'), 'Filled in from the P1-Pro spec (4 × 3350 mAh at 3.6 V). Change it if you modified the node.');
  assert.strictEqual(HW.kitNote(pro, 'solarW'), 'Filled in from the P1-Pro spec (5 W panel). Change it if you modified the node.');
  assert.strictEqual(HW.kitNote(panel), 'Filled in from the P1 spec (5 W panel). Change it if you modified the node.');
  assert.strictEqual(HW.kitNote(panel, 'solarW'), HW.kitNote(panel));
  assert.strictEqual(HW.kitNote(panel, 'batteryWh'), '');
  assert.strictEqual(HW.kitNote(null), '');
  assert.strictEqual(HW.kitNote({ id: 'x', name: 'X' }), '');
  // A kit name without a bracket is used whole.
  assert.strictEqual(HW.kitNote({ id: 'x', name: 'Solar Kit', solarW: 2.5 }), 'Filled in from the Solar Kit spec (2.5 W panel). Change it if you modified the node.');
});

test('kitSummary(): the values the kit filled in, for the fields named, as the inputs show them', () => {
  const [panel, pro] = byKey(P1).kits;
  assert.strictEqual(HW.kitSummary(pro, ['batteryWh', 'solarW']), 'Battery 48.2 Wh and solar panel 5.0 W filled in below from the P1-Pro spec.');
  assert.strictEqual(HW.kitSummary(pro, ['solarW']), 'Solar panel 5.0 W filled in below from the P1-Pro spec.');
  assert.strictEqual(HW.kitSummary(pro, ['batteryWh']), 'Battery 48.2 Wh filled in below from the P1-Pro spec.');
  // The P1 has no battery: nothing for it.
  assert.strictEqual(HW.kitSummary(panel, ['batteryWh']), '');
  assert.strictEqual(HW.kitSummary(panel, ['batteryWh', 'solarW']), 'Solar panel 5.0 W filled in below from the P1 spec.');
  assert.strictEqual(HW.kitSummary(pro, []), '');
  assert.strictEqual(HW.kitSummary(pro), '');
  assert.strictEqual(HW.kitSummary(null, ['solarW']), '');
  assert.strictEqual(HW.kitSummary({ id: 'kit-x', solarW: 2.5 }, ['solarW']), 'Solar panel 2.5 W filled in below from the kit-x spec.');
});

test('filter: the kit names are searched, so "p1-pro" and "P1 Pro" find the P1 only', () => {
  for (const q of ['p1-pro', 'P1-Pro', 'P1 Pro', 'p1 pro', 'sensecap p1-pro', '18650']) {
    eq(keys(HW.filter(ENTRIES, q)), [P1, 'other'], q);
  }
});

test('searchKit(): the kit a search names beyond the entry itself, or null', () => {
  const p1 = byKey(P1);
  for (const q of ['p1-pro', 'P1-Pro', 'P1 Pro', 'pro', 'sensecap 18650']) assert.strictEqual((HW.searchKit(p1, q) || {}).id, 'p1-pro', q);
  assert.strictEqual((HW.searchKit(p1, 'panel only') || {}).id, 'p1');
  // The entry's own words name no kit: both kits match, or none is needed.
  for (const q of ['', '  ', 'Solar Node P1', 'p1', 'sensecap', 'nrf52']) assert.strictEqual(HW.searchKit(p1, q), null, q);
  // A word the kit names do not have either: no kit.
  assert.strictEqual(HW.searchKit(p1, 'p1-pro heltec'), null);
  assert.strictEqual(HW.searchKit(byKey('heltec-v3'), 'p1-pro'), null);
  assert.strictEqual(HW.searchKit(null, 'p1-pro'), null);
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
