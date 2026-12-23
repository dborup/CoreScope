#!/usr/bin/env node
/* Unit tests for the admin console's node overview (admin-console/overview.js).
 *
 * Under the node picker, a folded section shows what MeshView knows of the
 * chosen node, read through the console's own listener with the
 * view kit (data.js): the node, its clock, the gateway's telemetry,
 * the neighbours MeshView knows and the observers that hear it directly.
 * It reads nothing until it is opened. Everything is set as text. The data
 * below has the shape of real answers (from a live CoreScope).
 */
'use strict';

const assert = require('assert');
const OV = require('./admin-console/overview.js');
const D = require('./admin-console/data.js');
const { fakeWin, deferred, settle } = require('./tests/admin-console-fakes.js');
const MR = require('./public/mesh-remote.js');
const MS = require('./public/mesh-session.js');

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push([name, fn]); }

const EVIL = '<img src=x onerror=alert(1)>';
const HILL = 'b3922ffaef27ee0a3aff04ffa07bea840e3e65bd5a814e67130a11970b806e36';
const VALLEY = 'cd'.repeat(32);
const RABBIT = '7e7b0251983be77eae32e29b8301cd749fbaafd895ea35841ff4cd043b6c736b';
const NOW = Date.UTC(2026, 11, 10, 12, 20, 0);
const iso = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');

const NODE = {
  public_key: HILL, name: 'RAKetten', role: 'repeater', first_seen: '2026-12-07T20:30:24Z', last_heard: iso(NOW - 13 * 60000),
  last_seen: '2026-12-01T00:00:00Z', lat: 0, lon: 0, estimated_lat: 56.15773012891464, estimated_lon: 10.215407407705055,
  battery_mv: null, temperature_c: null, relay_active: true, relay_count_24h: 2027,
};
const NEIGHBOURS = {
  node: HILL, total_observations: 8208,
  neighbors: [
    { pubkey: 'f9f5d0e9687438e1df6d2defa81727194cac27ab32cce873a71846230df8eea3', prefix: 'f9f5', name: 'RAK4631 Repeater', role: 'repeater',
      score: 0.61, last_seen: iso(NOW - 3600000), avg_snr: 13.9, ambiguous: false },
    { pubkey: RABBIT, prefix: 'b392', name: 'rabbit', role: 'repeater', score: 0.9997989697225385, last_seen: iso(NOW - 8 * 60000),
      avg_snr: 11.089049132241506, ambiguous: false },
    { pubkey: null, prefix: '33e3', name: null, role: null, score: 0.2, last_seen: null, avg_snr: null, ambiguous: true },
  ],
};
const SKEW = { pubkey: HILL, recentMedianSkewSec: -6.3, severity: 'ok', lastSkewSec: -2.8 };
const TELEMETRY = { enabled: true, firmware: { version: 'v1.19.0-a292187', at: Math.floor((NOW - 2 * 3600000) / 1000) } };
const OBSERVERS = { observers: [{ observer_id: RABBIT.toUpperCase(), observer_name: 'rabbit', packetCount: 812, avgSnr: 11.8, avgRssi: -82 }] };

// --- what the section says ---

test('tempText: one decimal in °C within -60 to 120; a dash otherwise', () => {
  assert.strictEqual(OV.tempText(21.44), '21.4 °C');
  assert.strictEqual(OV.tempText('-5'), '-5.0 °C');
  for (const v of [null, undefined, '', 'x', 121, -61, NaN]) assert.strictEqual(OV.tempText(v), '—', String(v));
});

test('skewText: behind or ahead of MeshView\'s clock in s, min, h or days, with the severity word', () => {
  assert.strictEqual(OV.skewText(-6.3, 'ok'), '6 s behind MeshView\'s clock (ok)');
  assert.strictEqual(OV.skewText(0.4, 'ok'), 'in step with MeshView\'s clock (ok)');
  assert.strictEqual(OV.skewText(125, 'warning'), '2 min ahead of MeshView\'s clock (warning)');
  assert.strictEqual(OV.skewText(-7200, 'critical'), '2 h behind MeshView\'s clock (critical)');
  assert.strictEqual(OV.skewText(172799, 'critical'), '48 h ahead of MeshView\'s clock (critical)');
  assert.strictEqual(OV.skewText(259200, 'critical'), '3 days ahead of MeshView\'s clock (critical)');
  assert.strictEqual(OV.skewText(-80855143.8, 'absurd'), '936 days behind MeshView\'s clock (absurd)');
  assert.strictEqual(OV.skewText(-6.3, EVIL), '6 s behind MeshView\'s clock', 'a severity that is not a plain word is left out');
  assert.strictEqual(OV.skewText(-6.3, 'some_new'), '6 s behind MeshView\'s clock (some new)', 'another plain word as words');
  for (const v of [null, undefined, '', 'x']) assert.strictEqual(OV.skewText(v, 'ok'), '—');
});

// no_clock is MeshView's word for a node almost none of whose recent
// adverts were within 1 h of its clock (clock_skew.go), whatever the
// offset: more than 24 h off is the RTC-reset range, a clock not set; up
// to 24 h it is set, only far off. bimodal_clock: recent
// adverts some of which had times far off. Both are said in words.
test('skewText: a clock that is not set, one far off, and an unsteady one, in words', () => {
  assert.strictEqual(OV.skewText(-81116000, 'no_clock'), 'not set (939 days behind MeshView\'s clock)');
  assert.strictEqual(OV.skewText(40000000, 'no_clock'), 'not set (463 days ahead of MeshView\'s clock)');
  assert.strictEqual(OV.skewText(-86401, 'no_clock'), 'not set (24 h behind MeshView\'s clock)', 'just over 24 h');
  assert.strictEqual(OV.skewText(86401, 'no_clock'), 'not set (24 h ahead of MeshView\'s clock)');
  assert.strictEqual(OV.skewText(-86400, 'no_clock'), 'far off (24 h behind MeshView\'s clock)', '24 h is not the reset range');
  assert.strictEqual(OV.skewText(86400, 'no_clock'), 'far off (24 h ahead of MeshView\'s clock)');
  assert.strictEqual(OV.skewText(-7200, 'no_clock'), 'far off (2 h behind MeshView\'s clock)');
  assert.strictEqual(OV.skewText(3000, 'no_clock'), 'far off (50 min ahead of MeshView\'s clock)');
  assert.strictEqual(OV.SKEW_UNSET_SEC, 86400, 'MeshView\'s rtcResetOutlierThresholdSec');
  for (const v of [null, undefined, '', 'x']) assert.strictEqual(OV.skewText(v, 'no_clock'), 'not set', String(v));
  assert.strictEqual(OV.skewText(-6.3, 'bimodal_clock'), '6 s behind MeshView\'s clock (unsteady: some recent adverts had times far off)');
  assert.strictEqual(OV.skewText(0.2, 'bimodal_clock'), 'in step with MeshView\'s clock (unsteady: some recent adverts had times far off)');
  assert.strictEqual(OV.skewText(null, 'bimodal_clock'), '—');
});

test('positionText: a known position, else MeshView\'s estimate, else a dash', () => {
  assert.strictEqual(OV.positionText({ lat: 56.1, lon: 10.2 }), '56.10000, 10.20000');
  assert.strictEqual(OV.positionText(NODE), '56.15773, 10.21541 (MeshView\'s estimate from its neighbours)');
  assert.strictEqual(OV.positionText({ lat: 0, lon: 0 }), '—');
  assert.strictEqual(OV.positionText({ lat: '56.1', lon: null }), '—');
  assert.strictEqual(OV.positionText({ lat: 91, lon: 10 }), '—');
});

test('firmwareText: the version the gateway last read and when; a dash without one', () => {
  assert.strictEqual(OV.firmwareText(D, TELEMETRY, NOW), 'v1.19.0-a292187, read 2 h ago');
  assert.strictEqual(OV.firmwareText(D, { firmware: { version: 'v'.repeat(80), at: null } }, NOW), 'v'.repeat(40) + ', read time unknown');
  for (const t of [null, {}, { firmware: null }, { firmware: { version: '' } }, { firmware: { version: 7 } }]) {
    assert.strictEqual(OV.firmwareText(D, t, NOW), '—', JSON.stringify(t));
  }
});

test('neighbourNote: how many there are, and how many of them are shown', () => {
  assert.strictEqual(OV.neighbourNote(3, 3), '3 neighbours, the most certain first.');
  assert.strictEqual(OV.neighbourNote(1, 1), '1 neighbour.');
  assert.strictEqual(OV.neighbourNote(12, 10), 'The 10 most certain of 12 neighbours.');
});

// relay_active is MeshView's window (relay_window_hours) with no packet
// relayed by the node seen, not the node's forwarding switch.
test('relayText: packets relayed in 24 h, or none seen in MeshView\'s window', () => {
  assert.strictEqual(OV.relayText(NODE), '2027 packets in 24 h');
  assert.strictEqual(OV.relayText({ relay_active: false, relay_count_24h: 0, relay_window_hours: 24 }), 'no relayed packets seen in 24 h');
  assert.strictEqual(OV.relayText({ relay_active: false, relay_window_hours: 1.5 }), 'no relayed packets seen in 1.5 h');
  assert.strictEqual(OV.relayText({ relay_active: false, relay_window_hours: 8760 }), 'no relayed packets seen in 8760 h');
  for (const h of [undefined, null, 0, -24, 'x', 8761, NaN]) {
    assert.strictEqual(OV.relayText({ relay_active: false, relay_window_hours: h }), 'no relayed packets seen recently', String(h));
  }
  assert.strictEqual(OV.relayText({}), '—');
  assert.strictEqual(OV.relayText({ relay_count_24h: 12 }), '—', 'a count without relay_active (not a repeater) is not said');
});

test('readText: the time the overview was read, on this device\'s clock (the view kit\'s clockText)', () => {
  assert.strictEqual(OV.readText(D, NOW), 'Read at ' + D.clockText(NOW) + '.');
  const early = new Date(2026, 0, 2, 3, 4, 5).getTime();
  assert.strictEqual(OV.readText(D, early), 'Read at 03:04:05.');
  for (const v of [null, undefined, 'x', NaN]) assert.strictEqual(OV.readText(D, v), '', String(v));
});

test('summaryRows: the node in words, last heard from last_heard before last_seen', () => {
  assert.deepStrictEqual(OV.summaryRows(D, NODE, SKEW, TELEMETRY, NOW), [
    ['Name', 'RAKetten'], ['Role', 'Repeater'], ['Public key', HILL], ['Last heard', '13 min ago'], ['First heard', '2 days ago'],
    ['Firmware', 'v1.19.0-a292187, read 2 h ago'], ['Position', '56.15773, 10.21541 (MeshView\'s estimate from its neighbours)'],
    ['Battery', '—'], ['Temperature', '—'], ['Clock', '6 s behind MeshView\'s clock (ok)'], ['Relayed', '2027 packets in 24 h'],
  ]);
  const bare = OV.summaryRows(D, { public_key: HILL.toUpperCase(), name: EVIL, last_seen: iso(NOW - 5 * 60000) }, null, null, NOW);
  assert.deepStrictEqual(bare.map((r) => r[1]), [EVIL, 'Unknown role', HILL, '5 min ago', 'time unknown', '—', '—', '—', '—', '—', '—']);
  assert.strictEqual(OV.summaryRows(D, { public_key: 'b392' }, null, null, NOW)[2][1], '—', 'not a full key');
});

test('neighbourRows: the most certain first, at most max, names or the key\'s start, ambiguous ones said', () => {
  const out = OV.neighbourRows(D, NEIGHBOURS, NOW, 10);
  assert.deepStrictEqual(out, { total: 3, rows: [
    ['rabbit', 'Repeater', '11.1 dB', '8 min ago'],
    ['RAK4631 Repeater', 'Repeater', '13.9 dB', '1 h ago'],
    ['33e3… (ambiguous)', 'Unknown role', '—', 'time unknown'],
  ] });
  assert.deepStrictEqual(OV.neighbourRows(D, NEIGHBOURS, NOW, 1).rows.map((r) => r[0]), ['rabbit']);
  assert.strictEqual(OV.neighbourRows(D, NEIGHBOURS, NOW, 1).total, 3);
  for (const d of [null, {}, { neighbors: 'x' }]) assert.deepStrictEqual(OV.neighbourRows(D, d, NOW, 10), { total: 0, rows: [] });
  assert.strictEqual(NEIGHBOURS.neighbors[0].name, 'RAK4631 Repeater', 'the answer is not reordered in place');
});

test('observerRows: each observer that hears the node directly, with packets and SNR', () => {
  assert.deepStrictEqual(OV.observerRows(D, OBSERVERS), [['rabbit', '812', '11.8 dB']]);
  assert.deepStrictEqual(OV.observerRows(D, { observers: [{ observer_id: RABBIT, observer_name: '', packetCount: 'x', avgSnr: null }] }),
    [[RABBIT.slice(0, 8) + '…', '—', '—']]);
  for (const d of [null, {}, { observers: 7 }]) assert.deepStrictEqual(OV.observerRows(D, d), []);
});

// MeshView's /api/nodes/{pk}/health: recentPackets, up to 20, the newest
// first, without their observations (store.go GetNodeHealth).
const PKT = (i, o) => Object.assign({ hash: 'a1b2c3d4e5f607' + String(i).padStart(2, '0'), timestamp: iso(NOW - (i + 1) * 60000),
  payload_type: 4, route_type: 1, observer_id: RABBIT, observer_name: 'rabbit', observation_count: 1, snr: 6.5, path_json: '[]' }, o);
const HEALTH = { stats: { totalPackets: 412 }, recentPackets: [PKT(0, { observer_name: EVIL, observation_count: 3, snr: 7.25, path_json: '["aa","bb"]' })]
  .concat(Array.from({ length: 11 }, (_, i) => PKT(i + 1))) };

test('packetRows: MeshView\'s recent packets of the node, the newest first, at most max, as text, each linked to MeshView', () => {
  const doc = fakeWin().document;
  const r = OV.packetRows(D, doc, HEALTH, NOW, 10, 'https://meshview.dk', MR.PAYLOAD_NAMES);
  assert.strictEqual(r.total, 412, 'MeshView\'s count in its window, not the answer\'s 20 at most');
  // Without a usable count, or one below the list: the list's length.
  for (const stats of [undefined, null, {}, { totalPackets: 'x' }, { totalPackets: 5 }, { totalPackets: -1 }, 7]) {
    assert.strictEqual(OV.packetRows(D, doc, Object.assign({}, HEALTH, { stats }), NOW, 10, '', null).total, 12, JSON.stringify(stats));
  }
  assert.strictEqual(OV.packetRows(D, doc, Object.assign({}, HEALTH, { stats: { totalPackets: '30' } }), NOW, 10, '', null).total, 30);
  assert.strictEqual(OV.packetRows(D, doc, Object.assign({}, HEALTH, { stats: { totalPackets: 30.4 } }), NOW, 10, '', null).total, 30, 'a whole count');
  assert.strictEqual(r.rows.length, 10);
  const [a, ...rest] = r.rows[0];
  assert.deepStrictEqual([a.tag, a.attrs.href, a.attrs.rel, a.attrs.target, a.textContent],
    ['a', 'https://meshview.dk/#/packets/a1b2c3d4e5f60700', 'noopener noreferrer', '_blank', 'ADVERT']);
  assert.deepStrictEqual(rest, ['1 min ago', EVIL + ' (heard 3 times)', '7.3 dB', '2'], 'node text as text');
  assert.deepStrictEqual(r.rows[1].slice(1), ['2 min ago', 'rabbit', '6.5 dB', '0']);
  // Without a link: the type as text. Odd fields: dashes, never a throw.
  const odd = OV.packetRows(D, doc, { recentPackets: [
    PKT(0, { hash: 'not/a/hash', payload_type: 2, observer_name: '', observation_count: '2', snr: null, path_json: 'x' }),
    PKT(1, { payload_type: 14, observer_id: null, observer_name: null, observation_count: null, timestamp: 'soon', path_json: null }),
    PKT(2, { payload_type: null, observation_count: 0, path_json: '{"a":1}' }), null, 'x', 7] }, NOW, 10, 'https://meshview.dk', MR.PAYLOAD_NAMES);
  assert.strictEqual(odd.total, 3, 'only objects count');
  assert.deepStrictEqual(odd.rows.map((row) => [typeof row[0] === 'string' ? row[0] : 'link: ' + row[0].textContent].concat(row.slice(1))), [
    ['TXT_MSG', '1 min ago', RABBIT.slice(0, 8) + '… (heard 2 times)', '—', '—'],
    ['link: Type 14', 'time unknown', '—', '6.5 dB', '—'],
    ['link: Unknown type', '3 min ago', 'rabbit', '6.5 dB', '—'],
  ], 'no link for a bad hash');
  // No origin: the type as text; no names: the number.
  assert.strictEqual(OV.packetRows(D, doc, HEALTH, NOW, 10, '', MR.PAYLOAD_NAMES).rows[0][0], 'ADVERT');
  assert.strictEqual(OV.packetRows(D, doc, HEALTH, NOW, 10, '', null).rows[0][0], 'Type 4');
  for (const d of [null, {}, { recentPackets: 7 }]) assert.deepStrictEqual(OV.packetRows(D, doc, d, NOW, 10, '', null), { total: 0, rows: [] });
  // A type outside the header's four bits is no type; a name that is not
  // text is not used.
  const types = (list, names) => OV.packetRows(D, doc, { recentPackets: list.map((t) => PKT(0, { payload_type: t })) }, NOW, 10, '', names)
    .rows.map((r) => r[0]);
  assert.deepStrictEqual(types([15, 16, -1, 2.5, '4', 'x'], MR.PAYLOAD_NAMES), ['RAW_CUSTOM', 'Unknown type', 'Unknown type', 'Unknown type', 'ADVERT', 'Unknown type']);
  assert.deepStrictEqual(types([4, 2, 0], { 4: 7, 2: '', 0: 'REQ' }), ['Type 4', 'Type 2', 'REQ']);
  assert.strictEqual(OV.MAX_PACKETS, 10, 'a proposal: the owner can change it (customizer later, rule 8)');
});

test('packetNote: how many of how many', () => {
  assert.strictEqual(OV.packetNote(412, 10), 'The 10 newest of 412 packets MeshView has for this node.');
  assert.strictEqual(OV.packetNote(3, 3), '3 packets MeshView has for this node, the newest first.');
  assert.strictEqual(OV.packetNote(1, 1), '1 packet MeshView has for this node.');
});

// --- the section ---

function fakeReader(answers) {
  const r = { reads: [], cleared: 0,
    read(p) { r.reads.push(p); const a = answers[p]; return Promise.resolve(typeof a === 'function' ? a() : (a || { status: 404, data: null })); },
    clear() { r.cleared++; } };
  return r;
}

function answersFor(pk, node) {
  return {
    ['/api/nodes/' + pk]: { status: 200, data: { node: node || NODE, recentAdverts: [] } },
    ['/api/nodes/' + pk + '/neighbors']: { status: 200, data: NEIGHBOURS },
    ['/api/nodes/' + pk + '/clock-skew']: { status: 200, data: SKEW },
    ['/api/gateway/telemetry/' + pk]: { status: 200, data: TELEMETRY },
    ['/api/console/nodes/' + pk + '/direct-observers']: { status: 200, data: OBSERVERS },
    ['/api/nodes/' + pk + '/health']: { status: 200, data: HEALTH },
  };
}

// ms: the MeshSession the console passes (deps.MS); none without it.
function mounted(answers, origin, ms) {
  const win = fakeWin();
  const reader = fakeReader(answers);
  const ov = OV.mount(win, { reader, D, now: () => NOW, meshViewOrigin: origin === undefined ? 'https://meshview.dk' : origin,
    payloadNames: MR.PAYLOAD_NAMES, MS: ms === undefined ? MS : ms });
  return { win, el: win.el, reader, ov };
}

// Its tab shown (before, its fold opened) and hidden again.
async function open(t) { t.ov.visible(true); await settle(); }
const texts = (el) => (el.children || []).map((c) => c.textContent);

test('heardText: the node header\'s "Heard … ago", from last_heard before last_seen; none without a time', () => {
  assert.strictEqual(OV.heardText(D, NODE, NOW), 'Heard 13 min ago');
  assert.strictEqual(OV.heardText(D, { last_seen: iso(NOW - 3 * 3600000) }, NOW), 'Heard 3 h ago', 'last_seen when never heard since');
  assert.strictEqual(OV.heardText(D, { last_heard: iso(NOW - 2000), last_seen: iso(NOW - 3600000) }, NOW), 'Heard just now');
  for (const n of [null, undefined, {}, { last_heard: 'soon' }, { last_seen: '' }, { last_heard: iso(NOW + 3600000) }, 'node']) {
    assert.strictEqual(OV.heardText(D, n, NOW), '', JSON.stringify(n));
  }
});

test('the header mark follows the clock: worded again from the node read every HEARD_TICK_MS, read again when a tab is picked; no clock without a node or a time', async () => {
  const ans = Object.assign(answersFor(HILL), answersFor(VALLEY, Object.assign({}, NODE, { public_key: VALLEY, last_heard: iso(NOW - 50000) })));
  let now = NOW;
  const clocks = new Map();
  let ids = 0;
  const win = fakeWin();
  const reader = fakeReader(ans);
  const ov = OV.mount(win, { reader, D, now: () => now, meshViewOrigin: '',
    setInterval: (fn, ms) => { clocks.set(++ids, { fn, ms }); return ids; }, // ids: clocks started
    clearInterval: (id) => { clocks.delete(id); } });
  const mark = () => [win.el('console-node-heard').hidden, win.el('console-node-heard').textContent];
  const tick = () => Array.from(clocks.values()).forEach((c) => c.fn());
  assert.strictEqual(clocks.size, 0, 'no clock before a node');
  ov.show(VALLEY);
  await settle();
  assert.deepStrictEqual(mark(), [false, 'Heard 50 s ago']);
  assert.deepStrictEqual(Array.from(clocks.values(), (c) => c.ms), [OV.HEARD_TICK_MS]);
  assert.strictEqual(OV.HEARD_TICK_MS, 10000);
  const reads = reader.reads.length;
  now = NOW + 20000;
  tick();
  assert.deepStrictEqual(mark(), [false, 'Heard 1 min ago']);
  now = NOW + 3600000;
  tick();
  assert.deepStrictEqual(mark(), [false, 'Heard 1 h ago']);
  assert.strictEqual(reader.reads.length, reads, 'the clock reads nothing before its HEARD_READ_TICKS-th tick');
  // Its sixth tick, a minute: the node is read again, so a newer time shows
  // on the tab one stays on.
  assert.strictEqual(OV.HEARD_READ_TICKS, 6);
  ans['/api/nodes/' + VALLEY] = { status: 200, data: { node: Object.assign({}, NODE, { public_key: VALLEY, last_heard: iso(now - 5000) }) } };
  for (let i = 2; i < OV.HEARD_READ_TICKS - 1; i++) tick();
  await settle();
  assert.strictEqual(reader.reads.length, reads, 'nothing read before the sixth tick');
  tick();
  await settle();
  assert.deepStrictEqual(reader.reads.slice(reads), ['/api/nodes/' + VALLEY]);
  assert.deepStrictEqual(mark(), [false, 'Heard 5 s ago']);
  // A hidden page: the clock words the mark, and reads nothing.
  win.document.hidden = true;
  win.document.fire('visibilitychange');
  for (let i = 0; i < OV.HEARD_READ_TICKS; i++) tick();
  await settle();
  assert.strictEqual(reader.reads.length, reads + 1, 'nothing read while the page is hidden, nor when it goes');
  // Shown again: read at once, not up to a minute later.
  ans['/api/nodes/' + VALLEY] = { status: 200, data: { node: Object.assign({}, NODE, { public_key: VALLEY, last_heard: iso(now - 30000) }) } };
  win.document.hidden = false;
  win.document.fire('visibilitychange');
  await settle();
  assert.deepStrictEqual(reader.reads.slice(reads), ['/api/nodes/' + VALLEY, '/api/nodes/' + VALLEY], 'read once shown again');
  assert.deepStrictEqual(mark(), [false, 'Heard 30 s ago']);
  // A tab picked (each tab: the overview hears of every change): the node
  // is read again, and a newer time shows.
  ans['/api/nodes/' + VALLEY] = { status: 200, data: { node: Object.assign({}, NODE, { public_key: VALLEY, last_heard: iso(now - 2000) }) } };
  ov.visible(false);
  await settle();
  assert.deepStrictEqual(reader.reads.slice(reads + 2), ['/api/nodes/' + VALLEY]);
  assert.deepStrictEqual(mark(), [false, 'Heard just now']);
  assert.strictEqual(clocks.size, 1, 'still one clock');
  // Another node: the old mark and its clock go at once, and a clock starts
  // with the new node's mark.
  ov.show(HILL);
  assert.deepStrictEqual([mark(), clocks.size], [[true, ''], 0]);
  await settle();
  assert.deepStrictEqual([mark(), clocks.size, ids], [[false, 'Heard 1 h ago'], 1, 2]);
  // Hidden: no mark and no clock.
  ov.hide();
  assert.deepStrictEqual([mark(), clocks.size], [[true, ''], 0]);
  ov.visible(false);
  await settle();
  assert.deepStrictEqual([mark(), clocks.size], [[true, ''], 0], 'a tab picked with no node reads nothing');
  const before = reader.reads.length;
  win.document.fire('visibilitychange');
  await settle();
  assert.deepStrictEqual([reader.reads.length, mark()], [before, [true, '']], 'shown again with no node: nothing read');
  // A node MeshView has no time for: no mark and no clock.
  ans['/api/nodes/' + HILL] = { status: 200, data: { node: { public_key: HILL, name: 'RAKetten' } } };
  ov.show(HILL);
  await settle();
  assert.deepStrictEqual([mark(), clocks.size, ids], [[true, ''], 0, 2], 'no clock started for it');
  // Without a clock to use (no setInterval): the mark as read, nothing more.
  const bare = OV.mount(fakeWin(), { reader: fakeReader(answersFor(VALLEY)), D, now: () => NOW, meshViewOrigin: '' });
  bare.show(VALLEY);
  await settle();
});

test('the header mark keeps its last time when a read of the node fails; MeshView\'s 404 takes it away; a new node\'s clock counts its own ticks', async () => {
  const ans = Object.assign(answersFor(HILL, Object.assign({}, NODE, { last_heard: iso(NOW - 2 * 3600000) })),
    answersFor(VALLEY, Object.assign({}, NODE, { public_key: VALLEY, last_heard: iso(NOW - 50000) })));
  const clocks = new Map();
  const win = fakeWin();
  const reader = fakeReader(ans);
  const ov = OV.mount(win, { reader, D, now: () => NOW, meshViewOrigin: '',
    setInterval: (fn, ms) => { clocks.set(clocks.size + 1, { fn, ms }); return clocks.size; },
    clearInterval: (id) => { clocks.delete(id); } });
  const mark = () => [win.el('console-node-heard').hidden, win.el('console-node-heard').textContent];
  const tick = () => Array.from(clocks.values()).forEach((c) => c.fn());
  ov.show(VALLEY);
  await settle();
  assert.deepStrictEqual(mark(), [false, 'Heard 50 s ago']);
  // Failed reads, by a tab picked, by the clock and by the overview's own
  // read: the last time stands, and so does its clock.
  for (const failed of [{ status: 0, data: null }, { status: 429, data: { error: 'too many' } }, { status: 500, data: null },
    { status: 200, data: {} }, { status: 200, data: { node: 'x' } }, () => Promise.reject(new Error('net'))]) {
    ans['/api/nodes/' + VALLEY] = failed;
    ov.visible(false);
    await settle();
    for (let i = 0; i < OV.HEARD_READ_TICKS; i++) tick();
    await settle();
    assert.deepStrictEqual([mark(), clocks.size], [[false, 'Heard 50 s ago'], 1], JSON.stringify(failed));
  }
  ans['/api/nodes/' + VALLEY] = { status: 503, data: null };
  ov.visible(true);
  await settle();
  assert.deepStrictEqual([mark(), clocks.size], [[false, 'Heard 50 s ago'], 1], 'the overview\'s own read failed');
  ov.visible(false);
  // MeshView has no such node: the mark and its clock go.
  ans['/api/nodes/' + VALLEY] = { status: 404, data: { error: 'not found' } };
  ov.visible(false);
  await settle();
  assert.deepStrictEqual([mark(), clocks.size], [[true, ''], 0]);
  // A new node's clock counts from its own start: three ticks on one node,
  // then the next reads on its sixth tick, not before.
  ans['/api/nodes/' + VALLEY] = { status: 200, data: { node: Object.assign({}, NODE, { public_key: VALLEY, last_heard: iso(NOW - 50000) }) } };
  ov.show(HILL);
  await settle();
  ov.visible(false);
  await settle();
  ov.show(VALLEY);
  await settle();
  for (let i = 0; i < 3; i++) tick();
  ov.show(HILL);
  await settle();
  assert.deepStrictEqual(mark(), [false, 'Heard 2 h ago']);
  const reads = reader.reads.length;
  for (let i = 0; i < OV.HEARD_READ_TICKS - 1; i++) tick();
  await settle();
  assert.strictEqual(reader.reads.length, reads, 'no read before its own sixth tick');
  tick();
  await settle();
  assert.deepStrictEqual(reader.reads.slice(reads), ['/api/nodes/' + HILL]);
});

test('the header mark: read with the node, before its tab is shown; follows the node, a refresh and hide; a late answer is dropped', async () => {
  const slow = deferred();
  const ans = Object.assign(answersFor(HILL), answersFor(VALLEY, Object.assign({}, NODE, { public_key: VALLEY, last_heard: iso(NOW - 2 * 3600000) })));
  ans['/api/nodes/' + HILL] = () => slow.p;
  let now = NOW;
  const win = fakeWin();
  const reader = fakeReader(ans);
  const ov = OV.mount(win, { reader, D, now: () => now, meshViewOrigin: '' });
  const mark = () => [win.el('console-node-heard').hidden, win.el('console-node-heard').textContent];
  ov.show(HILL);
  await settle();
  assert.deepStrictEqual(reader.reads, ['/api/nodes/' + HILL], 'only the node, for the mark');
  assert.deepStrictEqual(mark(), [true, '']);
  ov.show(VALLEY);
  await settle();
  assert.deepStrictEqual(mark(), [false, 'Heard 2 h ago']);
  slow.resolve({ status: 200, data: { node: NODE } });
  await settle();
  assert.deepStrictEqual(mark(), [false, 'Heard 2 h ago'], 'the old node\'s late answer is dropped');
  ov.show(VALLEY);
  await settle();
  assert.strictEqual(reader.reads.length, 2, 'the same node: not read again');
  // Another node: the old mark goes at once, before the new node is read.
  const slower = deferred();
  ans['/api/nodes/' + HILL] = () => slower.p;
  ov.show(HILL);
  assert.deepStrictEqual(mark(), [true, ''], 'no mark of the node before');
  slower.resolve({ status: 200, data: { node: NODE } });
  await settle();
  assert.deepStrictEqual(mark(), [false, 'Heard 13 min ago']);
  ov.show(VALLEY);
  await settle();
  // Its tab opened, then a refresh later: the mark follows the node read anew.
  ov.visible(true);
  await settle();
  now = NOW + 60 * 60000;
  win.el('console-overview-refresh').fire('click');
  await settle();
  assert.deepStrictEqual(mark(), [false, 'Heard 3 h ago']);
  ov.hide();
  assert.deepStrictEqual(mark(), [true, '']);
  // A node MeshView does not know: no mark.
  ans['/api/nodes/' + HILL] = { status: 404, data: null };
  ov.show(HILL);
  await settle();
  assert.deepStrictEqual(mark(), [true, '']);
});

test('visible: only true reads; anything else is hidden', async () => {
  for (const v of [false, 1, 'yes', undefined, null]) {
    const t = mounted(answersFor(HILL));
    t.ov.show(HILL);
    t.ov.visible(v);
    await settle();
    // Only the node, for the header's mark: when it is chosen, and
    // again for the tab picked (the real reader keeps it).
    assert.deepStrictEqual(t.reader.reads, ['/api/nodes/' + HILL, '/api/nodes/' + HILL], String(v) + ': only the header mark\'s node read');
  }
  const t = mounted(answersFor(HILL));
  t.ov.visible(true);
  await settle();
  assert.strictEqual(t.reader.reads.length, 0, 'no node: nothing to read');
  t.ov.show(HILL);
  await settle();
  assert.strictEqual(t.reader.reads.length, 7, 'shown with its tab: read at once (the node twice here; the real reader keeps it)');
});

test('show: the section for a chosen node, folded; nothing read until it is opened', async () => {
  const t = mounted(answersFor(HILL));
  t.ov.show(HILL);
  await settle();
  assert.strictEqual(t.el('console-overview').hidden, false);
  assert.deepStrictEqual(t.reader.reads, ['/api/nodes/' + HILL], 'only the node, for the header mark');
  t.ov.show('');
  assert.strictEqual(t.el('console-overview').hidden, true, 'no node, no section');
  t.ov.show('not a key');
  assert.strictEqual(t.el('console-overview').hidden, true);
});

test('opened: the node, its neighbours and its observers, read once each, as text, with a link to MeshView', async () => {
  const t = mounted(answersFor(HILL, Object.assign({}, NODE, { name: EVIL })));
  t.ov.show(HILL);
  await open(t);
  assert.deepStrictEqual(t.reader.reads, ['/api/nodes/' + HILL, '/api/nodes/' + HILL, '/api/nodes/' + HILL + '/neighbors', '/api/nodes/' + HILL + '/clock-skew',
    '/api/gateway/telemetry/' + HILL, '/api/console/nodes/' + HILL + '/direct-observers', '/api/nodes/' + HILL + '/health']);
  const body = t.el('console-overview-body');
  assert.deepStrictEqual(body.children.map((c) => c.tag), ['dl', 'h3', 'p', 'div', 'h3', 'div', 'h3', 'p', 'div']);
  const dl = body.children[0];
  assert.deepStrictEqual([dl.children[0].textContent, dl.children[1].textContent], ['Name', EVIL], 'node text as text');
  assert.deepStrictEqual([dl.children[10].textContent, dl.children[11].textContent, dl.children[18].textContent, dl.children[19].textContent],
    ['Firmware', 'v1.19.0-a292187, read 2 h ago', 'Clock', '6 s behind MeshView\'s clock (ok)'], 'the telemetry and the clock each in its row');
  assert.strictEqual(body.children[1].textContent, 'Neighbours MeshView knows');
  assert.strictEqual(body.children[2].textContent, '3 neighbours, the most certain first.');
  const nt = body.children[3].children[0];
  assert.deepStrictEqual([body.children[3].className, nt.tag, nt.className], ['console-data-scroll', 'table', 'console-data-table']);
  assert.deepStrictEqual(texts(nt.children[1].children[0]), ['rabbit', 'Repeater', '11.1 dB', '8 min ago']);
  assert.strictEqual(body.children[4].textContent, 'Observers that hear it directly');
  assert.deepStrictEqual(texts(body.children[5].children[0].children[1].children[0]), ['rabbit', '812', '11.8 dB']);
  assert.strictEqual(body.children[6].textContent, 'Recent packets');
  assert.strictEqual(body.children[7].textContent, 'The 10 newest of 412 packets MeshView has for this node.');
  const pt = body.children[8].children[0];
  assert.deepStrictEqual([body.children[8].className, pt.tag, pt.className], ['console-data-scroll', 'table', 'console-data-table console-packets']);
  assert.deepStrictEqual(texts(pt.children[0].children[0]), ['Packet', 'When', 'Heard by', 'SNR', 'Hops']);
  assert.strictEqual(pt.children[1].children.length, 10);
  assert.deepStrictEqual(texts(pt.children[1].children[0]).slice(1), ['1 min ago', EVIL + ' (heard 3 times)', '7.3 dB', '2']);
  const pa = pt.children[1].children[0].children[0].children[0];
  assert.deepStrictEqual([pa.tag, pa.textContent, pa.attrs.href], ['a', 'ADVERT', 'https://meshview.dk/#/packets/a1b2c3d4e5f60700']);
  const a = t.el('console-overview-link').children[0];
  assert.deepStrictEqual([a.tag, a.attrs.href, a.attrs.rel, a.textContent], ['a', 'https://meshview.dk/#/nodes/' + HILL, 'noopener noreferrer', 'Open in MeshView']);
  assert.strictEqual(t.el('console-overview-status').hidden, true);
  assert.strictEqual(t.el('console-overview-read').textContent, OV.readText(D, NOW), 'when it was read');
  // Folded and opened again, or the same node shown again: the overview's
  // data is not read again; only the node, for the header's mark, once for
  // each tab picked (the real reader keeps it 30 s).
  t.ov.visible(false);
  await open(t);
  t.ov.show(HILL);
  await settle();
  assert.deepStrictEqual(t.reader.reads.slice(7), ['/api/nodes/' + HILL, '/api/nodes/' + HILL]);
  assert.strictEqual(t.el('console-overview-body').children[0].tag, 'dl', 'the data stays');
});

test('opened: more neighbours than shown are counted; none and no observers are said', async () => {
  const many = { neighbors: Array.from({ length: 12 }, (_, i) => ({ pubkey: null, prefix: 'a' + i, name: 'n' + i, score: 1 - i / 100 })) };
  const ans = Object.assign(answersFor(HILL), { ['/api/nodes/' + HILL + '/neighbors']: { status: 200, data: many } });
  const t = mounted(ans);
  t.ov.show(HILL);
  await open(t);
  assert.strictEqual(t.el('console-overview-body').children[2].textContent, 'The 10 most certain of 12 neighbours.');
  assert.strictEqual(t.el('console-overview-body').children[3].children[0].children[1].children.length, 10);
  const none = Object.assign(answersFor(VALLEY), {
    ['/api/nodes/' + VALLEY + '/neighbors']: { status: 200, data: { neighbors: [] } },
    ['/api/console/nodes/' + VALLEY + '/direct-observers']: { status: 200, data: { observers: [] } },
    ['/api/nodes/' + VALLEY + '/health']: { status: 200, data: { recentPackets: [] } },
  });
  const u = mounted(none);
  u.ov.show(VALLEY);
  await open(u);
  assert.deepStrictEqual(texts(u.el('console-overview-body')).slice(1),
    ['Neighbours MeshView knows', 'None known yet.', 'Observers that hear it directly', 'None in MeshView\'s recent packets.',
      'Recent packets', 'None in MeshView\'s data yet.']);
  const one = Object.assign(answersFor(VALLEY), { ['/api/nodes/' + VALLEY + '/health']: { status: 200, data: { recentPackets: [PKT(0)] } } });
  const v = mounted(one);
  v.ov.show(VALLEY);
  await open(v);
  assert.strictEqual(v.el('console-overview-body').children[7].textContent, '1 packet MeshView has for this node.');
  // Packets counted but none listed (MeshView hides them all): none shown.
  const hid = Object.assign(answersFor(VALLEY), { ['/api/nodes/' + VALLEY + '/health']: { status: 200, data: { stats: { totalPackets: 4 }, recentPackets: [] } } });
  const x = mounted(hid);
  x.ov.show(VALLEY);
  await open(x);
  assert.deepStrictEqual(texts(x.el('console-overview-body')).slice(-2), ['Recent packets', 'None in MeshView\'s data yet.']);
});

test('opened: a part that could not be read is left out or a dash; the node itself must be there', async () => {
  const ans = { ['/api/nodes/' + HILL]: { status: 200, data: { node: NODE } },
    ['/api/nodes/' + HILL + '/neighbors']: { status: 502, data: { error: 'x' } },
    ['/api/console/nodes/' + HILL + '/direct-observers']: { status: 404, data: { error: 'Not found' } } };
  const t = mounted(ans);
  t.ov.show(HILL);
  await open(t);
  const body = t.el('console-overview-body');
  assert.deepStrictEqual(body.children.map((c) => c.tag), ['dl', 'h3', 'p', 'h3', 'p', 'h3', 'p']);
  assert.deepStrictEqual(texts(body).slice(1), ['Neighbours MeshView knows', 'Could not be read.', 'Observers that hear it directly', 'Could not be read.',
    'Recent packets', 'Could not be read.']);
  const dl = body.children[0];
  assert.strictEqual(dl.children[11].textContent, '—', 'firmware without telemetry');
  assert.strictEqual(dl.children[19].textContent, '—', 'clock without its answer');
});

// Every packet goes at path length 0x40, which a
// repeater before firmware 1.14.0 drops. Where the gateway read an older
// version, a warning stands under the node's details, with MeshSession's
// words; none for a newer version, one that cannot be read, or without
// MeshSession.
test('opened: firmware before 1.14 gets a warning under the node\'s details; none from 1.14.0, for a version that cannot be read, or without MeshSession', async () => {
  const withVersion = (version) => Object.assign(answersFor(HILL), {
    ['/api/gateway/telemetry/' + HILL]: { status: 200, data: { enabled: true, firmware: { version, at: Math.floor((NOW - 3600000) / 1000) } } },
  });
  const t = mounted(withVersion('v1.13.0-e2571ac'));
  t.ov.show(HILL);
  await open(t);
  const body = t.el('console-overview-body');
  assert.deepStrictEqual(body.children.slice(0, 3).map((c) => c.tag), ['dl', 'p', 'h3']);
  const warn = body.children[1];
  assert.deepStrictEqual([warn.textContent, warn.className, warn.getAttribute('data-testid')],
    [MS.OLD_FIRMWARE_UPDATE, 'console-warning', 'console-overview-firmware-old']);
  assert.strictEqual(body.children[0].children[11].textContent, 'v1.13.0-e2571ac, read 1 h ago', 'the firmware row as before');
  for (const version of ['v1.14.0', 'v1.19.0-a292187', 'custom', 'v1.13', '']) {
    const u = mounted(withVersion(version));
    u.ov.show(HILL);
    await open(u);
    assert.deepStrictEqual(u.el('console-overview-body').children.slice(0, 2).map((c) => c.tag), ['dl', 'h3'], version);
  }
  for (const ms of [null, {}]) {
    const u = mounted(withVersion('v1.13.0-e2571ac'), undefined, ms);
    u.ov.show(HILL);
    await open(u);
    assert.deepStrictEqual(u.el('console-overview-body').children.slice(0, 2).map((c) => c.tag), ['dl', 'h3'], 'MS ' + JSON.stringify(ms));
  }
});

test('opened: MeshView without the node, a refusal or unreachable are said; a 401 leaves the sign-out to the reader', async () => {
  const cases = [
    [{ status: 404, data: { error: 'Not found' } }, 'MeshView has no data for this node yet.'],
    [{ status: 502, data: { error: 'x' } }, 'Could not read MeshView\'s data. Try Refresh.'],
    [{ status: 0, data: null }, 'Could not read MeshView\'s data. Try Refresh.'],
    [{ status: 200, data: { nope: 1 } }, 'Could not read MeshView\'s data. Try Refresh.'],
  ];
  for (const [answer, want] of cases) {
    const t = mounted({ ['/api/nodes/' + HILL]: answer });
    t.ov.show(HILL);
    await open(t);
    assert.strictEqual(t.el('console-overview-status').textContent, want, JSON.stringify(answer));
    assert.strictEqual(t.el('console-overview-status').hidden, false);
    assert.deepStrictEqual(t.el('console-overview-body').children, []);
    assert.strictEqual(t.el('console-overview-read').textContent, '', 'no read time without data');
  }
  const t = mounted({ ['/api/nodes/' + HILL]: { status: 401, data: null } });
  t.ov.show(HILL);
  await open(t);
  assert.strictEqual(t.el('console-overview-status').hidden, true);
  assert.deepStrictEqual(t.el('console-overview-body').children, []);
  const thrown = mounted({ ['/api/nodes/' + HILL]: () => { throw new Error('boom'); } });
  thrown.ov.show(HILL);
  await open(thrown);
  assert.strictEqual(thrown.el('console-overview-status').textContent, 'Could not read MeshView\'s data. Try Refresh.');
});

test('a failed read is read again when the section is opened again', async () => {
  let code = 502;
  const ans = answersFor(HILL);
  ans['/api/nodes/' + HILL] = () => ({ status: code, data: code === 200 ? { node: NODE } : null });
  const t = mounted(ans);
  t.ov.show(HILL);
  await open(t);
  code = 200;
  t.ov.visible(false);
  await open(t);
  assert.strictEqual(t.el('console-overview-body').children[0].tag, 'dl');
});

test('another node while open: read at once; a late answer for the node before is dropped', async () => {
  const slow = deferred();
  const ans = Object.assign(answersFor(HILL), answersFor(VALLEY, Object.assign({}, NODE, { public_key: VALLEY, name: 'Valley' })));
  ans['/api/nodes/' + HILL] = () => slow.p;
  const t = mounted(ans);
  t.ov.show(HILL);
  await open(t);
  t.ov.show(VALLEY);
  await settle();
  slow.resolve({ status: 200, data: { node: NODE } });
  await settle();
  assert.strictEqual(t.el('console-overview-body').children[0].children[1].textContent, 'Valley');
  assert.strictEqual(t.el('console-overview-link').children[0].attrs.href, 'https://meshview.dk/#/nodes/' + VALLEY);
});

test('another node while folded: the old node\'s data goes, and the new one is read when opened', async () => {
  const ans = Object.assign(answersFor(HILL), answersFor(VALLEY, Object.assign({}, NODE, { public_key: VALLEY, name: 'Valley' })));
  const t = mounted(ans);
  t.ov.show(HILL);
  await open(t);
  t.ov.visible(false);
  t.ov.show(VALLEY);
  assert.deepStrictEqual(t.el('console-overview-body').children, []);
  assert.deepStrictEqual(t.el('console-overview-link').children, []);
  assert.strictEqual(t.el('console-overview-read').textContent, '', 'the old read time goes with the old data');
  await open(t);
  assert.strictEqual(t.el('console-overview-body').children[0].children[1].textContent, 'Valley');
});

test('Refresh: everything kept is dropped and read anew, with the new read time', async () => {
  let now = NOW;
  const win = fakeWin();
  const reader = fakeReader(answersFor(HILL));
  const ov = OV.mount(win, { reader, D, now: () => now, meshViewOrigin: 'https://meshview.dk' });
  const t = { win, el: win.el, reader, ov };
  t.ov.show(HILL);
  await open(t);
  assert.strictEqual(t.el('console-overview-read').textContent, OV.readText(D, NOW));
  now = NOW + 20 * 60000;
  t.el('console-overview-refresh').fire('click');
  await settle();
  assert.deepStrictEqual([t.reader.cleared, t.reader.reads.length], [1, 13]);
  assert.strictEqual(t.el('console-overview-read').textContent, OV.readText(D, now));
  assert.strictEqual(t.el('console-overview-body').children[0].children[7].textContent, '33 min ago', 'the times against the new read');
});

test('no MeshView origin: no link; hide: the section goes and a late answer is dropped', async () => {
  const slow = deferred();
  const ans = answersFor(HILL);
  ans['/api/nodes/' + HILL] = () => slow.p;
  const t = mounted(ans, '');
  t.ov.show(HILL);
  await open(t);
  t.ov.hide();
  slow.resolve({ status: 200, data: { node: NODE } });
  await settle();
  assert.strictEqual(t.el('console-overview').hidden, true);
  assert.deepStrictEqual(t.el('console-overview-body').children, []);
  assert.deepStrictEqual(t.el('console-overview-link').children, []);
  const u = mounted(answersFor(HILL), '');
  u.ov.show(HILL);
  await open(u);
  assert.deepStrictEqual(u.el('console-overview-link').children, []);
});

test('overview.js has no HTML sink and no storage of its own', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, 'admin-console/overview.js'), 'utf8');
  for (const re of [/innerHTML/, /outerHTML/, /insertAdjacentHTML/, /document\.write/, /\beval\s*\(/, /new\s+Function\b/,
    /localStorage|sessionStorage|indexedDB/]) {
    assert.ok(!re.test(src), String(re));
  }
});

// A test whose promise never settles would let Node exit 0 without a summary.
process.on('beforeExit', () => { console.error('\nThe tests did not finish: a promise never settled.'); process.exit(1); });

(async () => {
  for (const [name, fn] of tests) {
    try {
      await fn();
      await settle();
      passed++;
      console.log('  ✓ ' + name);
    } catch (e) {
      failed++;
      console.log('  ✗ ' + name + '\n    ' + (e && e.stack || e));
    }
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
