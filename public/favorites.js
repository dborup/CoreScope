/* === CoreScope — favorites.js (#342 M2) === */
'use strict';

// Favorites — the ONE owner of the stored favorites. app.js reads and writes
// stars through it; nothing else touches these keys (the settings
// export/import in customize-v2.js carries the browser's own list).
//
// Two lists:
// - `meshcore-favorites` (localStorage): the browser's own stars, as always.
// - `meshcore-account-favorites` (localStorage): the signed-in account's
//   favorites, present only while the account keeps its favorites on the
//   account (the "Keep my favorites on my account" switch, off by default).
//   {identityPrefix, identities, max, keys}, tagged with the account like
//   `meshcore-account-my-nodes`, so a cache can never be shown to another
//   account. account.js writes it after GET /api/account and removes it at
//   sign-out, a 401, or when the switch is off.
//
// The current store is the account list while it is present, else the
// browser list. Changes to the account list go to the server through the
// writer account.js registers; the browser list is never sent, except by
// the account page's "Add all" (addAllPlan). Signing out or turning the
// switch off never deletes the browser list.
//
// The account's My Mesh nodes count as favorites while signed in (#1480);
// that is app.js's part and unchanged.
//
// No DOM and no network: account.js owns both, so this file is testable in
// Node through vm.createContext.

(function (root) {
  var BROWSER_KEY = 'meshcore-favorites';
  var ACCOUNT_KEY = 'meshcore-account-favorites';
  // The "Add all" offer's "Not now", per browser and account.
  var DISMISS_PREFIX = 'meshcore-favorites-migrate-dismissed:';

  var writer = null;

  function store() {
    try {
      if (root.localStorage) return root.localStorage;
      return typeof localStorage !== 'undefined' ? localStorage : null;
    } catch (e) { return null; }
  }
  function getRaw(key) {
    var s = store();
    if (!s) return null;
    try { return s.getItem(key); } catch (e) { return null; }
  }
  function setRaw(key, v) {
    var s = store();
    if (!s) return;
    try { s.setItem(key, v); } catch (e) { /* quota or private mode */ }
  }
  function removeRaw(key) {
    var s = store();
    if (!s) return;
    try { s.removeItem(key); } catch (e) { /* private mode */ }
  }

  // keyList keeps the non-empty strings of a list, each once.
  function keyList(v) {
    if (!Array.isArray(v)) return [];
    var seen = Object.create(null);
    var out = [];
    for (var i = 0; i < v.length; i++) {
      var k = v[i];
      if (typeof k !== 'string' || !k || seen[k]) continue;
      seen[k] = true;
      out.push(k);
    }
    return out;
  }
  function parseList(raw) {
    try { return keyList(JSON.parse(raw || '[]')); } catch (e) { return []; }
  }
  function parseAccount(raw) {
    if (raw == null) return null;
    var v = null;
    try { v = JSON.parse(raw); } catch (e) { return null; }
    if (!v || typeof v !== 'object' || typeof v.identityPrefix !== 'string') return null;
    return {
      identityPrefix: v.identityPrefix,
      identities: keyList(v.identities),
      max: Number(v.max) > 0 ? Number(v.max) : 0,
      keys: keyList(v.keys)
    };
  }

  // record: the current store, in one storage read. hint is MyNodes'
  // account record (app.js passes the one it read for the same star; others
  // leave it out and it is read here): only while it says the account keeps
  // its favorites on the account is the account copy read, so signed out
  // an account copy is never shown, even one left behind, nor one tagged
  // with another account than the one signed in. The same object
  // comes back while the stored string is unchanged, so app.js caches its
  // star set on it and the nodes table (one isFavorite per row) parses
  // nothing per row, while a write by another tab is still seen at once.
  // keys must not be changed by callers.
  var acctMemo = { raw: undefined, rec: null };
  var browserMemo = { raw: undefined, rec: null };
  function myNodesRecord() {
    var M = root.MyNodes;
    return M && M.accountRecord ? M.accountRecord() : null;
  }
  function record(hint) {
    var h = hint === undefined ? myNodesRecord() : hint;
    if (!h || h.favorites) {
      var acctRaw = getRaw(ACCOUNT_KEY);
      var ar = acctRaw !== null && acctRaw === acctMemo.raw ? acctMemo.rec : null;
      if (!ar) {
        var st = parseAccount(acctRaw);
        if (st) {
          acctMemo = { raw: acctRaw, rec: { sync: true, id: st.identityPrefix, ids: st.identities, max: st.max, keys: st.keys } };
          ar = acctMemo.rec;
        }
      }
      if (ar && (!h || ar.id === h.id)) return ar;
    }
    var browserRaw = getRaw(BROWSER_KEY);
    if (browserRaw === browserMemo.raw && browserMemo.rec) return browserMemo.rec;
    browserMemo = { raw: browserRaw, rec: { sync: false, id: '', ids: [], max: 0, keys: parseList(browserRaw) } };
    return browserMemo.rec;
  }

  function syncOn() { return record().sync; }
  function stored() { return record().keys.slice(); }
  function browserList() { return parseList(getRaw(BROWSER_KEY)); }
  function writeBrowser(keys) { setRaw(BROWSER_KEY, JSON.stringify(keys)); }
  function writeAccount(r, keys) {
    setRaw(ACCOUNT_KEY, JSON.stringify({ identityPrefix: r.id, identities: r.ids, max: r.max, keys: keys }));
  }

  // add stars pubkey in the current store. With the switch on a full
  // account list refuses it (writer.full) and returns false; nothing is
  // sent then. With the switch on the writer sends it first, and a writer
  // that cannot send it now (writer.add returns false; review F2: the
  // account was not read on this page) or no writer at all changes
  // nothing: a star never looks saved when it is not.
  function add(pubkey) {
    if (!pubkey) return false;
    var r = record();
    if (r.keys.indexOf(pubkey) >= 0) return true;
    if (r.sync) {
      if (r.max && r.keys.length >= r.max) {
        if (writer && writer.full) writer.full(r.max);
        return false;
      }
      if (!writer || writer.add(pubkey) === false) return false;
      writeAccount(r, r.keys.concat([pubkey]));
    } else {
      writeBrowser(r.keys.concat([pubkey]));
    }
    return true;
  }

  // remove clears pubkey's star in the current store, as add sets it.
  function remove(pubkey) {
    var r = record();
    if (r.keys.indexOf(pubkey) < 0) return;
    var keep = r.keys.filter(function (k) { return k !== pubkey; });
    if (r.sync) {
      if (!writer || writer.remove(pubkey) === false) return;
      writeAccount(r, keep);
    } else {
      writeBrowser(keep);
    }
  }

  // revert takes back a change the account did not take (account.js,
  // once its write failed): op 'add' clears the star, 'remove' sets it
  // again, in the account copy only, so the page shows what the account
  // holds even when it cannot be read again.
  function revert(op, pubkey) {
    var r = record();
    if (!r.sync) return;
    var has = r.keys.indexOf(pubkey) >= 0;
    if (op === 'add' && has) writeAccount(r, r.keys.filter(function (k) { return k !== pubkey; }));
    else if (op === 'remove' && !has) writeAccount(r, r.keys.concat([pubkey]));
  }

  // addToBrowser puts keys on the browser's own list, whatever the switch:
  // nodes.js copies the browser's own My Mesh list there, which must never
  // reach the account without "Add all"; turning the switch off keeps the
  // account's favorites there (account.js), as the server deletes its copy.
  // It returns the keys it added.
  function addToBrowser(keys) {
    var have = browserList();
    var added = [];
    keyList(keys).forEach(function (k) {
      if (have.indexOf(k) < 0) { have.push(k); added.push(k); }
    });
    if (added.length) writeBrowser(have);
    return added;
  }
  // removeFromBrowser takes keys off the browser's own list: account.js
  // takes back what addToBrowser added for a "turn off" the server
  // refused.
  function removeFromBrowser(keys) {
    var drop = keyList(keys);
    if (!drop.length) return;
    var have = browserList();
    var keep = have.filter(function (k) { return drop.indexOf(k) < 0; });
    if (keep.length !== have.length) writeBrowser(keep);
  }

  // setAccount adopts the account's favorites (GET /api/account, switch
  // on); clearAccount returns to the browser list (signed out, a 401,
  // accounts off, or the switch off).
  function setAccount(identityPrefix, identityIds, keys, max) {
    setRaw(ACCOUNT_KEY, JSON.stringify({
      identityPrefix: String(identityPrefix || ''), identities: keyList(identityIds),
      max: Number(max) > 0 ? Number(max) : 0, keys: keyList(keys)
    }));
  }
  function clearAccount() { removeRaw(ACCOUNT_KEY); }
  function setWriter(w) { writer = w || null; }

  // migrationCandidates: the browser's stars the account does not have
  // (switch on only).
  function migrationCandidates() {
    var r = record();
    if (!r.sync) return [];
    return browserList().filter(function (k) { return r.keys.indexOf(k) < 0; });
  }
  // addAllPlan: what "Add all" sends (the candidates that fit the account's
  // room) and what is left (named on the page, and still starred in this
  // browser's own list).
  function addAllPlan() {
    var r = record();
    var c = migrationCandidates();
    var room = r.max ? Math.max(0, r.max - r.keys.length) : c.length;
    return { send: c.slice(0, room), left: c.slice(room) };
  }
  function dismissKey(prefix) { return DISMISS_PREFIX + String(prefix || ''); }
  function migrationDismissed() {
    var r = record();
    return !!(r.sync && getRaw(dismissKey(r.id)));
  }
  function dismissMigration() {
    var r = record();
    if (r.sync) setRaw(dismissKey(r.id), '1');
  }

  root.Favorites = {
    BROWSER_KEY: BROWSER_KEY,
    ACCOUNT_KEY: ACCOUNT_KEY,
    record: record,
    syncOn: syncOn,
    stored: stored,
    browserList: browserList,
    add: add,
    remove: remove,
    revert: revert,
    addToBrowser: addToBrowser,
    removeFromBrowser: removeFromBrowser,
    setAccount: setAccount,
    clearAccount: clearAccount,
    setWriter: setWriter,
    migrationCandidates: migrationCandidates,
    addAllPlan: addAllPlan,
    migrationDismissed: migrationDismissed,
    dismissMigration: dismissMigration
  };
})(typeof window !== 'undefined' ? window : this);
