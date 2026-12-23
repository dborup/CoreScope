/* test-mesh-remote.js — unit tests for public/mesh-remote.js (gateway
 * downlink): packet layout, the payloads inside the encryption,
 * reading a repeater's answers, and the Cayenne LPP telemetry decoder.
 * Runs the browser code on Node's WebCrypto.
 *
 * Expected values come from outside this code:
 *   - the example packets: docs/specs/gateway-downlink.md §14, built with the
 *     firmware's lib/ed25519 test keys and checked by the bench tools;
 *   - the LPP bytes: electroniccats/CayenneLPP 1.6.1 (the library the
 *     firmware builds with), compiled natively, for the values named here.
 * The keys are test values, not anyone's keys.
 */
'use strict';

const MC = require('./public/mesh-crypto.js');
const MR = require('./public/mesh-remote.js');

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

const { fromHex, toHex, concat, u32le } = MC;
const mc = MC.createMeshCrypto(MC.webCryptoProvider(globalThis.crypto));

const SEED_A = '0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20'; // the browser
const SEED_B = 'a0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebf'; // the repeater
const TS = 1796385600; // 2026-12-04 12:00 UTC
const RAND = fromHex('a1b2c3d4');
const ONE_HOP = { hashSize: 1, hops: ['d4'] };

// docs/specs/gateway-downlink.md §14. The packets with no hops
// carry path length 0x40: no hops, hash-size code 1 (2-byte hashes), the
// width a repeater copies into a flooded answer. The PATH's own path byte
// inside the encryption is 0x40 too, so its cipher bytes changed; the
// logins' (the flood login's too) and the CLI command's did not.
const EXAMPLES = {
  guestLogin: '1e404f79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad04966474d8cacbf67aed91c35f851aab0c39e510f6',
  floodLogin: '1d404f79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad04966474d8cacbf67aed91c35f851aab0c39e510f6',
  path: '22404f797883d4560811c3bb852bcf2365853d346dc7',
  statusReq: '0201d44f792eaef9afa7d7005c99cd690a35792ce0619b',
  cli: '0a404f793c663d9b48f8e5034f79e8ec34b4019fa22e',
};
// The packets the ingestor's builders make along one hop
// (internal/gateway/telemetry_route_test.go has the same hex): through a
// repeater whose key starts 5a17, at 2-byte hashes, with the same hop as
// the way back where there is one.
const TWO_BYTE_HOP = { hashSize: 2, hops: ['5a17'] };
const HOP_EXAMPLES = {
  // The guest login along the hop: the direct one's payload
  // behind path length 0x41 and the hop (internal/gateway checks the same hex).
  login: '1e415a174f79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad04966474d8cacbf67aed91c35f851aab0c39e510f6',
  path: '22415a174f79fbe34be0d025552e98e3b326bd842bef60a6',
  statusReq: '02415a174f792eaef9afa7d7005c99cd690a35792ce0619b',
  telemetryReq: '02415a174f790a4a4417a8cf571c4dea5f447e3138ba5e0d',
  clock: '1e415a174f79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad049664f1b68568bc3787ed586fbbd7432010dad282',
};
// The same packets along a chain, in order from the observer
// (internal/gateway/telemetry_route_test.go has the same hex). The packet
// goes along the chain; the way back inside the PATH and the clock request
// is the chain reversed (MeshRemote.loginRoutes), the way the target answers.
const CHAIN_EXAMPLES = [
  {
    hops: ['5a17', '77aa'], back: ['77aa', '5a17'],
    path: '22425a1777aa4f79b8b35e5fc20a30faf0cc560b6ead3bf690fb',
    statusReq: '02425a1777aa4f792eaef9afa7d7005c99cd690a35792ce0619b',
    telemetryReq: '02425a1777aa4f790a4a4417a8cf571c4dea5f447e3138ba5e0d',
    clock: '1e425a1777aa4f79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad04966464b67cce10e76b8324ca1c2bd23ce93f27f9',
  },
  {
    hops: ['5a17', '77aa', '9c3e'], back: ['9c3e', '77aa', '5a17'],
    path: '22435a1777aa9c3e4f792bfc907017b5d639a8d28390e3eb3a821f3f',
    statusReq: '02435a1777aa9c3e4f792eaef9afa7d7005c99cd690a35792ce0619b',
    telemetryReq: '02435a1777aa9c3e4f790a4a4417a8cf571c4dea5f447e3138ba5e0d',
    clock: '1e435a1777aa9c3e4f79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad049664d2f35bb18dd668cf29afcbbaada77c294460',
  },
];
// The same packets with 1-byte hashes, as the shared vector file
// (internal/gateway/testdata/downlink-vectors.json) still has them: a route
// keeps the width it is given.
const ONE_BYTE_NO_HOPS = { hashSize: 1, hops: [] };
const ONE_BYTE_EXAMPLES = {
  path: '22004f797fe9b912b15e3027a8e46b4b2a1095ba1299',
  cli: '0a004f793c663d9b48f8e5034f79e8ec34b4019fa22e',
};

async function examples(A, B, secret) {
  console.log('\nThe spec\'s example packets (§14)');
  eq(toHex(await MR.buildLogin(mc, A, B.pubKey, secret, TS, false, '')), EXAMPLES.guestLogin, 'guest login, ANON_REQ, DIRECT');
  eq(toHex(await MR.buildLogin(mc, A, B.pubKey, secret, TS, true)), EXAMPLES.floodLogin, 'first login, ANON_REQ, FLOOD');
  eq(toHex(await MR.buildPath(mc, A, B.pubKey, secret, MR.NO_HOPS, MR.NO_HOPS, RAND)), EXAMPLES.path, 'PATH, DIRECT, no hops');
  eq(toHex(await MR.buildRequest(mc, A, B.pubKey, secret, ONE_HOP, TS + 1, MR.REQ_TYPE_GET_STATUS, RAND)), EXAMPLES.statusReq,
    'status REQ, DIRECT via hop d4');
  eq(toHex(await MR.buildCli(mc, A, B.pubKey, secret, MR.NO_HOPS, TS + 2, '01|ver')), EXAMPLES.cli, 'CLI 01|ver, TXT_MSG');
  eq([toHex(await MR.buildPath(mc, A, B.pubKey, secret, ONE_BYTE_NO_HOPS, ONE_BYTE_NO_HOPS, RAND)),
    toHex(await MR.buildCli(mc, A, B.pubKey, secret, ONE_BYTE_NO_HOPS, TS + 2, '01|ver'))], [ONE_BYTE_EXAMPLES.path, ONE_BYTE_EXAMPLES.cli],
  'a route given 1-byte hashes keeps them: the vector file\'s PATH and CLI');
  eq([toHex(await MR.buildPath(mc, A, B.pubKey, secret, TWO_BYTE_HOP, TWO_BYTE_HOP, RAND)),
    toHex(await MR.buildRequest(mc, A, B.pubKey, secret, TWO_BYTE_HOP, TS + 1, MR.REQ_TYPE_GET_STATUS, RAND)),
    toHex(await MR.buildRequest(mc, A, B.pubKey, secret, TWO_BYTE_HOP, TS + 1, MR.REQ_TYPE_GET_TELEMETRY_DATA, RAND)),
    toHex(await MR.buildAnonRequest(mc, A, B.pubKey, secret, TWO_BYTE_HOP, TS + 3, MR.ANON_REQ_TYPE.BASIC, TWO_BYTE_HOP))],
  [HOP_EXAMPLES.path, HOP_EXAMPLES.statusReq, HOP_EXAMPLES.telemetryReq, HOP_EXAMPLES.clock],
  'along one 2-byte hop: the PATH, status, sensors and clock packets the ingestor builds');
  for (const ch of CHAIN_EXAMPLES) {
    const chain = { hashSize: 2, hops: ch.hops };
    const w = MR.loginRoutes({}, chain);
    eq([w.toTarget, w.back], [chain, { hashSize: 2, hops: ch.back }], 'along [' + ch.hops + ']: there along the chain, back along it reversed');
    eq(chain.hops, ch.hops, 'and the chain given is not reversed in place');
    eq([toHex(await MR.buildPath(mc, A, B.pubKey, secret, w.toTarget, w.back, RAND)),
      toHex(await MR.buildRequest(mc, A, B.pubKey, secret, w.toTarget, TS + 1, MR.REQ_TYPE_GET_STATUS, RAND)),
      toHex(await MR.buildRequest(mc, A, B.pubKey, secret, w.toTarget, TS + 1, MR.REQ_TYPE_GET_TELEMETRY_DATA, RAND)),
      toHex(await MR.buildAnonRequest(mc, A, B.pubKey, secret, w.toTarget, TS + 3, MR.ANON_REQ_TYPE.BASIC, w.back))],
    [ch.path, ch.statusReq, ch.telemetryReq, ch.clock],
    'along [' + ch.hops + ']: the PATH, status, sensors and clock packets the ingestor builds');
    const pp = MR.parsePacket(fromHex(ch.path));
    const inside = await mc.macThenDecrypt(secret, pp.payload.subarray(2)); // after the two hashes
    eq([pp.routeName, pp.hopCount, pp.path, toHex(inside.subarray(0, 1 + 2 * ch.hops.length))],
      ['DIRECT', ch.hops.length, ch.hops, toHex(new Uint8Array([0x40 | ch.hops.length])) + ch.back.join('')],
      'the PATH along [' + ch.hops + '] carries [' + ch.back + '] inside');
  }
  // A login along the hop: DIRECT with [5a17], its payload the direct login's.
  const hopLogin = await MR.buildLogin(mc, A, B.pubKey, secret, TS, false, '', TWO_BYTE_HOP);
  const hl = MR.parsePacket(hopLogin);
  eq([toHex(hopLogin), hl.routeName, hl.payloadName, hl.hopCount, hl.hashSize, hl.path, toHex(hl.payload)],
    [HOP_EXAMPLES.login, 'DIRECT', 'ANON_REQ', 1, 2, ['5a17'], EXAMPLES.guestLogin.slice(4)],
    'a guest login along one 2-byte hop: DIRECT with [5a17], the same payload');
  const oneByte = MR.parsePacket(await MR.buildLogin(mc, A, B.pubKey, secret, TS, false, '', { hashSize: 1, hops: ['d4'] }));
  eq([oneByte.hopCount, oneByte.hashSize, oneByte.path, toHex(oneByte.payload)], [1, 1, ['d4'], EXAMPLES.guestLogin.slice(4)],
    'a login keeps the route\'s hash size too: along [d4] at 1-byte hashes');
  eq([toHex(await MR.buildLogin(mc, A, B.pubKey, secret, TS, false, '', MR.NO_HOPS)), toHex(await MR.buildLogin(mc, A, B.pubKey, secret, TS, true, '', MR.NO_HOPS))],
    [EXAMPLES.guestLogin, EXAMPLES.floodLogin], 'a login along NO_HOPS is the login with no route given, direct and flooded');
  let sealedHop = false;
  const watch = { encryptThenMac: async function (s, plain) { sealedHop = true; return mc.encryptThenMac(s, plain); } };
  let floodHop = null;
  try { await MR.buildLogin(watch, A, B.pubKey, secret, TS, true, 'hunter2', TWO_BYTE_HOP); } catch (e) { floodHop = e.message; }
  eq([floodHop, sealedHop], ['a flood login has no hops yet', false], 'a flood login along a hop is refused before anything is sealed');
  const login = MR.parsePacket(fromHex(EXAMPLES.guestLogin));
  const opened = await mc.macThenDecrypt(secret, login.payload.subarray(33));
  eq(toHex(opened.subarray(0, 4)), toHex(u32le(TS)), 'the repeater opens the login to its timestamp');
  assert(opened.subarray(4).every(function (b) { return b === 0; }), 'and a blank password (zero padding only)');
  const clock = await MR.buildAnonRequest(mc, A, B.pubKey, secret, MR.NO_HOPS, TS, MR.ANON_REQ_TYPE.BASIC, ONE_HOP);
  const cp = MR.parsePacket(clock);
  const cplain = await mc.macThenDecrypt(secret, cp.payload.subarray(33));
  eq([cp.payloadName, cp.routeName, toHex(cplain.subarray(0, 7))], ['ANON_REQ', 'DIRECT', toHex(u32le(TS)) + '03' + '01' + 'd4'],
    'a clock request carries timestamp | type | the reply path');
  const pw = await MR.buildLogin(mc, A, B.pubKey, secret, TS, false, 'a-much-too-long-password');
  const pwPlain = await mc.macThenDecrypt(secret, MR.parsePacket(pw).payload.subarray(33));
  eq(new TextDecoder().decode(pwPlain.subarray(4, 4 + 16)).replace(/\0+$/, ''), 'a-much-too-long',
    'a password is cut to 15 bytes, as BaseChatMesh::sendLogin does');
  let sealedPlain = null;
  const spy = { encryptThenMac: async function (s, plain) { sealedPlain = plain; return mc.encryptThenMac(s, plain); } };
  await MR.buildLogin(spy, A, B.pubKey, secret, TS, false, 'hunter2');
  assert(sealedPlain && sealedPlain.length === 11 && sealedPlain.every(function (b) { return b === 0; }),
    'the login plaintext buffer (with the password) is zeroed once sealed');
  // The bytes made from a text password are wiped once copied. (The JS
  // string itself cannot be wiped.)
  const RealEncoder = global.TextEncoder;
  const made = [];
  global.TextEncoder = class extends RealEncoder { encode(t) { const b = super.encode(t); made.push(b); return b; } };
  let lp;
  try { lp = MR.loginPlaintext(TS, 'hunter2'); } finally { global.TextEncoder = RealEncoder; }
  eq([made.length, made[0] && made[0].length, made[0] && made[0].every(function (b) { return b === 0; }),
    new TextDecoder().decode(lp.subarray(4))], [1, 7, true, 'hunter2'],
    'the UTF-8 copy of a text password is zeroed, the plaintext keeps it');
  const callerBytes = MC.utf8('hunter2');
  MR.loginPlaintext(TS, callerBytes);
  eq(new TextDecoder().decode(callerBytes), 'hunter2', 'a password given as bytes is the caller\'s and is left alone');
}

// Bits 6-7 of the path length byte are the hash-size code. A DIRECT
// packet with no hops is taken by whoever hears it whatever the code
// (Mesh.cpp: getPathHashCount() == 0), but a repeater that floods its answer
// gives it the request's hash size (simple_repeater/MyMesh.cpp
// sendFloodReply(…, packet->getPathHashSize())). So every packet sent with
// no hops says 2-byte hashes: 0x40.
async function zeroHopWidth(A, B, secret) {
  console.log('\nNo hops, 2-byte hashes');
  eq([MR.NO_HOPS, Object.isFrozen(MR.NO_HOPS), Object.isFrozen(MR.NO_HOPS.hops)], [{ hashSize: 2, hops: [] }, true, true],
    'NO_HOPS: no hops, 2-byte hashes, frozen');
  const nb = MR.routeToBytes(MR.NO_HOPS);
  eq([nb.pathLenByte, nb.bytes.length], [0x40, 0], 'its length byte is 0x40, with no path bytes');
  const opened = async function (tx) {
    const p = MR.parsePacket(tx);
    const sealed = p.payloadType === MR.PAYLOAD.ANON_REQ ? p.payload.subarray(33) : p.payload.subarray(2);
    return { tx: tx, p: p, plain: await mc.macThenDecrypt(secret, sealed) };
  };
  const sent = {
    login: await opened(await MR.buildLogin(mc, A, B.pubKey, secret, TS + 20, false, '')),
    clock: await opened(await MR.buildAnonRequest(mc, A, B.pubKey, secret, MR.NO_HOPS, TS + 21, MR.ANON_REQ_TYPE.BASIC, MR.NO_HOPS)),
    request: await opened(await MR.buildRequest(mc, A, B.pubKey, secret, MR.NO_HOPS, TS + 22, MR.REQ_TYPE_GET_STATUS, RAND)),
    cli: await opened(await MR.buildCli(mc, A, B.pubKey, secret, MR.NO_HOPS, TS + 23, '01|ver')),
    path: await opened(await MR.buildPath(mc, A, B.pubKey, secret, MR.NO_HOPS, MR.NO_HOPS, fromHex('0badc0de'))),
  };
  Object.keys(sent).forEach(function (k) {
    const s = sent[k];
    eq([s.tx[1], s.p.routeName, s.p.hopCount, s.p.hashSize], [0x40, 'DIRECT', 0, 2], k + ': DIRECT, path length 0x40 (no hops, 2-byte hashes)');
  });
  eq([sent.clock.plain[4], sent.clock.plain[5], sent.clock.plain.subarray(6).every((b) => b === 0)], [MR.ANON_REQ_TYPE.BASIC, 0x40, true],
    'the clock request asks for its answer with no hops at 2-byte hashes (reply path length 0x40, no path)');
  eq([sent.path.plain[0], sent.path.plain[1], toHex(sent.path.plain.subarray(2, 6))], [0x40, 0xFF, '0badc0de'],
    'the PATH tells the repeater: no hops back, 2-byte hashes, nothing bundled');
  const floodRaw = await MR.buildLogin(mc, A, B.pubKey, secret, TS + 24, true, '');
  const flood = MR.parsePacket(floodRaw);
  eq([flood.routeName, flood.hopCount, flood.hashSize, floodRaw[1]], ['FLOOD', 0, 2, 0x40],
    'the flood login (bench tools only) starts at 2-byte hashes too: every packet built here does');

  // The answers, with 2-byte hashes in their paths.
  const loginOk = concat(u32le(TS + 30), fromHex('00000000a1b2c3d402'), new Uint8Array(3));
  const resp = MR.encodePacket({ routeType: MR.ROUTE.FLOOD, payloadType: MR.PAYLOAD.RESPONSE, hashSize: 2, path: ['d4e5', 'f607'],
    payload: await MR.sealDatagram(mc, B.pubKey, A.pubKey, secret, loginOk) });
  eq(resp[1], 0x42, 'a flooded answer that took two hops at 2-byte hashes: path length 0x42');
  const r1 = await MR.readReply(mc, MR.parsePacket(resp), A, B.pubKey, secret);
  eq([MR.loginAnswer(r1) && MR.loginAnswer(r1).login.timestamp, MR.loginRoutes(r1)],
    [TS + 30, { toTarget: MR.NO_HOPS, back: { hashSize: 2, hops: ['d4e5', 'f607'] } }],
    'it opens, and the way back is its 2-byte hops');
  // The same flooded answer to a login along a hop: the route
  // picked both ways, not the hops the flood took; copies of the route.
  const viaHop = MR.loginRoutes(r1, TWO_BYTE_HOP);
  eq(viaHop, { toTarget: { hashSize: 2, hops: ['5a17'] }, back: { hashSize: 2, hops: ['5a17'] } },
    'after a login along [5a17]: [5a17] there and back, whatever way the flood came');
  viaHop.toTarget.hops.push('ffff');
  viaHop.back.hops.push('ffff');
  eq(TWO_BYTE_HOP, { hashSize: 2, hops: ['5a17'] }, 'the routes given back are copies');
  eq(MR.loginRoutes(r1, { hashSize: 2, hops: ['a1b2', 'c3d4'] }), { toTarget: { hashSize: 2, hops: ['a1b2', 'c3d4'] }, back: { hashSize: 2, hops: ['c3d4', 'a1b2'] } },
    'the way back is the way there in the other order');
  eq(MR.loginRoutes(r1, { hashSize: 1, hops: ['d4'] }), { toTarget: { hashSize: 1, hops: ['d4'] }, back: { hashSize: 1, hops: ['d4'] } },
    'both ways keep the route\'s hash size');
  eq(MR.loginRoutes(r1, MR.NO_HOPS), MR.loginRoutes(r1), 'along no hops: as with no route given');
  const pr = concat(fromHex('42' + 'a1b2' + 'c3d4'), new Uint8Array([MR.PAYLOAD.RESPONSE]), loginOk);
  const pathPkt = MR.encodePacket({ routeType: MR.ROUTE.FLOOD, payloadType: MR.PAYLOAD.PATH, hashSize: 2, path: ['c3d4', 'a1b2'],
    payload: await MR.sealDatagram(mc, B.pubKey, A.pubKey, secret, pr) });
  const r2 = await MR.readReply(mc, MR.parsePacket(pathPkt), A, B.pubKey, secret);
  eq([MR.loginRoutes(r2), MR.loginAnswer(r2) && MR.loginAnswer(r2).login.timestamp],
    [{ toTarget: { hashSize: 2, hops: ['a1b2', 'c3d4'] }, back: { hashSize: 2, hops: ['c3d4', 'a1b2'] } }, TS + 30],
    'a flooded PATH return whose path has two 2-byte hops: the route there, the way back, and the answer it carries');
  const direct = MR.encodePacket({ routeType: MR.ROUTE.DIRECT, payloadType: MR.PAYLOAD.RESPONSE, hashSize: 2, path: [],
    payload: await MR.sealDatagram(mc, B.pubKey, A.pubKey, secret, concat(u32le(TS + 22), new Uint8Array(56))) });
  const r3 = await MR.readReply(mc, MR.parsePacket(direct), A, B.pubKey, secret);
  eq([direct[1], r3 && MR.answers(r3, TS + 22), r3 && r3.via], [0x40, true, null],
    'a DIRECT answer along a stored path of no hops (0x40) opens, with no hops to learn');
}

function packets() {
  console.log('\nPacket layout');
  const p = MR.parsePacket(fromHex(EXAMPLES.statusReq));
  eq([p.routeName, p.payloadName, p.hopCount, p.hashSize, p.path, p.payloadVersion, p.transportCodes],
    ['DIRECT', 'REQ', 1, 1, ['d4'], 0, null], 'parse: route, type, path');
  const back = MR.encodePacket({ routeType: p.routeType, payloadType: p.payloadType, path: p.path, hashSize: p.hashSize, payload: p.payload });
  eq(toHex(back), EXAMPLES.statusReq, 'encode is the inverse of parse');
  const tf = MR.encodePacket({ routeType: MR.ROUTE.TRANSPORT_FLOOD, payloadType: MR.PAYLOAD.ANON_REQ,
    transportCodes: [0x1234, 0xabcd], path: ['a1b2', 'c3d4'], hashSize: 2, payload: fromHex('ff') });
  eq(toHex(tf), '1c' + '3412cdab' + '42' + 'a1b2c3d4' + 'ff', 'transport codes little-endian, two-byte hops');
  const tp = MR.parsePacket(tf);
  eq([tp.transportCodes, tp.path, tp.hashSize, tp.routeName], [[0x1234, 0xabcd], ['a1b2', 'c3d4'], 2, 'TRANSPORT_FLOOD'], 'and back');
  eq(MR.parsePacket(fromHex('02c04f')), null, 'hash-size code 3 is not a packet');
  eq(MR.parsePacket(fromHex('0203d4')), null, 'a path longer than the packet is not one');
  eq([MR.parsePacket(fromHex('00')), MR.parsePacket(fromHex('02'))], [null, null], 'one byte is not one');
  eq(MR.parsePacket(fromHex('1c1234')), null, 'transport codes cut short are not one');
  eq(MR.parsePacket(fromHex('1c12345678')), null, 'nor transport codes with no path length after them');
  eq(MR.parsePacket(concat(fromHex('0296'), new Uint8Array(66 + 10))), null, 'a path of 22 three-byte hops (66 > 64 bytes) is not one');
  eq(MR.parsePacket(fromHex('4200d4')).payloadVersion, 1, 'the payload version is the top two bits');
  eq(MR.parsePacket(concat(fromHex('0200'), new Uint8Array(185))), null, 'a payload over 184 bytes is not one');
  eq(MR.parsePacket(concat(fromHex('0200'), new Uint8Array(184))).payload.length, 184, 'one of 184 is');
  eq(MR.parsePacket(fromHex('3e00')).payloadName, 'RAW_CUSTOM', 'type names');
  eq(MR.parsePacket(fromHex('3600')).payloadName, '0xd', 'an unknown type is shown as a number');
  assert(throws(function () { MR.encodePacket({ routeType: MR.ROUTE.TRANSPORT_DIRECT, payloadType: 0 }); }), 'encode: transport route without codes');
  assert(throws(function () { MR.encodePacket({ routeType: MR.ROUTE.DIRECT, payloadType: 0, transportCodes: [1, 2] }); }), 'encode: codes on a plain route');
  assert(throws(function () { MR.encodePacket({ routeType: 2, payloadType: 0, path: ['zz'] }); }), 'encode: a hop that is not hex');
  assert(throws(function () { MR.encodePacket({ routeType: 2, payloadType: 0, path: ['d4d5'] }); }), 'encode: a hop of the wrong size');
  assert(throws(function () { MR.encodePacket({ routeType: 2, payloadType: 0, hashSize: 4 }); }), 'encode: hash size 4');
  assert(throws(function () { MR.encodePacket({ routeType: 2, payloadType: 0, hashSize: 2, path: new Array(33).fill('a1b2') }); }), 'encode: a path over 64 bytes');
  assert(throws(function () { MR.encodePacket({ routeType: 2, payloadType: 0, payload: new Uint8Array(185) }); }), 'encode: a payload over 184 bytes');
  assert(throws(function () { MR.encodePacket({ routeType: 2, payloadType: 0, path: new Array(64).fill('a1') }); }),
    'encode: 64 hops (the length byte holds 63)');
  const full = MR.encodePacket({ routeType: 2, payloadType: 0, hashSize: 2, path: new Array(32).fill('a1b2'), payload: new Uint8Array(184) });
  const fp = MR.parsePacket(full);
  eq([fp.hopCount, fp.hashSize, fp.payload.length], [32, 2, 184], 'encode: a 64-byte path and a 184-byte payload, the largest there is');
}

function plaintexts() {
  console.log('\nWhat goes inside the encryption');
  eq(toHex(MR.requestPlaintext(7, MR.REQ_TYPE_GET_TELEMETRY_DATA, RAND)), '07000000' + '03' + '00000000' + 'a1b2c3d4',
    'a request: tag | type | 4 reserved (0: everything allowed) | 4 random');
  assert(throws(function () { MR.requestPlaintext(7, 1, new Uint8Array(3)); }), 'a request needs 4 random bytes');
  eq(toHex(MR.pathPlaintext(0x41, fromHex('a1b2'), RAND)), '41a1b2ff' + 'a1b2c3d4', 'a path return: len | path | 0xFF | random');
  assert(throws(function () { MR.pathPlaintext(0x02, fromHex('a1'), RAND); }), 'a path return checks its length byte');
  assert(throws(function () { MR.pathPlaintext(0xc0, new Uint8Array(0), RAND); }), 'and refuses hash-size code 3');
  assert(throws(function () { MR.anonRequestPlaintext(TS, 0x20, 0, null); }), 'an anonymous request type below 0x20 only (above is a login)');
  assert(throws(function () { MR.anonRequestPlaintext(TS, 0, 0, null); }), 'and above 0');
  assert(throws(function () { MR.anonRequestPlaintext(TS, 3, 0x01, null); }), 'its reply path must match its length byte');
  eq(toHex(MR.cliPlaintext(TS, 'ver')), toHex(u32le(TS)) + '04' + '766572', 'a CLI command: timestamp | type 1 << 2 | text');
  eq(MR.parseCliReply(concat(u32le(9), fromHex('04'), MC.utf8('v1.19'), new Uint8Array(6))),
    { timestamp: 9, txtType: 1, attempt: 0, text: 'v1.19', padded: true, utf8: true }, 'a CLI reply, padding cut');
  eq(MR.parseCliReply(fromHex('0900000004')), null, 'a CLI reply with no text is not one');
  eq(toHex(MR.cliPlaintext(TS, 'ver', MR.TXT_TYPE_CLI_COMMAND)), toHex(u32le(TS)) + '0c' + '766572',
    'a CLI command typed TXT_TYPE_CLI_COMMAND: type 3 << 2');
  eq([MR.TXT_TYPE_CLI_DATA, MR.TXT_TYPE_CLI_COMMAND, MR.MAX_TEXT_LEN], [1, 3, 160], 'the text types and the longest text (TxtDataHelpers.h, BaseChatMesh.h)');
  const shape = (hex) => { const r = MR.parseCliReply(fromHex(hex)); return [r.attempt, r.padded, r.utf8, r.text]; };
  eq(shape('09000000' + '05' + '4f4b' + '00'.repeat(9)), [1, true, true, 'OK'], 'the attempt is the low two bits');
  eq(shape('09000000' + '04' + '4f4b' + '00'.repeat(15)), [0, true, true, 'OK'], 'fifteen zeros of padding still pad');
  eq(shape('09000000' + '04' + '4f4b' + '00'.repeat(16)), [0, false, true, 'OK'], 'a whole block of zeros does not');
  eq(shape('09000000' + '04' + '4f4b' + '00' + '41' + '00'.repeat(8)), [0, false, true, 'OK'], 'nor text after the padding starts');
  eq(shape('09000000' + '04' + '4f4b'.repeat(5) + '4f'), [0, true, true, 'OKOKOKOKOKO'], 'text up to the end of the block, no zeros: padded');
  eq(shape('09000000' + '04' + '4fff4b' + '00'.repeat(8)).slice(0, 3), [0, true, false], 'a byte that is not UTF-8: not utf8');
  eq(MR.parsePathReturn(fromHex('01aa')), null, 'a path return without its extra type is not one');
  const pr = MR.parsePathReturn(fromHex('01aaff'));
  eq([pr.hashSize, toHex(pr.path), pr.extraType, pr.extra.length], [1, 'aa', 0x0F, 0], 'one with it: the reserved upper bits are masked off');
}

function answers() {
  console.log('\nAnswers');
  const ok = concat(u32le(TS), fromHex('00' + '00' + '00' + '00' + 'a1b2c3d4' + '03'));
  eq(MR.parseLoginResponse(ok), { timestamp: TS, isAdmin: false, permissions: 0, role: 'guest', firmwareLevel: 3 }, 'a guest login answer');
  const admin = Uint8Array.from(ok);
  admin[6] = 1;
  admin[7] = 3;
  eq([MR.parseLoginResponse(admin).isAdmin, MR.parseLoginResponse(admin).role], [true, 'admin'], 'an admin one');
  const ro = Uint8Array.from(ok);
  ro[7] = 0x41;
  eq(MR.parseLoginResponse(ro).role, 'read-only', 'the role is the low two bits of the permissions');
  const notOk = Uint8Array.from(ok);
  notOk[4] = 1;
  eq(MR.parseLoginResponse(notOk), null, 'a login that is not OK');
  eq(MR.parseLoginResponse(ok.subarray(0, 12)), null, 'a short one');

  const stats = new Uint8Array(56);
  const v = new DataView(stats.buffer);
  v.setUint16(0, 4123, true); v.setUint16(2, 2, true); v.setInt16(4, -118, true); v.setInt16(6, -97, true);
  v.setUint32(8, 1000, true); v.setUint32(12, 500, true); v.setUint32(16, 77, true); v.setUint32(20, 90061, true);
  v.setUint32(24, 11, true); v.setUint32(28, 12, true); v.setUint32(32, 13, true); v.setUint32(36, 14, true);
  v.setUint16(40, 3, true); v.setInt16(42, -26, true); v.setUint16(44, 5, true); v.setUint16(46, 6, true);
  v.setUint32(48, 88, true); v.setUint32(52, 4, true);
  eq(MR.parseStatus(concat(u32le(42), stats)), {
    tag: 42, battMilliVolts: 4123, txQueueLen: 2, noiseFloor: -118, lastRssi: -97, packetsRecv: 1000, packetsSent: 500,
    airTimeSecs: 77, upTimeSecs: 90061, sentFlood: 11, sentDirect: 12, recvFlood: 13, recvDirect: 14, errEvents: 3,
    lastSnr: -6.5, directDups: 5, floodDups: 6, rxAirTimeSecs: 88, recvErrors: 4,
  }, 'a status answer: RepeaterStats, SNR in quarter dB');
  eq(MR.parseStatus(new Uint8Array(59)), null, 'a short status answer');
  eq(MR.parseClockResponse(concat(u32le(5), u32le(TS), fromHex('81'))),
    { tag: 5, clock: TS, features: 0x81, bridge: 'uart', forwardingDisabled: true }, 'a clock answer with its features');
  eq(MR.parseClockResponse(concat(u32le(5), u32le(TS), fromHex('03'))).bridge, 'esp-now', 'an ESP-NOW bridge');
  eq(MR.parseClockResponse(concat(u32le(5), u32le(TS))), null, 'a clock answer without features');
}

async function replies(A, B, secret) {
  console.log('\nReading the repeater\'s replies');
  const loginOk = concat(u32le(TS), fromHex('00000000a1b2c3d403'), new Uint8Array(3));
  // A flooded RESPONSE: the answer to a first login, from a client with no out_path.
  const resp = MR.encodePacket({ routeType: MR.ROUTE.FLOOD, payloadType: MR.PAYLOAD.RESPONSE, path: ['d4', 'e5'],
    payload: await MR.sealDatagram(mc, B.pubKey, A.pubKey, secret, loginOk) });
  const r1 = await MR.readReply(mc, MR.parsePacket(resp), A, B.pubKey, secret);
  eq([r1 && toHex(r1.response.subarray(0, 13)), r1 && r1.via], [toHex(loginOk.subarray(0, 13)), { hashSize: 1, hops: ['d4', 'e5'] }],
    'a flooded RESPONSE opens, with the hops it took');
  const la = MR.loginAnswer(r1);
  eq([la.login.role, MR.loginRoutes(la.reply)], ['guest', { toTarget: MR.NO_HOPS, back: { hashSize: 1, hops: ['d4', 'e5'] } }],
    'a login answer and its routes: the way back is the hops it took');
  // A flooded PATH return that carries the RESPONSE, for a flooded login.
  const pr = concat(fromHex('02' + 'c1d2'), new Uint8Array([MR.PAYLOAD.RESPONSE]), loginOk);
  const pathPkt = MR.encodePacket({ routeType: MR.ROUTE.FLOOD, payloadType: MR.PAYLOAD.PATH, path: ['d2', 'c1'],
    payload: await MR.sealDatagram(mc, B.pubKey, A.pubKey, secret, pr) });
  const r2 = await MR.readReply(mc, MR.parsePacket(pathPkt), A, B.pubKey, secret);
  eq(MR.loginRoutes(r2), { toTarget: { hashSize: 1, hops: ['c1', 'd2'] }, back: { hashSize: 1, hops: ['d2', 'c1'] } },
    'a PATH return gives the way to the target');
  assert(MR.loginAnswer(r2) && MR.loginAnswer(r2).login.firmwareLevel === 3, 'and the login answer it carries');
  // Its own random bytes: with RAND it would be the very block A sealed in
  // the PATH example, which readReply refuses as our own echo.
  const noExtra = concat(fromHex('00'), new Uint8Array([0xFF]), fromHex('5e6f7a8b'));
  const r3 = await MR.readReply(mc, MR.parsePacket(MR.encodePacket({ routeType: MR.ROUTE.DIRECT, payloadType: MR.PAYLOAD.PATH,
    payload: await MR.sealDatagram(mc, B.pubKey, A.pubKey, secret, noExtra) })), A, B.pubKey, secret);
  eq([r3.response, r3.via, MR.loginAnswer(r3)], [null, null, null], 'a PATH return with nothing bundled answers nothing');
  // The answer to a request carries its tag.
  const statusAnswer = await MR.readReply(mc, MR.parsePacket(MR.encodePacket({ routeType: MR.ROUTE.DIRECT, payloadType: MR.PAYLOAD.RESPONSE,
    payload: await MR.sealDatagram(mc, B.pubKey, A.pubKey, secret, concat(u32le(9001), new Uint8Array(56))) })), A, B.pubKey, secret);
  eq([MR.answers(statusAnswer, 9001), MR.answers(statusAnswer, 9002), MR.answers({ response: null }, 9001),
    MR.answers({ response: fromHex('2923') }, 9001)], [true, false, false, false], 'an answer matches only its own request\'s tag');
  // A CLI reply.
  const cli = await MR.readReply(mc, MR.parsePacket(MR.encodePacket({ routeType: MR.ROUTE.DIRECT, payloadType: MR.PAYLOAD.TXT_MSG,
    payload: await MR.sealDatagram(mc, B.pubKey, A.pubKey, secret, concat(u32le(TS), fromHex('04'), MC.utf8('01|v1.19'))) })), A, B.pubKey, secret);
  eq(cli.cli.text, '01|v1.19', 'a CLI reply');
  // What is skipped.
  const C = await mc.identityFromSeed(fromHex('c0'.repeat(32)));
  const other = await mc.sharedSecret(C, A.pubKey);
  const fromC = MR.parsePacket(MR.encodePacket({ routeType: MR.ROUTE.DIRECT, payloadType: MR.PAYLOAD.RESPONSE,
    payload: await MR.sealDatagram(mc, C.pubKey, A.pubKey, other, loginOk) }));
  eq(await MR.readReply(mc, fromC, A, B.pubKey, secret), null, 'a reply from another node');
  const forged = MR.parsePacket(MR.encodePacket({ routeType: MR.ROUTE.DIRECT, payloadType: MR.PAYLOAD.RESPONSE,
    payload: concat(fromHex(toHex(A.pubKey).slice(0, 2) + toHex(B.pubKey).slice(0, 2)), await mc.encryptThenMac(other, loginOk)) }));
  eq(await MR.readReply(mc, forged, A, B.pubKey, secret), null, 'the right hashes with a wrong MAC');
  const req = MR.parsePacket(MR.encodePacket({ routeType: MR.ROUTE.DIRECT, payloadType: MR.PAYLOAD.REQ,
    payload: await MR.sealDatagram(mc, B.pubKey, A.pubKey, secret, loginOk) }));
  eq(await MR.readReply(mc, req, A, B.pubKey, secret), null, 'a REQ is not a reply');
  eq(await MR.readReply(mc, null, A, B.pubKey, secret), null, 'nothing');
  eq(await MR.openDatagram(mc, fromHex('0000'), A.pubKey, B.pubKey, secret), null, 'a payload too short to hold a block');
  eq(MR.routeToBytes({ hashSize: 2, hops: ['a1b2', 'c3d4'] }).pathLenByte, 0x42, 'routes: the length byte');
  eq(MR.routeFromBytes(0x42, fromHex('a1b2c3d4')), { hashSize: 2, hops: ['a1b2', 'c3d4'] }, 'routes: back');
  eq(MR.routeFromBytes(0x3f, new Uint8Array(63)).hops.length, 63, 'routes: up to 63 hops');

  // A TRANSPORT_FLOOD copy is flooded too.
  const tf = await MR.readReply(mc, MR.parsePacket(MR.encodePacket({ routeType: MR.ROUTE.TRANSPORT_FLOOD, payloadType: MR.PAYLOAD.RESPONSE,
    transportCodes: [1, 2], path: ['d4'], payload: await MR.sealDatagram(mc, B.pubKey, A.pubKey, secret, loginOk) })), A, B.pubKey, secret);
  eq(tf && tf.via, { hashSize: 1, hops: ['d4'] }, 'a TRANSPORT_FLOOD reply keeps the hops it took');
  // A PATH that opens but is not a path return (hash-size code 3).
  const badPath = MR.parsePacket(MR.encodePacket({ routeType: MR.ROUTE.DIRECT, payloadType: MR.PAYLOAD.PATH,
    payload: await MR.sealDatagram(mc, B.pubKey, A.pubKey, secret, fromHex('c1')) }));
  eq(await MR.readReply(mc, badPath, A, B.pubKey, secret), null, 'a PATH that opens to no path return');
  eq(MR.answers(statusAnswer, 9000), false, 'and not an earlier tag');

  // Our own packets relabelled as the target's replies: the hash bytes
  // swapped (an ANON_REQ's 32-byte key dropped) and the type changed. The MAC
  // covers neither, and both sides seal with one secret, so they would open
  // and pass the format and tag checks.
  const reflected = async function (tx, type) {
    const p = MR.parsePacket(tx);
    const sealed = p.payloadType === MR.PAYLOAD.ANON_REQ ? p.payload.subarray(33) : p.payload.subarray(2);
    const payload = concat(new Uint8Array([A.pubKey[0], B.pubKey[0]]), sealed);
    return MR.readReply(mc, MR.parsePacket(MR.encodePacket({ routeType: MR.ROUTE.FLOOD, payloadType: type, payload: payload })), A, B.pubKey, secret);
  };
  const sent = {
    login: await MR.buildLogin(mc, A, B.pubKey, secret, TS + 10, false, ''),
    clock: await MR.buildAnonRequest(mc, A, B.pubKey, secret, MR.NO_HOPS, TS + 11, MR.ANON_REQ_TYPE.BASIC, MR.NO_HOPS),
    telemetry: await MR.buildRequest(mc, A, B.pubKey, secret, MR.NO_HOPS, TS + 12, MR.REQ_TYPE_GET_TELEMETRY_DATA, fromHex('0badc0de')),
    cli: await MR.buildCli(mc, A, B.pubKey, secret, MR.NO_HOPS, TS + 13, '01|ver'),
    path: await MR.buildPath(mc, A, B.pubKey, secret, MR.NO_HOPS, { hashSize: 1, hops: ['aa', 'bb'] }, fromHex('feedf00d')),
  };
  eq([await reflected(sent.login, MR.PAYLOAD.RESPONSE), await reflected(sent.clock, MR.PAYLOAD.RESPONSE),
    await reflected(sent.telemetry, MR.PAYLOAD.RESPONSE), await reflected(sent.cli, MR.PAYLOAD.TXT_MSG),
    await reflected(sent.path, MR.PAYLOAD.PATH)], [null, null, null, null, null],
  'our own login, clock request, request, CLI command and PATH, relabelled as replies, are refused');
  // One of our blocks spliced in front of another, with a MAC that matches
  // (the test knows the secret; an attacker would need 65 536 tries).
  const ourBlock = MR.parsePacket(sent.telemetry).payload.subarray(4, 20);
  const freshBlock = (await mc.encryptThenMac(secret, new Uint8Array(16).fill(7))).subarray(2);
  const spliced = concat(ourBlock, freshBlock);
  const mac = (await require('./tools/gateway-proto/node-provider').hmacSha256(secret, spliced)).subarray(0, 2);
  const splicedPkt = MR.parsePacket(MR.encodePacket({ routeType: MR.ROUTE.DIRECT, payloadType: MR.PAYLOAD.RESPONSE,
    payload: concat(new Uint8Array([A.pubKey[0], B.pubKey[0]]), mac, spliced) }));
  eq(await MR.readReply(mc, splicedPkt, A, B.pubKey, secret), null, 'and so is one of our blocks spliced into another packet');
  const v1 = MR.encodePacket({ routeType: MR.ROUTE.DIRECT, payloadType: MR.PAYLOAD.RESPONSE, payloadVersion: 1,
    payload: await MR.sealDatagram(mc, B.pubKey, A.pubKey, secret, concat(u32le(31337), new Uint8Array(8))) });
  eq(await MR.readReply(mc, MR.parsePacket(v1), A, B.pubKey, secret), null, 'a payload version other than 0 (the firmware drops it)');

  // Our own PATH or TXT_MSG heard back looks like the target's reply when
  // the two one-byte hashes are the same: both sides seal with one secret.
  const twin = { pubKey: Uint8Array.from(B.pubKey) };
  twin.pubKey[1] ^= 1;
  let refused = false;
  try { await MR.readReply(mc, null, twin, B.pubKey, secret); } catch (e) { refused = /newIdentityFor/.test(e.message); }
  assert(refused, 'an identity that shares the target\'s hash is refused, not read');
  const cand = (pub) => ({ pubKey: fromHex(pub), prvKey: new Uint8Array(64).fill(7), seed: new Uint8Array(32).fill(9) });
  const ids = [cand('4f01'), cand('4f02'), cand('5003')];
  const made = ids.slice();
  const fake = { newIdentity: async function () { return ids.shift(); } };
  eq(toHex((await MR.newIdentityFor(fake, B.pubKey)).pubKey), '5003', 'newIdentityFor skips keys with the target\'s hash (4f)');
  eq(made.map((c) => c.prvKey.every((b) => b === 0) && c.seed.every((b) => b === 0)), [true, true, false],
    'and zeroes the keys it skips, not the one it returns');
  let gaveUp = false;
  try { await MR.newIdentityFor({ newIdentity: async function () { return cand('4f'); } }, B.pubKey); } catch (e) { gaveUp = true; }
  assert(gaveUp, 'and gives up rather than loop for ever');
  const real = await MR.newIdentityFor(mc, B.pubKey);
  assert(real.pubKey.length === 32 && real.pubKey[0] !== B.pubKey[0] && real.prvKey.length === 64, 'a real one has its own hash');
}

// electroniccats/CayenneLPP 1.6.1, compiled natively (lpp.add…(channel, value)).
const LPP = [
  ['guest base: addVoltage(1, 4.123), addTemperature(1, 31.4)', '0174019c0167013a',
    [[1, 'voltage', 4.12], [1, 'temperature', 31.4]]],
  ['cold: 3.97 V, -5.3 °C', '0174018d0167ffcb', [[1, 'voltage', 3.97], [1, 'temperature', -5.3]]],
  ['gps', '0188087ed901eaf300109a', [[1, 'gps', { lat: 55.6761, lon: 12.5683, alt: 42.5 }]]],
  ['gps, negative', '0188fad500e8ed63fffb2e', [[1, 'gps', { lat: -33.8688, lon: -151.2093, alt: -12.34 }]]],
  ['environment', '026700d902685b027327940279fff9',
    [[2, 'temperature', 21.7], [2, 'humidity', 45.5], [2, 'pressure', 1013.2], [2, 'altitude', -7]]],
  ['power monitor', '037404ed0375020003800006', [[3, 'voltage', 12.61], [3, 'current', 0.512], [3, 'power', 6]]],
  ['misc', '0465032c047857047d019f0482000004d2',
    [[4, 'luminosity', 812], [4, 'percentage', 87], [4, 'concentration', 415], [4, 'distance', 1.234]]],
  ['motion', '0571000cfc2b01f405860096ff1f0000',
    [[5, 'accelerometer', { x: 0.012, y: -0.981, z: 0.5 }], [5, 'gyrometer', { x: 1.5, y: -2.25, z: 0 }]]],
  ['big unsigned', '06856b135017067633d551500664ee6b2800',
    [[6, 'time', 1796427799], [6, 'frequency', 869618000], [6, 'generic', 4000000000]]],
  ['digital and analog', '070001070100076601078e010702ff83070300fa',
    [[7, 'digital_in', 1], [7, 'digital_out', 0], [7, 'presence', 1], [7, 'switch', 1], [7, 'analog_in', -1.25], [7, 'analog_out', 2.5]]],
  ['energy, direction, colour', '0883000030390884010e0887ff8000',
    [[8, 'energy', 12.345], [8, 'direction', 270], [8, 'colour', { r: 255, g: 128, b: 0 }]]],
];

function close(a, b) {
  if (typeof a === 'number') return typeof b === 'number' && Math.abs(a - b) < 1e-9;
  return a && b && Object.keys(b).every(function (k) { return Math.abs(a[k] - b[k]) < 1e-9; }) && Object.keys(a).length === Object.keys(b).length;
}

function telemetry() {
  console.log('\nCayenne LPP telemetry');
  for (const [name, hex, want] of LPP) {
    const got = MR.decodeLpp(fromHex(hex));
    const ok = got.complete && got.fields.length === want.length && got.fields.every(function (f, i) {
      return f.channel === want[i][0] && f.name === want[i][1] && close(f.value, want[i][2]);
    });
    assert(ok, name + (ok ? '' : ' (got ' + JSON.stringify(got) + ')'));
  }
  const padded = concat(u32le(77), fromHex(LPP[0][1]), new Uint8Array(8));
  const t = MR.parseTelemetry(padded);
  eq([t.tag, t.complete, t.fields.length], [77, true, 2], 'a telemetry answer: tag | LPP | zero padding (channel 0 ends it)');
  eq(MR.decodeLpp(fromHex('0174019c0199ffff')), { fields: [{ channel: 1, type: 116, name: 'voltage', value: 4.12 }], complete: false },
    'an unknown type stops the decoding and keeps what came before');
  eq(MR.decodeLpp(fromHex('0174019c0167')).complete, false, 'so does a field cut short');
  eq(MR.decodeLpp(new Uint8Array(0)), { fields: [], complete: true }, 'nothing is complete and empty');
  eq([MR.decodeLpp(fromHex('00')), MR.decodeLpp(fromHex('01'))], [{ fields: [], complete: true }, { fields: [], complete: false }],
    'a lone byte is not a field: padding if zero, else not complete');
  eq(['0174019c0000ff00', '0174019c00000001', '0174019c01'].map(function (h) { return MR.decodeLpp(fromHex(h)); }),
    [0, 1, 2].map(function () { return { fields: [{ channel: 1, type: 116, name: 'voltage', value: 4.12 }], complete: false }; }),
    'what follows the fields must be zero padding (as internal/gateway/telemetry.go): a block from elsewhere is not complete');
  eq(MR.decodeLpp(fromHex('0167800001677fff')).fields.map(function (f) { return f.value; }), [-3276.8, 3276.7],
    'two\'s complement at the boundary: 0x8000 is the most negative, 0x7fff the most positive');
  eq(MR.parseTelemetry(fromHex('010203')), null, 'an answer shorter than a tag');
}

// The echo guard's memory is bounded: per key the newest 4096 blocks, and
// the 16 keys that sealed most recently first. A block it forgot opens again
// (a reply that old matches no pending request anyway).
// handleRequest(REQ_TYPE_GET_ACCESS_LIST): tag | (6-byte prefix | perms)*,
// zero padded to the cipher's block.
function accessLists() {
  console.log('\nAccess lists');
  const pad = (b) => concat(b, new Uint8Array((16 - (b.length % 16)) % 16));
  const tag = u32le(TS);
  const one = pad(concat(tag, fromHex('aabbccddeeff03')));
  eq(MR.parseAccessList(one), { tag: TS, entries: [{ prefix: 'aabbccddeeff', perms: 3, admin: true }] }, 'one entry, padded');
  const two = pad(concat(tag, fromHex('aabbccddeeff03' + '00112233445501')));
  eq(MR.parseAccessList(two).entries.map((e) => [e.prefix, e.perms, e.admin]), [['aabbccddeeff', 3, true], ['001122334455', 1, false]],
    'a prefix may start with zeros; read-only is not admin');
  eq(MR.parseAccessList(pad(concat(tag, fromHex('aabbccddeeff07')))).entries[0].admin, true, 'admin is the low two bits');
  eq(MR.parseAccessList(pad(concat(tag, fromHex('aabbccddeeff04')))).entries[0].admin, false, 'an upper bit with the guest role is not admin');
  eq(MR.parseAccessList(concat(tag, fromHex('aabbccddeeff03'.repeat(4)), new Uint8Array(15))).entries.length, 4, '15 bytes of padding');
  eq(MR.REQ_TYPE_GET_ACCESS_LIST, 5, 'the request type (simple_repeater/MyMesh.cpp)');
  const max = pad(concat(tag, fromHex('aabbccddeeff03'.repeat(23))));
  eq(MR.parseAccessList(max).entries.length, 23, '23 entries');
  const bad = {
    'nothing': null,
    'a tag alone': pad(tag),
    'a partial entry': pad(concat(tag, fromHex('aabbccddeeff03aabb'))),
    'permissions 0 inside': pad(concat(tag, fromHex('aabbccddeeff00' + '00112233445503'))),
    '24 entries': pad(concat(tag, fromHex('aabbccddeeff03'.repeat(24)))),
    'a whole block of padding': concat(pad(concat(tag, fromHex('aabbccddeeff03'))), new Uint8Array(16)),
    'exactly one block of padding': concat(tag, fromHex('aabbccddeeff03'.repeat(4)), new Uint8Array(16)),
    'too short': fromHex('01020304aabbcc'),
  };
  Object.keys(bad).forEach((k) => eq(MR.parseAccessList(bad[k]), null, 'refused: ' + k));
  eq(MR.accessListHex([{ prefix: 'aabbccddeeff', perms: 3 }, { prefix: '001122334455', perms: 129 }]), 'aabbccddeeff03' + '00112233445581', 'the wire form');
}

async function echoGuardLimits(B, secret) {
  console.log('\nEcho guard limits');
  const answer = concat(u32le(TS), fromHex('00000000a1b2c3d403'), new Uint8Array(3)); // a login answer, one block
  const keyFrom = function (n) { const k = new Uint8Array(32).fill(0x30); k[0] = B.pubKey[0] ^ 0x80; k[31] = n; k[30] = n >> 8; return { pubKey: k }; };
  const echo = async function (me, sealed) {
    const pkt = MR.parsePacket(MR.encodePacket({ routeType: MR.ROUTE.DIRECT, payloadType: MR.PAYLOAD.RESPONSE,
      payload: concat(new Uint8Array([me.pubKey[0], B.pubKey[0]]), sealed.subarray(2)) }));
    return MR.readReply(mc, pkt, me, B.pubKey, secret);
  };
  const blocks = function (from, n) { // n distinct blocks
    const out = new Uint8Array(n * 16);
    for (let i = 0; i < n; i++) out.set(u32le(from + i), i * 16 + 4);
    return out;
  };
  const me = keyFrom(1);
  const first = await MR.sealDatagram(mc, me.pubKey, B.pubKey, secret, answer);
  await MR.sealDatagram(mc, me.pubKey, B.pubKey, secret, blocks(0, 4095));
  eq(await echo(me, first), null, 'a key\'s 4096 newest blocks are remembered');
  await MR.sealDatagram(mc, me.pubKey, B.pubKey, secret, blocks(4095, 1));
  assert(await echo(me, first) !== null, 'the 4097th block pushes out the oldest');

  const k0 = keyFrom(100);
  const k0Sealed = await MR.sealDatagram(mc, k0.pubKey, B.pubKey, secret, answer);
  for (let n = 101; n <= 115; n++) await MR.sealDatagram(mc, keyFrom(n).pubKey, B.pubKey, secret, answer);
  eq(await echo(k0, k0Sealed), null, 'a key is remembered while 15 newer keys sealed');
  await MR.sealDatagram(mc, keyFrom(116).pubKey, B.pubKey, secret, answer);
  assert(await echo(k0, k0Sealed) !== null, 'a 16th newer key pushes out the oldest');
}

(async function () {
  const A = await mc.identityFromSeed(fromHex(SEED_A));
  const B = await mc.identityFromSeed(fromHex(SEED_B));
  const secret = await mc.sharedSecret(A, B.pubKey);
  await examples(A, B, secret);
  await zeroHopWidth(A, B, secret);
  packets();
  plaintexts();
  answers();
  await replies(A, B, secret);
  await echoGuardLimits(B, secret);
  accessLists();
  telemetry();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed > 0) process.exit(1);
})().catch(function (e) {
  console.error('test crashed: ' + (e && e.stack || e));
  process.exit(1);
});
