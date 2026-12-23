/* === CoreScope — tools/gateway-proto/serial.js === */
'use strict';

// A serial port for the KISS modem without any npm dependency (macOS/Linux).
// The port is opened first and put in raw mode with stty while it is open:
// on macOS the settings are dropped again when the last holder closes it.
//
// Never set 1200 baud here: nRF52 boards with the Adafruit bootloader take a
// 1200 baud open as "enter the bootloader".

const fs = require('fs');
const { execFileSync } = require('child_process');
const kiss = require('./kiss');

function sttyArgs(path) {
  const flag = process.platform === 'darwin' ? '-f' : '-F';
  return [flag, path, '115200', 'raw', '-echo', 'clocal'];
}

// Opens the port. Returns { write(buf), onFrame(cb), close() }.
// deps (all optional, for tests): { fs, stty(path) }.
function openModem(path, deps) {
  const d = deps || {};
  const fsImpl = d.fs || fs;
  const stty = d.stty || function (p) { execFileSync('stty', sttyArgs(p), { stdio: 'ignore' }); };

  const fd = fsImpl.openSync(path, fsImpl.constants.O_RDWR | fsImpl.constants.O_NOCTTY);
  try {
    stty(path);
  } catch (e) {
    fsImpl.closeSync(fd);
    throw new Error('could not set ' + path + ' to raw mode: ' + e.message);
  }

  const decoder = new kiss.Decoder();
  const listeners = [];
  const stream = fsImpl.createReadStream(null, { fd: fd, autoClose: false, highWaterMark: 1024 });
  stream.on('data', function (chunk) {
    const frames = decoder.push(chunk);
    for (let i = 0; i < frames.length; i++) {
      for (let j = 0; j < listeners.length; j++) listeners[j](frames[i]);
    }
  });
  stream.on('error', function () { /* the port went away; the caller's timeout reports it */ });

  return {
    write: function (buf) { fsImpl.writeSync(fd, buf); },
    onFrame: function (cb) {
      listeners.push(cb);
      return function () {
        const at = listeners.indexOf(cb);
        if (at >= 0) listeners.splice(at, 1);
      };
    },
    close: function () {
      stream.destroy();
      try { fsImpl.closeSync(fd); } catch (e) { /* already closed */ }
    },
  };
}

// Sends one SetHardware request and resolves with the data of its response.
// The response code is `sub | 0x80`, or opts.expect for the requests the
// modem answers with a generic code (SetRadio answers OK). Rejects on an
// Error response or after opts.timeoutMs. One request at a time: an Error
// frame carries no request id.
function hardwareRequest(modem, sub, data, opts) {
  const o = opts || {};
  const expect = o.expect != null ? o.expect : (sub | 0x80);
  return new Promise(function (resolve, reject) {
    let off = null;
    const timer = setTimeout(function () {
      off();
      reject(new Error('no answer to SetHardware 0x' + sub.toString(16)));
    }, o.timeoutMs || 2000);
    off = modem.onFrame(function (frame) {
      if (frame.type !== kiss.CMD_SET_HARDWARE || frame.data.length < 1) return;
      const code = frame.data[0];
      if (code === expect) {
        clearTimeout(timer); off();
        resolve(frame.data.subarray(1));
      } else if (code === kiss.HW_RESP.ERROR) {
        clearTimeout(timer); off();
        reject(new Error('modem error 0x' + (frame.data[1] || 0).toString(16) + ' for SetHardware 0x' + sub.toString(16)));
      }
    });
    modem.write(kiss.encodeHardware(sub, data));
  });
}

// Pings until the modem answers. The first request after opening the port
// can go unanswered: while no host was reading, the modem's two-slot output
// queue filled up with received packets, and it has no room for the answer
// (kiss_modem_protocol.md, "Host Output Backpressure"). Reading drains the
// queue, so the next ping gets through. Seen on a test radio after five minutes
// without a reader.
async function waitForModem(modem, opts) {
  const o = opts || {};
  const tries = o.tries || 5;
  let last = null;
  for (let i = 0; i < tries; i++) {
    try {
      await hardwareRequest(modem, kiss.HW.PING, null, { timeoutMs: o.timeoutMs || 1000 });
      return i + 1;   // the number of pings it took
    } catch (e) {
      last = e;
    }
  }
  throw new Error('the modem did not answer ' + tries + ' pings (' + (last && last.message) + ')');
}

module.exports = { openModem, hardwareRequest, waitForModem, sttyArgs };
