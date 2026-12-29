/**
 * A fake MeshCore companion radio with one repeater or room server behind
 * it, speaking the companion protocol frame for frame for what the
 * one-click link sends (#1018 M2b): the clock, the admin login and the
 * logout. Two ways in:
 *   - fake.transport: a link with exactly the members of a link made by
 *     public/companion-link.js (M1b) CompanionLink.serial() / .bluetooth():
 *     {kind, connect, send, onFrame, close, connected}. The unit tests drive
 *     public/node-login.js on it directly; test-1018-m2b-oneclick.js asserts
 *     the key set against the real module;
 *   - browserApis(fake, opts): navigator.serial and navigator.bluetooth as
 *     the browser has them (a SerialPort with byte streams, a GATT device
 *     with the Nordic UART service), so the REAL companion-link.js does the
 *     framing in the E2E and in the unit test of the seam.
 *
 * The behaviour follows the firmware (MeshCore a366955, firmware/):
 *   - the companion's clock: without an RTC chip it is VolatileRTCClock,
 *     which starts at 15 May 2024 (1715770351) at every boot
 *     (src/helpers/ArduinoHelpers.h:6-20); the MeshCore app sets it on
 *     connect. getCurrentTimeUnique() is the clock, or one past the last
 *     value it gave when asked again within the second (src/MeshCore.h:108-114)
 *   - CMD_GET_DEVICE_TIME (5) → RESP_CODE_CURR_TIME (9) [u32];
 *     CMD_SET_DEVICE_TIME (6) [u32] → RESP_CODE_OK when not before the
 *     clock, else ERR_CODE_ILLEGAL_ARG (6): it never goes back
 *     (companion_radio/MyMesh.cpp:1234-1249)
 *   - CMD_SEND_LOGIN (26) [pubkey(32), password]: ERR_CODE_NOT_FOUND (2) when
 *     the node is not a contact; else the login goes out stamped with
 *     getCurrentTimeUnique(), with at most 15 password bytes
 *     (src/helpers/BaseChatMesh.cpp:578-605), and RESP_CODE_SENT (6) [flood,
 *     pending_login = the node key's first 4 bytes, est_timeout(4)] answers
 *     (companion :1528-1549). Every attempt sets pending_login again;
 *   - the node (simple_repeater/MyMesh.cpp:88-145, simple_room_server/
 *     MyMesh.cpp:324-400): a wrong password gets NO answer; a room with
 *     allow_read_only gives any password a guest login; a login whose
 *     timestamp is not after the last one the node kept for this companion
 *     (logins and CLI lines both raise it) gets NO answer either: replay
 *     protection. The answer: RESP_SERVER_LOGIN_OK, is_admin (a room: 2 for
 *     a guest), the permissions byte, FIRMWARE_VER_LEVEL (2)
 *   - the companion pushes PUSH_CODE_LOGIN_SUCCESS (0x85) [is_admin,
 *     prefix(6), node time(4), perms, fw level] only while pending_login
 *     matches, and clears it: a second answer to the same login pushes
 *     nothing. A legacy node's "OK" gives [0x85, 0, prefix(6)]
 *     (companion :676-709)
 *   - CMD_LOGOUT (29) [pubkey(32)] → RESP_CODE_OK; it only stops the
 *     companion's keep-alive connection: the node is not told (:1699-1702)
 *   - CMD_APP_START (1) → RESP_CODE_SELF_INFO (5) with the companion's own
 *     key at [4..36) and its name from [58] (MyMesh.cpp:1051-1081), when the
 *     fake has a key of its own (opts.selfKey); else unsupported
 *   - the signing commands (#1170 M2; firmware v1.4.0 and newer,
 *     MyMesh.cpp:1732-1763): CMD_SIGN_START (33) allocates a fresh buffer
 *     and answers RESP_CODE_SIGN_START (19) [0 reserved, u32le
 *     MAX_SIGN_DATA_LEN 8192]; CMD_SIGN_DATA (34) + bytes appends and
 *     answers RESP_CODE_OK [0], or [1, 4] ERR_CODE_BAD_STATE without a
 *     buffer, or [1, 3] ERR_CODE_TABLE_FULL past 8192 bytes; CMD_SIGN_FINISH
 *     (35) answers RESP_CODE_SIGNATURE (20) + the raw 64-byte Ed25519
 *     signature over the concatenated data (no prefix, no hash) and frees the
 *     buffer, or [1, 4] without one. The signature comes from opts.signer
 *     (bytes → 64 bytes, or a Promise of them; in a page the test exposes a
 *     Node signer), or in Node from opts.signKey (a crypto KeyObject) with
 *     Node's crypto. Every signed message is kept in state.signed.
 *     opts.signFirmware 'old' is firmware before v1.4.0: every sign command
 *     gets a bare one-byte [1] (RESP_CODE_ERR, no error code)
 *   - any other command → ERR_CODE_UNSUPPORTED_CMD here (the page must not
 *     send one; each is recorded in state.sent)
 *   - a busy mesh: PUSH_CODE_LOG_RX_DATA (0x88) and PUSH_CODE_MSG_WAITING
 *     (0x83) arrive at any time (:286-295, 432-465)
 *
 * clock: { now(), setTimeout(fn, ms) } — a virtual clock in the unit tests,
 * the real one in the browser. Works in Node (module.exports) and in a page
 * (window.FakeCompanion).
 */
(function (root) {
  'use strict';

  function hex(bytes) { return Array.prototype.map.call(bytes, function (b) { return (b < 16 ? '0' : '') + b.toString(16); }).join(''); }
  function fromHex(h) { var out = new Uint8Array(h.length / 2); for (var i = 0; i < out.length; i++) out[i] = parseInt(h.substr(i * 2, 2), 16); return out; }
  function u32(n) { return [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255]; }
  function readU32(b, i) { return (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0; }
  var dec = new TextDecoder();

  var VOLATILE_RTC_BOOT = 1715770351; // src/helpers/ArduinoHelpers.h:11
  var MAX_SIGN_DATA_LEN = 8192;        // companion_radio/MyMesh.cpp
  var nodeCrypto = (typeof module !== 'undefined' && module.exports && typeof require === 'function') ? require('crypto') : null;
  var FIRMWARE_VER_LEVEL = 2;          // simple_repeater/MyMesh.cpp:44

  function create(opts) {
    var o = opts || {};
    var clock = o.clock;
    var key = o.nodeKey;
    var prefix = fromHex(key.slice(0, 12));
    var role = o.role || 'repeater';
    var lat = o.latencyMs == null ? 20 : o.latencyMs;
    var rtt = o.rttMs == null ? 400 : o.rttMs;
    var cbs = [];
    var browserS = function () { return Math.floor(clock.now() / 1000); };
    // The companion's RTC: base seconds at bootAt (ms on the test clock).
    var rtc = { base: 0, bootAt: 0 };
    var uniq = 0, nodeReplyTs = 0;
    var pendingLogin = false;
    var state = {
      nodeName: o.nodeName || 'Hilltop',
      adverts: [], queue: [], cli: [],
      contact: o.contact !== false,
      adminPassword: o.adminPassword == null ? 'password' : o.adminPassword,
      guestPassword: o.guestPassword || '',
      allowReadOnly: !!o.allowReadOnly, // a room's guest login for any password
      // The node's client table entry for this companion: the last timestamp
      // it accepted (logins and CLI lines), kept across logins and logouts.
      lastTs: o.nodeLastTs || 0,
      perms: 0,
      dead: false,
      connected: false,
      boots: 0,
      sent: [],           // every frame the browser wrote: {at, code, bytes}
      logins: [],         // every login that reached the node: {at, ts, answered, why}
      loginPasswords: [], // the password bytes as they went on air (≤ 15)
      clockSets: [],      // CMD_SET_DEVICE_TIME: {at, secs, ok}
      // test knobs
      loginReply: o.loginReply || 'normal', // normal | none | fail | legacy
      loginLost: o.loginLost || 0,          // how many logins never reach the node
      // ERR codes for the next logins: 3 ERR_CODE_TABLE_FULL when sendLogin
      // cannot get a packet (companion :1535-1537), 1 an unsupported command
      loginErrors: (o.loginErrors || []).slice(),
      answerLost: o.answerLost || 0,        // how many login answers never come back
      answerDelayMs: o.answerDelayMs || {}, // frame code → the companion's answer delay
      loginAnswerMs: o.loginAnswerMs == null ? rtt : o.loginAnswerMs,
      estMs: o.estMs == null ? rtt : o.estMs,
      flood: !!o.flood,
      // The companion restarts at every connect (USB with an auto-reset
      // circuit): its RTC starts again at VOLATILE_RTC_BOOT.
      rebootOnConnect: !!o.rebootOnConnect,
      noise: !!o.noise,   // pushes 0x88 and 0x83 around every answer
      signFirmware: o.signFirmware || 'current', // current | old (before v1.4.0)
      signBuf: null,      // the firmware's sign buffer between START and FINISH
      signed: [],         // every message the companion signed (Uint8Array)
      dieOn: o.dieOn == null ? null : o.dieOn // the link drops after the browser writes this code
    };

    // die drops the link (#1864): the browser's own API hears of it
    // through onDrop (browserApis: the USB read fails, the GATT server
    // disconnects), as a pulled cable or a radio out of range does.
    var dropCbs = [];
    function die() {
      if (state.dead) return;
      state.dead = true;
      dropCbs.slice().forEach(function (cb) { cb(); });
    }
    function onDrop(cb) {
      dropCbs.push(cb);
      return function () { dropCbs = dropCbs.filter(function (c) { return c !== cb; }); };
    }

    function boot(baseS) {
      rtc.base = baseS;
      rtc.bootAt = clock.now();
      uniq = 0;
      pendingLogin = false;
      state.boots++;
    }
    // At creation: an RTC that keeps time (companionAheadS from the browser),
    // or a fresh VolatileRTCClock (o.rtcS: its seconds now).
    boot(o.rtcS != null ? o.rtcS : browserS() + (o.companionAheadS || 0));
    if (o.uniqueAheadS) uniq = companionTime() + o.uniqueAheadS;

    function companionTime() { return rtc.base + Math.floor((clock.now() - rtc.bootAt) / 1000); }
    function companionUnique() { var t = companionTime(); if (t <= uniq) t = uniq + 1; uniq = t; return t; }

    function emit(bytes, delay) {
      clock.setTimeout(function () {
        if (state.dead) return;
        var f = new Uint8Array(bytes);
        cbs.forEach(function (cb) { cb(f); });
      }, delay == null ? lat : delay);
    }
    function answer(code, bytes) {
      var d = state.answerDelayMs[code] == null ? lat : state.answerDelayMs[code];
      if (state.noise) { emit([0x88, 40, 0xA0, 0x11, 0x22, 0x33], Math.max(0, d - 1)); emit([0x83], Math.max(0, d - 1)); }
      emit(bytes, d);
    }

    // The node's side of a login that reached it (simple_repeater
    // handleLoginReq / simple_room_server onAnonDataRecv).
    function nodeLogin(ts, pw) {
      var entry = { at: clock.now(), ts: ts, answered: false, why: '' };
      state.logins.push(entry);
      var admin = pw === state.adminPassword;
      var guest = !admin && (pw === state.guestPassword || (role === 'room' && state.allowReadOnly));
      if (!admin && !guest) { entry.why = 'password'; return null; }
      if (ts <= state.lastTs) { entry.why = 'replay'; return null; }
      state.lastTs = ts;
      state.perms = admin ? 3 : (role === 'room' && pw === state.guestPassword ? 2 : 0);
      entry.answered = true;
      var isAdmin = admin ? 1 : (role === 'room' && state.perms === 0 ? 2 : 0);
      return { isAdmin: isAdmin, perms: state.perms };
    }

    function onLogin(f) {
      if (!state.contact) { answer(26, [1, 2]); return; }
      if (state.loginErrors.length) { answer(26, [1, state.loginErrors.shift()]); return; }
      var pw = f.slice(33, 33 + 15); // BaseChatMesh::sendLogin sends at most 15 bytes
      state.loginPasswords.push(dec.decode(pw));
      var ts = companionUnique();
      pendingLogin = true;
      answer(26, [6, state.flood ? 1 : 0].concat(Array.from(prefix.slice(0, 4)), u32(state.estMs)));
      if (state.loginLost > 0) { state.loginLost--; return; }
      var boots = state.boots;
      clock.setTimeout(function () {
        if (state.dead) return;
        if (state.loginReply === 'none') { state.logins.push({ at: clock.now(), ts: ts, answered: false, why: 'none' }); return; }
        var r = state.loginReply === 'fail' ? { fail: true } : nodeLogin(ts, dec.decode(pw));
        if (!r) return;
        if (state.answerLost > 0) { state.answerLost--; return; }
        // onContactResponse: only a pending login of this boot gets a push.
        if (!pendingLogin || boots !== state.boots) return;
        pendingLogin = false;
        if (r.fail) emit([0x86, 0].concat(Array.from(prefix)), 0);
        else if (state.loginReply === 'legacy') emit([0x85, 0].concat(Array.from(prefix)), 0);
        else emit([0x85, r.isAdmin].concat(Array.from(prefix), u32(browserS()), [r.perms, FIRMWARE_VER_LEVEL]), 0);
      }, state.loginAnswerMs);
    }

    // #1154: the companion queues contact messages, then 0x83 invites
    // the browser to pop one at a time with frame 10. Only CLI data for
    // the logged-in prefix can run a command (companion_radio:1121,1406).
    function onCli(f) {
      if (f[1] !== 1 || hex(f.slice(7, 13)) !== hex(prefix) || state.perms !== 3) { answer(2, [1, 2]); return; }
      var line = dec.decode(f.slice(13));
      state.cli.push(line);
      answer(2, [6, 0].concat(Array.from(prefix.slice(0, 4)), u32(state.estMs)));
      var reply = 'OK';
      if (line === 'get name') reply = '> ' + state.nodeName;
      else if (line === 'advert') {
        state.adverts.push(state.nodeName);
        if (o.onAdvert) o.onAdvert(state.nodeName);
        reply = 'OK - Advert sent';
      } else if (line.indexOf('set name ') === 0) {
        if (o.rejectName === line.slice(9)) reply = 'Error, bad chars';
        else state.nodeName = line.slice(9);
      } else reply = 'Error';
      if (o.dropAfter === line) { o.dropAfter = ''; die(); return; }
      if (o.loseReply === line) { o.loseReply = ''; return; }
      function queue(type, text) {
        // Both node roles use getCurrentTimeUnique for replies.
        nodeReplyTs = Math.max(nodeReplyTs + 1, browserS());
        state.queue.push([16, 20, 0, 0].concat(Array.from(prefix), [255, type], u32(nodeReplyTs), Array.from(new TextEncoder().encode(text))));
      }
      if (o.firstDM) { queue(0, o.firstDM); o.firstDM = ''; }
      queue(1, reply);
      emit([0x83], lat + 1);
    }

    var signer = o.signer || (o.signKey && nodeCrypto ? function (d) {
      return new Uint8Array(nodeCrypto.sign(null, Buffer.from(d), o.signKey));
    } : null);

    function selfInfo() {
      var name = new TextEncoder().encode(o.selfName || '');
      var out = new Uint8Array(58 + name.length);
      out[0] = 5; out[1] = 1; out[2] = 22; out[3] = 22;
      out.set(fromHex(o.selfKey), 4);
      out.set(name, 58);
      return Array.from(out);
    }

    // onSign answers CMD_SIGN_START/DATA/FINISH as the firmware does.
    function onSign(f) {
      var code = f[0];
      if (state.signFirmware === 'old') { answer(code, [1]); return; }
      if (code === 33) { state.signBuf = []; answer(33, [19, 0].concat(u32(MAX_SIGN_DATA_LEN))); return; }
      if (!state.signBuf) { answer(code, [1, 4]); return; }
      if (code === 34) {
        if (state.signBuf.length + f.length - 1 > MAX_SIGN_DATA_LEN) { answer(34, [1, 3]); return; }
        for (var i = 1; i < f.length; i++) state.signBuf.push(f[i]);
        answer(34, [0]);
        return;
      }
      var msg = new Uint8Array(state.signBuf);
      state.signBuf = null;
      if (!signer) { answer(35, [1, 1]); return; }
      Promise.resolve(signer(msg)).then(function (sig) {
        var b = typeof sig === 'string' ? fromHex(sig) : new Uint8Array(sig);
        if (b.length !== 64) throw new Error('a signature is 64 bytes');
        state.signed.push(msg);
        answer(35, [20].concat(Array.from(b)));
      });
    }

    var transport = {
      kind: o.kind || 'serial',
      // A new connection after a drop works again (the radio is still there).
      connect: function () {
        if (state.dead) state.dead = false;
        if (state.rebootOnConnect) boot(VOLATILE_RTC_BOOT);
        state.connected = true;
        return Promise.resolve();
      },
      onFrame: function (cb) {
        cbs.push(cb);
        return function () { cbs = cbs.filter(function (c) { return c !== cb; }); };
      },
      close: function () { state.connected = false; return Promise.resolve(); },
      connected: function () { return state.connected && !state.dead; },
      send: function (frame) {
        if (state.dead) return Promise.reject(new Error('The companion disconnected'));
        var f = new Uint8Array(frame);
        state.sent.push({ at: clock.now(), code: f[0], bytes: f });
        switch (f[0]) {
          case 2: onCli(f); break;
          case 10: answer(10, state.queue.shift() || [10]); break;
          case 5: answer(5, [9].concat(u32(companionTime()))); break;
          case 6: {
            var secs = f.length >= 5 ? readU32(f, 1) : 0;
            var ok = f.length >= 5 && secs >= companionTime();
            if (ok) { rtc.base = secs; rtc.bootAt = clock.now(); }
            state.clockSets.push({ at: clock.now(), secs: secs, ok: ok });
            answer(6, ok ? [0] : [1, 6]);
            break;
          }
          case 26: onLogin(f); break;
          case 29: answer(29, [0]); break;
          case 1:
            if (o.selfKey && f.length >= 8) answer(1, selfInfo());
            else answer(1, [1, 1]);
            break;
          case 33: case 34: case 35: onSign(f); break;
          default: answer(f[0], [1, 1]);
        }
        if (state.dieOn === f[0]) clock.setTimeout(die, 0);
        return Promise.resolve();
      }
    };

    // emit is exported so a test can put any frame on the link (e.g. another
    // node's login answer); companionTime is the companion's clock now.
    // drop() drops the link now; onDrop(cb) → unsubscribe.
    return { transport: transport, state: state, emit: emit, hex: hex, companionTime: companionTime, drop: die, onDrop: onDrop };
  }

  // ── The browser's own APIs around a fake ─────────────────────────────

  var NUS_SERVICE = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
  var NUS_RX = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';
  var NUS_TX = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';

  function domError(name, message) {
    if (typeof DOMException === 'function') return new DOMException(message, name);
    var e = new Error(message);
    e.name = name;
    return e;
  }
  // The browser's errors, as Chrome words them; errorText() in
  // companion-link.js reads them.
  var PICKER_ERRORS = {
    'cancel-serial': function () { return domError('NotFoundError', "Failed to execute 'requestPort' on 'Serial': No port selected by the user."); },
    'cancel-bluetooth': function () { return domError('NotFoundError', "User cancelled the requestDevice() chooser."); },
    'busy-serial': function () { return domError('NetworkError', 'Failed to open serial port.'); }
  };

  // browserApis returns { serial, bluetooth } for navigator. opts.errors: a
  // list of 'cancel' | 'busy', one per picker opened, consumed in order
  // (then the picker works). opts.onPicker(kind): called per picker.
  // opts.firmware: '' (both links work), 'bluetooth' (a Bluetooth build: its
  // USB port opens but only carries a debug log, so no frame reaches the
  // companion) or 'usb' (a USB build: the device has no MeshCore Bluetooth
  // service). opts.rec, when given, records {opened, closed, disconnected,
  // filters, mode}.
  // Serial frames: browser '<' u16le len payload, companion '>' u16le len
  // payload (src/helpers/ArduinoSerialInterface.cpp:24-73); each companion
  // frame reaches the page in two chunks, as a USB read may cut it. BLE: one
  // GATT write and one notification per frame
  // (src/helpers/esp32/SerialBLEInterface.cpp).
  function browserApis(fake, opts) {
    var o = opts || {};
    var errors = (o.errors || []).slice();
    var tr = fake.transport;
    var rec = o.rec || {};
    function picker(kind) {
      if (o.onPicker) o.onPicker(kind);
      var e = errors.shift();
      if (e === 'cancel') return Promise.reject(PICKER_ERRORS['cancel-' + kind]());
      return Promise.resolve(e || null);
    }
    function serialPort(fail) {
      var off = null, offDrop = null;
      var port = {
        readable: null, writable: null,
        open: function (o2) {
          if (fail === 'busy') return Promise.reject(PICKER_ERRORS['busy-serial']());
          if (!o2 || o2.baudRate !== 115200) return Promise.reject(new TypeError('baudRate'));
          rec.opened = { baudRate: o2.baudRate };
          var silent = o.firmware === 'bluetooth';
          var inbuf = [];
          port.readable = new ReadableStream({
            start: function (c) {
              offDrop = fake.onDrop(function () {
                offDrop();
                offDrop = null;
                if (off) off();
                off = null;
                c.error(domError('NetworkError', 'The device has been lost.'));
              });
              off = tr.onFrame(function (f) {
                var b = new Uint8Array(3 + f.length);
                b[0] = 0x3e; b[1] = f.length & 255; b[2] = f.length >> 8;
                b.set(f, 3);
                var cut = Math.max(1, b.length >> 1);
                c.enqueue(b.slice(0, cut));
                c.enqueue(b.slice(cut));
              });
            }
          });
          port.writable = new WritableStream({
            write: function (chunk) {
              for (var i = 0; i < chunk.length; i++) inbuf.push(chunk[i]);
              var sends = [];
              while (inbuf.length >= 3) {
                if (inbuf[0] !== 0x3c) throw new Error('not a browser frame: ' + inbuf[0]);
                var len = inbuf[1] | (inbuf[2] << 8);
                if (inbuf.length < 3 + len) break;
                if (!silent) sends.push(tr.send(new Uint8Array(inbuf.slice(3, 3 + len))));
                inbuf = inbuf.slice(3 + len);
              }
              return Promise.all(sends);
            }
          });
          return tr.connect();
        },
        close: function () {
          if (off) off();
          if (offDrop) offDrop();
          off = offDrop = null;
          rec.closed = true;
          return tr.close();
        }
      };
      return port;
    }
    function device() {
      var listeners = [];
      var off = null, offDrop = null;
      var tx = {
        value: null,
        addEventListener: function (t, cb) { if (t === 'characteristicvaluechanged') listeners.push(cb); },
        removeEventListener: function (t, cb) { listeners = listeners.filter(function (x) { return x !== cb; }); },
        startNotifications: function () {
          off = tr.onFrame(function (f) {
            tx.value = new DataView(f.buffer.slice(f.byteOffset, f.byteOffset + f.byteLength));
            listeners.slice().forEach(function (cb) { cb({ target: tx }); });
          });
          return Promise.resolve(tx);
        }
      };
      var rx = { writeValueWithResponse: function (v) { return tr.send(new Uint8Array(v)); } };
      var svc = { getCharacteristic: function (u) { return u === NUS_RX ? Promise.resolve(rx) : u === NUS_TX ? Promise.resolve(tx) : Promise.reject(domError('NotFoundError', 'No characteristic ' + u)); } };
      var gatt = {
        connected: false,
        connect: function () { return tr.connect().then(function () {
          gatt.connected = true;
          // A drop: the GATT server is gone and notifications stop.
          offDrop = fake.onDrop(function () { gatt.connected = false; unhook(); });
          return { getPrimaryService: function (u) {
            if (o.firmware === 'usb') return Promise.reject(domError('NotFoundError', 'No Services matching UUID ' + u + ' found in Device.'));
            return u === NUS_SERVICE ? Promise.resolve(svc) : Promise.reject(domError('NotFoundError', 'No service ' + u)); } }; }); },
        disconnect: function () { gatt.connected = false; rec.disconnected = true; unhook(); tr.close(); }
      };
      function unhook() {
        if (off) off();
        if (offDrop) offDrop();
        off = offDrop = null;
      }
      return { name: 'Fake companion', gatt: gatt };
    }
    return {
      serial: { requestPort: function () { rec.mode = 'serial'; return picker('serial').then(function (e) { return serialPort(e); }); } },
      bluetooth: {
        requestDevice: function (q) {
          var ok = q && q.filters && q.filters.some(function (f) { return (f.services || []).indexOf(NUS_SERVICE) >= 0; });
          if (!ok) return Promise.reject(new TypeError('the Nordic UART service filter is missing'));
          rec.mode = 'bluetooth';
          rec.filters = q;
          return picker('bluetooth').then(function () { return device(); });
        }
      }
    };
  }

  var api = { create: create, browserApis: browserApis, VOLATILE_RTC_BOOT: VOLATILE_RTC_BOOT, MAX_SIGN_DATA_LEN: MAX_SIGN_DATA_LEN };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.FakeCompanion = api;
})(typeof window !== 'undefined' ? window : this);
