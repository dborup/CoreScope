#!/usr/bin/env node
/* #1306 M3 — the completeness meter and chips on the owner's station card:
 * unit tests on the real production files (public/station-completeness.js,
 * public/station-card.js, public/owner-badge.js, public/antenna-claims.js),
 * loaded into a vm context with the small fake DOM of the station card
 * tests (no copies of the code under test).
 *
 * Covers:
 *   - StationCompleteness.fromNodePage(station, antenna): the node page's
 *     reader of the /station and /antenna answers it already has, into the
 *     same flags fromSummary gives, for the ONE compute() (#1303 M5): each
 *     item missing in turn; mains, battery only, solar + battery; stale;
 *     nothing approved (held or pending); 6 of 6; no answer → no meter;
 *     values cast at the boundary;
 *   - one count: a station described by My Mesh's summary flags and by the
 *     node page's answers gives the same result;
 *   - StationCompleteness.meterEl: the meter's DOM, shared by My Mesh and
 *     the node page ("Station details 4 of 6", a progressbar, one chip per
 *     missing item that links to Edit at its field; none at 6 of 6); a
 *     plain click on a chip calls onChip and stays on the page, a modified
 *     click is left to the browser;
 *   - StationCard.renderCard: the meter sits under the card header; a
 *     visitor's card has none.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { fakeDom } = require('./tests/station-card-fake-dom');

const PUB = path.join(__dirname, 'public');
const FILES = ['antenna-height.js', 'admin-key.js', 'hardware.js', 'station-photos.js', 'antenna-claims.js', 'owner-badge.js',
  'station-card.js', 'station-completeness.js'].map((f) => path.join(PUB, f));

function load() {
  const ctx = { console, Promise, Math, JSON, Object, Array, String, Number, Date, isFinite, encodeURIComponent, URLSearchParams, document: fakeDom() };
  ctx.window = ctx;
  ctx.setTimeout = setTimeout;
  ctx.clearTimeout = clearTimeout;
  vm.createContext(ctx);
  for (const f of FILES) vm.runInContext(fs.readFileSync(f, 'utf8'), ctx, { filename: f });
  return ctx;
}

const W = load();
const C = W.StationCompleteness;
const SC = W.StationCard;
const OB = W.OwnerBadge;
const AC = W.AntennaClaims;
const doc = W.document;

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e && e.stack || e)); }
}
// Values from the vm context are from another realm: compare as JSON.
const eq = (a, b, m) => assert.strictEqual(JSON.stringify(a), JSON.stringify(b), m);
const find = (n, pred, out = []) => { if (pred(n)) out.push(n); (n.children || []).forEach((c) => find(c, pred, out)); return out; };
const byTestId = (n, id) => find(n, (x) => x.getAttribute && x.getAttribute('data-testid') === id);
const byClass = (n, c) => find(n, (x) => x.classList && x.classList.contains && x.className.split(' ').includes(c));

const PK = 'ab'.repeat(32);
const ALL = ['height', 'hardware', 'antenna', 'battery', 'solar', 'photo'];
const OWNER_H = { antennaM: 18.5, antennaSource: 'owner', assumed: false };
const FULL_DETAILS = { hardware: 'heltec-v3', antennaType: 'omni', gainDbi: 6, power: ['solar', 'battery'], batteryWh: 33.3, solarW: 20, installation: 'mast' };
const PHOTOS = [{ id: '0123456789abcdef', width: 640, height: 480 }];
const station = (d, o) => Object.assign({ details: d, approvedAt: Date.UTC(2026, 11, 13) }, d ? { photos: PHOTOS, coverPhotoId: PHOTOS[0].id } : {}, o || {});
const without = (d, keys) => { const x = Object.assign({}, d); keys.forEach((k) => { delete x[k]; }); return x; };
const count = (st, a) => C.compute(C.fromNodePage(st, a));

console.log('\n=== #1306 M3: the node page\'s completeness reader ===');

test('a full station with the owner height is 6 of 6, nothing missing, no meter', () => {
  const r = count(station(FULL_DETAILS), OWNER_H);
  eq(r, { done: 6, total: 6, missing: [], stale: false });
  assert.strictEqual(C.shown(r), false);
});

test('each item missing in turn costs exactly that item', () => {
  const cases = {
    height: [station(FULL_DETAILS), { antennaM: 10, antennaSource: 'role-default', assumed: true }],
    hardware: [station(without(FULL_DETAILS, ['hardware'])), OWNER_H],
    antenna: [station(without(FULL_DETAILS, ['antennaType', 'gainDbi'])), OWNER_H],
    battery: [station(without(FULL_DETAILS, ['batteryWh'])), OWNER_H],
    solar: [station(without(FULL_DETAILS, ['solarW'])), OWNER_H],
    photo: [station(FULL_DETAILS, { photos: [], coverPhotoId: undefined }), OWNER_H],
  };
  ALL.forEach((k) => {
    const r = count(cases[k][0], cases[k][1]);
    eq([r.done, r.missing], [5, [k]], k);
    assert.strictEqual(C.shown(r), true, k);
  });
});

test('only the owner\'s height counts: an estimate, an operator height or a default is the site\'s', () => {
  ['dsm-estimate', 'operator-role', 'role-default', 'operator-node', 'request', ''].forEach((src) => {
    const r = count(station(FULL_DETAILS), { antennaM: 12, antennaSource: src, assumed: true });
    eq(r.missing, ['height'], src);
  });
});

test('mains only: no battery and no solar chip (decision 5)', () => {
  const r = count(station(Object.assign(without(FULL_DETAILS, ['batteryWh', 'solarW']), { power: ['mains'] }), { photos: [] }), OWNER_H);
  eq([r.done, r.missing], [5, ['photo']]);
});

test('battery only: no solar chip; the battery counts once its Wh is given', () => {
  const d = Object.assign(without(FULL_DETAILS, ['solarW', 'batteryWh']), { power: ['battery'] });
  eq(count(station(d), OWNER_H).missing, ['battery']);
  eq(count(station(Object.assign({}, d, { batteryWh: 12 })), OWNER_H).missing, []);
});

test('solar and battery named without values: both missing; no power named: both still to give', () => {
  eq(count(station(without(FULL_DETAILS, ['batteryWh', 'solarW'])), OWNER_H).missing, ['battery', 'solar']);
  eq(count(station(without(FULL_DETAILS, ['power', 'batteryWh', 'solarW'])), OWNER_H).missing, ['battery', 'solar']);
});

test('a stale station counts every item as missing, the owner height too', () => {
  const r = count({ details: null, stale: true }, OWNER_H);
  eq(r, { done: 0, total: 6, missing: ALL, stale: true });
});

test('nothing approved (a claim held for review or pending is not served): only the height can count', () => {
  eq(count({ details: null }, OWNER_H), { done: 1, total: 6, missing: ALL.slice(1), stale: false });
  eq(count({ details: null }, { antennaM: 10, antennaSource: 'role-default', assumed: true }).done, 0);
});

test('no answer gives no meter: /station off or refused, /antenna refused (503 terrain off) or junk', () => {
  [[null, OWNER_H], [station(FULL_DETAILS), null], [undefined, undefined], ['x', OWNER_H], [station(FULL_DETAILS), []], [[], OWNER_H]]
    .forEach(([s, a], i) => {
      assert.strictEqual(C.fromNodePage(s, a), null, 'case ' + i);
      assert.strictEqual(C.compute(C.fromNodePage(s, a)), null, 'case ' + i);
    });
});

test('values are cast at the boundary: only real values count', () => {
  const junk = { hardware: '', antennaType: 7, power: 'battery,solar', batteryWh: '33', solarW: NaN };
  const f = C.fromNodePage({ details: junk, photos: 'p', stale: 'true' }, { antennaSource: 'Owner' });
  eq([f.stale, f.height, f.hardware, f.antenna, f.power, f.powerSolar, f.powerBattery, f.batteryWh, f.solarW, f.photo],
    [false, false, false, false, false, false, false, false, false, false]);
  // A zero is a value: the server's *float64 is set.
  const z = C.fromNodePage({ details: { power: ['battery'], batteryWh: 0 } }, OWNER_H);
  assert.strictEqual(z.batteryWh, true);
});

console.log('\n=== #1306 M3: one count for My Mesh and the node page ===');

// The same station twice: as POST /api/my-mesh/summary's flags
// (MyMeshStation, cmd/server/my_mesh_summary.go myMeshStation) and as the
// node page's /station and /antenna answers.
const NONE = { stale: false, height: false, hardware: false, antenna: false, power: false, powerSolar: false, powerBattery: false,
  batteryWh: false, solarW: false, photo: false, publicContact: false };
const PAIRS = [
  ['full', Object.assign({}, NONE, { height: true, hardware: true, antenna: true, power: true, powerSolar: true, powerBattery: true, batteryWh: true, solarW: true, photo: true }),
    station(FULL_DETAILS), OWNER_H],
  ['4 of 6: battery Wh and photo missing', Object.assign({}, NONE, { height: true, hardware: true, antenna: true, power: true, powerSolar: true, powerBattery: true, solarW: true }),
    station(without(FULL_DETAILS, ['batteryWh']), { photos: [] }), OWNER_H],
  ['mains, no hardware', Object.assign({}, NONE, { height: true, antenna: true, power: true, photo: true }),
    station({ antennaType: 'omni', power: ['mains'] }), OWNER_H],
  ['battery only, no height', Object.assign({}, NONE, { antenna: true, power: true, powerBattery: true }),
    station({ antennaType: 'yagi', power: ['battery'] }, { photos: [] }), { antennaM: 10, antennaSource: 'role-default', assumed: true }],
  ['nothing approved, owner height', Object.assign({}, NONE, { height: true }), { details: null }, OWNER_H],
  ['stale', Object.assign({}, NONE, { stale: true }), { details: null, stale: true }, OWNER_H],
];

test('the summary flags and the node page answers of one station give the same count', () => {
  PAIRS.forEach(([name, sum, st, a]) => {
    eq(count(st, a), C.compute(C.fromSummary(sum)), name);
  });
});

console.log('\n=== #1306 M3: the meter\'s DOM (shared with My Mesh) ===');

test('meterEl: "Station details 4 of 6", a progressbar and one chip per missing item, linking to Edit at its field', () => {
  const r = { done: 4, total: 6, missing: ['battery', 'photo'], stale: false };
  const m = C.meterEl(doc, r, PK, { cls: 'sc-meter' });
  assert.strictEqual(m.getAttribute('data-testid'), 'sc-meter');
  assert.strictEqual(byClass(m, 'sc-meter-label')[0].textContent, 'Station details 4 of 6');
  assert.strictEqual(byClass(m, 'sc-meter-note').length, 0);
  const bar = byClass(m, 'sc-meter-bar')[0];
  eq([bar.getAttribute('role'), bar.getAttribute('aria-valuemin'), bar.getAttribute('aria-valuemax'), bar.getAttribute('aria-valuenow'), bar.getAttribute('aria-label')],
    ['progressbar', '0', '6', '4', 'Station details 4 of 6']);
  assert.strictEqual(byClass(m, 'sc-meter-fill')[0].style.width, '67%');
  const chips = byClass(m, 'sc-meter-chip');
  eq(chips.map((a) => [a.tagName, a.getAttribute('data-field'), a.textContent, a.getAttribute('href')]), [
    ['A', 'battery', 'Battery size', '#/nodes/' + PK + '?section=node-antenna&edit=1&field=battery'],
    ['A', 'photo', 'Photo', '#/nodes/' + PK + '?section=node-antenna&edit=1&field=photo'],
  ]);
  // Every chip link opens Edit at its own field.
  chips.forEach((a) => eq(SC.editParams(a.getAttribute('href')), { edit: true, field: a.getAttribute('data-field') }));
});

test('meterEl: My Mesh keeps its own classes and test id', () => {
  const m = C.meterEl(doc, { done: 3, total: 6, missing: ['height', 'hardware', 'photo'], stale: false }, PK, { cls: 'mnc-meter' });
  assert.strictEqual(m.getAttribute('data-testid'), 'mnc-meter');
  assert.strictEqual(m.className, 'mnc-meter');
  eq(byClass(m, 'mnc-meter-chip').map((a) => a.getAttribute('data-field')), ['height', 'hardware', 'photo']);
  assert.strictEqual(byClass(m, 'mnc-meter-label')[0].textContent, 'Station details 3 of 6');
});

test('meterEl: a stale station says why every item is missing', () => {
  const m = C.meterEl(doc, { done: 0, total: 6, missing: ALL, stale: true }, PK, { cls: 'sc-meter' });
  assert.strictEqual(byClass(m, 'sc-meter-note')[0].textContent, ' · the node has moved since they were given');
  assert.strictEqual(byClass(m, 'sc-meter-chip').length, 6);
  assert.strictEqual(byClass(m, 'sc-meter-fill')[0].style.width, '0%');
});

test('meterEl: no meter at 6 of 6 (decision 4) or without a count', () => {
  assert.strictEqual(C.meterEl(doc, { done: 6, total: 6, missing: [], stale: false }, PK, { cls: 'sc-meter' }), null);
  assert.strictEqual(C.meterEl(doc, null, PK, { cls: 'sc-meter' }), null);
});

test('meterEl: a plain click on a chip calls onChip and stays on the page; a modified click is the browser\'s', () => {
  const got = [];
  const m = C.meterEl(doc, { done: 5, total: 6, missing: ['battery'], stale: false }, PK, { cls: 'sc-meter', onChip: (k) => got.push(k) });
  const chip = byClass(m, 'sc-meter-chip')[0];
  const plain = chip.dispatch('click', { button: 0 });
  assert.strictEqual(plain.prevented, true);
  eq(got, ['battery']);
  [{ button: 0, ctrlKey: true }, { button: 0, metaKey: true }, { button: 0, shiftKey: true }, { button: 0, altKey: true }, { button: 1 }].forEach((ev) => {
    const res = chip.dispatch('click', ev);
    assert.strictEqual(res.prevented, false, JSON.stringify(ev));
  });
  eq(got, ['battery']);
  // Without onChip (My Mesh) a chip is a plain link.
  const mm = C.meterEl(doc, { done: 5, total: 6, missing: ['battery'], stale: false }, PK, { cls: 'mnc-meter' });
  assert.strictEqual(byClass(mm, 'mnc-meter-chip')[0].dispatch('click', { button: 0 }).prevented, false);
});

test('meterEl: a hostile key is encoded in the chip link, and no innerHTML is used (the fake DOM throws on it)', () => {
  const m = C.meterEl(doc, { done: 5, total: 6, missing: ['photo'], stale: false }, '"><img src=x onerror=alert(1)>', { cls: 'sc-meter' });
  const href = byClass(m, 'sc-meter-chip')[0].getAttribute('href');
  assert.ok(!/[<>"]/.test(href), href);
});

console.log('\n=== #1306 M3: the meter on the station card ===');

const VERIFIED = { public_key: PK, role: 'repeater', ownerTier: 'verified' };
const cardDeps = { stationView: AC.stationView, fmtAmount: AC.fmtAmount, coverPhoto: null, tier: OB.tier, caveat: OB.tooltip, dateText: null };

test('renderCard: the owner\'s meter sits right under the card header, before the rows', () => {
  const host = doc.createElement('div');
  const st = station(without(FULL_DETAILS, ['batteryWh']), { photos: [] });
  const m = SC.cardModel(st, OWNER_H, null, VERIFIED, cardDeps);
  const meter = C.meterEl(doc, count(st, OWNER_H), PK, { cls: 'sc-meter' });
  const card = SC.renderCard(host, m, { pubkey: PK, node: VERIFIED, badgeEl: OB.badgeEl, actions: doc.createElement('div'), meter });
  const kids = card.children.map((k) => k.getAttribute('data-testid') || k.className);
  assert.strictEqual(kids[0], 'sc-head');
  assert.strictEqual(kids[1], 'sc-meter');
  assert.ok(kids.indexOf('sc-rows') > 1, kids.join(','));
  eq(byClass(card, 'sc-meter-chip').map((a) => a.getAttribute('data-field')), ['battery', 'photo']);
});

test('renderCard: the empty owner card has the meter too; a visitor\'s card has none', () => {
  const host = doc.createElement('div');
  const meter = C.meterEl(doc, count({ details: null }, null) || { done: 0, total: 6, missing: ALL, stale: false }, PK, { cls: 'sc-meter' });
  const owner = SC.renderCard(host, SC.emptyModel(), { pubkey: PK, node: VERIFIED, actions: doc.createElement('div'), meter });
  assert.strictEqual(byTestId(owner, 'sc-meter').length, 1);
  assert.strictEqual(byTestId(owner, 'station-card-empty').length, 1);
  const visitor = SC.renderCard(doc.createElement('div'), SC.cardModel(station(FULL_DETAILS), OWNER_H, null, VERIFIED, cardDeps),
    { pubkey: PK, node: VERIFIED, badgeEl: OB.badgeEl });
  assert.strictEqual(byTestId(visitor, 'sc-meter').length, 0);
  // Only a card with a meter gets the meter's grid row (antenna-claims.css).
  assert.ok(owner.className.split(' ').includes('sc-has-meter'), owner.className);
  assert.ok(!visitor.className.split(' ').includes('sc-has-meter'), visitor.className);
});

test('the Edit button follows the count: filled below 6 of 6, quiet at 6 of 6 (decision 3)', () => {
  assert.strictEqual(SC.editButtonKind(count(station(FULL_DETAILS), OWNER_H)), 'quiet');
  assert.strictEqual(SC.editButtonKind(count(station(without(FULL_DETAILS, ['hardware'])), OWNER_H)), 'filled');
  // No count known (an /antenna that did not answer): filled, as in M2.
  assert.strictEqual(SC.editButtonKind(count(station(FULL_DETAILS), null)), 'filled');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
