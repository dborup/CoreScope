/* === CoreScope — node-login.js (#1018 M2b) === */
'use strict';

// An admin login to a repeater or room server through the owner's companion
// radio, and the logout: the proof of the one-click link (owner decision
// 2026-12-02 on #1018: an admin login is enough; it is self-reported, as
// the server cannot check it). Nothing else is sent to the node: no CLI
// line, no rename, no advert. The transport (Web Bluetooth or Web Serial)
// is injected; the session uses only its send(frame) and onFrame(cb): a
// link made by public/companion-link.js (M1b) CompanionLink.serial() /
// .bluetooth(), whose contract as this page uses it is stated once, in
// account-oneclick.js above linkModule(). A frame is one companion protocol
// payload (a Uint8Array), without the serial header.
//
// Firmware (MeshCore a366955, firmware/):
//   CMD_SEND_LOGIN (26) [pubkey(32), password] → RESP_CODE_SENT (6)
//     [flood, tag(4), est_timeout(4)], or ERR_CODE_NOT_FOUND (2) when the node
//     is not a contact, ERR_CODE_TABLE_FULL (3) when it cannot get a packet
//     to send (examples/companion_radio/MyMesh.cpp:1528-1549), or
//     ERR_CODE_UNSUPPORTED_CMD (1) from a companion without this command; the
//     answer is PUSH_CODE_LOGIN_SUCCESS (0x85) [is_admin, prefix(6), ts(4),
//     perms, fw_level] (:676-709); perms is the node's ACL byte, admin when
//     its low two bits are 3 (src/helpers/ClientACL.h:7-11). Only the first
//     15 bytes of the password are sent (src/helpers/BaseChatMesh.cpp:578-605).
//   The node answers NOTHING to a wrong password, and nothing to a login
//     whose timestamp is not after the last one it kept for this companion
//     (replay protection, simple_repeater/MyMesh.cpp:100-117, simple_room_
//     server/MyMesh.cpp:343-363). The companion stamps the login with its
//     own clock (getCurrentTimeUnique, BaseChatMesh.cpp:577). A companion
//     without an RTC chip starts that clock at 15 May 2024 at every boot
//     (src/helpers/ArduinoHelpers.h:11); the MeshCore app sets it on
//     connect. So a companion that restarted, or whose clock runs behind
//     the time it logged in with before, is silently refused, exactly like
//     a wrong password. setClock() therefore moves the companion's clock
//     forward to this browser's before the login when it is more than
//     CLOCK_SLACK_S behind, as the app does:
//     CMD_GET_DEVICE_TIME (5) → RESP_CODE_CURR_TIME (9), and when it is
//     behind, CMD_SET_DEVICE_TIME (6) [u32] → RESP_CODE_OK, which the
//     firmware refuses for a time before its own: it never goes back
//     (companion :1234-1249).
//   CMD_LOGOUT (29) [pubkey(32)] → RESP_CODE_OK (companion :1699-1702). It
//     only ends the companion's side; the node is not told.
//
// Retry rules: each login attempt waits clamp(est_timeout + 3 s, 5 s, 20 s);
// 3 attempts, each one a new login with a new timestamp. A login answer
// that came before an attempt was sent is an earlier login's.
//
// Only the frames in ALLOWED_FRAME_CODES can be written: radio settings,
// contacts and messages are never touched. The password is used to build
// the login frame and dropped there; every attempt resends that frame,
// which is zeroed when the login ends (plan §4.3B.4).
//
// Prior art, credited: meshguide.dk lib/remote-cli.js and lib/serial.js
// (drkt, WTFPL v2) and meshcore.js (Liam Cottle, MIT). This is our own code.

(function (root) {
  var C = {
    CMD_GET_DEVICE_TIME: 5, CMD_SET_DEVICE_TIME: 6, CMD_SEND_LOGIN: 26, CMD_LOGOUT: 29,
    RESP_OK: 0, RESP_ERR: 1, RESP_SENT: 6, RESP_CURR_TIME: 9,
    PUSH_LOGIN_SUCCESS: 0x85, PUSH_LOGIN_FAIL: 0x86,
    ERR_UNSUPPORTED: 1, ERR_NOT_FOUND: 2, ERR_TABLE_FULL: 3, PERM_ROLE_MASK: 3, PERM_ADMIN: 3
  };
  var ALLOWED_FRAME_CODES = [C.CMD_GET_DEVICE_TIME, C.CMD_SET_DEVICE_TIME, C.CMD_SEND_LOGIN, C.CMD_LOGOUT];
  var ATTEMPTS = 3;
  var MIN_WAIT_MS = 5000;
  var MAX_WAIT_MS = 20000;
  var MARGIN_MS = 3000;
  var FRAME_TIMEOUT_MS = 3000;
  var MAX_BUFFERED = 64;
  var MAX_PASSWORD_BYTES = 15;
  // CLOCK_SLACK_S: a companion this little behind is left alone: both
  // clocks are read in whole seconds, so one that keeps time can read a
  // second behind, and a replay needs the clock to have gone back further.
  var CLOCK_SLACK_S = 2;
  var DEFAULT_PASSWORD = 'password'; // ADMIN_PASSWORD: simple_repeater/MyMesh.cpp:32-33, simple_room_server/MyMesh.h:64-65

  var enc = new TextEncoder();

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

  // ── Codec ─────────────────────────────────────────────────────────────

  function encodeGetTime() { return new Uint8Array([C.CMD_GET_DEVICE_TIME]); }
  function encodeSetTime(secs) {
    var s = secs >>> 0;
    return new Uint8Array([C.CMD_SET_DEVICE_TIME, s & 255, (s >>> 8) & 255, (s >>> 16) & 255, (s >>> 24) & 255]);
  }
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

  function parseSent(f) {
    if (!f || f[0] !== C.RESP_SENT || f.length < 10) return null;
    return { flood: f[1] === 1, tag: u32(f, 2), estTimeoutMs: u32(f, 6) };
  }
  // parseLoginPush: isAdmin is the node's own flag (1: admin; a room says 2
  // for a read-only guest); perms and fwLevel are null from a legacy node.
  function parseLoginPush(f) {
    if (!f || f.length < 8) return null;
    if (f[0] === C.PUSH_LOGIN_FAIL) return { ok: false, prefix: hex(f.subarray(2, 8)) };
    if (f[0] !== C.PUSH_LOGIN_SUCCESS) return null;
    var perms = f.length > 12 ? f[12] : null;
    return { ok: true, isAdmin: f[1] === 1 && perms !== null && (perms & C.PERM_ROLE_MASK) === C.PERM_ADMIN,
      prefix: hex(f.subarray(2, 8)), perms: perms, fwLevel: f.length > 13 ? f[13] : null };
  }

  // ── Small rules ───────────────────────────────────────────────────────

  function loginWindowMs(estMs) { return Math.min(Math.max((Number(estMs) || 0) + MARGIN_MS, MIN_WAIT_MS), MAX_WAIT_MS); }
  function passwordBytes(pw) { return utf8(pw || '').length; }
  function passwordWarning(pw) {
    return passwordBytes(pw) > MAX_PASSWORD_BYTES
      ? 'Only the first 15 bytes of a password are sent to the node (a MeshCore limit). This one is ' + passwordBytes(pw) + ' bytes, so the login works only if the node kept the same first 15.'
      : '';
  }
  // passwordRefusal: a password the one-click link does not accept as a
  // proof: none, or the firmware's factory one (owner decision 2026-12-02).
  function passwordRefusal(pw) {
    if (pw == null || pw === '') return 'empty-password';
    if (pw === DEFAULT_PASSWORD) return 'default-password';
    return '';
  }

  function realClock() {
    return { now: function () { return Date.now(); },
      setTimeout: function (fn, ms) { return root.setTimeout(fn, ms); },
      clearTimeout: function (id) { root.clearTimeout(id); } };
  }

  // ── Session ───────────────────────────────────────────────────────────

  // createSession talks to one node through the companion.
  // o: { transport, pubkey, clock, onLog(text) }
  function createSession(o) {
    var tr = o.transport;
    var pubkey = String(o.pubkey).toLowerCase();
    keyBytes(pubkey);
    var prefix = pubkey.slice(0, 12);
    var clock = o.clock || realClock();
    var onLog = o.onLog || function () {};
    var lists = { resp: [], push: [] };
    var waiters = [];
    var loggedIn = false;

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
    function isLoginPush(f) { return f[0] === C.PUSH_LOGIN_SUCCESS || f[0] === C.PUSH_LOGIN_FAIL; }

    // request writes one allowed frame and waits for the companion's direct
    // answer with a code in expect (null after FRAME_TIMEOUT_MS).
    async function request(frame, expect, ms) {
      if (ALLOWED_FRAME_CODES.indexOf(frame[0]) < 0) throw new Error('Frame not allowed: ' + frame[0]);
      lists.resp.length = 0; // a late answer to an earlier request is not this one's
      await tr.send(frame);
      return waitFrame('resp', function (f) { return expect.indexOf(f[0]) >= 0; }, ms || FRAME_TIMEOUT_MS);
    }

    // setClock moves the companion's clock forward to this browser's when
    // it is more than CLOCK_SLACK_S behind, so the login it stamps is after
    // any login it made before with the right time. Returns { companionS,
    // browserS, set }.
    async function setClock() {
      var browserS = Math.floor(clock.now() / 1000);
      var f = await request(encodeGetTime(), [C.RESP_CURR_TIME, C.RESP_ERR]);
      if (!f || f[0] !== C.RESP_CURR_TIME || f.length < 5) return { companionS: null, browserS: browserS, set: false };
      var companionS = u32(f, 1);
      if (companionS >= browserS - CLOCK_SLACK_S) return { companionS: companionS, browserS: browserS, set: false };
      var r = await request(encodeSetTime(browserS), [C.RESP_OK, C.RESP_ERR]);
      var set = !!r && r[0] === C.RESP_OK;
      onLog(set ? 'The companion’s clock was ' + (browserS - companionS) + ' s behind; it was set to this browser’s.' : 'The companion did not take this browser’s time.');
      return { companionS: companionS, browserS: browserS, set: set };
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
        lists.push = lists.push.filter(function (f) { return !isLoginPush(f); });
        var r = await request(frame, [C.RESP_SENT, C.RESP_ERR]);
        if (!r) { reason = 'silent'; continue; }
        if (r[0] === C.RESP_ERR) return { ok: false, isAdmin: false, reason: r[1] === C.ERR_NOT_FOUND ? 'not-contact' : 'companion-refused', code: r[1] };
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
        return { ok: true, isAdmin: lp.isAdmin, perms: lp.perms, fwLevel: lp.fwLevel };
      }
      return { ok: false, isAdmin: false, reason: reason };
    }

    async function logout() {
      if (!loggedIn) return true;
      loggedIn = false;
      var f = await request(encodeLogout(pubkey), [C.RESP_OK, C.RESP_ERR]);
      return !!f && f[0] === C.RESP_OK;
    }

    function dispose() {
      if (typeof unsubscribe === 'function') unsubscribe();
      waiters.splice(0).forEach(function (w) { clock.clearTimeout(w.timer); w.resolve(null); });
    }

    return { setClock: setClock, login: login, logout: logout, request: request, dispose: dispose };
  }

  root.NodeLogin = {
    CODES: C,
    ALLOWED_FRAME_CODES: ALLOWED_FRAME_CODES,
    MAX_PASSWORD_BYTES: MAX_PASSWORD_BYTES,
    DEFAULT_PASSWORD: DEFAULT_PASSWORD,
    CLOCK_SLACK_S: CLOCK_SLACK_S,
    encodeGetTime: encodeGetTime,
    encodeSetTime: encodeSetTime,
    encodeLogin: encodeLogin,
    encodeLogout: encodeLogout,
    parseSent: parseSent,
    parseLoginPush: parseLoginPush,
    loginWindowMs: loginWindowMs,
    passwordBytes: passwordBytes,
    passwordWarning: passwordWarning,
    passwordRefusal: passwordRefusal,
    createSession: createSession
  };
})(typeof window !== 'undefined' ? window : this);
