/* === CoreScope — tools/gateway-proto/packet.js === */
'use strict';

// MeshCore packet parsing for the gateway prototype. Pure: bytes in, plain
// objects out. The packet layout (parsePacket, encodePacket) lives once in
// public/mesh-remote.js, which the browser uses; this adds what only the
// prototype needs (adverts), from firmware/docs/payloads.md and src/Mesh.cpp.

const crypto = require('crypto');
const mr = require('../../public/mesh-remote.js');

const { ROUTE, ROUTE_NAMES, PAYLOAD, PAYLOAD_NAMES, MAX_PATH_SIZE, MAX_PACKET_PAYLOAD } = mr;

const PUB_KEY_SIZE = 32;
const SIGNATURE_SIZE = 64;
const MAX_ADVERT_DATA_SIZE = 32;   // src/MeshCore.h

const ADV_TYPE_NAMES = { 1: 'chat', 2: 'repeater', 3: 'room', 4: 'sensor' };

// [header][transport_codes (4, optional)][path_length][path][payload]
// Returns null for anything that is not a well-formed packet. Given a
// Buffer, the payload is a Buffer too (parseAdvert reads it as one).
function parsePacket(raw) { return mr.parsePacket(raw); }

// The inverse of parsePacket, as a Buffer for the serial and KISS code.
// Throws on anything the firmware would not accept.
function encodePacket(p) { return Buffer.from(mr.encodePacket(p)); }

// public key (32) | timestamp (4, LE) | signature (64) | appdata
// appdata: flags (1) | lat, lon (4+4, optional) | feature 1 (2, optional) |
// feature 2 (2, optional) | name (rest, optional)
function parseAdvert(payload) {
  const fixed = PUB_KEY_SIZE + 4 + SIGNATURE_SIZE;
  if (!payload || payload.length < fixed) return null;
  const pubKey = payload.subarray(0, PUB_KEY_SIZE);
  const timestamp = payload.readUInt32LE(PUB_KEY_SIZE);
  const signature = payload.subarray(PUB_KEY_SIZE + 4, fixed);
  let appData = payload.subarray(fixed);
  if (appData.length > MAX_ADVERT_DATA_SIZE) appData = appData.subarray(0, MAX_ADVERT_DATA_SIZE);

  const advert = {
    pubKey: pubKey.toString('hex'), timestamp, signature, appData,
    flags: 0, type: 0, typeName: 'unknown', lat: null, lon: null, name: '',
  };
  if (appData.length === 0) return advert;

  const flags = appData[0];
  advert.flags = flags;
  advert.type = flags & 0x0F;
  advert.typeName = ADV_TYPE_NAMES[advert.type] || 'unknown';
  let i = 1;
  if (flags & 0x10) {
    if (appData.length < i + 8) return advert;
    advert.lat = appData.readInt32LE(i) / 1e6;
    advert.lon = appData.readInt32LE(i + 4) / 1e6;
    i += 8;
  }
  if (flags & 0x20) i += 2;
  if (flags & 0x40) i += 2;
  if ((flags & 0x80) && appData.length > i) {
    let name = appData.subarray(i).toString('utf8');
    const nul = name.indexOf('\u0000');
    if (nul >= 0) name = name.slice(0, nul);
    advert.name = name;
  }
  return advert;
}

// SubjectPublicKeyInfo prefix for a raw Ed25519 public key (RFC 8410).
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

// The signature covers public key | timestamp | appdata (src/Mesh.cpp,
// createAdvert and the ADVERT case of onRecvPacket).
function verifyAdvert(advert) {
  if (!advert) return false;
  try {
    const pubKey = Buffer.from(advert.pubKey, 'hex');
    const ts = Buffer.alloc(4);
    ts.writeUInt32LE(advert.timestamp >>> 0, 0);
    const message = Buffer.concat([pubKey, ts, advert.appData]);
    const key = crypto.createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, pubKey]), format: 'der', type: 'spki',
    });
    return crypto.verify(null, message, key, advert.signature);
  } catch (e) {
    return false;
  }
}

// Who transmitted the copy we heard. A flood packet collects the hops it
// passed, so its last path entry is the transmitter, and an empty path means
// the originator itself. A direct packet's path is the route still to go, so
// it says nothing about the transmitter; the one exception is a zero-hop
// advert, which only its originator sends.
function lastTransmitter(packet) {
  if (!packet) return null;
  const flood = packet.routeType === ROUTE.FLOOD || packet.routeType === ROUTE.TRANSPORT_FLOOD;
  if (flood) {
    if (packet.hopCount === 0) return { kind: 'origin', hash: null };
    return { kind: 'hop', hash: packet.path[packet.path.length - 1] };
  }
  if (packet.hopCount === 0 && packet.payloadType === PAYLOAD.ADVERT) return { kind: 'origin', hash: null };
  return { kind: 'unknown', hash: null };
}

module.exports = {
  ROUTE, ROUTE_NAMES, PAYLOAD, PAYLOAD_NAMES,
  PUB_KEY_SIZE, SIGNATURE_SIZE, MAX_ADVERT_DATA_SIZE,
  MAX_PATH_SIZE, MAX_PACKET_PAYLOAD,
  parsePacket, encodePacket, parseAdvert, verifyAdvert, lastTransmitter,
};
