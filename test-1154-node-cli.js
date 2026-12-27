/**
 * #1154 M1 — unit tests for the CLI channel (public/node-cli.js): three
 * CLI lines (`get name`, `set name <x>`, `advert`) sent to a repeater or
 * room server through the owner's companion, after NodeLogin's admin login.
 * The real node-login.js and node-cli.js are loaded into a vm context, as
 * index.html loads them, and driven against a small fake companion below
 * that follows the firmware for frames 2 and 10, on a virtual clock.
 *
 *   1. the frame bytes against the firmware layout (quoted below);
 *   2. the allowlist guard: txt_type 1, the logged-in node's prefix, and
 *      only the three lines; anything else throws before the transport;
 *   3. the parse of the queued message frames (V3 and legacy) and of the
 *      `get name` reply;
 *   4. reply matching: by the node's 6-byte prefix AND txt_type 1; another
 *      node's CLI reply, a DM, a room post, a channel message and noise
 *      pushes (0x83 / 0x88) are not the reply; drained messages are kept;
 *   5. retries and timeouts: 3 attempts of clamp(est + 3 s, 5 s, 20 s),
 *      then a timeout; `advert` is sent once, never retried;
 *   6. review fixes on PR #1210: getName refuses a name `set name` could
 *      not write back (N2); a late sync answer goes to drained (N3); one run
 *      at a time (N4); dispose, send() rejecting, a stale companion answer
 *      (N5); and the uncorrelated "OK" M2 must confirm with `get name` (N1).
 *
 * Firmware (MeshCore a2921870, firmware/), the lines these tests follow:
 *
 *   examples/companion_radio/MyMesh.cpp
 *     10   #define CMD_SEND_TXT_MSG              2
 *     18   #define CMD_SYNC_NEXT_MESSAGE         10
 *     81   #define RESP_CODE_SENT                6  // reply to CMD_SEND_TXT_MSG
 *     82   #define RESP_CODE_CONTACT_MSG_RECV    7  // a reply to CMD_SYNC_NEXT_MESSAGE (ver < 3)
 *     83   #define RESP_CODE_CHANNEL_MSG_RECV    8  // a reply to CMD_SYNC_NEXT_MESSAGE (ver < 3)
 *     85   #define RESP_CODE_NO_MORE_MESSAGES    10 // a reply to CMD_SYNC_NEXT_MESSAGE
 *     91   #define RESP_CODE_CONTACT_MSG_RECV_V3 16 // a reply to CMD_SYNC_NEXT_MESSAGE (ver >= 3)
 *     92   #define RESP_CODE_CHANNEL_MSG_RECV_V3 17 // a reply to CMD_SYNC_NEXT_MESSAGE (ver >= 3)
 *     120  #define PUSH_CODE_MSG_WAITING           0x83
 *     125  #define PUSH_CODE_LOG_RX_DATA           0x88
 *     1121 } else if (cmd_frame[0] == CMD_SEND_TXT_MSG && len >= 14) {
 *     1122   int i = 1;
 *     1123   uint8_t txt_type = cmd_frame[i++];
 *     1124   uint8_t attempt = cmd_frame[i++];
 *     1125   uint32_t msg_timestamp;
 *     1126   memcpy(&msg_timestamp, &cmd_frame[i], 4);
 *     1127   i += 4;
 *     1128   uint8_t *pub_key_prefix = &cmd_frame[i];
 *     1129   i += 6;
 *     1130   ContactInfo *recipient = lookupContactByPubKey(pub_key_prefix, 6);
 *     1131   if (recipient && (txt_type == TXT_TYPE_PLAIN || txt_type == TXT_TYPE_CLI_DATA || txt_type == TXT_TYPE_CLI_COMMAND)) {
 *     1132     char *text = (char *)&cmd_frame[i];
 *     1133     int tlen = len - i;
 *     1138     if (txt_type == TXT_TYPE_CLI_DATA || txt_type == TXT_TYPE_CLI_COMMAND) {
 *     1139       msg_timestamp = getRTCClock()->getCurrentTimeUnique(); // Use node's RTC instead of app timestamp to avoid tripping replay protection
 *     1140       result = sendCommandData(*recipient, msg_timestamp, attempt, txt_type, text, est_timeout);
 *     1141       expected_ack = 0; // no Ack expected
 *     1155       out_frame[0] = RESP_CODE_SENT;
 *     1156       out_frame[1] = (result == MSG_SEND_SENT_FLOOD) ? 1 : 0;
 *     1157       memcpy(&out_frame[2], &expected_ack, 4);
 *     1158       memcpy(&out_frame[6], &est_timeout, 4);
 *     1162     writeErrFrame(recipient == NULL
 *     1163                       ? ERR_CODE_NOT_FOUND
 *     1164                       : ERR_CODE_UNSUPPORTED_CMD); // unknown recipient, or unsupported TXT_TYPE_*
 *     427  void MyMesh::queueMessage(const ContactInfo &from, uint8_t txt_type, mesh::Packet *pkt, ...
 *     430    if (app_target_ver >= 3) {
 *     431      out_frame[i++] = RESP_CODE_CONTACT_MSG_RECV_V3;
 *     432      out_frame[i++] = (int8_t)(pkt->getSNR() * 4);
 *     433      out_frame[i++] = 0; // reserved1
 *     434      out_frame[i++] = 0; // reserved2
 *     436      out_frame[i++] = RESP_CODE_CONTACT_MSG_RECV;
 *     438    memcpy(&out_frame[i], from.id.pub_key, 6);
 *     439    i += 6; // just 6-byte prefix
 *     440    uint8_t path_len = out_frame[i++] = pkt->isRouteFlood() ? pkt->path_len : 0xFF;
 *     441    out_frame[i++] = txt_type;
 *     442    memcpy(&out_frame[i], &sender_timestamp, 4);
 *     444    if (extra_len > 0) {   (the 4-byte sender prefix of a TXT_TYPE_SIGNED_PLAIN, :555)
 *     448    int tlen = strlen(text); // TODO: UTF-8 ??   (no NUL is queued)
 *     453    addToOfflineQueue(out_frame, i);
 *     457      frame[0] = PUSH_CODE_MSG_WAITING; // send push 'tickle'
 *     520  void MyMesh::onCommandDataRecv(...) { ... queueMessage(from, TXT_TYPE_CLI_DATA, ...)
 *     548-560 the channel message: [17, snr, 0, 0, channel_idx, path_len, TXT_TYPE_PLAIN, ts(4), text]
 *          (legacy [8, channel_idx, path_len, txt_type, ts(4), text])
 *     1406 } else if (cmd_frame[0] == CMD_SYNC_NEXT_MESSAGE) {
 *     1408   if ((out_len = getFromOfflineQueue(out_frame)) > 0) {   (FIFO: the top item, :236-250)
 *     1412     out_frame[0] = RESP_CODE_NO_MORE_MESSAGES;
 *   src/helpers/TxtDataHelpers.h:6-9  TXT_TYPE_PLAIN 0, TXT_TYPE_CLI_DATA 1,
 *     TXT_TYPE_SIGNED_PLAIN 2, TXT_TYPE_CLI_COMMAND 3
 *   examples/simple_repeater/MyMesh.cpp:830, 881 — a CLI line only from an
 *     admin; the reply is a TXT_MSG with `temp[4] = (TXT_TYPE_CLI_DATA << 2)`.
 *   examples/simple_room_server/MyMesh.cpp:476-495 — CLI_DATA from an admin
 *     runs the CLI; a TXT_TYPE_PLAIN line is posted to the room (addPost).
 *   src/helpers/CommonCLI.cpp:729-730 `get name` → sprintf(reply, "> %s",
 *     _prefs->node_name); :525-532 `set name` → "OK" or "Error, bad chars";
 *     :206-209 `advert` → "OK - Advert sent".
 *
 * Usage: node test-1154-node-cli.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push({ name, fn }); }

function load() {
  const ctx = { console, Date, JSON, Math, Promise, Uint8Array, TextEncoder, TextDecoder, Error, TypeError, Object, Array, String, Number, RegExp,
    setTimeout, clearTimeout };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const f of ['node-login.js', 'node-cli.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), ctx, { filename: f });
  }
  return ctx;
}
const ctx = load();
const K = ctx.NodeCli;
const NL = ctx.NodeLogin;

const NODE = '1a2b3c4d5e6f' + '77'.repeat(26);
const OTHER = 'aabbccddeeff' + '11'.repeat(26);
const NODE_PRE = [0x1a, 0x2b, 0x3c, 0x4d, 0x5e, 0x6f];
const OTHER_PRE = [0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff];
const T0 = Date.UTC(2026, 11, 7, 12, 0, 0);
const T0S = Math.floor(T0 / 1000);

// A virtual clock: run() lets microtasks settle, then jumps to the next timer.
function makeClock(start) {
  let now = start, seq = 0;
  const timers = [];
  return {
    now: () => now,
    setTimeout(fn, ms) { const t = { at: now + Math.max(0, ms || 0), fn, id: ++seq }; timers.push(t); return t.id; },
    clearTimeout(id) { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    async run(promise) {
      let done = false, val, err;
      promise.then((v) => { done = true; val = v; }, (e) => { done = true; err = e; });
      for (let guard = 0; guard < 200000; guard++) {
        for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
        if (done) break;
        if (!timers.length) throw new Error('nothing left to run, the promise never settled');
        timers.sort((a, b) => a.at - b.at || a.id - b.id);
        const t = timers.shift();
        now = Math.max(now, t.at);
        t.fn();
      }
      if (err) throw err;
      return val;
    },
  };
}

const enc = new TextEncoder();
const dec = new TextDecoder();
function u32le(b, i) { return (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0; }
function le32(n) { return [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255]; }

// contactMsg builds a queued contact message as queueMessage does
// (companion MyMesh.cpp:427-453): V3 [16, snr, 0, 0, prefix(6), path_len,
// txt_type, ts(4), (extra), text], legacy [7, prefix(6), path_len, …].
function contactMsg(prefix, txtType, text, o) {
  const opt = o || {};
  const head = opt.legacy ? [7] : [16, opt.snr == null ? 0x14 : opt.snr, 0, 0];
  const extra = txtType === 2 ? [9, 9, 9, 9] : [];
  return Uint8Array.from([...head, ...prefix, opt.pathLen == null ? 0xff : opt.pathLen, txtType, ...le32(opt.ts || T0S), ...extra, ...enc.encode(text)]);
}
// channelMsg: [17, snr, 0, 0, channel_idx, path_len, 0, ts(4), text]
// (companion MyMesh.cpp:548-560), legacy [8, channel_idx, path_len, 0, ts, text].
function channelMsg(idx, text, o) {
  const opt = o || {};
  const head = opt.legacy ? [8] : [17, 0x10, 0, 0];
  return Uint8Array.from([...head, idx, 2, 0, ...le32(T0S), ...enc.encode(text)]);
}

// fakeCompanion follows the companion firmware for frames 2 and 10: a
// CMD_SEND_TXT_MSG to a contact with txt_type 0/1/3 answers RESP_CODE_SENT
// [6, flood, ack=0, est_timeout]; an unknown prefix ERR_CODE_NOT_FOUND, any
// other txt_type ERR_CODE_UNSUPPORTED_CMD. The node's reply is queued in
// the offline queue (FIFO) with a 0x83 push; CMD_SYNC_NEXT_MESSAGE pops the
// top item or answers [10]. o.node(text, n) says what the node does with the
// n-th CLI line: { reply, afterMs } or null (no answer); o.estMs is
// est_timeout.
function fakeCompanion(clock, o) {
  const opt = o || {};
  const listeners = new Set();
  const state = { sent: [], cli: [], queue: [], silentCompanion: false, listeners };
  const contacts = opt.contacts || [NODE_PRE];
  function emit(f, ms) { clock.setTimeout(() => listeners.forEach((cb) => cb(Uint8Array.from(f))), ms || 1); }
  function enqueue(frame, ms) {
    clock.setTimeout(() => {
      state.queue.push(Uint8Array.from(frame));
      listeners.forEach((cb) => cb(Uint8Array.from([0x83])));
    }, ms || 1);
  }
  const transport = {
    onFrame(cb) { listeners.add(cb); return () => listeners.delete(cb); },
    async send(raw) {
      const f = Uint8Array.from(raw);
      state.sent.push({ at: clock.now(), code: f[0], bytes: f });
      if (opt.sendError) { const e = opt.sendError(f, state.sent.length); if (e) throw e; }
      if (opt.companion) { const handled = opt.companion(f, state, emit); if (handled) return; }
      if (state.silentCompanion) return;
      if (f[0] === 2 && f.length >= 14) {
        const txt = f[1];
        const pre = Array.from(f.slice(7, 13));
        const known = contacts.some((c) => c.every((b, i) => b === pre[i]));
        if (!known) return emit([1, 2]);
        if (!(txt === 0 || txt === 1 || txt === 3)) return emit([1, 1]);
        const text = dec.decode(f.slice(13));
        const est = opt.estMs == null ? 4000 : opt.estMs;
        state.cli.push({ at: clock.now(), txtType: txt, attempt: f[2], text });
        emit([6, 1, 0, 0, 0, 0, ...le32(est)]);
        const act = opt.node ? opt.node(text, state.cli.length, txt) : null;
        if (act && act.reply != null) enqueue(contactMsg(NODE_PRE, 1, act.reply), act.afterMs || 1500);
        return;
      }
      if (f[0] === 10) {
        const top = state.queue.shift();
        return emit(top ? Array.from(top) : [10], opt.syncDelayMs ? opt.syncDelayMs(state.sent.length) : 1);
      }
    },
  };
  return { transport, state, emit, enqueue };
}

function setup(o) {
  const opt = o || {};
  const clock = makeClock(T0);
  const fake = fakeCompanion(clock, opt);
  const logs = [];
  const ch = K.createChannel({ transport: fake.transport, pubkey: NODE, clock, onLog: (t) => logs.push(t) });
  return { clock, fake, ch, logs };
}
// A node that answers each line as the firmware does (CommonCLI.cpp).
function honestNode(name) {
  let current = name;
  return (text) => {
    if (text === 'get name') return { reply: '> ' + current };
    if (text.startsWith('set name ')) {
      const x = text.slice(9);
      if (/[[\]\\:,?*]/.test(x)) return { reply: 'Error, bad chars' };
      current = x; return { reply: 'OK' };
    }
    if (text === 'advert') return { reply: 'OK - Advert sent' };
    return { reply: 'Unknown command' };
  };
}
// rejectsAtOnce: p must reject with re before any timer runs (a guard
// that fires on entry, not after a wait).
async function rejectsAtOnce(p, re, msg) {
  let done = false, err = null;
  p.then(() => { done = true; }, (e) => { done = true; err = e; });
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.ok(done, (msg || '') + ': still pending');
  assert.ok(err && re.test(err.message), (msg || '') + ': ' + (err ? err.message : 'resolved'));
}
function cliFrames(fake) { return fake.state.sent.filter((s) => s.code === 2); }

console.log('\n=== #1154 M1 CLI channel (node-cli.js) ===\n');

// ── 1. Frame bytes ──────────────────────────────────────────────────────

test('frame: CMD_SEND_TXT_MSG [2, txt_type 1, attempt, ts(4) LE, prefix(6), text] (companion MyMesh.cpp:1121-1133)', () => {
  const f = K.encodeCli(NODE, 'get name', 2, 0x6a2b3c4d);
  assert.strictEqual(f[0], 2, 'CMD_SEND_TXT_MSG (:10)');
  assert.strictEqual(f[1], 1, 'TXT_TYPE_CLI_DATA (TxtDataHelpers.h:7); 0 would be a room post (simple_room_server :489-495)');
  assert.strictEqual(f[2], 2, 'attempt');
  assert.strictEqual(u32le(f, 3), 0x6a2b3c4d, 'msg_timestamp, little-endian (memcpy :1126)');
  assert.deepStrictEqual(Array.from(f.slice(7, 13)), NODE_PRE, 'the 6-byte pubkey prefix (:1128-1130)');
  assert.strictEqual(dec.decode(f.slice(13)), 'get name', 'the text, no NUL (tlen = len - i, :1133)');
  assert.strictEqual(f.length, 13 + 8);
  assert.ok(f.length >= 14, 'len >= 14 (:1121)');
  assert.deepStrictEqual(Array.from(K.encodeCli(NODE.toUpperCase(), 'advert', 0, 1).slice(7, 13)), NODE_PRE, 'an upper-case key gives the same prefix');
  assert.deepStrictEqual(Array.from(K.encodeSync()), [10], 'CMD_SYNC_NEXT_MESSAGE (:18, :1406)');
  assert.strictEqual(K.TXT_TYPE_CLI_DATA, 1);
  assert.deepStrictEqual(Array.from(K.ALLOWED_FRAME_CODES), [2, 10]);
  assert.throws(() => K.encodeCli('zz', 'advert', 0, 1), /64 hex/);
});

test('frame: a UTF-8 name is sent as its bytes (set name copies bytes, CommonCLI.cpp:527)', () => {
  const f = K.encodeCli(NODE, 'set name Bjørn 7KQ2MX', 0, T0S);
  assert.deepStrictEqual(Array.from(f.slice(13)), Array.from(enc.encode('set name Bjørn 7KQ2MX')));
});

test('frame: the channel writes the browser\'s time and attempt 0, 1, 2 (the companion re-stamps CLI data, :1139)', async () => {
  const s = setup({ node: () => null, estMs: 0 });
  await s.clock.run(s.ch.getName());
  const fr = cliFrames(s.fake);
  assert.strictEqual(fr.length, 3);
  fr.forEach((x, i) => {
    assert.strictEqual(x.bytes[1], 1);
    assert.strictEqual(x.bytes[2], i, 'attempt ' + i);
    assert.strictEqual(u32le(x.bytes, 3), Math.floor(x.at / 1000));
    assert.deepStrictEqual(Array.from(x.bytes.slice(7, 13)), NODE_PRE);
  });
});

// ── 2. The allowlist guard ──────────────────────────────────────────────

test('allowlist: exactly `get name`, `set name <x>` (1–31 bytes, no control characters) and `advert`', () => {
  for (const ok of ['get name', 'advert', 'set name X', 'set name Hilltop 7KQ2MX', 'set name ' + 'a'.repeat(31), 'set name Bjørn', 'set name  padded']) {
    assert.strictEqual(K.allowedCli(ok), true, ok);
  }
  for (const bad of ['', 'get name ', ' get name', 'GET NAME', 'get  name', 'get radio', 'set name', 'set name ', 'set name ' + 'a'.repeat(32),
    'set name ' + 'ø'.repeat(16), 'set name a\nreboot', 'set name a\rb', 'set name a\u0000b', 'set name a\u007fb', 'advert.zerohop', 'advert ',
    'reboot', 'password hunter2', 'set radio 869.5,250,11,5', 'set prv.key 00', 'erase', '01|get name', 'set repeat off', null, undefined, 42]) {
    assert.strictEqual(K.allowedCli(bad), false, JSON.stringify(bad));
  }
  assert.strictEqual(K.MAX_NAME_BYTES, 31, 'node_name[32] (CommonCLI.h:29), copied with a NUL');
});

test('allowlist: checkFrame refuses txt_type 0/2/3, another prefix, a disallowed text and any other frame code', () => {
  const pre = NODE.slice(0, 12);
  const good = K.encodeCli(NODE, 'advert', 0, T0S);
  assert.strictEqual(K.checkFrame(good, pre), '');
  assert.strictEqual(K.checkFrame(K.encodeSync(), pre), '');
  for (const t of [0, 2, 3]) {
    const f = Uint8Array.from(good); f[1] = t;
    assert.match(K.checkFrame(f, pre), /txt_type/, 'txt_type ' + t);
  }
  assert.match(K.checkFrame(K.encodeCli(OTHER, 'advert', 0, T0S), pre), /prefix/);
  for (const at of [0, 5]) {
    const near = Uint8Array.from(good); near[7 + at] ^= 1; // a prefix that differs in one byte only
    assert.match(K.checkFrame(near, pre), /prefix/, 'prefix byte ' + at);
  }
  const reboot = Uint8Array.from([...good.slice(0, 13), ...enc.encode('reboot')]);
  assert.match(K.checkFrame(reboot, pre), /not allowed/);
  assert.match(K.checkFrame(Uint8Array.from([2, 1, 0, 0, 0, 0, 0, ...NODE_PRE]), pre), /not allowed/, 'an empty text');
  assert.match(K.checkFrame(good.slice(0, 10), pre), /short/);
  for (const code of [5, 6, 26, 29, 3, 7, 14, 50, 0x85]) {
    assert.match(K.checkFrame(Uint8Array.from([code, 1, 0]), pre), /Frame not allowed/, 'code ' + code);
  }
  assert.match(K.checkFrame(Uint8Array.from([10, 0]), pre), /Frame not allowed/, 'a sync frame is the bare code');
});

test('allowlist: run() of a disallowed line throws before anything reaches the transport', async () => {
  const s = setup({ node: honestNode('Hilltop') });
  for (const line of ['reboot', 'password x', 'set radio 869.5,250,11,5', 'get name\nreboot', 'set prv.key 00']) {
    await assert.rejects(s.clock.run(s.ch.run(line)), /not allowed/, line);
  }
  assert.deepStrictEqual(s.fake.state.sent, [], 'nothing was written');
});

test('allowlist: setName refuses a name the guard does not allow, before sending', async () => {
  const s = setup({ node: honestNode('Hilltop') });
  await assert.rejects(s.clock.run(s.ch.setName('a'.repeat(32))), /not allowed/);
  await assert.rejects(s.clock.run(s.ch.setName('x\nreboot')), /not allowed/);
  await assert.rejects(s.clock.run(s.ch.setName('')), /not allowed/);
  assert.deepStrictEqual(s.fake.state.sent, []);
});

// ── 3. Parsing ──────────────────────────────────────────────────────────

test('parse: V3 and legacy contact messages, a signed post (4 extra bytes), channel messages, NO_MORE', () => {
  const v3 = K.parseQueued(contactMsg(NODE_PRE, 1, '> Hilltop', { snr: 0xf0, pathLen: 2, ts: 0x01020304 }));
  assert.deepStrictEqual(JSON.parse(JSON.stringify(v3)),
    { kind: 'contact', prefix: NODE.slice(0, 12), txtType: 1, ts: 0x01020304, pathLen: 2, snr: -4, text: '> Hilltop' });
  const legacy = K.parseQueued(contactMsg(NODE_PRE, 1, 'OK', { legacy: true }));
  assert.strictEqual(legacy.kind, 'contact'); assert.strictEqual(legacy.prefix, NODE.slice(0, 12));
  assert.strictEqual(legacy.txtType, 1); assert.strictEqual(legacy.text, 'OK'); assert.strictEqual(legacy.snr, null);
  const signed = K.parseQueued(contactMsg(NODE_PRE, 2, 'room post'));
  assert.strictEqual(signed.txtType, 2); assert.strictEqual(signed.text, 'room post', 'the 4-byte sender prefix is skipped (:555)');
  const ch = K.parseQueued(channelMsg(3, 'Public: hello'));
  assert.deepStrictEqual([ch.kind, ch.channel, ch.text, ch.prefix], ['channel', 3, 'Public: hello', null]);
  const chl = K.parseQueued(channelMsg(1, 'hi', { legacy: true }));
  assert.deepStrictEqual([chl.kind, chl.channel, chl.text], ['channel', 1, 'hi']);
  assert.strictEqual(K.parseQueued(Uint8Array.from([27, 0, 0, 0, 1, 2, 5, 0, 1, 9])).kind, 'channel-data');
  assert.strictEqual(K.parseQueued(Uint8Array.from([10])).kind, 'none');
  assert.strictEqual(K.parseQueued(Uint8Array.from([16, 0, 0])), null, 'too short');
  assert.strictEqual(K.parseQueued(Uint8Array.from([0x83])), null);
});

test('parse: `get name` is "> <name>" exactly (CommonCLI.cpp:729-730); anything else is null', () => {
  assert.strictEqual(K.parseGetName('> Hilltop'), 'Hilltop');
  assert.strictEqual(K.parseGetName('> Hilltop 7KQ2MX'), 'Hilltop 7KQ2MX');
  assert.strictEqual(K.parseGetName('>  two spaces '), ' two spaces ', 'kept exactly: the restore must write it back unchanged');
  assert.strictEqual(K.parseGetName('> Bjørn 🛰'), 'Bjørn 🛰');
  assert.strictEqual(K.parseGetName('> '), null, 'an empty name cannot be restored');
  for (const bad of ['OK', 'Hilltop', '>Hilltop', 'Unknown command', '', null, undefined, '> a\nb']) {
    assert.strictEqual(K.parseGetName(bad), null, JSON.stringify(bad));
  }
});

// ── 4. Reply matching, noise and drained messages ───────────────────────

test('getName: one line, one reply', async () => {
  const s = setup({ node: honestNode('Hilltop') });
  const r = await s.clock.run(s.ch.getName());
  assert.deepStrictEqual(JSON.parse(JSON.stringify(r)), { ok: true, name: 'Hilltop', ts: T0S, attempt: 1 });
  assert.deepStrictEqual(s.fake.state.cli.map((c) => [c.txtType, c.text]), [[1, 'get name']]);
  assert.deepStrictEqual(Array.from(s.ch.drained()), []);
});

test('match: another node\'s CLI reply, a DM from the node, a room post and a channel message are not the reply; they are kept', async () => {
  const s = setup({
    contacts: [NODE_PRE, OTHER_PRE],
    node: (text) => {
      if (text !== 'get name') return null;
      s.fake.enqueue(contactMsg(OTHER_PRE, 1, '> Imposter'), 200);       // another node's CLI reply
      s.fake.enqueue(contactMsg(NODE_PRE, 0, '> Not a CLI reply'), 300); // a DM from the node itself
      s.fake.enqueue(contactMsg(NODE_PRE, 2, '> room post'), 400);       // a room's signed post
      s.fake.enqueue(channelMsg(0, '> Public'), 500);
      return { reply: '> Hilltop', afterMs: 1500 };
    },
  });
  const r = await s.clock.run(s.ch.getName());
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.name, 'Hilltop');
  const d = Array.from(s.ch.drained(), (m) => [m.kind, m.prefix, m.txtType, m.text]);
  assert.deepStrictEqual(d, [
    ['contact', OTHER.slice(0, 12), 1, '> Imposter'],
    ['contact', NODE.slice(0, 12), 0, '> Not a CLI reply'],
    ['contact', NODE.slice(0, 12), 2, '> room post'],
    ['channel', null, 0, '> Public'],
  ]);
});

test('match: messages queued before the line (the owner\'s DMs, a channel post) are drained first and kept, and a stale CLI reply of this node is dropped', async () => {
  const s = setup({ contacts: [NODE_PRE, OTHER_PRE], node: honestNode('Hilltop') });
  s.fake.state.queue.push(contactMsg(OTHER_PRE, 0, 'dinner at 7?'), channelMsg(1, 'Public: hi'), contactMsg(NODE_PRE, 1, '> Stale'));
  const r = await s.clock.run(s.ch.getName());
  assert.strictEqual(r.name, 'Hilltop', 'not the stale "> Stale" from before the line was sent');
  assert.deepStrictEqual(Array.from(s.ch.drained(), (m) => m.text), ['dinner at 7?', 'Public: hi']);
  const firstCli = s.fake.state.sent.findIndex((x) => x.code === 2);
  assert.deepStrictEqual(s.fake.state.sent.slice(0, firstCli).map((x) => x.code), [10, 10, 10, 10], 'the queue was drained before the line');
});

test('match: noise pushes (0x88 RX log, 0x82, a stray 0x85) and a 0x83 with an empty queue change nothing', async () => {
  const s = setup({
    node: (text) => {
      s.fake.emit([0x88, 0x10, 0x20, 1, 2, 3], 100);
      s.fake.emit([0x82, 1, 2, 3, 4, 5, 6, 7, 8], 150);
      s.fake.emit([0x85, 1, ...NODE_PRE, 0, 0, 0, 0, 3, 1], 200);
      s.fake.emit([0x83], 250); // a tickle, but the queue is still empty
      return honestNode('Hilltop')(text);
    },
  });
  const r = await s.clock.run(s.ch.getName());
  assert.strictEqual(r.name, 'Hilltop');
  assert.deepStrictEqual(Array.from(s.ch.drained()), []);
});

test('match: a reply whose 0x83 tickle was lost is still read at the end of the window', async () => {
  const s = setup({ node: () => null, estMs: 1000 });
  // Queue the reply without the push, as when the companion's serial was busy.
  s.clock.setTimeout(() => s.fake.state.queue.push(contactMsg(NODE_PRE, 1, '> Quiet')), 1200);
  const r = await s.clock.run(s.ch.getName());
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.name, 'Quiet');
  assert.strictEqual(cliFrames(s.fake).length, 1, 'no second attempt');
});

test('match: the legacy (ver < 3) contact frame is read too', async () => {
  const s = setup({ node: () => null });
  s.clock.setTimeout(() => s.fake.enqueue(contactMsg(NODE_PRE, 1, '> Old', { legacy: true }), 0), 1500);
  const r = await s.clock.run(s.ch.getName());
  assert.strictEqual(r.name, 'Old');
});

test('drained: the list is bounded and returned as a copy', async () => {
  const s = setup({ contacts: [NODE_PRE, OTHER_PRE], node: honestNode('Hilltop') });
  for (let i = 0; i < K.MAX_DRAINED + 10; i++) s.fake.state.queue.push(contactMsg(OTHER_PRE, 0, 'm' + i));
  await s.clock.run(s.ch.getName());
  await s.clock.run(s.ch.getName());
  const d = s.ch.drained();
  assert.strictEqual(d.length, K.MAX_DRAINED);
  assert.strictEqual(d[d.length - 1].text, 'm' + (K.MAX_DRAINED + 9), 'the newest kept');
  d.length = 0;
  assert.strictEqual(s.ch.drained().length, K.MAX_DRAINED);
});

test('setName / advert: the firmware\'s replies', async () => {
  const s = setup({ node: honestNode('Hilltop') });
  const a = await s.clock.run(s.ch.setName('Hilltop 7KQ2MX'));
  assert.deepStrictEqual([a.ok, a.reply, a.reason], [true, 'OK', undefined]);
  const g = await s.clock.run(s.ch.getName());
  assert.strictEqual(g.name, 'Hilltop 7KQ2MX');
  const b = await s.clock.run(s.ch.setName('bad:name'));
  assert.deepStrictEqual([b.ok, b.reply, b.reason], [false, 'Error, bad chars', 'bad-chars']);
  const c = await s.clock.run(s.ch.advert());
  assert.deepStrictEqual([c.ok, c.reply], [true, 'OK - Advert sent']);
  assert.deepStrictEqual(s.fake.state.cli.map((x) => x.text), ['set name Hilltop 7KQ2MX', 'get name', 'set name bad:name', 'advert']);
  assert.ok(s.fake.state.cli.every((x) => x.txtType === 1));
});

test('getName: refuses a name that `set name` could not write back (a TAB, another control character, DEL) (review N2)', async () => {
  // The firmware keeps a TAB in node_name (UTF8Helpers.h:56-80 allows \t,
  // CommonCLI.cpp:22-28 checks only [ ] \\ : , ? *), but allowedCli refuses
  // it, so a restore of that name would throw. getName must refuse it first.
  for (const name of ['a\tb', 'x\u0001y', 'del\u007f']) {
    assert.strictEqual(K.allowedCli('set name ' + name), false, JSON.stringify(name));
    const s = setup({ node: honestNode(name) });
    const r = await s.clock.run(s.ch.getName());
    assert.deepStrictEqual([r.ok, r.reason, r.name], [false, 'unwritable-name', undefined], JSON.stringify(name));
    assert.strictEqual(r.reply, '> ' + name);
  }
  for (const name of ['Hilltop', ' padded ', 'Bjørn 🛰']) {
    const s = setup({ node: honestNode(name) });
    const r = await s.clock.run(s.ch.getName());
    assert.strictEqual(r.name, name, 'a name getName returns can be written back');
    assert.strictEqual(K.allowedCli('set name ' + r.name), true);
  }
});

test('getName: a reply that is not "> name" is a bad reply', async () => {
  const s = setup({ node: () => ({ reply: 'Unknown command' }) });
  const r = await s.clock.run(s.ch.getName());
  assert.deepStrictEqual([r.ok, r.reason, r.reply], [false, 'bad-reply', 'Unknown command']);
});

// ── 5. Retries and timeouts ─────────────────────────────────────────────

test('timeout: 3 attempts of clamp(est + 3 s, 5 s, 20 s), then no-answer', async () => {
  for (const [est, win] of [[0, 5000], [4000, 7000], [30000, 20000]]) {
    const s = setup({ node: () => null, estMs: est });
    const r = await s.clock.run(s.ch.getName());
    assert.deepStrictEqual([r.ok, r.reason, r.attempts], [false, 'no-answer', 3], 'est ' + est);
    const fr = cliFrames(s.fake);
    assert.strictEqual(fr.length, 3, 'est ' + est);
    assert.strictEqual(K.replyWindowMs(est), win);
    // Each attempt waits its whole window after the SENT answer (1 ms later).
    assert.ok(fr[1].at - fr[0].at >= win, 'gap ' + (fr[1].at - fr[0].at) + ' ≥ ' + win);
    assert.ok(fr[1].at - fr[0].at < win + 100, 'gap ' + (fr[1].at - fr[0].at) + ' < ' + (win + 100));
    assert.ok(s.clock.now() - fr[2].at >= win, 'the last attempt waited too');
  }
  assert.strictEqual(K.ATTEMPTS, 3);
});

test('timeout: a reply on the 3rd attempt is taken', async () => {
  const s = setup({ node: (text, n) => (n === 3 ? { reply: '> Third' } : null) });
  const r = await s.clock.run(s.ch.getName());
  assert.deepStrictEqual([r.ok, r.name, r.attempt], [true, 'Third', 3]);
});

test('timeout: a silent companion (no SENT within 3 s) is retried, then "silent"', async () => {
  const s = setup({ node: honestNode('Hilltop') });
  s.fake.state.silentCompanion = true;
  const r = await s.clock.run(s.ch.getName());
  assert.deepStrictEqual([r.ok, r.reason], [false, 'silent']);
  assert.strictEqual(cliFrames(s.fake).length, 3);
});

test('companion error: a node that is not a contact (ERR_CODE_NOT_FOUND) stops at once', async () => {
  const s = setup({ contacts: [OTHER_PRE], node: honestNode('Hilltop') });
  const r = await s.clock.run(s.ch.getName());
  assert.deepStrictEqual([r.ok, r.reason, r.code], [false, 'not-contact', 2]);
  assert.strictEqual(cliFrames(s.fake).length, 1);
});

test('advert: sent ONCE, never retried (a resend is another flood advert)', async () => {
  const s = setup({ node: () => null });
  const r = await s.clock.run(s.ch.advert());
  assert.deepStrictEqual([r.ok, r.reason, r.attempts], [false, 'no-answer', 1]);
  assert.strictEqual(cliFrames(s.fake).length, 1);
  assert.strictEqual(K.ADVERT_ATTEMPTS, 1);
  const s2 = setup({ node: honestNode('x') });
  s2.fake.state.silentCompanion = true;
  await s2.clock.run(s2.ch.advert());
  assert.strictEqual(cliFrames(s2.fake).length, 1, 'not even when the companion was silent');
});

test('setName: retried up to 3 times (writing the same name again is harmless)', async () => {
  const s = setup({ node: (text, n) => (n === 2 ? { reply: 'OK' } : null) });
  const r = await s.clock.run(s.ch.setName('Hilltop'));
  assert.deepStrictEqual([r.ok, r.attempt], [true, 2]);
  assert.deepStrictEqual(s.fake.state.cli.map((x) => x.text), ['set name Hilltop', 'set name Hilltop']);
});

test('a late reply to attempt 1 that arrives during attempt 2 is taken (the same line, the same answer)', async () => {
  const s = setup({ node: (text, n) => (n === 1 ? { reply: '> Late', afterMs: 9000 } : null), estMs: 2000 });
  const r = await s.clock.run(s.ch.getName());
  assert.deepStrictEqual([r.ok, r.name, r.attempt], [true, 'Late', 2]);
});

test('dispose: unsubscribes and ends a pending wait', async () => {
  const s = setup({ node: () => null, estMs: 20000 });
  const p = s.ch.getName();
  s.clock.setTimeout(() => s.ch.dispose(), 2000);
  assert.strictEqual(s.fake.state.listeners.size, 1, 'subscribed while open');
  const r = await s.clock.run(p);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(r)), { ok: false, reason: 'disposed', attempts: 1 });
  assert.strictEqual(s.fake.state.listeners.size, 0, 'dispose unsubscribed the listener');
  assert.strictEqual(cliFrames(s.fake).length, 1, 'no attempt after dispose');
});

test('send() rejecting (the link dropped): run() rejects with the transport error, and the channel is not left busy', async () => {
  let fail = true;
  const s = setup({ node: honestNode('Hilltop'), sendError: (f) => (fail && f[0] === 2 ? new Error('NetworkError: device disconnected') : null) });
  await assert.rejects(s.clock.run(s.ch.getName()), /device disconnected/);
  assert.strictEqual(cliFrames(s.fake).length, 1, 'not retried: the transport error is the caller\'s to handle');
  fail = false;
  const r = await s.clock.run(s.ch.getName());
  assert.strictEqual(r.name, 'Hilltop', 'a later run works');
});

test('single flight: run() rejects "busy" while a run is in flight, and writes nothing (review N4)', async () => {
  const s = setup({ node: honestNode('Hilltop') });
  const first = s.ch.getName();
  await Promise.all([
    rejectsAtOnce(s.ch.run('advert'), /busy/, 'run'),
    rejectsAtOnce(s.ch.setName('Other'), /busy/, 'setName'),
    rejectsAtOnce(s.ch.getName(), /busy/, 'getName'),
    rejectsAtOnce(s.ch.advert(), /busy/, 'advert'),
  ]);
  const r = await s.clock.run(first);
  assert.strictEqual(r.name, 'Hilltop');
  assert.deepStrictEqual(s.fake.state.cli.map((c) => c.text), ['get name'], 'only the first run wrote a line');
  const a = await s.clock.run(s.ch.advert());
  assert.strictEqual(a.ok, true, 'free again once the first run is done');
  await rejectsAtOnce(s.ch.run('reboot'), /not allowed/, 'the allowlist is still checked');
});

test('a late sync answer (after the 3 s frame timeout) is kept in drained, not lost (review N3, owner decision Q1)', async () => {
  // The companion pops the DM on the first sync but answers only at +3.5 s,
  // after write() gave up on it.
  const s = setup({ contacts: [NODE_PRE, OTHER_PRE], node: honestNode('Hilltop'), syncDelayMs: (n) => (n === 1 ? 3500 : 1) });
  s.fake.state.queue.push(contactMsg(OTHER_PRE, 0, 'dinner at 7?'));
  const r = await s.clock.run(s.ch.getName());
  assert.strictEqual(r.name, 'Hilltop');
  assert.deepStrictEqual(Array.from(s.ch.drained(), (m) => m.text), ['dinner at 7?']);
  assert.strictEqual(s.fake.state.queue.length, 0, 'the companion no longer holds it');
});

test('a late sync answer that is this node\'s CLI reply is not taken later as the reply', async () => {
  const s = setup({ node: (text, n) => (n === 1 ? null : { reply: '> Fresh' }), syncDelayMs: (n) => (n === 1 ? 3500 : 1), estMs: 0 });
  s.fake.state.queue.push(contactMsg(NODE_PRE, 1, '> Stale'));
  const r = await s.clock.run(s.ch.getName());
  assert.strictEqual(r.name, 'Fresh');
  assert.deepStrictEqual(Array.from(s.ch.drained()), [], 'a CLI reply is not an owner\'s message');
  assert.ok(s.logs.some((l) => /late CLI reply/.test(l)));
});

test('a stale companion answer from an earlier frame is not taken as the answer to the next write', async () => {
  // Attempt 1: the companion stays silent past the 3 s frame timeout, then
  // sends RESP_CODE_SENT late, while attempt 2's drain still waits for its
  // sync answer. Attempt 2 is refused (ERR_CODE_NOT_FOUND): that refusal is
  // the answer, not the stale SENT.
  const s = setup({
    node: () => null,
    syncDelayMs: (n) => (n === 3 ? 1000 : 1),
    companion: (f, state, emit) => {
      if (f[0] !== 2) return false;
      const n = state.sent.filter((x) => x.code === 2).length;
      if (n === 1) { emit([6, 1, 0, 0, 0, 0, ...le32(0)], 3500); return true; }
      emit([1, 2]); return true;
    },
  });
  const r = await s.clock.run(s.ch.getName());
  assert.deepStrictEqual([r.ok, r.reason, r.attempts], [false, 'not-contact', 2]);
});

test('an answer delivered inside send() (before the wait starts) is this write\'s answer, not a late one', async () => {
  // Some links deliver the answer in the same tick as the write.
  const s = setup({
    contacts: [NODE_PRE, OTHER_PRE],
    node: honestNode('Hilltop'),
    companion: (f, state) => {
      if (f[0] !== 10) return false;
      const top = state.queue.shift();
      state.listeners.forEach((cb) => cb(top ? Uint8Array.from(top) : Uint8Array.from([10])));
      return true;
    },
  });
  s.fake.state.queue.push(contactMsg(OTHER_PRE, 0, 'dinner at 7?'));
  const r = await s.clock.run(s.ch.getName());
  assert.deepStrictEqual([r.ok, r.name, r.attempt], [true, 'Hilltop', 1]);
  assert.deepStrictEqual(Array.from(s.ch.drained(), (m) => m.text), ['dinner at 7?'], 'kept once');
  assert.ok(s.clock.now() - T0 < 3000, 'no frame timed out');
});

test('documents review N1 for M2: a bare "OK" cannot be told from a late "OK" to the line before; only `get name` confirms a restore', async () => {
  // Replies carry no correlation (the allowlist pins the exact lines, so no
  // `NN|` tag in M1). Line 1 is answered after its 3 windows; that "OK"
  // arrives during line 2, which the node never received, and is taken.
  let current = 'Orig';
  const s = setup({
    estMs: 0,
    node: (text, n) => {
      if (n === 1) { current = 'Code1'; return { reply: 'OK', afterMs: 16500 }; }
      if (text === 'get name') return { reply: '> ' + current };
      return null; // line 2 is lost on the way
    },
  });
  const one = await s.clock.run(s.ch.setName('Code1'));
  assert.deepStrictEqual([one.ok, one.reason], [false, 'no-answer']);
  const two = await s.clock.run(s.ch.setName('Orig'));
  assert.deepStrictEqual([two.ok, two.reply, two.attempt], [true, 'OK', 1], 'the current behaviour: line 1\'s late OK is taken for line 2');
  const check = await s.clock.run(s.ch.getName());
  assert.strictEqual(check.name, 'Code1', 'get name shows the restore did not happen');
});

test('static: node-cli.js writes no HTML, no storage, no fetch; node-login.js keeps its own allowlist', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public', 'node-cli.js'), 'utf8');
  for (const re of [/innerHTML/, /localStorage/, /sessionStorage/, /fetch\(/, /XMLHttpRequest/, /document\./]) {
    assert.ok(!re.test(src), 'node-cli.js uses ' + re);
  }
  assert.deepStrictEqual(Array.from(NL.ALLOWED_FRAME_CODES), [5, 6, 26, 29], 'M1 does not widen the login allowlist');
});

(async () => {
  for (const t of queue) {
    try {
      await t.fn();
      passed++;
      console.log('  ✅ ' + t.name);
    } catch (e) {
      failed++;
      console.log('  ❌ ' + t.name + '\n     ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n     ') : e));
    }
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
