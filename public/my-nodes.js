/* === CoreScope — my-nodes.js (#1018 M1) === */
'use strict';

// MyNodes — the ONE owner of the "My nodes" list (My Mesh). Every page
// reads it through this module; nothing else touches the storage keys.
//
// Signed out it is exactly the old browser-only list: `meshcore-my-nodes`
// in localStorage, entries {pubkey, name, addedAt}.
//
// Signed in (account.js calls setAccount after GET /api/account) the
// account's synced list is the source of truth: it is cached under
// `meshcore-account-my-nodes` so every page can read it synchronously at
// load, and changes go to the server through the writer account.js
// registers. The browser's own list is never deleted: it is what the
// one-time migration offers to add to the account, and what the page shows
// again after signing out.
//
// No DOM and no network: account.js owns both, so this file is testable in
// Node through vm.createContext.

(function (root) {
  var LOCAL_KEY = 'meshcore-my-nodes';
  var ACCOUNT_KEY = 'meshcore-account-my-nodes';
  // The migration banner's "Not now", per browser and account.
  var DISMISS_PREFIX = 'meshcore-my-nodes-migrate-dismissed:';

  var listeners = [];
  var writer = null;

  function store() {
    try {
      if (root.localStorage) return root.localStorage;
      return typeof localStorage !== 'undefined' ? localStorage : null;
    } catch (e) { return null; }
  }
  function readJSON(key) {
    var s = store();
    if (!s) return null;
    try { return JSON.parse(s.getItem(key)); } catch (e) { return null; }
  }
  function writeJSON(key, v) {
    var s = store();
    if (!s) return;
    try { s.setItem(key, JSON.stringify(v)); } catch (e) { /* quota or private mode */ }
  }

  // Keys compare without case and without surrounding whitespace, so the
  // trimmed key a My Mesh card carries finds a padded stored entry (#1332 N3).
  function keyOf(pk) { return String(pk || '').trim().toLowerCase(); }

  // normalize keeps the entries with a pubkey, one per key (first wins),
  // in the {pubkey, name, addedAt} shape; anything that is not a list is [].
  function normalize(list) {
    if (!Array.isArray(list)) return [];
    var seen = Object.create(null);
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var n = list[i];
      if (!n || typeof n.pubkey !== 'string' || !n.pubkey) continue;
      var k = keyOf(n.pubkey);
      if (seen[k]) continue;
      seen[k] = true;
      out.push({ pubkey: n.pubkey, name: typeof n.name === 'string' ? n.name : '', addedAt: n.addedAt == null ? null : n.addedAt });
    }
    return out;
  }

  // identities: the ids of every companion of the account (#1495), so a
  // sign-in through another companion is known as the same account.
  function idList(ids) {
    if (!Array.isArray(ids)) return [];
    return ids.filter(function (id) { return typeof id === 'string' && id; });
  }
  // favorites (#342 M2): the account keeps its favorites on the account.
  // Favorites (favorites.js) reads it from this record, which app.js reads
  // once per star anyway, so a star costs two storage reads in every state.
  function toAccountState(st) {
    if (!st || typeof st !== 'object' || typeof st.identityPrefix !== 'string') return null;
    return { identityPrefix: st.identityPrefix, identities: idList(st.identities), max: Number(st.max) > 0 ? Number(st.max) : 0, nodes: normalize(st.nodes), favorites: st.favorites === true };
  }
  function accountState() { return toAccountState(readJSON(ACCOUNT_KEY)); }

  // accountRecord: who is signed in and the account's node keys, in one
  // storage read (#1495). id is the companion prefix ('' signed out), ids
  // the account's companion ids, keys its node keys ([] signed out; #1480:
  // they count as favorites while signed in, and are never written to the
  // browser's favorites), favorites whether the account keeps its favorites
  // on the account (#342 M2). The same object comes back while the stored
  // account is unchanged, so a caller can cache on it and the nodes table,
  // which asks once per row, parses nothing per row.
  var acctRecord = { raw: undefined, id: '', ids: [], keys: [], favorites: false };
  function accountRecord() {
    var s = store();
    var raw = null;
    if (s) { try { raw = s.getItem(ACCOUNT_KEY); } catch (e) { raw = null; } }
    if (raw === acctRecord.raw) return acctRecord;
    var st = null;
    try { st = toAccountState(JSON.parse(raw)); } catch (e) { st = null; }
    acctRecord = st
      ? { raw: raw, id: st.identityPrefix, ids: st.identities, keys: st.nodes.map(function (n) { return n.pubkey; }), favorites: st.favorites }
      : { raw: raw, id: '', ids: [], keys: [], favorites: false };
    return acctRecord;
  }

  function emit() {
    var snapshot = list();
    for (var i = 0; i < listeners.length; i++) {
      try { listeners[i](snapshot); } catch (e) { /* one listener must not break the others */ }
    }
  }

  function localList() { return normalize(readJSON(LOCAL_KEY)); }
  function signedIn() { return accountState() !== null; }
  function list() {
    var st = accountState();
    return st ? st.nodes : localList();
  }
  function keys() { return list().map(function (n) { return n.pubkey; }); }
  function has(pubkey) {
    var k = keyOf(pubkey);
    return list().some(function (n) { return keyOf(n.pubkey) === k; });
  }

  // add puts a node on the current list. Signed in, a full list (the
  // account's maxMyNodes) refuses it and returns false, and the writer
  // sends it first: a writer that cannot send it now (writer.add returns
  // false: the account was not read on this page; #1670) or no writer at
  // all changes nothing and returns null, so a node never looks saved when
  // it is not. account.js then reads the account and makes the change
  // again, or says it was not saved (as favorites.js does for a star).
  function add(pubkey, name) {
    if (!pubkey || has(pubkey)) return true;
    var entry = { pubkey: pubkey, name: name || String(pubkey).slice(0, 12), addedAt: new Date().toISOString() };
    var st = accountState();
    if (st) {
      if (st.max && st.nodes.length >= st.max) return false;
      if (!writer || writer.add(entry) === false) return null;
      st.nodes.push(entry);
      writeJSON(ACCOUNT_KEY, st);
    } else {
      var l = localList();
      l.push(entry);
      writeJSON(LOCAL_KEY, l);
    }
    emit();
    return true;
  }

  // remove takes a node off the current list, as add puts it on. A node
  // that is not on it changes nothing and sends nothing (#1685: a double
  // tap on a card's × while the account read is pending).
  function remove(pubkey) {
    if (!has(pubkey)) return;
    var k = keyOf(pubkey);
    var keep = function (n) { return keyOf(n.pubkey) !== k; };
    var st = accountState();
    if (st) {
      if (!writer || writer.remove(pubkey) === false) return;
      st.nodes = st.nodes.filter(keep);
      writeJSON(ACCOUNT_KEY, st);
    } else {
      writeJSON(LOCAL_KEY, localList().filter(keep));
    }
    emit();
  }

  // revert takes back a change the account did not take (account.js, once
  // its write was refused; #1685): op 'add' takes entry's node off the
  // account list, 'remove' puts entry back, in the account copy only, so
  // the page shows what the account holds even when it cannot be read
  // again. Another node's change is left alone.
  function revert(op, entry) {
    var st = accountState();
    if (!st || !entry || !entry.pubkey) return;
    var k = keyOf(entry.pubkey);
    var on = st.nodes.some(function (n) { return keyOf(n.pubkey) === k; });
    if (op === 'add' && on) st.nodes = st.nodes.filter(function (n) { return keyOf(n.pubkey) !== k; });
    else if (op === 'remove' && !on) st.nodes.push(entry);
    else return;
    writeJSON(ACCOUNT_KEY, st);
    emit();
  }

  // setAccount adopts the server's list (GET /api/account); clearAccount
  // returns to the browser's list (signed out, or the session ended).
  function setAccount(identityPrefix, nodes, max, identityIds, favorites) {
    writeJSON(ACCOUNT_KEY, { identityPrefix: String(identityPrefix || ''), identities: idList(identityIds), max: Number(max) || 0, nodes: normalize(nodes), favorites: favorites === true });
    emit();
  }
  function clearAccount() {
    var s = store();
    if (s && s.getItem(ACCOUNT_KEY) !== null) {
      try { s.removeItem(ACCOUNT_KEY); } catch (e) { /* ignore */ }
      emit();
    }
  }
  function setWriter(w) { writer = w || null; }

  // migrationCandidates: the browser's entries the account does not have.
  function migrationCandidates() {
    var st = accountState();
    if (!st) return [];
    var have = Object.create(null);
    st.nodes.forEach(function (n) { have[keyOf(n.pubkey)] = true; });
    return localList().filter(function (n) { return !have[keyOf(n.pubkey)]; });
  }

  // mergedForMigration: the account's list, then the browser's new
  // entries, deduplicated by lower-case key and cut to max (0: no cut).
  function mergedForMigration(max) {
    var st = accountState();
    var merged = normalize((st ? st.nodes : []).concat(migrationCandidates()));
    return max > 0 ? merged.slice(0, max) : merged;
  }

  function dismissKey(prefix) { return DISMISS_PREFIX + String(prefix || ''); }
  function migrationDismissed() {
    var st = accountState();
    var s = store();
    return !!(st && s && s.getItem(dismissKey(st.identityPrefix)));
  }
  function dismissMigration() {
    var st = accountState();
    var s = store();
    if (st && s) { try { s.setItem(dismissKey(st.identityPrefix), '1'); } catch (e) { /* ignore */ } }
  }

  function onChange(fn) {
    listeners.push(fn);
    return function () { listeners = listeners.filter(function (f) { return f !== fn; }); };
  }

  // The settings export/import (customize-v2.js) carries the browser's own
  // list, as it always did.
  function exportLocal() { return localList(); }
  function importLocal(nodes) {
    if (!Array.isArray(nodes)) return;
    writeJSON(LOCAL_KEY, normalize(nodes));
    emit();
  }

  root.MyNodes = {
    LOCAL_KEY: LOCAL_KEY,
    ACCOUNT_KEY: ACCOUNT_KEY,
    list: list,
    keys: keys,
    accountRecord: accountRecord,
    has: has,
    add: add,
    remove: remove,
    revert: revert,
    signedIn: signedIn,
    localList: localList,
    setAccount: setAccount,
    clearAccount: clearAccount,
    setWriter: setWriter,
    migrationCandidates: migrationCandidates,
    mergedForMigration: mergedForMigration,
    migrationDismissed: migrationDismissed,
    dismissMigration: dismissMigration,
    onChange: onChange,
    exportLocal: exportLocal,
    importLocal: importLocal,
    normalize: normalize
  };
})(typeof window !== 'undefined' ? window : this);
