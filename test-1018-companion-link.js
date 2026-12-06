/**
 * #1018 M1b — unit tests for public/companion-link.js (the shared companion
 * transport) and the signed sign-in helpers of public/account.js, in a vm
 * context with a FAKE companion. No radio, no network; the fake signs with a
 * TEST ed25519 key from a fixed seed.
 *
 * The fake answers frames byte for byte as the firmware does
 * (examples/companion_radio/MyMesh.cpp): CMD_APP_START (1) → RESP_CODE_SELF_INFO
 * (5) with the key at [4..36) and the name from [58]; CMD_SIGN_START (33) →
 * RESP_CODE_SIGN_START (19) [0, u32le 8192]; CMD_SIGN_DATA (34) → RESP_CODE_OK
 * (0); CMD_SIGN_FINISH (35) → RESP_CODE_SIGNATURE (20) + 64 bytes; anything
 * else → RESP_CODE_ERR (1) + ERR_CODE_UNSUPPORTED_CMD (1). It also pushes
 * PUSH_CODE_MSG_WAITING (0x83) frames in between, which a reply wait must
 * skip.
 *
 *   1. the USB framing: '<' u16le len payload out, '>' u16le len payload in
 *      (src/helpers/ArduinoSerialInterface.cpp:24-73), split and merged
 *      chunks, noise before a header, an oversize frame dropped;
 *   2. Web Serial: one interface (connect, send, onFrame, close); SELF_INFO
 *      and a signature that verifies with the test key over the exact bytes;
 *   3. Web Bluetooth (Nordic UART 6e400001/2/3): one frame per write and per
 *      notification, no header; the same SELF_INFO and signature;
 *   4. long data is sent in SIGN_DATA chunks; push frames are skipped; a
 *      device error, a silent device and an old firmware are reported;
 *   5. feature detection and the fallback text (Chrome, Edge, Brave only);
 *   6. account.js: the signed sign-in's error texts and challenge check;
 *   7. #1170 M2: the exact SIGN_START/SIGN_DATA/SIGN_FINISH frames; firmware
 *      before v1.4.0 (a bare [1]) and firmware without the commands ([1, 1])
 *      both read as too old to sign; one 401 text that names the code.
 *
 * Usage: node test-1018-companion-link.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const assert = require('assert');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }

// A TEST key: ed25519 from a fixed 32-byte seed (PKCS#8 prefix + seed).
function testKey(b) {
  const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, b)]);
  const priv = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  const pub = crypto.createPublicKey(priv).export({ format: 'der', type: 'spki' }).subarray(12);
  return { priv, pub: Buffer.from(pub), pubHex: Buffer.from(pub).toString('hex') };
}
const KEY = testKey(7);

// fakeCompanion answers command frames; reply(frame) sends one frame back.
function fakeCompanion(o) {
  o = o || {};
  const dev = { frames: [], signData: null, silent: false };
  dev.handle = function (f, reply) {
    f = Uint8Array.from(f);
    dev.frames.push(Array.from(f));
    if (dev.silent) return;
    if (o.pushes !== false) reply([0x83]); // PUSH_CODE_MSG_WAITING first
    const cmd = f[0];
    if (cmd === 1 && f.length >= 8) {
      const name = Buffer.from(o.name || 'Anna T-Echo', 'utf8');
      const out = Buffer.alloc(58 + name.length);
      out[0] = 5; out[1] = 1; out[2] = 22; out[3] = 22;
      KEY.pub.copy(out, 4);
      out.writeInt32LE(55676100, 36); out.writeInt32LE(12568300, 40);
      name.copy(out, 58);
      return reply(out);
    }
    if (cmd === 33 && !o.oldFirmware) { dev.signData = []; return reply([19, 0, 0, 0x20, 0, 0]); }
    if (cmd === 34 && f.length > 1 && !o.oldFirmware) {
      if (!dev.signData) return reply([1, 4]);
      dev.signData.push(...f.subarray(1));
      return reply([0]);
    }
    if (cmd === 35 && !o.oldFirmware) {
      if (!dev.signData) return reply([1, 4]);
      const sig = crypto.sign(null, Buffer.from(dev.signData), KEY.priv);
      dev.signed = Buffer.from(dev.signData);
      dev.signData = null;
      return reply(Buffer.concat([Buffer.from([20]), sig]));
    }
    // Before v1.4.0 an unknown command got a bare RESP_CODE_ERR.
    reply(o.oldFirmware === 'bare' ? [1] : [1, 1]); // else ERR_CODE_UNSUPPORTED_CMD
  };
  return dev;
}

// Firmware's receive side for '<' frames (ArduinoSerialInterface::checkRecvFrame),
// written independently of the module.
function fwSerialReader(onFrame) {
  let st = 0, len = 0, buf = [];
  return (bytes) => {
    for (const c of bytes) {
      if (st === 0) { if (c === 0x3c) st = 1; }
      else if (st === 1) { len = c; st = 2; }
      else if (st === 2) { len |= c << 8; buf = []; st = len > 0 ? 3 : 0; }
      else { buf.push(c); if (buf.length >= len) { st = 0; onFrame(buf); } }
    }
  };
}
function fwSerialFrame(payload) {
  const p = Buffer.from(payload);
  return Buffer.concat([Buffer.from([0x3e, p.length & 0xff, p.length >> 8]), p]);
}

// fakeSerial is navigator.serial with one port wired to dev. Replies are
// cut into awkward chunks (chunker) to exercise the decoder.
function fakeSerial(dev, chunker) {
  const rec = { opened: null, closed: false, cancelled: false, written: [] };
  let controller;
  const readable = new ReadableStream({ start(c) { controller = c; }, cancel() { rec.cancelled = true; } });
  const reader = fwSerialReader((f) => dev.handle(f, (out) => {
    const bytes = fwSerialFrame(out);
    for (const part of (chunker || ((b) => [b]))(bytes)) controller.enqueue(new Uint8Array(part));
  }));
  const writable = new WritableStream({ write(chunk) { rec.written.push(Array.from(chunk)); reader(chunk); } });
  const port = {
    open(opts) { rec.opened = opts; return Promise.resolve(); },
    close() { rec.closed = true; return Promise.resolve(); },
    readable, writable,
  };
  return { rec, api: { requestPort: () => Promise.resolve(port) }, controller: () => controller };
}

// fakeBluetooth is navigator.bluetooth with one Nordic UART device.
function fakeBluetooth(dev) {
  const rec = { filters: null, writes: [], notifying: false, disconnected: false };
  let listener = null;
  const tx = {
    startNotifications() { rec.notifying = true; return Promise.resolve(tx); },
    addEventListener(t, fn) { if (t === 'characteristicvaluechanged') listener = fn; },
    removeEventListener() { listener = null; },
  };
  const rx = {
    writeValueWithResponse(v) {
      const f = Array.from(new Uint8Array(v.buffer || v, v.byteOffset || 0, v.byteLength));
      rec.writes.push(f);
      // One notification per reply frame, as SerialBLEInterface does.
      setTimeout(() => dev.handle(f, (out) => {
        const b = Uint8Array.from(out);
        if (listener) listener({ target: { value: new DataView(b.buffer) } });
      }), 0);
      return Promise.resolve();
    },
  };
  const uuids = {};
  const service = { getCharacteristic(u) { uuids[u] = true; return Promise.resolve(u.endsWith('0002-b5a3-f393-e0a9-e50e24dcca9e') ? rx : tx); } };
  const device = {
    name: 'MeshCore-Anna',
    gatt: {
      connected: false,
      connect() { this.connected = true; return Promise.resolve({ getPrimaryService(u) { rec.service = u; return Promise.resolve(service); } }); },
      disconnect() { this.connected = false; rec.disconnected = true; },
    },
    addEventListener() {},
  };
  return { rec, uuids, api: { requestDevice(o) { rec.filters = o; return Promise.resolve(device); } } };
}

function load(env) {
  const ctx = {
    console, setTimeout, clearTimeout, TextEncoder, TextDecoder, ReadableStream, WritableStream,
    navigator: env && env.navigator, isSecureContext: env && env.isSecureContext !== undefined ? env.isSecureContext : true,
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} }, localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const f of (env && env.files) || ['companion-link.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), ctx, { filename: f });
  }
  return ctx;
}
const arr = (v) => Array.from(v);
const verify = (msg, sig) => crypto.verify(null, Buffer.from(msg), crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), KEY.pub]), format: 'der', type: 'spki' }), Buffer.from(sig));

const CHALLENGE = 'CoreScope-login-v1\nanalyzer.example\n' + 'ab'.repeat(16) + '\n1800000120000';

console.log('\n=== #1018 M1b companion transport ===\n');

test('USB framing: encode, and decode split, merged, noisy and oversize input', () => {
  const C = load().CompanionLink;
  assert.deepStrictEqual(arr(C.encodeSerialFrame([1, 2, 3])), [0x3c, 3, 0, 1, 2, 3]);
  const big = new Array(176).fill(9);
  assert.deepStrictEqual(arr(C.encodeSerialFrame(big)).slice(0, 3), [0x3c, 176, 0]);
  assert.throws(() => C.encodeSerialFrame([]), /frame/);
  assert.throws(() => C.encodeSerialFrame(new Array(177).fill(0)), /frame/);
  const got = [];
  const d = C.serialDecoder((f) => got.push(arr(f)));
  const a = fwSerialFrame([5, 1, 2]), b = fwSerialFrame([0]);
  d.push(Uint8Array.from([0x00, 0x3c, 0x11])); // noise, and a '<' (our own direction) is not a header
  for (const byte of a) d.push(Uint8Array.from([byte])); // one byte at a time
  d.push(Uint8Array.from(Buffer.concat([b, b]))); // two frames in one chunk
  d.push(Uint8Array.from([0x3e, 0, 0])); // a zero-length header is skipped
  const over = Buffer.concat([Buffer.from([0x3e, 200, 0]), Buffer.alloc(200, 7)]);
  d.push(Uint8Array.from(Buffer.concat([over, fwSerialFrame([20, 1])]))); // oversize dropped, next one kept
  assert.deepStrictEqual(got, [[5, 1, 2], [0], [0], [20, 1]]);
});

test('Web Serial: connect at 115200, SELF_INFO, a signature over the exact bytes, close', async () => {
  const dev = fakeCompanion();
  // Every reply arrives in 1- and 2-byte pieces.
  const s = fakeSerial(dev, (b) => { const out = []; for (let i = 0, n = 1; i < b.length; i += n, n = 3 - n) out.push(b.subarray(i, i + n)); return out; });
  const ctx = load({ navigator: { serial: s.api } });
  const C = ctx.CompanionLink;
  const link = C.serial();
  assert.strictEqual(link.kind, 'serial');
  for (const m of ['connect', 'send', 'onFrame', 'close']) assert.strictEqual(typeof link[m], 'function', m);
  await link.connect();
  assert.strictEqual(s.rec.opened.baudRate, 115200);
  const info = await C.selfInfo(link);
  assert.strictEqual(info.pubkey, KEY.pubHex);
  assert.strictEqual(info.name, 'Anna T-Echo');
  // CMD_APP_START: [1, app version, 6 reserved, app name] (MyMesh.cpp:1043-1046).
  const appStart = s.rec.written[0];
  assert.deepStrictEqual(appStart.slice(0, 3), [0x3c, appStart.length - 3, 0]);
  assert.strictEqual(appStart[3], 1);
  assert.ok(appStart.length - 3 >= 8, 'APP_START needs at least 8 bytes');
  const sig = await C.sign(link, new TextEncoder().encode(CHALLENGE));
  assert.strictEqual(sig.length, 64);
  assert.strictEqual(Buffer.from(dev.signed).toString('utf8'), CHALLENGE, 'the companion signed exactly the challenge');
  assert.ok(verify(CHALLENGE, sig), 'the signature verifies with the test key');
  assert.deepStrictEqual(dev.frames.map((f) => f[0]), [1, 33, 34, 35]);
  await link.close();
  assert.ok(s.rec.closed && s.rec.cancelled, 'close cancels the reader and closes the port');
});

test('Web Bluetooth: Nordic UART, one frame per write and notification, same results', async () => {
  const dev = fakeCompanion({ name: 'Bo 🛰' });
  const b = fakeBluetooth(dev);
  const C = load({ navigator: { bluetooth: b.api } }).CompanionLink;
  const link = C.bluetooth();
  assert.strictEqual(link.kind, 'bluetooth');
  await link.connect();
  assert.deepStrictEqual(JSON.parse(JSON.stringify(b.rec.filters)), { filters: [{ services: ['6e400001-b5a3-f393-e0a9-e50e24dcca9e'] }] });
  assert.ok(b.rec.notifying, 'notifications on the TX characteristic');
  assert.ok(b.uuids['6e400002-b5a3-f393-e0a9-e50e24dcca9e'] && b.uuids['6e400003-b5a3-f393-e0a9-e50e24dcca9e']);
  const info = await C.selfInfo(link);
  assert.strictEqual(info.pubkey, KEY.pubHex);
  assert.strictEqual(info.name, 'Bo 🛰', 'UTF-8 name');
  assert.strictEqual(b.rec.writes[0][0], 1, 'no serial header over BLE');
  const sig = await C.sign(link, new TextEncoder().encode(CHALLENGE));
  assert.ok(verify(CHALLENGE, sig));
  assert.throws(() => link.send(new Uint8Array(177)), /frame/);
  await link.close();
  assert.ok(b.rec.disconnected);
});

test('long data goes in SIGN_DATA chunks that fit one frame', async () => {
  const dev = fakeCompanion({ pushes: false });
  const s = fakeSerial(dev);
  const C = load({ navigator: { serial: s.api } }).CompanionLink;
  const link = C.serial();
  await link.connect();
  const data = new Uint8Array(300).map((_, i) => i & 0xff);
  const sig = await C.sign(link, data);
  assert.ok(verify(Buffer.from(data), sig));
  const chunks = dev.frames.filter((f) => f[0] === 34).map((f) => f.length - 1);
  assert.ok(chunks.length >= 3 && chunks.every((n) => n > 0 && n <= C.SIGN_CHUNK && n + 1 <= C.MAX_FRAME), 'chunks ' + chunks);
  assert.strictEqual(chunks.reduce((a, n) => a + n, 0), 300);
  await assert.rejects(C.sign(link, new Uint8Array(0)), /nothing to sign/);
});

test('a device error, a silent device and an old firmware are reported', async () => {
  const old = fakeCompanion({ oldFirmware: true });
  const s = fakeSerial(old);
  const C = load({ navigator: { serial: s.api } }).CompanionLink;
  const link = C.serial();
  await link.connect();
  const e = await C.sign(link, new Uint8Array([1])).then(() => null, (x) => x);
  assert.ok(e && e.deviceError === 1 && e.signUnsupported, 'ERR_CODE_UNSUPPORTED_CMD surfaces: ' + e);
  assert.strictEqual(C.errorText(e), C.TOO_OLD_TEXT);
  old.silent = true;
  const t = await C.selfInfo(link, { timeoutMs: 30 }).then(() => null, (x) => x);
  assert.ok(t && t.timeout, 'a silent companion times out');
  assert.match(C.errorText(t), /did not answer/);
  // The link still works after a timeout.
  old.silent = false;
  const info = await C.selfInfo(link);
  assert.strictEqual(info.pubkey, KEY.pubHex);
  // One wait at a time: a second request while one is open is refused.
  old.silent = true;
  const first = C.selfInfo(link, { timeoutMs: 40 }).catch(() => {});
  await assert.rejects(C.selfInfo(link), /busy/);
  await first;
});

test('#1170 M2: the sign frames, byte for byte', () => {
  const C = load().CompanionLink;
  const data = new Uint8Array(250).map((_, i) => (i * 7) & 0xff);
  const fr = Array.from(C.signFrames(data), arr);
  assert.deepStrictEqual(fr[0], [33], 'CMD_SIGN_START alone');
  assert.deepStrictEqual(fr[fr.length - 1], [35], 'CMD_SIGN_FINISH alone');
  const mid = fr.slice(1, -1);
  assert.deepStrictEqual(mid.map((f) => f.length), [121, 121, 11], 'SIGN_DATA in 120-byte chunks');
  assert.ok(mid.every((f) => f[0] === 34 && f.length <= C.MAX_FRAME));
  assert.deepStrictEqual([].concat(...mid.map((f) => f.slice(1))), arr(data), 'the chunks are the data, in order');
  assert.strictEqual(C.SIGN_CHUNK, 120);
  const one = Array.from(C.signFrames(new TextEncoder().encode("ab")), arr);
  assert.deepStrictEqual(one, [[33], [34, 97, 98], [35]]);
});

test('#1170 M2: firmware before v1.4.0 ([1]) and without the commands ([1, 1]) read as too old', async () => {
  for (const mode of ['bare', 'unsupported']) {
    const dev = fakeCompanion({ oldFirmware: mode });
    const s = fakeSerial(dev);
    const C = load({ navigator: { serial: s.api } }).CompanionLink;
    const link = C.serial();
    await link.connect();
    const e = await C.sign(link, new TextEncoder().encode(CHALLENGE)).then(() => null, (x) => x);
    assert.ok(e && e.signUnsupported, mode + ': ' + e);
    assert.strictEqual(e.deviceError, mode === 'bare' ? 0 : 1);
    assert.strictEqual(C.errorText(e, 'serial', { serial: true, bluetooth: true }), C.TOO_OLD_TEXT, mode);
    assert.match(C.TOO_OLD_TEXT, /too old to sign/);
    assert.match(C.TOO_OLD_TEXT, /v1\.4\.0/);
    assert.deepStrictEqual(dev.frames.map((f) => f[0]), [33], 'nothing after the refused SIGN_START');
    // A bare [1] to any other command is still a plain refusal.
    assert.match(C.errorText({ deviceError: 0 }), /refused/);
    // The account page's text is the same.
    const A = load({ navigator: { serial: s.api }, files: ['companion-link.js', 'account.js'] }).Account;
    assert.strictEqual(A.signedError(e, 'serial'), C.TOO_OLD_TEXT);
  }
});

test('#1170 M2: the sign-in challenge is checked before the companion signs it', () => {
  const A = load({ files: ['companion-link.js', 'account.js'] }).Account;
  const id = 'c0'.repeat(16);
  assert.ok(A.loginChallengeOk({ challengeId: id, challenge: CHALLENGE }, 'analyzer.example'));
  assert.ok(A.loginChallengeOk({ challengeId: id, challenge: 'CoreScope-login-v1\nlocalhost:13711\n' + 'f'.repeat(32) + '\n' + Date.now() }, 'localhost:13711'));
  for (const bad of [
    null, {}, { challengeId: id }, { challenge: CHALLENGE },
    { challengeId: id.toUpperCase(), challenge: CHALLENGE },
    { challengeId: id, challenge: 'MVLOGIN1\n' + KEY.pubHex + '\n' + id + '\n1' },
    { challengeId: id, challenge: 'CoreScope-addid-v1\nh\n' + KEY.pubHex + '\n' + id + '\n1' },
    { challengeId: id, challenge: CHALLENGE + '\n' },
    { challengeId: id, challenge: CHALLENGE.replace('analyzer.example', 'h\u00f8st') },
    { challengeId: id, challenge: 'CoreScope-login-v1\n\n' + id + '\n1' },
  ]) assert.ok(!A.loginChallengeOk(bad, 'analyzer.example'), JSON.stringify(bad));
});

test('#1172 F7: a challenge is signed only when its host line is this page\'s host', () => {
  const A = load({ files: ['companion-link.js', 'account.js'] }).Account;
  const id = 'c0'.repeat(16);
  const c = { challengeId: id, challenge: CHALLENGE };
  assert.ok(A.loginChallengeOk(c, 'Analyzer.Example'), 'location.host compares lower-cased');
  for (const host of ['evil.example', 'analyzer.example:8443', 'www.analyzer.example', '', undefined, null])
    assert.ok(!A.loginChallengeOk(c, host), 'sign-in, page host ' + host);
  // The add path: prefix, host and the companion's own key.
  const add = { challengeId: id, challenge: 'CoreScope-addid-v1\nanalyzer.example\n' + KEY.pubHex + '\n' + 'ab'.repeat(16) + '\n1800000120000' };
  assert.ok(A.addChallengeOk(add, 'analyzer.example', KEY.pubHex));
  assert.ok(A.addChallengeOk(add, 'analyzer.example', KEY.pubHex.toUpperCase()));
  assert.ok(!A.addChallengeOk(add, 'evil.example', KEY.pubHex), 'add: another host');
  assert.ok(!A.addChallengeOk(add, '', KEY.pubHex), 'add: no page host');
  assert.ok(!A.addChallengeOk(add, 'analyzer.example', 'ab'.repeat(32)), 'add: another companion\'s key');
  assert.ok(!A.addChallengeOk(c, 'analyzer.example', KEY.pubHex), 'add: a sign-in challenge');
  assert.ok(!A.loginChallengeOk(add, 'analyzer.example'), 'sign-in: an add challenge');
  assert.ok(!A.addChallengeOk({ challengeId: id, challenge: add.challenge + '\n' }, 'analyzer.example', KEY.pubHex));
  assert.ok(!A.addChallengeOk(null, 'analyzer.example', KEY.pubHex));
  // The refusal: another host gets its own text, any other shape the old one.
  const other = A.refuseChallenge(c, 'evil.example', 'CoreScope-login-v1');
  assert.ok(other.badChallenge && other.otherHost);
  assert.match(A.challengeError(other), /another address than this page/);
  assert.match(A.signedError(other, 'serial'), /signed nothing/);
  const otherAdd = A.refuseChallenge(add, 'evil.example', 'CoreScope-addid-v1');
  assert.ok(otherAdd.otherHost);
  const shape = A.refuseChallenge({ challengeId: id, challenge: 'MVLOGIN1\nx' }, 'analyzer.example', 'CoreScope-login-v1');
  assert.ok(shape.badChallenge && !shape.otherHost);
  assert.match(A.challengeError(shape), /does not sign/);
  assert.strictEqual(A.challengeError(new Error('x')), '');
  assert.strictEqual(A.challengeError(null), '');
});

test('feature detection and the fallback text', () => {
  const nav = { serial: { requestPort() {} }, bluetooth: { requestDevice() {} } };
  let C = load({ navigator: nav }).CompanionLink;
  assert.deepStrictEqual(JSON.parse(JSON.stringify(C.support())), { serial: true, bluetooth: true, any: true });
  C = load({ navigator: nav, isSecureContext: false }).CompanionLink;
  assert.strictEqual(C.support().any, false, 'needs a secure context');
  C = load({ navigator: { userAgent: 'Safari' } }).CompanionLink;
  const s = C.support();
  assert.ok(!s.serial && !s.bluetooth && !s.any);
  assert.match(C.UNSUPPORTED_TEXT, /Chrome, Edge or Brave/);
  assert.match(C.UNSUPPORTED_TEXT, /Safari, Firefox and on iPhone/);
  C = load({ navigator: { bluetooth: { requestDevice() {} } } }).CompanionLink;
  assert.deepStrictEqual(JSON.parse(JSON.stringify(C.support())), { serial: false, bluetooth: true, any: true });
  // The error texts: a closed picker is not an error; Brave's switch; a dropped link.
  assert.strictEqual(C.errorText({ name: 'NotFoundError', message: 'User cancelled the requestDevice() chooser.' }), '');
  assert.match(C.errorText({ message: 'Web Bluetooth API globally disabled.' }), /brave:\/\/flags/);
  assert.match(C.errorText({ name: 'NetworkError', message: 'GATT Server is disconnected.' }), /connection/);
  assert.match(C.errorText({ name: 'NetworkError', message: 'Failed to open serial port.' }), /MeshCore app/);
});

// Most companion builds have either Bluetooth or USB (firmware
// examples/companion_radio/main.cpp): a USB link that gets no answer names
// Bluetooth, but only when this browser offers the Bluetooth button.
test('errorText names Bluetooth when a USB companion is silent, only if Bluetooth is offered', () => {
  const C = load({ navigator: {} }).CompanionLink;
  const BT_HINT = 'Does your companion run Bluetooth firmware? Then use Bluetooth.';
  const BOTH = { serial: true, bluetooth: true };
  const USB_ONLY = { serial: true, bluetooth: false };
  const timeout = { message: 'the companion did not answer', timeout: true };
  const noService = { name: 'NotFoundError', message: 'No Services matching UUID 6e400001-b5a3-f393-e0a9-e50e24dcca9e found in Device.' };
  const cancelBt = { name: 'NotFoundError', message: 'User cancelled the requestDevice() chooser.' };
  const cancelSerial = { name: 'NotFoundError', message: 'No port selected by the user.' };
  const busy = { name: 'NetworkError', message: 'Failed to open serial port.' };
  const brave = { message: 'Web Bluetooth API globally disabled.' };
  // A serial link that gets no answer: a Bluetooth build only logs on USB.
  let t = C.errorText(timeout, 'serial', BOTH);
  assert.strictEqual(t, 'Your companion did not answer. Close the MeshCore app on your phone (a companion talks to one app at a time) and try again. ' + BT_HINT);
  // No Bluetooth button (no Web Bluetooth): no hint naming it.
  assert.ok(!/firmware\?/.test(C.errorText(timeout, 'serial', USB_ONLY)), 'no Bluetooth button, no Bluetooth hint');
  // The default is what support() finds: here, nothing.
  assert.ok(!/firmware\?/.test(C.errorText(timeout, 'serial')), 'support() without Web Bluetooth: no hint');
  const withBt = load({ navigator: { bluetooth: { requestDevice() {} } } }).CompanionLink;
  assert.ok(withBt.errorText(timeout, 'serial').endsWith(' ' + BT_HINT), 'support() with Web Bluetooth: the hint');
  // A Bluetooth link never names USB: the companion answered the picker, so
  // it has Bluetooth firmware, and a USB build never shows up in the list.
  t = C.errorText(timeout, 'bluetooth', BOTH);
  assert.strictEqual(t, 'Your companion did not answer. Close the MeshCore app on your phone (a companion talks to one app at a time) and try again.');
  assert.strictEqual(C.errorText(noService, 'bluetooth', BOTH), 'No companion was found. Turn on its Bluetooth, keep it close, and try again.');
  // A closed picker stays silent, whatever the link.
  assert.strictEqual(C.errorText(cancelBt, 'bluetooth', BOTH), '');
  assert.strictEqual(C.errorText(cancelSerial, 'serial', BOTH), '');
  assert.strictEqual(C.errorText({ name: 'NotFoundError', message: '' }, 'serial', BOTH), '');
  // Without a kind (an older caller) or on other failures: no hint.
  assert.strictEqual(C.errorText(timeout, undefined, BOTH), 'Your companion did not answer. Close the MeshCore app on your phone (a companion talks to one app at a time) and try again.');
  assert.strictEqual(C.errorText(busy, 'serial', BOTH), 'The USB port is busy. Close the MeshCore app or other tools using it, and try again.');
  assert.strictEqual(C.errorText(brave, 'serial', BOTH), 'Bluetooth is switched off in Brave. Turn on brave://flags/#brave-web-bluetooth-api, or use USB or the code below.');
  assert.strictEqual(C.errorText(brave, 'bluetooth', BOTH), 'Bluetooth is switched off in Brave. Turn on brave://flags/#brave-web-bluetooth-api, or use USB or the code below.');
  for (const [e, k] of [[noService, 'serial'], [{ deviceError: 2 }, 'serial'], [{ deviceError: 1 }, 'serial'],
    [{ name: 'NetworkError', message: 'GATT Server is disconnected.' }, 'bluetooth'], [{ name: 'SecurityError' }, 'serial'], [{}, 'serial'], [timeout, 'wifi']]) {
    assert.ok(!/firmware\?/.test(C.errorText(e, k, BOTH)), 'no hint on ' + JSON.stringify(e) + ' ' + k);
  }
});

test('account.js: the firmware line names only the offered buttons', () => {
  const A = load({ files: ['companion-link.js', 'account.js'] }).Account;
  const both = A.firmwareNote({ serial: true, bluetooth: true, any: true });
  assert.ok(/^Most companion builds have either Bluetooth or USB: Bluetooth firmware → Bluetooth, USB firmware → USB\./.test(both), both);
  assert.ok(/empty Bluetooth list/.test(both) && /then use USB\.$/.test(both), both);
  const bt = A.firmwareNote({ serial: false, bluetooth: true, any: true });
  assert.ok(/empty Bluetooth list/.test(bt) && /use the code below\.$/.test(bt) && !/→ USB|use USB/.test(bt), 'Android Chrome: no USB button, no USB advice: ' + bt);
  const usb = A.firmwareNote({ serial: true, bluetooth: false, any: true });
  assert.ok(/^USB needs USB firmware/.test(usb) && !/→ Bluetooth|use Bluetooth|Bluetooth list/.test(usb), 'no Bluetooth button, no Bluetooth advice: ' + usb);
  for (const t of [both, bt, usb]) assert.ok(!/never both/.test(t) && /most companion builds have either Bluetooth or USB/i.test(t), t);
});

test('account.js: the signed sign-in errors', () => {
  const ctx = load({ files: ['companion-link.js', 'account.js'] });
  const A = ctx.Account;
  assert.match(A.statusLine({ status: 'proven' }).text, /observer/, 'the code flow is unchanged');
  // #1170 M2: one 401 for every refusal, so the text covers a companion on
  // no account as well as a bad signature.
  const t401 = A.signedError({ status: 401, message: 'not accepted' });
  assert.strictEqual(t401, A.NOT_ACCEPTED_TEXT);
  assert.match(t401, /signature was not accepted/);
  assert.ok(t401.includes('Prove it once with the code in the name'), t401);
  assert.match(A.signedError({ status: 404 }), /switched off/);
  assert.match(A.signedError({ badChallenge: true }), /Reload/);
  assert.match(A.signedError({ status: 429 }), /Too many/);
  assert.strictEqual(A.signedError({ name: 'NotFoundError' }), '');
  assert.match(A.signedError({ timeout: true }), /did not answer/);
});

test('index.html loads companion-link.js before account.js, with the cache buster', () => {
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  const a = html.indexOf('src="companion-link.js?v=__BUST__"'), b = html.indexOf('src="account.js?v=__BUST__"');
  assert.ok(a > 0 && b > a, 'companion-link.js at ' + a + ', account.js at ' + b);
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
