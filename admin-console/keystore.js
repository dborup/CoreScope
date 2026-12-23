/* keystore.js — phase 2 admin keys, worked out on the admin console's origin
 * (docs/specs/gateway-downlink.md §10 and §11).
 *
 * The keys are never stored. Each unlock takes the admin passkey's PRF
 * result (passkey.js: 32 bytes for a fixed salt, the same on every device the
 * passkey syncs to) and holds it only as a non-extractable HKDF key. A
 * node's key is worked out from it and the node's public key:
 *
 *   seed = HKDF-SHA256(PRF, salt "mv-admin-console",
 *                      info "mv-admin-node-v1" | node key (32) | counter (1))
 *
 * with the first counter, from 0, whose identity's first byte is not the
 * node's (a key sharing the node's hash could never read its answers). The
 * same passkey gives the same key for a node on every device and for every
 * MeshView account: the passkey is the admin. Worked out, a node's key gives
 * two non-extractable keys, AES-128 and HMAC-SHA256, the split the firmware
 * uses; the seed, the private key and the X25519 key are dropped at once.
 * No script ever sees the raw shared secret, and no caller gets a key: an
 * unlocked handle hands out operations (nodeCipher), which stop when it
 * locks.
 *
 * What is stored is not secret: per node and key, the last timestamp sent,
 * the key's status and the answer checks' state (session.js), in the clear.
 * A record that is not well-formed is taken as a fresh one: there is no key
 * in it to lose. Integrity against a script on the console's own origin is
 * no boundary here, since such a script can do anything once the keys are
 * unlocked.
 *
 * Everything the store needs is injected (create(deps)), so it runs on
 * Node's WebCrypto with an in-memory store in the unit tests, and on the
 * browser's IndexedDB and Web Locks in the console.
 *
 * IIFE attaching window.MVKeyStore; module.exports under Node.
 */
(function () {
  'use strict';

  var DEFAULT_IDLE_MS = 10 * 60 * 1000; // without the console's adminIdleMinutes
  var DEFAULT_MAX_KEYS = 256;
  var MAX_STATE_BYTES = 64 * 1024;
  var MAX_U32 = 0xFFFFFFFF;
  var MAX_DRAWS = 16;
  var PRF_BYTES = 32;
  var STATUSES = ['pending', 'enrolled', 'removal_requested'];
  var HKDF_SALT = 'mv-admin-console';
  var NODE_INFO = 'mv-admin-node-v1';

  // The console's own mark (§10): two words and a colour, picked once.
  var MARK_WORDS = [
    'anchor', 'badger', 'beacon', 'birch', 'bison', 'bramble', 'canyon', 'cedar',
    'comet', 'copper', 'coral', 'cricket', 'delta', 'dune', 'ember', 'falcon',
    'fern', 'fjord', 'flint', 'garnet', 'glacier', 'granite', 'harbor', 'hazel',
    'heron', 'island', 'juniper', 'kelp', 'lagoon', 'lantern', 'lichen', 'linden',
    'lynx', 'maple', 'marsh', 'meadow', 'mesa', 'nectar', 'oak', 'orbit',
    'otter', 'pebble', 'pine', 'plover', 'quartz', 'raven', 'reef', 'ripple',
    'river', 'saffron', 'sage', 'salmon', 'sparrow', 'spruce', 'summit', 'thistle',
    'tide', 'tundra', 'velvet', 'walnut', 'willow', 'wren', 'yarrow', 'zephyr',
  ];
  var MARK_COLOURS = ['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink'];

  function storeError(code, message) {
    var e = new Error(message || code);
    e.code = code;
    return e;
  }

  function isNodeHex(s) { return typeof s === 'string' && /^[0-9a-fA-F]{64}$/.test(s); }

  function isPlainObject(x) { return !!x && typeof x === 'object' && !Array.isArray(x) && typeof x.then !== 'function'; }

  // Bytes as a Uint8Array view, from a typed array, a DataView or an
  // ArrayBuffer of any realm (PRF results are ArrayBuffers); else null.
  function byteView(x) {
    if (ArrayBuffer.isView(x)) return new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
    if (Object.prototype.toString.call(x) === '[object ArrayBuffer]') return new Uint8Array(x);
    return null;
  }

  // A copy of a passkey's PRF output; the bytes handed in are wiped at once.
  function takePrf(x) {
    var v = byteView(x);
    if (!v || v.length !== PRF_BYTES) throw storeError('bad_passkey_input', 'the passkey gave no 32-byte PRF result');
    var copy = v.slice();
    v.fill(0);
    return copy;
  }

  // A key's short fingerprint, shown with its setperm command (§11, step 1):
  // its first 12 hex digits in three groups.
  function fingerprint(pubHex) { return pubHex.slice(0, 4) + ' ' + pubHex.slice(4, 8) + ' ' + pubHex.slice(8, 12); }

  function create(deps) {
    var subtle = deps.crypto.subtle;
    var MC = deps.meshCrypto;
    var mc = MC.createMeshCrypto(MC.webCryptoProvider(deps.crypto));
    var store = deps.store;
    var lock = deps.lock;
    var now = deps.now || Date.now;
    var setT = deps.setTimeout || setTimeout;
    var clearT = deps.clearTimeout || clearTimeout;
    var idleMs = deps.idleMs || DEFAULT_IDLE_MS;
    var maxKeys = deps.maxKeys || DEFAULT_MAX_KEYS;
    var handles = new Set();
    // lockAll moves this on, so an unlock still in flight when the page is
    // hidden gives locked, not a live handle (pagehide, §10).
    var generation = 0;

    function random(n) { return deps.crypto.getRandomValues(new Uint8Array(n)); }
    function lockedError() { return storeError('locked', 'locked'); }

    function recordId(node, pubHex) { return 'node:' + node + ':' + pubHex; }

    // The record a well-formed one would be, or null: the state fields
    // checked as nextTimestamp, setStatus and updateState write them.
    function wellFormed(rec, node, pubHex) {
      return !!rec && rec.id === recordId(node, pubHex) && rec.kind === 'node' && rec.v === 1 &&
        rec.nodePub === node && rec.pubKey === pubHex && Number.isInteger(rec.last) && rec.last >= 0 &&
        rec.last <= MAX_U32 && STATUSES.indexOf(rec.status) >= 0 && isPlainObject(rec.checks);
    }

    function freshRecord(node, pubHex) {
      return { id: recordId(node, pubHex), kind: 'node', v: 1, nodePub: node, pubKey: pubHex,
        last: 0, status: 'pending', checks: {}, created: now() };
    }

    // The node's identity under this passkey: the first of MAX_DRAWS
    // counters whose key does not share the node's hash. The seed is wiped;
    // the caller wipes the identity's private parts.
    async function identityFor(base, nodeBytes) {
      for (var i = 0; i < MAX_DRAWS; i++) {
        var info = MC.concat(MC.utf8(NODE_INFO), nodeBytes, new Uint8Array([i]));
        var seed = new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: MC.utf8(HKDF_SALT), info: info },
          base, 256));
        var id;
        try {
          id = await mc.identityFromSeed(seed);
        } finally {
          seed.fill(0);
        }
        if (id.pubKey[0] !== nodeBytes[0]) return id;
        id.seed.fill(0);
        id.prvKey.fill(0);
      }
      throw storeError('no_identity', 'no key with a hash other than the node\'s');
    }

    // Unlocks with the admin passkey's PRF result for the fixed salt. The
    // bytes are wiped, whatever happens; the handle holds them only as a
    // non-extractable HKDF key.
    async function unlock(account, prf) {
      var bytes = takePrf(prf);
      try {
        if (typeof account !== 'string' || account === '') throw storeError('bad_account');
        var gen = generation;
        var base = await subtle.importKey('raw', bytes, 'HKDF', false, ['deriveBits']);
        if (gen !== generation) throw lockedError(); // the page was hidden meanwhile
        return newHandle(account, base);
      } finally {
        bytes.fill(0);
      }
    }

    function lockAll() {
      generation++;
      Array.from(handles).forEach(function (h) { h.lock(); });
    }

    // An unlocked admin passkey: its HKDF key, the node keys worked out so
    // far and their public halves. Nothing outside holds a key: callers get
    // operations (nodeCipher), which stop working the moment the handle
    // locks. It locks on lock(), lockAll(), or after idleMs since the last
    // command by the wall clock (a timer as well, but timers stall in hidden
    // or sleeping tabs). Only commands restart that time (§10): sealing for
    // a node and taking a timestamp, not reads.
    function newHandle(account, base) {
      var nodeKeyCache = new Map();
      var pubCache = new Map();
      var timer = null;
      var lastUse = now();
      var h = {};

      function dead() { return !base; }
      function arm() {
        if (timer !== null) clearT(timer);
        timer = setT(function () { h.lock(); }, idleMs);
      }
      // Throws locked unless the handle is alive; a command restarts the
      // idle time. Called before and after every await.
      function check(command) {
        if (!dead() && now() - lastUse >= idleMs) h.lock();
        if (dead()) {
          if (base) h.lock();
          throw lockedError();
        }
        if (command) {
          lastUse = now();
          arm();
        }
        return base;
      }

      h.account = account;
      h.isLocked = function () {
        if (!dead() && now() - lastUse >= idleMs) h.lock();
        return dead();
      };
      // A command without sealing anything: a run that uses this handle's
      // key and then another's (a move to another admin passkey)
      // keeps this one unlocked while the other works. Throws locked.
      h.touch = function () { check(true); };
      // How many nodes' keys are held now (0 once locked): for the UI and
      // the tests.
      h.heldKeys = function () { return nodeKeyCache.size; };
      h.lock = function () {
        base = null;
        nodeKeyCache.clear();
        pubCache.clear();
        if (timer !== null) { clearT(timer); timer = null; }
        handles.delete(h);
      };

      function normalNode(nodeHex) {
        if (!isNodeHex(nodeHex)) throw storeError('bad_node_key', 'a node key is 64 hex characters');
        return nodeHex.toLowerCase();
      }

      function summary(rec, created) {
        return { nodePub: rec.nodePub, pubKey: rec.pubKey, status: rec.status, created: !!created,
          fingerprint: fingerprint(rec.pubKey), last: rec.last };
      }

      // This passkey's public key for the node, as hex: its private half is
      // wiped at once.
      async function pubOf(node) {
        if (pubCache.has(node)) return pubCache.get(node);
        var id = await identityFor(check(false), MC.fromHex(node));
        var pubHex = MC.toHex(id.pubKey);
        id.seed.fill(0);
        id.prvKey.fill(0);
        check(false);
        pubCache.set(node, pubHex);
        return pubHex;
      }

      // The stored record for the node and key: null without one, a fresh
      // one in place of one that is not well-formed.
      async function readRecord(node, pubHex) {
        var rec = await store.get(recordId(node, pubHex));
        check(false);
        if (!rec) return null;
        return wellFormed(rec, node, pubHex) ? rec : freshRecord(node, pubHex);
      }

      // The record for the node: made once in this browser, then always the
      // same (§11, D2). One lock for all of them, so the cap holds across
      // tabs.
      h.ensureKey = async function (nodeHex) {
        check(false);
        var node = normalNode(nodeHex);
        var pubHex = await pubOf(node);
        return lock('mv-keys', async function () {
          check(false);
          var stored = await store.get(recordId(node, pubHex));
          check(false);
          if (wellFormed(stored, node, pubHex)) return summary(stored, false);
          if (!stored) {
            var all = await store.all();
            check(false);
            var held = all.filter(function (r) { return r && r.kind === 'node'; }).length;
            if (held >= maxKeys) throw storeError('too_many_keys');
          }
          var rec = freshRecord(node, pubHex);
          await store.put(rec);
          check(false);
          return summary(rec, true);
        });
      };

      // Every node this passkey has a record for in this browser. Another
      // passkey's records are not listed.
      h.listKeys = async function () {
        check(false);
        var all = await store.all();
        check(false);
        var out = [];
        for (var i = 0; i < all.length; i++) {
          var r = all[i];
          if (!r || r.kind !== 'node' || typeof r.nodePub !== 'string' || !/^[0-9a-f]{64}$/.test(r.nodePub)) continue;
          var pubHex = await pubOf(r.nodePub);
          if (r.pubKey !== pubHex || r.id !== recordId(r.nodePub, pubHex)) continue;
          out.push(summary(wellFormed(r, r.nodePub, pubHex) ? r : freshRecord(r.nodePub, pubHex), false));
        }
        return out;
      };

      // The node's AES-128 and HMAC-SHA256 keys, non-extractable, held here
      // while unlocked. The X25519 key exists only inside this call.
      async function nodeKeys(node) {
        if (nodeKeyCache.has(node)) return nodeKeyCache.get(node);
        var nodeBytes = MC.fromHex(node);
        var pubHex = await pubOf(node);
        if (!(await readRecord(node, pubHex))) throw storeError('no_key', 'no key for this node');
        var id = await identityFor(check(false), nodeBytes);
        var scalar = null, pkcs8 = null, x;
        try {
          check(false);
          scalar = MC.clampScalar(id.prvKey);
          pkcs8 = MC.concat(MC.PKCS8_X25519, scalar);
          x = await subtle.importKey('pkcs8', pkcs8, { name: 'X25519' }, false, ['deriveKey']);
        } finally {
          id.seed.fill(0); id.prvKey.fill(0);
          if (scalar) scalar.fill(0);
          if (pkcs8) pkcs8.fill(0);
        }
        check(false);
        var peer = await subtle.importKey('raw', MC.edwardsYToMontgomeryU(nodeBytes), { name: 'X25519' }, false, []);
        var params = { name: 'X25519', public: peer };
        var aes = await subtle.deriveKey(params, x, { name: 'AES-CBC', length: 128 }, false, ['encrypt', 'decrypt']);
        var mac = await subtle.deriveKey(params, x, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']);
        x = null;
        check(false);
        var keys = { pubKey: MC.fromHex(pubHex), secret: { aes: aes, mac: mac } };
        nodeKeyCache.set(node, keys);
        return keys;
      }

      // Sealing and opening for one node, shaped like the crypto object
      // MeshRemote's builders take (mc.encryptThenMac / mc.macThenDecrypt;
      // their secret argument is ignored). It holds no key itself and stops
      // working once the handle locks. Sealing is a command.
      h.nodeCipher = async function (nodeHex) {
        check(false);
        var node = normalNode(nodeHex);
        var first = await nodeKeys(node);
        var pub = new Uint8Array(first.pubKey);
        first = null;
        return {
          pubKey: pub,
          encryptThenMac: async function (_secret, plain) {
            check(true);
            var keys = await nodeKeys(node);
            var out = await mc.encryptThenMac(keys.secret, plain);
            check(false);
            return out;
          },
          macThenDecrypt: async function (_secret, macAndCipher) {
            check(false);
            var keys = await nodeKeys(node);
            var out = await mc.macThenDecrypt(keys.secret, macAndCipher);
            check(false);
            return out;
          },
        };
      };

      // Runs fn on the record's state under the key's lock and saves it.
      async function withState(node, fn) {
        var pubHex = await pubOf(node);
        return lock('mv-key:' + node + ':' + pubHex, async function () {
          check(false);
          var rec = await readRecord(node, pubHex);
          if (!rec) throw storeError('no_key', 'no key for this node');
          var json = JSON.stringify(fn({ v: 1, last: rec.last, status: rec.status, checks: JSON.parse(JSON.stringify(rec.checks)) }));
          if (MC.utf8(json).length > MAX_STATE_BYTES) throw storeError('state_too_large');
          // Saved as JSON reads it back, so what is stored is what is returned.
          var next = JSON.parse(json);
          await store.put(Object.assign({}, rec, { last: next.last, status: next.status, checks: next.checks }));
          check(false);
          return next;
        });
      }

      // max(now, last + 1), saved before it is returned (§10, Timestamps).
      // Taking one is a command.
      h.nextTimestamp = async function (nodeHex, nowSec) {
        check(true);
        var node = normalNode(nodeHex);
        var t = nowSec === undefined ? Math.floor(now() / 1000) : nowSec;
        if (typeof t !== 'number' || !Number.isInteger(t) || t < 0) throw storeError('bad_clock', 'the clock is not a whole number of seconds');
        var out;
        await withState(node, function (s) {
          out = Math.max(t, s.last + 1);
          if (out > MAX_U32) throw storeError('clock_range', 'the timestamp does not fit in 32 bits');
          return Object.assign({}, s, { last: out });
        });
        return out;
      };

      h.setStatus = async function (nodeHex, status) {
        check(false);
        var node = normalNode(nodeHex);
        if (STATUSES.indexOf(status) < 0) throw storeError('bad_status');
        await withState(node, function (s) { return Object.assign({}, s, { status: status }); });
      };

      // The answer checks' state (§10): fn gets a copy of checks and returns
      // the new checks, synchronously; last and status are not its to change.
      h.updateState = async function (nodeHex, fn) {
        check(false);
        var node = normalNode(nodeHex);
        return withState(node, function (s) {
          var checks = fn(s.checks);
          if (!isPlainObject(checks)) throw storeError('bad_state', 'the checks must be a plain object, returned at once');
          return { v: 1, last: s.last, status: s.status, checks: checks };
        });
      };

      handles.add(h);
      arm();
      return h;
    }

    async function mark() {
      return lock('mv-mark', async function () {
        var rec = await store.get('mark');
        if (rec && Array.isArray(rec.words) && rec.words.length === 2) {
          return { words: rec.words.slice(), colour: rec.colour };
        }
        var r = random(3);
        var m = { words: [MARK_WORDS[r[0] & 63], MARK_WORDS[r[1] & 63]], colour: MARK_COLOURS[r[2] & 7] };
        await store.put({ id: 'mark', kind: 'mark', words: m.words, colour: m.colour, created: now() });
        return m;
      });
    }

    // Whether this browser keeps a node record of any admin passkey: the
    // screen then offers unlocking first. Records are not secret.
    async function hasNodeRecords() {
      var all = await store.all();
      return all.some(function (r) { return !!r && r.kind === 'node'; });
    }

    return { unlock: unlock, lockAll: lockAll, mark: mark, hasNodeRecords: hasNodeRecords, idleMs: idleMs };
  }

  // --- the browser's pieces ---

  // An exclusive Web Lock by name, shared by every tab of the origin.
  function webLock(locks) {
    return function (name, fn) { return locks.request(name, { mode: 'exclusive' }, fn); };
  }

  // Asks once for persistent storage; false where the API is missing.
  async function requestPersist(storage) {
    try {
      if (!storage || typeof storage.persisted !== 'function') return false;
      if (await storage.persisted()) return true;
      return typeof storage.persist === 'function' ? !!(await storage.persist()) : false;
    } catch (e) {
      return false;
    }
  }

  // The records in IndexedDB: one object store keyed by id. A failed open
  // is tried again next time; another version closes this connection; writes
  // ask for strict durability, so a crash does not lose a saved timestamp.
  function indexedDbStore(idb, name) {
    var dbName = name || 'mv-admin-console';
    var opening = null;
    function db() {
      if (!opening) {
        opening = new Promise(function (resolve, reject) {
          var req = idb.open(dbName, 1);
          req.onupgradeneeded = function () { req.result.createObjectStore('records', { keyPath: 'id' }); };
          req.onsuccess = function () {
            var d = req.result;
            d.onversionchange = function () { d.close(); opening = null; };
            d.onclose = function () { opening = null; };
            resolve(d);
          };
          req.onerror = function () { opening = null; reject(req.error); };
          req.onblocked = function () { opening = null; reject(new Error('the console\'s database is blocked by another tab')); };
        });
      }
      return opening;
    }
    function run(mode, fn) {
      return db().then(function (d) {
        return new Promise(function (resolve, reject) {
          var tx = mode === 'readwrite' ? d.transaction('records', mode, { durability: 'strict' }) : d.transaction('records', mode);
          var req = fn(tx.objectStore('records'));
          tx.oncomplete = function () { resolve(req ? req.result : undefined); };
          tx.onerror = function () { reject(tx.error); };
          tx.onabort = function () { reject(tx.error); };
        });
      });
    }
    return {
      get: function (id) { return run('readonly', function (s) { return s.get(id); }); },
      put: function (rec) { return run('readwrite', function (s) { return s.put(rec); }); },
      del: function (id) { return run('readwrite', function (s) { return s.delete(id); }); },
      all: function () { return run('readonly', function (s) { return s.getAll(); }); },
    };
  }

  var api = {
    STATUSES: STATUSES, MARK_WORDS: MARK_WORDS, MARK_COLOURS: MARK_COLOURS, fingerprint: fingerprint,
    create: create, webLock: webLock, requestPersist: requestPersist, indexedDbStore: indexedDbStore,
  };

  if (typeof window !== 'undefined') {
    window.MVKeyStore = api;
  } else if (typeof module !== 'undefined') {
    module.exports = api;
  }
})();
