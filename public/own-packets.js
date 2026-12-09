/* === CoreScope — own-packets.js === */
/* #1232 — "My packets": which packets involve one node (your own companion)
 * as sender or receiver. Pure logic, no DOM, no globals read: Live (and later
 * Packets) pass the node and a name index in.
 *
 * What a packet can tell, per the MeshCore firmware (docs/payloads.md,
 * src/Mesh.cpp; quoted in test-own-packets.js):
 *   ADVERT            the sender's full public key          -> 'exact'
 *   ANON_REQ          the sender's full public key          -> 'exact'
 *                     plus a 1-byte destination hash        -> 'possible'
 *   GRP_TXT, decrypted the sender NAME in the text, which is
 *                     unverified and can collide            -> 'name' when no
 *                     other known node has that name, else  -> 'possible'
 *   TXT_MSG, REQ, RESPONSE, PATH
 *                     1-byte destination and source hashes  -> 'possible'
 *   ACK and the rest  nothing that names a node             -> null
 * A 1-byte hash is the first byte of the public key, so about 1 in 256 nodes
 * share it. 'possible' is returned only with opts.includePossible.
 *
 * Path hops are never counted: a companion does not relay, and a hop prefix
 * match says nothing about who sent or received the packet.
 *
 * Cost: O(1) per packet (a key compare, a byte compare, a Map lookup). The
 * name index is built once per node-list update, never per packet.
 */
'use strict';

(function () {
  var PUBKEY_RE = /^[0-9a-f]{64}$/i;
  var HASH_TYPES = { TXT_MSG: true, REQ: true, RESPONSE: true, PATH: true };

  function lower(s) { return typeof s === 'string' ? s.toLowerCase() : ''; }
  function cleanName(s) { return typeof s === 'string' ? s.trim() : ''; }

  function isPubkey(s) { return typeof s === 'string' && PUBKEY_RE.test(s); }

  // The node hash: the first byte of the public key, as lower-case hex.
  function nodeHash(pubkey) { return lower(pubkey).slice(0, 2); }

  // Names of the known nodes: name -> set of keys holding it, and key -> name.
  // Bounded by the node list it is built from (plus adverts added later).
  // markUnsure(name) is for a name whose holders are not all known (the
  // caller's lookup was incomplete): it is never unique.
  function createNameIndex(nodes) {
    var byName = new Map();
    var byKey = new Map();
    var unsure = new Set();
    function add(pubkey, name) {
      var key = lower(pubkey);
      if (!key) return;
      var nm = cleanName(name);
      var prev = byKey.get(key);
      if (prev === nm) return;
      if (prev) {
        var old = byName.get(prev);
        if (old) { old.delete(key); if (!old.size) byName.delete(prev); }
      }
      if (!nm) { byKey.delete(key); return; }
      byKey.set(key, nm);
      var set = byName.get(nm);
      if (!set) { set = new Set(); byName.set(nm, set); }
      set.add(key);
    }
    if (Array.isArray(nodes)) {
      for (var i = 0; i < nodes.length; i++) {
        var n = nodes[i];
        if (n && n.public_key) add(n.public_key, n.name);
      }
    }
    return {
      add: add,
      markUnsure: function (name, on) {
        var nm = cleanName(name);
        if (!nm) return;
        if (on === false) unsure.delete(nm); else unsure.add(nm);
      },
      // True when no known node other than `pubkey` has this name.
      isUnique: function (name, pubkey) {
        if (unsure.has(cleanName(name))) return false;
        var set = byName.get(cleanName(name));
        if (!set || !set.size) return true;
        return set.size === 1 && set.has(lower(pubkey));
      },
      nameOf: function (pubkey) { return byKey.get(lower(pubkey)) || ''; },
      size: function () { return byKey.size; }
    };
  }

  // The node's key, checked and lower-cased once per key rather than once
  // per packet ('' when it is not a full key).
  var lastRawKey = null, lastKey = '';
  function ownKey(node) {
    var raw = node && node.public_key;
    if (raw !== lastRawKey) { lastRawKey = raw; lastKey = isPubkey(raw) ? raw.toLowerCase() : ''; }
    return lastKey;
  }

  function payloadType(decoded) {
    var p = decoded.payload || {};
    return p.type || (decoded.header && decoded.header.payloadTypeName) || '';
  }

  // 'exact' | 'name' | 'possible' | null for one packet. node:
  // { public_key, name }. opts: { includePossible, names } where names is a
  // createNameIndex() result.
  function packetInvolvesOwnNode(pkt, node, opts) {
    if (!pkt || !pkt.decoded) return null;
    return payloadInvolvesOwnNode(pkt.decoded.payload, payloadType(pkt.decoded), node, opts);
  }

  // The same for a decoded payload and its firmware type name (TXT_MSG,
  // ADVERT, CHAN, ...): the Packets page holds decoded_json, not a WS frame.
  function payloadInvolvesOwnNode(payload, type, node, opts) {
    opts = opts || {};
    var key = ownKey(node);
    if (!key) return null;
    var hash = key.slice(0, 2);
    var p = payload || {};
    type = p.type || type || '';
    var possible = false;

    if (type === 'ADVERT') {
      return lower(p.pubKey) === key ? 'exact' : null;
    }
    if (type === 'ANON_REQ') {
      if (lower(p.srcPubKey || p.ephemeralPubKey) === key) return 'exact';
      possible = lower(p.destHash) === hash;
    } else if (type === 'CHAN' || type === 'GRP_TXT') {
      var sender = cleanName(p.sender);
      var mine = cleanName(node.name);
      if (!sender || !mine || sender !== mine) return null;
      if (opts.names && opts.names.isUnique(mine, key)) return 'name';
      possible = true;
    } else if (HASH_TYPES[type]) {
      possible = lower(p.srcHash) === hash || lower(p.destHash) === hash;
    }
    return possible && opts.includePossible ? 'possible' : null;
  }

  // The answer of an unscoped name search (/api/nodes/search, capped at
  // `cap` rows after hidden nodes are dropped): the keys holding exactly
  // `name`, and whether the answer may be incomplete. A full page (cap rows,
  // namesakes or not, since the LIKE match also returns longer names) may
  // hide one more namesake, so the name is then "unsure".
  function namesakesFromSearch(nodes, name, cap) {
    var list = Array.isArray(nodes) ? nodes : [];
    var nm = cleanName(name);
    var keys = [];
    for (var i = 0; i < list.length; i++) {
      var n = list[i];
      if (n && isPubkey(n.public_key) && nm && cleanName(n.name) === nm) keys.push(n.public_key.toLowerCase());
    }
    return { keys: keys, unsure: !(cap > 0) || list.length >= cap };
  }

  var RANK = { exact: 3, name: 2, possible: 1 };

  // The strongest match over the observations of one hash group.
  function groupInvolvesOwnNode(packets, node, opts) {
    if (!Array.isArray(packets)) return null;
    var best = null;
    for (var i = 0; i < packets.length; i++) {
      var m = packetInvolvesOwnNode(packets[i], node, opts);
      if (m && (!best || RANK[m] > RANK[best])) best = m;
      if (best === 'exact') break;
    }
    return best;
  }

  var api = {
    STORAGE_KEY: 'live-mine',
    POSSIBLE_STORAGE_KEY: 'live-mine-possible',
    HASH_PARAM: 'mine',
    POSSIBLE_PARAM: 'possible',
    isPubkey: isPubkey,
    nodeHash: nodeHash,
    createNameIndex: createNameIndex,
    namesakesFromSearch: namesakesFromSearch,
    packetInvolvesOwnNode: packetInvolvesOwnNode,
    payloadInvolvesOwnNode: payloadInvolvesOwnNode,
    groupInvolvesOwnNode: groupInvolvesOwnNode
  };
  if (typeof window !== 'undefined') window.OwnPackets = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
