/* test-node-remote.js — unit tests for public/node-remote.js (gateway
 * downlink): the observer choice, the texts, the matching rules,
 * and the session that pings a repeater and logs in as a guest, driven
 * against a simulated repeater and a simulated gateway.
 *
 * The simulated repeater (tests/fake-repeater.js) answers as
 * examples/simple_repeater/MyMesh.cpp does, with the real sealing code
 * (public/mesh-remote.js on WebCrypto); the repeater key is SEED_B there.
 * The gateway answers POST /api/gateway/tx with 202 {id} and sends the
 * command's downlink_result messages on the "WebSocket".
 *
 * node-remote.js is loaded with MeshRemote.readReply and newIdentityFor
 * wrapped, so the tests can count what the session opens and see the keys
 * it makes (to check they are zeroed).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const MC = require('./public/mesh-crypto.js');
const MR = require('./public/mesh-remote.js');
const { createFakeRepeater, SEED_B } = require('./tests/fake-repeater.js');

let passed = 0;
let failed = 0;
let finished = false;
function assert(cond, msg) {
  if (cond) { passed++; console.log('  ✓ ' + msg); }
  else { failed++; console.error('  ✗ ' + msg); }
}
function eq(actual, expected, msg) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  assert(ok, msg + (ok ? '' : ' (got ' + JSON.stringify(actual) + ', want ' + JSON.stringify(expected) + ')'));
}
// A session promise that never settles leaves Node with nothing to do: it
// would exit 0 having run half the tests.
process.on('beforeExit', function () {
  if (!finished) { console.error('test never finished (a promise was left hanging)'); process.exit(1); }
});

const { fromHex, toHex, concat, u32le } = MC;
const mc = MC.createMeshCrypto(MC.webCryptoProvider(globalThis.crypto));

// What the session does with MeshRemote, seen from outside.
const spy = { reads: 0, ids: [], throwOn: null };
const MRspy = Object.assign({}, MR, {
  readReply: function (m, pkt) {
    spy.reads++;
    if (spy.throwOn && spy.throwOn(pkt)) return Promise.reject(new Error('readReply failed'));
    return MR.readReply.apply(MR, arguments);
  },
  newIdentityFor: async function () {
    const id = await MR.newIdentityFor.apply(MR, arguments);
    spy.ids.push(id);
    return id;
  },
});

// The module under test, loaded as the browser loads it.
const ctx = { window: { MeshCrypto: MC, MeshRemote: MRspy }, console: console };
vm.createContext(ctx);
for (const f of ['public/mesh-session.js', 'public/node-remote.js']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, f), 'utf8'), ctx);
}
const NR = ctx.window.NodeRemote;

const OBSERVER = '7045D37977F5A6B9EECF5345C8FE42698ABBE5B39D1C44D8E900EA3786CF24AB'; // the e2e's made-up observer
const SPACING = 40;
const MARGIN = 250; // the session's own margin on the spacing
const ANSWER = 400;

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
function plain(x) { return JSON.parse(JSON.stringify(x)); }
const zero = (b) => b.every((x) => x === 0);

// ── A simulated repeater behind a simulated gateway ──────────────────────
//
// opts (besides the fake repeater's): http (a fixed POST answer), network
// (POST rejects), hang (POST never settles), busyOnce, busyAlways,
// drop: n (the n-th command is dropped; true: every one), status: n → s
// (the n-th command reports s instead of 'sent'), reason: n → why (the
// reason that status carries), earlyResult, earlyOthers
// (results of other commands before the 202), inject(r, raw, n) (awaited
// before the repeater sees the n-th command), spacing, maxTags, maxSeen.
async function rig(opts) {
  opts = opts || {};
  const B = await mc.identityFromSeed(fromHex(SEED_B));
  const r = { B: B, posts: [], listeners: [], ids: 0, emitted: [], timers: { set: 0, cleared: 0, fired: 0 } };
  let hashSeq = 0;
  function emit(msg) { r.listeners.slice().forEach(function (fn) { fn(msg); }); }
  r.emit = emit;
  function result(id, status, reason) { emit({ type: 'downlink_result', data: { id: id, status: status, reason: reason } }); }
  r.packet = function (raw, hash) {
    r.emitted.push(raw);
    emit({ type: 'packet', data: { hash: hash || ('h' + (++hashSeq)), raw_hex: toHex(raw), observer_id: OBSERVER } });
  };
  const fake = createFakeRepeater({
    mc: mc, MC: MC, MR: MR, identity: B, clock: opts.clock, emit: r.packet,
    opts: Object.assign({}, opts, { before: opts.before && function () { return opts.before(r); } }),
  });
  r.fake = fake;
  ['client', 'secret', 'outPath', 'lastSilentTag', 'clock'].forEach(function (k) {
    Object.defineProperty(r, k, { get: function () { return fake[k]; }, set: function (v) { fake[k] = v; } });
  });
  r.answer = fake.answer;
  const pick = (v, n) => v === true || v === n;
  r.deps = {
    mc: mc,
    target: B.pubKey,
    observer: function () { return OBSERVER; },
    post: function (body) {
      r.posts.push({ at: Date.now(), body: body });
      if (opts.http) return Promise.resolve(opts.http);
      if (opts.network) return Promise.reject(new Error('offline'));
      if (opts.hang) return new Promise(function () {});
      const id = 'c' + (++r.ids) + '0'.repeat(31);
      const n = r.posts.length;
      if (opts.earlyOthers) for (let i = 0; i < opts.earlyOthers; i++) result('other' + i, 'dropped', 'budget');
      // A result on the WebSocket before the 202 itself (held until the id is known).
      if (opts.earlyResult) result(id, 'published');
      // The ingestor never takes it (stalled): a 202 and no result at all.
      if (opts.noResult) return Promise.resolve({ status: 202, body: { id: id } });
      setTimeout(async function () {
        if ((opts.busyOnce && n === 1) || opts.busyAlways) return result(id, 'refused', 'observer_busy');
        if (pick(opts.drop, n)) return result(id, 'dropped', 'budget');
        result(id, 'published');
        result(id, (opts.status && opts.status[n]) || 'sent', opts.reason && opts.reason[n]);
        if (opts.inject) await opts.inject(r, fromHex(body.tx), n);
        await fake.handle(fromHex(body.tx));
      }, 5);
      return Promise.resolve({ status: 202, body: { id: id } });
    },
    listen: function (fn) { r.listeners.push(fn); return function () { r.listeners = r.listeners.filter(function (f) { return f !== fn; }); }; },
    now: function () { return Date.now(); },
    sleep: sleep,
    setTimer: function (fn, ms) { r.timers.set++; return setTimeout(function () { r.timers.fired++; fn(); }, ms); },
    clearTimer: function (t) { r.timers.cleared++; clearTimeout(t); },
    random: function (n) { return Promise.resolve(globalThis.crypto.getRandomValues(new Uint8Array(n))); },
    spacingMs: opts.spacing != null ? opts.spacing : SPACING,
    answerMs: ANSWER,
    maxTags: opts.maxTags,
    maxSeen: opts.maxSeen,
    onDrop: opts.onDrop,
  };
  r.session = NR.createSession(r.deps);
  r.progress = [];
  r.say = function (text, kind) { r.progress.push([kind, text]); };
  // What the browser sent, opened with the repeater's key.
  r.opened = async function (i) {
    const pkt = MR.parsePacket(fromHex(r.posts[i].body.tx));
    const sealed = pkt.payloadType === MR.PAYLOAD.ANON_REQ ? pkt.payload.subarray(33) : pkt.payload.subarray(2);
    return { pkt: pkt, plain: await mc.macThenDecrypt(r.secret, sealed) };
  };
  r.tagOf = async function (i) { return MC.readU32le((await r.opened(i)).plain, 0); };
  // A packet from the repeater to the browser's key.
  r.reply = function (body, route) { return fake.answer(MR.PAYLOAD.RESPONSE, route == null ? MR.ROUTE.DIRECT : route, body); };
  return r;
}

const LOGIN_TAIL = fromHex('0000' + '0000' + 'a1b2c3d4' + '02'); // 0 | 0 | not admin | guest | rand | level

// ── Pure helpers ─────────────────────────────────────────────────────────

function helpers() {
  console.log('\nChoosing the observer');
  const gw = [
    { id: 'AA'.repeat(32), name: 'Far', iata: 'CPH', usable: true, left_ms: 30000 },
    { id: 'bb'.repeat(32), name: 'Near', iata: 'CPH', usable: true, left_ms: 20000 },
    { id: 'CC'.repeat(32), name: 'Off', usable: false, left_ms: 36000 },
    { id: 'DD'.repeat(32), name: 'Relay only', usable: true, left_ms: 36000 },
    { id: 'EE'.repeat(32), name: 'No SNR', usable: true, left_ms: 36000, cli: 1 },
    { id: 'FF'.repeat(32), name: 'Also near', usable: true, left_ms: 25000, cli: true },
    { id: '11'.repeat(32), name: '', usable: true, left_ms: 1000 },
  ];
  const direct = [
    { observer_id: 'aa'.repeat(32), observer_name: 'Far', avgSnr: -9.5 },
    { observer_id: 'BB'.repeat(32), avgSnr: '7.25' },
    { observer_id: 'cc'.repeat(32), avgSnr: 12 },
    { observer_id: 'ee'.repeat(32), avgSnr: null },
    { observer_id: 'ff'.repeat(32), avgSnr: 7.25 },
    { observer_id: '11'.repeat(32), observer_name: 'From Heard By', avgSnr: -20 },
  ];
  const c = NR.candidates(gw, direct);
  eq(plain(c.map(function (o) { return o.name; })), ['Also near', 'Near', 'Far', 'From Heard By', 'No SNR'],
    'usable observers that heard it directly, keys in either case, best SNR first, then most airtime; none without SNR before one with');
  eq(plain(c[1]), { id: 'bb'.repeat(32), name: 'Near', iata: 'CPH', snr: 7.25, leftMs: 20000, cli: false }, 'an entry');
  eq(c.map(function (o) { return o.cli; }), [true, false, false, false, false], 'cli only where the observer says true (for the admin console)');
  eq(c[3].name, 'From Heard By', 'an observer with no gateway name takes its Heard By name');
  eq(plain(NR.candidates(gw, null)), [], 'no Heard By, no observers');
  eq(plain(NR.candidates(null, direct)), [], 'no gateway observers, none');
  eq(plain(NR.candidates([{ id: 7, usable: true }, null, { id: 'AA'.repeat(32), usable: 'yes' }], direct)), [], 'odd entries are skipped');
  eq(NR.observerLabel(c[1]), 'Near (CPH) · SNR 7.3 dB · 20.0 s airtime left', 'the label');
  eq(NR.observerLabel({ id: 'abcdef0123', name: '', iata: '', snr: null, leftMs: 999 }), 'abcdef01 · 0.9 s airtime left', 'a label without name or SNR');
  // The airtime in tenths, cut down, never rounded up: a command takes about
  // 0.3 s, so each one shows, and under 1.0 s is spent.
  eq([27909, 27383, 1000, 999, 99, 0].map(function (ms) { return NR.observerLabel({ id: 'abcdef0123', name: 'X', iata: '', snr: null, leftMs: ms }); }),
    ['X · 27.9 s airtime left', 'X · 27.3 s airtime left', 'X · 1.0 s airtime left', 'X · 0.9 s airtime left', 'X · 0.0 s airtime left', 'X · 0.0 s airtime left'],
    'tenths of a second, cut down');
  // An observer with less than a second of airtime (its label says under 1.0 s) drops
  // what it is sent, so it is offered last whatever its SNR, and warned about.
  const spent = NR.candidates([
    { id: '22'.repeat(32), name: 'Spent', iata: 'AAR', usable: true, left_ms: 999 },
    { id: 'bb'.repeat(32), name: 'Near', iata: 'CPH', usable: true, left_ms: 20000 },
    { id: 'EE'.repeat(32), name: 'No SNR', usable: true, left_ms: 1000 },
    { id: '33'.repeat(32), name: 'Also spent', usable: true, left_ms: 0 },
  ], direct.concat([{ observer_id: '22'.repeat(32), avgSnr: 15 }, { observer_id: '33'.repeat(32), avgSnr: 3 }]));
  eq(plain(spent.map(function (o) { return o.name; })), ['Near', 'No SNR', 'Spent', 'Also spent'],
    'observers with no airtime left go last, even with the best SNR; among them best SNR first');
  eq(NR.airtimeHint(spent[2]), 'Spent (AAR) had less than a second of airtime left at its last report, so it will probably drop a command sent now. Its airtime comes back as the hour goes on.',
    'the hint for an observer with no airtime left');
  eq([NR.airtimeHint(spent[0]), NR.airtimeHint(spent[1]), NR.airtimeHint(null)], ['', '', ''], 'no hint with a second or more, nor without an observer');

  console.log('\nRunning out of time');
  eq(NR.timeoutText(false, true, null, 20), 'CoreScope did not answer within 20 s.', 'no id: the POST never came back');
  eq([NR.timeoutText(true, true, null, 20), NR.timeoutText(true, false, null, 20)],
    ['CoreScope took the command but did not hand it to the observer within 20 s, so it most likely did not go out.',
      'CoreScope took the command but did not hand it to the observer within 20 s, so it most likely did not go out.'],
    'an id and no status at all: never handed over, with or without an answer awaited');
  eq([NR.timeoutText(true, true, 'published', 20), NR.timeoutText(true, false, 'published', 20)],
    ['The observer took it but did not report sending it within 20 s.', 'The observer took it but did not report sending it within 20 s.'],
    'handed over, never reported sent');
  eq(NR.timeoutText(true, false, 'unknown', 20), 'The observer did not report sending it within 20 s.', 'a step that waits only for sent');
  const GAP = 'The connection to CoreScope dropped while this page waited, so it did not see how the command went. It may have gone out.';
  eq([null, 'published', 'unknown', 'unconfirmed'].map(function (s) { return NR.timeoutText(true, true, s, 20, true); }), [GAP, GAP, GAP, GAP],
    'the live feed dropped during the wait: unknown, never "did not go out"');
  eq(NR.timeoutText(true, false, null, 20, true), GAP, 'also for a step that waits only for sent');
  eq(NR.timeoutText(true, true, 'sent', 20, true), 'Sent on air, but the connection to CoreScope dropped while this page waited, so it may have missed the answer.',
    'sent, then the feed dropped: the answer may have come unseen');
  eq(NR.timeoutText(false, true, null, 20, true), 'CoreScope did not answer within 20 s.', 'no id: the POST never came back, gap or not');

  console.log('\nThe session\'s listener on the shared WebSocket');
  (function () {
    const ws = [], ev = {};
    const win = {
      onWS: function (fn) { ws.push(fn); }, offWS: function (fn) { ws.splice(ws.indexOf(fn), 1); },
      addEventListener: function (t, fn) { (ev[t] = ev[t] || []).push(fn); },
      removeEventListener: function (t, fn) { ev[t] = (ev[t] || []).filter(function (f) { return f !== fn; }); },
    };
    const fire = function (t) { (ev[t] || []).slice().forEach(function (f) { f(); }); };
    const got = [];
    const off = NR.listenFeed(win)(function (m) { got.push(m.type); });
    ws.forEach(function (f) { f({ type: 'packet', data: {} }); });
    fire('corescope:ws-close');
    fire('corescope:ws-open');
    eq(plain(got), ['packet', 'feed_gap', 'feed_gap'], 'messages, and the socket closing or opening again as a gap');
    eq(ctx.window.MeshSession.FEED_GAP, 'feed_gap', 'the transport\'s own name for it');
    off();
    fire('corescope:ws-close');
    eq([ws.length, (ev['corescope:ws-close'] || []).length, (ev['corescope:ws-open'] || []).length, got.length], [0, 0, 0, 3], 'unsubscribed from all three');
    const bare = [];
    const off2 = NR.listenFeed({ onWS: function (fn) { bare.push(fn); }, offWS: function () { bare.length = 0; } })(function () {});
    off2();
    eq(bare.length, 0, 'a window without events still listens to the socket');
    // A socket already down when the wait starts (its reconnect pending)
    // fires neither event in time: a gap from the start. An open one is none.
    const down = [];
    const off3 = NR.listenFeed(Object.assign({}, win, { isWSOpen: function () { return false; } }))(function (m) { down.push(m.type); });
    eq(plain(down), ['feed_gap'], 'the socket was down before the wait: a gap at once');
    off3();
    const up = [];
    const off4 = NR.listenFeed(Object.assign({}, win, { isWSOpen: function () { return true; } }))(function (m) { up.push(m.type); });
    eq(plain(up), [], 'an open socket: no gap');
    off4();
  })();
  eq(NR.timeoutText(true, true, 'sent', 20), 'Sent on air, but no answer was heard within 20 s. The repeater may not hear this observer, or no observer heard its answer.',
    'sent, no answer: nothing of firmware before 1.14');
  eq(NR.timeoutText(true, true, 'unknown', 20), 'No answer within 20 s.', 'the observer could not tell, no answer');

  console.log('\nTexts');
  eq(NR.refusalText(429, { reason: 'rate_limited' }, '12'), 'Too many commands. Try again in 12 s.', '429 with Retry-After');
  eq(NR.refusalText(429, null, '11.2'), 'Too many commands. Try again in 12 s.', 'a fractional Retry-After rounds up');
  eq([NR.refusalText(429, null, null), NR.refusalText(429, null, '0'), NR.refusalText(429, null, 'soon')],
    ['Too many commands. Try again shortly.', 'Too many commands. Try again shortly.', 'Too many commands. Try again shortly.'], '429 without a usable Retry-After');
  eq(NR.refusalText(403, { reason: 'not_verified_owner' }), 'Only a verified owner of this repeater can send to it.', 'a known reason');
  eq(NR.refusalText(422, { reason: 'target_not_repeater' }), 'CoreScope does not list this node as a repeater, and remote access reaches repeaters only.', 'not a repeater');
  eq(NR.refusalText(422, { reason: 'route' }), 'CoreScope refused the packet (route).', 'a packet rule');
  eq(NR.refusalText(500, { reason: '<b>x</b>' }), 'CoreScope refused the command (HTTP 500, <b>x</b>).', 'anything else, as text');
  eq([NR.refusalText(401), NR.refusalText(404), NR.refusalText(503)],
    ['You are signed out. Sign in again to use remote access.', 'Remote access is off on this site.', 'The gateway queue is full. Try again shortly.'], '401, 404, 503');
  eq(plain(['published', 'sent', 'unknown', 'dropped', 'failed', 'refused', 'publish_failed', 'odd'].map(function (s) {
    const t = NR.resultText(s, s === 'dropped' ? 'budget' : s === 'publish_failed' ? 'source_not_connected' : ''); return [t.kind, t.final];
  })), [['pending', false], ['pending', false], ['pending', false], ['error', true], ['error', true], ['error', true], ['error', true], ['error', true]],
  'statuses: published/sent/unknown wait, the rest end it');
  eq(plain(['publish_timeout', 'publish_failed', ''].map(function (r) { const t = NR.resultText('publish_failed', r); return [t.kind, t.final]; })),
    [['pending', false], ['pending', false], ['pending', false]], 'a failed publish with a connection may still go out: it waits');
  eq(NR.resultText('dropped', 'budget').text, 'The observer dropped it: its airtime for the hour is used up.', 'a drop reason the observer gives, explained');
  eq(NR.resultText('dropped', 'odd_one').text, 'The observer dropped it (odd_one).', 'an unknown drop reason, named');
  eq(NR.resultText('refused', 'account_limit').text, 'Your account has sent as many commands as it may this hour. Try again later.', 'an ingestor refusal on the WebSocket, explained');
  eq(NR.resultText('refused', 'odd_one').text, 'Refused before sending (odd_one).', 'an unknown refusal, named');

  console.log('\nAnswers as rows');
  const s = MR.parseStatus(concat(u32le(1), (function () {
    const b = new Uint8Array(56); const v = new DataView(b.buffer);
    v.setUint16(0, 4123, true); v.setUint16(2, 2, true); v.setInt16(4, -118, true); v.setInt16(6, -97, true);
    v.setUint32(8, 1000, true); v.setUint32(12, 500, true); v.setUint32(16, 77, true); v.setUint32(20, 90061, true);
    v.setInt16(42, -26, true); v.setUint32(48, 88, true); return b;
  })()));
  const rows = NR.statusRows(s);
  eq(plain(rows.slice(0, 5)), [['Battery', '4.12 V'], ['Uptime', '1d 1h 1m'], ['Noise floor', '-118 dBm'],
    ['Last packet', 'RSSI -97 dBm · SNR -6.50 dB'], ['Packets', '1000 received · 500 sent']], 'status');
  eq(rows.length, 10, 'ten rows');
  // 0 mV is the firmware's "not supported" (ESP32Board.h), not an empty battery.
  eq(plain(NR.statusRows(Object.assign({}, s, { battMilliVolts: 0 })).slice(0, 1)), [['Battery', 'Not reported']], 'a battery of 0 mV is not reported');
  eq(plain(NR.statusRows(Object.assign({}, s, { battMilliVolts: 1 })).slice(0, 1)), [['Battery', '0.00 V']], 'a battery of 1 mV is a reading');
  eq(plain(NR.lppRows(MR.decodeLpp(fromHex('017400000167000002740000')).fields)),
    [['Voltage', 'Not reported'], ['Temperature', '0 °C'], ['Voltage (channel 2)', '0 V']],
    'the sensors\' 0 V on its own channel is not reported; zeros elsewhere are readings');
  eq(plain(NR.lppRows(MR.decodeLpp(fromHex('0174019c0167013a0268560388087ed901eaf300109a')).fields)),
    [['Voltage', '4.12 V'], ['Temperature', '31.4 °C'], ['Humidity (channel 2)', '43 %'], ['GPS (channel 3)', '55.6761, 12.5683 · 42.5 m']],
    'sensors with units; other channels named');
  eq(plain(NR.lppRows(MR.decodeLpp(fromHex('0185000000000187ff8000')).fields)), [['Time', '1970-01-01T00:00:00Z'], ['Colour', 'rgb(255, 128, 0)']], 'time and colour');
  eq(plain(NR.clockRows({ clock: 1000, forwardingDisabled: true, bridge: 'uart' }, 1007)),
    [['Its clock', '1970-01-01T00:16:40Z (about 7 s behind this browser)'], ['Forwarding', 'off'], ['Bridge', 'UART']], 'a clock 7 s behind, forwarding off, a bridge');
  eq(plain(NR.clockRows({ clock: 1000, forwardingDisabled: false, bridge: null }, 1000)), [['Its clock', '1970-01-01T00:16:40Z (about the same as this browser)'], ['Forwarding', 'on']], 'no bridge row without one');
  eq(plain(NR.clockRows({ clock: 1003, forwardingDisabled: false, bridge: 'esp-now' }, 1000))[0][1].indexOf('about 3 s ahead of this browser') > 0, true, 'ahead');

  console.log('\nWhat a login answer looks like');
  const shape = (hex) => NR.loginShape(fromHex(hex));
  const pad = (hex, n) => hex + '00'.repeat(n);
  eq([shape(pad('11223344' + '0000' + '0000' + 'a1b2c3d4' + '02', 3)), shape(pad('11223344' + '0000' + '0103' + 'a1b2c3d4' + '02', 3)),
    shape(pad('11223344' + '0000' + '0001' + 'a1b2c3d4' + '00', 3)), shape('11223344' + '0000' + '0000' + 'a1b2c3d4' + '02')],
  [true, true, true, true], 'guest, admin, read-only and a 13-byte answer (a PATH return\'s) pass');
  eq([
    shape(pad('11223344' + '0100' + '0000' + 'a1b2c3d4' + '02', 3)),
    shape(pad('11223344' + '0001' + '0000' + 'a1b2c3d4' + '02', 3)),
    shape(pad('11223344' + '0000' + '0100' + 'a1b2c3d4' + '02', 3)),
    shape(pad('11223344' + '0000' + '0003' + 'a1b2c3d4' + '02', 3)),
    shape(pad('11223344' + '0000' + '0200' + 'a1b2c3d4' + '02', 3)),
    shape(pad('11223344' + '0000' + '0000' + 'a1b2c3d4' + '21', 3)),
    shape('11223344' + '0000' + '0000' + 'a1b2c3d4' + '02' + '0001' + '00'),
    shape('11223344' + '0000' + '0000' + 'a1b2c3d4'),
    shape(pad('11223344' + '0000' + '0000' + 'a1b2c3d4' + '02', 16)),
    NR.loginShape(null),
  ], [false, false, false, false, false, false, false, false, false, false],
  'not a login answer: a response code, a set legacy byte, isAdmin not matching the role (either way), isAdmin 2, a firmware level past 32, bytes in the padding, 12 bytes, a whole block of padding, nothing');
  const reply = (hex) => ({ response: fromHex(pad(hex, 3)) });
  const ok = '00000000a1b2c3d402';
  eq(NR.loginMatch(reply('10000000' + ok), new Set(), 0).timestamp, 16, 'a login answer with a new clock');
  eq([NR.loginMatch(reply('10000000' + ok), new Set([16]), 0), NR.loginMatch(reply('10000000' + ok), new Set(), 16),
    NR.loginMatch(reply('10000000' + ok), new Set(), 17), NR.loginMatch(reply('10000000' + '01' + ok.slice(2)), new Set(), 0)],
  [null, null, null, null], 'refused: a clock equal to a tag this key sent, the last login\'s clock, an older one, the wrong shape');
  // Shapes MeshRemote's parser takes but a login answer never has: loginMatch
  // must ask loginShape, not the parser alone.
  const odd = ['10000000' + '00000100a1b2c3d402', '10000000' + '00000000a1b2c3d421', '10000000' + '00000000a1b2c3d402' + '01'];
  eq(odd.map((h) => !!MR.loginAnswer({ response: fromHex(pad(h, 2)) })), [true, true, true], 'the parser alone takes these');
  eq(odd.map((h) => NR.loginMatch({ response: fromHex(pad(h, 2)) }, new Set(), 0)), [null, null, null],
    'loginMatch refuses them: isAdmin without the admin role, a firmware level past 32, bytes in the padding');

  console.log('\nRemembering a blank admin password (sessionStorage)');
  function store(initial) {
    const m = new Map(initial ? [['corescope-node-remote-blank-admin', initial]] : []);
    return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), raw: () => m.get('corescope-node-remote-blank-admin') };
  }
  const T = 'AB'.repeat(32);
  const key = (n) => n.toString(16).padStart(64, '0');
  const st = store();
  eq(plain(NR.blankAdminKeys(st, T)), [], 'nothing at first');
  eq(plain(NR.rememberBlankAdmin(st, T, key(1))), [key(1)], 'a key, for the repeater in any case');
  NR.rememberBlankAdmin(st, T.toLowerCase(), key(2));
  NR.rememberBlankAdmin(st, T, key(1));
  eq(plain(NR.blankAdminKeys(st, T.toLowerCase())), [key(2), key(1)], 'kept once each, newest last');
  for (let i = 3; i <= 10; i++) NR.rememberBlankAdmin(st, T, key(i));
  eq(plain(NR.blankAdminKeys(st, T)), [3, 4, 5, 6, 7, 8, 9, 10].map(key), 'the newest 8 keys of a repeater');
  for (let i = 0; i < 21; i++) NR.rememberBlankAdmin(st, key(100 + i), key(1));
  eq([NR.blankAdminKeys(st, T).length, NR.blankAdminKeys(st, key(100)).length, NR.blankAdminKeys(st, key(101)).length, NR.blankAdminKeys(st, key(120)).length],
    [0, 0, 1, 1], 'the newest 20 repeaters');
  NR.forgetBlankAdmin(st, key(101));
  eq(NR.blankAdminKeys(st, key(101)).length + ':' + NR.blankAdminKeys(st, key(102)).length, '0:1', 'forgetting one repeater keeps the others');
  eq(plain(NR.blankAdminKeys(store('{'), T)), [], 'unreadable storage: nothing');
  eq(plain(NR.blankAdminKeys(store(JSON.stringify({ [T.toLowerCase()]: ['<b>', 7, key(5)] })), T)), [key(5)], 'only real keys come back');
  eq(plain(NR.blankAdminKeys(null, T)), [], 'no storage: nothing');
  const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
  eq(plain(NR.rememberBlankAdmin(broken, T, key(1))), [key(1)], 'storage that throws: the page still gets the key');
  NR.forgetBlankAdmin(broken, T);
  assert(/^\{"[0-9a-f]{64}":\["[0-9a-f]{64}"\]/.test(st.raw()), 'stored as JSON of public keys');

  console.log('\nThe admin console\'s hand-over');
  eq(NR.HANDOVER_PATH, '/api/account/console-handover', 'the form posts to the hand-over');
  eq(NR.consoleErrorText('signed_out'), 'You are signed out. Sign in again, then open the admin console.', 'signed out');
  eq(NR.consoleErrorText('unavailable'), 'The admin console is not available on this site right now.', 'no console');
  eq(NR.consoleErrorText('too_many'), 'Too many sign-ins to the admin console. Please try again later.', 'over the limit');
  eq(NR.consoleErrorText('busy'), 'The admin console is busy right now. Please try again in a minute.', 'busy');
  eq(NR.consoleErrorText('failed'), 'The admin console did not open. Please try again.', 'failed');
  eq(['', null, undefined, 'SIGNED_OUT', 'toString', '__proto__', 'constructor', '<b>x</b>', 'signed_out ', 7].map(NR.consoleErrorText),
    Array(10).fill(''), 'any other value shows nothing, so a link cannot put its own words on the page');
}

// ── The session ──────────────────────────────────────────────────────────

async function ping() {
  console.log('\nPing');
  const r = await rig({ duplicate: true });
  const t0 = Math.floor(Date.now() / 1000);
  const res = await r.session.ping(r.say);
  eq([res.error, res.clock && res.clock.clock, res.clock && res.clock.forwardingDisabled], [undefined, r.clock - 7, true], 'the clock answer, matched to its tag');
  const sent = await r.opened(0);
  eq([sent.pkt.payloadName, sent.pkt.routeName, sent.pkt.hopCount, sent.pkt.hashSize, sent.plain[4], sent.plain[5]], ['ANON_REQ', 'DIRECT', 0, 2, 3, 0x40],
    'an anonymous clock request, direct with no hops at 2-byte hashes, asking for the answer direct with no hops (0x40)');
  eq([MR.parsePacket(r.emitted[0]).routeName, MR.parsePacket(r.emitted[0]).hashSize], ['DIRECT', 2],
    'the repeater answers along the reply path it was given, at its width');
  assert(MC.readU32le(sent.plain, 0) >= t0 && r.posts[0].body.observer === OBSERVER && r.posts[0].body.target === toHex(r.B.pubKey), 'its timestamp is now, through the chosen observer, to the target');
  assert(r.posts[0].body.tx === toHex(fromHex(r.posts[0].body.tx)) && /^[0-9a-f]+$/.test(r.posts[0].body.tx), 'the packet goes as lowercase hex');
  eq(plain(r.progress.map(function (p) { return p[1]; })), ['Sending a ping…', 'Handed to the observer…', 'Sent on air. Waiting for the answer…'], 'progress');
  eq(r.listeners.length, 0, 'it stops listening once answered');
  eq([r.timers.set, r.timers.cleared, r.timers.fired], [1, 1, 0], 'and stops its timer');
  assert(res.ms > 0 && res.ms < ANSWER, 'and times the answer');
  // A stale clock answer (the first ping's tag) re-sent under a new hash,
  // ahead of the real one.
  const firstTag = MC.readU32le(sent.plain, 0);
  r.deps.post = (function (orig) {
    return function (body) {
      setTimeout(async function () { r.packet(await r.reply(concat(u32le(firstTag), u32le(1234), fromHex('00'))), 'stale'); }, 1);
      return orig(body);
    };
  })(r.deps.post);
  const again = await r.session.ping(r.say);
  const second = await r.opened(1);
  eq(again.clock && again.clock.clock, r.clock - 7, 'a second ping takes its own answer, not an earlier ping\'s sent again');
  assert(MC.readU32le(second.plain, 0) > firstTag, 'a second ping has a later timestamp (strictly rising for the key)');
  assert(r.posts[1].at - r.posts[0].at >= SPACING + MARGIN - 5, 'and waits the observer spacing and a margin (' + (r.posts[1].at - r.posts[0].at) + ' ms)');
  eq(r.session.keyHex() && r.session.keyHex().slice(0, 2) !== toHex(r.B.pubKey).slice(0, 2), true, 'the key\'s hash is not the target\'s');

  const wide = await rig({ spacing: 300 });
  await wide.session.ping(wide.say);
  await wide.session.ping(wide.say);
  assert(wide.posts[1].at - wide.posts[0].at >= 300 + MARGIN - 5, 'a wider spacing is waited too (' + (wide.posts[1].at - wide.posts[0].at) + ' ms)');
}

async function guest() {
  console.log('\nGuest login, status and sensors');
  const r = await rig();
  const res = await r.session.guest(r.say);
  eq([res.error, res.login && res.login.role, res.status && res.status.battMilliVolts, res.telemetry && res.telemetry.fields.length],
    [undefined, 'guest', 4123, 2], 'logs in as guest, reads the status and the sensors');
  eq(plain(r.posts.map(function (p) { return MR.parsePacket(fromHex(p.body.tx)).payloadName; })), ['ANON_REQ', 'PATH', 'REQ', 'REQ'], 'login, path, two requests');
  const login = await r.opened(0);
  eq([login.pkt.routeName, login.pkt.hopCount, login.pkt.hashSize, toHex(login.plain.subarray(4))], ['DIRECT', 0, 2, '00'.repeat(12)],
    'a direct login with no hops at 2-byte hashes and a blank password (nothing after the timestamp)');
  const answer = MR.parsePacket(r.emitted[0]);
  eq([answer.payloadName, answer.routeName, answer.hopCount, answer.hashSize], ['RESPONSE', 'FLOOD', 0, 2],
    'with no path to us yet the repeater floods its answer, at the login\'s 2-byte hashes');
  const p = await r.opened(1);
  eq([p.pkt.routeName, p.pkt.hopCount, p.pkt.hashSize, p.plain[0], p.plain[1]], ['DIRECT', 0, 2, 0x40, 0xFF],
    'the path: answer with no hops at 2-byte hashes (0x40), nothing bundled');
  eq(r.outPath && [r.outPath.pathLenByte, r.outPath.path.length], [0x40, 0], 'which the repeater stores');
  const st = await r.opened(2);
  const tm = await r.opened(3);
  eq([st.pkt.hopCount, st.pkt.hashSize, tm.pkt.hopCount, tm.pkt.hashSize], [0, 2, 0, 2], 'both requests go with no hops at 2-byte hashes');
  eq(r.emitted.slice(1).map(function (raw) { const a = MR.parsePacket(raw); return [a.routeName, a.hashSize]; }),
    [['DIRECT', 2], ['DIRECT', 2]], 'and their answers come DIRECT along the stored path, at its width');
  const tags = [MC.readU32le(login.plain, 0), MC.readU32le(st.plain, 0), MC.readU32le(tm.plain, 0)];
  assert(tags[0] < tags[1] && tags[1] < tags[2], 'timestamps and tags rise strictly: ' + tags.join(' < '));
  eq([st.plain[4], tm.plain[4], toHex(tm.plain.subarray(5, 9))], [1, 3, '00000000'], 'status (1) and telemetry (3, everything allowed)');
  let spaced = true;
  for (let i = 1; i < r.posts.length; i++) if (r.posts[i].at - r.posts[i - 1].at < SPACING + MARGIN - 5) spaced = false;
  assert(spaced, 'every command waits the observer spacing');
  eq(plain(res.telemetry.fields.map(function (f) { return f.name; })), ['voltage', 'temperature'], 'the guest\'s base sensors');
  eq([r.fake.flashWrites, r.timers.set, r.timers.cleared], [0, 4, 4], 'a guest login writes nothing to flash; every wait\'s timer is stopped');

  // The repeater's answers to one request carry its tag: another tag's
  // answer during the status request is not taken for it.
  const r2 = await rig({
    inject: async function (rr, raw, n) {
      if (n !== 3) return;
      const stats = new Uint8Array(56);
      stats[0] = 0x57; stats[1] = 0x04; // 1111 mV
      rr.packet(await rr.reply(concat(u32le(await rr.tagOf(0)), stats))); // the login's tag
    },
  });
  const res2 = await r2.session.guest(r2.say);
  eq(res2.status && res2.status.battMilliVolts, 4123, 'an answer with another request\'s tag is not taken for the status');
}

// The session along a route through a repeater in between.
// The fake repeater is the target, as if M had passed each packet on.
async function alongAHop() {
  console.log('\nAlong a route through a repeater in between');
  const HOP = { hashSize: 2, hops: ['5a17'] };
  const r = await rig();
  let asked = 0;
  r.deps.route = function () { asked++; return HOP; };
  const res = await r.session.guest(r.say);
  eq([res.error, res.login && res.login.role, res.status && res.status.battMilliVolts, res.telemetry && res.telemetry.fields.length],
    [undefined, 'guest', 4123, 2], 'logs in as guest and reads the status and sensors along the route');
  const shapes = [];
  for (let i = 0; i < r.posts.length; i++) {
    const o = await r.opened(i);
    shapes.push([o.pkt.payloadName, o.pkt.routeName, o.pkt.hopCount, o.pkt.hashSize, o.pkt.path.join(' ')]);
  }
  eq(shapes, [['ANON_REQ', 'DIRECT', 1, 2, '5a17'], ['PATH', 'DIRECT', 1, 2, '5a17'], ['REQ', 'DIRECT', 1, 2, '5a17'], ['REQ', 'DIRECT', 1, 2, '5a17']],
    'login, PATH, status and sensors all go DIRECT along [5a17]');
  eq(MR.parsePacket(r.emitted[0]).routeName, 'FLOOD', 'the login\'s answer floods: the repeater has no way back to a new key yet');
  const p = await r.opened(1);
  eq([p.plain[0], toHex(p.plain.subarray(1, 3)), p.plain[3]], [0x41, '5a17', 0xFF], 'the PATH tells it to answer through [5a17] (0x41), nothing bundled');
  eq(r.outPath && [r.outPath.pathLenByte, toHex(Uint8Array.from(r.outPath.path))], [0x41, '5a17'], 'which the repeater stores');
  eq(asked, 1, 'the route is read once for the whole login');
  eq(r.posts.every(function (q) { return q.body.observer === OBSERVER; }), true, 'all through the observer picked');

  // A later action reads the route again: with none, its PATH puts the way back to no hops.
  r.deps.route = function () { return null; };
  await r.session.guest(r.say);
  const again = await r.opened(4);
  const p2 = await r.opened(5);
  eq([again.pkt.hopCount, p2.pkt.hopCount, p2.plain[0], r.outPath && r.outPath.pathLenByte], [0, 0, 0x40, 0x40],
    'a later login with no route goes with no hops, and its PATH puts the way back to no hops');

  // A ping along the route asks for its answer back along it.
  const r2 = await rig();
  r2.deps.route = function () { return HOP; };
  const pg = await r2.session.ping(r2.say);
  const s = await r2.opened(0);
  eq([pg.error, pg.clock && pg.clock.clock], [undefined, r2.clock - 7], 'a ping along the route is answered');
  eq([s.pkt.routeName, s.pkt.hopCount, s.pkt.path.join(' '), s.plain[4], s.plain[5], toHex(s.plain.subarray(6, 8))], ['DIRECT', 1, '5a17', 3, 0x41, '5a17'],
    'a clock request DIRECT along [5a17], asking for the answer back through [5a17]');
  eq([MR.parsePacket(r2.emitted[0]).routeName, MR.parsePacket(r2.emitted[0]).hashSize], ['DIRECT', 2], 'which the repeater answers along it');

  // The owner's own route, a chain: there in order, the
  // answer asked back the other way, and own on the POST.
  const rc = await rig();
  rc.deps.route = function () { return { hashSize: 2, hops: ['5a17', '77aa'] }; };
  rc.deps.own = function () { return true; };
  await rc.session.ping(rc.say);
  const sc = await rc.opened(0);
  eq([sc.pkt.routeName, sc.pkt.hopCount, sc.pkt.path.join(' '), sc.plain[5], toHex(sc.plain.subarray(6, 10))], ['DIRECT', 2, '5a17 77aa', 0x42, '77aa5a17'],
    'a clock request DIRECT along [5a17 77aa], asking for the answer back through [77aa 5a17]');
  eq(rc.posts.map((p) => p.body.own), [true], 'own on the POST');

  // A route given as no hops is the route not given.
  const r3 = await rig();
  r3.deps.route = function () { return { hashSize: 2, hops: [] }; };
  await r3.session.ping(r3.say);
  const s3 = await r3.opened(0);
  eq([s3.pkt.hopCount, s3.pkt.hashSize, s3.plain[5]], [0, 2, 0x40], 'a route with no hops: as before, no hops at 2-byte hashes both ways');

  // A route that cannot be used: refused before a key or a packet is made.
  for (const bad of [{ hashSize: 2, hops: ['5a17', '5a17'] }, { hashSize: 1, hops: ['5a'] }, { hashSize: 2, hops: ['5A17'] }, 'x']) {
    const rb = await rig();
    rb.deps.route = function () { return bad; };
    const a = await rb.session.ping(rb.say);
    const b = await rb.session.guest(rb.say);
    eq([a.error, b.error, rb.posts.length, rb.session.keyHex()],
      ['That route cannot be used. Pick another, or reload the page.', 'That route cannot be used. Pick another, or reload the page.', 0, null],
      'refused before a key or a packet: ' + JSON.stringify(bad));
  }
  eq(NR.refusalText(422, { reason: 'hop_invalid' }), 'That route through a repeater in between is not offered for this repeater now. Pick another, or reload the page.',
    'the server\'s hop_invalid in words');
}

async function relogin() {
  console.log('\nA second login in the same view');
  // The first login's answer, re-sent under a new hash during the second.
  let firstAnswer = null;
  const r = await rig({
    before: async function (rr) {
      if (firstAnswer) rr.packet(firstAnswer, 'replayed-login');
    },
  });
  const first = await r.session.guest(r.say);
  firstAnswer = r.emitted.find(function (raw) { return MR.parsePacket(raw).payloadName === 'RESPONSE'; });
  const second = await r.session.guest(r.say);
  eq([first.error, second.error, second.login && second.login.timestamp === first.login.timestamp + 1], [undefined, undefined, true],
    'the old login answer sent again is not taken; the repeater\'s next one (its clock rose) is');

  // A fresh clock answer to the ping (an answered tag) whose bytes look
  // like a login answer arrives while the login waits.
  let pingTag = 0;
  const r2 = await rig({
    inject: async function (rr, raw, n) {
      if (n === 2) rr.packet(await rr.reply(concat(u32le(pingTag), LOGIN_TAIL)), 'replayed-ping-answer');
    },
  });
  await r2.session.ping(r2.say);
  pingTag = await r2.tagOf(0);
  r2.clock += 10;
  const g = await r2.session.guest(r2.say);
  eq([g.error, g.login && g.login.timestamp], [undefined, r2.clock], 'a login-shaped answer starting with a tag this key sent (answered) is not the login answer');
}

async function clocksInStep() {
  console.log('\nClocks in step');
  // The repeater's clock reads the login's own timestamp.
  const T = 1796385600;
  const r = await rig({ clock: T });
  r.deps.now = function () { return T * 1000 + 500; };
  const g = await r.session.guest(r.say);
  eq([g.error, g.login && g.login.timestamp, await r.tagOf(0)], [undefined, T, T],
    'an answer whose clock is the login\'s own timestamp is the login answer');

  // Our own blank guest login sent back as the target's answer: it would open
  // with our secret and read like a login answer (its timestamp, then zeros),
  // but MeshRemote never opens a block this key sealed.
  const r2 = await rig({
    silent: 'login',
    inject: async function (rr, raw, n) {
      if (n !== 1) return;
      const pkt = MR.parsePacket(raw);
      rr.packet(MR.encodePacket({
        routeType: MR.ROUTE.DIRECT, payloadType: MR.PAYLOAD.RESPONSE, path: [], hashSize: 1,
        payload: concat(Uint8Array.of(pkt.payload[1], rr.B.pubKey[0]), pkt.payload.subarray(33)),
      }), 'reflected-login');
    },
  });
  const g2 = await r2.session.guest(r2.say);
  eq([g2.login, g2.loginUnanswered], [undefined, true], 'our own login sent back is not its answer');
  // The same bytes framed as the target's PATH: not an answer either.
  const r3 = await rig({
    silent: 'login',
    inject: async function (rr, raw, n) {
      if (n !== 1) return;
      const pkt = MR.parsePacket(raw);
      rr.packet(MR.encodePacket({
        routeType: MR.ROUTE.DIRECT, payloadType: MR.PAYLOAD.PATH, path: [], hashSize: 1,
        payload: concat(Uint8Array.of(pkt.payload[1], rr.B.pubKey[0]), pkt.payload.subarray(33)),
      }), 'reflected-login-path');
    },
  });
  const g3 = await r3.session.guest(r3.say);
  eq([g3.login, g3.loginUnanswered], [undefined, true], 'nor framed as a PATH');
}

async function admin() {
  console.log('\nA blank admin password');
  const r = await rig({ admin: true });
  const res = await r.session.guest(r.say);
  eq([res.login && res.login.isAdmin, res.adminKey === r.session.keyHex(), r.posts.length, r.fake.flashWrites], [true, true, 1, 1],
    'a login that comes back as admin stops there, with the key to remove (the repeater saved it)');
}

async function refusals() {
  console.log('\nWhen it does not go through');
  let r = await rig({ busyOnce: true });
  let res = await r.session.ping(r.say);
  eq([res.error, r.posts.length, r.posts[0].body.tx === r.posts[1].body.tx], [undefined, 2, true],
    'an observer_busy refusal (nothing went on air) is sent again once, the same packet');
  assert(r.posts[1].at - r.posts[0].at >= SPACING + MARGIN - 5, 'after the spacing');
  r = await rig({ busyAlways: true });
  res = await r.session.ping(r.say);
  eq([res.error, r.posts.length], ['The observer stayed busy. Try again in a moment.', 2], 'busy twice: it gives up');
  r = await rig({ drop: true });
  let t = Date.now();
  res = await r.session.ping(r.say);
  eq(res.error, 'The observer dropped it: its airtime for the hour is used up.', 'dropped: said at once');
  assert(Date.now() - t < ANSWER, 'without waiting for an answer');
  r = await rig({ silent: 'clock' });
  t = Date.now();
  res = await r.session.ping(r.say);
  assert(/^Sent on air, but no answer was heard within 0 s\. The repeater may not hear this observer, or no observer heard its answer\. A repeater answers at most 4 anonymous requests per 3 minutes/.test(res.error || '') && !/1\.14/.test(res.error),
    'sent but unanswered: said after the wait, naming the anonymous rate limit, not firmware before 1.14 (' + res.error + ')');
  assert(Date.now() - t >= ANSWER - 5 && Date.now() - t < ANSWER * 3, 'after the step\'s wait, not much longer (' + (Date.now() - t) + ' ms)');
  eq([r.listeners.length, r.timers.fired], [0, 1], 'and it stops listening');
  r = await rig({ status: { 1: 'published' }, silent: 'clock' });
  res = await r.session.ping(r.say);
  eq(res.error, 'The observer took it but did not report sending it within 0 s.', 'handed over, never reported sent: says so, no word on the rate limit');
  r = await rig({ status: { 1: 'unknown' }, silent: 'clock' });
  res = await r.session.ping(r.say);
  eq(res.error, 'No answer within 0 s.', 'the observer could not tell whether it went out: no answer, no word on the rate limit');
  r = await rig({ noResult: true });
  res = await r.session.ping(r.say);
  eq([res.error, r.posts.length, r.listeners.length],
    ['CoreScope took the command but did not hand it to the observer within 0 s, so it most likely did not go out.', 1, 0],
    'taken (202) but never handed over: says it most likely did not go out, not that the repeater was silent');
  const drops = [];
  r = await rig({ drop: true, onDrop: function (reason) { drops.push(reason); } });
  res = await r.session.ping(r.say);
  eq([res.error, drops], ['The observer dropped it: its airtime for the hour is used up.', ['budget']], 'a drop is reported with its reason, once');
  drops.length = 0;
  r = await rig({ onDrop: function (reason) { drops.push(reason); } });
  res = await r.session.ping(r.say);
  eq([res.error, drops], [undefined, []], 'no drop, no report');
  r = await rig({ http: { status: 429, body: { error: 'x', reason: 'rate_limited' }, retryAfter: '12' } });
  res = await r.session.ping(r.say);
  eq(res.error, 'Too many commands. Try again in 12 s.', 'a refused POST');
  r = await rig({ http: { status: 200, body: { id: 'x' } } });
  res = await r.session.ping(r.say);
  eq(res.error, ctx.window.MeshSession.lostAnswerText(200), 'an id with any status but 202 is not taken, and may come for a queued command');
  r = await rig({ http: { status: 504, body: null } });
  res = await r.session.ping(r.say);
  eq(res.error, 'CoreScope\'s answer did not come through (HTTP 504), so this page cannot tell whether it took the command. It may have gone out.',
    'a proxy\'s 504 is not CoreScope refusing it');
  r = await rig({ http: { status: 503, body: { error: 'Upstream unavailable' } } });
  res = await r.session.ping(r.say);
  eq(res.error, ctx.window.MeshSession.lostAnswerText(503), 'a proxy\'s 503 with a JSON error of its own is not CoreScope refusing it');
  r = await rig({ http: { status: 503, body: { error: 'the gateway is busy, please try again', queued: false } } });
  res = await r.session.ping(r.say);
  eq(res.error, 'The gateway queue is full. Try again shortly.', 'CoreScope\'s own 503, marked queued: false, is a refusal');
  r = await rig({ network: true });
  res = await r.session.ping(r.say);
  eq(res.error, 'Could not reach CoreScope.', 'no network');
  r = await rig({ hang: true });
  t = Date.now();
  res = await r.session.ping(r.say);
  eq([res.error, r.listeners.length], ['CoreScope did not answer within 0 s.', 0], 'a POST that never comes back ends after the wait');
  assert(Date.now() - t < ANSWER * 3, 'not later (' + (Date.now() - t) + ' ms)');
  r = await rig({ silent: 'login' });
  res = await r.session.guest(r.say);
  eq([res.loginUnanswered, /^Login: Sent on air/.test(res.error), r.posts.length], [true, true, 1], 'an unanswered login (a guest password, or out of reach) stops there');
  // No PUBACK in time (contract §9): it may have gone out, so as unanswered.
  r = await rig({ silent: 'login', status: { 1: 'publish_failed' }, reason: { 1: 'publish_timeout' } });
  res = await r.session.guest(r.say);
  eq([res.loginUnanswered, /^Login: CoreScope could not confirm that the observer got it/.test(res.error), r.posts.length], [true, true, 1],
    'a login whose delivery is unknown reads as unanswered, not as not sent');
  r = await rig({ http: { status: 403, body: { reason: 'not_verified_owner' } } });
  res = await r.session.guest(r.say);
  eq([res.loginUnanswered, res.error], [false, 'Login: Only a verified owner of this repeater can send to it.'], 'a login refused before sending: no word of a guest password');
  r = await rig({ drop: 2 });
  res = await r.session.guest(r.say);
  eq([res.login && res.login.role, res.error, r.posts.length, !!res.status], ['guest', 'Path: The observer dropped it: its airtime for the hour is used up.', 2, false],
    'a PATH that does not go out stops there');
  r = await rig({ status: { 2: 'unknown' } });
  res = await r.session.guest(r.say);
  eq([res.error, !!res.status, !!res.telemetry], [undefined, true, true], 'a PATH the observer reports as unknown counts as sent');
  r = await rig({ earlyResult: true });
  res = await r.session.ping(r.say);
  assert(!res.error && r.progress.filter(function (p) { return p[1] === 'Handed to the observer…'; }).length === 2, 'a result that arrives before the 202 is kept until the id is known');
  r = await rig({ earlyOthers: 3 });
  res = await r.session.ping(r.say);
  eq(res.error, undefined, 'other commands\' results before the 202 are not taken for ours');
  r = await rig({ earlyOthers: 80, earlyResult: true });
  res = await r.session.ping(r.say);
  assert(!res.error && r.progress.filter(function (p) { return p[1] === 'Handed to the observer…'; }).length === 2, 'ours is kept after 80 others (the newest are kept)');
}

async function hostile() {
  console.log('\nWhat is ignored');
  const B = await mc.identityFromSeed(fromHex(SEED_B));
  // Another node with the target's one-byte hash: only the MAC tells it apart.
  let C = null;
  for (let i = 0; i < 4096 && !C; i++) {
    const id = await mc.identityFromSeed(fromHex(i.toString(16).padStart(64, 'c')));
    if (id.pubKey[0] === B.pubKey[0]) C = id;
  }
  assert(!!C, 'found a key with the target\'s hash');
  let readsBefore = 0;
  const r = await rig({
    before: async function (rr) {
      rr.emit(null);
      rr.emit({ type: 'packet' });
      rr.emit({ type: 'packet', data: { raw_hex: 'zz' } });
      rr.emit({ type: 'packet', data: { raw_hex: 7 } });
      rr.emit({ type: 'packet', data: { raw_hex: '02' } });
      rr.emit({ type: 'downlink_result', data: { id: 'someone-else', status: 'dropped' } });
      readsBefore = spy.reads;
      // From the twin to us: both hashes right, another secret.
      const other = await mc.sharedSecret(C, rr.client);
      rr.packet(MR.encodePacket({ routeType: MR.ROUTE.FLOOD, payloadType: MR.PAYLOAD.RESPONSE,
        payload: await MR.sealDatagram(mc, C.pubKey, rr.client, other, concat(u32le(1), LOGIN_TAIL)) }));
      // The right key and hashes, one bit of the ciphertext flipped.
      const bad = await rr.answer(MR.PAYLOAD.RESPONSE, MR.ROUTE.FLOOD, concat(u32le(2), LOGIN_TAIL));
      bad[bad.length - 1] ^= 1;
      rr.packet(bad);
      await sleep(20);
    },
  });
  const res = await r.session.guest(r.say);
  eq([res.error, res.login && res.login.timestamp], [undefined, r.clock], 'junk, another node with the same hash, other commands and a broken MAC are skipped; the real answer counts');
  assert(spy.reads - readsBefore >= 3, 'the twin and the broken packet reached the MAC check (' + (spy.reads - readsBefore) + ' opened)');

  // A late answer to our own timed-out request is not a login answer.
  const r2 = await rig({ silent: 'status' });
  const first = await r2.session.guest(r2.say);
  assert(first.login && /^Sent on air, but no answer/.test(first.statusError || '') && first.telemetry, 'a status request that goes unanswered');
  const late = concat(u32le(r2.lastSilentTag), new Uint8Array(56)); // battery 0 mV: byte 4 is 0, as a login OK
  r2.deps.post = (function (orig) {
    let once = false;
    return function (body) {
      const out = orig(body);
      if (!once) { once = true; setTimeout(async function () { r2.packet(await r2.reply(late)); }, 1); }
      return out;
    };
  })(r2.deps.post);
  r2.clock += 100;
  const second = await r2.session.guest(r2.say);
  eq([second.error, second.login && second.login.timestamp], [undefined, r2.clock], 'its late answer is not taken for the next login answer; the real one is');

  // Each transmission is opened once: copies under one hash (other
  // observers', with other paths) are not opened again.
  const r3 = await rig({
    inject: async function (rr, raw, n) {
      if (n !== 2) return;
      const stale = await rr.reply(concat(u32le(5), u32le(1), fromHex('00')));
      const relayed = MR.encodePacket({ routeType: MR.ROUTE.FLOOD, payloadType: MR.PAYLOAD.RESPONSE, path: [0x31], payload: MR.parsePacket(stale).payload });
      const before = spy.reads;
      rr.packet(stale, 'one-transmission');
      rr.packet(stale, 'one-transmission');
      rr.packet(relayed, 'one-transmission');
      await sleep(20);
      rr.copiesOpened = spy.reads - before;
    },
  });
  await r3.session.ping(r3.say);
  await r3.session.ping(r3.say);
  eq(r3.copiesOpened, 1, 'three copies of one transmission are opened once');

  // A packet whose opening fails does not stop the session.
  const r4 = await rig({
    inject: async function (rr, raw, n) {
      if (n !== 2) return;
      const junk = await rr.reply(concat(u32le(9), u32le(9), fromHex('00')));
      const hex = toHex(MR.parsePacket(junk).payload);
      spy.throwOn = function (pkt) { return !!pkt && toHex(pkt.payload) === hex; };
      rr.packet(junk, 'throws');
      await sleep(10);
    },
  });
  await r4.session.ping(r4.say);
  const ok = await r4.session.ping(r4.say);
  spy.throwOn = null;
  eq(ok.error, undefined, 'a packet whose opening fails is skipped');
}

async function bounds() {
  console.log('\nWhat the session keeps is bounded');
  const r = await rig({ maxTags: 3, maxSeen: 2, duplicate: true });
  for (let i = 0; i < 5; i++) await r.session.ping(r.say);
  eq(plain(r.session.sizes()), { tags: 3, seen: 2 }, 'tags and packet hashes, to their bounds');
  // The oldest tag fell out: a login-shaped answer starting with it counts.
  const r2 = await rig({
    maxTags: 1,
    inject: async function (rr, raw, n) { if (n === 3) rr.packet(await rr.reply(concat(u32le(rr.oldTag), LOGIN_TAIL)), 'old-tag'); },
  });
  await r2.session.ping(r2.say);
  r2.oldTag = await r2.tagOf(0);
  await r2.session.ping(r2.say);
  const g = await r2.session.guest(r2.say);
  eq(g.login && g.login.timestamp, r2.oldTag, 'past the bound, an old tag is no longer refused (the bound holds)');
}

async function destroyed() {
  console.log('\nLeaving the page');
  spy.ids.length = 0;
  const r = await rig({ silent: 'clock' });
  const secrets = [];
  const ss = r.deps.mc.sharedSecret;
  r.deps.mc = Object.assign({}, mc, { sharedSecret: async function () { const s = await ss.apply(null, arguments); secrets.push(s); return s; } });
  r.session = NR.createSession(r.deps);
  const pending = r.session.ping(r.say);
  await sleep(SPACING);
  const key = r.session.keyHex();
  r.session.destroy();
  const res = await pending;
  eq([res.error, r.listeners.length, r.session.keyHex(), !!key], ['Stopped.', 0, null, true], 'a running command stops, listening ends, the key is gone');
  eq([spy.ids.length, secrets.length], [1, 1], 'one key and one secret were made');
  eq([zero(spy.ids[0].seed), zero(spy.ids[0].prvKey), zero(secrets[0])], [true, true, true], 'its seed, private key and secret are zeroed');
  let refused = false;
  try { await r.session.ping(r.say); } catch (e) { refused = true; }
  eq([refused, spy.ids.length], [true, 1], 'and the session takes no more commands, making no new key for them');

  // Leaving while the next command waits for the spacing: nothing more goes out.
  const r2 = await rig({ spacing: 300 });
  await r2.session.ping(r2.say);
  const next = r2.session.ping(r2.say);
  await sleep(50);
  r2.session.destroy();
  eq([(await next).error, r2.posts.length], ['Stopped.', 1], 'a command waiting for the spacing is not sent');

  // Leaving while the key is being made: it is zeroed all the same.
  spy.ids.length = 0;
  const r3 = await rig();
  const early = r3.session.ping(r3.say);
  r3.session.destroy();
  let threw = false;
  try { await early; } catch (e) { threw = true; }
  eq([threw, r3.posts.length, r3.session.keyHex(), spy.ids.length, spy.ids.length && zero(spy.ids[0].seed) && zero(spy.ids[0].prvKey)],
    [true, 0, null, 1, true], 'a key made after the view went is zeroed and never used');
}

async function mounting() {
  console.log('\nMounting');
  let boots = 0;
  ctx.window.Account = { boot: function () { boots++; return new Promise(function () {}); } };
  ctx.window.onWS = function () {};
  const host = { isConnected: true, hidden: true };
  const hex = 'ab'.repeat(32);
  const views = [
    NR.mount(host, { role: 'companion', public_key: hex }, null, {}),
    NR.mount(host, { role: 'room', public_key: hex }, null, {}),
    NR.mount(host, { role: 'repeater', public_key: 'xyz' }, null, {}),
    NR.mount(null, { role: 'repeater', public_key: hex }, null, {}),
  ];
  eq([boots, views.every(function (v) { return typeof v.destroy === 'function'; })], [0, true], 'nothing for a companion, a room, a bad key or no host: not even the account is read');
  const a = NR.mount(host, { role: 'repeater', public_key: hex }, null, {});
  eq(boots, 1, 'a repeater with a host reads the account');
  // A re-render of the same node keeps its view (a running command goes on);
  // another node's page destroys it, its key with it.
  const same = NR.mount({ isConnected: true, hidden: true }, { role: 'repeater', public_key: hex }, a, {});
  const other = NR.mount({ isConnected: true, hidden: true }, { role: 'repeater', public_key: 'cd'.repeat(32) }, a, {});
  eq([same === a, other !== a, a.adopt({ isConnected: true })], [true, true, false], 'the same node keeps its view; another node destroys it');
  // The page with mesh-session.js missing (it failed to load).
  const bare = { window: { MeshCrypto: MC, MeshRemote: MR, Account: ctx.window.Account, onWS: ctx.window.onWS }, console: console };
  vm.createContext(bare);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/node-remote.js'), 'utf8'), bare);
  const before = boots;
  const lone = bare.window.NodeRemote.mount({ isConnected: true, hidden: true }, { role: 'repeater', public_key: hex }, null, {});
  eq([boots - before, typeof lone.destroy], [0, 'function'], 'without mesh-session.js: no section, not even the account is read');
  delete ctx.window.Account;
  delete ctx.window.onWS;
}

async function routeDetailsOf() {
  console.log('\nWho hears whom, per route');
  const saved = ctx.window.NodeTelemetry;
  delete ctx.window.NodeTelemetry;
  eq(JSON.stringify(NR.routeDetails([{ observer: 'ab'.repeat(32) }])), '{}', 'without node-telemetry.js: no details, nothing thrown');
  let args = null;
  const NT = {
    agoText: function () { return 'ago'; },
    routeOptions: function (list, ago) {
      args = [list, ago];
      return [{ observer: 'ab'.repeat(32), hop: '', detail: 'heard directly' }, { observer: 'ab'.repeat(32), hop: '5a17', detail: 'through 5a17' }];
    },
  };
  ctx.window.NodeTelemetry = NT;
  const list = [{ observer: 'x' }];
  const d = NR.routeDetails(list);
  const want = {};
  want['AB'.repeat(32) + '~'] = 'heard directly';
  want['AB'.repeat(32) + '~5a17'] = 'through 5a17';
  eq(JSON.stringify(d), JSON.stringify(want), 'keyed by the observer upper-cased and the hop (none for a direct one)');
  eq([args[0] === list, args[1] === NT.agoText], [true, true], 'the routes as given, with the telemetry block\'s own ago text');
  if (saved === undefined) delete ctx.window.NodeTelemetry;
  else ctx.window.NodeTelemetry = saved;
}

async function fakeRepeater() {
  console.log('\nThe simulated repeater keeps the firmware\'s rules');
  const B = await mc.identityFromSeed(fromHex(SEED_B));
  const out = [];
  const fake = createFakeRepeater({ mc: mc, MC: MC, MR: MR, identity: B, emit: function (raw) { out.push(raw); } });
  const me = await MR.newIdentityFor(mc, B.pubKey);
  const secret = await mc.sharedSecret(me, B.pubKey);
  const req = (tag) => MR.buildRequest(mc, me, B.pubKey, secret, MR.NO_HOPS, tag, MR.REQ_TYPE_GET_STATUS, fromHex('01020304'));
  await fake.handle(await req(100));
  eq(out.length, 0, 'a REQ from a key that never logged in gets no answer');
  await fake.handle(await MR.buildLogin(mc, me, B.pubKey, secret, 50, false, ''));
  await fake.handle(await MR.buildLogin(mc, me, B.pubKey, secret, 40, false, ''));
  eq(out.length, 2, 'a login, and a blank login from a known key (no replay check for it)');
  await fake.handle(await req(100));
  await fake.handle(await req(100));
  await fake.handle(await req(99));
  eq(out.length, 3, 'a REQ is answered once; the same or an older tag is a replay');
  const fresh = await MR.newIdentityFor(mc, B.pubKey);
  const fs2 = await mc.sharedSecret(fresh, B.pubKey);
  const g = createFakeRepeater({ mc: mc, MC: MC, MR: MR, identity: B, opts: { guestPassword: 'x' }, emit: function (raw) { out.push(raw); } });
  await g.handle(await MR.buildLogin(mc, fresh, B.pubKey, fs2, 60, false, ''));
  eq(out.length, 3, 'a blank login to a repeater with a guest password gets no answer');
}

// What the browser sent, by payload name.
const kinds = (r) => r.posts.map(function (p) { return MR.parsePacket(fromHex(p.body.tx)).payloadName; }).join(' ');

// A rig whose session waits after answers (quietMs, settleMaxMs; none: off),
// with r.heardAt: when each emitted packet (a copy too) reached the page, by
// emit order.
async function timedRig(opts, quiet, max) {
  const r = await rig(opts);
  r.heardAt = [];
  r.listeners.push(function (msg) { if (msg.type === 'packet' && r.heardAt.length < r.emitted.length) r.heardAt.push(Date.now()); });
  if (quiet != null) r.session = NR.createSession(Object.assign({}, r.deps, { quietMs: quiet, settleMaxMs: max }));
  return r;
}

// The packet after an answer that came by flood waits for that
// answer's copies to end (MeshSession's follow), and a status that still
// comes by flood sends the PATH once more. Real timers: the rig's spacing
// and margin hold a send 290 ms after the one before, so the waits here are
// longer than that.
async function afterAFlood() {
  console.log('\nAfter an answer that came by flood');
  const floodRig = timedRig;
  const answeredAt = (r, n) => r.heardAt[n];

  // Copies of the login answer at 100, 200 and 300 ms, each sooner than
  // 150 ms after the one before: the PATH waits until 150 ms after the last.
  let r = await floodRig({ floodCopies: [100, 200, 300] }, 150, 2000);
  let res = await r.session.guest(r.say);
  eq([res.error, res.status && res.status.battMilliVolts, res.telemetry && res.telemetry.fields.length, kinds(r)],
    [undefined, 4123, 2, 'ANON_REQ PATH REQ REQ'], 'the guest status still works, with one PATH');
  let gap = r.posts[1].at - answeredAt(r, 0);
  assert(gap >= 300 + 150 - 15 && gap < 300 + 150 + 150, 'the PATH waits until 150 ms after the last copy (' + gap + ' ms after the answer)');
  eq(r.emitted.map(function (raw) { return MR.parsePacket(raw).routeName; }).join(' '), 'FLOOD FLOOD FLOOD FLOOD DIRECT DIRECT',
    'the login answer and its three copies, all heard before the PATH; then it took: status and sensors come DIRECT');
  gap = r.posts[2].at - r.posts[1].at;
  assert(gap < SPACING + MARGIN + 100, 'a DIRECT answer holds nothing back: the status goes after the spacing (' + gap + ' ms)');
  const WAIT = 'Waiting for the repeaters nearby to stop passing on its answer…';
  eq(r.progress.filter(function (p) { return p[1] === WAIT; }).length, 1, 'the page says what the PATH waits for, once: nothing else was held');
  eq(r.progress.map(function (p) { return p[1]; }).indexOf(WAIT) > r.progress.map(function (p) { return p[1]; }).indexOf('Logged in. Telling it the way back…'), true, 'after it says it is logged in');

  // No copies: quietMs after the answer.
  r = await floodRig({}, 450, 2000);
  await r.session.guest(r.say);
  gap = r.posts[1].at - answeredAt(r, 0);
  assert(gap >= 450 - 15 && gap < 450 + 150, 'with no copies the PATH goes quietMs after the answer (' + gap + ' ms)');

  // Copies that never stop: at most settleMaxMs after the answer.
  const endless = [];
  for (let ms = 100; ms <= 1600; ms += 100) endless.push(ms);
  r = await floodRig({ floodCopies: endless }, 150, 700);
  await r.session.guest(r.say);
  gap = r.posts[1].at - answeredAt(r, 0);
  assert(gap >= 700 - 15 && gap < 700 + 150, 'copies that keep coming hold the PATH at most settleMaxMs (' + gap + ' ms)');

  // Another packet's copies do not hold it.
  r = await floodRig({}, 400, 2000);
  const other = setInterval(function () { r.emit({ type: 'packet', data: { hash: 'someone-else', raw_hex: '00' } }); }, 50);
  await r.session.guest(r.say);
  clearInterval(other);
  gap = r.posts[1].at - answeredAt(r, 0);
  assert(gap < 400 + 150, 'other packets do not hold it (' + gap + ' ms)');

  // Without quietMs (the admin console today) nothing is followed.
  r = await floodRig({ floodCopies: [100, 250, 400, 550] });
  await r.session.guest(r.say);
  gap = r.posts[1].at - r.posts[0].at;
  assert(gap < SPACING + MARGIN + 100, 'without quietMs the PATH goes after the spacing alone (' + gap + ' ms)');
  eq([r.timers.set, r.timers.cleared], [4, 4], 'and no timer of its own');

  // (b) The first PATH is lost: the status comes by flood, and the PATH goes
  // once more before the sensors, which then come DIRECT.
  r = await floodRig({ losePaths: 1 }, 450, 2000);
  res = await r.session.guest(r.say);
  eq([res.error, res.status && res.status.battMilliVolts, res.telemetry && res.telemetry.fields.length, kinds(r)],
    [undefined, 4123, 2, 'ANON_REQ PATH REQ PATH REQ'], 'a lost PATH: the status by flood, then the PATH again, then the sensors');
  eq(r.emitted.map(function (raw) { return MR.parsePacket(raw).routeName; }).join(' '), 'FLOOD FLOOD DIRECT',
    'the login and status answers flooded, the sensors came DIRECT along the second PATH');
  const p1 = await r.opened(1);
  const p2 = await r.opened(3);
  eq([p2.pkt.routeName, p2.pkt.hopCount, p2.plain[0], p2.plain[1]], ['DIRECT', 0, 0x40, 0xFF], 'the second PATH carries the same way back');
  assert(r.posts[1].body.tx !== r.posts[3].body.tx && toHex(p1.plain.subarray(2, 6)) !== toHex(p2.plain.subarray(2, 6)),
    'with new random bytes, so it is not the same packet again');
  eq(r.progress.some(function (p) { return p[1] === 'It answered by flood. Telling it the way back again…'; }), true, 'and says so');
  gap = r.posts[3].at - answeredAt(r, 1);
  assert(gap >= 450 - 15 && gap < 450 + 150, 'the second PATH also waits for the status answer\'s copies (' + gap + ' ms)');

  // Every PATH lost: one more, no third.
  r = await floodRig({ losePaths: true }, 50, 500);
  res = await r.session.guest(r.say);
  eq([kinds(r), r.fake.pathsLost, res.telemetry && res.telemetry.fields.length], ['ANON_REQ PATH REQ PATH REQ', 2, 2],
    'every PATH lost: it tries once more, not again; the sensors still come, by flood');

  // No status answer: no second PATH (nothing says the first was lost);
  // the status is asked for once more, then the sensors.
  r = await floodRig({ silent: 'status', losePaths: 1 }, 50, 500);
  res = await r.session.guest(r.say);
  eq([kinds(r), !!res.statusError], ['ANON_REQ PATH REQ REQ REQ', true], 'no status answer: no second PATH');

  // destroy() while the PATH waits for the copies: the wait ends, its
  // listener and timer go, and nothing more is sent.
  r = await floodRig({ floodCopies: [100, 200, 300, 400, 500, 600] }, 300, 3000);
  const running = r.session.guest(r.say);
  await new Promise(function (ok) {
    const t = setInterval(function () { if (r.heardAt.length >= 1) { clearInterval(t); ok(); } }, 5);
  });
  await sleep(150);
  r.session.destroy();
  res = await running;
  await sleep(700);
  eq([kinds(r), res.error, r.listeners.length, r.timers.set === r.timers.cleared + r.timers.fired],
    ['ANON_REQ', 'Path: Stopped.', 1, true], 'destroy during the wait: no PATH, no listener left but the test\'s own, no timer pending');
}

// A DIRECT answer heard from the target itself while a
// repeater in between still has to pass it on holds the next packet until
// the last hop's copy is heard, at most settleMaxMs.
async function afterARelay() {
  console.log('\nA DIRECT answer a repeater in between still passes on');
  const HOP = { hashSize: 2, hops: ['5a17'] };
  const WAIT = 'Waiting for the repeater in between to pass on its answer…';
  const routeOf = (raw) => { const p = MR.parsePacket(raw); return p.routeName + ' [' + p.path.join(' ') + ']'; };

  // One hop, passing the answer on 400 ms after the target sent it.
  let r = await timedRig({ hopCopies: [400] }, 150, 2000);
  r.deps.route = function () { return HOP; };
  r.session = NR.createSession(Object.assign({}, r.deps, { quietMs: 150, settleMaxMs: 2000 }));
  let res = await r.session.guest(r.say);
  eq([res.error, res.status && res.status.battMilliVolts, res.telemetry && res.telemetry.fields.length, kinds(r)],
    [undefined, 4123, 2, 'ANON_REQ PATH REQ REQ'], 'the guest status works along the hop, with one PATH');
  eq(r.emitted.slice(0, 3).map(routeOf), ['FLOOD []', 'DIRECT [5a17]', 'DIRECT []'],
    'the login answer floods; the status answer is heard from the target with [5a17] to go, then from 5a17');
  let gap = r.posts[3].at - r.heardAt[1];
  assert(gap >= 400 - 15 && gap < 400 + 150, 'the sensors request waits for 5a17\'s copy (' + gap + ' ms after the answer)');
  assert(r.posts[3].at >= r.heardAt[2], 'and goes after it');
  eq(r.progress.filter(function (p) { return p[1] === WAIT; }).length, 1, 'the page says what it waits for');

  // The hop's copy is never heard: settleMaxMs.
  r = await timedRig({ hopCopies: [] }, 150, 700);
  r.deps.route = function () { return HOP; };
  r.session = NR.createSession(Object.assign({}, r.deps, { quietMs: 150, settleMaxMs: 700 }));
  await r.session.guest(r.say);
  gap = r.posts[3].at - r.heardAt[1];
  assert(gap >= 700 - 15 && gap < 700 + 150, 'a copy never heard holds it at most settleMaxMs (' + gap + ' ms)');

  // A chain of two: the first hop's copy (one hop still to go) does not end
  // the wait, the second's does.
  const TWO = { hashSize: 2, hops: ['5a17', '6b28'] };
  r = await timedRig({ hopCopies: [200, 450] }, 150, 2000);
  r.deps.route = function () { return TWO; };
  r.session = NR.createSession(Object.assign({}, r.deps, { quietMs: 150, settleMaxMs: 2000 }));
  res = await r.session.guest(r.say);
  eq(r.emitted.slice(1, 4).map(routeOf), ['DIRECT [6b28 5a17]', 'DIRECT [5a17]', 'DIRECT []'], 'the status answer back along the chain, hop by hop');
  gap = r.posts[3].at - r.heardAt[1];
  assert(gap >= 450 - 15 && gap < 450 + 150, 'the wait ends at the last hop\'s copy, not the first\'s (' + gap + ' ms)');
  eq(res.telemetry && res.telemetry.fields.length, 2, 'and the sensors come');

  // No hop to go (a direct route): nothing waits.
  r = await timedRig({ hopCopies: [400] }, 150, 2000);
  await r.session.guest(r.say);
  gap = r.posts[3].at - r.posts[2].at;
  assert(gap < SPACING + MARGIN + 100, 'an answer with no hop to go holds nothing (' + gap + ' ms)');
  eq(r.progress.some(function (p) { return p[1] === WAIT; }), false, 'and says nothing of it');

  // Without quietMs (the admin console today): nothing waits.
  r = await timedRig({ hopCopies: [400] });
  r.deps.route = function () { return HOP; };
  r.session = NR.createSession(r.deps);
  await r.session.guest(r.say);
  gap = r.posts[3].at - r.posts[2].at;
  assert(gap < SPACING + MARGIN + 100, 'without quietMs the sensors go after the spacing alone (' + gap + ' ms)');
}

// A status or sensors request that went on air (the observer
// said sent) and got no answer within its wait is asked for once more, as a
// new packet. Nothing else is: not one that may not have gone out, one
// CoreScope or the observer refused, a login or a ping.
async function retries() {
  console.log('\nA read with no answer is asked for once more');
  const RETRY = 'No answer. Asking once more…';
  const typeOf = async (r, i) => (await r.opened(i)).plain[4];
  const retried = (r) => r.progress.filter(function (p) { return p[1] === RETRY; }).length;
  eq(NR.RETRY_TEXT, RETRY, 'the text the page shows');

  // The status answer lost once: asked again, answered.
  let r = await rig({ loseAnswers: { status: 1 } });
  let res = await r.session.guest(r.say);
  eq([res.error, res.statusError, res.status && res.status.battMilliVolts, res.telemetry && res.telemetry.fields.length, kinds(r)],
    [undefined, undefined, 4123, 2, 'ANON_REQ PATH REQ REQ REQ'], 'a status answer lost once: the status is asked for again and comes');
  eq([await typeOf(r, 2), await typeOf(r, 3), await typeOf(r, 4)],
    [MR.REQ_TYPE_GET_STATUS, MR.REQ_TYPE_GET_STATUS, MR.REQ_TYPE_GET_TELEMETRY_DATA], 'status, status again, then the sensors');
  const t1 = await r.tagOf(2);
  const t2 = await r.tagOf(3);
  const p1 = await r.opened(2);
  const p2 = await r.opened(3);
  assert(t2 > t1 && r.posts[2].body.tx !== r.posts[3].body.tx && toHex(p1.plain.subarray(9, 13)) !== toHex(p2.plain.subarray(9, 13)),
    'as a new packet: a later tag and new random bytes (a repeater drops a packet whose hash it has seen)');
  assert(r.posts[3].at - r.posts[2].at >= ANSWER - 5, 'after the first one\'s wait ran out (' + (r.posts[3].at - r.posts[2].at) + ' ms)');
  eq(retried(r), 1, 'and the page says it asks once more');

  // Lost twice: one more try, not two.
  r = await rig({ loseAnswers: { status: 2 } });
  res = await r.session.guest(r.say);
  eq([kinds(r), /^Sent on air, but no answer/.test(res.statusError || ''), !!res.status, res.telemetry && res.telemetry.fields.length, retried(r)],
    ['ANON_REQ PATH REQ REQ REQ', true, false, 2, 1], 'lost twice: the status fails after one more try; the sensors still come');

  // The sensors answer lost once.
  r = await rig({ loseAnswers: { telemetry: 1 } });
  res = await r.session.guest(r.say);
  eq([kinds(r), res.telemetryError, res.telemetry && res.telemetry.fields.length, await typeOf(r, 3), await typeOf(r, 4), retried(r)],
    ['ANON_REQ PATH REQ REQ REQ', undefined, 2, MR.REQ_TYPE_GET_TELEMETRY_DATA, MR.REQ_TYPE_GET_TELEMETRY_DATA, 1],
    'a sensors answer lost once: the sensors are asked for again and come');

  // The most a Guest status sends: the PATH lost, the status answer lost
  // once (the second comes by flood: the PATH goes again), the sensors
  // answer lost once.
  r = await timedRig({ losePaths: 1, loseAnswers: { status: 1, telemetry: 1 } }, 50, 500);
  res = await r.session.guest(r.say);
  eq([kinds(r), res.status && res.status.battMilliVolts, res.telemetry && res.telemetry.fields.length, retried(r)],
    ['ANON_REQ PATH REQ REQ PATH REQ REQ', 4123, 2, 2], 'at most seven packets: a status by flood after its retry still sends the PATH again');

  // Not when it may not have gone out, or never did.
  r = await rig({ silent: 'status', status: { 3: 'unknown' } });
  res = await r.session.guest(r.say);
  eq([kinds(r), res.statusError, retried(r)], ['ANON_REQ PATH REQ REQ', 'No answer within 0 s.', 0], 'the observer could not tell whether it went out: not asked again');
  r = await rig({ silent: 'status', status: { 3: 'published' } });
  res = await r.session.guest(r.say);
  eq([kinds(r), retried(r)], ['ANON_REQ PATH REQ REQ', 0], 'handed to the observer, never reported sent: not asked again');
  r = await rig({ silent: 'status', drop: 3 });
  res = await r.session.guest(r.say);
  eq([kinds(r), res.statusError, retried(r)], ['ANON_REQ PATH REQ REQ', 'The observer dropped it: its airtime for the hour is used up.', 0],
    'dropped by the observer: not asked again');

  // CoreScope refusing it (the account's limit): not asked again.
  for (const n of [3, 4]) {
    r = await rig();
    let calls = 0;
    r.deps.post = (function (orig) {
      return function (body) {
        calls++;
        if (calls === n) return Promise.resolve({ status: 429, body: { error: 'x', reason: 'rate_limited' }, retryAfter: '53' });
        return orig(body);
      };
    })(r.deps.post);
    res = await r.session.guest(r.say);
    eq([calls, n === 3 ? res.statusError : res.telemetryError, retried(r)], [4, 'Too many commands. Try again in 53 s.', 0],
      (n === 3 ? 'the status' : 'the sensors') + ' refused by CoreScope (429): not asked again');
  }

  // A login or a ping with no answer is not sent again.
  r = await rig({ silent: 'login' });
  res = await r.session.guest(r.say);
  eq([r.posts.length, retried(r)], [1, 0], 'an unanswered login: one packet');
  r = await rig({ silent: 'clock' });
  res = await r.session.ping(r.say);
  eq([r.posts.length, retried(r)], [1, 0], 'an unanswered ping: one packet');

  // Leaving the page while the first status request waits: nothing more.
  r = await rig({ loseAnswers: { status: 1 } });
  const running = r.session.guest(r.say);
  await new Promise(function (ok) {
    const t = setInterval(function () { if (r.posts.length >= 3) { clearInterval(t); ok(); } }, 5);
  });
  await sleep(50);
  r.session.destroy();
  try { await running; } catch (e) { /* the sensors cannot be built without the key */ }
  await sleep(ANSWER + 100);
  eq([r.posts.length, retried(r)], [3, 0], 'leaving during the wait: the status is not asked again');

  // Leaving just as the wait runs out (its result is in, the next step not
  // begun): not asked again either.
  r = await rig({ loseAnswers: { status: 1 } });
  const setTimer = r.deps.setTimer;
  r.deps.setTimer = function (fn, ms) {
    return setTimer(function () { fn(); if (r.posts.length === 3) r.session.destroy(); }, ms);
  };
  r.session = NR.createSession(r.deps);
  try { await r.session.guest(r.say); } catch (e) { /* the sensors cannot be built without the key */ }
  await sleep(ANSWER + 100);
  eq([r.posts.length, retried(r)], [3, 0], 'leaving as the wait runs out: not asked again');
}

(async function () {
  helpers();
  await ping();
  await guest();
  await alongAHop();
  await afterAFlood();
  await afterARelay();
  await retries();
  await relogin();
  await clocksInStep();
  await admin();
  await refusals();
  await hostile();
  await bounds();
  await destroyed();
  await mounting();
  await routeDetailsOf();
  await fakeRepeater();
  finished = true;
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed > 0) process.exit(1);
})().catch(function (e) {
  finished = true;
  console.error('test crashed: ' + (e && e.stack || e));
  process.exit(1);
});
