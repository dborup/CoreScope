'use strict';
/* A fake companion that signs, for the add-a-companion E2E suite (#1129,
 * test-1129-companions-e2e.js): the Web Serial and Web Bluetooth stand-ins
 * it installs in the page, and the TEST keys they sign with. It drives the
 * real public/companion-link.js. (The sign-in suite, #1170 M2, uses the
 * firmware-exact tests/fake-companion.js instead.) */
const crypto = require('crypto');

// TEST keys from fixed seeds (PKCS#8 prefix + seed); never a real node's.
function testKey(b) {
  const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, b)]);
  const priv = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  const spki = crypto.createPublicKey(priv).export({ format: 'der', type: 'spki' });
  return { priv, pubKey: crypto.createPublicKey(priv), pubHex: Buffer.from(spki.subarray(12)).toString('hex') };
}
// installFake runs in the page before any app script: it replaces Web
// Serial and Web Bluetooth with one fake companion. opts: {pubkey, name,
// serial, bluetooth, firmware}. firmware 'bluetooth' is a Bluetooth build
// (its USB port opens but never answers: only a debug log), 'usb' a USB
// build (no MeshCore Bluetooth service), 'cancel' an owner who closes the
// Bluetooth picker, 'old' a companion firmware before v1.4.0 (a bare [1]
// to every sign command, #1170 M2). window.__fakeSign(hex) is exposed by
// the test.
function installFake(opts) {
  const rec = window.__fakeRec = { sent: [], opened: null, closed: false, disconnected: false, mode: '' };
  const hexOf = (b) => Array.from(b, (x) => (x < 16 ? '0' : '') + x.toString(16)).join('');
  let signBuf = null;
  // handle answers one command frame; reply(bytes) sends one frame back.
  async function handle(f, reply) {
    rec.sent.push(Array.from(f));
    if (opts.firmware === 'bluetooth' && rec.mode === 'serial') return;
    reply([0x83]); // PUSH_CODE_MSG_WAITING: a push the reply wait must skip
    if (f[0] === 1 && f.length >= 8) {
      const name = new TextEncoder().encode(opts.name);
      const out = new Uint8Array(58 + name.length);
      out[0] = 5; out[1] = 1;
      for (let i = 0; i < 32; i++) out[4 + i] = parseInt(opts.pubkey.substr(i * 2, 2), 16);
      out.set(name, 58);
      return reply(out);
    }
    if (opts.firmware === 'old' && f[0] >= 33 && f[0] <= 35) return reply([1]);
    if (f[0] === 33) { signBuf = []; return reply([19, 0, 0, 0x20, 0, 0]); }
    if (f[0] === 34) { signBuf.push(...f.slice(1)); return reply([0]); }
    if (f[0] === 35) {
      const sig = await window.__fakeSign(hexOf(signBuf));
      const out = new Uint8Array(65);
      out[0] = 20;
      for (let i = 0; i < 64; i++) out[1 + i] = parseInt(sig.substr(i * 2, 2), 16);
      return reply(out);
    }
    return reply([1, 1]);
  }
  const serialApi = {
    requestPort() {
      rec.mode = 'serial';
      let ctrl;
      let st = 0, len = 0, buf = [];
      const readable = new ReadableStream({ start(c) { ctrl = c; } });
      const reply = (out) => {
        const b = Uint8Array.from(out);
        const fr = new Uint8Array(3 + b.length);
        fr[0] = 0x3e; fr[1] = b.length & 0xff; fr[2] = b.length >> 8; fr.set(b, 3);
        // Cut every reply in two, as a USB read may.
        ctrl.enqueue(fr.slice(0, 2)); ctrl.enqueue(fr.slice(2));
      };
      const writable = new WritableStream({
        write(chunk) {
          for (const c of chunk) {
            if (st === 0) { if (c === 0x3c) st = 1; }
            else if (st === 1) { len = c; st = 2; }
            else if (st === 2) { len |= c << 8; buf = []; st = len ? 3 : 0; }
            else { buf.push(c); if (buf.length >= len) { st = 0; handle(Uint8Array.from(buf), reply); } }
          }
        },
      });
      return Promise.resolve({
        readable, writable,
        open(o) { rec.opened = o; return Promise.resolve(); },
        close() { rec.closed = true; return Promise.resolve(); },
      });
    },
  };
  const btApi = {
    requestDevice(o) {
      rec.mode = 'bluetooth';
      rec.filters = o;
      if (opts.firmware === 'cancel') return Promise.reject(new DOMException('User cancelled the requestDevice() chooser.', 'NotFoundError'));
      let listener = null;
      const tx = {
        startNotifications() { return Promise.resolve(tx); },
        addEventListener(t, fn) { listener = fn; },
        removeEventListener() { listener = null; },
      };
      const reply = (out) => { const b = Uint8Array.from(out); if (listener) listener({ target: { value: new DataView(b.buffer) } }); };
      const rx = { writeValueWithResponse(v) { const f = new Uint8Array(v); setTimeout(() => handle(f, reply), 0); return Promise.resolve(); } };
      const svc = { getCharacteristic(u) { return Promise.resolve(/0002-/.test(u) ? rx : tx); } };
      const device = {
        gatt: {
          connected: false,
          connect() {
            this.connected = true;
            return Promise.resolve({ getPrimaryService() {
              return opts.firmware === 'usb' ? Promise.reject(new DOMException('No Services matching UUID 6e400001-b5a3-f393-e0a9-e50e24dcca9e found in Device.', 'NotFoundError')) : Promise.resolve(svc);
            } });
          },
          disconnect() { this.connected = false; rec.disconnected = true; },
        },
        addEventListener() {},
      };
      return Promise.resolve(device);
    },
  };
  Object.defineProperty(navigator, 'serial', { configurable: true, get: () => (opts.serial ? serialApi : undefined) });
  Object.defineProperty(navigator, 'bluetooth', { configurable: true, get: () => (opts.bluetooth ? btApi : undefined) });
}

module.exports = { testKey, installFake };
