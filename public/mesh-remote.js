/* mesh-remote.js — the packets a remote-access client exchanges with a
 * repeater through the gateway downlink (docs/specs/gateway-downlink.md,
 * packet layout, the payloads inside the encryption, sealing and
 * opening them, and the Cayenne LPP telemetry decoder. Pure: Uint8Array in,
 * plain objects out; the cryptography comes in as `mc`
 * (MeshCrypto.createMeshCrypto).
 * IIFE attaching window.MeshRemote; module.exports under Node (tests and
 * tools/gateway-proto use this same file). Needs mesh-crypto.js first.
 *
 * Firmware sources this follows:
 *   docs/packet_format.md, docs/payloads.md   packet layout
 *   src/Mesh.cpp                       createAnonDatagram, createDatagram, createPathReturn
 *   src/helpers/BaseChatMesh.cpp       sendLogin, sendRequest
 *   examples/simple_repeater/MyMesh.*  handleLoginReq, handleRequest, RepeaterStats
 *   electroniccats/CayenneLPP 1.6.1    the telemetry encoding (the library the firmware builds with)
 */
(function () {
  'use strict';

  var MC = typeof window !== 'undefined' ? window.MeshCrypto : require('./mesh-crypto.js');
  if (!MC) throw new Error('mesh-remote.js: MeshCrypto missing, load mesh-crypto.js first');
  var concat = MC.concat;
  var toHex = MC.toHex;
  var fromHex = MC.fromHex;
  var u32le = MC.u32le;
  var readU32le = MC.readU32le;
  var readU16le = MC.readU16le;
  var readI16le = MC.readI16le;
  var utf8 = MC.utf8;

  // --- packets: [header][transport codes (4, optional)][path length][path][payload] ---

  var ROUTE = { TRANSPORT_FLOOD: 0, FLOOD: 1, DIRECT: 2, TRANSPORT_DIRECT: 3 };
  var ROUTE_NAMES = ['TRANSPORT_FLOOD', 'FLOOD', 'DIRECT', 'TRANSPORT_DIRECT'];
  var PAYLOAD = {
    REQ: 0x00, RESPONSE: 0x01, TXT_MSG: 0x02, ACK: 0x03, ADVERT: 0x04,
    GRP_TXT: 0x05, GRP_DATA: 0x06, ANON_REQ: 0x07, PATH: 0x08, TRACE: 0x09,
    MULTIPART: 0x0A, CONTROL: 0x0B, RAW_CUSTOM: 0x0F,
  };
  var PAYLOAD_NAMES = {};
  Object.keys(PAYLOAD).forEach(function (k) { PAYLOAD_NAMES[PAYLOAD[k]] = k; });
  var MAX_PATH_SIZE = 64;
  var MAX_PACKET_PAYLOAD = 184;

  function hasTransportCodes(routeType) {
    return routeType === ROUTE.TRANSPORT_FLOOD || routeType === ROUTE.TRANSPORT_DIRECT;
  }

  // Returns null for anything that is not a well-formed packet. path is a
  // list of hex hashes; payload is a view into raw.
  function parsePacket(raw) {
    if (!raw || raw.length < 2) return null;
    var header = raw[0];
    var routeType = header & 0x03;
    var payloadType = (header >> 2) & 0x0F;
    var i = 1;
    var transportCodes = null;
    if (hasTransportCodes(routeType)) {
      if (raw.length < i + 4 + 1) return null;
      transportCodes = [readU16le(raw, i), readU16le(raw, i + 2)];
      i += 4;
    }
    var pathLength = raw[i++];
    var hopCount = pathLength & 0x3F;
    var hashSizeCode = (pathLength >> 6) & 0x03;
    if (hashSizeCode === 3) return null; // reserved
    var hashSize = hashSizeCode + 1;
    var pathBytes = hopCount * hashSize;
    if (pathBytes > MAX_PATH_SIZE || raw.length < i + pathBytes) return null;
    var path = [];
    for (var h = 0; h < hopCount; h++) path.push(toHex(raw.subarray(i + h * hashSize, i + (h + 1) * hashSize)));
    i += pathBytes;
    var payload = raw.subarray(i);
    if (payload.length > MAX_PACKET_PAYLOAD) return null;
    return {
      header: header, routeType: routeType, payloadType: payloadType, payloadVersion: (header >> 6) & 0x03,
      routeName: ROUTE_NAMES[routeType],
      payloadName: PAYLOAD_NAMES[payloadType] || ('0x' + payloadType.toString(16)),
      transportCodes: transportCodes, hashSize: hashSize, hopCount: hopCount, path: path, payload: payload,
    };
  }

  // The inverse of parsePacket. Throws on anything the firmware would not accept.
  function encodePacket(p) {
    var routeType = p.routeType & 0x03;
    var hashSize = p.hashSize || 1;
    var path = p.path || [];
    var payload = p.payload || new Uint8Array(0);
    if (hashSize < 1 || hashSize > 3) throw new Error('path hash size must be 1 to 3');
    if (path.length > 63 || path.length * hashSize > MAX_PATH_SIZE) throw new Error('path too long');
    if (payload.length > MAX_PACKET_PAYLOAD) throw new Error('payload too long');
    var parts = [new Uint8Array([((p.payloadVersion || 0) & 0x03) << 6 | (p.payloadType & 0x0F) << 2 | routeType])];
    if (hasTransportCodes(routeType)) {
      var codes = p.transportCodes;
      if (!codes || codes.length !== 2) throw new Error('this route type needs two transport codes');
      parts.push(new Uint8Array([codes[0] & 0xFF, (codes[0] >> 8) & 0xFF, codes[1] & 0xFF, (codes[1] >> 8) & 0xFF]));
    } else if (p.transportCodes) {
      throw new Error('this route type carries no transport codes');
    }
    parts.push(new Uint8Array([(hashSize - 1) << 6 | path.length]));
    path.forEach(function (hop) {
      var bytes = fromHex(String(hop));
      if (bytes.length !== hashSize) throw new Error('bad path hash: ' + hop);
      parts.push(bytes);
    });
    parts.push(payload);
    return concat.apply(null, parts);
  }

  // --- what goes inside the encryption ---

  var REQ_TYPE_GET_STATUS = 0x01;
  var REQ_TYPE_GET_TELEMETRY_DATA = 0x03;
  var REQ_TYPE_GET_ACCESS_LIST = 0x05; // admins only (simple_repeater/MyMesh.cpp)
  var ANON_REQ_TYPE = { REGIONS: 0x01, OWNER: 0x02, BASIC: 0x03 }; // BASIC: just the clock
  var TXT_TYPE_CLI_DATA = 1; // src/helpers/TxtDataHelpers.h: a CLI command or reply
  var TXT_TYPE_CLI_COMMAND = 3; // a CLI command only: never a reply
  var MAX_TEXT_LEN = 160; // BaseChatMesh.h: the longest text a companion sends
  var RESP_SERVER_LOGIN_OK = 0;
  var MAX_LOGIN_PASSWORD = 15; // BaseChatMesh::sendLogin sends at most 15 bytes
  var NO_EXTRA = 0xFF; // createPathReturn's dummy extra type
  var ROLE_NAMES = ['guest', 'read-only', 'read-write', 'admin']; // PERM_ACL_* in ClientACL.h

  // A login: timestamp | password. A blank password is the timestamp alone:
  // the zero padding of the last cipher block ends the string. The password
  // may be text or bytes (bytes let a caller zero it after use).
  // A password given as bytes belongs to the caller and is left alone; the
  // bytes made here from text are zeroed once copied.
  function loginPlaintext(timestamp, password) {
    var own = !(password instanceof Uint8Array);
    var pw = own ? utf8(password || '') : password;
    try {
      return concat(u32le(timestamp), pw.subarray(0, MAX_LOGIN_PASSWORD));
    } finally {
      if (own) pw.fill(0);
    }
  }

  // A CLI command (TXT_MSG, admins only, MyMesh::onPeerDataRecv): timestamp |
  // text type in the upper six bits, attempt 0 | the command. The timestamp
  // must not be below the one before it from this key (equal is a retry,
  // which gets no reply). txtType: TXT_TYPE_CLI_DATA (the default, as the
  // bench tools send) or TXT_TYPE_CLI_COMMAND.
  function cliPlaintext(timestamp, text, txtType) {
    var t = txtType === undefined ? TXT_TYPE_CLI_DATA : txtType;
    return concat(u32le(timestamp), new Uint8Array([t << 2]), utf8(text));
  }

  // The repeater's CLI answer: its own timestamp | text type and attempt |
  // text, zero padded. padded: the text is followed only by zeros, fewer
  // than one cipher block of them (createDatagram's padding); utf8: the
  // text is valid UTF-8 (the firmware sends nothing else).
  function parseCliReply(plain) {
    if (!plain || plain.length < 6) return null;
    var body = plain.subarray(5);
    var end = body.indexOf(0);
    var bytes = end >= 0 ? body.subarray(0, end) : body;
    var rest = end >= 0 ? body.subarray(end) : body.subarray(body.length);
    var valid = true;
    try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch (e) { valid = false; }
    return {
      timestamp: readU32le(plain, 0),
      txtType: plain[4] >> 2,
      attempt: plain[4] & 3,
      text: new TextDecoder().decode(bytes),
      padded: rest.length < 16 && rest.every(function (b) { return b === 0; }),
      utf8: valid,
    };
  }

  // An anonymous request without a password (MyMesh::onAnonDataRecv, DIRECT
  // only): timestamp | type | reply path length byte | reply path. A type
  // below ' ' tells it apart from a login. The answer comes DIRECT along the
  // reply path, so nothing floods, and nothing is stored on the repeater.
  function anonRequestPlaintext(timestamp, type, replyPathLenByte, replyPathBytes) {
    var path = replyPathBytes || new Uint8Array(0);
    var hashSize = (replyPathLenByte >> 6) + 1;
    if (hashSize > 3 || path.length !== (replyPathLenByte & 0x3F) * hashSize) throw new Error('reply path does not match its length byte');
    if (!(type > 0 && type < 0x20)) throw new Error('an anonymous request type is 1 to 31');
    return concat(u32le(timestamp), new Uint8Array([type, replyPathLenByte]), path);
  }

  // handleAnonClockReq: tag | the repeater's clock | features
  function parseClockResponse(plain) {
    if (!plain || plain.length < 9) return null;
    var features = plain[8];
    return {
      tag: readU32le(plain, 0),
      clock: readU32le(plain, 4),
      features: features,
      bridge: (features & 0x03) === 0x01 ? 'uart' : (features & 0x03) === 0x03 ? 'esp-now' : null,
      forwardingDisabled: (features & 0x80) !== 0,
    };
  }

  // A request: tag (the sender's timestamp, reflected in the answer) | type |
  // 4 reserved bytes | 4 random bytes. For telemetry the first reserved byte
  // is the inverse of the permission mask, so 0 asks for everything allowed.
  function requestPlaintext(tag, reqType, random4) {
    if (!random4 || random4.length !== 4) throw new Error('a request needs 4 random bytes');
    return concat(u32le(tag), new Uint8Array([reqType & 0xFF, 0, 0, 0, 0]), random4);
  }

  // A path return without anything bundled: path_len | path | 0xFF | 4 random bytes.
  function pathPlaintext(pathLenByte, pathBytes, random4) {
    if (!random4 || random4.length !== 4) throw new Error('a path return needs 4 random bytes');
    var hops = pathLenByte & 0x3F;
    var hashSize = (pathLenByte >> 6) + 1;
    var path = pathBytes || new Uint8Array(0);
    if (hashSize > 3 || path.length !== hops * hashSize) throw new Error('path does not match its length byte');
    return concat(new Uint8Array([pathLenByte]), path, new Uint8Array([NO_EXTRA]), random4);
  }

  // --- our own packets coming back ---

  // The MAC covers only the ciphertext, not the hashes or the payload type
  // (Utils::MACThenDecrypt, Mesh.cpp), and both sides seal with one secret.
  // So a packet we sent, relabelled by anyone who saw it (hash bytes
  // swapped, another type), opens as if the target had sent it, and carries
  // our own tag. Every cipher block a key seals is remembered, and a packet
  // to that key holding one of them is refused before it is opened. AES-ECB
  // is deterministic, so this also catches our blocks spliced into another
  // packet. The firmware guards the repeater's side the same way
  // (helpers/ReplyEchoGuard.h).
  var MAX_SEALED_BLOCKS = 4096; // per key: about 1000 packets
  var MAX_SEALING_KEYS = 16;
  var sealedBlocks = new Map(); // sender key hex → Set of block hex

  function cipherBlocks(macAndCipher) {
    var out = [];
    for (var i = 2; i + 16 <= macAndCipher.length; i += 16) out.push(toHex(macAndCipher.subarray(i, i + 16)));
    return out;
  }

  function rememberSealed(senderPubKey, macAndCipher) {
    var k = toHex(senderPubKey);
    var set = sealedBlocks.get(k);
    if (!set) {
      set = new Set();
      sealedBlocks.set(k, set);
      if (sealedBlocks.size > MAX_SEALING_KEYS) sealedBlocks.delete(sealedBlocks.keys().next().value);
    }
    cipherBlocks(macAndCipher).forEach(function (b) {
      set.add(b);
      if (set.size > MAX_SEALED_BLOCKS) set.delete(set.values().next().value);
    });
  }

  function isOwnEcho(myPubKey, macAndCipher) {
    var set = sealedBlocks.get(toHex(myPubKey));
    return !!set && cipherBlocks(macAndCipher).some(function (b) { return set.has(b); });
  }

  // --- the sealed payloads ---

  // ANON_REQ: dest hash | sender public key | MAC | ciphertext
  async function sealAnonReq(mc, senderPubKey, destPubKey, secret, plain) {
    var sealed = await mc.encryptThenMac(secret, plain);
    rememberSealed(senderPubKey, sealed);
    return concat(destPubKey.subarray(0, 1), senderPubKey, sealed);
  }

  // REQ, RESPONSE, TXT_MSG, PATH: dest hash | src hash | MAC | ciphertext
  async function sealDatagram(mc, srcPubKey, destPubKey, secret, plain) {
    var sealed = await mc.encryptThenMac(secret, plain);
    rememberSealed(srcPubKey, sealed);
    return concat(destPubKey.subarray(0, 1), srcPubKey.subarray(0, 1), sealed);
  }

  // Opens a REQ/RESPONSE/TXT_MSG/PATH payload addressed to us from that peer.
  // Returns the plaintext (with its zero padding), or null when the hashes do
  // not match, it holds a block we sealed ourselves, or the MAC fails. The
  // hashes are one byte each, only a prefilter that skips other packets
  // without work (spec §10); the MAC is the check.
  async function openDatagram(mc, payload, myPubKey, peerPubKey, secret) {
    if (!payload || payload.length < 2 + 2 + 16) return null;
    if (payload[0] !== myPubKey[0] || payload[1] !== peerPubKey[0]) return null;
    if (isOwnEcho(myPubKey, payload.subarray(2))) return null;
    return mc.macThenDecrypt(secret, payload.subarray(2));
  }

  // --- answers ---

  // handleLoginReq: timestamp | 0 (OK) | legacy keep-alive | is admin |
  // permissions | 4 random bytes | firmware level
  function parseLoginResponse(plain) {
    if (!plain || plain.length < 13) return null;
    if (plain[4] !== RESP_SERVER_LOGIN_OK) return null;
    return {
      timestamp: readU32le(plain, 0),
      isAdmin: plain[6] === 1,
      permissions: plain[7],
      role: ROLE_NAMES[plain[7] & 0x03],
      firmwareLevel: plain[12],
    };
  }

  // handleRequest(REQ_TYPE_GET_STATUS): tag | RepeaterStats (56 bytes, as the
  // struct lies in memory on the little-endian MCUs)
  function parseStatus(plain) {
    if (!plain || plain.length < 4 + 56) return null;
    var s = plain.subarray(4);
    return {
      tag: readU32le(plain, 0),
      battMilliVolts: readU16le(s, 0),
      txQueueLen: readU16le(s, 2),
      noiseFloor: readI16le(s, 4),
      lastRssi: readI16le(s, 6),
      packetsRecv: readU32le(s, 8),
      packetsSent: readU32le(s, 12),
      airTimeSecs: readU32le(s, 16),
      upTimeSecs: readU32le(s, 20),
      sentFlood: readU32le(s, 24),
      sentDirect: readU32le(s, 28),
      recvFlood: readU32le(s, 32),
      recvDirect: readU32le(s, 36),
      errEvents: readU16le(s, 40),
      lastSnr: readI16le(s, 42) / 4,
      directDups: readU16le(s, 44),
      floodDups: readU16le(s, 46),
      rxAirTimeSecs: readU32le(s, 48),
      recvErrors: readU32le(s, 52),
    };
  }

  // handleRequest(REQ_TYPE_GET_ACCESS_LIST), admins only: tag | for each ACL
  // entry whose permissions are not 0, its 6-byte key prefix | permissions,
  // then the cipher's zero padding, less than one block. No permission byte
  // is 0, so the last non-zero byte ends the list. At 24 entries or more the
  // reply does not fit one packet and the repeater sends none (spec §11).
  var ACCESS_ENTRY_BYTES = 7;
  var MAX_ACCESS_ENTRIES = 23;
  function parseAccessList(plain) {
    if (!plain) return null;
    var end = plain.length;
    while (end > 4 && plain[end - 1] === 0) end--;
    var n = (end - 4) / ACCESS_ENTRY_BYTES;
    if (n < 1 || n > MAX_ACCESS_ENTRIES || n % 1 !== 0 || plain.length - end >= 16) return null;
    var entries = [];
    for (var i = 0; i < n; i++) {
      var at = 4 + i * ACCESS_ENTRY_BYTES;
      var perms = plain[at + 6];
      if (perms === 0) return null;
      entries.push({ prefix: toHex(plain.subarray(at, at + 6)), perms: perms, admin: (perms & 3) === 3 });
    }
    return { tag: readU32le(plain, 0), entries: entries };
  }

  // The entries in wire form, as hex: what the console reports (spec §11).
  function accessListHex(entries) {
    return entries.map(function (e) { return e.prefix + toHex(new Uint8Array([e.perms])); }).join('');
  }

  // A decrypted PATH payload: path_len | path | extra type | extra. The upper
  // four bits of the extra type are reserved (Mesh.cpp masks them off).
  function parsePathReturn(plain) {
    if (!plain || plain.length < 2) return null;
    var pathLenByte = plain[0];
    var hashSize = (pathLenByte >> 6) + 1;
    var hops = pathLenByte & 0x3F;
    if (hashSize > 3 || plain.length < 1 + hops * hashSize + 1) return null;
    var end = 1 + hops * hashSize;
    return {
      pathLenByte: pathLenByte,
      hashSize: hashSize,
      path: plain.subarray(1, end),
      extraType: plain[end] & 0x0F,
      extra: plain.subarray(end + 1),
    };
  }

  // --- routes: { hashSize, hops: [hex, ...] } ---

  // No hops, at 2-byte hashes: path length 0x40. Bits 6-7 of that
  // byte are the hash-size code. A DIRECT packet with no hops is taken by
  // whoever hears it whatever the code (Mesh.cpp: getPathHashCount() == 0),
  // but a repeater that floods its answer gives it the request's hash size
  // (simple_repeater/MyMesh.cpp sendFloodReply(…, packet->getPathHashSize())),
  // so 1-byte hashes here would make every flooded answer, and the path
  // learned from it, ambiguous. As the way back (inside a PATH or an
  // anonymous request) the repeater stores the byte and sends its DIRECT
  // answers with it.
  var NO_HOPS = Object.freeze({ hashSize: 2, hops: Object.freeze([]) });

  function routeFromBytes(pathLenByte, bytes) {
    var hashSize = (pathLenByte >> 6) + 1;
    var count = pathLenByte & 0x3F;
    var hops = [];
    for (var i = 0; i < count; i++) hops.push(toHex(bytes.subarray(i * hashSize, (i + 1) * hashSize)));
    return { hashSize: hashSize, hops: hops };
  }

  function routeToBytes(route) {
    var bytes = concat.apply(null, route.hops.map(fromHex));
    return { pathLenByte: ((route.hashSize - 1) << 6) | route.hops.length, bytes: bytes };
  }

  // --- the throwaway identity ---

  // A throwaway identity for talking to one target (spec §10) whose one-byte
  // hash differs from the target's. Both sides seal with the same secret, so
  // the hashes are all that tells our own PATH or TXT_MSG, heard back
  // through an observer, from the target's reply. One key in 256 would
  // share the hash; 16 tries all sharing it is 2^-128.
  async function newIdentityFor(mc, targetPubKey) {
    for (var i = 0; i < 16; i++) {
      var id = await mc.newIdentity();
      if (id.pubKey[0] !== targetPubKey[0]) return id;
      id.prvKey.fill(0); // a discarded key is zeroed too
      id.seed.fill(0);
    }
    throw new Error('no identity with a hash other than the target\'s');
  }

  // --- whole packets (tested on air with tools/gateway-proto/guest-login.js) ---

  // A login. password: optional, text or bytes; blank asks for guest access.
  // The plaintext buffers made here are zeroed once sealed. Copies outside
  // reach stay until garbage collection: a text password's JS string, and
  // whatever WebCrypto copies internally.
  // A login starts with no hops at 2-byte hashes (NO_HOPS), direct
  // or flooded (the flood login only the bench tools send): every packet
  // built here does. Firmware before 1.14.0 reads 0x40 as 64 path bytes and drops such a packet.
  // to: the route a DIRECT login goes along, as for the other
  // builders; NO_HOPS when left out. A flood has no hops yet (the gateway
  // refuses one that has), so a flood login along hops is refused before
  // anything is sealed. A repeater answers a DIRECT login from a key it
  // does not know (each session's is new) with a flood at the login's hash
  // size (simple_repeater/MyMesh.cpp onAnonDataRecv, chooseReplyRoute: no
  // stored out_path), so the answer comes back whichever way it can.
  async function buildLogin(mc, me, target, secret, timestamp, flood, password, to) {
    var route = to || NO_HOPS;
    if (flood && route.hops.length) throw new Error('a flood login has no hops yet');
    var plain = loginPlaintext(timestamp, password || '');
    var payload;
    try {
      payload = await sealAnonReq(mc, me.pubKey, target, secret, plain);
    } finally {
      plain.fill(0);
    }
    return encodePacket({
      routeType: flood ? ROUTE.FLOOD : ROUTE.DIRECT,
      payloadType: PAYLOAD.ANON_REQ, path: route.hops, hashSize: route.hashSize, payload: payload,
    });
  }

  // A password-free anonymous request (DIRECT only), sent along `to`, asking
  // for the answer to come back DIRECT along `back`.
  async function buildAnonRequest(mc, me, target, secret, to, timestamp, type, back) {
    var b = routeToBytes(back);
    var payload = await sealAnonReq(mc, me.pubKey, target, secret, anonRequestPlaintext(timestamp, type, b.pathLenByte, b.bytes));
    return encodePacket({
      routeType: ROUTE.DIRECT, payloadType: PAYLOAD.ANON_REQ,
      path: to.hops, hashSize: to.hashSize, payload: payload,
    });
  }

  // A PATH that tells the target how to reach us (`back`), sent along `to`.
  async function buildPath(mc, me, target, secret, to, back, random4) {
    var b = routeToBytes(back);
    var payload = await sealDatagram(mc, me.pubKey, target, secret, pathPlaintext(b.pathLenByte, b.bytes, random4));
    return encodePacket({
      routeType: ROUTE.DIRECT, payloadType: PAYLOAD.PATH,
      path: to.hops, hashSize: to.hashSize, payload: payload,
    });
  }

  // A CLI command (admins only), sent DIRECT along `to`. The gateway takes
  // TXT_MSG only from the admin console (spec §9, §11); the bench tools use
  // it directly. txtType as cliPlaintext takes it.
  async function buildCli(mc, me, target, secret, to, timestamp, text, txtType) {
    var payload = await sealDatagram(mc, me.pubKey, target, secret, cliPlaintext(timestamp, text, txtType));
    return encodePacket({
      routeType: ROUTE.DIRECT, payloadType: PAYLOAD.TXT_MSG,
      path: to.hops, hashSize: to.hashSize, payload: payload,
    });
  }

  async function buildRequest(mc, me, target, secret, to, tag, reqType, random4) {
    var payload = await sealDatagram(mc, me.pubKey, target, secret, requestPlaintext(tag, reqType, random4));
    return encodePacket({
      routeType: ROUTE.DIRECT, payloadType: PAYLOAD.REQ,
      path: to.hops, hashSize: to.hashSize, payload: payload,
    });
  }

  // Opens a heard packet when it is the target's RESPONSE, PATH or CLI reply
  // (TXT_MSG) to us. Returns { response, cli, toTarget, via } or null:
  //   response  the answer's plaintext (a PATH return carries it as its extra)
  //   cli       for a TXT_MSG: { timestamp, txtType, text }
  //   toTarget  for a PATH return: the route to the target
  //   via       for a flooded copy: the hops it took from the target to us,
  //             which is the route back to us
  async function readReply(mc, pkt, me, target, secret) {
    if (me.pubKey[0] === target[0]) throw new Error('this identity shares the target\'s hash; use newIdentityFor');
    if (!pkt || pkt.payloadVersion !== 0) return null; // Dispatcher drops any other version
    var type = pkt.payloadType;
    if (type !== PAYLOAD.RESPONSE && type !== PAYLOAD.PATH && type !== PAYLOAD.TXT_MSG) return null;
    var plain = await openDatagram(mc, pkt.payload, me.pubKey, target, secret);
    if (!plain) return null;
    var flooded = pkt.routeType === ROUTE.FLOOD || pkt.routeType === ROUTE.TRANSPORT_FLOOD;
    var via = flooded ? { hashSize: pkt.hashSize, hops: pkt.path.slice() } : null;
    if (type === PAYLOAD.TXT_MSG) return { response: null, cli: parseCliReply(plain), toTarget: null, via: via };
    if (type === PAYLOAD.RESPONSE) return { response: plain, cli: null, toTarget: null, via: via };
    var pr = parsePathReturn(plain);
    if (!pr) return null;
    return {
      response: pr.extraType === PAYLOAD.RESPONSE ? pr.extra : null,
      cli: null,
      toTarget: routeFromBytes(pr.pathLenByte, pr.path),
      via: via,
    };
  }

  // A pick: the first login answer, with the reply it came in.
  function loginAnswer(reply) {
    var login = reply.response && parseLoginResponse(reply.response);
    return login ? { login: login, reply: reply } : null;
  }

  // The routes after a login answer. A direct login with no hops reached the
  // target, so the way there has no hops; a flooded one learns it from the
  // PATH return. The way back is the hops the answer took.
  // to: the route the login went along. Through a repeater in
  // between, that route is the way there, and the same repeaters in the
  // other order are the way back, whatever way the flooded answer took: the
  // PATH sent next tells the target to answer through the route picked.
  // Both are copies.
  function loginRoutes(reply, to) {
    if (to && to.hops.length) {
      return { toTarget: { hashSize: to.hashSize, hops: to.hops.slice() }, back: { hashSize: to.hashSize, hops: to.hops.slice().reverse() } };
    }
    return { toTarget: reply.toTarget || NO_HOPS, back: reply.via || NO_HOPS };
  }

  // The answer to a request carries its tag first.
  function answers(reply, tag) {
    return !!reply.response && reply.response.length >= 4 && readU32le(reply.response, 0) === tag;
  }

  // --- Cayenne LPP (telemetry) ---

  // [name, size, multiplier, signed] per type, as CayenneLPP.cpp defines
  // them (getTypeName, getTypeSize, getTypeMultiplier, getTypeSigned).
  var LPP_TYPES = {
    0: ['digital_in', 1, 1, false],
    1: ['digital_out', 1, 1, false],
    2: ['analog_in', 2, 100, true],
    3: ['analog_out', 2, 100, true],
    100: ['generic', 4, 1, false],
    101: ['luminosity', 2, 1, false],
    102: ['presence', 1, 1, false],
    103: ['temperature', 2, 10, true],
    104: ['humidity', 1, 2, false],
    113: ['accelerometer', 6, 1000, true],
    115: ['pressure', 2, 10, false],
    116: ['voltage', 2, 100, true],
    117: ['current', 2, 1000, true],
    118: ['frequency', 4, 1, false],
    120: ['percentage', 1, 1, false],
    121: ['altitude', 2, 1, true],
    125: ['concentration', 2, 1, false],
    128: ['power', 2, 1, false],
    130: ['distance', 4, 1000, false],
    131: ['energy', 4, 1000, false],
    132: ['direction', 2, 1, false],
    133: ['time', 4, 1, false],
    134: ['gyrometer', 6, 100, true],
    135: ['colour', 3, 1, false],
    136: ['gps', 9, 1, true],
    142: ['switch', 1, 1, false],
  };

  // CayenneLPP::getValue: big-endian, two's complement when signed.
  function lppValue(bytes, at, size, mult, signed) {
    var v = 0;
    for (var i = 0; i < size; i++) v = v * 256 + bytes[at + i];
    if (signed && v >= Math.pow(2, size * 8 - 1)) v -= Math.pow(2, size * 8);
    return v / mult;
  }

  // Decodes the LPP part of a telemetry answer. Returns { fields, complete }:
  // fields are { channel, type, name, value } in order; complete is false
  // when an unknown or cut-off field stopped the decoding (the fields before
  // it are kept). MeshCore numbers its channels from 1 (TELEM_CHANNEL_SELF
  // in SensorManager.h), so a channel byte of 0 is the zero padding of the
  // last cipher block, and ends the data. What follows the fields must be
  // that padding, all zero, or the answer is not complete (a cipher block
  // from elsewhere; internal/gateway/telemetry.go has the same rule).
  function decodeLpp(bytes) {
    var fields = [];
    var i = 0;
    while (i + 2 <= bytes.length) {
      var channel = bytes[i];
      if (channel === 0) break;
      var type = bytes[i + 1];
      var def = LPP_TYPES[type];
      if (!def || i + 2 + def[1] > bytes.length) return { fields: fields, complete: false };
      var at = i + 2;
      var value;
      if (type === 136) {
        value = {
          lat: lppValue(bytes, at, 3, 10000, true),
          lon: lppValue(bytes, at + 3, 3, 10000, true),
          alt: lppValue(bytes, at + 6, 3, 100, true),
        };
      } else if (type === 113 || type === 134) {
        value = {
          x: lppValue(bytes, at, 2, def[2], true),
          y: lppValue(bytes, at + 2, 2, def[2], true),
          z: lppValue(bytes, at + 4, 2, def[2], true),
        };
      } else if (type === 135) {
        value = { r: bytes[at], g: bytes[at + 1], b: bytes[at + 2] };
      } else {
        value = lppValue(bytes, at, def[1], def[2], def[3]);
      }
      fields.push({ channel: channel, type: type, name: def[0], value: value });
      i = at + def[1];
    }
    for (; i < bytes.length; i++) if (bytes[i] !== 0) return { fields: fields, complete: false };
    return { fields: fields, complete: true };
  }

  // The telemetry answer: tag | LPP.
  function parseTelemetry(plain) {
    if (!plain || plain.length < 4) return null;
    var lpp = decodeLpp(plain.subarray(4));
    return { tag: readU32le(plain, 0), fields: lpp.fields, complete: lpp.complete };
  }

  var api = {
    ROUTE: ROUTE, ROUTE_NAMES: ROUTE_NAMES, PAYLOAD: PAYLOAD, PAYLOAD_NAMES: PAYLOAD_NAMES,
    MAX_PATH_SIZE: MAX_PATH_SIZE, MAX_PACKET_PAYLOAD: MAX_PACKET_PAYLOAD,
    parsePacket: parsePacket, encodePacket: encodePacket,
    REQ_TYPE_GET_STATUS: REQ_TYPE_GET_STATUS, REQ_TYPE_GET_TELEMETRY_DATA: REQ_TYPE_GET_TELEMETRY_DATA,
    REQ_TYPE_GET_ACCESS_LIST: REQ_TYPE_GET_ACCESS_LIST, MAX_ACCESS_ENTRIES: MAX_ACCESS_ENTRIES,
    parseAccessList: parseAccessList, accessListHex: accessListHex,
    ANON_REQ_TYPE: ANON_REQ_TYPE, TXT_TYPE_CLI_DATA: TXT_TYPE_CLI_DATA, TXT_TYPE_CLI_COMMAND: TXT_TYPE_CLI_COMMAND,
    MAX_TEXT_LEN: MAX_TEXT_LEN,
    MAX_LOGIN_PASSWORD: MAX_LOGIN_PASSWORD, ROLE_NAMES: ROLE_NAMES,
    loginPlaintext: loginPlaintext, anonRequestPlaintext: anonRequestPlaintext, cliPlaintext: cliPlaintext,
    requestPlaintext: requestPlaintext, pathPlaintext: pathPlaintext,
    sealAnonReq: sealAnonReq, sealDatagram: sealDatagram, openDatagram: openDatagram,
    parseLoginResponse: parseLoginResponse, parseClockResponse: parseClockResponse,
    parseCliReply: parseCliReply, parseStatus: parseStatus, parsePathReturn: parsePathReturn,
    NO_HOPS: NO_HOPS, routeFromBytes: routeFromBytes, routeToBytes: routeToBytes,
    newIdentityFor: newIdentityFor, buildLogin: buildLogin, buildAnonRequest: buildAnonRequest, buildPath: buildPath,
    buildCli: buildCli, buildRequest: buildRequest,
    readReply: readReply, loginAnswer: loginAnswer, loginRoutes: loginRoutes, answers: answers,
    LPP_TYPES: LPP_TYPES, decodeLpp: decodeLpp, parseTelemetry: parseTelemetry,
  };

  if (typeof window !== 'undefined') {
    window.MeshRemote = api;
  } else if (typeof module !== 'undefined') {
    module.exports = api;
  }
})();
