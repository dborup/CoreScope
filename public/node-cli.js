/* === CoreScope — node-cli.js (#1154 M1) === */
'use strict';

// A CLI channel to a repeater or room server through the owner's companion
// radio, used after NodeLogin's admin login (public/node-login.js, which is
// unchanged and keeps its own allowlist). It can send exactly three lines:
// `get name`, `set name <x>` and `advert` (plan on #1154, approved
// 2026-12-07). Every frame passes checkFrame() before it is written:
//   - frame 2 (CMD_SEND_TXT_MSG) only with txt_type TXT_TYPE_CLI_DATA (1),
//     only to the logged-in node's prefix, only with an allowed line;
//   - frame 10 (CMD_SYNC_NEXT_MESSAGE), the bare code;
//   - nothing else.
// The transport is the same link NodeLogin uses (send(frame), onFrame(cb)
// → unsubscribe), from public/companion-link.js.
//
// Firmware (MeshCore a2921870, firmware/):
//   CMD_SEND_TXT_MSG (2) [txt_type, attempt, ts(4), pubkey prefix(6), text]
//     → RESP_CODE_SENT (6) [flood, ack(4), est_timeout(4)], or ERR_CODE_
//     NOT_FOUND (2) for an unknown prefix, ERR_CODE_UNSUPPORTED_CMD (1) for
//     another txt_type (examples/companion_radio/MyMesh.cpp:1121-1165). For
//     CLI data the companion stamps its own clock and expects no ACK
//     (:1138-1141), so a resend runs the line again on the node.
//   txt_type MUST be TXT_TYPE_CLI_DATA (src/helpers/TxtDataHelpers.h:7): a
//     room server posts a TXT_TYPE_PLAIN line to the room (simple_room_
//     server/MyMesh.cpp:476-495); a repeater runs CLI data from an admin
//     only and answers with TXT_TYPE_CLI_DATA (simple_repeater/MyMesh.cpp:
//     830, 881).
//   The node's reply is QUEUED on the companion (queueMessage, :427-460)
//     with a PUSH_CODE_MSG_WAITING (0x83) tickle; CMD_SYNC_NEXT_MESSAGE (10)
//     pops the top of the queue (FIFO, :236-250, :1406-1414) or answers
//     RESP_CODE_NO_MORE_MESSAGES (10). A contact message is
//     RESP_CODE_CONTACT_MSG_RECV_V3 (16) [snr, 0, 0, prefix(6), path_len,
//     txt_type, ts(4), text] or, for an app below protocol 3, (7) [prefix(6),
//     path_len, txt_type, ts(4), text]; a TXT_TYPE_SIGNED_PLAIN carries 4
//     more bytes before the text (:555). A channel message is (17) [snr, 0,
//     0, channel_idx, path_len, txt_type, ts(4), text] or (8) [channel_idx,
//     path_len, txt_type, ts(4), text] (:545-560); channel data is (27).
//     There is no peek: the owner's DMs and channel messages that wait in
//     the queue are popped too. They are kept in drained() (bounded) for the
//     page to show locally (owner decision Q1); they are never sent on.
//   Replies (src/helpers/CommonCLI.cpp): `get name` → "> <name>" (:729-730);
//     `set name <x>` → "OK", or "Error, bad chars" for [ ] \ : , ? * (:22-28,
//     :525-532), at most 31 bytes kept (node_name[32], CommonCLI.h:29);
//     `advert` → "OK - Advert sent" (:206-209).
//
// Reply matching: a reply is a queued contact message from the node's
// 6-byte prefix with txt_type 1. The queue is drained before each line, so
// a reply already waiting is an earlier line's (dropped, not shown). Each
// attempt waits clamp(est_timeout + 3 s, 5 s, 20 s) after RESP_CODE_SENT,
// the login's rule (NodeLogin.loginWindowMs); 3 attempts, but `advert` is
// sent once: a resend would be another flood advert.
//
// A sync answer that comes after FRAME_TIMEOUT_MS has already been popped
// from the companion's queue. The listener parses it: an owner's message
// goes to drained() (owner decision Q1); a CLI reply from the node is
// dropped, because it can no longer be tied to a line.
//
// One run at a time: run() rejects with 'busy' while a run is in flight.
//
// For M2 (review N1 on PR #1210): a reply carries no correlation tag. The
// firmware would reflect an `NN|` prefix (simple_repeater/MyMesh.cpp:1371),
// but the allowlist pins the exact lines, so M1 sends none. A late "OK" to
// one `set name` can therefore be taken as the answer to the next one. M2
// must confirm a restore with `get name` and never trust a bare "OK".

(function (root) {
  var NL = root.NodeLogin;
  var C = {
    CMD_SEND_TXT_MSG: 2, CMD_SYNC_NEXT_MESSAGE: 10,
    RESP_ERR: 1, RESP_SENT: 6, RESP_CONTACT_MSG: 7, RESP_CHANNEL_MSG: 8, RESP_NO_MORE: 10,
    RESP_CONTACT_MSG_V3: 16, RESP_CHANNEL_MSG_V3: 17, RESP_CHANNEL_DATA: 27,
    PUSH_MSG_WAITING: 0x83,
    ERR_NOT_FOUND: 2,
    TXT_TYPE_CLI_DATA: 1, TXT_TYPE_SIGNED_PLAIN: 2
  };
  var ALLOWED_FRAME_CODES = [C.CMD_SEND_TXT_MSG, C.CMD_SYNC_NEXT_MESSAGE];
  var QUEUED_CODES = [C.RESP_CONTACT_MSG, C.RESP_CHANNEL_MSG, C.RESP_CONTACT_MSG_V3, C.RESP_CHANNEL_MSG_V3, C.RESP_CHANNEL_DATA];
  var SYNC_ANSWERS = [C.RESP_CONTACT_MSG, C.RESP_CHANNEL_MSG, C.RESP_NO_MORE, C.RESP_CONTACT_MSG_V3, C.RESP_CHANNEL_MSG_V3, C.RESP_CHANNEL_DATA, C.RESP_ERR];
  var TEXT_AT = 13; // 1 code + 1 txt_type + 1 attempt + 4 ts + 6 prefix
  var ATTEMPTS = 3;
  var ADVERT_ATTEMPTS = 1;
  var MAX_NAME_BYTES = 31;
  var FRAME_TIMEOUT_MS = 3000;
  var MAX_BUFFERED = 64;
  // MAX_SYNCS bounds one drain: the companion's queue holds 16
  // (OFFLINE_QUEUE_SIZE, companion_radio/MyMesh.h:62), plus what arrives
  // while it drains.
  var MAX_SYNCS = 64;
  var MAX_DRAINED = 32;

  var enc = new TextEncoder();
  var dec = new TextDecoder();

  function hex(bytes) {
    var out = '';
    for (var i = 0; i < bytes.length; i++) out += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
    return out;
  }
  function prefixBytes(pubkeyHex) {
    var h = String(pubkeyHex || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(h)) throw new Error('A node key is 64 hex characters');
    var out = new Uint8Array(6);
    for (var i = 0; i < 6; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
    return out;
  }
  function u32(b, i) { return (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0; }

  // ── The allowlist ─────────────────────────────────────────────────────

  // allowedCli: `get name`, `advert`, or `set name <x>` with x 1–31 UTF-8
  // bytes and no control character (a line is one command; a NUL or a
  // newline would cut or extend it).
  function allowedCli(text) {
    if (typeof text !== 'string') return false;
    if (text === 'get name' || text === 'advert') return true;
    if (text.indexOf('set name ') !== 0) return false;
    var x = text.slice(9);
    if (!x.length || /[\u0000-\u001f\u007f]/.test(x)) return false;
    return enc.encode(x).length <= MAX_NAME_BYTES;
  }

  // checkFrame returns '' for a frame this channel may write to the node
  // with prefix prefixHex (12 hex), else why not.
  function checkFrame(f, prefixHex) {
    if (!f || !f.length || ALLOWED_FRAME_CODES.indexOf(f[0]) < 0) return 'Frame not allowed: ' + (f && f[0]);
    if (f[0] === C.CMD_SYNC_NEXT_MESSAGE) return f.length === 1 ? '' : 'Frame not allowed: a sync frame is the bare code';
    if (f.length < TEXT_AT) return 'CLI frame too short';
    if (f[1] !== C.TXT_TYPE_CLI_DATA) return 'CLI frame with txt_type ' + f[1] + ' (only 1, CLI data)';
    if (hex(f.subarray(7, TEXT_AT)) !== prefixHex) return 'CLI frame to another prefix';
    var text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(f.subarray(TEXT_AT)); } catch (e) { return 'CLI line not allowed (not UTF-8)'; }
    return allowedCli(text) ? '' : 'CLI line not allowed';
  }

  // ── Codec ─────────────────────────────────────────────────────────────

  function encodeCli(pubkeyHex, text, attempt, tsSecs) {
    var pre = prefixBytes(pubkeyHex);
    var t = enc.encode(String(text));
    var s = tsSecs >>> 0;
    var f = new Uint8Array(TEXT_AT + t.length);
    f[0] = C.CMD_SEND_TXT_MSG;
    f[1] = C.TXT_TYPE_CLI_DATA;
    f[2] = attempt & 3;
    f[3] = s & 255; f[4] = (s >>> 8) & 255; f[5] = (s >>> 16) & 255; f[6] = (s >>> 24) & 255;
    f.set(pre, 7);
    f.set(t, TEXT_AT);
    return f;
  }
  function encodeSync() { return new Uint8Array([C.CMD_SYNC_NEXT_MESSAGE]); }

  // parseQueued reads one answer to CMD_SYNC_NEXT_MESSAGE: { kind:
  // 'contact' | 'channel' | 'channel-data' | 'none', … }, or null.
  function parseQueued(f) {
    if (!f || !f.length) return null;
    var c = f[0];
    if (c === C.RESP_NO_MORE) return { kind: 'none' };
    if (c === C.RESP_CHANNEL_DATA) return f.length >= 5 ? { kind: 'channel-data', channel: f[4] } : null;
    var v3 = c === C.RESP_CONTACT_MSG_V3 || c === C.RESP_CHANNEL_MSG_V3;
    var contact = c === C.RESP_CONTACT_MSG_V3 || c === C.RESP_CONTACT_MSG;
    if (!v3 && c !== C.RESP_CONTACT_MSG && c !== C.RESP_CHANNEL_MSG) return null;
    var i = v3 ? 4 : 1;
    var head = (contact ? 6 : 1) + 1 + 1 + 4;
    if (f.length < i + head) return null;
    var snr = v3 ? ((f[1] << 24) >> 24) / 4 : null;
    var prefix = null, channel = null;
    if (contact) { prefix = hex(f.subarray(i, i + 6)); i += 6; } else { channel = f[i++]; }
    var pathLen = f[i++];
    var txtType = f[i++];
    var ts = u32(f, i); i += 4;
    if (contact && txtType === C.TXT_TYPE_SIGNED_PLAIN) i += 4;
    var text = dec.decode(f.subarray(Math.min(i, f.length)));
    var m = { kind: contact ? 'contact' : 'channel', prefix: prefix, txtType: txtType, ts: ts, pathLen: pathLen, snr: snr, text: text };
    if (!contact) m.channel = channel;
    return m;
  }

  // parseGetName: "> <name>" (CommonCLI.cpp:730), kept exactly; null for any
  // other reply, an empty name or a name with a newline.
  function parseGetName(text) {
    if (typeof text !== 'string' || text.indexOf('> ') !== 0) return null;
    var name = text.slice(2);
    if (!name.length || /[\r\n]/.test(name)) return null;
    return name;
  }

  function realClock() {
    return { now: function () { return Date.now(); },
      setTimeout: function (fn, ms) { return root.setTimeout(fn, ms); },
      clearTimeout: function (id) { root.clearTimeout(id); } };
  }

  // ── Channel ───────────────────────────────────────────────────────────

  // createChannel talks to one node, already logged in as admin.
  // o: { transport, pubkey, clock, onLog(text) }
  function createChannel(o) {
    var tr = o.transport;
    var pubkey = String(o.pubkey).toLowerCase();
    prefixBytes(pubkey);
    var prefix = pubkey.slice(0, 12);
    var clock = o.clock || realClock();
    var onLog = o.onLog || function () {};
    var resp = [];
    var respWaiter = null;
    var tickled = false;
    var tickleWaiter = null;
    var drained = [];
    var disposed = false;
    var pending = null; // the expect list of the write in flight
    var busy = false;

    function settle(w, v) { clock.clearTimeout(w.timer); w.resolve(v); }

    var unsubscribe = tr.onFrame(function (raw) {
      var f = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
      if (!f.length || disposed) return;
      if (f[0] === C.PUSH_MSG_WAITING) {
        tickled = true;
        if (tickleWaiter) { var t = tickleWaiter; tickleWaiter = null; settle(t, true); }
        return;
      }
      if (f[0] >= 0x80) return; // other pushes (RX log, ACKs, logins) are not this channel's
      if (respWaiter && respWaiter.expect.indexOf(f[0]) >= 0) {
        var w = respWaiter; respWaiter = null; settle(w, f);
        return;
      }
      if (QUEUED_CODES.indexOf(f[0]) >= 0 && !(pending && pending.indexOf(f[0]) >= 0)) {
        late(f); // popped already: no write waits for it any more
        return;
      }
      resp.push(f);
      if (resp.length > MAX_BUFFERED) resp.shift();
    });

    function timed(set, ms) {
      return new Promise(function (resolve) {
        var w = { resolve: resolve, timer: null };
        w.timer = clock.setTimeout(function () { set(null, w); resolve(null); }, ms);
        set(w);
      });
    }

    // write sends one checked frame and waits for the companion's answer
    // with a code in expect (null after FRAME_TIMEOUT_MS or after dispose).
    async function write(frame, expect) {
      var why = checkFrame(frame, prefix);
      if (why) throw new Error(why);
      if (disposed) return null;
      resp.length = 0; // a late answer to an earlier frame is not this one's
      pending = expect;
      try {
        await tr.send(frame);
        for (var i = 0; i < resp.length; i++) {
          if (expect.indexOf(resp[i][0]) >= 0) return resp.splice(i, 1)[0];
        }
        return await timed(function (w, done) {
          if (w) { w.expect = expect; respWaiter = w; } else if (respWaiter === done) respWaiter = null;
        }, FRAME_TIMEOUT_MS);
      } finally {
        pending = null;
      }
    }

    function keep(m) {
      drained.push(m);
      if (drained.length > MAX_DRAINED) drained.shift();
    }
    function late(f) {
      var m = parseQueued(f);
      if (!m || m.kind === 'none') return;
      if (isReply(m)) onLog('A late CLI reply from the node was skipped');
      else keep(m);
    }
    function isReply(m) { return m.kind === 'contact' && m.prefix === prefix && m.txtType === C.TXT_TYPE_CLI_DATA; }

    // drain pops the companion's queue until it is empty. With take, the
    // first reply from this node is returned; without, such a reply is an
    // earlier line's and is dropped. Everything else is kept in drained.
    async function drain(take) {
      tickled = false;
      var found = null;
      for (var n = 0; n < MAX_SYNCS && !disposed; n++) {
        var f = await write(encodeSync(), SYNC_ANSWERS);
        var m = f && parseQueued(f);
        if (!m || m.kind === 'none') break;
        if (isReply(m)) {
          if (take && !found) found = m;
          else onLog('An earlier CLI reply from the node was skipped');
          continue;
        }
        keep(m);
      }
      return found;
    }

    function waitTickle(ms) {
      if (tickled) return Promise.resolve(true);
      return timed(function (w, done) {
        if (w) tickleWaiter = w; else if (tickleWaiter === done) tickleWaiter = null;
      }, ms);
    }

    // awaitReply drains on each 0x83 tickle until the reply comes or the
    // window ends; one last drain at the end catches a lost tickle.
    async function awaitReply(ms) {
      var end = clock.now() + ms;
      for (;;) {
        var r = await drain(true);
        if (r || disposed) return r;
        var left = end - clock.now();
        if (left <= 0) return null;
        if (!(await waitTickle(left))) return disposed ? null : drain(true);
      }
    }

    // run sends one allowed line and returns { ok: true, text, attempt } or
    // { ok: false, reason: 'no-answer' | 'silent' | 'not-contact' |
    // 'companion-refused' | 'disposed', attempts }. It rejects for a line
    // the allowlist refuses, with 'busy' while another run is in flight,
    // and with the transport's error when send() rejects.
    async function run(text, attempts) {
      if (!allowedCli(text)) throw new Error('CLI line not allowed');
      if (busy) throw new Error('busy: a CLI line is already in flight');
      busy = true;
      try { return await runOnce(text, attempts || ATTEMPTS); } finally { busy = false; }
    }
    async function runOnce(text, max) {
      var reason = 'no-answer';
      for (var attempt = 1; attempt <= max; attempt++) {
        if (disposed) return { ok: false, reason: 'disposed', attempts: attempt - 1 };
        await drain(false);
        var frame = encodeCli(pubkey, text, attempt - 1, Math.floor(clock.now() / 1000));
        var r = await write(frame, [C.RESP_SENT, C.RESP_ERR]);
        if (!r) { reason = disposed ? 'disposed' : 'silent'; onLog('The companion did not answer (attempt ' + attempt + ' of ' + max + ')'); continue; }
        if (r[0] === C.RESP_ERR) return { ok: false, reason: r[1] === C.ERR_NOT_FOUND ? 'not-contact' : 'companion-refused', code: r[1], attempts: attempt };
        reason = 'no-answer';
        var sent = NL.parseSent(r);
        var reply = await awaitReply(NL.loginWindowMs(sent && sent.estTimeoutMs));
        if (reply) return { ok: true, text: reply.text, ts: reply.ts, attempt: attempt };
        onLog('No answer to the CLI line (attempt ' + attempt + ' of ' + max + ')');
      }
      return { ok: false, reason: disposed ? 'disposed' : reason, attempts: max };
    }

    async function getName() {
      var r = await run('get name');
      if (!r.ok) return r;
      var name = parseGetName(r.text);
      if (name == null) return { ok: false, reason: 'bad-reply', reply: r.text, attempt: r.attempt };
      // A name setName could not write back (a TAB or another control
      // character the firmware keeps) cannot be restored, so it is refused.
      if (!allowedCli('set name ' + name)) return { ok: false, reason: 'unwritable-name', reply: r.text, attempt: r.attempt };
      return { ok: true, name: name, ts: r.ts, attempt: r.attempt };
    }
    async function setName(name) {
      var r = await run('set name ' + name);
      if (!r.ok) return r;
      if (r.text === 'OK') return { ok: true, reply: r.text, ts: r.ts, attempt: r.attempt };
      return { ok: false, reply: r.text, reason: r.text.indexOf('Error, bad chars') === 0 ? 'bad-chars' : 'bad-reply', attempt: r.attempt };
    }
    async function advert() {
      var r = await run('advert', ADVERT_ATTEMPTS);
      if (!r.ok) return r;
      return { ok: r.text.indexOf('OK') === 0, reply: r.text, ts: r.ts, attempt: r.attempt };
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      if (typeof unsubscribe === 'function') unsubscribe();
      [respWaiter, tickleWaiter].forEach(function (w) { if (w) settle(w, null); });
      respWaiter = tickleWaiter = null;
    }

    return { run: run, getName: getName, setName: setName, advert: advert,
      drained: function () { return drained.slice(); }, dispose: dispose };
  }

  root.NodeCli = {
    CODES: C,
    ALLOWED_FRAME_CODES: ALLOWED_FRAME_CODES,
    TXT_TYPE_CLI_DATA: C.TXT_TYPE_CLI_DATA,
    ATTEMPTS: ATTEMPTS,
    ADVERT_ATTEMPTS: ADVERT_ATTEMPTS,
    MAX_NAME_BYTES: MAX_NAME_BYTES,
    MAX_DRAINED: MAX_DRAINED,
    allowedCli: allowedCli,
    checkFrame: checkFrame,
    encodeCli: encodeCli,
    encodeSync: encodeSync,
    parseQueued: parseQueued,
    parseGetName: parseGetName,
    replyWindowMs: function (estMs) { return NL.loginWindowMs(estMs); },
    createChannel: createChannel
  };
})(typeof window !== 'undefined' ? window : this);
