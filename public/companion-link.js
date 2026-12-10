/* === CoreScope — companion-link.js (#1018 M1b, #1170 M2) === */
'use strict';

// The shared link to the owner's companion radio over Web Serial (USB) or
// Web Bluetooth. ONE interface, whichever transport:
//
//   var link = CompanionLink.serial() | CompanionLink.bluetooth();
//   link.connect()        → Promise; must run from a user gesture (the
//                            browser shows its port or device picker)
//   link.send(frame)      → Promise; frame is one companion command
//   link.onFrame(cb)      → unsubscribe function; cb(Uint8Array) per frame
//   link.close()          → Promise
//
// On top of it, request/selfInfo/sign speak the companion protocol
// (firmware examples/companion_radio/MyMesh.cpp). The signed sign-in
// (#1170 M2) and adding a companion (#1129) use selfInfo and sign; the
// one-click node linking (#1018 M2b) adds its commands on the same
// interface.
//
// Framing (firmware source):
//   - USB: the browser writes '<' u16le length, payload; the companion writes
//     '>' u16le length, payload, at most MAX_FRAME_SIZE 176 bytes
//     (src/helpers/ArduinoSerialInterface.cpp:24-73,
//     src/helpers/BaseSerialInterface.h:5), at 115200 baud
//     (examples/companion_radio/main.cpp:117).
//   - Bluetooth: the Nordic UART service 6e400001-…, written on 6e400002-…
//     and notified on 6e400003-…; one GATT write is one frame and one
//     notification is one frame, with no header
//     (src/helpers/esp32/SerialBLEInterface.cpp:7-9,114-130,168-201; the
//     nRF52 build uses Adafruit's BLEUart, the same service).
// Frames whose first byte is 0x80 or more are pushes the companion sends on
// its own (MyMesh.cpp:112-115); a reply wait skips them.
//
// Prior art, credited: meshguide.dk (drkt, WTFPL v2) and meshcore.js
// by Liam Cottle (MIT) showed the framing and the Nordic UART wiring. This is
// our own small module; no code or npm dependency is taken from them.
//
// Web Serial and Web Bluetooth exist only in Chrome, Edge and Brave (Brave
// behind brave://flags for Bluetooth), in a secure context. Safari, Firefox
// and every iPhone get UNSUPPORTED_TEXT and the manual code flow.

(function (root) {
  var CMD_APP_START = 1;
  var CMD_SIGN_START = 33;
  var CMD_SIGN_DATA = 34;
  var CMD_SIGN_FINISH = 35;
  var RESP_OK = 0;
  var RESP_ERR = 1;
  var RESP_SELF_INFO = 5;
  var RESP_DISABLED = 15;
  var RESP_SIGN_START = 19;
  var RESP_SIGNATURE = 20;
  var PUSH_MIN = 0x80;
  var ERR_UNSUPPORTED_CMD = 1;

  var MAX_FRAME = 176;
  var SIGN_CHUNK = 120; // well inside one frame and one BLE write
  var PUB_KEY_SIZE = 32;
  var SIGNATURE_SIZE = 64;
  var SELF_INFO_NAME_AT = 58; // MyMesh.cpp:1051-1081
  var DEFAULT_TIMEOUT_MS = 5000;
  var APP_NAME = 'CoreScope';

  var NUS_SERVICE = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
  var NUS_RX = '6e400002-b5a3-f393-e0a9-e50e24dcca9e'; // we write
  var NUS_TX = '6e400003-b5a3-f393-e0a9-e50e24dcca9e'; // it notifies

  var UNSUPPORTED_TEXT = 'Signing in with Bluetooth or USB needs Chrome, Edge or Brave on a computer or an Android phone. ' +
    'In Safari, Firefox and on iPhone, use the code below.';

  function toBytes(frame) {
    if (frame && typeof frame.length === 'number' && typeof frame !== 'string') return Uint8Array.from(frame);
    throw new Error('a frame is a list of bytes');
  }
  function checkFrame(f) {
    if (!f.length || f.length > MAX_FRAME) throw new Error('a frame is 1 to ' + MAX_FRAME + ' bytes');
    return f;
  }

  // ── USB framing ───────────────────────────────────────────────────────

  function encodeSerialFrame(frame) {
    var f = checkFrame(toBytes(frame));
    var out = new Uint8Array(3 + f.length);
    out[0] = 0x3c; // '<'
    out[1] = f.length & 0xff;
    out[2] = f.length >> 8;
    out.set(f, 3);
    return out;
  }

  // serialDecoder reads '>' frames from a byte stream cut anywhere; noise
  // before a header is skipped, and a frame longer than MAX_FRAME (never
  // sent by the firmware) is read past and dropped.
  function serialDecoder(onFrame) {
    var state = 0, len = 0, got = 0, buf = null;
    return {
      push: function (chunk) {
        for (var i = 0; i < chunk.length; i++) {
          var c = chunk[i];
          if (state === 0) { if (c === 0x3e) state = 1; continue; }
          if (state === 1) { len = c; state = 2; continue; }
          if (state === 2) {
            len |= c << 8;
            got = 0;
            buf = len <= MAX_FRAME ? new Uint8Array(len) : null;
            state = len > 0 ? 3 : 0;
            continue;
          }
          if (buf) buf[got] = c;
          got++;
          if (got >= len) {
            state = 0;
            if (buf) onFrame(buf);
            buf = null;
          }
        }
      }
    };
  }

  // ── Transports ────────────────────────────────────────────────────────

  function nav(opts) { return (opts && opts.navigator) || root.navigator || {}; }

  function listeners() {
    var list = [];
    return {
      add: function (cb) {
        list.push(cb);
        return function () { var i = list.indexOf(cb); if (i >= 0) list.splice(i, 1); };
      },
      emit: function (f) { list.slice().forEach(function (cb) { cb(f); }); }
    };
  }

  // serial is the Web Serial link.
  function serial(opts) {
    var ls = listeners();
    var port = null, reader = null, writer = null, open = false;
    var decoder = serialDecoder(ls.emit);
    function readLoop() {
      reader.read().then(function (r) {
        if (r.done) { open = false; return; }
        if (r.value) decoder.push(r.value);
        readLoop();
      }, function () { open = false; });
    }
    return {
      kind: 'serial',
      connect: function () {
        return nav(opts).serial.requestPort().then(function (p) {
          port = p;
          return port.open({ baudRate: 115200 });
        }).then(function () {
          writer = port.writable.getWriter();
          reader = port.readable.getReader();
          open = true;
          readLoop();
        });
      },
      send: function (frame) {
        var bytes = encodeSerialFrame(frame);
        if (!writer) return Promise.reject(new Error('not connected'));
        return writer.write(bytes);
      },
      onFrame: ls.add,
      close: function () {
        var p = port;
        open = false;
        var r = reader, w = writer;
        reader = writer = port = null;
        if (!p) return Promise.resolve();
        return Promise.resolve(r && r.cancel()).catch(function () {}).then(function () {
          try { if (r) r.releaseLock(); } catch (e) { /* already released */ }
          try { if (w) w.releaseLock(); } catch (e) { /* already released */ }
          return p.close();
        }).catch(function () {});
      },
      connected: function () { return open; }
    };
  }

  // bluetooth is the Web Bluetooth link (Nordic UART service).
  function bluetooth(opts) {
    var ls = listeners();
    var device = null, rx = null, tx = null;
    function onValue(ev) {
      var v = ev.target.value;
      ls.emit(new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength)));
    }
    return {
      kind: 'bluetooth',
      connect: function () {
        return nav(opts).bluetooth.requestDevice({ filters: [{ services: [NUS_SERVICE] }] }).then(function (d) {
          device = d;
          return d.gatt.connect();
        }).then(function (server) {
          return server.getPrimaryService(NUS_SERVICE);
        }).then(function (svc) {
          return Promise.all([svc.getCharacteristic(NUS_RX), svc.getCharacteristic(NUS_TX)]);
        }).then(function (c) {
          rx = c[0];
          tx = c[1];
          tx.addEventListener('characteristicvaluechanged', onValue);
          // Starting notifications brings up the pairing PIN dialog.
          return tx.startNotifications();
        });
      },
      send: function (frame) {
        var f = checkFrame(toBytes(frame));
        if (!rx) return Promise.reject(new Error('not connected'));
        return rx.writeValueWithResponse ? rx.writeValueWithResponse(f) : rx.writeValue(f);
      },
      onFrame: ls.add,
      close: function () {
        if (tx) { try { tx.removeEventListener('characteristicvaluechanged', onValue); } catch (e) { /* gone */ } }
        if (device && device.gatt && device.gatt.connected) device.gatt.disconnect();
        rx = tx = device = null;
        return Promise.resolve();
      },
      connected: function () { return !!(device && device.gatt && device.gatt.connected); }
    };
  }

  // ── Protocol ──────────────────────────────────────────────────────────

  function deviceError(code) {
    var e = new Error('the companion answered with error ' + code);
    e.deviceError = code;
    return e;
  }

  // request sends frame and resolves with the first reply accept() takes.
  // Pushes are skipped; RESP_CODE_ERR and RESP_CODE_DISABLED reject; any
  // other reply (a late one for an earlier request) is ignored. One request
  // per link at a time.
  function request(link, frame, accept, opts) {
    if (link._busy) return Promise.reject(new Error('the companion is busy with another request'));
    var timeoutMs = (opts && opts.timeoutMs) || DEFAULT_TIMEOUT_MS;
    link._busy = true;
    return new Promise(function (resolve, reject) {
      var done = false, off = null, timer = null;
      function finish(err, val) {
        if (done) return;
        done = true;
        link._busy = false;
        if (timer) clearTimeout(timer);
        if (off) off();
        if (err) reject(err); else resolve(val);
      }
      off = link.onFrame(function (f) {
        if (!f.length || f[0] >= PUSH_MIN) return;
        if (f[0] === RESP_ERR) return finish(deviceError(f.length > 1 ? f[1] : 0));
        if (f[0] === RESP_DISABLED) return finish(deviceError(-1));
        if (accept(f)) finish(null, f);
      });
      timer = setTimeout(function () {
        var e = new Error('the companion did not answer');
        e.timeout = true;
        finish(e);
      }, timeoutMs);
      Promise.resolve().then(function () { return link.send(frame); }).catch(function (e) { finish(e); });
    });
  }

  function hex(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
    return s;
  }
  function utf8Decode(bytes) {
    if (typeof root.TextDecoder === 'function') return new root.TextDecoder('utf-8').decode(bytes);
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += '%' + (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
    try { return decodeURIComponent(s); } catch (e) { return ''; }
  }

  // parseSelfInfo reads RESP_CODE_SELF_INFO: the key at [4..36), the name
  // from [58] (MyMesh.cpp:1051-1081). Nothing else leaves this module.
  function parseSelfInfo(f) {
    if (f[0] !== RESP_SELF_INFO || f.length < 4 + PUB_KEY_SIZE) throw new Error('not a SELF_INFO frame');
    return {
      pubkey: hex(f.subarray(4, 4 + PUB_KEY_SIZE)),
      name: f.length > SELF_INFO_NAME_AT ? utf8Decode(f.subarray(SELF_INFO_NAME_AT)) : ''
    };
  }

  // selfInfo asks with CMD_APP_START: [1, app version, 6 reserved, name]
  // (MyMesh.cpp:1043-1047 reads the name from byte 8).
  function selfInfo(link, opts) {
    var name = APP_NAME;
    var f = new Uint8Array(8 + name.length);
    f[0] = CMD_APP_START;
    f[1] = 1;
    for (var i = 0; i < name.length; i++) f[8 + i] = name.charCodeAt(i);
    return request(link, f, function (r) { return r[0] === RESP_SELF_INFO; }, opts).then(parseSelfInfo);
  }

  // signFrames is the frames sign() writes for data, in order: SIGN_START,
  // SIGN_DATA in SIGN_CHUNK pieces (each well inside one frame), then
  // SIGN_FINISH. Pure, for the tests.
  function signFrames(data) {
    var bytes = toBytes(data);
    var out = [Uint8Array.from([CMD_SIGN_START])];
    for (var at = 0; at < bytes.length; at += SIGN_CHUNK) {
      var chunk = bytes.subarray(at, Math.min(at + SIGN_CHUNK, bytes.length));
      var f = new Uint8Array(1 + chunk.length);
      f[0] = CMD_SIGN_DATA;
      f.set(chunk, 1);
      out.push(f);
    }
    out.push(Uint8Array.from([CMD_SIGN_FINISH]));
    return out;
  }

  // sign has the companion sign data with its own key: SIGN_START (the
  // answer [19, 0, u32le MAX_SIGN_DATA_LEN] gives the maximum length),
  // SIGN_DATA in SIGN_CHUNK pieces, SIGN_FINISH → RESP_CODE_SIGNATURE + 64
  // bytes, a raw Ed25519 signature over the concatenated data
  // (MyMesh.cpp:1732-1763). The sign commands came with companion firmware
  // v1.4.0: an older one answers SIGN_START with a bare [RESP_CODE_ERR] (no
  // error code), a newer one without them with ERR_CODE_UNSUPPORTED_CMD;
  // both reject with signUnsupported set, which errorText calls too old.
  function sign(link, data, opts) {
    var bytes = toBytes(data);
    if (!bytes.length) return Promise.reject(new Error('nothing to sign'));
    var frames = signFrames(bytes);
    return request(link, frames[0], function (r) { return r[0] === RESP_SIGN_START && r.length >= 6; }, opts).then(function (r) {
      var max = (r[2] | (r[3] << 8) | (r[4] << 16)) + r[5] * 0x1000000;
      if (bytes.length > max) throw new Error('the companion signs at most ' + max + ' bytes');
      var i = 1;
      function next() {
        if (i >= frames.length - 1) return null;
        return request(link, frames[i++], function (x) { return x[0] === RESP_OK; }, opts).then(next);
      }
      return next();
    }, function (e) {
      if (e && (e.deviceError === 0 || e.deviceError === ERR_UNSUPPORTED_CMD)) e.signUnsupported = true;
      throw e;
    }).then(function () {
      return request(link, frames[frames.length - 1], function (r) { return r[0] === RESP_SIGNATURE && r.length >= 1 + SIGNATURE_SIZE; }, opts);
    }).then(function (r) {
      return r.slice(1, 1 + SIGNATURE_SIZE);
    });
  }

  // ── Support and messages ──────────────────────────────────────────────

  function support(opts) {
    var n = nav(opts);
    var secure = root.isSecureContext !== false;
    var s = {
      serial: !!(secure && n.serial && typeof n.serial.requestPort === 'function'),
      bluetooth: !!(secure && n.bluetooth && typeof n.bluetooth.requestDevice === 'function')
    };
    s.any = s.serial || s.bluetooth;
    return s;
  }

  // Most companion builds have either Bluetooth or USB (firmware
  // examples/companion_radio/main.cpp adds each compiled-in interface: the
  // common boards set BLE_PIN_CODE or ENABLE_USB_INTERFACE, a few, such as
  // variants/rpi_picow, set both). On a Bluetooth build the USB cable only
  // carries a debug log, so a USB link that gets no answer often just means
  // the Bluetooth button. The reverse needs no error hint: the Bluetooth
  // picker lists only companions with the MeshCore service, so a USB build
  // never shows up and the owner closes an empty picker, which is silent;
  // the sign-in card says so next to the buttons instead.
  var TOO_OLD_TEXT = 'Your companion’s firmware is too old to sign (it needs v1.4.0 or newer). Update it, or use the code below.';
  var SERIAL_SILENT_HINT = 'Does your companion run Bluetooth firmware? Then use Bluetooth.';

  // errorText is the owner-facing text for a failed step; '' when the owner
  // just closed the picker. kind is the link's kind ('serial' or
  // 'bluetooth'); offered is what support() says this browser has (the
  // default). A serial link that gets no answer adds the Bluetooth hint,
  // but only when the Bluetooth button is offered.
  function errorText(e, kind, offered) {
    var name = e && e.name, msg = String((e && e.message) || '');
    if (/cancel|no port selected/i.test(msg) || (name === 'NotFoundError' && !msg)) return '';
    var hint = kind === 'serial' && (offered || support()).bluetooth ? ' ' + SERIAL_SILENT_HINT : '';
    if (/globally disabled/i.test(msg)) return 'Bluetooth is switched off in Brave. Turn on brave://flags/#brave-web-bluetooth-api, or use USB or the code below.';
    if (e && e.timeout) return 'Your companion did not answer. Close the MeshCore app on your phone (a companion talks to one app at a time) and try again.' + hint;
    if (e && (e.signUnsupported || e.deviceError === ERR_UNSUPPORTED_CMD)) return TOO_OLD_TEXT;
    if (e && e.deviceError !== undefined) return 'Your companion refused the request. Try again, or use the code below.';
    if (/serial port|already open|in use/i.test(msg)) return 'The USB port is busy. Close the MeshCore app or other tools using it, and try again.';
    if (name === 'NotFoundError') return 'No companion was found. Turn on its Bluetooth, keep it close, and try again.';
    if (name === 'NetworkError' || /disconnect|GATT/i.test(msg)) return 'The connection to your companion was lost. Try again.';
    if (name === 'SecurityError' || name === 'NotAllowedError') return 'The browser did not allow the connection. Try again from the button.';
    return 'The connection to your companion failed. Try again, or use the code below.';
  }

  root.CompanionLink = {
    serial: serial,
    bluetooth: bluetooth,
    request: request,
    selfInfo: selfInfo,
    sign: sign,
    signFrames: signFrames,
    support: support,
    errorText: errorText,
    encodeSerialFrame: encodeSerialFrame,
    serialDecoder: serialDecoder,
    parseSelfInfo: parseSelfInfo,
    hex: hex,
    UNSUPPORTED_TEXT: UNSUPPORTED_TEXT,
    TOO_OLD_TEXT: TOO_OLD_TEXT,
    MAX_FRAME: MAX_FRAME,
    SIGN_CHUNK: SIGN_CHUNK
  };
})(typeof window !== 'undefined' ? window : this);
