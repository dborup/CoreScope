/**
 * #1170 M2 — unit tests for the signing side of tests/fake-companion.js (the
 * fake the E2E suites put behind navigator.serial and navigator.bluetooth)
 * against the firmware, and the real public/companion-link.js driven
 * through it. No radio, no network; the fake signs with a TEST Ed25519 key
 * in Node's crypto.
 *
 * The firmware (examples/companion_radio/MyMesh.cpp, v1.4.0 and newer):
 *   CMD_SIGN_START (33) → [19, 0, u32le 8192] and a fresh buffer;
 *   CMD_SIGN_DATA (34) + bytes → [0]; [1, 4] ERR_CODE_BAD_STATE without a
 *     buffer; [1, 3] ERR_CODE_TABLE_FULL past MAX_SIGN_DATA_LEN 8192;
 *   CMD_SIGN_FINISH (35) → [20, 64-byte raw Ed25519 signature over the
 *     concatenated data], buffer freed; [1, 4] without a buffer;
 *   before v1.4.0 an unknown command gets a bare [1].
 *
 *   1. the fake answers those frames byte for byte;
 *   2. companion-link.js over the fake's Web Serial and Web Bluetooth: the
 *      SELF_INFO key, a signature that verifies over exactly the challenge's
 *      ASCII bytes, only commands 1, 33, 34, 35;
 *   3. old firmware: the too-old text over both links;
 *   4. a Bluetooth build on USB is silent; a USB build has no Bluetooth
 *      service; a closed picker is silent.
 *
 * Usage: node test-1170-m2-companion-signin.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const assert = require('assert');
const FakeCompanion = require('./tests/fake-companion');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }

function testKey(b) {
  const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, b)]);
  const priv = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  const pub = crypto.createPublicKey(priv);
  const raw = pub.export({ format: 'der', type: 'spki' }).subarray(12);
  return { priv, pub, pubHex: Buffer.from(raw).toString('hex') };
}
const KEY = testKey(7);
const NODE = '5e' + '3c'.repeat(31);
const CHALLENGE = 'CoreScope-login-v1\nanalyzer.example\n' + 'ab'.repeat(16) + '\n1800000120000';
const realClock = { now: () => Date.now(), setTimeout: (f, ms) => setTimeout(f, ms) };

function fake(o) {
  return FakeCompanion.create(Object.assign({ clock: realClock, nodeKey: NODE, latencyMs: 1, selfKey: KEY.pubHex, selfName: 'Anna T-Echo', signKey: KEY.priv }, o || {}));
}
// ask sends one frame on the fake's transport and resolves with the next
// non-push answer.
function ask(f, frame) {
  return new Promise((resolve) => {
    const off = f.transport.onFrame((r) => { if (r[0] < 0x80) { off(); resolve(Array.from(r)); } });
    f.transport.send(Uint8Array.from(frame));
  });
}
function load(navigator) {
  const ctx = { console, setTimeout, clearTimeout, TextEncoder, TextDecoder, ReadableStream, WritableStream, navigator, isSecureContext: true };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', 'companion-link.js'), 'utf8'), ctx, { filename: 'companion-link.js' });
  return ctx.CompanionLink;
}

console.log('\n=== #1170 M2 fake companion signing (firmware semantics) ===\n');

test('SIGN_START/DATA/FINISH answer as the firmware, with a real Ed25519 signature', async () => {
  const f = fake();
  assert.deepStrictEqual(await ask(f, [34, 1, 2]), [1, 4], 'SIGN_DATA without SIGN_START: ERR_CODE_BAD_STATE');
  assert.deepStrictEqual(await ask(f, [35]), [1, 4], 'SIGN_FINISH without SIGN_START: ERR_CODE_BAD_STATE');
  assert.deepStrictEqual(await ask(f, [33]), [19, 0, 0, 0x20, 0, 0], 'RESP_CODE_SIGN_START [0, u32le 8192]');
  const msg = Buffer.from(CHALLENGE, 'ascii');
  assert.deepStrictEqual(await ask(f, [34, ...msg.subarray(0, 40)]), [0]);
  assert.deepStrictEqual(await ask(f, [34, ...msg.subarray(40)]), [0]);
  const r = await ask(f, [35]);
  assert.strictEqual(r.length, 65);
  assert.strictEqual(r[0], 20, 'RESP_CODE_SIGNATURE');
  assert.ok(crypto.verify(null, msg, KEY.pub, Buffer.from(r.slice(1))), 'raw Ed25519 over the concatenated data');
  assert.deepStrictEqual(Array.from(f.state.signed[0]), Array.from(msg));
  assert.deepStrictEqual(await ask(f, [35]), [1, 4], 'the buffer is freed after SIGN_FINISH');
  assert.deepStrictEqual(await ask(f, [34, 1]), [1, 4]);
});

test('SIGN_START gives a fresh buffer; more than 8192 bytes is ERR_CODE_TABLE_FULL', async () => {
  const f = fake();
  await ask(f, [33]);
  await ask(f, [34, 9, 9, 9]);
  await ask(f, [33]); // a new START drops what was there
  await ask(f, [34, 1]);
  const r = await ask(f, [35]);
  assert.ok(crypto.verify(null, Buffer.from([1]), KEY.pub, Buffer.from(r.slice(1))), 'signed only the data after the last START');
  await ask(f, [33]);
  let total = 0;
  while (total + 170 <= 8192) { assert.deepStrictEqual(await ask(f, [34, ...new Array(170).fill(7)]), [0]); total += 170; }
  assert.deepStrictEqual(await ask(f, [34, ...new Array(8192 - total + 1).fill(7)]), [1, 3], 'one byte past 8192');
  assert.deepStrictEqual(await ask(f, [34, ...new Array(8192 - total).fill(7)]), [0], 'exactly 8192 fits');
  const s = await ask(f, [35]);
  assert.strictEqual(s[0], 20);
  assert.strictEqual(f.state.signed[1].length, 8192);
});

test('old firmware (before v1.4.0): a bare [1] to every sign command; SELF_INFO still works', async () => {
  const f = fake({ signFirmware: 'old' });
  for (const c of [33, 34, 35]) assert.deepStrictEqual(await ask(f, [c, 1]), [1], 'command ' + c);
  const si = await ask(f, [1, 1, 0, 0, 0, 0, 0, 0, 67]);
  assert.strictEqual(si[0], 5);
  assert.strictEqual(Buffer.from(si.slice(4, 36)).toString('hex'), KEY.pubHex);
  // Without a key of its own the fake (the M2b node-login one) does not
  // answer APP_START, as before.
  const bare = FakeCompanion.create({ clock: realClock, nodeKey: NODE, latencyMs: 1 });
  assert.deepStrictEqual(await ask(bare, [1, 1, 0, 0, 0, 0, 0, 0]), [1, 1]);
});

for (const kind of ['serial', 'bluetooth']) {
  test(`companion-link.js over the fake's ${kind}: SELF_INFO, a signature over exactly the challenge, commands 1/33/34/35`, async () => {
    const f = fake();
    const rec = {};
    const C = load(FakeCompanion.browserApis(f, { rec }));
    const link = kind === 'serial' ? C.serial() : C.bluetooth();
    await link.connect();
    const info = await C.selfInfo(link);
    assert.strictEqual(info.pubkey, KEY.pubHex);
    assert.strictEqual(info.name, 'Anna T-Echo');
    const sig = await C.sign(link, new TextEncoder().encode(CHALLENGE));
    assert.ok(crypto.verify(null, Buffer.from(CHALLENGE, 'ascii'), KEY.pub, Buffer.from(sig)));
    assert.strictEqual(Buffer.from(f.state.signed[0]).toString('ascii'), CHALLENGE);
    assert.deepStrictEqual([...new Set(f.state.sent.map((s) => s.code))].sort((a, b) => a - b), [1, 33, 34, 35]);
    await link.close();
    assert.strictEqual(rec.mode, kind);
    if (kind === 'serial') assert.ok(rec.closed && rec.opened.baudRate === 115200);
    else assert.ok(rec.disconnected);
  });

  test(`companion-link.js over the fake's ${kind}: old firmware reads as too old`, async () => {
    const f = fake({ signFirmware: 'old' });
    const C = load(FakeCompanion.browserApis(f, {}));
    const link = kind === 'serial' ? C.serial() : C.bluetooth();
    await link.connect();
    await C.selfInfo(link);
    const e = await C.sign(link, new TextEncoder().encode(CHALLENGE)).then(() => null, (x) => x);
    assert.ok(e && e.signUnsupported && e.deviceError === 0, String(e));
    assert.strictEqual(C.errorText(e, kind), C.TOO_OLD_TEXT);
    await link.close();
  });
}

test('firmware builds: a Bluetooth build on USB is silent, a USB build has no Bluetooth service, a closed picker is silent', async () => {
  let f = fake();
  let C = load(FakeCompanion.browserApis(f, { firmware: 'bluetooth' }));
  let link = C.serial();
  await link.connect();
  const t = await C.selfInfo(link, { timeoutMs: 50 }).then(() => null, (x) => x);
  assert.ok(t && t.timeout, 'no answer on the debug-log port');
  assert.strictEqual(f.state.sent.length, 0, 'nothing reached the companion');
  await link.close();
  f = fake();
  C = load(FakeCompanion.browserApis(f, { firmware: 'usb' }));
  const e = await C.bluetooth().connect().then(() => null, (x) => x);
  assert.ok(e && e.name === 'NotFoundError' && /No Services matching/.test(e.message), String(e));
  assert.match(C.errorText(e, 'bluetooth', { serial: true, bluetooth: true }), /No companion was found/);
  C = load(FakeCompanion.browserApis(fake(), { errors: ['cancel'] }));
  const c = await C.serial().connect().then(() => null, (x) => x);
  assert.strictEqual(C.errorText(c, 'serial', { serial: true, bluetooth: true }), '');
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
