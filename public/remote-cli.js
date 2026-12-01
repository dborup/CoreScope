/* === CoreScope — remote-cli.js (#1018 M2b) === */
'use strict';

// The remote CLI of a repeater or room server, through the owner's
// companion radio: log in as admin, send a CLI line, read its reply, log
// out. This is what the MeshCore app calls remote management. The transport
// (Web Bluetooth or Web Serial) is injected; the session uses only its
// send(frame) and onFrame(cb): a link made by public/companion-link.js (M1b)
// CompanionLink.serial() / .bluetooth(), whose contract as this page uses it
// is stated once, in account-oneclick.js above linkModule(). A frame is one
// companion protocol payload (a Uint8Array), without the serial header.
//
// Firmware (MeshCore a366955, firmware/):
//   CMD_SEND_LOGIN (26) [pubkey(32), password] → RESP_CODE_SENT (6)
//     [flood, tag(4), est_timeout(4)], or ERR_CODE_NOT_FOUND (2) when the node
//     is not a contact (examples/companion_radio/MyMesh.cpp:1528-1549); the
//     answer is PUSH_CODE_LOGIN_SUCCESS (0x85) [is_admin, prefix(6), ts(4),
//     perms, fw_level] (:686-701). A WRONG PASSWORD GETS NO ANSWER AT ALL
//     (examples/simple_repeater/MyMesh.cpp:100-110). Only the first 15 bytes
//     of the password are sent (src/helpers/BaseChatMesh.cpp:581-586); the
//     node stores at most 15 (src/helpers/CommonCLI.h:29).
//   CMD_SEND_TXT_MSG (2) [txt_type, attempt, ts(4), prefix(6), text]
//     (companion :1085-1130). The repeater runs a CLI line from an admin
//     only; a line with the same timestamp as the last one is a retry: acked,
//     not run again; an older one is dropped (simple_repeater/MyMesh.cpp:
//     701-739). TXT_TYPE_PLAIN is acked (PUSH_CODE_SEND_CONFIRMED 0x82); for
//     TXT_TYPE_CLI_DATA the companion stamps its own clock (companion
//     :1100-1103), so every resend runs again. On a ROOM SERVER a PLAIN text
//     is a post to the room, and only CLI_DATA is the CLI
//     (simple_room_server/MyMesh.cpp:446-486): rooms get CLI_DATA.
//   The reply is queued in the companion (16 entries, shared with DMs and
//     channel messages) and announced with PUSH_CODE_MSG_WAITING (0x83);
//     CMD_SYNC_NEXT_MESSAGE (10) pops one (companion :432-465,1368-1379).
//   CMD_GET_DEVICE_TIME (5) → RESP_CODE_CURR_TIME (9) (companion :1234-1239);
//   CMD_LOGOUT (29) [pubkey(32)] → RESP_CODE_OK (companion :1699-1702).
//
// Retry rules (owner decision 9 on #1018, as meshguide.dk lib/remote-cli.js):
//   1. A repeater gets TXT_TYPE_PLAIN with OUR timestamp, monotonic and
//      strictly after the login's (which is the companion's clock):
//      max(now + offset + margin, last + 1), offset = companion − browser,
//      SIGNED. The node keeps the last timestamp across logins and drops a
//      login that is not after it (simple_repeater/MyMesh.cpp:114-117), so a
//      line stamped with browser time ahead of a companion that runs behind
//      (no RTC: it boots in 2024) would lock that companion out. A resend
//      keeps the timestamp, so it is a retry and never a second `advert`.
//   2. No ack and no reply → resend (up to 3 sends). Acked but no reply → it
//      ran; wait one more window, then give up: never resend.
//   3. A room gets CLI_DATA (rule above); `advert` is then sent once only.
//   4. Each window is clamp(est_timeout + 3 s, 5 s, 20 s); login: 3 attempts.
//   5. Before each send the queue is emptied. An old CLI reply of this node
//      is dropped; every other message is handed to onMessage, so the page
//      can show it (owner decision 11): it is gone from the companion.
//
// Radio settings are never touched: only the frames in ALLOWED_FRAME_CODES
// can be written, and only the CLI lines `get name`, `set name <name>` and
// `advert` (cliAllowed). Anything else throws before it reaches the
// transport. The password is used to build the login frame and dropped
// there; every attempt resends that frame, which is zeroed when the login
// ends (plan §4.3B.4).
//
// Prior art, credited: meshguide.dk lib/remote-cli.js and lib/serial.js
// (drkt, WTFPL v2) and meshcore.js (Liam Cottle, MIT). This is our own code.

(function (root) {
  var C = {
    CMD_SEND_TXT_MSG: 2, CMD_GET_DEVICE_TIME: 5, CMD_SYNC_NEXT_MESSAGE: 10, CMD_SEND_LOGIN: 26, CMD_LOGOUT: 29,
    RESP_OK: 0, RESP_ERR: 1, RESP_SENT: 6, RESP_CONTACT_MSG: 7, RESP_CHANNEL_MSG: 8, RESP_CURR_TIME: 9,
    RESP_NO_MORE: 10, RESP_CONTACT_MSG_V3: 16, RESP_CHANNEL_MSG_V3: 17,
    PUSH_SEND_CONFIRMED: 0x82, PUSH_MSG_WAITING: 0x83, PUSH_LOGIN_SUCCESS: 0x85, PUSH_LOGIN_FAIL: 0x86,
    ERR_NOT_FOUND: 2, TXT_PLAIN: 0, TXT_CLI_DATA: 1, TXT_SIGNED_PLAIN: 2
  };
  var ALLOWED_FRAME_CODES = [C.CMD_SEND_TXT_MSG, C.CMD_GET_DEVICE_TIME, C.CMD_SYNC_NEXT_MESSAGE, C.CMD_SEND_LOGIN, C.CMD_LOGOUT];
  var ATTEMPTS = 3;
  var MIN_WAIT_MS = 5000;
  var MAX_WAIT_MS = 20000;
  var MARGIN_MS = 3000;
  var FRAME_TIMEOUT_MS = 3000;
  var DRAIN_MAX = 20;          // the companion queues 16 (companion_radio/MyMesh.h:62-63)
  // CLOCK_MARGIN_S: a CLI line must be stamped strictly AFTER the login (an
  // equal timestamp is a retry and is not run, simple_repeater/MyMesh.cpp:
  // 709-711). The login is stamped by the companion's getCurrentTimeUnique(),
  // which can be one second past its clock, and our offset is rounded to
  // whole seconds: one more for each, plus one to be strictly after.
  var CLOCK_MARGIN_S = 3;
  var MAX_BUFFERED = 64;
  var MAX_PASSWORD_BYTES = 15;
  var NAME_MAX_BYTES = 31;     // node_name[32] (src/helpers/CommonCLI.h)
  var DEFAULT_PASSWORD = 'password'; // simple_repeater/MyMesh.cpp:32-33

  var enc = new TextEncoder();
  var dec = new TextDecoder();

  function utf8(s) { return enc.encode(String(s)); }
  function hex(bytes) {
    var out = '';
    for (var i = 0; i < bytes.length; i++) out += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
    return out;
  }
  function keyBytes(pubkeyHex) {
    var h = String(pubkeyHex || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(h)) throw new Error('A node key is 64 hex characters');
    var out = new Uint8Array(32);
    for (var i = 0; i < 32; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
    return out;
  }
  function u32(b, i) { return (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0; }

  // ── Allowlist ─────────────────────────────────────────────────────────

  // cliAllowed: the only CLI lines this page can send. A name the firmware
  // refuses ([ ] \ : , ? *, src/helpers/CommonCLI.cpp:22-28) or longer than
  // 31 bytes is refused here, as are control characters.
  function cliAllowed(text) {
    if (text === 'get name' || text === 'advert') return true;
    var m = /^set name ([^\[\]\\:,?*\u0000-\u001f\u007f]+)$/.exec(typeof text === 'string' ? text : '');
    return !!m && utf8(m[1]).length <= NAME_MAX_BYTES;
  }

  function nameAllowed(name) { return cliAllowed('set name ' + name); }

  // ── Codec ─────────────────────────────────────────────────────────────

  function encodeGetTime() { return new Uint8Array([C.CMD_GET_DEVICE_TIME]); }
  function encodeSync() { return new Uint8Array([C.CMD_SYNC_NEXT_MESSAGE]); }
  function encodeLogin(pubkeyHex, password) {
    var pw = utf8(password || '');
    var f = new Uint8Array(33 + pw.length);
    f[0] = C.CMD_SEND_LOGIN;
    f.set(keyBytes(pubkeyHex), 1);
    f.set(pw, 33);
    return f;
  }
  function encodeLogout(pubkeyHex) {
    var f = new Uint8Array(33);
    f[0] = C.CMD_LOGOUT;
    f.set(keyBytes(pubkeyHex), 1);
    return f;
  }
  function encodeText(pubkeyHex, text, o) {
    if (!cliAllowed(text)) throw new Error('CLI line not allowed: ' + text);
    var t = utf8(text);
    var f = new Uint8Array(13 + t.length);
    var ts = (o && o.timestamp) >>> 0;
    f[0] = C.CMD_SEND_TXT_MSG;
    f[1] = (o && o.txtType) || 0;
    f[2] = (o && o.attempt) || 0;
    f[3] = ts & 255; f[4] = (ts >>> 8) & 255; f[5] = (ts >>> 16) & 255; f[6] = (ts >>> 24) & 255;
    f.set(keyBytes(pubkeyHex).subarray(0, 6), 7);
    f.set(t, 13);
    return f;
  }

  function parseSent(f) {
    if (!f || f[0] !== C.RESP_SENT || f.length < 10) return null;
    return { flood: f[1] === 1, ack: u32(f, 2), estTimeoutMs: u32(f, 6) };
  }
  function parseAck(f) {
    if (!f || f[0] !== C.PUSH_SEND_CONFIRMED || f.length < 9) return null;
    return { ack: u32(f, 1), tripMs: u32(f, 5) };
  }
  function parseLoginPush(f) {
    if (!f || f.length < 8) return null;
    if (f[0] === C.PUSH_LOGIN_FAIL) return { ok: false, prefix: hex(f.subarray(2, 8)) };
    if (f[0] !== C.PUSH_LOGIN_SUCCESS) return null;
    return { ok: true, isAdmin: f[1] === 1, prefix: hex(f.subarray(2, 8)),
      perms: f.length > 12 ? f[12] : null, fwLevel: f.length > 13 ? f[13] : null };
  }
  // parseMessage: a contact (direct) or channel message from
  // CMD_SYNC_NEXT_MESSAGE, protocol v1 or v3 (companion :432-458,544-569).
  function parseMessage(f) {
    if (!f || !f.length) return null;
    var c = f[0], i;
    if (c === C.RESP_CONTACT_MSG || c === C.RESP_CONTACT_MSG_V3) {
      i = c === C.RESP_CONTACT_MSG ? 1 : 4;
      if (f.length < i + 12) return null;
      var tt = f[i + 7];
      var textAt = i + 12 + (tt === C.TXT_SIGNED_PLAIN ? 4 : 0);
      return { kind: 'direct', prefix: hex(f.subarray(i, i + 6)), txtType: tt, timestamp: u32(f, i + 8), text: dec.decode(f.subarray(textAt)) };
    }
    if (c === C.RESP_CHANNEL_MSG || c === C.RESP_CHANNEL_MSG_V3) {
      i = c === C.RESP_CHANNEL_MSG ? 1 : 4;
      if (f.length < i + 7) return null;
      return { kind: 'channel', channel: f[i], txtType: f[i + 2], timestamp: u32(f, i + 3), text: dec.decode(f.subarray(i + 7)) };
    }
    return null;
  }
  // parseReply: "OK", "Error, bad chars", "> NAME", "OK - Advert sent".
  function parseReply(text) {
    var first = String(text || '').split('\n')[0];
    var t = first.trim();
    var value = first.indexOf('> ') === 0 ? first.slice(2) : first === '>' ? '' : null;
    return { ok: !/^(err|error|unknown)\b/i.test(t), reply: String(text || ''), value: value };
  }

  // ── Small rules ───────────────────────────────────────────────────────

  function loginWindowMs(estMs) { return Math.min(Math.max((Number(estMs) || 0) + MARGIN_MS, MIN_WAIT_MS), MAX_WAIT_MS); }
  function textTypeFor(role) { return String(role || '').toLowerCase() === 'room' ? C.TXT_CLI_DATA : C.TXT_PLAIN; }
  function passwordBytes(pw) { return utf8(pw || '').length; }
  function passwordWarning(pw) {
    return passwordBytes(pw) > MAX_PASSWORD_BYTES
      ? 'Only the first 15 bytes of a password are sent to the node (a MeshCore limit). This one is ' + passwordBytes(pw) + ' bytes, so the login works only if the node kept the same first 15.'
      : '';
  }
  function isDefaultPassword(pw) { return pw === DEFAULT_PASSWORD; }

  function realClock() {
    return { now: function () { return Date.now(); },
      setTimeout: function (fn, ms) { return root.setTimeout(fn, ms); },
      clearTimeout: function (id) { root.clearTimeout(id); } };
  }

  // ── Session ───────────────────────────────────────────────────────────

  // createSession talks to one node through the companion.
  // o: { transport, pubkey, role ('repeater' | 'room'), clock, onMessage(m), onLog(text) }
  function createSession(o) {
    var tr = o.transport;
    var pubkey = String(o.pubkey).toLowerCase();
    keyBytes(pubkey);
    var prefix = pubkey.slice(0, 12);
    var role = o.role;
    var clock = o.clock || realClock();
    var onMessage = o.onMessage || function () {};
    var onLog = o.onLog || function () {};
    var lists = { resp: [], push: [] };
    var waiters = [];
    var offsetS = 0;
    var lastTs = 0;
    var loggedIn = false;
    var stats = { sent: 0, retries: 0, stale: 0, acks: 0 };

    function onFrame(raw) {
      var f = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
      if (!f.length) return;
      var kind = f[0] >= 0x80 ? 'push' : 'resp';
      for (var i = 0; i < waiters.length; i++) {
        var w = waiters[i];
        if (w.kind === kind && w.pred(f)) {
          waiters.splice(i, 1);
          clock.clearTimeout(w.timer);
          w.resolve(f);
          return;
        }
      }
      var list = lists[kind];
      list.push(f);
      if (list.length > MAX_BUFFERED) list.shift();
    }
    var unsubscribe = tr.onFrame(onFrame);

    function waitFrame(kind, pred, ms) {
      var list = lists[kind];
      for (var i = 0; i < list.length; i++) {
        if (pred(list[i])) return Promise.resolve(list.splice(i, 1)[0]);
      }
      if (!(ms > 0)) return Promise.resolve(null);
      return new Promise(function (resolve) {
        var w = { kind: kind, pred: pred, resolve: resolve, timer: null };
        w.timer = clock.setTimeout(function () {
          var at = waiters.indexOf(w);
          if (at >= 0) waiters.splice(at, 1);
          resolve(null);
        }, ms);
        waiters.push(w);
      });
    }
    function takePushes(pred) { lists.push = lists.push.filter(function (f) { return !pred(f); }); }

    // request writes one allowed frame and waits for the companion's direct
    // answer with a code in expect (null after FRAME_TIMEOUT_MS).
    async function request(frame, expect, ms) {
      if (ALLOWED_FRAME_CODES.indexOf(frame[0]) < 0) throw new Error('Frame not allowed: ' + frame[0]);
      if (frame[0] === C.CMD_SEND_TXT_MSG && !cliAllowed(dec.decode(frame.subarray(13)))) throw new Error('CLI line not allowed');
      lists.resp.length = 0; // a late answer to an earlier request is not this one's
      await tr.send(frame);
      return waitFrame('resp', function (f) { return expect.indexOf(f[0]) >= 0; }, ms || FRAME_TIMEOUT_MS);
    }

    async function syncClock() {
      var f = await request(encodeGetTime(), [C.RESP_CURR_TIME, C.RESP_ERR]);
      if (f && f[0] === C.RESP_CURR_TIME && f.length >= 5) {
        offsetS = u32(f, 1) - Math.floor(clock.now() / 1000); // signed: the companion may run behind
      }
      return offsetS;
    }

    function nextTimestamp() {
      var t = Math.max(Math.floor(clock.now() / 1000) + offsetS + CLOCK_MARGIN_S, lastTs + 1);
      lastTs = t;
      return t;
    }

    function ours(m) { return m && m.kind === 'direct' && m.prefix === prefix && m.txtType === C.TXT_CLI_DATA; }
    function handOff(m) {
      if (ours(m)) { stats.stale++; onLog('An old reply from the node was dropped: ' + m.text); return; }
      if (m) onMessage(m);
    }
    async function nextMessage() {
      var f = await request(encodeSync(), [C.RESP_CONTACT_MSG, C.RESP_CONTACT_MSG_V3, C.RESP_CHANNEL_MSG, C.RESP_CHANNEL_MSG_V3, C.RESP_NO_MORE, C.RESP_ERR]);
      if (!f || f[0] === C.RESP_NO_MORE || f[0] === C.RESP_ERR) return null;
      return parseMessage(f) || { kind: 'other' };
    }
    async function drain() {
      for (var i = 0; i < DRAIN_MAX; i++) {
        var m = await nextMessage();
        if (!m) return;
        if (m.kind !== 'other') handOff(m);
      }
    }

    // login builds the frame at once and drops the password; the caller can
    // drop its own reference as soon as this returns its promise.
    async function login(password) {
      var frame = encodeLogin(pubkey, password);
      password = null;
      try { return await loginWith(frame); } finally { frame.fill(0); }
    }
    async function loginWith(frame) {
      var reason = 'no-answer';
      for (var attempt = 1; attempt <= ATTEMPTS; attempt++) {
        // A login answer that came before this attempt was sent answers an
        // earlier login (another run's late attempt): not this one's.
        takePushes(function (f) { return f[0] === C.PUSH_LOGIN_SUCCESS || f[0] === C.PUSH_LOGIN_FAIL; });
        var r = await request(frame, [C.RESP_SENT, C.RESP_ERR]);
        if (!r) { reason = 'silent'; continue; }
        if (r[0] === C.RESP_ERR) return { ok: false, isAdmin: false, reason: r[1] === C.ERR_NOT_FOUND ? 'not-contact' : 'error', code: r[1] };
        reason = 'no-answer';
        var sent = parseSent(r);
        var push = await waitFrame('push', function (f) {
          var p = parseLoginPush(f);
          return !!p && p.prefix === prefix;
        }, loginWindowMs(sent && sent.estTimeoutMs));
        if (!push) { onLog('No answer to the login (attempt ' + attempt + ' of ' + ATTEMPTS + ')'); continue; }
        var lp = parseLoginPush(push);
        if (!lp.ok) return { ok: false, isAdmin: false, reason: 'fail' };
        loggedIn = true;
        // No drain here: command() empties the queue before every line.
        return { ok: true, isAdmin: lp.isAdmin, perms: lp.perms, fwLevel: lp.fwLevel };
      }
      return { ok: false, isAdmin: false, reason: reason };
    }

    // awaitReply waits up to ms for this node's CLI reply, noting the ack.
    async function awaitReply(ms, ack) {
      var deadline = clock.now() + ms;
      var acked = false;
      while (clock.now() < deadline) {
        var push = await waitFrame('push', function (f) {
          if (f[0] === C.PUSH_MSG_WAITING) return true;
          var a = parseAck(f);
          return !!a && ack !== 0 && a.ack === ack;
        }, deadline - clock.now());
        if (!push) break;
        if (push[0] === C.PUSH_SEND_CONFIRMED) { acked = true; stats.acks++; continue; }
        for (var i = 0; i < DRAIN_MAX; i++) {
          var m = await nextMessage();
          if (!m) break;
          if (ours(m)) return { text: m.text, acked: acked };
          if (m.kind !== 'other') handOff(m);
        }
      }
      return { text: null, acked: acked };
    }

    // command sends one allowed CLI line and returns
    // { ok, reply, value, acked, timedOut, error }.
    async function command(text) {
      if (!cliAllowed(text)) throw new Error('CLI line not allowed: ' + text);
      if (!loggedIn) throw new Error('Not logged in');
      var txtType = textTypeFor(role);
      var attempts = txtType === C.TXT_CLI_DATA && text === 'advert' ? 1 : ATTEMPTS;
      var ts = nextTimestamp();
      var acked = false;
      for (var attempt = 1; attempt <= attempts; attempt++) {
        if (attempt > 1) {
          stats.retries++;
          if (txtType === C.TXT_CLI_DATA) ts = nextTimestamp();
        }
        await drain();
        takePushes(function (f) { return f[0] === C.PUSH_MSG_WAITING || f[0] === C.PUSH_SEND_CONFIRMED; });
        var r = await request(encodeText(pubkey, text, { txtType: txtType, attempt: attempt - 1, timestamp: ts }), [C.RESP_SENT, C.RESP_ERR]);
        if (!r) continue;
        if (r[0] === C.RESP_ERR) return { ok: false, reply: null, value: null, acked: false, timedOut: false, error: 'companion-' + r[1] };
        stats.sent++;
        var sent = parseSent(r);
        var wait = loginWindowMs(sent && sent.estTimeoutMs);
        var got = await awaitReply(wait, sent ? sent.ack : 0);
        if (got.text === null && got.acked) {
          // It reached the node and ran; a resend would only be acked again.
          acked = true;
          got = await awaitReply(wait, sent.ack);
          if (got.text === null) return { ok: false, reply: null, value: null, acked: true, timedOut: true };
        }
        if (got.text === null) continue;
        var p = parseReply(got.text);
        p.acked = acked || got.acked;
        p.timedOut = false;
        return p;
      }
      return { ok: false, reply: null, value: null, acked: acked, timedOut: true };
    }

    async function logout() {
      if (!loggedIn) return;
      loggedIn = false;
      try { await request(encodeLogout(pubkey), [C.RESP_OK, C.RESP_ERR]); } catch (e) { /* the link is gone */ }
    }

    function dispose() {
      if (typeof unsubscribe === 'function') unsubscribe();
      waiters.splice(0).forEach(function (w) { clock.clearTimeout(w.timer); w.resolve(null); });
    }

    return { syncClock: syncClock, login: login, command: command, logout: logout, request: request, dispose: dispose, stats: stats };
  }

  root.RemoteCli = {
    CODES: C,
    ALLOWED_FRAME_CODES: ALLOWED_FRAME_CODES,
    MAX_PASSWORD_BYTES: MAX_PASSWORD_BYTES,
    cliAllowed: cliAllowed,
    nameAllowed: nameAllowed,
    encodeGetTime: encodeGetTime,
    encodeLogin: encodeLogin,
    encodeLogout: encodeLogout,
    encodeSync: encodeSync,
    encodeText: encodeText,
    parseSent: parseSent,
    parseAck: parseAck,
    parseLoginPush: parseLoginPush,
    parseMessage: parseMessage,
    parseReply: parseReply,
    loginWindowMs: loginWindowMs,
    textTypeFor: textTypeFor,
    passwordBytes: passwordBytes,
    passwordWarning: passwordWarning,
    isDefaultPassword: isDefaultPassword,
    createSession: createSession
  };
})(typeof window !== 'undefined' ? window : this);
