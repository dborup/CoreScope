#!/usr/bin/env node
/* #789 M2b — unit tests for public/antenna-claims.js, the real production
 * file loaded into a vm context (no copies of the code under test). The
 * owner flow and the admin queue in a browser are in
 * test-antenna-claims-e2e.js. */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC_PATH = path.join(__dirname, 'public', 'antenna-claims.js');
const SRC = fs.readFileSync(SRC_PATH, 'utf8');
const HEIGHT_SRC_PATH = path.join(__dirname, 'public', 'antenna-height.js');
const ADMIN_KEY_PATH = path.join(__dirname, 'public', 'admin-key.js');
// #1017 M2: hardware.js loads before antenna-claims.js on the page.
const HARDWARE_SRC_PATH = path.join(__dirname, 'public', 'hardware.js');
// #1017 M6: station-photos.js loads before antenna-claims.js on the page.
const PHOTOS_SRC_PATH = path.join(__dirname, 'public', 'station-photos.js');
const HW_ENTRIES = JSON.parse(fs.readFileSync(path.join(__dirname, 'internal', 'channelregistry', 'hardware', 'catalogue.json'), 'utf8')).entries;

function load() {
  const ctx = { console, Promise, Math, JSON, Object, Array, String, Number, encodeURIComponent, URLSearchParams };
  ctx.window = ctx;
  ctx.setTimeout = setTimeout;
  ctx.clearTimeout = clearTimeout;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(HEIGHT_SRC_PATH, 'utf8'), ctx, { filename: HEIGHT_SRC_PATH });
  vm.runInContext(fs.readFileSync(ADMIN_KEY_PATH, 'utf8'), ctx, { filename: ADMIN_KEY_PATH });
  vm.runInContext(fs.readFileSync(HARDWARE_SRC_PATH, 'utf8'), ctx, { filename: HARDWARE_SRC_PATH });
  vm.runInContext(fs.readFileSync(PHOTOS_SRC_PATH, 'utf8'), ctx, { filename: PHOTOS_SRC_PATH });
  vm.runInContext(SRC, ctx, { filename: SRC_PATH });
  HWM = ctx.MCHardware;
  return ctx.AntennaClaims;
}

let HWM = null; // MCHardware of the last load()
const AC = load();
let passed = 0;
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
// Values from the vm context are from another realm: compare as JSON.
function eq(a, b, m) { assert.strictEqual(JSON.stringify(a), JSON.stringify(b), m); }

// ── Height: the server's 0–100 m, 0.1 m grid ─────────────────────────────
test('parseHeight accepts the server grid, with a decimal point or comma', () => {
  const ok = { '0': 0, '18.5': 18.5, '18,5': 18.5, ' 7 ': 7, '100': 100, '99.9': 99.9, '18.50': 18.5, '0.1': 0.1 };
  for (const [raw, want] of Object.entries(ok)) {
    const r = AC.parseHeight(raw);
    assert.strictEqual(r.error, undefined, raw + ': ' + r.error);
    assert.strictEqual(r.heightM, want, raw);
  }
});

test('parseHeight refuses what the server would refuse, never rounding it', () => {
  for (const raw of ['', '  ', 'abc', '-1', '100.1', '101', '18.55', '0.05', '1e2', '0x10', '18.', '.5', '1,000.5', null]) {
    const r = AC.parseHeight(raw);
    assert.ok(r.error, JSON.stringify(raw) + ' was accepted as ' + r.heightM);
    assert.strictEqual(r.heightM, undefined, JSON.stringify(raw));
  }
  assert.ok(/0\.1 m/.test(AC.parseHeight('18.55').error), 'a finer step must say why');
});

// ── Name: mirrors antennaclaim.ContainsCode ───────────────────────────────
const CODE = '7KX9QM';
test('checkName: the suggested name fits', () => {
  const r = AC.checkName('Roof Repeater ' + CODE, CODE, 23);
  eq([r.ok, r.bytes, r.budget, r.reason], [true, 20, 23, '']);
  assert.strictEqual(AC.checkName(CODE, CODE, 23).ok, true);
});

test('checkName: the code must be a whole space-separated word', () => {
  for (const name of ['Roof' + CODE, 'Roof ' + CODE + 'x', 'Roof-' + CODE, 'Roof ' + CODE.toLowerCase(), 'Roof']) {
    const r = AC.checkName(name, CODE, 23);
    eq([r.ok, r.reason], [false, 'missing'], name);
  }
});

test('checkName: a code past the 23-byte budget is cut off on air', () => {
  const r = AC.checkName('Kirkebakken Repeater ' + CODE, CODE, 23); // 27 bytes
  eq([r.ok, r.reason, r.bytes], [false, 'cut', 27]);
  // Exactly at the budget still fits.
  assert.strictEqual(AC.checkName('Kirkebakken Rep ' + CODE, CODE, 23).ok, true);
});

test('checkName counts UTF-8 bytes, not characters', () => {
  // "Ærøskøbing" is 10 characters but 13 bytes: 13 + 1 + 6 = 20.
  assert.strictEqual(AC.checkName('Ærøskøbing ' + CODE, CODE, 23).bytes, 20);
  // 8 × "ø" = 16 bytes + 1 + 6 = 23 fits; one more "ø" pushes the code out.
  assert.strictEqual(AC.checkName('ø'.repeat(8) + ' ' + CODE, CODE, 23).ok, true);
  assert.strictEqual(AC.checkName('ø'.repeat(9) + ' ' + CODE, CODE, 23).reason, 'cut');
  // An emoji is 4 bytes.
  assert.strictEqual(AC.checkName('\u{1F4E1} ' + CODE, CODE, 23).bytes, 11);
});

test('checkName: characters the CLI refuses are pointed out', () => {
  for (const c of ['[', ']', '\\', ':', ',', '?', '*']) {
    assert.strictEqual(AC.checkName('Roof' + c + ' ' + CODE, CODE, 23).reason, 'chars', c);
  }
});

test('nameCheckText: bytes against the budget, and over it only when the code is still on air', () => {
  assert.strictEqual(AC.nameCheckText(AC.checkName('Roof Repeater ' + CODE, CODE, 23)), '20 / 23 bytes — the code fits.');
  // Words after the code run past the budget, but the code is in the first 23 bytes.
  const over = AC.checkName('Roof Repeater ' + CODE + ' and more words', CODE, 23);
  assert.strictEqual(over.ok, true);
  assert.strictEqual(AC.nameCheckText(over), '35 bytes; only the first 23 go on air — the code is inside them.');
  const cut = AC.nameCheckText(AC.checkName('Kirkebakken Repeater ' + CODE, CODE, 23));
  assert.ok(/^27 \/ 23 bytes — The name is too long/.test(cut), cut);
  assert.ok(/^5 \/ 23 bytes — The code must appear/.test(AC.nameCheckText(AC.checkName('Roof!', CODE, 23))));
});

// ── Status lines ──────────────────────────────────────────────────────────
test('statusInfo: queued, pending and proven keep polling; the rest are final', () => {
  const live = ['queued', 'pending', 'proven'];
  const final = ['approved', 'rejected', 'revoked', 'expired', 'superseded', 'gone', 'error', undefined];
  live.forEach((s) => assert.strictEqual(AC.statusInfo({ status: s }).done, false, s));
  final.forEach((s) => assert.strictEqual(AC.statusInfo({ status: s }).done, true, String(s)));
  assert.ok(/review/.test(AC.statusInfo({ status: 'proven' }).text));
  // A claim stored before #898 has {clear} for its one height part.
  assert.ok(/removed/.test(AC.statusInfo({ status: 'approved' }, { clear: true }).text));
  assert.ok(/use your antenna height/.test(AC.statusInfo({ status: 'approved' }, { clear: false, heightM: 18.5 }).text));
  assert.strictEqual(AC.statusInfo({ status: 'error', error: 'claim refused' }).text, 'claim refused');
});

test('giveUpText fits the last status the owner saw', () => {
  // Proven: the advert is done, an administrator decides next (#868 review N1).
  assert.strictEqual(AC.giveUpText({ status: 'proven' }), 'Proven; waiting for review. Check again later.');
  for (const st of [{ status: 'pending' }, { status: 'queued' }, null, undefined]) {
    assert.ok(/check again after sending the advert/.test(AC.giveUpText(st)), JSON.stringify(st));
  }
});

// ── Bounded polling ───────────────────────────────────────────────────────
test('pollDelay backs off and is capped', () => {
  assert.strictEqual(AC.pollDelay(0), 2000);
  assert.strictEqual(AC.pollDelay(1), 3000);
  for (let i = 0; i < 100; i++) assert.ok(AC.pollDelay(i) <= 30000 && AC.pollDelay(i) >= 2000, 'attempt ' + i);
  let total = 0;
  assert.strictEqual(AC.DEFAULT_SETTINGS.pollMaxAttempts, 60);
  for (let i = 0; i < AC.DEFAULT_SETTINGS.pollMaxAttempts; i++) total += AC.pollDelay(i);
  assert.ok(total > 20 * 60 * 1000 && total <= 40 * 60 * 1000, 'polling runs ' + total + ' ms before giving up');
});

// ── #789 M3: the operator's settings from GET /api/antenna-claims/config ──
test('clientSettings: the M2 constants are the defaults, a config answer replaces them', () => {
  eq(AC.clientSettings(null), { pollInitialMs: 2000, pollBackoff: 1.5, pollMaxMs: 30000, pollMaxAttempts: 60, adminDefaultFilter: 'proven' });
  eq(AC.clientSettings({ enabled: true, pollInitialMs: 1000, pollBackoff: 2, pollMaxMs: 8000, pollMaxAttempts: 5, adminDefaultFilter: 'pending' }),
    { pollInitialMs: 1000, pollBackoff: 2, pollMaxMs: 8000, pollMaxAttempts: 5, adminDefaultFilter: 'pending' });
  // Junk keeps the default, field by field.
  eq(AC.clientSettings({ pollInitialMs: '1000', pollBackoff: 0.5, pollMaxMs: -1, pollMaxAttempts: 2.5, adminDefaultFilter: '<b>' }),
    AC.clientSettings(null));
});

test('pollDelay follows the operator settings', () => {
  const s = { pollInitialMs: 1000, pollBackoff: 2, pollMaxMs: 5000, pollMaxAttempts: 5 };
  eq([0, 1, 2, 3, 4].map((i) => AC.pollDelay(i, s)), [1000, 2000, 4000, 5000, 5000]);
});

test('the poller uses the settings for delays and for when to give up', async () => {
  const T = fakeTimers();
  let gaveUp = 0;
  const p = AC.createStatusPoller({
    setTimeout: T.setTimeout, clearTimeout: T.clearTimeout,
    settings: { pollInitialMs: 1000, pollBackoff: 2, pollMaxMs: 5000, pollMaxAttempts: 3 },
    fetchStatus: () => Promise.resolve({ status: 'pending' }),
    onUpdate: () => {}, onGiveUp: () => gaveUp++,
  });
  p.start('abcdef0123456789');
  const delays = [];
  for (let i = 0; i < 3; i++) { delays.push(T.peek()); await T.fire(); }
  eq([delays, gaveUp, T.pending()], [[1000, 2000, 4000], 1, 0]);
});

test('currentHeight: the profile badge and wording for each source', () => {
  const TP = { heightBadge: (s) => ({ owner: { key: 'owner', label: 'owner' }, 'dsm-estimate': { key: 'estimate', label: 'estimate' } })[s] || null,
    sourceLabel: (s) => ({ owner: 'set by the node owner', 'dsm-estimate': 'estimated from surface model' })[s] || '' };
  const o = AC.currentHeight({ antennaM: 18.5, antennaSource: 'owner', assumed: false }, TP);
  eq([o.height, o.label, o.badge.key], ['18.5 m', 'set by the node owner', 'owner']);
  // #1033 E: one sentence naming the source; the viewer note is the tooltip.
  assert.strictEqual(o.text, 'This site\u2019s height: 18.5 m, source: set by the node owner.');
  const e = AC.currentHeight({ antennaM: 22, antennaSource: 'dsm-estimate', assumed: true }, TP);
  eq([e.height, e.badge.key], ['22 m', 'estimate']);
  const p = AC.currentHeight({ antennaM: 10, antennaSource: 'role-default', assumed: true, estimatePending: true }, null);
  assert.strictEqual(p.text, 'This site\u2019s height: 10 m, source: role-default (a path profile may raise it to a surface estimate).');
  for (const bad of [null, {}, { antennaM: '18', antennaSource: 'owner' }, { antennaM: 18 }, { antennaM: NaN, antennaSource: 'owner' }]) {
    assert.strictEqual(AC.currentHeight(bad, TP), null, JSON.stringify(bad));
  }
});

// Review PR#893 F7: the line is the site's height; where the viewer's own
// role heights or "Prefer owner heights" can replace it in their profiles,
// a note says so. Operator heights are not theirs to replace.
test('currentHeight: a viewer note for owner, estimate and default heights only', () => {
  const at = (source) => AC.currentHeight({ antennaM: 12, antennaSource: source }, null).viewer;
  for (const s of ['owner', 'dsm-estimate', 'role-default']) {
    const v = at(s);
    assert.ok(/role heights/.test(v) && /Prefer owner heights/.test(v) && /Customize/.test(v), s + ': ' + v);
  }
  for (const s of ['operator-node', 'operator-role']) assert.strictEqual(at(s), '', s);
});

// #979: the owner section asks /antenna and /station only for a node the
// server can place; for the rest the server's answer is its #743 404, so
// the request would only log a console error. hasPosition is the server's
// HasGPS && isValidNodePosition (cmd/server/db.go) on the node page's node.
test('hasPosition mirrors the server: finite, in range, not 0,0', () => {
  // The table go test (TestNodePosition979_ClientGateMatchesServer) runs
  // against the real /antenna and /station handlers.
  const cases = JSON.parse(fs.readFileSync(path.join(__dirname, 'cmd', 'server', 'testdata', 'node-position-cases.json'), 'utf8')).cases;
  assert.ok(cases.length >= 10, 'node-position-cases.json has ' + cases.length + ' cases');
  for (const c of cases) assert.strictEqual(AC.hasPosition({ lat: c.lat, lon: c.lon }), c.positioned, c.name);
  // What only the client sees: no node, missing fields, strings and
  // non-finite values from a bad answer.
  for (const [lat, lon] of [[55.6, 12.5], [-33.9, 151.2], [90, 180], [-90, -180], [0, 12.5], [55.6, 0], ['55.6', '12.5']]) {
    assert.strictEqual(AC.hasPosition({ lat, lon }), true, lat + ',' + lon);
  }
  for (const n of [null, {}, { lat: null, lon: null }, { lat: 55.6 }, { lon: 12.5 }, { lat: 0, lon: 0 }, { lat: '0', lon: '0' },
    { lat: 90.1, lon: 12 }, { lat: -91, lon: 12 }, { lat: 55, lon: 180.5 }, { lat: 55, lon: -181 },
    { lat: NaN, lon: 12 }, { lat: 55, lon: Infinity }, { lat: '', lon: '' }, { lat: '', lon: 12.5 }, { lat: 55.1, lon: '' },
    { lat: 'x', lon: 12 }]) {
    assert.strictEqual(AC.hasPosition(n), false, JSON.stringify(n));
  }
});

function fakeTimers() {
  const q = [];
  return {
    setTimeout: (fn, ms) => { const t = { fn, ms }; q.push(t); return t; },
    clearTimeout: (t) => { const i = q.indexOf(t); if (i >= 0) q.splice(i, 1); },
    pending: () => q.length,
    peek: () => (q[0] ? q[0].ms : null),
    async fire() { const t = q.shift(); assert.ok(t, 'no timer pending'); t.fn(); await new Promise((r) => setImmediate(r)); },
  };
}

test('the poller follows pending → proven → approved and then stops', async () => {
  const T = fakeTimers();
  const answers = ['queued', 'pending', 'pending', 'proven', 'approved'];
  const seen = [];
  const p = AC.createStatusPoller({
    setTimeout: T.setTimeout, clearTimeout: T.clearTimeout,
    fetchStatus: (id) => { assert.strictEqual(id, 'abcdef0123456789'); return Promise.resolve({ status: answers[seen.length] }); },
    onUpdate: (st) => seen.push(st.status),
  });
  p.start('abcdef0123456789');
  for (let i = 0; i < answers.length; i++) await T.fire();
  eq(seen, answers);
  assert.strictEqual(T.pending(), 0, 'kept polling after approval');
  assert.strictEqual(p.isActive(), false);
});

test('the poller gives up after its attempts and can be started again', async () => {
  const T = fakeTimers();
  let calls = 0, gaveUp = 0;
  const p = AC.createStatusPoller({
    setTimeout: T.setTimeout, clearTimeout: T.clearTimeout, maxAttempts: 4,
    fetchStatus: () => { calls++; return Promise.resolve({ status: 'pending' }); },
    onUpdate: () => {}, onGiveUp: () => gaveUp++,
  });
  p.start('abcdef0123456789');
  for (let i = 0; i < 4; i++) await T.fire();
  eq([calls, gaveUp, T.pending()], [4, 1, 0]);
  p.start('abcdef0123456789');
  assert.strictEqual(T.pending(), 1, '"Check again" did not restart polling');
});

test('the poller: 404 means gone, a network error backs off, a dead view stops it', async () => {
  const T = fakeTimers();
  const seen = [];
  let fail = { status: 500 };
  const p = AC.createStatusPoller({
    setTimeout: T.setTimeout, clearTimeout: T.clearTimeout,
    fetchStatus: () => Promise.reject(fail),
    onUpdate: (st) => seen.push(st.status),
  });
  p.start('abcdef0123456789');
  await T.fire();
  eq([seen.length, T.pending()], [0, 1], 'a 500 must retry quietly');
  fail = { status: 404 };
  await T.fire();
  eq([seen, T.pending()], [['gone'], 0]);

  let alive = true, calls = 0;
  const q = AC.createStatusPoller({
    setTimeout: T.setTimeout, clearTimeout: T.clearTimeout, isAlive: () => alive,
    fetchStatus: () => { calls++; return Promise.resolve({ status: 'pending' }); }, onUpdate: () => {},
  });
  q.start('abcdef0123456789');
  await T.fire();
  alive = false;
  await T.fire();
  eq([calls, T.pending()], [1, 0], 'polling went on after the view was gone');
});

test('a cancelled or restarted poller ignores answers still in flight', async () => {
  const T = fakeTimers();
  let resolve;
  const seen = [];
  const p = AC.createStatusPoller({
    setTimeout: T.setTimeout, clearTimeout: T.clearTimeout,
    fetchStatus: () => new Promise((r) => { resolve = r; }), onUpdate: (st) => seen.push(st.status),
  });
  p.start('abcdef0123456789');
  await T.fire();
  p.cancel();
  resolve({ status: 'approved' });
  await new Promise((r) => setImmediate(r));
  eq(seen, []);
});

test('an admin poller only waits while the decision is queued', async () => {
  const T = fakeTimers();
  const seen = [];
  const answers = ['queued', 'error'];
  const p = AC.createStatusPoller({
    setTimeout: T.setTimeout, clearTimeout: T.clearTimeout,
    keepGoing: (st) => st.status === 'queued',
    fetchStatus: () => Promise.resolve({ status: answers[seen.length] }), onUpdate: (st) => seen.push(st.status),
  });
  p.start('abcdef0123456789');
  await T.fire();
  await T.fire();
  eq([seen, T.pending()], [['queued', 'error'], 0]);
});

// ── Deep links ────────────────────────────────────────────────────────────
const PK = 'ab'.repeat(32);
test('the node section deep link carries only the request id', () => {
  assert.strictEqual(AC.claimHash(PK, null), '#/nodes/' + PK + '?section=node-antenna');
  const h = AC.claimHash(PK, 'abcdef0123456789');
  assert.strictEqual(h, '#/nodes/' + PK + '?section=node-antenna&claim=abcdef0123456789');
  assert.strictEqual(AC.claimParam(h), 'abcdef0123456789');
  for (const bad of ['?claim=ABCDEF0123456789', '?claim=abc', '?claim=<x>', '?claim=' + 'a'.repeat(65), '', '#/nodes/x']) {
    assert.strictEqual(AC.claimParam('#/nodes/x' + bad), null, bad);
  }
  assert.ok(!/code|7KX9QM/i.test(h), 'the code must never be in the link');
});

test('the admin filter default comes from the settings and is left out of the link', () => {
  assert.strictEqual(AC.parseFilter(undefined, 'pending'), 'pending');
  assert.strictEqual(AC.parseFilter('nonsense', 'approved'), 'approved');
  assert.strictEqual(AC.parseFilter('proven', 'pending'), 'proven');
  assert.strictEqual(AC.adminHash('pending', 'pending'), '#/tools/antenna-claims');
  assert.strictEqual(AC.adminHash('proven', 'pending'), '#/tools/antenna-claims?filter=proven');
});

test('the admin filter round-trips through the link; proven is the default', () => {
  assert.strictEqual(AC.parseFilter(undefined), 'proven');
  assert.strictEqual(AC.parseFilter('nonsense'), 'proven');
  AC.FILTERS.forEach(([f]) => assert.strictEqual(AC.parseFilter(f), f));
  assert.strictEqual(AC.adminHash('proven'), '#/tools/antenna-claims');
  assert.strictEqual(AC.adminHash('approved'), '#/tools/antenna-claims?filter=approved');
  const statuses = AC.FILTERS.map(([f]) => f).sort();
  eq(statuses, ['approved', 'expired', 'pending', 'proven', 'rejected', 'revoked', 'superseded']);
});

// ── Admin decisions ───────────────────────────────────────────────────────
test('decisionsFor offers only what the server accepts', () => {
  eq(AC.decisionsFor('proven'), ['approve', 'reject']);
  eq(AC.decisionsFor('pending'), ['reject']);
  eq(AC.decisionsFor('approved'), ['revoke']);
  ['rejected', 'revoked', 'expired', 'superseded', '', undefined].forEach((s) =>
    eq(AC.decisionsFor(s), [], String(s)));
});

test('the 409 for a newer approved claim says what to do instead', () => {
  const msg = AC.decisionError({ status: 409, message: 'a newer claim for this node is already approved' });
  assert.ok(/newer approved claim already sets this node’s height/.test(msg), msg);
  assert.ok(/Reject this claim instead/.test(msg), msg);
  const other = AC.decisionError({ status: 409, message: 'claim is approved' });
  assert.ok(/claim is approved/.test(other) && !/Reject this claim instead/.test(other), other);
  // The ingestor's own refusal arrives as a result error with the same text.
  assert.strictEqual(AC.decisionError({ message: 'a newer claim for this node is already approved' }), msg);
});

// ── #898 M2: station details and the combined claim ───────────────────────
test('parseGain: -5 to 20 dBi on the 0.1 grid, comma and minus sign accepted, empty is "not given"', () => {
  const ok = { '': null, '  ': null, '6': 6, '2,5': 2.5, '-5': -5, '−2.5': -2.5, '20': 20, '20.0': 20, '0': 0, '-0': 0, '15.1': 15.1 };
  for (const [raw, want] of Object.entries(ok)) {
    const r = AC.parseGain(raw);
    assert.strictEqual(r.error, undefined, raw + ': ' + r.error);
    assert.ok(Object.is(r.gainDbi, want), JSON.stringify(raw) + ' → ' + r.gainDbi);
  }
  for (const raw of ['-5.1', '20.1', '0.05', '6.25', 'abc', '1e1', '6.', '.5', '100', '--1', '+3']) {
    const r = AC.parseGain(raw);
    assert.ok(r.error && r.gainDbi === undefined, JSON.stringify(raw) + ' accepted as ' + r.gainDbi);
  }
  assert.ok(/0\.1 dBi/.test(AC.parseGain('0.05').error), 'a finer step must say why');
});

test('powerList: ticked sources in the server\'s canonical order, null for none', () => {
  eq(AC.powerList({ battery: true, mains: true }), ['mains', 'battery']);
  eq(AC.powerList({ solar: true, battery: true, mains: true }), ['mains', 'solar', 'battery']);
  assert.strictEqual(AC.powerList({}), null);
  assert.strictEqual(AC.powerList({ wind: true }), null);
  assert.strictEqual(AC.powerList(null), null);
});

test('checkContact mirrors antennaclaim.ValidContact (refused, never rewritten)', () => {
  const ok = ['Jens', 'jens@example.dk', 'OZ1ABC', 'Ærø Radio', '+45 1234 5678', 'a.b_c-d#e/f', 'é' + 'x'.repeat(31), 'Ελλάδα', 'x'.repeat(32)];
  for (const v of ok) eq(AC.checkContact(v), { value: v }, v);
  eq(AC.checkContact(''), { value: '' });
  const bad = ['x'.repeat(33), 'https://evil', 'a:b', 'a‮b', 'a‍b', '<img>', 'a&b', 'a"b', "a'b", 'a\nb', 'a\tb',
    ' lead', 'trail ', 'two  spaces', 'a b', 'emoji 😀', 'ø'.repeat(33), '😀'.repeat(17)];
  for (const v of bad) assert.ok(AC.checkContact(v).error, JSON.stringify(v) + ' was accepted');
  // 32 runes but over 64 bytes (three-byte characters).
  assert.ok(AC.checkContact('中'.repeat(22)).error, '66 bytes accepted');
  assert.strictEqual(AC.checkContact('中'.repeat(21)).value, '中'.repeat(21));
});

const KEEP = { op: 'keep' };
const DET = (o) => Object.assign({ op: 'set', antennaType: '', gainRaw: '', power: {}, installation: '', contactPublic: '', contactAdmin: '' }, o);
test('buildClaimBody: every Keep/Set/Remove combination gives one member per part, never {}', () => {
  const heights = { keep: KEEP, set: { op: 'set', raw: '12,5' }, clear: { op: 'clear', raw: '99' } };
  const details = { keep: KEEP, set: DET({ antennaType: 'omni' }), clear: { op: 'clear', antennaType: 'yagi', contactAdmin: 'x' } };
  for (const h of Object.keys(heights)) {
    for (const d of Object.keys(details)) {
      const r = AC.buildClaimBody({ height: heights[h], details: details[d] });
      if (h === 'keep' && d === 'keep') { assert.ok(r.error && !r.body, 'Keep + Keep built a body'); continue; }
      const keys = Object.keys(r.body).sort();
      const want = [h === 'set' ? 'heightM' : h === 'clear' ? 'clear' : null, d === 'set' ? 'details' : d === 'clear' ? 'clearDetails' : null].filter(Boolean).sort();
      eq(keys, want, h + '/' + d);
      if (h === 'set') assert.strictEqual(r.body.heightM, 12.5);
      if (h === 'clear') assert.strictEqual(r.body.clear, true);
      if (d === 'clear') assert.strictEqual(r.body.clearDetails, true);
    }
  }
  assert.ok(AC.buildClaimBody({}).error);
  assert.ok(AC.buildClaimBody(null).error);
});

test('buildClaimBody: a details set sends only the given fields, both contacts included', () => {
  const r = AC.buildClaimBody({ height: KEEP, details: DET({ antennaType: 'yagi', gainRaw: '6,5', power: { battery: true, solar: true },
    installation: 'mast', contactPublic: 'OZ1ABC', contactAdmin: 'jens@example.dk' }) });
  eq(r.body, { details: { antennaType: 'yagi', gainDbi: 6.5, power: ['solar', 'battery'], installation: 'mast', contactPublic: 'OZ1ABC', contactAdmin: 'jens@example.dk' } });
  // Any non-empty subset of the six fields (N2), the admin contact alone too.
  eq(AC.buildClaimBody({ details: DET({ contactAdmin: 'Jens' }) }).body, { details: { contactAdmin: 'Jens' } });
  eq(AC.buildClaimBody({ details: DET({ gainRaw: '0' }) }).body, { details: { gainDbi: 0 } });
  // Nothing given is not a clear: it is refused (the #898 §1.4 trap).
  const empty = AC.buildClaimBody({ height: KEEP, details: DET({}) });
  assert.ok(empty.error && !empty.body && empty.field === 'details', JSON.stringify(empty));
  // Unknown enum values are not sent.
  eq(AC.buildClaimBody({ details: DET({ antennaType: 'dish', installation: 'garage', power: { wind: true }, gainRaw: '3' }) }).body, { details: { gainDbi: 3 } });
});

test('buildClaimBody: a bad value is refused with the field to focus, nothing sent', () => {
  const cases = [
    [{ height: { op: 'set', raw: '18.55' } }, 'height'],
    [{ details: DET({ gainRaw: '21' }) }, 'gain'],
    [{ details: DET({ antennaType: 'omni', contactPublic: 'https://x' }) }, 'contactPublic'],
    [{ details: DET({ antennaType: 'omni', contactAdmin: 'a‮b' }) }, 'contactAdmin'],
    [{ height: { op: 'set', raw: '10' }, details: DET({ contactAdmin: ' x' }) }, 'contactAdmin'],
  ];
  for (const [c, f] of cases) {
    const r = AC.buildClaimBody(c);
    assert.ok(r.error && !r.body && r.field === f, JSON.stringify(c) + ' → ' + JSON.stringify(r));
  }
  assert.ok(/Public contact/.test(AC.buildClaimBody(cases[2][0]).error));
  assert.ok(/Administrator contact/.test(AC.buildClaimBody(cases[3][0]).error));
});

test('partsOf reads the ops only; a details-only claim is never a height removal (U1)', () => {
  eq(AC.partsOf({ heightOp: '', detailsOp: 'set', heightM: null }), { height: '', details: 'set' });
  eq(AC.partsOf({ detailsOp: 'clear', heightM: null }), { height: '', details: 'clear' });
  eq(AC.partsOf({ heightOp: 'clear', heightM: null }), { height: 'clear', details: '' });
  eq(AC.partsOf({ details: { antennaType: 'omni' } }), { height: '', details: 'set' });
  eq(AC.partsOf({ heightM: 3, clearDetails: true }), { height: 'set', details: 'clear' });
  eq(AC.partsOf({ parts: { height: 'set', details: 'clear' } }), { height: 'set', details: 'clear' });
  // A claim stored before #898.
  eq(AC.partsOf({ clear: true, heightM: null }), { height: 'clear', details: '' });
  eq(AC.partsOf({ clear: false, heightM: 7 }), { height: 'set', details: '' });
});

test('describeClaim and the approved text name each carried part', () => {
  assert.strictEqual(AC.describeClaim({ height: 'set', details: 'set' }, 12.5), 'Setting the antenna height to 12.5 m and replacing the station details of this node.');
  assert.strictEqual(AC.describeClaim({ height: '', details: 'set' }, null), 'Replacing the station details of this node.');
  assert.strictEqual(AC.describeClaim({ height: 'clear', details: 'clear' }, null), 'Removing the owner antenna height and removing the station details of this node.');
  const t = (p) => AC.statusInfo({ status: 'approved' }, { parts: p }).text;
  assert.ok(/^Approved: .*station details are shown/.test(t({ height: '', details: 'set' })) && !/height/.test(t({ height: '', details: 'set' })), t({ height: '', details: 'set' }));
  assert.ok(/^Done: your station details are removed\.$/.test(t({ height: '', details: 'clear' })), t({ height: '', details: 'clear' }));
  assert.ok(/height is removed and your station details are removed/.test(t({ height: 'clear', details: 'clear' })));
  assert.ok(/^Approved: your height is removed|^Approved: your antenna height is removed and your station details are shown/.test(t({ height: 'clear', details: 'set' })), t({ height: 'clear', details: 'set' }));
});

test('stationView: public values only, in order; nothing for null, stale or empty details', () => {
  const v = AC.stationView({ details: { antennaType: 'omni', gainDbi: 6, power: ['solar', 'battery'], installation: 'mast', contactPublic: 'OZ1ABC' }, approvedAt: 1700000000000 });
  eq(v.rows, [['Antenna', 'Omni'], ['Gain', '6.0 dBi'], ['Power', 'Solar + Battery'], ['Installation', 'Mast'], ['Owner contact', 'OZ1ABC']]);
  assert.strictEqual(v.approvedAt, 1700000000000);
  assert.strictEqual(AC.stationView({ details: null, stale: true }), null);
  // A stale answer shows nothing even if it carries details (F4).
  assert.strictEqual(AC.stationView({ details: { antennaType: 'omni', contactPublic: 'OZ1ABC' }, stale: true, approvedAt: 1 }), null);
  assert.notStrictEqual(AC.stationView({ details: { antennaType: 'omni' }, stale: false, approvedAt: 1 }), null);
  assert.strictEqual(AC.stationView({ details: null }), null);
  assert.strictEqual(AC.stationView(null), null);
  assert.strictEqual(AC.stationView({ details: {} }), null);
  assert.strictEqual(AC.stationView({ details: { antennaType: 'dish' } }), null, 'an unknown value is not shown');
  eq(AC.stationView({ details: { gainDbi: -2.5 } }).rows, [['Gain', '-2.5 dBi']]);
});

test('stationView and stationPrefill never carry contactAdmin, even if a response leaked it', () => {
  const leaked = { details: { antennaType: 'omni', contactAdmin: 'ZZADMIN9', contactPublic: 'ZZPUBLIC7' }, approvedAt: 1 };
  const v = JSON.stringify(AC.stationView(leaked));
  assert.ok(!/ZZADMIN9/.test(v) && /ZZPUBLIC7/.test(v), v);
  const pf = AC.stationPrefill(leaked);
  assert.ok(!/ZZADMIN9/.test(JSON.stringify(pf)) && !('contactAdmin' in pf), JSON.stringify(pf));
  eq(AC.stationPrefill(leaked), { antennaType: 'omni', gainRaw: '', power: {}, installation: '', installationNote: '', contactPublic: 'ZZPUBLIC7', hardware: '', hardwareModel: '' });
  // The public contact empty or missing: no `contactPublic || contactAdmin`
  // fallback, in the block or in the pre-fill (which would then publish the
  // admin contact). Review PR#908 F2.
  for (const pub of [{ contactPublic: '' }, {}]) {
    const r = { details: Object.assign({ antennaType: 'omni', contactAdmin: 'ZZADMIN9' }, pub), approvedAt: 1 };
    const sv = AC.stationView(r);
    eq(sv.rows, [['Antenna', 'Omni']]);
    assert.ok(!/ZZADMIN9/.test(JSON.stringify(sv)), JSON.stringify(sv));
    eq(AC.stationPrefill(r), { antennaType: 'omni', gainRaw: '', power: {}, installation: '', installationNote: '', contactPublic: '', hardware: '', hardwareModel: '' });
    // Only the admin contact: nothing to show at all.
    assert.strictEqual(AC.stationView({ details: Object.assign({ contactAdmin: 'ZZADMIN9' }, pub) }), null);
  }
  eq(AC.stationPrefill({ details: { gainDbi: 6, power: ['mains', 'wind'] } }).gainRaw, '6.0');
  eq(AC.stationPrefill({ details: { power: ['mains', 'wind'] } }).power, { mains: true });
  eq(AC.stationPrefill(null), { antennaType: '', gainRaw: '', power: {}, installation: '', installationNote: '', contactPublic: '', hardware: '', hardwareModel: '' });
});

test('storedInfo keeps the code, parts and height only: no detail, no contact (U4)', () => {
  const info = AC.storedInfo({ code: CODE, suggestedName: 'Roof ' + CODE, expiresAt: 5, budget: 23, heightM: 12.5, originalName: 'Roof',
    parts: { height: 'set', details: 'set' }, details: { contactAdmin: 'ZZADMIN9', contactPublic: 'ZZPUBLIC7', antennaType: 'omni' },
    contactAdmin: 'ZZADMIN9', clear: false });
  eq(info, { code: CODE, suggestedName: 'Roof ' + CODE, expiresAt: 5, budget: 23, heightM: 12.5, parts: { height: 'set', details: 'set' }, originalName: 'Roof' });
  assert.strictEqual(AC.storedInfo({ code: CODE, heightM: 3, parts: { height: '', details: 'set' } }).heightM, null, 'a height kept for a claim without one');
});

test('adminParts: per-part lines from the ops, the replaced marker, contactAdmin from proven on', () => {
  const base = { heightOp: 'set', heightM: 12.5, detailsOp: 'set', contactAdmin: 'ZZADMIN9',
    details: { antennaType: 'omni', gainDbi: 6, power: ['solar', 'battery'], installation: 'mast', contactPublic: 'OZ1ABC' } };
  const p = AC.adminParts(Object.assign({ status: 'proven' }, base));
  eq(p.lines.map((l) => [l.part, l.label, l.text, l.replaced]), [
    ['height', 'Height', '12.5 m', false],
    ['details', 'Station details', 'Omni · 6.0 dBi · Solar + Battery · Mast · public contact OZ1ABC', false]]);
  assert.strictEqual(p.contactAdmin, 'ZZADMIN9');
  assert.strictEqual(AC.adminParts(Object.assign({ status: 'approved', heightInForce: true, detailsInForce: true }, base)).contactAdmin, 'ZZADMIN9');
  for (const st of ['pending', 'rejected', 'revoked', 'expired', 'superseded', undefined]) {
    assert.strictEqual(AC.adminParts(Object.assign({ status: st }, base)).contactAdmin, '', 'contactAdmin listed for ' + st);
  }
  // Partly replaced: the height is still in force, the details are not.
  const part = AC.adminParts(Object.assign({ status: 'approved', heightInForce: true, detailsInForce: false }, base));
  eq(part.lines.map((l) => l.replaced), [false, true]);
  // A details-only claim has no height line at all, though heightM is null.
  eq(AC.adminParts({ status: 'proven', heightM: null, detailsOp: 'set', details: { contactPublic: 'x' } }).lines.map((l) => l.part), ['details']);
  eq(AC.adminParts({ status: 'proven', heightM: null, detailsOp: 'clear' }).lines.map((l) => [l.label, l.text]), [['Station details', 'remove']]);
  eq(AC.adminParts({ status: 'approved', heightM: null, heightOp: 'clear', heightInForce: true }).lines.map((l) => [l.label, l.text]), [['Height', 'remove']]);
  eq(AC.adminParts({ status: 'proven', detailsOp: 'set', details: {} }).lines[0].text, 'administrator contact only');
  // No op, no line: nothing is inferred from heightM.
  eq(AC.adminParts({ status: 'proven', heightM: null }).lines, []);
});

test('reviewReasons: the one needsReview flag explained by height or gain', () => {
  eq(AC.reviewReasons({ needsReview: false, heightOp: 'set' }), []);
  eq(AC.reviewReasons({ needsReview: true, heightOp: 'set' }), ['Check: far from the surface estimate']);
  // Both reasons for a combined claim with an unusual gain: the one flag may
  // also come from the height (review PR#908 F3).
  eq(AC.reviewReasons({ needsReview: true, heightOp: 'set', detailsOp: 'set', details: { gainDbi: 18 } }),
    ['Check: gain outside the usual 0–15 dBi', 'Check: the height may also be far from the surface estimate']);
  eq(AC.reviewReasons({ needsReview: true, heightOp: 'clear', detailsOp: 'set', details: { gainDbi: 18 } }), ['Check: gain outside the usual 0–15 dBi']);
  eq(AC.reviewReasons({ needsReview: true, detailsOp: 'set', details: { gainDbi: -1 } }), ['Check: gain outside the usual 0–15 dBi']);
  eq(AC.reviewReasons({ needsReview: true, detailsOp: 'set', details: { gainDbi: 6 } }), ['Check: flagged for review']);
});

test('#1017 admin queue shows the hardware key and the free-text model (review PR#1047 F1)', () => {
  // A catalogue key alone: shown as given, never "administrator contact only".
  eq(AC.adminParts({ status: 'proven', detailsOp: 'set', details: { hardware: 'heltec-v3' } }).lines.map((l) => [l.label, l.text]),
    [['Station details', 'hardware heltec-v3']]);
  // other + free text: the reviewer sees the exact text.
  eq(AC.adminParts({ status: 'pending', detailsOp: 'set', details: { hardware: 'other', hardwareModel: 'Heltec CT62' } }).lines[0].text,
    'hardware other · model Heltec CT62');
  eq(AC.adminParts({ status: 'proven', detailsOp: 'set',
    details: { antennaType: 'omni', hardware: 'other', hardwareModel: 'CT62', contactPublic: 'OZ1ABC' } }).lines[0].text,
  'Omni · hardware other · model CT62 · public contact OZ1ABC');
  // #1018 (2026-12-03, only photos are reviewed): a free-text model is no
  // longer a review reason; the height and gain reasons stay.
  eq(AC.reviewReasons({ needsReview: true, detailsOp: 'set', details: { hardware: 'other', hardwareModel: 'Heltec CT62' } }),
    ['Check: flagged for review']);
  eq(AC.reviewReasons({ needsReview: true, heightOp: 'set', detailsOp: 'set', details: { hardware: 'other', hardwareModel: 'Heltec CT62' } }),
    ['Check: far from the surface estimate']);
  eq(AC.reviewReasons({ needsReview: true, heightOp: 'set', detailsOp: 'set', details: { gainDbi: 18, hardware: 'other', hardwareModel: 'X' } }),
    ['Check: gain outside the usual 0–15 dBi', 'Check: the height may also be far from the surface estimate']);
  // A key alone is not a review reason; a model on a clear is not shown.
  eq(AC.reviewReasons({ needsReview: true, detailsOp: 'set', details: { hardware: 'heltec-v3' } }), ['Check: flagged for review']);
  eq(AC.reviewReasons({ needsReview: true, detailsOp: 'clear', details: { hardwareModel: 'X' } }), ['Check: flagged for review']);
});

test('the 409 names the overlapping part of the claim', () => {
  const err = { status: 409, message: 'a newer claim for this node is already approved' };
  assert.ok(/sets this node’s station details/.test(AC.decisionError(err, { detailsOp: 'set' })));
  assert.ok(/sets this node’s height or station details/.test(AC.decisionError(err, { heightOp: 'set', detailsOp: 'clear' })));
  assert.ok(/sets this node’s height \(/.test(AC.decisionError(err, { heightOp: 'clear', heightM: null })));
});

// renderAdminRow in a minimal DOM whose innerHTML throws: every string of a
// claim reaches the row as text (U2), and contactAdmin only from proven on.
function fakeDom() {
  function Node(tag) {
    this.tagName = tag.toUpperCase(); this.children = []; this.attrs = {}; this._text = ''; this.className = ''; this.hidden = false;
    this.classList = { add() {}, toggle() {} };
  }
  Node.prototype.appendChild = function (c) { this.children.push(c); return c; };
  Node.prototype.setAttribute = function (k, v) { this.attrs[k] = String(v); };
  Node.prototype.getAttribute = function (k) { return k in this.attrs ? this.attrs[k] : null; };
  Node.prototype.addEventListener = function () {};
  Object.defineProperty(Node.prototype, 'textContent', {
    get() { return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text; },
    set(v) { this.children = []; this._text = String(v); },
  });
  Object.defineProperty(Node.prototype, 'innerHTML', { get() { throw new Error('innerHTML read'); }, set() { throw new Error('innerHTML set'); } });
  return {
    createElement: (t) => new Node(t),
    createTextNode: (t) => { const n = new Node('#text'); n._text = String(t); return n; },
  };
}
function loadWithDom() {
  const ctx = { console, Promise, Math, JSON, Object, Array, String, Number, encodeURIComponent, URLSearchParams, document: fakeDom() };
  ctx.window = ctx; ctx.setTimeout = setTimeout; ctx.clearTimeout = clearTimeout;
  vm.createContext(ctx);
  for (const f of [HEIGHT_SRC_PATH, ADMIN_KEY_PATH, HARDWARE_SRC_PATH, SRC_PATH]) vm.runInContext(fs.readFileSync(f, 'utf8'), ctx, { filename: f });
  return ctx.AntennaClaims;
}
test('renderAdminRow: markup in both contacts stays text; contactAdmin only for proven and approved', () => {
  const ACD = loadWithDom();
  const XSS = '<img src=x onerror=alert(1)>';
  const claim = (status) => ({ id: '1111111111111111', pubkey: 'a'.repeat(64), name: XSS, role: 'repeater', status, createdAt: 1,
    heightOp: 'set', heightM: 10, detailsOp: 'set', details: { antennaType: 'omni', contactPublic: XSS + 'P' }, contactAdmin: XSS + 'A' });
  const text = (li) => li.textContent;
  const proven = text(ACD.renderAdminRow(claim('proven')));
  assert.ok(proven.includes('Contact (admin only): ' + XSS + 'A'), proven);
  assert.ok(proven.includes('public contact ' + XSS + 'P'), proven);
  assert.ok(proven.includes('Height: 10 m') && proven.includes('Station details: Omni'), proven);
  assert.ok(!text(ACD.renderAdminRow(claim('pending'))).includes(XSS + 'A'), 'contactAdmin shown for a pending claim');
  assert.ok(text(ACD.renderAdminRow(claim('approved'))).includes(XSS + 'A'), 'contactAdmin missing for an approved claim');
  const detailsOnly = text(ACD.renderAdminRow({ id: '2222222222222222', pubkey: 'a'.repeat(64), name: 'x', status: 'proven', heightM: null, detailsOp: 'set', details: { installation: 'roof' } }));
  assert.ok(!/Height/.test(detailsOnly) && /Station details: Roof/.test(detailsOnly), detailsOnly);
  // #1017: the free-text model is rendered as text; since #1018 (2026-12-03)
  // it is not a review reason.
  const modelRow = ACD.renderAdminRow({ id: '3333333333333333', pubkey: 'a'.repeat(64), name: 'x', status: 'pending', needsReview: true,
    heightM: null, detailsOp: 'set', details: { hardware: 'other', hardwareModel: XSS } });
  assert.ok(text(modelRow).includes('Station details: hardware other · model ' + XSS), text(modelRow));
  assert.ok(!text(modelRow).includes('free-text hardware model'), text(modelRow));
});

// ── #1017 M2: the hardware picker's part of the claim ─────────────────────
test('#1017 buildClaimBody: hardware is a details field; the model only under other', () => {
  const set = (d) => AC.buildClaimBody({ height: { op: 'keep' }, details: Object.assign({ op: 'set' }, d) });
  // A catalogue key alone is a complete details set.
  eq(set({ hardware: 'heltec-v3' }).body, { details: { hardware: 'heltec-v3' } });
  eq(set({ antennaType: 'omni', hardware: 'heltec-v3' }).body, { details: { antennaType: 'omni', hardware: 'heltec-v3' } });
  // other with and without the free-text model.
  eq(set({ hardware: 'other', hardwareModel: 'Heltec CT62' }).body, { details: { hardware: 'other', hardwareModel: 'Heltec CT62' } });
  eq(set({ hardware: 'other', hardwareModel: '' }).body, { details: { hardware: 'other' } });
  // A model typed under other and left behind when a listed device is picked is not sent.
  eq(set({ hardware: 'heltec-v3', hardwareModel: 'Heltec CT62' }).body, { details: { hardware: 'heltec-v3' } });
  eq(set({ hardware: '', hardwareModel: 'Heltec CT62' }).error, 'Fill in at least one station detail, or choose Keep.');
  // Not given: no member at all.
  eq(set({ antennaType: 'omni', hardware: '' }).body, { details: { antennaType: 'omni' } });
});

test('#1017 buildClaimBody: a bad model or key is refused with the field to focus', () => {
  const set = (d) => AC.buildClaimBody({ height: { op: 'keep' }, details: Object.assign({ op: 'set' }, d) });
  for (const m of [' CT62', 'CT62 ', 'CT  62', 'http://x', '<b>', 'a'.repeat(33), 'Heltec‮CT62', 'CT62;']) {
    const r = set({ hardware: 'other', hardwareModel: m });
    assert.strictEqual(r.field, 'hardwareModel', JSON.stringify(m) + ' → ' + JSON.stringify(r));
    assert.ok(/model/i.test(r.error), r.error);
  }
  // The server's allow-list: letters, digits, single spaces and . _ - + / ( ).
  for (const m of ['Heltec CT62', 'RAK3172 (STM32WL)', 'Wio-E5 mini', 'X_1.2+3/4', 'Ærø Node', 'a'.repeat(32)]) {
    eq(set({ hardware: 'other', hardwareModel: m }).body, { details: { hardware: 'other', hardwareModel: m } }, m);
  }
  // A key is a catalogue slug; anything else never leaves the browser.
  for (const k of ['Heltec V3', 'heltec_v3', '-x', 'a'.repeat(41), 'x--y']) {
    const r = set({ hardware: k });
    assert.strictEqual(r.field, 'hardware', k + ' → ' + JSON.stringify(r));
  }
});

test('#1017 checkHardwareModel mirrors antennaclaim.ValidHardwareModel', () => {
  eq(AC.checkHardwareModel(''), { value: '' });
  eq(AC.checkHardwareModel('CT62'), { value: 'CT62' });
  assert.ok(AC.checkHardwareModel('a@b').error, '@ is a contact character, not a model one');
  assert.ok(AC.checkHardwareModel('a#b').error, '# is a contact character, not a model one');
  assert.ok(AC.checkHardwareModel('æ'.repeat(33)).error, '33 runes');
  assert.ok(AC.checkHardwareModel('\u{1F600}'.repeat(2)).error, 'not a letter');
  eq(AC.checkHardwareModel('æ'.repeat(32)), { value: 'æ'.repeat(32) });
});

test('#1017 stationPrefill carries the hardware key, and the model only under other', () => {
  const pf = (d) => { const p = AC.stationPrefill({ details: d }); return [p.hardware, p.hardwareModel]; };
  eq(pf({ hardware: 'heltec-v3' }), ['heltec-v3', '']);
  eq(pf({ hardware: 'other', hardwareModel: 'CT62' }), ['other', 'CT62']);
  eq(pf({ hardware: 'heltec-v3', hardwareModel: 'CT62' }), ['heltec-v3', '']);
  eq(pf({ antennaType: 'omni' }), ['', '']);
  eq(pf({ hardware: 7 }), ['', '']);
  eq([AC.stationPrefill(null).hardware, AC.stationPrefill(null).hardwareModel], ['', '']);
});

test('#1017 stationHardwareKey: the catalogue is needed only when /station names hardware', () => {
  assert.strictEqual(AC.stationHardwareKey({ details: { hardware: 'heltec-v3' } }), 'heltec-v3');
  assert.strictEqual(AC.stationHardwareKey({ details: { antennaType: 'omni' } }), '');
  assert.strictEqual(AC.stationHardwareKey({ details: { hardware: 'heltec-v3' }, stale: true }), '');
  assert.strictEqual(AC.stationHardwareKey({ details: null }), '');
  assert.strictEqual(AC.stationHardwareKey(null), '');
});

test('#1017 stationView: a Hardware row first, from the catalogue; nothing for an unknown key', () => {
  const r = (d) => ({ details: d, approvedAt: 5 });
  eq(AC.stationView(r({ hardware: 'heltec-v3', antennaType: 'omni' }), HW_ENTRIES).rows,
    [['Hardware', 'Heltec v3 · ESP32-S3 · SX1262'], ['Antenna', 'Omni']]);
  // Hardware alone is a Station block of its own.
  eq(AC.stationView(r({ hardware: 'seeed-sensecap-t1000e' }), HW_ENTRIES).rows, [['Hardware', 'Seeed Studio SenseCAP T1000-E · nRF52840 · LR1110']]);
  eq(AC.stationView(r({ hardware: 'other', hardwareModel: 'Heltec CT62' }), HW_ENTRIES).rows, [['Hardware', 'Other · Heltec CT62']]);
  eq(AC.stationView(r({ hardware: 'other' }), HW_ENTRIES).rows, [['Hardware', 'Other']]);
  // An unknown key, or no catalogue: no row.
  eq(AC.stationView(r({ hardware: 'no-such-board', antennaType: 'omni' }), HW_ENTRIES).rows, [['Antenna', 'Omni']]);
  assert.strictEqual(AC.stationView(r({ hardware: 'no-such-board' }), HW_ENTRIES), null);
  assert.strictEqual(AC.stationView(r({ hardware: 'heltec-v3' })), null);
  eq(AC.stationView(r({ hardware: 'heltec-v3', installation: 'mast' }), null).rows, [['Installation', 'Mast']]);
});

test('#1017 admin queue: the hardware reads as its label once the catalogue is there', () => {
  const c = { status: 'proven', detailsOp: 'set', details: { antennaType: 'omni', hardware: 'heltec-v3' } };
  eq(AC.adminParts(c, HW_ENTRIES).lines[0].text, 'Omni · hardware Heltec v3 · ESP32-S3 · SX1262');
  eq(AC.adminParts({ status: 'pending', detailsOp: 'set', details: { hardware: 'other', hardwareModel: 'CT62' } }, HW_ENTRIES).lines[0].text,
    'hardware Other · model CT62');
  // An unknown key (or no catalogue) is shown as given.
  eq(AC.adminParts({ status: 'proven', detailsOp: 'set', details: { hardware: 'no-such-board' } }, HW_ENTRIES).lines[0].text, 'hardware no-such-board');
  eq(AC.adminParts(c).lines[0].text, 'Omni · hardware heltec-v3');
  const ACD = loadWithDom();
  const li = ACD.renderAdminRow({ id: '4444444444444444', pubkey: 'a'.repeat(64), name: 'x', status: 'proven', heightM: null, detailsOp: 'set',
    details: { hardware: 'heltec-v4' } }, HW_ENTRIES);
  assert.ok(li.textContent.includes('Station details: hardware Heltec v4 · ESP32-S3 · SX1262'), li.textContent);
});

test('#1017 adminNeedsHardware: the admin list asks the catalogue only for a claim with hardware', () => {
  assert.strictEqual(AC.adminNeedsHardware([{ detailsOp: 'set', details: { antennaType: 'omni' } }, { heightOp: 'set' }]), false);
  assert.strictEqual(AC.adminNeedsHardware([{ detailsOp: 'set', details: { hardware: 'heltec-v3' } }]), true);
  assert.strictEqual(AC.adminNeedsHardware([{ detailsOp: 'clear', details: { hardware: 'heltec-v3' } }]), false);
  assert.strictEqual(AC.adminNeedsHardware([]), false);
  assert.strictEqual(AC.adminNeedsHardware(null), false);
});

test('#1017 observerPrefill: the observer route by the upper-case key, and its line', () => {
  assert.strictEqual(AC.observerPath('ab'.repeat(32)), '/observers/' + 'AB'.repeat(32));
  // A key the picker offers, and only for an empty field.
  eq(AC.observerPrefill({ model: 'Heltec V4.3 OLED', hardware: 'heltec-v4' }, HW_ENTRIES),
    { key: 'heltec-v4', text: 'Reported by this node: “Heltec V4.3 OLED” → Heltec v4 · ESP32-S3 · SX1262' });
  assert.strictEqual(AC.observerPrefill({ model: 'Generic ESP32' }, HW_ENTRIES), null);
  assert.strictEqual(AC.observerPrefill({ model: 'X', hardware: 'no-such-board' }, HW_ENTRIES), null);
  assert.strictEqual(AC.observerPrefill({ model: 'X', hardware: 'lilygo-t-deck-pro' }, HW_ENTRIES), null, 'a GUI-only device is not offered');
  assert.strictEqual(AC.observerPrefill(null, HW_ENTRIES), null);
  assert.strictEqual(AC.observerPrefill({ hardware: 'heltec-v4' }, null), null);
  // No model string: the label alone.
  eq(AC.observerPrefill({ hardware: 'heltec-v4' }, HW_ENTRIES).text, 'Reported by this node: Heltec v4 · ESP32-S3 · SX1262');
});

// #1017 M3: the radio, direction and power fields have no form inputs yet
// (M4). A details set replaces every field, so the form carries the
// approved values forward, each only while its cross-field rule still holds.
const M3_ALL = { txPowerDbm: 27.5, cableLossDb: 0, azimuthDeg: 0, beamwidthDeg: 40, batteryWh: 33.3, solarW: 20 };
test('#1017 M3 keptStationFields: the six numbers from /station, nothing else', () => {
  eq(AC.keptStationFields({ details: Object.assign({ antennaType: 'yagi', contactPublic: 'x', gainDbi: 6 }, M3_ALL) }), M3_ALL);
  eq(AC.keptStationFields({ details: { txPowerDbm: '27', azimuthDeg: NaN, solarW: Infinity, batteryWh: null } }), {});
  eq(AC.keptStationFields({ stale: true, details: M3_ALL }), {});
  eq(AC.keptStationFields(null), {});
  eq(AC.keptStationFields({ details: null }), {});
});

test('#1017 M3 buildClaimBody carries kept values only while their rule holds', () => {
  const all = DET({ antennaType: 'yagi', power: { mains: true, solar: true, battery: true }, kept: M3_ALL });
  eq(AC.buildClaimBody({ details: all }).body.details, { antennaType: 'yagi', power: ['mains', 'solar', 'battery'],
    txPowerDbm: 27.5, cableLossDb: 0, azimuthDeg: 0, beamwidthDeg: 40, batteryWh: 33.3, solarW: 20 });
  // Panel keeps the direction; omni, other and none drop it with the beamwidth.
  assert.strictEqual(AC.buildClaimBody({ details: DET({ antennaType: 'panel', kept: M3_ALL }) }).body.details.azimuthDeg, 0);
  for (const t of ['omni', 'other', '']) {
    const d = AC.buildClaimBody({ details: DET({ antennaType: t, gainRaw: '3', kept: M3_ALL }) }).body.details;
    assert.ok(!('azimuthDeg' in d) && !('beamwidthDeg' in d), t + ' kept a direction: ' + JSON.stringify(d));
    assert.strictEqual(d.txPowerDbm, 27.5);
    assert.strictEqual(d.cableLossDb, 0);
  }
  // No azimuth, no beamwidth.
  eq(AC.buildClaimBody({ details: DET({ antennaType: 'yagi', kept: { beamwidthDeg: 40 } }) }).body, { details: { antennaType: 'yagi' } });
  // Battery and panel watts follow their power box.
  const b = AC.buildClaimBody({ details: DET({ power: { battery: true }, kept: M3_ALL }) }).body.details;
  assert.ok(b.batteryWh === 33.3 && !('solarW' in b), JSON.stringify(b));
  const s = AC.buildClaimBody({ details: DET({ power: { solar: true }, kept: M3_ALL }) }).body.details;
  assert.ok(s.solarW === 20 && !('batteryWh' in s), JSON.stringify(s));
  const m = AC.buildClaimBody({ details: DET({ power: { mains: true }, kept: M3_ALL }) }).body.details;
  assert.ok(!('solarW' in m) && !('batteryWh' in m), JSON.stringify(m));
  // Kept values alone make a non-empty set; none kept changes nothing.
  eq(AC.buildClaimBody({ details: DET({ kept: { txPowerDbm: -9 } }) }).body, { details: { txPowerDbm: -9 } });
  eq(AC.buildClaimBody({ details: DET({ gainRaw: '3', kept: {} }) }).body, { details: { gainDbi: 3 } });
  eq(AC.buildClaimBody({ details: DET({ gainRaw: '3' }) }).body, { details: { gainDbi: 3 } });
  // A clear never carries them.
  eq(AC.buildClaimBody({ details: { op: 'clear', kept: M3_ALL } }).body, { clearDetails: true });
});

// ── #1300 M1: Wh, not mAh ────────────────────────────────────────────────
test('#1300 LIION_NOMINAL_V is the one 3.6 V factor', () => {
  assert.strictEqual(AC.LIION_NOMINAL_V, 3.6);
  assert.strictEqual(AC.BATTERY_WH_HINT, 'Wh, not mAh. For Li-ion: mAh \u00d7 3.6 V \u00f7 1000 \u2248 Wh (13400 mAh \u2248 48.2 Wh).');
});

// #1302 M2: the catalogue's P1-Pro kit and the #1300 mAh suggestion use one
// factor (plan D1), so 4 × 3350 mAh is 48.2 Wh in both places, and the kit's
// numbers are values the form's own Save accepts.
test('#1302 M2: the P1-Pro kit agrees with LIION_NOMINAL_V and mahSuggestion, and the form accepts its values', () => {
  const p1 = HW_ENTRIES.find((e) => e.key === 'seeed-sensecap-solar-p1');
  const pro = p1 && (p1.kits || []).find((k) => k.id === 'p1-pro');
  assert.ok(pro, 'no p1-pro kit in the catalogue');
  assert.strictEqual(pro.battery.cellV, AC.LIION_NOMINAL_V);
  const sg = AC.mahSuggestion(String(pro.battery.cells * pro.battery.cellMah));
  assert.strictEqual(sg.mah, 13400);
  assert.strictEqual(sg.wh, pro.batteryWh);
  for (const k of p1.kits) {
    const raw = {};
    if (k.batteryWh != null) raw.batteryWh = String(k.batteryWh);
    if (k.solarW != null) raw.solarW = String(k.solarW);
    const want = {};
    if (k.batteryWh != null) want.batteryWh = k.batteryWh;
    if (k.solarW != null) want.solarW = k.solarW;
    eq(AC.parseStationFields(raw), { values: want }, k.id);
  }
});

test('#1300 mahSuggestion: above 5000 or with a mAh unit is mAh, and blocks', () => {
  const want = { mah: 13400, wh: 48.2, blocking: true };
  for (const raw of ['13400', ' 13400 ', '13400 mAh', '13400mAh', '13400 MAH', '13 400', '13\u00a0400 mah', '13400,0', '13400.0', 13400]) {
    eq(AC.mahSuggestion(raw), want, JSON.stringify(raw));
  }
  eq(AC.mahSuggestion('5001'), { mah: 5001, wh: 18, blocking: true });
  eq(AC.mahSuggestion('20000'), { mah: 20000, wh: 72, blocking: true });
  // A unit blocks below 5000 too: the unit text is never saved.
  eq(AC.mahSuggestion('1280 mAh'), { mah: 1280, wh: 4.6, blocking: true });
  eq(AC.mahSuggestion('300mAh'), { mah: 300, wh: 1.1, blocking: true });
});

test('#1300 mahSuggestion: a whole number from 500 to 5000 gets a soft note', () => {
  eq(AC.mahSuggestion('1280'), { mah: 1280, wh: 4.6, blocking: false, savesWh: 1280 });
  eq(AC.mahSuggestion('500'), { mah: 500, wh: 1.8, blocking: false, savesWh: 500 });
  eq(AC.mahSuggestion('5000'), { mah: 5000, wh: 18, blocking: false, savesWh: 5000 });
  eq(AC.mahSuggestion('1280,0'), { mah: 1280, wh: 4.6, blocking: false, savesWh: 1280 });
});

// Review PR#1323 N2: Save refuses a digit group, so its note blocks too.
test('#1300 mahSuggestion: digit groups from 500 to 5000 block, like Save', () => {
  eq(AC.mahSuggestion('2 000'), { mah: 2000, wh: 7.2, blocking: true });
  eq(AC.mahSuggestion('1 280'), { mah: 1280, wh: 4.6, blocking: true });
  eq(AC.mahSuggestion('1\u202f280'), { mah: 1280, wh: 4.6, blocking: true });
  // The note blocks exactly when Save refuses the field.
  for (const raw of ['13400', '5001', '2 000', '1 280', '1280 mAh', '13400,0', '1280', '500', '5000', '1280,0', '13.400', '13,400', '3.350', '1.000']) {
    const s = AC.mahSuggestion(raw);
    assert(s, JSON.stringify(raw));
    assert.strictEqual(s.blocking, !!AC.parseStationFields({ batteryWh: raw }).error, JSON.stringify(raw));
  }
});

// Review PR#1323 N1: "13.400" and "13,400" are 13400 mAh to most owners,
// but Save takes them as 13.4 Wh. They get a note that says so, and Use.
test('#1300 mahSuggestion: dot or comma thousands are read as mAh', () => {
  eq(AC.mahSuggestion('13.400'), { mah: 13400, wh: 48.2, blocking: false, savesWh: 13.4 });
  eq(AC.mahSuggestion('13,400'), { mah: 13400, wh: 48.2, blocking: false, savesWh: 13.4 });
  eq(AC.mahSuggestion('13.400 mAh'), { mah: 13400, wh: 48.2, blocking: true });
  eq(AC.mahSuggestion('1.000'), { mah: 1000, wh: 3.6, blocking: false, savesWh: 1 });
  eq(AC.mahSuggestion('100.000'), { mah: 100000, wh: 360, blocking: false, savesWh: 100 });
  // Not a 0.1 step: Save refuses it, so the note blocks.
  eq(AC.mahSuggestion('3.350'), { mah: 3350, wh: 12.1, blocking: true });
  eq(AC.mahSuggestion('3,350'), { mah: 3350, wh: 12.1, blocking: true });
  for (const raw of ['13.40', '13.4000', '10.000.000', '13.400,5', '13.400.0', '1,000.5', '13.400 000', '.400', '13.400.']) {
    assert.strictEqual(AC.mahSuggestion(raw), null, JSON.stringify(raw));
  }
  assert.strictEqual(AC.mahSuggestionText(AC.mahSuggestion('13.400')), 'Saves as 13.4 Wh. If you meant 13400 mAh, that is about 48.2 Wh.');
  assert.strictEqual(AC.mahSuggestionText(AC.mahSuggestion('3.350')), '3350 looks like mAh. At 3.6 V that is about 12.1 Wh.');
  // What the note says Save takes is what Save takes.
  eq(AC.parseStationFields({ batteryWh: '13.400' }), { values: { batteryWh: 13.4 } });
  eq(AC.parseStationFields({ batteryWh: '13,400' }), { values: { batteryWh: 13.4 } });
});

test('#1300 mahSuggestion: Wh values and nonsense give nothing', () => {
  for (const raw of ['48.2', '48,2', '100', '0.5', '499', '499.0', '', '   ', null, undefined, '5000.5', '1280.5', 'abc', '-13400', '13400 Wh',
    '13400 mA', '1e5', '0x10', '1,000.5', '13 4000', '10 mAh', '0 mAh', '2000000 mAh', '99999999']) {
    assert.strictEqual(AC.mahSuggestion(raw), null, JSON.stringify(raw));
  }
});

test('#1300 mahSuggestionText says what was read and the Wh it gives', () => {
  assert.strictEqual(AC.mahSuggestionText(AC.mahSuggestion('13400')), '13400 looks like mAh. At 3.6 V that is about 48.2 Wh.');
  assert.strictEqual(AC.mahSuggestionText(AC.mahSuggestion('13400 mAh')), '13400 looks like mAh. At 3.6 V that is about 48.2 Wh.');
  assert.strictEqual(AC.mahSuggestionText(AC.mahSuggestion('1280')), 'If 1280 is mAh, that is about 4.6 Wh.');
  assert.strictEqual(AC.mahSuggestionText(AC.mahSuggestion('5000')), 'If 5000 is mAh, that is about 18.0 Wh.');
  assert.strictEqual(AC.mahSuggestionText(null), '');
});

test('#1300 the Wh field itself is unchanged: 13400 and a unit are still refused, 5000 still saves', () => {
  const range = 'Battery capacity must be 0.1 to 5000 Wh, in steps of 0.1.';
  eq(AC.parseStationFields({ batteryWh: '13400' }), { error: range, field: 'batteryWh' });
  eq(AC.parseStationFields({ batteryWh: '13400 mAh' }), { error: range, field: 'batteryWh' });
  eq(AC.parseStationFields({ batteryWh: '1280' }), { values: { batteryWh: 1280 } });
  eq(AC.parseStationFields({ batteryWh: '5000' }), { values: { batteryWh: 5000 } });
  // The suggestion's Wh always saves as it is.
  for (const raw of ['13400', '500', '5000', '300 mAh', '1388888 mAh']) {
    const s = AC.mahSuggestion(raw);
    if (!s) continue;
    eq(AC.parseStationFields({ batteryWh: s.wh.toFixed(1) }), { values: { batteryWh: s.wh } }, raw);
  }
});

test('#1017 M3 adminParts lists the radio, direction and power values the administrator approves', () => {
  const c = { status: 'proven', detailsOp: 'set', details: Object.assign({ antennaType: 'yagi', power: ['solar', 'battery'] }, M3_ALL) };
  eq(AC.adminParts(c).lines[0].text,
    'Yagi · Solar + Battery · TX 27.5 dBm at the antenna port · cable loss 0.0 dB · direction 0° · beamwidth 40° · battery 33.3 Wh · solar panel 20.0 W');
  // Absent or non-numeric values add nothing.
  const d = { status: 'proven', detailsOp: 'set', details: { antennaType: 'omni', txPowerDbm: '30', azimuthDeg: null } };
  eq(AC.adminParts(d).lines[0].text, 'Omni');
});

// ── #1302 M3: filling battery and solar from the kit ─────────────────────
// applyKit is the form's rule (plan D4 on #1300): only empty, untouched
// fields are filled; a filled value the owner has not touched since is
// "auto" and follows the next kit; the power boxes are ticked (and an auto
// tick taken back) only while the owner has not touched the power row.
const P1_KITS = HW_ENTRIES.find((e) => e.key === 'seeed-sensecap-solar-p1').kits;
const KIT_P1 = P1_KITS.find((k) => k.id === 'p1');
const KIT_PRO = P1_KITS.find((k) => k.id === 'p1-pro');
const PRO_BAT_NOTE = 'Filled in from the P1-Pro spec (4 × 3350 mAh at 3.6 V). Change it if you modified the node.';
const PRO_SOL_NOTE = 'Filled in from the P1-Pro spec (5 W panel). Change it if you modified the node.';
const P1_SOL_NOTE = 'Filled in from the P1 spec (5 W panel). Change it if you modified the node.';
function kitState(o) {
  o = o || {};
  return {
    values: Object.assign({ batteryWh: '', solarW: '' }, o.values),
    touched: Object.assign({ batteryWh: false, solarW: false }, o.touched),
    auto: Object.assign({ batteryWh: false, solarW: false }, o.auto),
    power: Object.assign({ battery: false, solar: false }, o.power),
    powerTouched: !!o.powerTouched,
    powerAuto: Object.assign({ battery: false, solar: false }, o.powerAuto)
  };
}
// applyKit with the page's note text (noteOf is injected, review N4 on
// PR #1353).
const applyKit = (st, kit) => AC.applyKit(st, kit, HWM.kitNote);
// next applies a result to a state, as the form does.
function next(st, r) {
  const s = JSON.parse(JSON.stringify(st));
  Object.assign(s.values, r.set);
  Object.assign(s.power, r.tick);
  s.auto = r.auto;
  s.powerAuto = r.powerAuto;
  return s;
}

test('#1302 M3 applyKit: the P1-Pro on empty fields fills 48.2 and 5.0 and ticks Battery and Solar', () => {
  eq(applyKit(kitState(), KIT_PRO), {
    set: { batteryWh: '48.2', solarW: '5.0' },
    tick: { battery: true, solar: true },
    notes: { batteryWh: PRO_BAT_NOTE, solarW: PRO_SOL_NOTE },
    auto: { batteryWh: true, solarW: true },
    powerAuto: { battery: true, solar: true }
  });
  // The filled values are what the form's own Save accepts.
  eq(AC.parseStationFields({ batteryWh: '48.2', solarW: '5.0' }), { values: { batteryWh: 48.2, solarW: 5 } });
});

test('#1302 M3 applyKit: a value the owner typed stays, also an emptied one; only the other field fills', () => {
  const r = applyKit(kitState({ values: { batteryWh: '30' }, touched: { batteryWh: true } }), KIT_PRO);
  eq(r.set, { solarW: '5.0' });
  eq(r.notes, { batteryWh: '', solarW: PRO_SOL_NOTE });
  eq(r.auto, { batteryWh: false, solarW: true });
  eq(r.tick, { solar: true });
  // Typed and then cleared again: still the owner's.
  eq(applyKit(kitState({ touched: { batteryWh: true, solarW: true } }), KIT_PRO).set, {});
  // A pre-filled (/station) value is not empty: it is kept too.
  eq(applyKit(kitState({ values: { batteryWh: '100.0', solarW: '20.0' }, power: { battery: true, solar: true } }), KIT_PRO),
    { set: {}, tick: {}, notes: { batteryWh: '', solarW: '' }, auto: { batteryWh: false, solarW: false }, powerAuto: { battery: false, solar: false } });
});

test('#1302 M3 applyKit: a power row the owner touched is not changed, the fields still fill', () => {
  const r = applyKit(kitState({ power: { battery: false, solar: true }, powerTouched: true }), KIT_PRO);
  eq(r.tick, {});
  eq(r.powerAuto, { battery: false, solar: false });
  eq(r.set, { batteryWh: '48.2', solarW: '5.0' });
  // A box ticked before (the /station pre-fill) is not the kit's: never taken back.
  const pre = applyKit(kitState({ power: { battery: true } }), KIT_PRO);
  eq(pre.tick, { solar: true });
  eq(pre.powerAuto, { battery: false, solar: true });
  eq(applyKit(next(kitState({ power: { battery: true } }), pre), null).tick, { solar: false });
});

test('#1302 M3 applyKit: auto values follow a switch from the P1-Pro to the P1 (battery cleared, solar 5)', () => {
  const pro = next(kitState(), applyKit(kitState(), KIT_PRO));
  const r = applyKit(pro, KIT_P1);
  eq(r.set, { batteryWh: '' });
  eq(r.tick, { battery: false });
  eq(r.notes, { batteryWh: '', solarW: P1_SOL_NOTE });
  eq(r.auto, { batteryWh: false, solarW: true });
  eq(r.powerAuto, { battery: false, solar: true });
  // And back: the battery fills again.
  eq(applyKit(next(pro, r), KIT_PRO).set, { batteryWh: '48.2' });
});

test('#1302 M3 applyKit: an auto value the owner edited is theirs', () => {
  const pro = next(kitState(), applyKit(kitState(), KIT_PRO));
  pro.values.batteryWh = '50';
  pro.touched.batteryWh = true;
  const r = applyKit(pro, KIT_P1);
  eq(r.set, {});
  eq(r.auto, { batteryWh: false, solarW: true });
  // Its box stays: the battery value is still there.
  eq(r.tick, {});
});

test('#1302 M3 applyKit: hardware without kits and "Neither / modified" fill nothing and clear auto values only', () => {
  eq(applyKit(kitState(), null),
    { set: {}, tick: {}, notes: { batteryWh: '', solarW: '' }, auto: { batteryWh: false, solarW: false }, powerAuto: { battery: false, solar: false } });
  const pro = next(kitState(), applyKit(kitState(), KIT_PRO));
  const r = applyKit(pro, null);
  eq(r.set, { batteryWh: '', solarW: '' });
  eq(r.tick, { battery: false, solar: false });
  eq(r.notes, { batteryWh: '', solarW: '' });
  // An owner's value next to an auto one: only the auto one goes.
  const mixed = next(kitState({ values: { batteryWh: '30' }, touched: { batteryWh: true } }),
    applyKit(kitState({ values: { batteryWh: '30' }, touched: { batteryWh: true } }), KIT_PRO));
  eq(applyKit(mixed, null).set, { solarW: '' });
  // A kit with no numbers at all fills nothing either.
  eq(applyKit(kitState(), { id: 'x', name: 'X' }).set, {});
});

test('#1302 M3 applyKit: the note text comes from noteOf, asked only for the filled fields; none without it', () => {
  const asked = [];
  const r = AC.applyKit(kitState({ values: { batteryWh: '30' }, touched: { batteryWh: true } }), KIT_PRO,
    (k, f) => { asked.push([k.id, f]); return 'note ' + f; });
  eq(asked, [['p1-pro', 'solarW']]);
  eq(r.notes, { batteryWh: '', solarW: 'note solarW' });
  const bare = AC.applyKit(kitState(), KIT_PRO);
  eq(bare.notes, { batteryWh: '', solarW: '' });
  eq(bare.set, { batteryWh: '48.2', solarW: '5.0' });
});

// Review I1 on PR #1353 (plan D4 and M3 on #1300): only the owner's own
// choice of a one-kit entry chooses its kit; the observer's "Use" offers
// the Kit row and never fills by itself.
test('#1302 M3 kitOnEntry: a one-kit entry the owner picks chooses its kit; "Use" chooses none', () => {
  const ONE = [{ id: 'only', batteryWh: 25.9, solarW: 3 }];
  eq(AC.kitOnEntry(ONE, 'pick'), 'only');
  eq(AC.kitOnEntry(ONE, 'use'), '');
  eq(AC.kitOnEntry(P1_KITS, 'pick'), '');
  eq(AC.kitOnEntry(P1_KITS, 'use'), '');
  eq(AC.kitOnEntry([], 'pick'), '');
  // "Use" on the one-kit entry with empty fields: nothing chosen, so the
  // form hears no kit and fills nothing.
  const r = applyKit(kitState(), null);
  eq(r.set, {});
  eq(r.tick, {});
});

// ── #1017 M6: station photos ─────────────────────────────────────────────
const PHOTO = { id: '0123456789abcdef', width: 1600, height: 1200, approvedAt: Date.UTC(2026, 11, 1) };

test('configFlags: photos only with station details and the server saying so', () => {
  eq(AC.configFlags({ enabled: true, detailsEnabled: true, photosEnabled: true }), { enabled: true, detailsEnabled: true, photosEnabled: true });
  eq(AC.configFlags({ enabled: true, detailsEnabled: false, photosEnabled: true }), { enabled: true, detailsEnabled: false, photosEnabled: false });
  eq(AC.configFlags({ enabled: false, detailsEnabled: true, photosEnabled: true }), { enabled: false, detailsEnabled: false, photosEnabled: false });
  eq(AC.configFlags({ enabled: true, detailsEnabled: true, photosEnabled: 'yes' }), { enabled: true, detailsEnabled: true, photosEnabled: false });
  eq(AC.configFlags({ enabled: true, detailsEnabled: true }), { enabled: true, detailsEnabled: true, photosEnabled: false });
  eq(AC.configFlags(null), { enabled: false, detailsEnabled: false, photosEnabled: false });
});

test('photoUploadOffered: after the proof, for a claim that sets details, while photos are on', () => {
  const on = { photosEnabled: true };
  const details = { parts: { height: '', details: 'set' } };
  assert.strictEqual(AC.photoUploadOffered({ status: 'proven' }, details, on), true);
  assert.strictEqual(AC.photoUploadOffered({ status: 'approved' }, details, on), true);
  // Before the proof the server refuses the upload (409): nothing is offered.
  for (const st of ['queued', 'pending', 'rejected', 'expired', 'superseded', 'revoked', 'error', 'gone']) {
    assert.strictEqual(AC.photoUploadOffered({ status: st }, details, on), false, st);
  }
  assert.strictEqual(AC.photoUploadOffered({ status: 'approved' }, details, { photosEnabled: false }), false);
  assert.strictEqual(AC.photoUploadOffered({ status: 'approved' }, { parts: { height: 'set', details: '' } }, on), false);
  assert.strictEqual(AC.photoUploadOffered({ status: 'approved' }, { parts: { height: '', details: 'clear' } }, on), false);
  // Another tab made the claim: its parts are unknown, the server decides.
  assert.strictEqual(AC.photoUploadOffered({ status: 'approved' }, null, on), true);
  assert.strictEqual(AC.photoUploadOffered(null, details, on), false);
});

test('stationView carries the approved photos; photos alone still make a block', () => {
  const r = { details: { antennaType: 'omni' }, approvedAt: 5, photos: [PHOTO, { id: 'bad', width: 1, height: 1 }] };
  eq(AC.stationView(r).photos, [PHOTO]);
  eq(AC.stationView({ details: { antennaType: 'omni' }, approvedAt: 5 }).photos, []);
  const only = AC.stationView({ details: {}, approvedAt: 5, photos: [PHOTO] });
  assert.ok(only, 'details with photos only gave no block');
  eq(only.rows, []);
  eq(only.photos, [PHOTO]);
  assert.strictEqual(AC.stationView({ details: {}, approvedAt: 5 }), null);
  assert.strictEqual(AC.stationView({ details: { antennaType: 'omni' }, stale: true, photos: [PHOTO] }), null);
});

test('buildClaimBody: "keep my photos" sends photo:"keep", only with a details set', () => {
  const set = (keepPhotos) => ({ height: { op: 'keep' }, details: { op: 'set', antennaType: 'omni', keepPhotos } });
  eq(AC.buildClaimBody(set(true)).body, { details: { antennaType: 'omni' }, photo: 'keep' });
  eq(AC.buildClaimBody(set(false)).body, { details: { antennaType: 'omni' } });
  eq(AC.buildClaimBody(set(undefined)).body, { details: { antennaType: 'omni' } });
  eq(AC.buildClaimBody({ height: { op: 'keep' }, details: { op: 'clear', keepPhotos: true } }).body, { clearDetails: true });
  eq(AC.buildClaimBody({ height: { op: 'set', raw: '12' }, details: { op: 'keep', keepPhotos: true } }).body, { heightM: 12 });
});

test('the admin Photos view is its own link, next to the claim filters', () => {
  assert.strictEqual(AC.parseFilter('photos'), 'photos');
  assert.strictEqual(AC.adminHash('photos'), '#/tools/antenna-claims?filter=photos');
  eq(AC.ADMIN_VIEWS.map(([f]) => f), AC.FILTERS.map(([f]) => f).concat(['photos']));
});

// Review PR#1102 F6: an unknown photo count (the /station answer not yet
// there, or failed) keeps the photos; a known one follows the box.
test('keepPhotosChoice keeps photos while /station is unknown, else follows the box', () => {
  assert.strictEqual(AC.keepPhotosChoice(false, false, true), true);
  assert.strictEqual(AC.keepPhotosChoice(false, false, false), true);
  assert.strictEqual(AC.keepPhotosChoice(true, true, true), true);
  assert.strictEqual(AC.keepPhotosChoice(true, true, false), false);
  assert.strictEqual(AC.keepPhotosChoice(true, false, true), false);
  // buildClaimBody turns it into photo "keep" for a details set only.
  const det = { op: 'set', antennaType: 'omni', gainRaw: '', power: {}, installation: '', contactPublic: '', contactAdmin: '' };
  const kept = AC.buildClaimBody({ height: { op: 'keep' }, details: Object.assign({ keepPhotos: AC.keepPhotosChoice(false, false, true) }, det) });
  assert.strictEqual(kept.body && kept.body.photo, 'keep', JSON.stringify(kept));
});

// Review PR#1102 F7: an owner view's uploaders are destroyed once, when the
// view is drawn again, started over or left.
test('disposeUploaders destroys each tracked uploader once and forgets it', () => {
  const view = {};
  let n = 0;
  const u = { destroy() { n++; } };
  assert.strictEqual(AC.trackUploader(view, u), u);
  assert.strictEqual(AC.trackUploader(view, null), null);
  AC.trackUploader(view, { destroy() { n++; } });
  AC.disposeUploaders(view);
  assert.strictEqual(n, 2);
  AC.disposeUploaders(view);
  assert.strictEqual(n, 2);
  AC.disposeUploaders({});
});

// Review PR#1102 F2: a disabled button is dimmed in a photo row only; the
// claim rows keep their look while a decision is in flight (#898 PR#908 F7).
test('antenna-claims.css dims disabled buttons in photo rows only', () => {
  const css = fs.readFileSync(path.join(__dirname, 'public', 'antenna-claims.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = css.split('}').map(r => r.split('{')[0].trim()).filter(r => /:disabled/.test(r) && /\.ac-item-actions/.test(r));
  assert.ok(rules.length > 0, 'no disabled rule for the admin actions');
  for (const r of rules) for (const sel of r.split(',')) assert.ok(/\.ac-photo-item\b/.test(sel), 'unscoped: ' + sel.trim());
});

(async () => {
  for (const t of tests) {
    try {
      await t.fn();
      passed++;
      console.log('  ✓ ' + t.name);
    } catch (e) {
      console.error('  ✗ ' + t.name + '\n    ' + ((e && e.stack) || e));
      process.exit(1);
    }
  }
  console.log('\ntest-antenna-claims.js: ' + passed + ' passed');
})();
