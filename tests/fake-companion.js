/**
 * A fake MeshCore companion radio with one repeater or room server behind
 * it, speaking the companion protocol frame for frame (#1018 M2b). It is
 * the transport of public/remote-cli.js in the tests: connect(), send(frame),
 * onFrame(cb), close(): the interface of public/companion-link.js (M1b).
 *
 * The behaviour follows the firmware (MeshCore a366955):
 *   - CMD_GET_DEVICE_TIME → RESP_CODE_CURR_TIME (companion_radio/MyMesh.cpp:1234-1239)
 *   - CMD_SEND_LOGIN: RESP_CODE_SENT, then PUSH_CODE_LOGIN_SUCCESS; a wrong
 *     password gets no answer (simple_repeater/MyMesh.cpp:100-110); only the
 *     first 15 bytes of the password are sent (src/helpers/BaseChatMesh.cpp:581-586);
 *     ERR_CODE_NOT_FOUND when the node is not a contact (companion :1528-1549)
 *   - CMD_SEND_TXT_MSG: TXT_TYPE_PLAIN is acked and a resend with the same
 *     timestamp is a retry that is not executed again; a timestamp older
 *     than the last one is dropped (simple_repeater/MyMesh.cpp:701-739); on a
 *     room server PLAIN is a post and CLI_DATA is the CLI (simple_room_server/MyMesh.cpp:446-486);
 *     for CLI_DATA the companion stamps its own clock (companion :1100-1103)
 *   - the CLI reply is queued and announced with PUSH_CODE_MSG_WAITING
 *     (companion :432-465); CMD_SYNC_NEXT_MESSAGE pops it (:1368-1379)
 *   - `get name` → "> NAME", `set name` → "OK" / "Error, bad chars",
 *     `advert` → "OK - Advert sent" (src/helpers/CommonCLI.cpp:195-198,523-530,837-838)
 *   - CMD_LOGOUT → RESP_CODE_OK (companion :1699-1702)
 *   - a room server pushes its stored posts to a logged-in client as
 *     TXT_TYPE_SIGNED_PLAIN from its own prefix, the author's 4-byte prefix
 *     first (simple_room_server/MyMesh.cpp:69-91, loop :1021)
 *   - the node keeps the client's last timestamp across logins: a later login
 *     not after it is dropped as a replay (simple_repeater/MyMesh.cpp:114-117)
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
  var enc = new TextEncoder();
  var dec = new TextDecoder();

  function create(opts) {
    var o = opts || {};
    var clock = o.clock;
    var key = o.nodeKey;
    var prefix = fromHex(key.slice(0, 12));
    var role = o.role || 'repeater';
    var lat = o.latencyMs == null ? 20 : o.latencyMs;
    var rtt = o.rttMs == null ? 400 : o.rttMs;
    var cbs = [];
    var queue = [];
    var nextAck = 1000;
    var uniq = 0;
    var state = {
      name: o.name || 'Hilltop',
      contact: o.contact !== false,
      adminPassword: o.adminPassword == null ? 'password' : o.adminPassword,
      guestPassword: o.guestPassword || '',
      loggedIn: false,
      admin: false,
      lastTs: 0,
      dead: false,
      connected: false,
      sent: [],      // every frame the browser wrote: {at, code, bytes}
      cli: [],       // every CLI line that reached the node: {at, text, ts, txtType, executed}
      posts: [],     // room posts (PLAIN to a room server)
      adverts: [],   // flood adverts the node sent: {at, name}
      loginPasswords: [], // the password bytes as they went on air (≤ 15)
      // test knobs
      loginReply: o.loginReply || 'normal', // normal | none | fail
      lose: o.lose || {},          // text → how many sends never reach the node
      replyLost: o.replyLost || {},// text → how many replies are lost (the command still runs)
      ackLost: o.ackLost || {},    // text → how many acks are lost
      dieAfter: o.dieAfter || null,// text: the link drops once the node has run it
      refuse: o.refuse || {},      // text → the reply of a node that refuses it (not run)
      pushPostOn: o.pushPostOn || {}, // text → a room post pushed once when it arrives, before the reply
      answerDelayMs: o.answerDelayMs || {}, // frame code → the companion's answer delay
      v3: o.v3 !== false,
      companionAheadS: o.companionAheadS || 0
    };

    function companionTime() { return Math.floor(clock.now() / 1000) + state.companionAheadS; }
    // getCurrentTimeUnique() runs ahead of the clock when it is asked often.
    if (o.uniqueAheadS) uniq = companionTime() + o.uniqueAheadS;
    function companionUnique() { var t = companionTime(); if (t <= uniq) t = uniq + 1; uniq = t; return t; }

    function emit(bytes, delay) {
      clock.setTimeout(function () {
        if (state.dead) return;
        var f = new Uint8Array(bytes);
        cbs.forEach(function (cb) { cb(f); });
      }, delay == null ? lat : delay);
    }

    function answerDelay(code) { return state.answerDelayMs[code] == null ? lat : state.answerDelayMs[code]; }

    function take(map, text) {
      if (map[text] > 0) { map[text]--; return true; }
      return false;
    }

    function queueReply(text) {
      var head = state.v3 ? [16, 40, 0, 0] : [7];
      queue.push(head.concat(Array.from(prefix), [0xFF, 1], u32(companionUnique()), Array.from(enc.encode(text))));
      emit([0x83], 0);
    }

    function queuePost(text) {
      var head = state.v3 ? [16, 40, 0, 0] : [7];
      queue.push(head.concat(Array.from(prefix), [0xFF, 2], u32(companionUnique()), [0xAB, 0xCD, 0xEF, 0x01], Array.from(enc.encode(text))));
      emit([0x83], 0);
    }

    function runCli(text) {
      if (state.refuse[text] != null) return state.refuse[text];
      if (text === 'get name') return '> ' + state.name;
      if (text.indexOf('set name ') === 0) {
        var n = text.slice(9);
        if (/[\[\]\\:,?*]/.test(n)) return 'Error, bad chars';
        state.name = dec.decode(enc.encode(n).slice(0, 31));
        return 'OK';
      }
      if (text.indexOf('advert') === 0) {
        state.adverts.push({ at: clock.now() + 1500, name: state.name });
        return 'OK - Advert sent';
      }
      return 'Unknown command';
    }

    function onText(f) {
      var txtType = f[1];
      var ts = readU32(f, 3);
      var text = dec.decode(f.slice(13));
      var ack = txtType === 0 ? nextAck++ : 0;
      emit([6, 1].concat(u32(ack), u32(rtt)), answerDelay(2));
      if (txtType === 1) ts = companionUnique(); // the companion stamps CLI_DATA itself
      if (take(state.lose, text)) return;
      clock.setTimeout(function () {
        if (state.dead || !state.loggedIn) return;
        if (state.pushPostOn[text] != null) { queuePost(state.pushPostOn[text]); delete state.pushPostOn[text]; }
        if (role === 'room' && txtType === 0) { // a post, not a command
          state.posts.push(text);
          emit([0x82].concat(u32(ack), u32(rtt)), 0);
          return;
        }
        if (!state.admin) return;
        if (ts < state.lastTs) { state.cli.push({ at: clock.now(), text: text, ts: ts, txtType: txtType, executed: false, replay: true }); return; }
        var retry = ts === state.lastTs;
        state.lastTs = ts;
        if (txtType === 0 && !take(state.ackLost, text)) emit([0x82].concat(u32(ack), u32(rtt)), rtt / 2);
        state.cli.push({ at: clock.now(), text: text, ts: ts, txtType: txtType, executed: !retry });
        if (retry) return;
        var reply = runCli(text);
        if (state.dieAfter === text) { state.dead = true; return; }
        if (take(state.replyLost, text)) return;
        clock.setTimeout(function () { if (!state.dead) queueReply(reply); }, rtt / 2);
      }, rtt / 2);
    }

    function onLogin(f) {
      if (!state.contact) { emit([1, 2]); return; }
      var pw = f.slice(33, 33 + 15); // BaseChatMesh::sendLogin sends at most 15 bytes
      state.loginPasswords.push(dec.decode(pw));
      var loginTs = companionUnique();
      emit([6, 1].concat(Array.from(prefix.slice(0, 4)), u32(rtt)), answerDelay(26));
      clock.setTimeout(function () {
        if (state.dead || state.loginReply === 'none') return;
        if (state.loginReply === 'fail') { emit([0x86, 0].concat(Array.from(prefix)), 0); return; }
        var p = dec.decode(pw);
        var admin = p === state.adminPassword;
        var guest = !admin && p === state.guestPassword;
        if (!admin && !guest) return; // a wrong password: no answer at all
        if (loginTs <= state.lastTs) return; // replay protection (simple_repeater/MyMesh.cpp:114-117)
        state.lastTs = loginTs;
        state.loggedIn = true;
        state.admin = admin;
        emit([0x85, admin ? 1 : 0].concat(Array.from(prefix), u32(companionTime()), [admin ? 3 : 0, 2]), 0);
      }, rtt);
    }

    var transport = {
      // A new connection after a drop works again (the radio is still there).
      connect: function () {
        if (state.dead) { state.dead = false; state.dieAfter = null; }
        state.connected = true;
        return Promise.resolve();
      },
      onFrame: function (cb) {
        cbs.push(cb);
        return function () { cbs = cbs.filter(function (c) { return c !== cb; }); };
      },
      close: function () { state.connected = false; return Promise.resolve(); },
      send: function (frame) {
        if (state.dead) return Promise.reject(new Error('The companion disconnected'));
        var f = new Uint8Array(frame);
        state.sent.push({ at: clock.now(), code: f[0], bytes: f });
        switch (f[0]) {
          case 5: emit([9].concat(u32(companionTime())), answerDelay(5)); break;
          case 26: onLogin(f); break;
          case 2: onText(f); break;
          case 10: emit(queue.length ? queue.shift() : [10]); break;
          case 29: state.loggedIn = false; state.admin = false; emit([0]); break;
          default: emit([1, 1]);
        }
        return Promise.resolve();
      }
    };

    // inject puts a message from someone else in the companion's queue.
    function inject(m) {
      if (m.kind === 'channel') {
        queue.push([17, 40, 0, 0, m.channel || 0, 0xFF, 0].concat(u32(companionUnique()), Array.from(enc.encode(m.text))));
      } else {
        queue.push([16, 40, 0, 0].concat(Array.from(fromHex(m.from.slice(0, 12))), [2, m.txtType || 0], u32(companionUnique()), Array.from(enc.encode(m.text))));
      }
      emit([0x83], 0);
    }

    // emit is exported so a test can put any frame on the link (e.g. another
    // node's login answer).
    return { transport: transport, state: state, inject: inject, emit: emit, hex: hex };
  }

  var api = { create: create };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.FakeCompanion = api;
})(typeof window !== 'undefined' ? window : this);
