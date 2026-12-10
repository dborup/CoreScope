/* test-own-packets.js
 * #1232 — "My packets": unit tests for the real public/own-packets.js
 * module (window.OwnPackets), run in a vm sandbox. No DOM.
 *
 * What each packet type can tell about its sender/receiver, verified against
 * the MeshCore firmware (meshcore-dev/MeshCore, firmware/ at b407b58f):
 *
 * docs/payloads.md
 *   L24   "* Node hash: the first byte of the node's public key"
 *   ADVERT (L29-31)
 *     "| public key    | 32              | Ed25519 public key of the node                           |"
 *   ACK (L64-66)
 *     "| checksum | 4            | CRC checksum of message timestamp, text, and sender pubkey |"
 *   TXT_MSG / REQ / RESPONSE / PATH (L69-78)
 *     "## Returned path, request, response, and plain text message"
 *     "| destination hash | 1               | first byte of destination node public key            |"
 *     "| source hash      | 1               | first byte of source node public key                 |"
 *   ANON_REQ (L214-220)
 *     "| destination hash | 1               | first byte of destination node public key |"
 *     "| public key       | 32              | sender's Ed25519 public key               |"
 *   GRP_TXT (L274-277)
 *     "The message will be of the form `<sender name>: <message body>`"
 *     "The sender name is unverified message text. Group messages contain no sender
 *      signature, so any channel-key holder can choose any sender name."
 *   TXT_MSG txt_type 0x02 (L211) carries a 4-byte "sender pubkey prefix",
 *     but inside the ciphertext, so the server never sees it.
 *
 * docs/packet_format.md L43 / L149
 *   "`0x00`/`0b00` - v1 - 1-byte src/dest hashes, 2-byte MAC"
 *
 * src/MeshCore.h L18      "#define PATH_HASH_SIZE       1"
 * src/Identity.h L19-21   copyHashTo(): "memcpy(dest, pub_key, PATH_HASH_SIZE);
 *                          // hash is just prefix of pub_key"
 * src/Mesh.cpp
 *   createAdvert       L416 "memcpy(&packet->payload[len], id.pub_key, PUB_KEY_SIZE); len += PUB_KEY_SIZE;"
 *   createDatagram     L489 "if (type == PAYLOAD_TYPE_TXT_MSG || type == PAYLOAD_TYPE_REQ || type == PAYLOAD_TYPE_RESPONSE) {"
 *                      L503 "len += dest.copyHashTo(&packet->payload[len]);  // dest hash"
 *                      L504 "len += self_id.copyHashTo(&packet->payload[len]);  // src hash"
 *   createPathReturn   L463 "len += self_id.copyHashTo(&packet->payload[len]);  // src hash"
 *   createAnonDatagram L528 "len += dest.copyHashTo(&packet->payload[len]);  // dest hash"
 *                      L529 "memcpy(&packet->payload[len], sender.pub_key, PUB_KEY_SIZE); len += PUB_KEY_SIZE;  // sender pub_key"
 *   createGroupDatagram L552 "memcpy(&packet->payload[len], channel.hash, PATH_HASH_SIZE); len += PATH_HASH_SIZE;"
 *                       (a channel hash, not a node hash)
 *   createAck          L568 "memcpy(packet->payload, ack, len);"   (the checksum only)
 *
 * So: ADVERT and ANON_REQ carry the full sender key (exact); a decrypted
 * channel message carries an unverified sender name (name); TXT_MSG, REQ,
 * RESPONSE and PATH carry 1-byte dest/src hashes, as does ANON_REQ's
 * destination (possible); ACK carries nothing that names a node. This
 * matches the issue's table; the one addition is ANON_REQ's 1-byte
 * destination hash, which is treated like any other 1-byte hash.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

function load() {
  const ctx = { window: {}, console, Map, Set, Object, Array, String, module: { exports: {} } };
  vm.createContext(ctx);
  const f = 'public/own-packets.js';
  vm.runInContext(fs.readFileSync(path.join(__dirname, f), 'utf8'), ctx, { filename: f });
  return { O: ctx.window.OwnPackets, mod: ctx.module.exports };
}
const { O, mod } = load();

const ME = 'a1' + 'b2c3d4e5f6'.repeat(6) + '18';             // 64 hex
const OTHER = 'a1' + 'f'.repeat(62);                         // same first byte
const STRANGER = '5c' + '0'.repeat(62);
assert.strictEqual(ME.length, 64);
assert.strictEqual(OTHER.length, 64);
const me = { public_key: ME, name: 'Mia Pocket' };

function pkt(type, payload, hops, headerType) {
  return {
    decoded: {
      header: { payloadTypeName: headerType || type },
      payload: Object.assign({ type: type }, payload),
      path: { hops: hops || [] },
    },
  };
}
function names(list) { return O.createNameIndex(list || [me, { public_key: STRANGER, name: 'Bo' }]); }
function match(p, node, opts) { return O.packetInvolvesOwnNode(p, node, opts); }
const ON = { includePossible: true };

console.log('\n=== own-packets: module shape ===');
test('exposes the same api on window and module.exports', () => {
  assert.strictEqual(typeof O.packetInvolvesOwnNode, 'function');
  assert.strictEqual(typeof O.createNameIndex, 'function');
  assert.strictEqual(mod.packetInvolvesOwnNode, O.packetInvolvesOwnNode);
});
test('node hash is the first key byte, lower case', () => {
  assert.strictEqual(O.nodeHash(ME.toUpperCase()), 'a1');
  assert.strictEqual(O.nodeHash(''), '');
  assert.strictEqual(O.nodeHash(null), '');
});
test('isPubkey accepts 64 hex chars only', () => {
  assert.strictEqual(O.isPubkey(ME), true);
  assert.strictEqual(O.isPubkey(ME.toUpperCase()), true);
  assert.strictEqual(O.isPubkey(ME.slice(0, 63)), false);
  assert.strictEqual(O.isPubkey(ME.slice(0, 63) + 'g'), false);
  assert.strictEqual(O.isPubkey(null), false);
});

console.log('\n=== own-packets: ADVERT (full key, exact) ===');
test('own advert is exact', () => {
  assert.strictEqual(match(pkt('ADVERT', { pubKey: ME, name: 'Mia Pocket' }), me), 'exact');
});
test('key compare ignores case', () => {
  assert.strictEqual(match(pkt('ADVERT', { pubKey: ME.toUpperCase() }), me), 'exact');
  assert.strictEqual(match(pkt('ADVERT', { pubKey: ME }), { public_key: ME.toUpperCase() }), 'exact');
});
test('another node\'s advert with the same first byte is not mine, even with possible on', () => {
  assert.strictEqual(match(pkt('ADVERT', { pubKey: OTHER, name: 'Mia Pocket' }), me, ON), null);
});

console.log('\n=== own-packets: ANON_REQ (sender key exact, dest hash possible) ===');
test('own ANON_REQ (srcPubKey) is exact', () => {
  assert.strictEqual(match(pkt('ANON_REQ', { destHash: '5c', srcPubKey: ME }), me), 'exact');
});
test('legacy ephemeralPubKey is read too', () => {
  assert.strictEqual(match(pkt('ANON_REQ', { destHash: '5c', ephemeralPubKey: ME }), me), 'exact');
});
test('ANON_REQ to my hash is possible, only with the opt-in', () => {
  const p = pkt('ANON_REQ', { destHash: 'a1', srcPubKey: STRANGER });
  assert.strictEqual(match(p, me), null);
  assert.strictEqual(match(p, me, ON), 'possible');
});
test('ANON_REQ from a node sharing my first byte is not exact', () => {
  assert.strictEqual(match(pkt('ANON_REQ', { destHash: '5c', srcPubKey: OTHER }), me, ON), null);
});

console.log('\n=== own-packets: channel message (sender name) ===');
test('decrypted channel message from my unique name is a name match', () => {
  const p = pkt('CHAN', { sender: 'Mia Pocket', text: 'Mia Pocket: hi', channel: 'public' }, [], 'GRP_TXT');
  assert.strictEqual(match(p, me, { names: names() }), 'name');
});
test('replayed channel message (header type CHAN) matches too', () => {
  const p = pkt('CHAN', { sender: 'Mia Pocket' }, [], 'CHAN');
  assert.strictEqual(match(p, me, { names: names() }), 'name');
});
test('sender name is trimmed, compared case-sensitively', () => {
  const nm = names();
  assert.strictEqual(match(pkt('CHAN', { sender: '  Mia Pocket ' }, [], 'GRP_TXT'), me, { names: nm }), 'name');
  assert.strictEqual(match(pkt('CHAN', { sender: 'mia pocket' }, [], 'GRP_TXT'), me, { names: nm, includePossible: true }), null);
});
test('name shared with another known node is downgraded to possible', () => {
  const nm = names([me, { public_key: OTHER, name: 'Mia Pocket' }]);
  const p = pkt('CHAN', { sender: 'Mia Pocket' }, [], 'GRP_TXT');
  assert.strictEqual(match(p, me, { names: nm, includePossible: true }), 'possible');
  assert.strictEqual(match(p, me, { names: nm }), null);
});
test('a node added after the index was built can make the name collide', () => {
  const nm = names();
  const p = pkt('CHAN', { sender: 'Mia Pocket' }, [], 'GRP_TXT');
  assert.strictEqual(match(p, me, { names: nm }), 'name');
  nm.add(OTHER, 'Mia Pocket');
  assert.strictEqual(match(p, me, { names: nm, includePossible: true }), 'possible');
});
test('a renamed node frees its old name', () => {
  const nm = names([me, { public_key: OTHER, name: 'Mia Pocket' }]);
  nm.add(OTHER, 'Someone Else');
  assert.strictEqual(match(pkt('CHAN', { sender: 'Mia Pocket' }, [], 'GRP_TXT'), me, { names: nm }), 'name');
});
test('a name marked unsure (namesakes not all known) is downgraded to possible', () => {
  const nm = names();
  nm.markUnsure('Mia Pocket');
  const p = pkt('CHAN', { sender: 'Mia Pocket' }, [], 'GRP_TXT');
  assert.strictEqual(match(p, me, { names: nm }), null);
  assert.strictEqual(match(p, me, { names: nm, includePossible: true }), 'possible');
  assert.strictEqual(nm.isUnique('Bo', STRANGER), true, 'other names unaffected');
  nm.markUnsure('Mia Pocket', false);
  assert.strictEqual(match(p, me, { names: nm }), 'name');
});
test('my name unknown to the index (no other holder) is unique', () => {
  const nm = names([{ public_key: STRANGER, name: 'Bo' }]);
  assert.strictEqual(match(pkt('CHAN', { sender: 'Mia Pocket' }, [], 'GRP_TXT'), me, { names: nm }), 'name');
});
test('without a name index a name can not be proven unique: possible', () => {
  const p = pkt('CHAN', { sender: 'Mia Pocket' }, [], 'GRP_TXT');
  assert.strictEqual(match(p, me), null);
  assert.strictEqual(match(p, me, ON), 'possible');
});
test('a node with no name never matches by name', () => {
  const p = pkt('CHAN', { sender: '' }, [], 'GRP_TXT');
  for (const node of [{ public_key: ME }, { public_key: ME, name: '' }, { public_key: ME, name: '   ' }]) {
    assert.strictEqual(match(p, node, { names: names(), includePossible: true }), null);
    assert.strictEqual(match(pkt('CHAN', { sender: 'Mia Pocket' }, [], 'GRP_TXT'), node, { names: names(), includePossible: true }), null);
  }
});
test('someone else\'s channel message is not mine', () => {
  assert.strictEqual(match(pkt('CHAN', { sender: 'Bo' }, [], 'GRP_TXT'), me, { names: names(), includePossible: true }), null);
});
test('an undecrypted GRP_TXT (no sender) is not mine', () => {
  const p = pkt('GRP_TXT', { channelHash: 0xa1, channelHashHex: 'A1', decryptionStatus: 'decryption_failed' });
  assert.strictEqual(match(p, me, { names: names(), includePossible: true }), null);
});

console.log('\n=== own-packets: TXT_MSG / REQ / RESPONSE / PATH (1-byte hashes) ===');
for (const type of ['TXT_MSG', 'REQ', 'RESPONSE', 'PATH']) {
  test(type + ': my srcHash is possible, only with the opt-in', () => {
    const p = pkt(type, { destHash: '5c', srcHash: 'a1' });
    assert.strictEqual(match(p, me), null);
    assert.strictEqual(match(p, me, { includePossible: false }), null);
    assert.strictEqual(match(p, me, ON), 'possible');
  });
  test(type + ': my destHash is possible', () => {
    assert.strictEqual(match(pkt(type, { destHash: 'A1', srcHash: '5c' }), me, ON), 'possible');
  });
  test(type + ': other bytes are none', () => {
    assert.strictEqual(match(pkt(type, { destHash: '5c', srcHash: '07' }), me, ON), null);
  });
}
test('the byte is the FIRST key byte, not another one', () => {
  // ME = a1 b2 ... f6 18: neither its second nor its last byte is the hash.
  assert.strictEqual(match(pkt('TXT_MSG', { destHash: 'b2', srcHash: '18' }), me, ON), null);
  assert.strictEqual(match(pkt('TXT_MSG', { destHash: '5c', srcHash: 'a1' }), me, ON), 'possible');
});

console.log('\n=== own-packets: no identity ===');
test('ACK is none', () => {
  assert.strictEqual(match(pkt('ACK', { extraHash: 'a1b2c3d4' }), me, ON), null);
});
test('TRACE, GRP_DATA, CONTROL, MULTIPART and unknown are none', () => {
  for (const t of ['TRACE', 'GRP_DATA', 'CONTROL', 'MULTIPART', 'UNKNOWN']) {
    assert.strictEqual(match(pkt(t, { destHash: 'a1', srcHash: 'a1', pubKey: ME }), me, ON), null, t);
  }
});
test('a decoded GRP_TXT/channel hash equal to my byte is not mine', () => {
  assert.strictEqual(match(pkt('GRP_TXT', { channelHash: 0xa1, channelHashHex: 'A1' }), me, ON), null);
});

console.log('\n=== own-packets: hops never count ===');
test('my key prefix as a path hop is not mine (a companion does not relay)', () => {
  const hops = ['a1', 'a1b2', ME.slice(0, 6)];
  for (const t of ['TXT_MSG', 'GRP_TXT', 'ACK', 'TRACE', 'ADVERT']) {
    const p = pkt(t, t === 'ADVERT' ? { pubKey: STRANGER } : { destHash: '5c', srcHash: '07' }, hops);
    assert.strictEqual(match(p, me, ON), null, t);
  }
});

console.log('\n=== own-packets: bad input ===');
test('missing packet, decoded, payload or node is none', () => {
  assert.strictEqual(match(null, me, ON), null);
  assert.strictEqual(match({}, me, ON), null);
  assert.strictEqual(match({ decoded: {} }, me, ON), null);
  assert.strictEqual(match(pkt('ADVERT', { pubKey: ME }), null, ON), null);
  assert.strictEqual(match(pkt('ADVERT', { pubKey: ME }), {}, ON), null);
  assert.strictEqual(match(pkt('ADVERT', { pubKey: ME }), { public_key: 'a1' }, ON), null);
});
test('opts may be omitted', () => {
  assert.strictEqual(match(pkt('ADVERT', { pubKey: ME }), me), 'exact');
});

console.log('\n=== own-packets: groups ===');
test('a group takes its strongest match', () => {
  const g = [pkt('UNKNOWN', {}), pkt('ADVERT', { pubKey: ME })];
  assert.strictEqual(O.groupInvolvesOwnNode(g, me, ON), 'exact');
  assert.strictEqual(O.groupInvolvesOwnNode([], me, ON), null);
  assert.strictEqual(O.groupInvolvesOwnNode(null, me, ON), null);
});

console.log('\n=== own-packets: name index ===');
test('index tolerates bad rows and is bounded by the node list', () => {
  const nm = O.createNameIndex([null, {}, { public_key: ME }, { public_key: STRANGER, name: 'Bo' }, { public_key: STRANGER, name: 'Bo' }]);
  assert.strictEqual(nm.size(), 1); // only named keys are held
  assert.strictEqual(nm.isUnique('Bo', STRANGER), true);
  assert.strictEqual(nm.nameOf(STRANGER.toUpperCase()), 'Bo');
  assert.strictEqual(nm.nameOf(ME), '');
});

console.log('\n=== own-packets: namesake search answer (the 10-row rule) ===');
{
  const k = (i) => i.toString(16).padStart(64, '0');
  const rows = (n, name) => Array.from({ length: n }, (_, i) => ({ public_key: k(i + 1), name: name }));
  test('fewer rows than the cap: complete, the exact namesakes only', () => {
    const r = O.namesakesFromSearch([{ public_key: ME, name: 'Mia Pocket' }, { public_key: STRANGER.toUpperCase(), name: ' Mia Pocket ' },
      { public_key: k(9), name: 'Mia Pocket 2' }], 'Mia Pocket', 10);
    assert.strictEqual(JSON.stringify(r.keys), JSON.stringify([ME, STRANGER.toLowerCase()]));
    assert.strictEqual(r.unsure, false);
  });
  test('9 rows: complete', () => assert.strictEqual(O.namesakesFromSearch(rows(9, 'X'), 'X', 10).unsure, false));
  test('exactly 10 rows: unsure, an 11th may be cut off', () => {
    const r = O.namesakesFromSearch(rows(10, 'X'), 'X', 10);
    assert.strictEqual(r.unsure, true);
    assert.strictEqual(r.keys.length, 10);
  });
  test('10 rows of longer names (LIKE match): still unsure, a namesake may be the 11th', () =>
    assert.strictEqual(O.namesakesFromSearch(rows(10, 'X longer'), 'X', 10).unsure, true));
  test('no rows: complete and empty; no cap: unsure', () => {
    assert.strictEqual(O.namesakesFromSearch(null, 'X', 10).unsure, false);
    assert.strictEqual(O.namesakesFromSearch([], 'X', 0).unsure, true);
  });
  test('rows without a full key are skipped', () =>
    assert.strictEqual(O.namesakesFromSearch([{ public_key: 'ab', name: 'X' }, { name: 'X' }, null], 'X', 10).keys.length, 0));
  test('the shared picker (Live, Packets) decides unsure with this helper and the 10-row cap', () => {
    const src = fs.readFileSync(path.join(__dirname, 'public/own-packets-picker.js'), 'utf8');
    assert(/var NAME_SEARCH_LIMIT = 10;/.test(src));
    assert(/O\.namesakesFromSearch\(d\.nodes, name, NAME_SEARCH_LIMIT\)/.test(src));
    const go = fs.readFileSync(path.join(__dirname, 'cmd/server/routes.go'), 'utf8');
    assert(/s\.db\.SearchNodes\(strings\.TrimSpace\(q\), 10, keep\)/.test(go), 'the server cap must match NAME_SEARCH_LIMIT');
  });
}

console.log('\n=== own-packets: payloadInvolvesOwnNode (REST rows) ===');
test('a decoded_json payload matches like the WS frame', () => {
  const nm = names();
  assert.strictEqual(O.payloadInvolvesOwnNode({ type: 'ADVERT', pubKey: ME }, '', me), 'exact');
  assert.strictEqual(O.payloadInvolvesOwnNode({ type: 'TXT_MSG', srcHash: 'a1', destHash: '5c' }, '', me), null);
  assert.strictEqual(O.payloadInvolvesOwnNode({ type: 'TXT_MSG', srcHash: 'a1', destHash: '5c' }, '', me, ON), 'possible');
  assert.strictEqual(O.payloadInvolvesOwnNode({ type: 'CHAN', sender: 'Mia Pocket' }, '', me, { names: nm }), 'name');
});
test('the type argument is the fallback when the payload has none', () => {
  assert.strictEqual(O.payloadInvolvesOwnNode({ pubKey: ME }, 'ADVERT', me), 'exact');
  assert.strictEqual(O.payloadInvolvesOwnNode({ type: 'ACK', pubKey: ME }, 'ADVERT', me), null);
  assert.strictEqual(O.payloadInvolvesOwnNode(null, 'ADVERT', me), null);
});

console.log('\n=== own-packets: cost ===');
test('30K mixed packets against a 2K-node index in under 300 ms (Live checks at most its 2K buffer)', () => {
  const nodes = [];
  for (let i = 0; i < 2000; i++) nodes.push({ public_key: i.toString(16).padStart(64, '0'), name: 'Node ' + i });
  nodes.push(me);
  const nm = O.createNameIndex(nodes);
  const types = ['ADVERT', 'ANON_REQ', 'CHAN', 'TXT_MSG', 'REQ', 'RESPONSE', 'PATH', 'ACK', 'TRACE'];
  const list = [];
  for (let i = 0; i < 30000; i++) {
    const t = types[i % types.length];
    const b = (i % 256).toString(16).padStart(2, '0');
    list.push(pkt(t, { pubKey: i % 97 ? STRANGER : ME, srcPubKey: STRANGER, sender: i % 13 ? 'Node ' + (i % 2000) : 'Mia Pocket',
      srcHash: b, destHash: '5c' }, ['a1', 'b2'], t === 'CHAN' ? 'GRP_TXT' : t));
  }
  const opts = { includePossible: true, names: nm };
  for (let i = 0; i < 2000; i++) O.groupInvolvesOwnNode([list[i]], me, opts); // JIT warm-up
  const t0 = process.hrtime.bigint();
  let hits = 0;
  for (const p of list) if (O.groupInvolvesOwnNode([p], me, opts)) hits++;
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log('     30000 packets: ' + ms.toFixed(1) + ' ms, ' + hits + ' matches');
  assert(hits > 0);
  assert(ms < 300, ms + ' ms');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
