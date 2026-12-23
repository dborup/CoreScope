/* test-gateway-proto-crypto.js — unit tests for tools/gateway-proto (crypto
 * step): mc-crypto.js, datagram.js and the cross-check tool's logic.
 *
 * The expected values come from the firmware, not from this code:
 *   - key pairs, shared secret and signature: the firmware's lib/ed25519
 *     compiled natively (ed25519_create_keypair, ed25519_key_exchange,
 *     ed25519_sign) for two fixed test seeds;
 *   - encryptThenMAC: a Heltec board running the KISS modem firmware
 *     (SetHardware EncryptData), for a fixed test key.
 * The seeds and the key are test values, not anyone's keys.
 */
'use strict';
const kiss = require('./tools/gateway-proto/kiss');
const { createMeshCrypto, edwardsYToMontgomeryU, clampScalar, zeroPad } = require('./tools/gateway-proto/mc-crypto');
const provider = require('./tools/gateway-proto/node-provider');
const dg = require('./tools/gateway-proto/datagram');
const crosscheck = require('./tools/gateway-proto/crosscheck');
const packet = require('./tools/gateway-proto/packet');
const gl = require('./tools/gateway-proto/guest-login');
const al = require('./tools/gateway-proto/admin-login');
const con = require('./tools/gateway-proto/console');
const { readHidden } = require('./tools/gateway-proto/prompt');
const { EventEmitter } = require('events');
const { concat, toHex, fromHex, equal, u32le, readU32le, utf8 } = require('./tools/gateway-proto/bytes');

let passed = 0;
let failed = 0;
function assert(cond, msg) {
  if (cond) { passed++; console.log('  ✓ ' + msg); }
  else { failed++; console.error('  ✗ ' + msg); }
}
function eq(actual, expected, msg) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  assert(ok, msg + (ok ? '' : ' (got ' + JSON.stringify(actual) + ', want ' + JSON.stringify(expected) + ')'));
}
function throws(fn) { try { fn(); return false; } catch (e) { return true; } }
async function rejects(promise) { try { await promise; return false; } catch (e) { return true; } }

// From the firmware's lib/ed25519.
const FW = {
  seedA: '0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20',
  pubA: '79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad049664',
  prvA: '70788f1a0cea001a2631dae5d05dbd062008d5b30f50b9e29beb2a7822289044573dfc9b6ffeb1c786a16349e70f9836876a743c31c0a7a2a70727a852eec372',
  seedB: 'a0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebf',
  pubB: '4fd099ccd47d7893dfe9ec24414ecb0d9b5420232aad30d91c465be33cbe65c4',
  prvB: '285041945c4da58554a87da7f52fd15b167d20f10505bffe6eb73bc0a7fe89620cc91ac2355c1ee150068d79730a10555ba182d182df975f3c369ef757629d73',
  secret: '38d50ba39c5900d955d3ce5f164d5add3245956677ce46631f114dfb8c79a724',
  message: 'meshview gateway prototype',
  sigA: '88cd1262e32e82fd3d281a15ce26aebd02e33da8bfa8afa079e77dd39f1c040342bc1f14274b71cb63a8227c08f044bc43327d8da52ce0fde67409263ad8d60e',
};

// From the modem: [plaintext, MAC | ciphertext] for this key.
const SEAL_KEY = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';
const SEALED = [
  ['01', '0683e37cd363dd7c87a09aff0e3e60e09c82'],
  ['01080f16', 'd18f26fde2c65ae2dad128a4c1e086302f72'],
  ['01080f161d242b323940474e555c63', '3f604b23cec039377ea37a2fa17ff5d60910'],
  ['01080f161d242b323940474e555c636a', '3263da434aa5b8085c419eba7ab2d14a4977'],
  ['01080f161d242b323940474e555c636a71', 'ecf8da434aa5b8085c419eba7ab2d14a4977ed7e83c33b0988a859f99a9b03f2a84a'],
  ['01080f161d242b323940474e555c636a71787f868d949ba2a9b0b7bec5ccd3da', 'f587da434aa5b8085c419eba7ab2d14a4977fa82bd5a48f56501c64985c7d8e86eee'],
];

const mc = createMeshCrypto(provider);

async function cryptoTests() {
  console.log('Keys and key exchange (firmware lib/ed25519 vectors)');
  const A = await mc.identityFromSeed(fromHex(FW.seedA));
  const B = await mc.identityFromSeed(fromHex(FW.seedB));
  eq([toHex(A.pubKey), toHex(B.pubKey)], [FW.pubA, FW.pubB], 'public keys match the firmware');
  eq([toHex(A.prvKey), toHex(B.prvKey)], [FW.prvA, FW.prvB], 'the 64-byte private keys match the firmware');
  eq(toHex(await mc.sharedSecret(A, B.pubKey)), FW.secret, 'A with B gives the firmware\'s shared secret');
  eq(toHex(await mc.sharedSecret(B, A.pubKey)), FW.secret, 'B with A gives the same secret');
  eq(toHex(await mc.sign(A, utf8(FW.message))), FW.sigA, 'the signature matches the firmware');
  assert(await rejects(mc.identityFromSeed(new Uint8Array(31))), 'a seed that is not 32 bytes is refused');

  eq(toHex(edwardsYToMontgomeryU(fromHex('5866666666666666666666666666666666666666666666666666666666666666'))),
    '09' + '00'.repeat(31), 'the Ed25519 base point maps to the X25519 base point');
  const signBit = fromHex(FW.pubB);
  signBit[31] ^= 0x80;
  assert(equal(edwardsYToMontgomeryU(signBit), edwardsYToMontgomeryU(fromHex(FW.pubB))), 'the sign bit of the key is ignored');
  eq(toHex(edwardsYToMontgomeryU(fromHex('01' + '00'.repeat(31)))), '00'.repeat(32), 'y = 1 maps to 0, as in the firmware');
  assert(throws(function () { edwardsYToMontgomeryU(new Uint8Array(31)); }), 'a key that is not 32 bytes is refused');
  eq(toHex(clampScalar(new Uint8Array(32).fill(0xFF))), 'f8' + 'ff'.repeat(30) + '7f', 'the scalar clamp');
  eq([zeroPad(new Uint8Array(0)).length, zeroPad(new Uint8Array(1)).length, zeroPad(new Uint8Array(16)).length, zeroPad(new Uint8Array(17)).length],
    [0, 16, 16, 32], 'only a partial last block is padded');

  console.log('\nencryptThenMAC / MACThenDecrypt (vectors from a modem running the firmware)');
  const key = fromHex(SEAL_KEY);
  for (let i = 0; i < SEALED.length; i++) {
    const plain = fromHex(SEALED[i][0]);
    eq(toHex(await mc.encryptThenMac(key, plain)), SEALED[i][1], 'seals ' + plain.length + ' bytes as the firmware does');
    const opened = await mc.macThenDecrypt(key, fromHex(SEALED[i][1]));
    assert(opened !== null && equal(opened, zeroPad(plain)), 'opens the firmware\'s ' + plain.length + '-byte seal, padding included');
  }
  const sealed = fromHex(SEALED[4][1]);
  const badMac = new Uint8Array(sealed); badMac[0] ^= 1;
  const badBody = new Uint8Array(sealed); badBody[10] ^= 1;
  const otherKey = new Uint8Array(key); otherKey[31] ^= 1;
  eq(await mc.macThenDecrypt(key, badMac), null, 'a changed MAC is refused');
  eq(await mc.macThenDecrypt(key, badBody), null, 'a changed ciphertext is refused');
  eq(await mc.macThenDecrypt(otherKey, sealed), null, 'a key that differs only in its last byte is refused (the MAC uses all 32)');
  eq(await mc.macThenDecrypt(key, sealed.subarray(0, sealed.length - 1)), null, 'a ciphertext that is not whole blocks is refused');
  eq(await mc.macThenDecrypt(key, sealed.subarray(0, 2)), null, 'a MAC without ciphertext is refused');
  assert(await rejects(mc.encryptThenMac(key.subarray(0, 16), new Uint8Array(4))), 'a secret that is not 32 bytes is refused');
  return { A: A, B: B };
}

async function datagramTests(ids) {
  const A = ids.A;   // the client
  const B = ids.B;   // the repeater
  const secret = fromHex(FW.secret);
  const rand = fromHex('a1b2c3d4');

  console.log('\nWhat goes inside the encryption');
  eq(toHex(dg.loginPlaintext(0x6b127e02, '')), '027e126b', 'a blank-password login is the timestamp alone');
  eq(toHex(dg.loginPlaintext(1, 'hemmelig')), '01000000' + toHex(utf8('hemmelig')), 'a login is timestamp then password');
  eq(dg.loginPlaintext(1, 'x'.repeat(40)).length, 4 + 15, 'only the first 15 bytes of a password are sent');
  eq(toHex(dg.requestPlaintext(0x01020304, dg.REQ_TYPE_GET_STATUS, rand)), '04030201' + '01' + '00000000' + 'a1b2c3d4',
    'a request is tag, type, 4 reserved bytes, 4 random bytes');
  eq(dg.requestPlaintext(1, dg.REQ_TYPE_GET_TELEMETRY_DATA, rand)[4], 3, 'the telemetry request type');
  assert(throws(function () { dg.requestPlaintext(1, 1, new Uint8Array(3)); }), 'a request without 4 random bytes is refused');
  eq(toHex(dg.pathPlaintext(0x00, null, rand)), '00' + 'ff' + 'a1b2c3d4', 'an empty path return');
  eq(toHex(dg.pathPlaintext(0x42, fromHex('aabbccdd'), rand)), '42' + 'aabbccdd' + 'ff' + 'a1b2c3d4', 'a path return with two 2-byte hops');
  assert(throws(function () { dg.pathPlaintext(0x42, fromHex('aabbcc'), rand); }), 'a path that does not match its length byte is refused');
  assert(throws(function () { dg.pathPlaintext(0xC1, fromHex('aabbccdd'), rand); }), 'the reserved hash size is refused');

  console.log('\nA login as the repeater sees it (examples/simple_repeater/MyMesh.cpp)');
  // Client: ANON_REQ payload = dest hash | sender public key | MAC | ciphertext
  const login = await dg.sealAnonReq(mc, A.pubKey, B.pubKey, secret, dg.loginPlaintext(1000, ''));
  eq([login[0], toHex(login.subarray(1, 33)), login.length], [B.pubKey[0], FW.pubA, 1 + 32 + 2 + 16],
    'the login payload is dest hash, our public key, MAC and one cipher block');
  // Repeater: takes the sender key from the payload, derives the secret itself.
  const repeaterSecret = await mc.sharedSecret(B, login.subarray(1, 33));
  const seen = await mc.macThenDecrypt(repeaterSecret, login.subarray(33));
  assert(seen !== null && seen[0] === 0xE8 && seen[1] === 0x03 && seen[4] === 0,
    'the repeater reads the timestamp and a blank password (data[4] == 0)');
  const withPw = await mc.macThenDecrypt(repeaterSecret,
    (await dg.sealAnonReq(mc, A.pubKey, B.pubKey, secret, dg.loginPlaintext(1001, 'kodeord'))).subarray(33));
  eq(withPw === null ? null : Buffer.from(withPw.subarray(4, withPw.indexOf(0, 4))).toString('utf8'), 'kodeord',
    'the repeater reads a password as a C string');

  // Repeater's answer (handleLoginReq): timestamp | 0 | 0 | is admin | permissions | random(4) | firmware level
  const answer = function (isAdmin, perms) {
    return concat(u32le(2000), new Uint8Array([0, 0, isAdmin, perms]), rand, new Uint8Array([2]));
  };
  const reply = await dg.sealDatagram(mc, B.pubKey, A.pubKey, repeaterSecret, answer(0, 0));
  const opened = await dg.openDatagram(mc, reply, A.pubKey, B.pubKey, secret);
  eq(dg.parseLoginResponse(opened), { timestamp: 2000, isAdmin: false, permissions: 0, role: 'guest', firmwareLevel: 2 },
    'the client opens and reads a guest login answer');
  eq(dg.parseLoginResponse(answer(1, 3)).role, 'admin', 'an admin login answer');
  eq(dg.parseLoginResponse(answer(0, 1)).role, 'read-only', 'a read-only login answer');
  eq(dg.parseLoginResponse(concat(u32le(1), new Uint8Array([1, 0, 0, 0, 0, 0, 0, 0, 0]))), null, 'an answer that is not OK is refused');
  eq(dg.parseLoginResponse(new Uint8Array(12)), null, 'a short login answer is refused');

  eq(await dg.openDatagram(mc, reply, B.pubKey, A.pubKey, secret), null, 'a datagram for someone else is not opened');
  const wrongSrc = new Uint8Array(reply); wrongSrc[1] ^= 0xFF;
  eq(await dg.openDatagram(mc, wrongSrc, A.pubKey, B.pubKey, secret), null, 'a datagram from another source hash is not opened');
  const tampered = new Uint8Array(reply); tampered[reply.length - 1] ^= 1;
  eq(await dg.openDatagram(mc, tampered, A.pubKey, B.pubKey, secret), null, 'a tampered datagram is not opened');
  eq(await dg.openDatagram(mc, reply.subarray(0, 10), A.pubKey, B.pubKey, secret), null, 'a datagram cut short is not opened');

  console.log('\nStatus and path answers');
  // RepeaterStats, field by field in struct order (examples/simple_repeater/MyMesh.h)
  const stats = new Uint8Array(56);
  const v = new DataView(stats.buffer);
  v.setUint16(0, 4012, true); v.setUint16(2, 3, true); v.setInt16(4, -113, true); v.setInt16(6, -97, true);
  v.setUint32(8, 100001, true); v.setUint32(12, 50002, true); v.setUint32(16, 7003, true); v.setUint32(20, 864004, true);
  v.setUint32(24, 41, true); v.setUint32(28, 42, true); v.setUint32(32, 43, true); v.setUint32(36, 44, true);
  v.setUint16(40, 5, true); v.setInt16(42, -30, true); v.setUint16(44, 6, true); v.setUint16(46, 7, true);
  v.setUint32(48, 9008, true); v.setUint32(52, 9, true);
  eq(dg.parseStatus(concat(u32le(77), stats)), {
    tag: 77, battMilliVolts: 4012, txQueueLen: 3, noiseFloor: -113, lastRssi: -97,
    packetsRecv: 100001, packetsSent: 50002, airTimeSecs: 7003, upTimeSecs: 864004,
    sentFlood: 41, sentDirect: 42, recvFlood: 43, recvDirect: 44, errEvents: 5, lastSnr: -7.5,
    directDups: 6, floodDups: 7, rxAirTimeSecs: 9008, recvErrors: 9,
  }, 'a status answer is the tag and the RepeaterStats struct');
  assert(dg.parseStatus(concat(u32le(77), stats, new Uint8Array(4))) !== null, 'zero padding after the struct is fine');
  eq(dg.parseStatus(new Uint8Array(59)), null, 'a short status answer is refused');

  const pr = dg.parsePathReturn(fromHex('42' + 'aabbccdd' + 'f1' + '0102'));
  eq([pr.hashSize, toHex(pr.path), pr.extraType, toHex(pr.extra)], [2, 'aabbccdd', 1, '0102'],
    'a path return gives the path and the bundled answer, reserved type bits dropped');
  eq(dg.parsePathReturn(dg.pathPlaintext(0x00, null, rand)).extraType, 0x0F, 'a path return with nothing bundled');
  eq(dg.parsePathReturn(fromHex('03aabb')), null, 'a path return shorter than its path is refused');
  eq(dg.parsePathReturn(fromHex('c1aabbccdd00')), null, 'a path return with the reserved hash size is refused');
}

// A stand-in for the modem's SetHardware crypto commands, built on a second
// instance of the same crypto, with one switchable fault.
async function crosscheckTests(ids) {
  console.log('\nCross-check tool');
  const modemId = ids.B;
  const fakeAsk = function (fault) {
    return async function (sub, data) {
      if (sub === kiss.HW.GET_IDENTITY) return modemId.pubKey;
      if (sub === kiss.HW.KEY_EXCHANGE) {
        const s = await mc.sharedSecret(modemId, data);
        if (fault === 'secret') s[0] ^= 1;
        return s;
      }
      if (sub === 0x03) return new Uint8Array([fault === 'signature' ? 0 : 1]);
      if (sub === kiss.HW.ENCRYPT_DATA) {
        const out = await mc.encryptThenMac(data.subarray(0, 32), data.subarray(32));
        if (fault === 'encrypt') out[1] ^= 1;
        return out;
      }
      if (sub === kiss.HW.DECRYPT_DATA) return mc.macThenDecrypt(data.subarray(0, 32), data.subarray(32));
      throw new Error('unexpected sub-command ' + sub);
    };
  };
  let n = 0;
  const random = async function (len) { return new Uint8Array(len).fill(++n); };
  const failedNames = function (out) { return out.results.filter(function (r) { return !r.ok; }).map(function (r) { return r.name; }); };

  const good = await crosscheck.runChecks(fakeAsk(null), mc, random);
  eq([good.results.length, failedNames(good)], [2 + 2 * crosscheck.PLAINTEXT_LENGTHS.length, []], 'a modem that agrees passes every check');
  eq(good.vectors.length, crosscheck.PLAINTEXT_LENGTHS.length, 'one vector per plaintext length');
  eq(failedNames(await crosscheck.runChecks(fakeAsk('secret'), mc, random)),
    ['key exchange gives the same shared secret on both sides'], 'a different shared secret is reported');
  eq(failedNames(await crosscheck.runChecks(fakeAsk('signature'), mc, random)),
    ['the modem accepts our signature'], 'a refused signature is reported');
  const enc = failedNames(await crosscheck.runChecks(fakeAsk('encrypt'), mc, random));
  assert(enc.length === 2 * crosscheck.PLAINTEXT_LENGTHS.length && enc[0] === 'encryptThenMAC, 1 bytes',
    'a different MAC is reported for every length, for sealing and for opening');
  eq(toHex(crosscheck.pattern(4)), '01080f16', 'the test pattern');
}

// Step 3: the guest-login tool's packets, checked from the repeater's side,
// and its reading of the two answer shapes the repeater can send.
async function guestLoginTests(ids) {
  console.log('\nGuest login tool (step 3)');
  const A = ids.A;   // the client (throwaway key in real use)
  const B = ids.B;   // the repeater
  const secret = fromHex(FW.secret);
  const rand = fromHex('a1b2c3d4');
  const P = packet.PAYLOAD;
  const R = packet.ROUTE;
  const roleOf = function (reply) { const l = reply && dg.parseLoginResponse(reply.response); return l ? l.role : null; };

  eq(toHex(gl.parseTarget(FW.pubB.toUpperCase())), FW.pubB, 'a target key is read in either case');
  assert(throws(function () { gl.parseTarget(FW.pubB.slice(2)); }), 'a target key that is too short is refused');
  assert(throws(function () { gl.parseTarget('zz' + FW.pubB.slice(2)); }), 'a target key that is not hex is refused');
  assert(throws(function () { gl.parseArgs(['--port', '/dev/x']); }), '--to is required');
  eq(gl.parseArgs(['--port', '/dev/x', '--to', FW.pubB, '--flood']).flood, true, '--flood is read');

  const r2 = gl.routeFromBytes(0x42, fromHex('aabbccdd'));
  eq(r2, { hashSize: 2, hops: ['aabb', 'ccdd'] }, 'a route from its length byte and bytes');
  const back = gl.routeToBytes(r2);
  eq([back.pathLenByte, toHex(back.bytes)], [0x42, 'aabbccdd'], 'and back again');
  eq([gl.routeToBytes({ hashSize: 1, hops: [] }).pathLenByte, gl.routeToBytes({ hashSize: 1, hops: [] }).bytes.length], [0, 0], 'no hops');
  eq(gl.routeToBytes(gl.NO_HOPS).pathLenByte, 0x40, 'the bench tool\'s NO_HOPS is no hops at 2-byte hashes');

  // The login, as the repeater receives it. With no hops at
  // 2-byte hashes (0x40), direct and flooded alike.
  for (const flood of [false, true]) {
    const raw = await gl.buildLogin(mc, A, B.pubKey, secret, 5000, flood);
    const pkt = packet.parsePacket(raw);
    eq([pkt.routeType, pkt.payloadType, pkt.hopCount, pkt.hashSize, raw[1]], [flood ? R.FLOOD : R.DIRECT, P.ANON_REQ, 0, 2, 0x40],
      'the login is an ANON_REQ, ' + (flood ? 'flooded' : 'direct') + ' with no hops at 2-byte hashes');
    eq([pkt.payload[0], toHex(pkt.payload.subarray(1, 33))], [B.pubKey[0], FW.pubA], 'addressed to the repeater, from our key');
    const seen = await mc.macThenDecrypt(await mc.sharedSecret(B, pkt.payload.subarray(1, 33)), pkt.payload.subarray(33));
    assert(seen !== null && readU32le(seen, 0) === 5000 && seen[4] === 0, 'the repeater reads our timestamp and a blank password');
  }

  // The repeater's login answer (handleLoginReq), and the two ways it comes back.
  const loginAnswer = concat(u32le(9000), new Uint8Array([0, 0, 0, 0]), rand, new Uint8Array([2]));
  const asResponse = await dg.sealDatagram(mc, B.pubKey, A.pubKey, secret, loginAnswer);
  const floodedResponse = packet.parsePacket(packet.encodePacket({ routeType: R.FLOOD, payloadType: P.RESPONSE, path: ['d4'], hashSize: 1, payload: asResponse }));
  const r1 = await gl.readReply(mc, floodedResponse, A, B.pubKey, secret);
  eq([roleOf(r1), r1.toTarget, r1.via], ['guest', null, { hashSize: 1, hops: ['d4'] }],
    'a flooded RESPONSE gives the login answer and the hops it took');
  eq(gl.loginRoutes(r1), { toTarget: { hashSize: 2, hops: [] }, back: { hashSize: 1, hops: ['d4'] } },
    'after a direct login: no hops to the target (at 2-byte hashes), the answer\'s hops back');

  // createPathReturn: path_len | path (route to the repeater) | extra type RESPONSE | the answer
  const pathPlain = concat(new Uint8Array([0x41]), fromHex('4932'), new Uint8Array([P.RESPONSE]), loginAnswer);
  const asPath = await dg.sealDatagram(mc, B.pubKey, A.pubKey, secret, pathPlain);
  const floodedPath = packet.parsePacket(packet.encodePacket({ routeType: R.FLOOD, payloadType: P.PATH, path: ['4932'], hashSize: 2, payload: asPath }));
  const rp = await gl.readReply(mc, floodedPath, A, B.pubKey, secret);
  eq([roleOf(rp), rp.toTarget, rp.via], ['guest', { hashSize: 2, hops: ['4932'] }, { hashSize: 2, hops: ['4932'] }],
    'a flooded PATH return gives the bundled login answer, the route there and the hops back');
  eq(gl.loginRoutes(rp).toTarget, { hashSize: 2, hops: ['4932'] }, 'after a flooded login: the route from the PATH return');

  const direct = packet.parsePacket(packet.encodePacket({ routeType: R.DIRECT, payloadType: P.RESPONSE, path: [], hashSize: 1, payload: asResponse }));
  eq((await gl.readReply(mc, direct, A, B.pubKey, secret)).via, null, 'a direct answer has no hops back to learn');
  const notOurs = packet.parsePacket(packet.encodePacket({ routeType: R.FLOOD, payloadType: P.RESPONSE, path: [], hashSize: 1,
    payload: await dg.sealDatagram(mc, B.pubKey, A.pubKey, fromHex('00'.repeat(32)), loginAnswer) }));
  eq(await gl.readReply(mc, notOurs, A, B.pubKey, secret), null, 'an answer sealed with another secret is ignored');
  const grp = packet.parsePacket(packet.encodePacket({ routeType: R.FLOOD, payloadType: P.GRP_TXT, path: [], hashSize: 1, payload: asPath }));
  eq(await gl.readReply(mc, grp, A, B.pubKey, secret), null, 'other payload types are ignored, even when they would decrypt');
  eq(await gl.readReply(mc, null, A, B.pubKey, secret), null, 'an unparseable packet is ignored');

  // The PATH we send, as the repeater opens it (Mesh.cpp, PAYLOAD_TYPE_PATH).
  const to = { hashSize: 2, hops: ['4932'] };
  const pathRaw = packet.parsePacket(await gl.buildPath(mc, A, B.pubKey, secret, to, { hashSize: 1, hops: ['d4', '7e'] }, rand));
  eq([pathRaw.routeType, pathRaw.payloadType, pathRaw.path, pathRaw.hashSize], [R.DIRECT, P.PATH, ['4932'], 2],
    'our PATH goes direct along the route to the target');
  const pathSeen = dg.parsePathReturn(await dg.openDatagram(mc, pathRaw.payload, B.pubKey, A.pubKey, secret));
  eq([pathSeen.pathLenByte, toHex(pathSeen.path), pathSeen.extraType], [0x02, 'd47e', 0x0F],
    'the repeater reads the route back to us, with nothing bundled');

  // A request, as the repeater opens it.
  const reqRaw = packet.parsePacket(await gl.buildRequest(mc, A, B.pubKey, secret, gl.loginRoutes(r1).toTarget, 9001, dg.REQ_TYPE_GET_STATUS, rand));
  eq([reqRaw.routeType, reqRaw.payloadType, reqRaw.hopCount, reqRaw.hashSize], [R.DIRECT, P.REQ, 0, 2], 'a request goes direct, here with no hops at 2-byte hashes');
  const reqSeen = await dg.openDatagram(mc, reqRaw.payload, B.pubKey, A.pubKey, secret);
  eq([readU32le(reqSeen, 0), reqSeen[4]], [9001, dg.REQ_TYPE_GET_STATUS], 'the repeater reads our tag and the request type');

  // The password-free clock request (MyMesh::onAnonDataRecv, handleAnonClockReq).
  eq(toHex(dg.anonRequestPlaintext(0x01020304, dg.ANON_REQ_TYPE.BASIC, 0x00, null)), '04030201' + '03' + '00',
    'an anonymous request is timestamp, type, reply path length');
  eq(toHex(dg.anonRequestPlaintext(1, dg.ANON_REQ_TYPE.BASIC, 0x41, fromHex('aabb'))), '01000000' + '03' + '41' + 'aabb',
    'with a reply path of one 2-byte hop');
  assert(throws(function () { dg.anonRequestPlaintext(1, 3, 0x41, fromHex('aa')); }), 'a reply path that does not match its length byte is refused');
  assert(throws(function () { dg.anonRequestPlaintext(1, 0x20, 0, null); }), 'a type of \' \' or more is refused (the repeater would read it as a password)');
  assert(throws(function () { dg.anonRequestPlaintext(1, 0, 0, null); }), 'type 0 is refused (the repeater would read it as a blank login)');
  const clockRaw = packet.parsePacket(await gl.buildAnonRequest(mc, A, B.pubKey, secret, { hashSize: 1, hops: [] }, 7000, dg.ANON_REQ_TYPE.BASIC, { hashSize: 1, hops: [] }));
  eq([clockRaw.routeType, clockRaw.payloadType, clockRaw.hopCount, clockRaw.payload[0]], [R.DIRECT, P.ANON_REQ, 0, B.pubKey[0]],
    'the clock request is a direct ANON_REQ with no hops, to the repeater');
  const clockSeen = await mc.macThenDecrypt(await mc.sharedSecret(B, clockRaw.payload.subarray(1, 33)), clockRaw.payload.subarray(33));
  eq([readU32le(clockSeen, 0), clockSeen[4] !== 0 && clockSeen[4] < 0x20, clockSeen[4], clockSeen[5]], [7000, true, 3, 0],
    'the repeater sees a typed request (not a login): BASIC, answer with no hops');
  eq(dg.parseClockResponse(concat(u32le(7000), u32le(1796380000), new Uint8Array([0x81]))),
    { tag: 7000, clock: 1796380000, features: 0x81, bridge: 'uart', forwardingDisabled: true }, 'a clock answer: tag, its clock, features');
  eq(dg.parseClockResponse(concat(u32le(1), u32le(2), new Uint8Array([0x03]))).bridge, 'esp-now', 'an ESP-NOW bridge');
  eq(dg.parseClockResponse(new Uint8Array(8)), null, 'a short clock answer is refused');
  eq(gl.parseArgs(['--port', '/dev/x', '--to', FW.pubB, '--clock']).clock, true, '--clock is read');

  // Matching an answer to its request by tag.
  const statusAnswer = { response: concat(u32le(9001), new Uint8Array(56)) };
  eq([gl.answers(statusAnswer, 9001), gl.answers(statusAnswer, 9002), gl.answers({ response: null }, 9001)], [true, false, false],
    'an answer matches only its own request\'s tag');
  eq(gl.statusText(dg.parseStatus(statusAnswer.response)).length, 8, 'a status is shown as eight lines');
}

// A stand-in for a terminal's stdin: records raw mode and takes typed bytes.
function fakeTty(isTTY) {
  const t = new EventEmitter();
  t.isTTY = isTTY;
  t.raw = [];
  t.setRawMode = function (on) { t.raw.push(on); };
  t.resume = function () {};
  t.pause = function () {};
  t.type = function (s) { t.emit('data', Buffer.from(s, 'utf8')); };
  return t;
}
function fakeOut() {
  const o = { written: '' };
  o.write = function (s) { o.written += s; };
  return o;
}

async function adminLoginTests(ids) {
  console.log('\nAdmin login tool (step 4)');
  const A = ids.A;
  const B = ids.B;
  const secret = fromHex(FW.secret);
  const P = packet.PAYLOAD;
  const R = packet.ROUTE;
  const asRepeater = async function (raw) {
    const pkt = packet.parsePacket(raw);
    return { pkt: pkt, plain: await mc.macThenDecrypt(await mc.sharedSecret(B, pkt.payload.subarray(1, 33)), pkt.payload.subarray(33)) };
  };
  const cString = function (bytes) { const end = bytes.indexOf(0); return Buffer.from(end >= 0 ? bytes.subarray(0, end) : bytes).toString('utf8'); };

  // The login with a password, as handleLoginReq reads it (a C string after the timestamp).
  const typed = await asRepeater(await gl.buildLogin(mc, A, B.pubKey, secret, 5001, false, 'pässword'));
  eq([readU32le(typed.plain, 0), cString(typed.plain.subarray(4))], [5001, 'pässword'], 'the repeater reads the typed password');
  const pwBytes = utf8('0123456789abcdefXYZ');
  const cut = await asRepeater(await gl.buildLogin(mc, A, B.pubKey, secret, 5002, false, pwBytes));
  eq(cString(cut.plain.subarray(4)), '0123456789abcde', 'password bytes are sent, cut to 15 as the firmware does');
  eq(toHex(pwBytes), toHex(utf8('0123456789abcdefXYZ')), 'the caller\'s password bytes are left for the caller to zero');

  // A CLI command (TXT_MSG, TXT_TYPE_CLI_DATA), as onPeerDataRecv reads it.
  eq(toHex(dg.cliPlaintext(0x01020304, 'ver')), '04030201' + '04' + toHex(utf8('ver')), 'a CLI command is timestamp, CLI_DATA << 2, text');
  const to = { hashSize: 1, hops: ['d4'] };
  const cliPkt = packet.parsePacket(await gl.buildCli(mc, A, B.pubKey, secret, to, 9100, '01|ver'));
  eq([cliPkt.routeType, cliPkt.payloadType, cliPkt.path, cliPkt.payload[0], cliPkt.payload[1]], [R.DIRECT, P.TXT_MSG, ['d4'], B.pubKey[0], A.pubKey[0]],
    'the command goes direct along the route, from our hash to the repeater\'s');
  const cliSeen = await dg.openDatagram(mc, cliPkt.payload, B.pubKey, A.pubKey, secret);
  eq([readU32le(cliSeen, 0), cliSeen[4] >> 2, cString(cliSeen.subarray(5))], [9100, dg.TXT_TYPE_CLI_DATA, '01|ver'],
    'the repeater reads the timestamp, the CLI type and the command');

  // The repeater's reply, and reading it.
  const replyPlain = concat(u32le(9200), new Uint8Array([dg.TXT_TYPE_CLI_DATA << 2]), utf8('01|v1.19.0'));
  const replyPkt = packet.parsePacket(packet.encodePacket({ routeType: R.DIRECT, payloadType: P.TXT_MSG, path: [], hashSize: 1,
    payload: await dg.sealDatagram(mc, B.pubKey, A.pubKey, secret, replyPlain) }));
  const reply = await gl.readReply(mc, replyPkt, A, B.pubKey, secret);
  eq([reply.response, reply.cli, reply.via], [null, { timestamp: 9200, txtType: 1, attempt: 0, text: '01|v1.19.0', padded: true, utf8: true }, null],
    'a direct CLI reply is read as one');
  eq(dg.parseCliReply(concat(replyPlain, new Uint8Array(6))).text, '01|v1.19.0', 'the zero padding after the text is dropped');
  eq(dg.parseCliReply(new Uint8Array(5)), null, 'a reply too short to hold text is refused');
  eq(gl.loginAnswer(reply), null, 'a CLI reply is not taken for a login answer');

  // admin-login.js: arguments, reply matching, the verdict.
  const args = al.parseArgs(['--port', '/dev/x', '--to', FW.pubB]);
  eq([args.command, args.wait, toHex(args.to)], ['ver', 20, FW.pubB], 'defaults: the command "ver", 20 s');
  eq(al.parseArgs(['--port', '/dev/x', '--to', FW.pubB, '--command', 'get name']).command, 'get name', 'another read-only command');
  for (const bad of ['reboot', 'set guest.password x', 'setperm ' + FW.pubA + ' 3', 'erase']) {
    assert(throws(function () { al.parseArgs(['--port', '/dev/x', '--to', FW.pubB, '--command', bad]); }), 'a command that changes the repeater is refused: ' + bad.split(' ')[0]);
  }
  assert(throws(function () { al.parseArgs(['--to', FW.pubB]); }), '--port is required');
  assert(throws(function () { al.parseArgs(['--port', '/dev/x', '--to', FW.pubB, '--password', 'x']); }), 'a password cannot be given as an argument');
  const pick = al.cliAnswer('01');
  eq([pick(reply), pick({ cli: { text: '02|OK' } }), pick({ cli: { text: '02|v1.01' } }), pick({ cli: null, response: replyPlain }), pick({ cli: { text: '' } })],
    ['v1.19.0', null, null, null, null], 'a reply is matched to its command by the prefix at the start only');
  const login = function (isAdmin, role) { return { login: { isAdmin: isAdmin, role: role } }; };
  eq([al.verdict(login(false, 'guest')).code, al.verdict(login(true, 'admin')).code, al.verdict(null).code], [0, 2, 1],
    'blank login after setperm: guest = removed, admin = still there, no answer = not shown');
  assert(al.verdict(login(false, 'guest')).text.indexOf('PASS') === 0, 'the pass says PASS');

  // The hidden prompt.
  const tty = fakeTty(true);
  const out = fakeOut();
  const got = readHidden('pw: ', tty, out);
  tty.type('abc');
  tty.type('\x7f');
  tty.type('dæ\x7fø');
  tty.type('\x1b[D');   // an arrow key
  tty.type('\r');
  eq(Buffer.from(await got).toString('utf8'), 'abdø', 'typed text with backspaces (a whole UTF-8 character each); escape sequences ignored');
  eq([out.written, tty.raw, tty.listenerCount('data')], ['pw: \n', [true, false], 0], 'nothing typed is echoed; raw mode is switched off again; the listener is gone');
  const cleared = fakeTty(true);
  const c = readHidden('pw: ', cleared, fakeOut());
  cleared.type('wrong\x15right\n');
  eq(Buffer.from(await c).toString('utf8'), 'right', 'Ctrl-U clears the line');
  const cancelled = fakeTty(true);
  const cc = readHidden('pw: ', cancelled, fakeOut());
  cancelled.type('abc\x03');
  assert(await rejects(cc), 'Ctrl-C cancels');
  const eof = fakeTty(true);
  const ee = readHidden('pw: ', eof, fakeOut());
  eof.type('\x04');
  assert(await rejects(ee), 'Ctrl-D on an empty line cancels');
  assert(await rejects(readHidden('pw: ', fakeTty(false), fakeOut())), 'a pipe or a file is not read from');

  // console.js: the access list from `get acl`.
  const aclText = 'get acl\nACL:\n03 ' + FW.pubA.toUpperCase() + '\n01 ' + FW.pubB + '\n  -> OK\n';
  eq(con.parseAcl(aclText), [{ permissions: 3, pubKey: FW.pubA }, { permissions: 1, pubKey: FW.pubB }], 'the access list is read from the console output');
  eq(con.parseAcl('ACL:\n'), [], 'an empty access list');
  eq(con.parseArgs(['--port', '/dev/x', 'get acl', 'ver']).commands, ['get acl', 'ver'], 'console commands are read');
  assert(throws(function () { con.parseArgs(['--port', '/dev/x']); }), 'a console run needs a command');
}

cryptoTests().then(function (ids) {
  return datagramTests(ids).then(function () { return crosscheckTests(ids); }).then(function () { return guestLoginTests(ids); })
    .then(function () { return adminLoginTests(ids); });
}).then(function () {
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed > 0) process.exit(1);
}, function (e) {
  console.error('test crashed: ' + (e && e.stack || e));
  process.exit(1);
});
