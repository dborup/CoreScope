/* === CoreScope — account.js (#1018 M1, M2a; #1170 M1, M2) === */
'use strict';

// Owner account: sign in (companion or passkey), and the synced My nodes list.
//
// Route #/account. Signed out it is the sign-in card: choose the companion
// (search or paste its key), get a code, put it in the companion's name and
// send a FLOOD advert; an observer hears it, the ingestor proves it, and the
// page redeems the proven sign-in for an HttpOnly session cookie the page
// itself never sees. Signed in it is the account: who is signed in, the
// one-time offer to add this browser's saved nodes, the list, the display
// name, sign out, sign out everywhere and delete. Below the list are the
// nodes the account owns and its notices (#1018 M2a, account-links.js);
// #/account?tab=links[&node=<pubkey>] and ?tab=notices scroll to them.
//
// The list itself lives in MyNodes (my-nodes.js). boot() runs once per page
// load: with accounts on it reads GET /api/account and hands the list to
// MyNodes, which every other page reads; every change (MyNodes' writer and
// the migration's "Add all") goes to POST /api/account/my-nodes through
// sendMyNodes. Once the ingestor has applied the last queued
// change, and each time the Account page opens, the account is read again,
// so the link picker (which needs the server's roles) follows the list
// without a reload (review PR#1062 F4, F5).
//
// Sign in with Bluetooth/USB (#1170 M2, replacing #1018 M1b): with
// accounts.companionSignIn on (config companionSignIn) and a browser with
// Web Bluetooth or Web Serial, the card first offers to connect to the
// companion (companion-link.js), read its key from SELF_INFO, have it sign
// the server's one-time challenge and post {challengeId, pubkey,
// signature}; a 200 sets the session cookie at once (no polling, no
// redeem). Only a companion already on an account signs in this way: it
// proves itself once with the code in its name first. Every refusal is one
// identical 401. With the switch on but no Web Bluetooth or Web Serial
// (Safari, Firefox, iPhone) the card says so; with it off the card is the
// code flow alone.
//
// Passkeys (#1170 M1, account-passkeys.js): with the operator's
// accounts.passkeys on, the card starts with "Sign in with passkey" and the
// account page lists the login methods, where passkeys are added and
// removed.
//
// The pending code sign-in (request id, code, redeem secret) is kept in
// sessionStorage so a reload resumes it; never in the URL, never in
// localStorage. A stored M1b signed sign-in ({signed: true}) is dropped. The pure helpers at the top have no DOM or network access
// and are tested in Node.

(function (root) {
  var PENDING_KEY = 'meshcore-account-signin';
  // After this long without a proof the page suggests sending again.
  var HINT_AFTER_MS = 2 * 60 * 1000;
  var REDEEM_WINDOW_MS = 10 * 60 * 1000;

  // #1751: stays local and exact: the account's own text, and inputs such as the display name are saved back as read.
  function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }

  // ── Pure helpers ──────────────────────────────────────────────────────

  function utf8Bytes(s) {
    try { return encodeURIComponent(String(s)).replace(/%[0-9A-F]{2}/gi, 'x').length; } catch (e) { return Infinity; }
  }
  // utf8Prefix is the longest prefix of s within n bytes that ends on a
  // character boundary: what the firmware puts on air
  // (AdvertDataBuilder::encodeTo, mesh::validUtf8PrefixLength).
  function utf8Prefix(s, n) {
    s = String(s);
    var out = '';
    var used = 0;
    for (var i = 0; i < s.length; i++) {
      var c = s.charAt(i);
      var code = s.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) { c = s.substr(i, 2); i++; }
      var b = utf8Bytes(c);
      if (used + b > n) break;
      out += c;
      used += b;
    }
    return out;
  }

  // nameFits checks the name the owner will set: the code must be a whole
  // space-separated word inside the bytes that go on air.
  function nameFits(name, code, budget) {
    name = String(name == null ? '' : name);
    var r = { bytes: utf8Bytes(name), budget: budget, ok: false, reason: '' };
    if (name.split(' ').indexOf(code) < 0) { r.reason = 'missing'; return r; }
    if (utf8Prefix(name, budget).split(' ').indexOf(code) < 0) { r.reason = 'cut'; return r; }
    r.ok = true;
    return r;
  }
  function nameFitsText(r) {
    if (r.reason === 'missing') return 'The code must be a separate word in the name.';
    if (r.reason === 'cut') return r.bytes + ' / ' + r.budget + ' bytes: the code is past what goes on air. Shorten the name.';
    return r.bytes + ' / ' + r.budget + ' bytes: the code fits.';
  }

  // statusLine is the owner-facing line for a code sign-in's status; done
  // stops polling, redeem says the session can be taken now.
  function statusLine(st) {
    var s = st && st.status;
    switch (s) {
      case 'queued': return { text: 'Registering your sign-in…', kind: 'info', done: false };
      case 'pending': return { text: 'Waiting for a flood advert from your companion with the code in its name…', kind: 'info', done: false };
      case 'proven': return { text: 'An observer heard your companion. Signing you in…', kind: 'success', done: true, redeem: true };
      case 'expired': return { text: 'The code expired before an observer heard it. Ask for a new code.', kind: 'warn', done: true };
      case 'error': return { text: (st.error ? st.error : 'The sign-in could not be started.'), kind: 'error', done: true };
      case 'gone': return { text: 'This sign-in is no longer known. Start again.', kind: 'warn', done: true };
      default: return { text: 'Checking…', kind: 'info', done: false };
    }
  }

  // loginError is the text for a refused POST /api/account/login.
  function loginError(err) {
    var st = err && err.status;
    if (st === 404) return 'No companion with that key has been heard here. Send a flood advert from it first, then try again.';
    if (st === 429) return 'Too many sign-ins right now. Try again in a few minutes.';
    if (st === 503) return 'Sign-in is not available right now. Try again in a few minutes.';
    if (st === 403) return 'Sign-in is switched off on this site.';
    return 'The sign-in could not be started.';
  }

  // signedError is the text for a failed Bluetooth/USB sign-in step: the
  // server's refusals, then the companion's (CompanionLink.errorText); ''
  // when the owner only closed the browser's picker. kind is the link's
  // kind, so a silent USB companion gets the hint to try Bluetooth when
  // this browser offers it. The server answers every refusal with one 401
  // (a companion on no account, a bad signature, a spent challenge), so
  // its text covers both.
  var NOT_ACCEPTED_TEXT = 'Your companion’s signature was not accepted. Is this the first time it signs in here? ' +
    'Prove it once with the code in the name below.';
  function signedError(err, kind) {
    var st = err && err.status;
    if (st === 401) return NOT_ACCEPTED_TEXT;
    if (st === 404) return 'Signing in with Bluetooth or USB is switched off on this site. Use the code below.';
    if (st) return loginError(err);
    if (err && err.badChallenge) return challengeError(err);
    var CL = root.CompanionLink;
    return CL ? CL.errorText(err, kind) : 'The connection to your companion failed.';
  }

  // normalizeKey accepts a pasted 64-hex public key, any case, with
  // surrounding space; anything else is ''.
  function normalizeKey(raw) {
    var s = String(raw == null ? '' : raw).trim().toLowerCase();
    return /^[0-9a-f]{64}$/.test(s) ? s : '';
  }

  // companions keeps the search results that may sign in.
  function companions(nodes) {
    return (Array.isArray(nodes) ? nodes : []).filter(function (n) {
      return n && typeof n.public_key === 'string' && String(n.role || '').toLowerCase() === 'companion';
    });
  }

  // toServerNode turns a MyNodes entry into the server's shape (addedAt in
  // Unix ms; the browser list stores an ISO date).
  function toServerNode(n) {
    var at = typeof n.addedAt === 'number' ? n.addedAt : Date.parse(n.addedAt || '');
    var out = { pubkey: String(n.pubkey).toLowerCase() };
    if (n.name) out.name = String(n.name).slice(0, 64);
    if (isFinite(at) && at > 0) out.addedAt = Math.floor(at);
    return out;
  }
  // fromServerNode is the reverse, for MyNodes.
  function fromServerNode(n) {
    return { pubkey: n.pubkey, name: n.name || '', addedAt: n.addedAt ? new Date(n.addedAt).toISOString() : null };
  }

  // profileBody is the POST /api/account/profile body (#1186): the trimmed
  // display name and the opt-in to show it on the public owner list, which
  // needs a name (the server refuses one without).
  function profileBody(name, showPublic) {
    var n = String(name == null ? '' : name).trim();
    return { displayName: n, showNamePublic: !!showPublic && n !== '' };
  }

  // profileSaved is the status line once the ingestor applied body.
  function profileSaved(body) {
    return body.showNamePublic ? 'Saved. Your name is shown on the public owner list.' : 'Saved. Your name is not shown publicly.';
  }

  // profileOutcome is the page's answer to a profile write once polled
  // (out: AccountLinks.writeOutcome of its status). Applied: saved. The
  // ingestor refused it: its reason, and the box goes back. Not confirmed
  // (the poll gave up, the request is gone): the write may still be
  // applied, so the box keeps the choice and the page says so.
  function profileOutcome(out, body) {
    if (out.ok) return { text: profileSaved(body), kind: 'success', revert: false };
    if (out.unknown) return { text: 'Not confirmed yet: the name may still be saved. Reload the page in a moment.', kind: 'warn', revert: false };
    return { text: 'Could not save the name' + (out.error ? ': ' + out.error + '.' : '. Try again.'), kind: 'error', revert: true };
  }

  // pendingUsable: a stored code sign-in can still be polled or redeemed.
  // A signed one ({signed: true}) is the retired M1b flow: never resumed.
  function pendingUsable(p, nowMs) {
    return !!(p && !p.signed && typeof p.requestId === 'string' && typeof p.redeemSecret === 'string' && p.expiresAt + REDEEM_WINDOW_MS > nowMs);
  }

  // loginChallengeOk checks the server's sign-in challenge before the
  // companion signs it (#1170 M2): a 32 hex id and the ASCII text
  // "CoreScope-login-v1\n" + host + "\n" + nonce(32 hex) + "\n" + expiresAt
  // (ms), whose host is host, this page's location.host (#1172 F7).
  // Anything else is not signed: the radio's key signs only what this page
  // means to sign.
  var LOGIN_CHALLENGE_RE = /^CoreScope-login-v1\n([\x21-\x7e]+)\n[0-9a-f]{32}\n[0-9]{1,16}$/;
  function loginChallengeOk(c, host) {
    var m = c && typeof c.challengeId === 'string' && /^[0-9a-f]{32}$/.test(c.challengeId) &&
      typeof c.challenge === 'string' && LOGIN_CHALLENGE_RE.exec(c.challenge);
    return !!m && sameHost(m[1], host);
  }

  // addChallengeOk is the same check for an add-companion challenge
  // (#1129): "CoreScope-addid-v1\n" + host + "\n" + pubkey + "\n" + nonce +
  // "\n" + expiresAt, naming this page's host and the companion that is
  // asked to sign it (its SELF_INFO key).
  var ADD_CHALLENGE_RE = /^CoreScope-addid-v1\n([\x21-\x7e]+)\n([0-9a-f]{64})\n[0-9a-f]{32}\n[0-9]{1,16}$/;
  function addChallengeOk(c, host, pubkey) {
    var m = c && typeof c.challengeId === 'string' && /^[0-9a-f]{32}$/.test(c.challengeId) &&
      typeof c.challenge === 'string' && ADD_CHALLENGE_RE.exec(c.challenge);
    return !!m && sameHost(m[1], host) && typeof pubkey === 'string' && m[2] === pubkey.toLowerCase();
  }

  // sameHost: a challenge's host line is the page's host (location.host,
  // with its port), compared lower-cased as the server writes it.
  function sameHost(line, host) {
    return typeof host === 'string' && host !== '' && line === host.toLowerCase();
  }

  // challengeError is the text for a challenge this page refused to sign,
  // else ''. Nothing was signed then.
  function challengeError(err) {
    if (!err || !err.badChallenge) return '';
    if (err.otherHost) return 'This site’s challenge names another address than this page, so your companion signed nothing. Open the site at its public address and try again.';
    return 'The server sent a challenge this page does not sign. Reload the page and try again.';
  }

  // refuseChallenge is the error for a challenge that failed its check:
  // otherHost when only its host line differs from this page's.
  function refuseChallenge(c, host, prefix) {
    var e = new Error('not a ' + prefix + ' challenge');
    e.badChallenge = true;
    var lines = c && typeof c.challenge === 'string' ? c.challenge.split('\n') : [];
    e.otherHost = lines[0] === prefix && lines.length > 1 && !sameHost(lines[1], host);
    return e;
  }

  // dateText is the account pages' one date format (#1170 I2): day, month
  // name and year in the viewer's locale ("5 Dec 2026", "Dec 5, 2026"),
  // never the all-number form whose day and month order depends on the
  // locale. '' for no date. The account modules use it too.
  function dateText(ms) {
    var d = new Date(ms);
    if (!ms || !isFinite(d.getTime())) return '';
    try { return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }); } catch (e) { return ''; }
  }

  // ── Focus and confirm (#1170 F1, F2) ──────────────────────────────────

  // landFocus puts focus back on the page after a re-render took it away:
  // on target, else the first status line that says something (the
  // outcome; each is a live region), else the first heading, made
  // focusable with tabindex="-1". Focus on a live element elsewhere (the
  // nav, a field) is left alone. Returns the element focused, or null.
  function landFocus(scope, target) {
    var doc = root.document;
    if (!scope || !doc) return null;
    var a = doc.activeElement;
    if (a && a !== doc.body && a.isConnected !== false && doc.contains(a)) return null;
    var t = target || outcomeLine(scope) || scope.querySelector('h1, h2');
    if (!t) return null;
    // A control (a button pressed again) keeps its place in the Tab order.
    if (t.getAttribute('tabindex') == null && !/^(BUTTON|INPUT|SELECT|TEXTAREA|A)$/.test(t.tagName)) t.setAttribute('tabindex', '-1');
    t.focus();
    return t;
  }
  function outcomeLine(scope) {
    var lines = scope.querySelectorAll('.acct-status');
    // #1762: a line in a closed row cannot take focus, and says nothing new.
    for (var i = 0; i < lines.length; i++) {
      if (lines[i].closest && lines[i].closest('details:not([open])')) continue;
      if (String(lines[i].textContent || '').trim()) return lines[i];
    }
    return null;
  }

  // openConfirm opens the yes/Keep question next to the control that asked
  // for it: inside the opener's list item, else right after its row of
  // buttons. Focus goes to Keep; Keep and Escape close it and give focus
  // back to the opener. One box at a time in scope. Built with DOM calls:
  // the question can hold a passkey's or a companion's name.
  function openConfirm(scope, opener, question, action) {
    var doc = root.document;
    var old = scope.querySelector('#acctConfirm');
    if (old && old.parentNode) old.parentNode.removeChild(old);
    function make(tag, cls, text) {
      var e = doc.createElement(tag);
      if (cls) e.className = cls;
      if (text != null) e.textContent = text;
      return e;
    }
    var box = make('div', 'acct-confirm');
    box.id = 'acctConfirm';
    box.setAttribute('role', 'group');
    box.setAttribute('aria-labelledby', 'acctConfirmQ');
    var q = make('p', null, question);
    q.id = 'acctConfirmQ';
    var row = make('div', 'acct-actions');
    var yes = make('button', 'btn btn-secondary acct-btn-danger acct-confirm-yes', action);
    yes.type = 'button';
    yes.setAttribute('data-testid', 'account-confirm-yes');
    var no = make('button', 'btn btn-secondary acct-confirm-no', 'Keep');
    no.type = 'button';
    no.setAttribute('data-testid', 'account-confirm-no');
    var line = make('p', 'acct-status');
    line.setAttribute('data-testid', 'account-confirm-status');
    line.setAttribute('aria-live', 'polite');
    row.appendChild(yes);
    row.appendChild(no);
    box.appendChild(q);
    box.appendChild(row);
    box.appendChild(line);

    var li = opener && opener.closest('li');
    var after = opener && (opener.closest('.acct-actions') || opener);
    if (li) li.insertBefore(box, li.contains(after) ? after.nextSibling : null);
    else if (after && after.parentNode) after.parentNode.insertBefore(box, after.nextSibling);
    else scope.appendChild(box);

    var c = { box: box, yes: yes, no: no, line: line, running: false };
    c.busy = function (on) { c.running = !!on; yes.disabled = no.disabled = !!on; };
    c.close = function () {
      if (!box.parentNode) return;
      box.parentNode.removeChild(box);
      if (opener && opener.isConnected) opener.focus();
    };
    no.addEventListener('click', c.close);
    box.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape' || c.running) return;
      e.preventDefault();
      c.close();
    });
    // At phone height the box can open under the fold (and the bottom nav):
    // bring the question to the middle of the screen (#1020 review N4).
    if (typeof box.scrollIntoView === 'function') box.scrollIntoView({ block: 'center' });
    no.focus({ preventScroll: true });
    return c;
  }

  // ── Network ───────────────────────────────────────────────────────────

  // headers (optional): more request headers, as { name: value }.
  function call(method, path, body, headers) {
    var init = { method: method, credentials: 'same-origin', headers: {} };
    for (var h in headers || {}) init.headers[h] = headers[h];
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    return fetch('/api' + path, init).then(function (r) {
      if (r.status === 204) return null;
      return r.json().catch(function () { return {}; }).then(function (b) {
        if (r.ok) return b;
        var e = new Error((b && b.error) || ('HTTP ' + r.status));
        e.status = r.status;
        throw e;
      });
    });
  }

  // A non-persistent token for local companion results. Renew it on
  // sign-out or if a refresh finds another signed-in identity.
  var linkSession = {};
  function renewLinkSession() {
    linkSession = {};
    if (root.AccountOneClick && root.AccountOneClick.forgetResult) root.AccountOneClick.forgetResult();
  }
  var state = { config: null, account: null, boot: null, booted: false, configP: null };

  // adminConsole: the server can hand over to its admin console from this
  // host, known once boot has read the config, and the
  // account may use it: gateway.allowCompanions can close the gateway, and
  // with it the console, to an account (gatewayClosed).
  function adminConsole() {
    return !!(state.config && state.config.adminConsole) && !(state.account && state.account.gatewayClosed);
  }

  // boot reads the config and, with accounts on, the account; it resolves
  // once MyNodes holds the right list. Once per page load.
  function boot() {
    if (state.boot) return state.boot;
    var configCall = call('GET', '/account/config');
    state.configP = configCall.then(null, function () { return null; });
    state.boot = configCall.then(function (cfg) {
      state.config = cfg || {};
      // #1734: sessionCookie false (no session cookie came with the config
      // read, which the page cannot see itself) is signed out without a
      // request; an older server does not say, and the account is read.
      if (!state.config.enabled || state.config.sessionCookie === false) { signedOut(); return null; }
      return refreshAccount();
    }, function () {
      state.config = {};
      state.configFailed = true; // readAccountOnce boots again (#342 M2 review F2)
      return null; // offline or an older server: keep what MyNodes has
    }).then(function (r) { state.booted = true; return r; });
    return state.boot;
  }

  // The page's account read opts in to 200 {"signedIn":false} for a
  // missing or stale session instead of a 401 (#1734); an older server
  // still answers 401, handled the same way.
  var ACCOUNT_READ_HEADERS = { 'X-Account-Optional': '1' };

  function refreshAccount() {
    return call('GET', '/account', undefined, ACCOUNT_READ_HEADERS).then(function (acc) {
      if (acc && acc.signedIn === false) { signedOut(); return null; }
      if (state.account && (state.account.identityPrefix !== acc.identityPrefix ||
          state.account.signedInAt !== acc.signedInAt || currentIdentity(state.account) !== currentIdentity(acc))) renewLinkSession();
      state.account = acc;
      // While a My nodes change is queued, or still on its way (#1685), the
      // server's list is behind this browser's: keep MyNodes, the re-read
      // after the last one (or a refusal's) adopts it.
      if (!openWrites && !sendingMyNodes) MyNodes.setAccount(acc.identityPrefix, (acc.myNodes || []).map(fromServerNode), acc.limits && acc.limits.maxMyNodes, identityIds(acc), favoritesOn(acc));
      if (!openWrites) adoptFavorites(acc);
      if (!openWrites && favRedraw) redrawStars();
      return acc;
    }, function (err) {
      if (err && err.status === 401) signedOut();
      return null;
    });
  }

  function currentIdentity(acc) {
    var current = (acc.identities || []).find(function (i) { return i && i.current; });
    return current && current.id;
  }

  // identityIds: the ids of every companion of the account (#1129), which
  // tell the same account apart from another one whatever companion signed
  // in (#1495).
  function identityIds(acc) {
    return ((acc && acc.identities) || []).map(function (i) { return i && i.id; });
  }

  function signedOut() {
    renewLinkSession();
    state.account = null;
    MyNodes.clearAccount();
    // #342 M2: the account's favorites leave this browser; its own stars stay.
    if (root.Favorites) root.Favorites.clearAccount();
    // #1495: the account's clicked-off stars go at the sign-out itself.
    if (typeof root.forgetAccountFavorites === 'function') root.forgetAccountFavorites();
  }

  // writer sends a MyNodes change to the account; a refused session falls
  // back to the browser's list.
  function writeFailed(err) {
    if (err && err.status === 401) signedOut();
  }
  // sendMyNodes is the only sender of POST /api/account/my-nodes (add,
  // remove and the migration's set): each 202 goes to trackWrite, so the
  // account is read again once the ingestor has applied it and the link
  // picker follows (review PR#1062 F4/F5). It resolves with the 202 and
  // rejects with the error, after writeFailed. onFail (optional, #1685)
  // gets the outcome ({error, unknown}) of a change that did not reach
  // the account: an HTTP error answer is a refusal, a lost reply (no
  // answer at all) is unknown, and so is a poller that gave up.
  // sendingMyNodes counts the POSTs still on their way.
  var sendingMyNodes = 0;
  function sendMyNodes(body, onFail) {
    sendingMyNodes++;
    return call('POST', '/account/my-nodes', body).then(function (res) {
      sendingMyNodes--;
      trackWrite(res, onFail);
      return res;
    }, function (err) {
      sendingMyNodes--;
      writeFailed(err);
      if (onFail) onFail({ ok: false, unknown: !(err && err.status), error: (err && err.message) || '' });
      throw err;
    });
  }
  function ignore() {}
  // myFailed (#1685): a My Mesh change that did not reach the account goes
  // the favorites' way (writeRefused): a refused one is taken back in this
  // browser at once (MyNodes.revert), only that node's, and only while it is
  // the last change made to that node here: a late refusal never undoes a
  // newer one (myLast: node key -> number of its last change).
  var myLast = {};
  var myChanges = 0;
  function myFailed(op, entry) {
    var k = String(entry.pubkey).toLowerCase();
    var n = myLast[k] = ++myChanges;
    return function (out) {
      writeRefused(out, function () {
        if (myLast[k] !== n) return;
        MyNodes.revert(op, entry);
        redrawOwnedRows(); // #1762 review F1: an owned row's button says so again
      });
    };
  }
  // redrawOwnedRows draws the owned rows of an open Account page again from
  // the list as it is now (their My Mesh buttons); focus stays on the same
  // control of the same row (AccountLinks.redrawRows).
  function redrawOwnedRows() {
    var v = view;
    var el = v && v.alive && state.account && page();
    if (el && root.AccountLinks) root.AccountLinks.redrawRows(el, linkDeps(v, el));
  }
  function myFullText(max) {
    return 'List full. ' + (max > 0 ? 'Your account keeps at most ' + max + ' node' + (max === 1 ? '' : 's') + ' in My Mesh. ' : '') + 'Remove one to add another.';
  }
  // writer is registered once, at load (#1670): a page whose account read
  // failed, or another tab's sign-in, still reaches it. Without the
  // account read on this page it changes nothing yet (sendOrRead).
  var writer = {
    add: function (entry) {
      return sendOrRead(function () { sendMyNodes({ op: 'add', nodes: [toServerNode(entry)] }, myFailed('add', entry)).catch(ignore); },
        function () {
          // The account read found the list full (#1685 review): say so.
          if (MyNodes.add(entry.pubkey, entry.name) === false) {
            favNotice(myFullText(state.account && state.account.limits && Number(state.account.limits.maxMyNodes)));
          }
        });
    },
    remove: function (pubkey) {
      var k = String(pubkey).trim().toLowerCase();
      // What a refusal puts back (#1685): the entry as the list holds it now.
      var entry = MyNodes.list().filter(function (n) { return String(n.pubkey).trim().toLowerCase() === k; })[0];
      return sendOrRead(function () { sendMyNodes({ op: 'remove', pubkey: String(pubkey).toLowerCase() }, myFailed('remove', entry)).catch(ignore); },
        function () { MyNodes.remove(pubkey); });
    }
  };
  if (root.MyNodes && root.MyNodes.setWriter) root.MyNodes.setWriter(writer);

  // ── Favorites on the account (#342 M2) ────────────────────────────────

  // adoptFavorites hands the account's favorites to Favorites while the
  // account keeps them on the account, and drops the account copy when it
  // does not (switch off, or turned off on another device).
  function favoritesOn(acc) { return !!(root.Favorites && acc && acc.sync && acc.sync.favorites); }
  function adoptFavorites(acc) {
    var F = root.Favorites;
    if (!F) return;
    if (favoritesOn(acc)) F.setAccount(acc.identityPrefix, identityIds(acc), acc.favorites || [], acc.limits && acc.limits.maxFavorites);
    else F.clearAccount();
  }

  // favNoticeText is the line a star that did not reach the account shows.
  function favNoticeText(reason) {
    var r = String(reason || '').trim();
    if (!r || /^HTTP \d+$/.test(r) || /fetch/i.test(r)) return 'Not saved to your account. Try again.';
    return 'Not saved to your account. ' + r.charAt(0).toUpperCase() + r.slice(1) + (/[.!?]$/.test(r) ? '' : '.');
  }
  function favFullText(max) { return 'Your account keeps at most ' + max + ' favorites. Remove one to star another.'; }
  // favNotice shows a line on whatever page the star (or My Mesh change,
  // #1670) was made, for a few seconds. One element, built with DOM
  // calls; nothing per row. It lives in a role="status" region that is
  // there, empty, from load (#1685 review), so a screen reader says the
  // first notice too; the same text again while it is shown goes and
  // comes back a moment later, so it is said again.
  var noticeRegion = null, noticeBox = null;
  function ensureNoticeRegion() {
    var doc = root.document;
    if (noticeRegion || !doc || !doc.body) return noticeRegion;
    noticeRegion = doc.createElement('div');
    noticeRegion.className = 'fav-notice-region';
    noticeRegion.setAttribute('role', 'status');
    doc.body.appendChild(noticeRegion);
    return noticeRegion;
  }
  if (root.document) {
    if (root.document.body) ensureNoticeRegion();
    else if (root.document.addEventListener) root.document.addEventListener('DOMContentLoaded', ensureNoticeRegion);
  }
  function favNotice(text) {
    var region = ensureNoticeRegion();
    if (!region) return;
    var n = noticeBox;
    if (!n) {
      n = noticeBox = root.document.createElement('div');
      n.id = 'favNotice';
      n.className = 'fav-notice';
      n.setAttribute('data-testid', 'fav-notice');
      n.hidden = true;
      region.appendChild(n);
    }
    clearTimeout(favNotice.timer);
    function show() {
      n.hidden = false;
      favNotice.timer = setTimeout(function () { n.hidden = true; }, 8000);
    }
    if (!n.hidden && n.textContent === text) {
      n.hidden = true;
      favNotice.timer = setTimeout(show, 150);
      return;
    }
    n.textContent = text;
    show();
  }
  // favFailed: a star that did not reach the account says so. A refused
  // one is taken back in this browser at once (Favorites.revert), so it
  // never looks saved, and the account is read again so this browser shows
  // what the account holds: the stars on the page are drawn again once it
  // is (favRedraw), now or after the last open write. One the server has
  // not confirmed (out.unknown: the poller gave up, or the request is
  // gone) says so, and the read after the last open write shows the truth.
  var favRedraw = false;
  function redrawStars() {
    favRedraw = false;
    if (typeof root.refreshFavStars === 'function') root.refreshFavStars();
  }
  var FAV_UNCONFIRMED = 'Not confirmed by your account yet. Reload the page in a moment to check.';
  var FAV_UNREACHABLE = 'it cannot be reached right now, try again in a moment';
  // writeRefused is that failure path, shared by favorites and My Mesh
  // (#1685): takeBack undoes the refused change in this browser.
  function writeRefused(out, takeBack) {
    if (out.unknown) { favNotice(FAV_UNCONFIRMED); return; }
    favNotice(favNoticeText(out.error));
    takeBack();
    if (!openWrites && state.account) refreshAccount();
  }
  function favFailed(out, op, pubkey) {
    writeRefused(out, function () {
      if (root.Favorites) root.Favorites.revert(op, pubkey);
      redrawStars();
      favRedraw = true;
    });
  }
  // sendFavorites is the only sender of POST /api/account/favorites for a
  // single star; each 202 goes to trackWrite like a My nodes change.
  function sendFavorites(op, pubkey) {
    var fail = function (out) { favFailed(out, op, pubkey); };
    return call('POST', '/account/favorites', { op: op, pubkey: String(pubkey).toLowerCase() }).then(function (res) {
      trackWrite(res, fail);
      return res;
    }, function (err) {
      writeFailed(err);
      fail({ unknown: false, error: err && err.message });
      throw err;
    });
  }
  // accountRead: one account read for every star or My Mesh change made
  // while the account was not read on this page (coalesced: a burst of
  // taps costs one GET). When the config could not be read at boot, boot
  // runs again, so the account page knows accounts are on once the server
  // can be reached.
  var accountRead = null;
  function readAccountOnce() {
    if (!accountRead) {
      var p;
      if (state.configFailed) { state.configFailed = false; state.boot = null; p = boot(); }
      else p = state.booted || !state.boot ? refreshAccount() : state.boot;
      accountRead = p.then(function () { accountRead = null; }, function () { accountRead = null; });
    }
    return accountRead;
  }
  // sendOrRead (review F2 of #342, #1670): with the account read on this
  // page the change is sent (send) and true comes back. Without (boot
  // still running, or the account API could not be reached at boot)
  // nothing changes yet (false): the account is read first, then the
  // change is made again (redo, through Favorites or MyNodes), in the
  // store that is current then (the account's, or this browser's own
  // after a sign-out); while the account still cannot be reached the page
  // says it was not saved. after (optional) runs once that is done.
  function sendOrRead(send, redo, after) {
    if (state.account) { send(); return true; }
    readAccountOnce().then(function () {
      if (state.account || !MyNodes.signedIn()) redo();
      else favNotice(favNoticeText(FAV_UNREACHABLE));
      if (after) after();
    });
    return false;
  }
  function favSend(op, pubkey) {
    return sendOrRead(function () { sendFavorites(op, pubkey).catch(ignore); }, function () {
      if (op === 'add') root.Favorites.add(pubkey); else root.Favorites.remove(pubkey);
    }, redrawStars);
  }
  var favWriter = {
    add: function (pubkey) { return favSend('add', pubkey); },
    remove: function (pubkey) { return favSend('remove', pubkey); },
    full: function (max) { favNotice(favFullText(max)); }
  };
  if (root.Favorites) root.Favorites.setWriter(favWriter);

  // queuedOutcome posts body to path and resolves once the ingestor applied
  // or refused it: {ok, error, unknown, deleted}. Only the ingestor's
  // "error" and a 4xx answer to the POST are refusals; a lost reply, a 5xx
  // or a poller that gave up is unknown (it may still be applied). deleted
  // is what a done "turn off" deleted (favoritesDeleted).
  function queuedOutcome(path, body) {
    var AL = root.AccountLinks;
    return call('POST', path, body).then(function (res) {
      return new Promise(function (resolve) {
        waitApplied(res && res.requestId, function () { return true; }, function (st) {
          var out = AL ? AL.writeOutcome(st) : { ok: false, unknown: true, error: '' };
          out.deleted = st && Array.isArray(st.favoritesDeleted) ? st.favoritesDeleted : [];
          resolve(out);
        });
      });
    }, function (err) {
      writeFailed(err);
      var refused = !!(err && err.status >= 400 && err.status < 500);
      return { ok: false, unknown: !refused, error: (err && err.message) || '', deleted: [] };
    });
  }
  // setFavoritesSync turns "Keep my favorites on my account" on or off.
  // Off (review F1): this browser keeps the account's favorites as its own
  // stars from the moment it is confirmed, reads the account again and
  // keeps what is new there, and only then sends it, so a tab closed
  // meanwhile, a lost reply or an unconfirmed outcome loses none; once
  // applied it adds what the server says it deleted (a star another device
  // added in between). Only an explicit refusal takes back what it
  // added. Either way the account is read again. Resolves {ok, error,
  // unknown, kept}: kept counts the favorites this browser keeps.
  function setFavoritesSync(on) {
    var F = root.Favorites;
    var keep = [], added = [];
    function keepStored() {
      if (on || !F || !F.syncOn()) return;
      var now = F.stored();
      keep = keep.concat(now.filter(function (k) { return keep.indexOf(k) < 0; }));
      added = added.concat(F.addToBrowser(now));
    }
    keepStored();
    // Read the account once more right before it is turned off, so a star
    // another device added is kept also when the outcome stays unknown. A
    // read that fails changes nothing.
    var fresh = !on && F ? refreshAccount().then(keepStored) : Promise.resolve();
    return fresh.then(function () {
      return queuedOutcome('/account/sync', { favorites: !!on });
    }).then(function (out) {
      if (!on && F) {
        if (out.ok || out.unknown) {
          var more = out.deleted.concat(F.syncOn() ? F.stored() : []);
          F.addToBrowser(more);
          out.kept = keep.concat(more.filter(function (k) { return keep.indexOf(k) < 0; }))
            .filter(function (k, i, a) { return a.indexOf(k) === i; }).length;
        } else if (!state.account || F.syncOn()) {
          // Refused, and the account still has them. With the switch
          // already off (another tab or device) this browser keeps them.
          F.removeFromBrowser(added);
        }
      }
      return refreshAccount().then(function () { return out; });
    });
  }
  // addAllFavorites sends this browser's stars the account lacks, as many
  // as fit, in one add-all; the rest stay in this browser only.
  // Resolves {ok, error, unknown, sent, left}.
  function addAllFavorites() {
    var F = root.Favorites;
    var plan = F ? F.addAllPlan() : { send: [], left: [] };
    if (!plan.send.length) return Promise.resolve({ ok: !plan.left.length, error: '', unknown: false, sent: [], left: plan.left });
    return queuedOutcome('/account/favorites', { op: 'add-all', pubkeys: plan.send }).then(function (out) {
      if (out.ok) F.dismissMigration();
      return refreshAccount().then(function () {
        return { ok: out.ok, error: out.error, unknown: out.unknown, sent: plan.send, left: plan.left };
      });
    });
  }

  // openWrites counts the My nodes changes the ingestor has not applied
  // yet. trackWrite follows one (res is the 202's {requestId}); after the
  // last one the account is read again (syncAccount). The poller ends on
  // its own after pollMaxAttempts, or once the account is signed out.
  var openWrites = 0;
  // onFail (optional) gets the outcome ({error, unknown}) when the ingestor
  // refused it, or when it is not confirmed (the request is gone, or the
  // poller gave up).
  function trackWrite(res, onFail) {
    var id = res && res.requestId;
    var AC = root.AntennaClaims, AL = root.AccountLinks;
    if (!id || !AC || !AL) return;
    openWrites++;
    var settled = false;
    function settle() {
      if (settled) return;
      settled = true;
      openWrites--;
      if (!openWrites) syncAccount(false);
    }
    AC.createStatusPoller({
      settings: AC.DEFAULT_SETTINGS,
      isAlive: function () { if (!state.account) settle(); return !!state.account; },
      fetchStatus: function (rid) { return call('GET', '/account/requests/' + encodeURIComponent(rid)); },
      keepGoing: function (st) { return !AL.writeOutcome(st).done; },
      onUpdate: function (st) {
        var out = AL.writeOutcome(st);
        if (!out.done) return;
        if (!out.ok && onFail) onFail(out);
        settle();
      },
      onGiveUp: function () {
        if (onFail) onFail({ ok: false, unknown: true, error: '' });
        settle();
      }
    }).start(id);
  }

  // syncAccount reads the account again and, with the Account page open,
  // draws what changed: on opening the page (full) everything when the
  // account differs; after a My nodes change only the links section, and
  // only when the nodes it offers changed (or it said "Saving…"), so an
  // open form survives.
  function syncAccount(full) {
    if (!state.account || openWrites) return;
    var v = view;
    var before = JSON.stringify(state.account);
    var offered = linkSignature();
    refreshAccount().then(function () {
      if (!v || view !== v || !v.alive || !state.account || openWrites) return;
      var el = page();
      if (!el || !el.querySelector('#acctLinksHost')) return;
      if (full) { if (JSON.stringify(state.account) !== before) renderAccount(); }
      else {
        if (linkSignature() !== offered || v.linksSyncing) renderLinks(el);
        redrawFollow(el); // #1762: the list the account now holds
      }
    });
  }

  // waitApplied polls a queued write's status until the ingestor has
  // applied or refused it, then calls onDone with the last status. One
  // poller per write, ended when isAlive() turns false.
  function waitApplied(id, isAlive, onDone) {
    var AL = root.AccountLinks, AC = root.AntennaClaims;
    if (!id || !AL || !AC) { onDone(null); return; }
    AC.createStatusPoller({
      settings: AC.DEFAULT_SETTINGS,
      isAlive: isAlive,
      fetchStatus: function (rid) { return call('GET', '/account/requests/' + encodeURIComponent(rid)); },
      keepGoing: function (st) { return !AL.writeOutcome(st).done; },
      onUpdate: function (st) { if (AL.writeOutcome(st).done) onDone(st); },
      onGiveUp: function () { onDone({ status: 'timeout' }); }
    }).start(id);
  }

  // linkFor is the signed-in account's active link to pubkey, or null
  // (#1018 M2d: the node page offers the owner's form).
  function linkFor(pubkey) {
    var links = state.account && state.account.links;
    var pk = String(pubkey || '').toLowerCase();
    if (!Array.isArray(links)) return null;
    for (var i = 0; i < links.length; i++) if (links[i] && links[i].pubkey === pk) return links[i];
    return null;
  }

  function linkSignature() {
    var AL = root.AccountLinks;
    if (!AL || !state.account) return '';
    return AL.linkable(state.account.myNodes, state.account.links, MyNodes.keys()).map(function (n) { return n.pubkey; }).join(',');
  }

  function readPending() {
    try { return JSON.parse(root.sessionStorage.getItem(PENDING_KEY)); } catch (e) { return null; }
  }
  function writePending(p) {
    try {
      if (p) root.sessionStorage.setItem(PENDING_KEY, JSON.stringify(p));
      else root.sessionStorage.removeItem(PENDING_KEY);
    } catch (e) { /* private mode */ }
  }

  // ── Home entry ────────────────────────────────────────────────────────

  // mountEntry fills el with the Home hero's account line once boot knows:
  // nothing with accounts off, a sign-in link signed out, who is signed in.
  function mountEntry(el) {
    if (!el) return;
    boot().then(function () {
      if (!el.isConnected || !state.config || !state.config.enabled) return;
      if (state.account) {
        var who = state.account.displayName || state.account.identityName || 'your companion';
        var unread = Number(state.account.unreadNotices) || 0;
        el.innerHTML = '<a class="home-account-link" href="#/account' + (unread ? '?tab=notices' : '') + '" data-testid="home-account">' +
          '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-key"/></svg> ' + esc('Signed in as ' + who) +
          (unread ? ' <span class="acct-unread" data-testid="home-account-unread">' + esc(unread + ' new') + '</span>' : '') + '</a>';
      } else {
        el.innerHTML = '<a class="home-account-link" href="#/account" data-testid="home-account">' +
          '<svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-key"/></svg> ' +
          'Sign in to keep My Mesh on every device</a>';
      }
    });
  }

  // ── Page ──────────────────────────────────────────────────────────────

  var view = null; // { container, poller, alive, hintTimer, confirm }

  function init(container, param) {
    destroy();
    view = { container: container, alive: true, poller: null, hintTimer: null, hadFocus: false };
    // hadFocus: the owner is working on this page, so a re-render that
    // drops focus puts it back (refocus). Not on the first draw or a
    // background sync while focus is elsewhere.
    var v = view;
    v.onFocusIn = function () { v.hadFocus = true; };
    v.onFocusOut = function (e) { if (e.relatedTarget && !container.contains(e.relatedTarget)) v.hadFocus = false; };
    container.addEventListener('focusin', v.onFocusIn);
    container.addEventListener('focusout', v.onFocusOut);
    container.innerHTML = '<div class="acct-page" data-testid="account-page"><p class="acct-muted">Loading…</p></div>';
    // Booted earlier in this page load (SPA navigation): the account may
    // have changed since, so read it again once the page is drawn.
    var booted = state.booted;
    boot().then(function () {
      if (view !== v) return;
      var oneClick = root.AccountOneClick;
      // Do the usual account refresh *before* reattaching local radio
      // messages. The session may have changed in another tab.
      if (booted && oneClick && oneClick.hasPanel && oneClick.hasPanel(linkSession)) {
        refreshAccount().then(function (acc) {
          if (view !== v) return;
          if (!acc && state.account) {
            page().textContent = 'Could not check your account. Reopen this page to see the linking result.';
            return;
          }
          render(param);
        });
        return;
      }
      render(param);
      if (booted) syncAccount(true);
    });
  }

  function destroy() {
    if (!view) return;
    view.alive = false;
    view.container.removeEventListener('focusin', view.onFocusIn);
    view.container.removeEventListener('focusout', view.onFocusOut);
    if (view.poller) view.poller.cancel();
    if (view.linkPoller) view.linkPoller.cancel();
    if (view.hintTimer) clearTimeout(view.hintTimer);
    view = null;
  }

  function page() { return view && view.container.querySelector('.acct-page'); }

  // refocus: after a re-render of the page the owner was working on, focus
  // goes to the outcome or the heading instead of falling to <body> (F1).
  // target (optional) is where it goes instead.
  function refocus(el, target) { if (view && view.hadFocus) landFocus(el, target); }

  function hashParam(name) {
    var q = (root.location.hash.split('?')[1] || '');
    var m = new RegExp('(?:^|&)' + name + '=([^&]*)').exec(q);
    return m ? decodeURIComponent(m[1]) : '';
  }

  function render() {
    var el = page();
    if (!el) return;
    if (!state.config || !state.config.enabled) {
      el.innerHTML = '<section class="acct-card"><h1>Account</h1><p>Accounts are not switched on for this site.</p></section>';
      return;
    }
    if (state.account) { renderAccount(); return; }
    var p = readPending();
    if (pendingUsable(p, Date.now())) { renderCode(p); return; }
    writePending(null);
    renderChoose(normalizeKey(hashParam('pubkey')));
  }

  // Step 1: which companion? line (optional) is the outcome of what came
  // before (sign out everywhere, delete, a removal).
  function renderChoose(prefill, line) {
    var el = page();
    el.innerHTML =
      '<section class="acct-card" data-testid="account-signin">' +
        '<h1>Sign in</h1>' +
        '<p class="acct-lead">Your companion radio is your account’s identity: no password and no e-mail. Your My Mesh list then follows you to every device.</p>' +
        '<label class="acct-label" for="acctSearch">Which companion?</label>' +
        '<input id="acctSearch" class="input acct-input" type="text" autocomplete="off" spellcheck="false" placeholder="Companion name or public key" value="' + esc(prefill) + '">' +
        '<ul class="acct-results" id="acctResults" aria-live="polite"></ul>' +
        '<p class="acct-status" id="acctError" role="alert"></p>' +
        '<p class="acct-note">Only a companion can sign in. Which nodes are on your list, and that your companion has an account, is never shown publicly.</p>' +
      '</section>';
    var dev = deviceBlock();
    if (dev) {
      var label = el.querySelector('.acct-label');
      label.parentNode.insertBefore(dev, label);
      dev.addEventListener('click', function (e) {
        var b = e.target.closest('.acct-device-btn');
        if (b && !b.disabled) signInWithDevice(b.getAttribute('data-kind'));
      });
    }
    slotCompanionSignIn(el);
    renderPasskeySignIn(el);
    var update = searchCompanions(el.querySelector('#acctSearch'), el.querySelector('#acctResults'), startSignIn);
    if (prefill) update();
    var out = line && line.text && el.querySelector('#acctError');
    if (out) {
      out.textContent = line.text;
      out.setAttribute('data-kind', line.kind);
      out.setAttribute('data-testid', 'account-outcome');
    }
    refocus(el);
  }

  // slotCompanionSignIn wraps the Bluetooth/USB block (deviceBlock) in the
  // companion sign-in slot. #1170 M2 puts its "Sign in with companion"
  // button here.
  function slotCompanionSignIn(el) {
    var dev = el.querySelector('.acct-device');
    if (!dev) return;
    var or = dev.nextElementSibling;
    var slot = root.document.createElement('div');
    slot.className = 'acct-companion-slot';
    slot.setAttribute('data-slot', 'companion-signin');
    slot.setAttribute('data-testid', 'account-companion-slot');
    dev.parentNode.insertBefore(slot, dev);
    slot.appendChild(dev);
    if (or && or.classList.contains('acct-or')) slot.appendChild(or);
  }

  // renderPasskeySignIn puts "Sign in with passkey" at the top of the
  // sign-in card (#1170 M1, account-passkeys.js), then a separator before
  // the companion. Only when the operator switched passkeys on and this
  // browser has WebAuthn.
  function renderPasskeySignIn(el) {
    var AP = root.AccountPasskeys;
    var card = el.querySelector('.acct-card');
    if (!card || !AP || !state.config || !state.config.passkeys || !AP.supported(root)) return;
    var lead = card.querySelector('.acct-lead');
    var host = root.document.createElement('div');
    host.className = 'acct-passkey-host';
    var sep = root.document.createElement('hr');
    sep.className = 'acct-sep';
    var at = lead ? lead.nextSibling : card.firstChild;
    card.insertBefore(host, at);
    card.insertBefore(sep, at);
    var v = view;
    AP.renderSignIn(host, {
      call: call,
      get: function (opts) { return root.navigator.credentials.get(opts); },
      onSignedIn: function () { return passkeySignedIn(v); }
    });
  }

  // passkeySignedIn: the session cookie is set, so read the account again
  // (boot caches its first answer) and draw it. No "This is me" step: the
  // passkey was added from inside this account. Resolves false when the
  // account could not be read.
  function passkeySignedIn(v) {
    writePending(null);
    state.boot = null;
    return boot().then(function () {
      if (view !== v || !v.alive) return true;
      if (!state.account) return false;
      render();
      return true;
    });
  }

  // searchCompanions wires a search box to its result list: a pasted key is
  // offered at once, a name is looked up (companions only), and a tap on a
  // result calls onPick(pubkey). Shared by sign-in and adding a companion
  // (#1129). Returns the update function.
  function searchCompanions(input, results, onPick) {
    var timer = null;
    var seq = 0;
    function update() {
      var q = input.value;
      var key = normalizeKey(q);
      if (key) {
        results.innerHTML = '<li><button type="button" class="btn btn-secondary acct-pick" data-key="' + esc(key) + '">Use key ' + esc(key.slice(0, 8)) + '…</button></li>';
        return;
      }
      if (String(q).trim().length < 2) { results.innerHTML = ''; return; }
      var mine = ++seq;
      root.api('/nodes/search?q=' + encodeURIComponent(String(q).trim()), { ttl: root.CLIENT_TTL && CLIENT_TTL.nodeSearch }).then(function (data) {
        if (mine !== seq || !view) return;
        var list = companions(data && data.nodes);
        results.innerHTML = list.length ? list.map(function (n) {
          return '<li><button type="button" class="btn btn-secondary acct-pick" data-key="' + esc(n.public_key) + '">' +
            '<span class="acct-pick-name">' + esc(n.name || 'Unnamed companion') + '</span> <span class="acct-muted">' + esc(String(n.public_key).slice(0, 8)) + '…</span></button></li>';
        }).join('') : '<li class="acct-muted">No companion found. Paste its public key, or send a flood advert from it first.</li>';
      }, function () { /* the search is a convenience: a pasted key still works */ });
    }
    input.addEventListener('input', function () { clearTimeout(timer); timer = setTimeout(update, 250); });
    results.addEventListener('click', function (e) {
      var b = e.target.closest('.acct-pick');
      if (b) onPick(b.getAttribute('data-key'));
    });
    return update;
  }

  // firmwareNote is the line under the buttons: which button fits which
  // firmware, naming only the buttons this browser offers (Android Chrome
  // has no Web Serial). The Bluetooth picker lists only companions with the
  // MeshCore service, so a USB build leaves it empty and closing it is
  // silent: the line says what an empty list means.
  function firmwareNote(sup) {
    var empty = 'An empty Bluetooth list means the MeshCore app still holds your companion, or it runs USB firmware';
    if (sup.bluetooth && sup.serial) return 'Most companion builds have either Bluetooth or USB: Bluetooth firmware → Bluetooth, USB firmware → USB. ' + empty + ': then use USB.';
    if (sup.bluetooth) return 'Bluetooth needs Bluetooth firmware; most companion builds have either Bluetooth or USB. ' + empty + ': then use the code below.';
    return 'USB needs USB firmware; most companion builds have either Bluetooth or USB. On Bluetooth firmware, use the code below.';
  }

  // deviceBlock is the Bluetooth/USB offer above the code flow, built with
  // createElement: one button per transport this browser has, or the line
  // saying why there is none; null when the site has companionSignIn off.
  // The status line sits right under the buttons, so a failure and its hint
  // stay in view on a short phone (above the bottom menu).
  function domEl(tag, cls, text, attrs) {
    var e = root.document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    if (attrs) for (var k in attrs) if (Object.prototype.hasOwnProperty.call(attrs, k)) e.setAttribute(k, attrs[k]);
    return e;
  }
  function deviceBlock() {
    if (!state.config || !state.config.companionSignIn) return null;
    var CL = root.CompanionLink;
    var sup = CL ? CL.support() : { any: false };
    var wrap = domEl('div', 'acct-device-wrap');
    var box = domEl('div', 'acct-device', null, { 'data-testid': 'account-device' });
    if (sup.any) {
      var row = domEl('div', 'acct-actions');
      if (sup.bluetooth) row.appendChild(domEl('button', 'btn btn-primary acct-device-btn', 'Sign in with Bluetooth', { type: 'button', 'data-kind': 'bluetooth', 'data-testid': 'account-sign-bluetooth' }));
      if (sup.serial) row.appendChild(domEl('button', 'btn btn-primary acct-device-btn', 'Sign in with USB', { type: 'button', 'data-kind': 'serial', 'data-testid': 'account-sign-usb' }));
      box.appendChild(row);
      box.appendChild(domEl('p', 'acct-status', null, { id: 'acctDeviceStatus', 'aria-live': 'polite', 'data-testid': 'account-device-status' }));
      box.appendChild(domEl('p', 'acct-note', firmwareNote(sup), { 'data-testid': 'account-device-firmware' }));
      box.appendChild(domEl('p', 'acct-note', 'Your companion signs a one-time challenge. Its private key never leaves the radio, and nothing is renamed or sent on air. ' +
        'The first time, prove it with the code in its name below. Close the MeshCore app first: a companion talks to one app at a time.'));
    } else {
      box.appendChild(domEl('p', 'acct-note', CL ? CL.UNSUPPORTED_TEXT : '', { 'data-testid': 'account-device-unsupported' }));
    }
    wrap.appendChild(box);
    wrap.appendChild(domEl('p', 'acct-or', sup.any ? 'Or sign in with a code in your companion’s name:' : 'Sign in with a code in your companion’s name:'));
    return wrap;
  }

  function deviceStatus(text, kind) {
    var s = page() && page().querySelector('#acctDeviceStatus');
    if (!s) return;
    s.textContent = text;
    s.setAttribute('data-kind', kind || 'info');
  }

  function asciiBytes(s) {
    if (typeof root.TextEncoder === 'function') return new root.TextEncoder().encode(s);
    var out = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0x7f;
    return out;
  }

  // signInWithDevice runs the Bluetooth/USB sign-in from a button tap
  // (#1170 M2): the companion's key from SELF_INFO, a challenge from the
  // server, the companion's signature over its ASCII bytes, then POST
  // /api/account/login/signed {challengeId, pubkey, signature}. A 200 has
  // set the session cookie: straight to "Signed in as …". The link is
  // closed whatever happens; on a failure the buttons work again and a
  // closed picker says nothing.
  function signInWithDevice(kind) {
    var v = view;
    var el = page();
    if (!root.CompanionLink || !v || !el) return;
    var btns = el.querySelectorAll('.acct-device-btn');
    var opener = el.querySelector('.acct-device-btn[data-kind="' + kind + '"]');
    function busy(on) { for (var i = 0; i < btns.length; i++) btns[i].disabled = on; }
    busy(true);
    withCompanion(kind, deviceStatus, function (link, info) {
      return call('POST', '/account/login/challenge', {}).then(function (c) {
        if (!loginChallengeOk(c, root.location && root.location.host)) throw refuseChallenge(c, root.location && root.location.host, 'CoreScope-login-v1');
        return root.CompanionLink.sign(link, asciiBytes(c.challenge)).then(function (sig) {
          return call('POST', '/account/login/signed', { challengeId: c.challengeId, pubkey: info.pubkey, signature: root.CompanionLink.hex(sig) });
        });
      });
    }).then(function (who) {
      writePending(null);
      if (view === v) renderConfirm(who, true);
    }, function (e) {
      if (view !== v) return;
      busy(false);
      var text = signedError(e, kind);
      deviceStatus(text, text ? 'error' : 'info');
      // The disabled button dropped focus (#1170 F1): onto the refusal, or
      // back to the button when a closed picker says nothing.
      refocus(el, text ? null : opener);
    });
  }

  // withCompanion is one Bluetooth/USB session: connect, read the
  // companion's key and name from SELF_INFO, then run(link, info). status
  // (text) reports each step. Resolves with run's result; the link is
  // closed whatever happens.
  function withCompanion(kind, status, run) {
    var CL = root.CompanionLink;
    var link = kind === 'serial' ? CL.serial() : CL.bluetooth();
    status('Connecting to your companion…');
    var done = link.connect().then(function () {
      return CL.selfInfo(link);
    }).then(function (i) {
      status('Connected to ' + (i.name || 'your companion') + ' (' + i.pubkey.slice(0, 8) + '…). Asking it to sign…');
      return run(link, i);
    });
    function close() { try { return Promise.resolve(link.close()).catch(function () {}); } catch (e) { return Promise.resolve(); } }
    return done.then(function (r) { return close().then(function () { return r; }); },
      function (e) { return close().then(function () { throw e; }); });
  }

  // signWithCompanion is the Bluetooth/USB proof for adding a companion
  // (#1129, account-identities.js): post {pubkey} to challengePath, have
  // the companion sign the challenge and post {challengeId, signature} to
  // signedPath. Resolves with {info, res}.
  function signWithCompanion(kind, challengePath, signedPath, status) {
    var CL = root.CompanionLink;
    var info = null;
    return withCompanion(kind, status, function (link, i) {
      info = i;
      return call('POST', challengePath, { pubkey: i.pubkey }).then(function (c) {
        var host = root.location && root.location.host;
        if (!addChallengeOk(c, host, i.pubkey)) throw refuseChallenge(c, host, 'CoreScope-addid-v1');
        return CL.sign(link, asciiBytes(c.challenge)).then(function (sig) {
          return call('POST', signedPath, { challengeId: c.challengeId, signature: CL.hex(sig) });
        });
      });
    }).then(function (res) { return { info: info, res: res }; });
  }

  function startSignIn(pubkey) {
    var err = page() && page().querySelector('#acctError');
    call('POST', '/account/login', { pubkey: pubkey }).then(function (res) {
      var p = {
        requestId: res.requestId, code: res.code, redeemSecret: res.redeemSecret, expiresAt: res.expiresAt,
        budget: res.nameBudgetBytes, suggestedName: res.suggestedName, startedAt: Date.now()
      };
      writePending(p);
      if (view) renderCode(p);
    }, function (e) {
      if (err) { err.textContent = loginError(e); err.setAttribute('data-kind', 'error'); }
    });
  }

  // Step 2 and 3: the code, then waiting for the advert.
  function renderCode(p) {
    var el = page();
    var fit = nameFits(p.suggestedName, p.code, p.budget);
    el.innerHTML =
      '<section class="acct-card" data-testid="account-code">' +
        '<h1>Your sign-in code</h1>' +
        '<p class="acct-code" data-testid="account-code-value">' + esc(p.code) + '</p>' +
        '<ol class="acct-steps">' +
          '<li>Set this as your companion’s name in the MeshCore app:' +
            '<div class="acct-name-row"><code class="acct-name" data-testid="account-suggested-name">' + esc(p.suggestedName) + '</code>' +
            '<button type="button" class="btn btn-secondary acct-copy" data-testid="account-copy">Copy name</button></div>' +
            '<p class="acct-muted acct-bytes" data-kind="' + (fit.ok ? 'success' : 'error') + '">' + esc(nameFitsText(fit)) + '</p></li>' +
          '<li>Send a <strong>Flood</strong> advert. A zero-hop advert only reaches radios next to you.</li>' +
        '</ol>' +
        '<p class="acct-status" id="acctStatus" aria-live="polite" data-testid="account-status"></p>' +
        '<p class="acct-hint" id="acctHint" hidden>No observer has heard it yet. Send the flood advert again, or try closer to a repeater.</p>' +
        '<p class="acct-note">Your name is public for a few minutes. Change it back afterwards.</p>' +
        '<div class="acct-actions"><button type="button" class="btn btn-secondary acct-cancel" data-testid="account-cancel">Cancel</button></div>' +
      '</section>';
    el.querySelector('.acct-copy').addEventListener('click', function () {
      var b = this;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(p.suggestedName).then(function () { b.textContent = 'Copied'; }, function () {});
      }
    });
    el.querySelector('.acct-cancel').addEventListener('click', function () {
      if (view && view.poller) view.poller.cancel();
      writePending(null);
      renderChoose('');
    });
    var wait = Math.max(0, HINT_AFTER_MS - (Date.now() - (p.startedAt || Date.now())));
    view.hintTimer = setTimeout(function () {
      var h = page() && page().querySelector('#acctHint');
      if (h) h.hidden = false;
    }, wait);
    refocus(el);
    pollSignIn(p);
  }

  function showStatus(line) {
    var s = page() && page().querySelector('#acctStatus');
    if (!s) return;
    s.textContent = line.text;
    s.setAttribute('data-kind', line.kind);
  }

  function pollSignIn(p) {
    var AC = root.AntennaClaims;
    var v = view;
    v.poller = AC.createStatusPoller({
      settings: AC.DEFAULT_SETTINGS,
      isAlive: function () { return v.alive; },
      fetchStatus: function (id) { return call('GET', '/account/login/' + encodeURIComponent(id)); },
      keepGoing: function (st) { return !statusLine(st).done; },
      onUpdate: function (st) {
        var line = statusLine(st);
        showStatus(line);
        if (line.redeem) redeem(p);
        else if (line.done) writePending(null);
      },
      onGiveUp: function () {
        showStatus({ text: 'Still waiting. Send the flood advert again, then reload this page.', kind: 'warn' });
      }
    });
    showStatus(statusLine({ status: 'queued' }));
    v.poller.start(p.requestId);
  }

  function redeem(p) {
    call('POST', '/account/session', { requestId: p.requestId, redeemSecret: p.redeemSecret }).then(function (who) {
      writePending(null);
      if (view) renderConfirm(who, false);
    }, function () {
      writePending(null);
      showStatus({ text: 'The sign-in could not be completed. Ask for a new code.', kind: 'error' });
    });
  }

  // Step 4: who signed in, so a wrong companion can still be backed out of.
  // signed: Bluetooth/USB, so there is no name to give back.
  function renderConfirm(who, signed) {
    var el = page();
    var name = who && who.identityName ? who.identityName : 'your companion';
    el.innerHTML =
      '<section class="acct-card" data-testid="account-confirm">' +
        '<h1>Signed in</h1>' +
        '<p>Signed in as <strong>' + esc(name) + '</strong> <span class="acct-muted">(' + esc(who && who.identityPrefix) + '…)</span>.</p>' +
        (signed ? '' : '<p class="acct-note">Remember to give your companion its old name back.</p>') +
        '<div class="acct-actions">' +
          '<button type="button" class="btn btn-primary acct-me" data-testid="account-this-is-me">This is me</button>' +
          '<button type="button" class="btn btn-secondary acct-not-me" data-testid="account-not-me">Not me – cancel</button>' +
        '</div>' +
      '</section>';
    el.querySelector('.acct-me').addEventListener('click', function () {
      state.boot = null;
      boot().then(function () { if (view) render(); });
    });
    el.querySelector('.acct-not-me').addEventListener('click', function () {
      call('DELETE', '/account/session').catch(function () {}).then(function () {
        signedOut();
        if (view) renderChoose('');
      });
    });
    refocus(el);
  }

  // The signed-in account (#1762): who is signed in and Sign out; the
  // nodes the account owns ("You own", account-links.js); the My Mesh nodes
  // it does not own ("You follow"), so no node stands twice; then the
  // settings, each a short row that opens and shows its state when closed.
  // The page is drawn again after every write: rows that are open stay
  // open, and a row's body whose data did not change is kept as it is
  // (with what is typed in it and the flow it shows).
  var SETTINGS = [
    { key: 'signin', icon: 'ph-key', title: 'Sign-in' },
    { key: 'name', icon: 'ph-user-check', title: 'Display name' },
    { key: 'favorites', icon: 'ph-star', title: 'Favorites on all devices' },
    { key: 'notices', icon: 'ph-envelope-simple', title: 'Notices' },
    { key: 'security', icon: 'ph-lock', title: 'Security' }
  ];
  // TAB_ROWS: the ?tab= of a link into the page and the row it opens.
  var TAB_ROWS = { signin: 'signin', companions: 'signin', passkeys: 'signin', name: 'name', favorites: 'favorites', notices: 'notices', security: 'security' };
  // tabRow: the row a ?tab= value opens, or '' (review F2: only TAB_ROWS'
  // own names, so ?tab=constructor or __proto__ opens nothing).
  function tabRow(t) {
    return typeof t === 'string' && Object.prototype.hasOwnProperty.call(TAB_ROWS, t) ? TAB_ROWS[t] : '';
  }

  // ownedKeys: the lower-case keys of the nodes the account owns (any tier).
  function ownedKeys(acc) {
    var out = {};
    ((acc && acc.links) || []).forEach(function (l) { if (l && l.pubkey) out[String(l.pubkey).toLowerCase()] = true; });
    return out;
  }
  // followed is the My Mesh list without the owned nodes (#1762).
  function followed(list, acc) {
    var own = ownedKeys(acc);
    return (list || []).filter(function (n) { return n && !own[String(n.pubkey).toLowerCase()]; });
  }

  // settingsState is each closed row's state and what needs an answer
  // there ({text, attention}); pure, tested in Node.
  function settingsState(acc, o) {
    o = o || {};
    var ids = (acc.identities || []).length;
    var pks = (acc.passkeys || []).length;
    var signin = ids + ' companion' + (ids === 1 ? '' : 's') + (o.passkeys ? ', ' + pks + ' passkey' + (pks === 1 ? '' : 's') : '');
    var name = acc.displayName ? acc.displayName + (acc.showNamePublic ? ', shown publicly' : ', not shown publicly') : 'Not set';
    var favOn = !!(acc.sync && acc.sync.favorites);
    var AL = root.AccountLinks;
    var ns = AL ? AL.noticeSummary(acc) : { text: '', attention: '' };
    return {
      signin: { text: signin, attention: o.companionCode ? 'Code waiting' : scoutAttention(acc, o) },
      name: { text: name, attention: '' },
      favorites: { text: favOn ? 'On, ' + (o.favCount || 0) : 'Off', attention: o.favOffer ? o.favOffer + ' to add' : '' },
      notices: { text: ns.text, attention: ns.attention },
      security: { text: '', attention: '' }
    };
  }

  // scoutAttention is the closed Sign-in row's mark for a companion whose
  // key is a Scout's (identities[].scout: it cannot sign in): 'Add a way in'
  // when no other companion and no usable passkey (passkeys on) is left, so
  // the next sign-in would fail; 'Scout key' while another way is there;
  // '' without one.
  function scoutAttention(acc, o) {
    var ids = acc.identities || [];
    var scouts = ids.filter(function (id) { return id && id.scout; }).length;
    if (!scouts) return '';
    var passkey = !!o.passkeys && (acc.passkeys || []).length > 0;
    return scouts === ids.length && !passkey ? 'Add a way in' : 'Scout key';
  }

  // tabAddress is the page's address with ?tab= (and &node=) set, the
  // other parameters kept; tab '' drops both.
  function tabAddress(hash, tab, node) {
    var parts = String(hash || '').split('?');
    var base = parts[0] || '#/account';
    var keep = (parts[1] || '').split('&').filter(function (kv) { return kv && !/^(tab|node)=/.test(kv); });
    if (tab) keep.push('tab=' + encodeURIComponent(tab));
    if (tab && node) keep.push('node=' + encodeURIComponent(node));
    return base + (keep.length ? '?' + keep.join('&') : '');
  }
  // setAddress puts an opened row in the address without a navigation
  // (replaceState fires no hashchange), so the address can be shared.
  // closing: drop the row's tab only while the address still names it.
  function setAddress(tab, node, closing) {
    var loc = root.location, h = root.history;
    if (!loc || !h || typeof h.replaceState !== 'function') return;
    var cur = hashParam('tab');
    if (closing && ((tabRow(cur) || cur) !== tab || (node && hashParam('node').toLowerCase() !== String(node).toLowerCase()))) return;
    var next = tabAddress(loc.hash, closing ? '' : tab, closing ? '' : node);
    if (next !== loc.hash) h.replaceState(h.state, '', next);
  }

  function sprite(id, cls) {
    return '<svg class="ph-icon' + (cls ? ' ' + cls : '') + '" aria-hidden="true" focusable="false"><use href="/icons/phosphor-sprite.svg#' + id + '"/></svg>';
  }

  function settingsRowHtml(r, st) {
    return '<details class="acct-set" id="acct-row-' + r.key + '" data-row="' + r.key + '" data-testid="account-row-' + r.key + '">' +
      '<summary class="acct-set-sum" data-testid="account-row-' + r.key + '-toggle">' + sprite(r.icon, 'acct-set-icon') +
        '<span class="acct-set-title">' + esc(r.title) + '</span>' +
        '<span class="acct-set-state" data-testid="account-row-' + r.key + '-state">' + esc(st.text) + '</span>' +
        (st.attention ? '<span class="acct-unread acct-set-attn" data-testid="account-row-' + r.key + '-attention">' + esc(st.attention) + '</span>' : '') +
        sprite('ph-caret-down', 'acct-chevron') +
      '</summary><div class="acct-set-body"></div></details>';
  }

  function followHtml(acc) {
    var all = MyNodes.list();
    var nodes = followed(all, acc);
    var max = (acc.limits && acc.limits.maxMyNodes) || 0;
    var rows = nodes.map(function (n) {
      return '<li class="acct-node acct-row-item"><a href="#/nodes/' + esc(encodeURIComponent(n.pubkey)) + '">' + esc(n.name || String(n.pubkey).slice(0, 12)) + '</a>' +
        '<button type="button" class="btn btn-secondary acct-remove" data-key="' + esc(n.pubkey) + '" aria-label="Remove ' + esc(n.name || 'node') + ' from My Mesh">Remove</button></li>';
    }).join('');
    return '<div class="acct-section-head"><h2 class="acct-h2">You follow <span class="acct-muted" data-testid="account-follow-count">' + nodes.length + '</span></h2>' +
        '<a class="acct-head-link" href="#/home">Open My Mesh →</a></div>' +
      (rows ? '<ul class="acct-nodes acct-rows" data-testid="account-nodes">' + rows + '</ul>'
            : '<p class="acct-muted" data-testid="account-follow-empty">' + (all.length ? 'Every node in My Mesh is one you own.' : 'No nodes yet.') + ' Add others from <a href="#/home">My Mesh</a>.</p>') +
      '<p class="acct-muted acct-follow-total">My Mesh holds <span data-testid="account-node-count">' + all.length + (max ? ' / ' + max : '') + '</span> nodes, the ones you own too.</p>';
  }

  // redrawFollow draws "You follow" again (a node linked or a My Mesh
  // change), nothing else.
  function redrawFollow(el) {
    var host = el && el.querySelector('#acct-follow');
    if (host && state.account) host.innerHTML = followHtml(state.account);
  }

  function renderAccount() {
    var el = page();
    var acc = state.account;
    var v = view;
    // Back on the account after a sign-out or another step of this visit:
    // nothing of the earlier account page is kept (#1762).
    var arrived = !el.querySelector('[data-testid="account-signed-in"]');
    if (arrived) { v.openRows = null; v.bodies = null; }
    if (!v.openRows) {
      // On arrival: the row the link names, and the one with a pending code.
      v.openRows = {};
      var want = tabRow(hashParam('tab'));
      if (want) v.openRows[want] = true;
      if (companionCodePending()) v.openRows.signin = true;
    }
    if (!v.bodies) v.bodies = {};
    var who = acc.identityName || 'your companion';
    var max = (acc.limits && acc.limits.maxMyNodes) || 0;
    var candidates = MyNodes.migrationCandidates();
    var banner = candidates.length && !MyNodes.migrationDismissed()
      ? '<div class="acct-banner" role="region" aria-label="Saved nodes in this browser" data-testid="account-migrate">' +
          '<p>This browser has ' + candidates.length + ' saved node' + (candidates.length === 1 ? '' : 's') + ' that ' +
          (candidates.length === 1 ? 'is' : 'are') + ' not on your account. Add ' + (candidates.length === 1 ? 'it' : 'them') + '?</p>' +
          '<div class="acct-actions"><button type="button" class="btn btn-primary acct-migrate-add" data-testid="account-migrate-add">Add all</button>' +
          '<button type="button" class="btn btn-secondary acct-migrate-later" data-testid="account-migrate-later">Not now</button></div>' +
          '<p class="acct-status" id="acctMigrateStatus" aria-live="polite"></p>' +
        '</div>'
      : '';
    var F = root.Favorites;
    var favPlan = F && acc.sync && acc.sync.favorites ? F.addAllPlan() : { send: [], left: [] };
    var favCands = favPlan.send.length + favPlan.left.length;
    var st = settingsState(acc, {
      passkeys: !!(state.config && state.config.passkeys),
      companionCode: companionCodePending(),
      favCount: F ? F.stored().length : 0,
      favOffer: F && favCands && !F.migrationDismissed() ? favCands : 0
    });
    var rowsHtml = SETTINGS.filter(function (r) { return r.key !== 'favorites' || F; }).map(function (r) { return settingsRowHtml(r, st[r.key]); }).join('');

    // Keep the bodies that stay (moved, not rebuilt) and the focus in them.
    var active = root.document.activeElement;
    var kept = {};
    SETTINGS.forEach(function (r) {
      var b = v.bodies[r.key];
      if (b && b.el && b.el.isConnected && b.sig && b.sig === bodySig(r.key, acc, v)) kept[r.key] = b.el;
    });
    for (var k in kept) if (kept[k].parentNode) kept[k].parentNode.removeChild(kept[k]);

    el.innerHTML =
      '<section class="acct-card" data-testid="account-signed-in">' +
        '<div class="acct-top">' +
          '<div class="acct-top-text"><h1>Your account</h1>' +
          '<p class="acct-who">Signed in as <strong>' + esc(acc.displayName || who) + '</strong> <span class="acct-muted">(' + esc(acc.identityPrefix) + '…)</span>' +
            (acc.signedInAt ? ' <span class="acct-muted">since ' + esc(dateText(acc.signedInAt)) + '</span>' : '') + '</p></div>' +
          '<button type="button" class="btn btn-secondary acct-signout" data-testid="account-sign-out">Sign out</button>' +
        '</div>' +
        banner +
        '<div class="acct-links-host" id="acctLinksHost"></div>' +
        '<div class="acct-scouts-host" id="acctScoutsHost"></div>' +
        '<section class="acct-section acct-section-mynodes" id="acct-follow" data-testid="account-follow">' + followHtml(acc) + '</section>' +
        '<div class="acct-settings" data-testid="account-settings">' + rowsHtml + '</div>' +
      '</section>';

    // Each row's body: kept, or built and wired anew.
    SETTINGS.forEach(function (r) {
      var d = el.querySelector('#acct-row-' + r.key);
      if (!d) return;
      var slot = d.querySelector('.acct-set-body');
      if (kept[r.key]) d.replaceChild(kept[r.key], slot);
      else {
        slot.setAttribute('data-body', r.key);
        buildBody(r.key, slot, acc);
        v.bodies[r.key] = { el: slot, sig: bodySig(r.key, acc, v) };
      }
      d.open = !!v.openRows[r.key];
      d.addEventListener('toggle', function () {
        if (!!v.openRows[r.key] === d.open) return; // drawn so, not toggled
        v.openRows[r.key] = d.open;
        setAddress(r.key, '', !d.open);
      });
    });
    if (active && active !== root.document.body && el.contains(active) && root.document.activeElement !== active) {
      try { active.focus({ preventScroll: true }); } catch (e) { /* gone */ }
    }
    wireAccount(el, max);
    renderLinks(el);
    renderScouts(el, arrived);
    if (!v.scrolledToRow) {
      v.scrolledToRow = true;
      var row = tabRow(hashParam('tab')) && el.querySelector('#acct-row-' + tabRow(hashParam('tab')));
      if (row && typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'start' });
    }
    refocus(el);
  }

  function companionCodePending() {
    var AI = root.AccountIdentities;
    if (!AI) return false;
    var p = null;
    try { p = JSON.parse(root.sessionStorage.getItem(AI.PENDING_KEY) || 'null'); } catch (e) { p = null; }
    return AI.pendingUsable(p, Date.now());
  }

  // bodySig: what a row's body is drawn from. The same signature keeps the
  // body as it is; '' (or an outcome to show) builds it again.
  function bodySig(key, acc, v) {
    if (key === 'signin') {
      // An outcome to show, or a redraw the row's own modules asked for
      // (Close after a refused add): built again.
      if (v.idFlash || v.pkFlash || v.signinStale) return '';
      return JSON.stringify([acc.identities || [], acc.passkeys || [], acc.limits || {}, !!(state.config && state.config.passkeys), !!(state.config && state.config.signatureAdd)]);
    }
    if (key === 'name') return JSON.stringify([acc.displayName || '', !!acc.showNamePublic]);
    return ''; // favorites, notices and security are drawn every time
  }

  function buildBody(key, body, acc) {
    if (key === 'signin') {
      if (view) view.signinStale = false;
      body.innerHTML = '<div class="acct-ids-host" id="acctIdsHost"></div>';
      renderIdentities(body);
      renderMethods(body);
    } else if (key === 'name') {
      body.innerHTML =
        '<section class="acct-section acct-section-profile">' +
        '<form class="acct-profile" data-testid="account-profile">' +
          '<div class="acct-row"><label class="acct-sr" for="acctName">Display name</label>' +
            '<input id="acctName" class="input acct-input" maxlength="32" autocomplete="off" value="' + esc(acc.displayName || '') + '" placeholder="Optional">' +
            '<button type="submit" class="btn btn-secondary" data-testid="account-profile-save">Save</button></div>' +
          '<label class="acct-check"><input type="checkbox" id="acctNamePublic" data-testid="account-show-name-public" aria-describedby="acctNamePublicHint"' +
            (acc.showNamePublic && acc.displayName ? ' checked' : '') + (acc.displayName ? '' : ' disabled') + '> Show my name on the public owner list</label>' +
          '<p class="acct-hint acct-muted" id="acctNamePublicHint">Off by default. When on, Analytics → Owners shows this name for you instead of a node contact. Set a name first.</p>' +
        '</form>' +
        '<p class="acct-status" id="acctStatus" aria-live="polite"></p>' +
        '</section>';
      wireProfile(body);
    } else if (key === 'favorites') {
      body.innerHTML = favoritesSection(acc);
      wireFavorites(body);
    } else if (key === 'notices') {
      body.innerHTML = '<div class="acct-notices-host" id="acctNoticesHost"></div>';
    } else if (key === 'security') {
      body.innerHTML = '<div class="acct-actions acct-danger-zone">' +
          '<button type="button" class="btn btn-secondary acct-signout-all" data-testid="account-sign-out-all">Sign out everywhere</button>' +
          '<button type="button" class="btn btn-secondary acct-delete" data-testid="account-delete">Delete account</button>' +
        '</div>';
      body.querySelector('.acct-signout-all').addEventListener('click', function () {
        confirmStep(this, 'End every session of this account, on all devices?', 'Sign out everywhere', function () {
          return call('POST', '/account/sign-out-all');
        }, REVOKE_TEXT.signOutAll);
      });
      body.querySelector('.acct-delete').addEventListener('click', function () {
        confirmStep(this, 'Delete your account and its My Mesh list? This browser keeps its own saved nodes.', 'Delete account', function () {
          return call('DELETE', '/account');
        }, REVOKE_TEXT.del);
      });
    }
  }

  // ── Favorites section (#342 M2) ──────────────────────────────────────

  // FAV_TEXT: what the page says about favorites on the account. Turning
  // the switch on says exactly what is sent before anything is.
  var FAV_TEXT = {
    hint: 'Off by default. When on, the stars you set on any device signed in to this account are the same everywhere. ' +
      'This site\'s server keeps the public key of each starred node and when it received it. Turning it off deletes that list from the server.',
    // Review F6: only the key is sent (the server notes when it received
    // it), and this browser's own stars are hidden while it is on.
    confirmOn: function (n) {
      var one = n === 1;
      return 'Keep your favorites on your account? While this is on, each star you set or clear here or on another signed-in device ' +
        'is sent to this site\'s server: only the node\'s public key, and the server notes when it received it. Your other devices signed in to this account show the same stars. ' +
        (n ? 'This browser\'s ' + n + ' star' + (one ? ' is' : 's are') + ' not sent: ' + (one ? 'it is' : 'they are') +
          ' hidden while this is on and come' + (one ? 's' : '') + ' back if you turn it off. You can add ' + (one ? 'it' : 'them') + ' to your account next.'
          : 'Nothing from this browser is sent now.');
    },
    // local: the line that stays while this browser has stars the account
    // lacks, after "Not now" or when they do not fit.
    local: function (n, canAdd) {
      return n + ' star' + (n === 1 ? '' : 's') + ' in this browser only, hidden while this is on' +
        (canAdd ? '.' : ': your account has no room for ' + (n === 1 ? 'it' : 'them') + '.');
    },
    confirmOff: function (n) {
      return 'Stop keeping favorites on your account? Its ' + n + ' favorite' + (n === 1 ? ' is' : 's are') + ' deleted from this site\'s server. ' +
        'This browser keeps ' + (n === 1 ? 'it' : 'them') + ' as its own stars; your other devices show their own stars again.';
    },
    on: 'On. Your favorites are kept on your account.',
    off: function (n) { return 'Off. The server copy is deleted' + (n ? '; this browser keeps your ' + n + ' favorite' + (n === 1 ? '' : 's') + ' as its own stars.' : '.'); },
    added: function (sent, left) {
      return 'Added ' + sent + '. Your favorites are saved to your account.' +
        (left ? ' ' + left + ' did not fit and stay in this browser only, hidden while this is on.' : '');
    },
    failed: function (out) {
      if (out.unknown) return 'Not confirmed yet: the server may not have applied it. Reload the page to check.';
      return 'That did not work' + (out.error ? ': ' + out.error : '') + '. Try again.';
    }
  };
  var FAV_KEYS_SHOWN = 10;

  // favoritesSection: the switch and, while it is on, the one-time offer to
  // add this browser's stars, naming each key it would send.
  function favoritesSection(acc) {
    var F = root.Favorites;
    if (!F) return '';
    var on = !!(acc.sync && acc.sync.favorites);
    var max = (acc.limits && acc.limits.maxFavorites) || 0;
    var plan = on ? F.addAllPlan() : { send: [], left: [] };
    var cands = plan.send.concat(plan.left);
    var offer = '';
    if (on && cands.length && F.migrationDismissed()) {
      offer = '<div class="acct-fav-local" data-testid="account-fav-local"><p class="acct-note">' + esc(FAV_TEXT.local(cands.length, plan.send.length > 0)) + '</p>' +
        (plan.send.length ? '<div class="acct-actions"><button type="button" class="btn btn-secondary acct-fav-add" data-testid="account-fav-add">Add all</button></div>' : '') +
      '</div>';
    } else if (on && cands.length) {
      var keys = cands.slice(0, FAV_KEYS_SHOWN).map(function (k) {
        return '<li><code>' + esc(String(k).slice(0, 8)) + '…</code></li>';
      }).join('') + (cands.length > FAV_KEYS_SHOWN ? '<li class="acct-muted">and ' + (cands.length - FAV_KEYS_SHOWN) + ' more</li>' : '');
      offer = '<div class="acct-banner" role="region" aria-label="Starred nodes in this browser" data-testid="account-fav-migrate">' +
        '<p>This browser has ' + cands.length + ' starred node' + (cands.length === 1 ? '' : 's') + ' that ' + (cands.length === 1 ? 'is' : 'are') +
          ' not on your account. Add all sends ' + (cands.length === 1 ? 'its public key' : 'their public keys') + ':</p>' +
        '<ul class="acct-fav-keys" data-testid="account-fav-keys">' + keys + '</ul>' +
        (plan.left.length ? '<p class="acct-note" data-testid="account-fav-left">Your account has room for ' + plan.send.length + ' more: ' +
          plan.left.length + ' stay' + (plan.left.length === 1 ? 's' : '') + ' in this browser only, hidden while this is on.</p>' : '') +
        '<div class="acct-actions">' +
          (plan.send.length ? '<button type="button" class="btn btn-primary acct-fav-add" data-testid="account-fav-add">Add all</button>' : '') +
          '<button type="button" class="btn btn-secondary acct-fav-later" data-testid="account-fav-later">Not now</button></div>' +
      '</div>';
    }
    return '<section class="acct-section acct-section-favorites" data-testid="account-favorites">' +
      '<div class="acct-section-head"><h2 class="acct-h2">Favorites' +
        (on ? ' <span class="acct-muted" data-testid="account-fav-count">' + F.stored().length + (max ? ' / ' + max : '') + '</span>' : '') + '</h2></div>' +
      '<div class="acct-actions acct-fav-row"><label class="acct-check" data-testid="account-sync-favorites-label"><input type="checkbox" id="acctSyncFav" data-testid="account-sync-favorites" aria-describedby="acctSyncFavHint"' +
        (on ? ' checked' : '') + '> Keep my favorites on my account</label></div>' +
      '<p class="acct-hint acct-muted" id="acctSyncFavHint">' + esc(FAV_TEXT.hint) + '</p>' +
      offer +
      '<p class="acct-status" id="acctFavStatus" aria-live="polite" data-testid="account-fav-status"></p>' +
    '</section>';
  }

  function showFavStatus(el, text, kind) {
    var s = el.querySelector('#acctFavStatus');
    if (!s) return;
    s.textContent = text;
    s.setAttribute('data-kind', kind);
  }

  // wireFavorites: the switch asks first (what is sent, or what is
  // deleted) and changes only once the server applied it; the page is
  // drawn again from the account read after it.
  function wireFavorites(el) {
    var box = el.querySelector('#acctSyncFav');
    if (!box) return;
    var v = view;
    function after(text, kind) {
      if (view !== v || !v.alive || !state.account) return;
      renderAccount();
      var e = page();
      if (e) { showFavStatus(e, text, kind); refocus(e, e.querySelector('#acctSyncFav')); }
    }
    box.addEventListener('change', function () {
      var on = box.checked;
      box.checked = !on; // nothing changes until the owner confirms
      var F = root.Favorites;
      var n = on ? F.browserList().length : F.stored().length;
      // One question at a time on the whole page (#1762 review): not only in this row.
      var c = openConfirm(page() || el, box, on ? FAV_TEXT.confirmOn(n) : FAV_TEXT.confirmOff(n), on ? 'Turn on' : 'Turn off');
      if (on) { c.yes.classList.remove('acct-btn-danger'); c.yes.classList.add('btn-primary'); c.yes.classList.remove('btn-secondary'); }
      c.yes.addEventListener('click', function () {
        c.busy(true);
        c.line.textContent = 'Saving…';
        setFavoritesSync(on).then(function (out) {
          if (out.ok) after(on ? FAV_TEXT.on : FAV_TEXT.off(out.kept != null ? out.kept : n), 'success');
          else { c.busy(false); c.line.textContent = FAV_TEXT.failed(out); c.line.setAttribute('data-kind', 'error'); }
        });
      });
    });
    var add = el.querySelector('.acct-fav-add');
    if (add) add.addEventListener('click', function () {
      add.disabled = true;
      showFavStatus(el, 'Adding…', 'info');
      addAllFavorites().then(function (out) {
        if (out.ok) after(FAV_TEXT.added(out.sent.length, out.left.length), 'success');
        else { add.disabled = false; showFavStatus(el, FAV_TEXT.failed(out), 'error'); }
      });
    });
    var later = el.querySelector('.acct-fav-later');
    if (later) later.addEventListener('click', function () { root.Favorites.dismissMigration(); renderAccount(); });
  }

  // renderMethods fills "Login methods" (#1170 M1, account-passkeys.js)
  // right after "Your companions", only with passkeys switched on.
  function renderMethods(el) {
    var AP = root.AccountPasskeys;
    var ids = el.querySelector('#acctIdsHost');
    if (!ids || !AP || !view || !state.config || !state.config.passkeys) return;
    var host = root.document.createElement('div');
    host.className = 'acct-methods-host';
    host.id = 'acctMethodsHost';
    ids.parentNode.insertBefore(host, ids.nextSibling);
    var v = view;
    var flash = v.pkFlash || null;
    v.pkFlash = null;
    var AI = root.AccountIdentities;
    AP.render(host, {
      call: call,
      account: state.account,
      flash: flash,
      supported: AP.supported(root),
      defaultName: AP.defaultName(root.navigator && root.navigator.userAgent),
      title: AI ? AI.title : null,
      create: function (opts) { return root.navigator.credentials.create(opts); },
      waitApplied: function (id, onDone) { waitApplied(id, function () { return v.alive; }, onDone); },
      refresh: function (outcome) {
        v.pkFlash = outcome || null;
        v.signinStale = true;
        refreshAccount().then(function () { if (view === v && v.alive && state.account) renderAccount(); });
      },
      confirmRemove: function (k, opener) {
        confirmStep(opener, 'Remove the passkey “' + String(k.name || 'Passkey') + '” from your account? Every session of your account ends, this one too: ' +
          'sign in again with a companion or another passkey.',
          'Remove passkey', function () {
            return call('DELETE', '/account/passkeys/credentials/' + encodeURIComponent(k.id));
          }, REVOKE_TEXT.removePasskey, function (e) { return AP.errorText(e, 'remove'); });
      }
    });
  }

  // renderIdentities fills "Your companions" (#1129, account-identities.js).
  function renderIdentities(el) {
    var host = el.querySelector('#acctIdsHost');
    if (!host || !root.AccountIdentities || !view) return;
    var v = view;
    if (v.idPoller) { v.idPoller.cancel(); v.idPoller = null; }
    var flash = v.idFlash || null;
    v.idFlash = null;
    root.AccountIdentities.render(host, {
      call: call,
      account: state.account,
      passkeys: !!(state.config && state.config.passkeys),
      flash: flash,
      refresh: function (outcome) {
        v.idFlash = outcome || null;
        v.signinStale = true;
        refreshAccount().then(function () { if (view === v && v.alive && state.account) renderAccount(); });
      },
      poll: function (id, onUpdate) {
        var AC = root.AntennaClaims;
        if (v.idPoller) v.idPoller.cancel();
        v.idPoller = AC.createStatusPoller({
          settings: AC.DEFAULT_SETTINGS,
          isAlive: function () { return v.alive; },
          fetchStatus: function (rid) { return call('GET', '/account/identities/requests/' + encodeURIComponent(rid)); },
          keepGoing: function (st) { return !root.AccountIdentities.statusLine(st).done; },
          onUpdate: onUpdate,
          onGiveUp: function () { onUpdate({ status: 'pending' }); }
        });
        v.idPoller.start(id);
      },
      stopPoll: function () { if (v.idPoller) v.idPoller.cancel(); },
      waitApplied: function (id, onDone) { waitApplied(id, function () { return v.alive; }, onDone); },
      signWithCompanion: signWithCompanion,
      signatureAdd: !!(state.config && state.config.signatureAdd),
      searchCompanions: searchCompanions,
      confirmRemove: function (id, opener) {
        var AI = root.AccountIdentities;
        confirmStep(opener, 'Remove ' + AI.title(id) + ' (' + id.prefix + '…) from your account? Every session of your account ends, this one too: sign in again with one of your other companions.',
          'Remove companion', function () {
            return call('DELETE', '/account/identities/' + encodeURIComponent(id.id));
          }, REVOKE_TEXT.removeCompanion, AI.removeError);
      }
    });
  }

  // renderScouts puts telemetry through the account's Scouts in its place
  // (account-scouts.js): read afresh on arrival (fresh), else the section
  // already read moves into the new page. #/account?scout=<key> opens
  // that Scout's row.
  function renderScouts(el, fresh) {
    var host = el.querySelector('#acctScoutsHost');
    if (!host || !root.AccountScouts) return;
    root.AccountScouts.attach(host, { fresh: fresh, scout: hashParam('scout') });
  }

  // renderLinks fills the owned nodes and notices (account-links.js).
  function renderLinks(el) {
    var host = el.querySelector('#acctLinksHost');
    if (!host || !root.AccountLinks || !view) return;
    var v = view;
    if (v.linkPoller) { v.linkPoller.cancel(); v.linkPoller = null; }
    var flash = v.linkFlash || null;
    v.linkFlash = null;
    v.linksSyncing = openWrites > 0;
    var d = linkDeps(v, el);
    d.flash = flash && flash.where !== 'notices' ? flash : null;
    d.noticesFlash = flash && flash.where === 'notices' ? flash : null;
    root.AccountLinks.render(host, d);
    // Once per visit: a redraw after a write keeps the place and the focus
    // (#1617).
    if (!v.scrolledToTab) { v.scrolledToTab = true; root.AccountLinks.scrollToTab(el); }
  }

  // linkDeps: what account-links.js draws the owned nodes and the notices
  // with, for one visit (v) of the page.
  function linkDeps(v, el) {
    return {
      // view: one visit of the page; its open rows are kept across redraws
      // (#1617).
      view: v,
      call: call,
      linkSession: linkSession,
      verified: !!(state.config && state.config.oneClickVerified),
      waitSeconds: state.config && state.config.oneClickVerifiedWaitSeconds,
      account: state.account,
      adminConsole: adminConsole(),
      myNodeKeys: MyNodes.keys(),
      myNodesSyncing: v.linksSyncing,
      noticesHost: el.querySelector('#acctNoticesHost'),
      // #1762: an owned node into or out of My Mesh, from its row.
      onMyMesh: function (pubkey, name, add) {
        if (add) {
          if (MyNodes.add(pubkey, name) === false) favNotice(myFullText(state.account && state.account.limits && Number(state.account.limits.maxMyNodes)));
        } else MyNodes.remove(pubkey);
        if (view === v && v.alive && state.account) renderAccount();
      },
      onRowToggle: function (pubkey, on) { setAddress('links', pubkey, !on); },
      // #1762: a code proven while the page is open: the node moves from
      // "You follow" to "You own" with no full redraw.
      onLinked: function () {
        refreshAccount().then(function () {
          if (view !== v || !v.alive || !state.account) return;
          var e = page();
          if (!e) return;
          root.AccountLinks.redrawRows(e, linkDeps(v, e));
          redrawFollow(e);
          // A Scout just linked has its own section row.
          renderScouts(e, true);
        });
      },
      refresh: function (outcome) {
        v.linkFlash = outcome || null;
        refreshAccount().then(function () { if (view === v && v.alive && state.account) renderAccount(); });
      },
      poll: function (id, onUpdate) {
        var AC = root.AntennaClaims;
        if (v.linkPoller) v.linkPoller.cancel();
        v.linkPoller = AC.createStatusPoller({
          settings: AC.DEFAULT_SETTINGS,
          isAlive: function () { return v.alive; },
          fetchStatus: function (rid) { return call('GET', '/account/links/requests/' + encodeURIComponent(rid)); },
          keepGoing: function (st) { return !root.AccountLinks.batchDone(st); },
          onUpdate: onUpdate,
          onGiveUp: function () { onUpdate({ status: 'pending', nodes: [] }); }
        });
        v.linkPoller.start(id);
      },
      stopPoll: function () { if (v.linkPoller) v.linkPoller.cancel(); },
      waitApplied: function (id, onDone) { waitApplied(id, function () { return v.alive; }, onDone); }
    };
  }

  function wireAccount(el, max) {
    var mig = el.querySelector('.acct-migrate-add');
    if (mig) mig.addEventListener('click', function () {
      var merged = MyNodes.mergedForMigration(max);
      mig.disabled = true;
      sendMyNodes({ op: 'set', nodes: merged.map(toServerNode) }).then(function () {
        MyNodes.setAccount(state.account.identityPrefix, merged, max, identityIds(state.account), favoritesOn(state.account));
        MyNodes.dismissMigration();
        renderAccount();
        var e = page();
        var line = e && e.querySelector('[data-testid="account-follow"] .acct-follow-total');
        if (line) { line.insertAdjacentHTML('afterend', '<p class="acct-status" data-kind="success" aria-live="polite" data-testid="account-migrate-status">Added. Your list is saved to your account.</p>'); }
      }, function () {
        mig.disabled = false;
        var s0 = page() && page().querySelector('#acctMigrateStatus');
        if (s0) { s0.textContent = 'The nodes could not be added. Try again.'; s0.setAttribute('data-kind', 'error'); }
      });
    });
    var later = el.querySelector('.acct-migrate-later');
    if (later) later.addEventListener('click', function () { MyNodes.dismissMigration(); renderAccount(); });
    // "You follow" is drawn again on its own (redrawFollow): one listener
    // on its host.
    var follow = el.querySelector('#acct-follow');
    if (follow) follow.addEventListener('click', function (e) {
      var b = e.target.closest('.acct-remove');
      if (!b) return;
      MyNodes.remove(b.getAttribute('data-key'));
      renderAccount();
    });
    el.querySelector('.acct-signout').addEventListener('click', function () {
      call('DELETE', '/account/session').catch(function () {}).then(afterSignOut);
    });
  }

  // wireProfile: the display name and its owner-list opt-in (#1186) save
  // together: Save or a tick. The saved state is shown once the ingestor
  // applied it; that read also drops the server's owner list, so the name
  // appears or goes at once.
  function wireProfile(el) {
    var profile = el.querySelector('.acct-profile');
    var nameInput = profile.querySelector('#acctName');
    var namePublic = profile.querySelector('#acctNamePublic');
    var profileSave = profile.querySelector('[data-testid="account-profile-save"]');
    var statusLine = el.querySelector('#acctStatus');
    function show(line) { statusLine.textContent = line.text; statusLine.setAttribute('data-kind', line.kind); }
    function nameChanged() {
      var empty = nameInput.value.trim() === '';
      namePublic.disabled = empty;
      if (empty) namePublic.checked = false;
    }
    // opener is the control that started the save: disabling it dropped
    // focus to <body>, so settle gives it back, or puts it on the status
    // line when the save failed and the box went back (#1190).
    function saveProfile(opener) {
      var v = view;
      var body = profileBody(nameInput.value, namePublic.checked);
      var was = { show: !!state.account.showNamePublic };
      function settle(revert) {
        profileSave.disabled = nameInput.disabled = false;
        if (revert) namePublic.checked = was.show;
        nameChanged();
        if (v.alive) landFocus(el, revert || opener.disabled ? el.querySelector('#acctStatus') : opener);
      }
      profileSave.disabled = nameInput.disabled = namePublic.disabled = true;
      show({ text: 'Saving…', kind: 'info' });
      call('POST', '/account/profile', body).then(function (res) {
        waitApplied(res && res.requestId, function () { return v.alive; }, function (st) {
          var out = root.AccountLinks ? root.AccountLinks.writeOutcome(st) : { ok: false, unknown: true, error: '' };
          var o = profileOutcome(out, body);
          if (out.ok) {
            state.account.displayName = body.displayName;
            state.account.showNamePublic = body.showNamePublic;
            // The closed row says the new state, and the body is not
            // drawn again for it (its signature follows).
            if (v.bodies && v.bodies.name) v.bodies.name.sig = bodySig('name', state.account, v);
            var stEl = page() && page().querySelector('[data-testid="account-row-name-state"]');
            if (stEl) stEl.textContent = settingsState(state.account, {}).name.text;
          }
          show(o);
          settle(o.revert);
        });
      }, function (er) {
        writeFailed(er);
        show({ text: er && er.status === 400 ? 'Use 1-32 printable characters.' : 'Could not save the name.', kind: 'error' });
        settle(true);
      });
    }
    nameInput.addEventListener('input', nameChanged);
    namePublic.addEventListener('change', function () { saveProfile(namePublic); });
    profile.addEventListener('submit', function (e) {
      e.preventDefault();
      var a = root.document.activeElement;
      saveProfile(a && a !== profile && profile.contains(a) ? a : profileSave);
    });
  }

  var REVOKE_TEXT = {
    removeCompanion: {
      waiting: 'Removing the companion…',
      done: 'The companion is removed and every session of your account has ended. Sign in again with one of your other companions.',
      failed: 'The companion was not removed. Sign in again and retry.'
    },
    removePasskey: {
      waiting: 'Removing the passkey…',
      done: 'The passkey is removed and every session of your account has ended. Sign in again with a companion or another passkey.',
      failed: 'The passkey was not removed. Sign in again and retry.'
    },
    signOutAll: {
      waiting: 'Signing out everywhere…',
      done: 'Signed out everywhere. Every session of this account has ended.',
      failed: 'Sign out everywhere did not complete, so other devices may still be signed in. Sign in again and retry.'
    },
    del: {
      waiting: 'Deleting your account…',
      done: 'Your account and its My Mesh list are deleted.',
      failed: 'The account was not deleted. Sign in again and retry.'
    }
  };

  // revocationLine maps the status of a queued sign-out-everywhere or
  // delete (GET /api/account/requests/{id}) to the page. Only the server's
  // "done" is success: the 202 alone means queued, not applied (#1020
  // review N2). "gone" is the poller's 404: the request is unknown.
  function revocationLine(st, text) {
    var s = st && st.status;
    if (s === 'done') return { done: true, ok: true, text: text.done, kind: 'success' };
    if (s === 'queued') return { done: false, ok: false, text: text.waiting, kind: '' };
    var why = s === 'error' && st.error ? ' (' + String(st.error) + ')' : '';
    return { done: true, ok: false, text: text.failed + why, kind: 'error' };
  }

  // confirmStep asks before a request that ends every session (remove a
  // passkey or a companion, sign out everywhere, delete), in a box next to
  // opener (openConfirm). errorText (optional) is the line for a refused
  // request.
  function confirmStep(opener, question, action, run, text, errorText) {
    var el = page();
    if (!el) return;
    var c = openConfirm(el, opener, question, action);
    function show(l) { c.line.textContent = l.text; c.line.setAttribute('data-kind', l.kind); }
    c.yes.addEventListener('click', function () {
      c.busy(true);
      show({ text: text.waiting, kind: '' });
      run().then(function (res) {
        // The server ended this browser's cookie already; the others end
        // once the ingestor applies it, which the poll confirms.
        signedOut();
        waitForRevocation(res && res.requestId, text, show);
      }, function (e) {
        c.busy(false);
        writeFailed(e);
        show({ text: (e && e.status === 401) ? 'This session has already ended. Sign in again.' : (errorText ? errorText(e) : 'That did not work. Try again.'), kind: 'error' });
      });
    });
  }

  function waitForRevocation(id, text, show) {
    var v = view;
    if (!v) return;
    if (!id) { afterSignOut(revocationLine(null, text)); return; }
    v.poller = root.AntennaClaims.createStatusPoller({
      settings: root.AntennaClaims.DEFAULT_SETTINGS,
      isAlive: function () { return v.alive; },
      fetchStatus: function (rid) { return call('GET', '/account/requests/' + encodeURIComponent(rid)); },
      keepGoing: function (st) { return !revocationLine(st, text).done; },
      onUpdate: function (st) {
        var l = revocationLine(st, text);
        if (l.done) afterSignOut(l);
        else show(l);
      },
      onGiveUp: function () {
        afterSignOut({ text: 'Not confirmed yet: the server has not applied it. Sign in again and retry if other devices stay signed in.', kind: 'warn' });
      }
    });
    v.poller.start(id);
  }

  // afterSignOut shows the sign-in step, with line (the outcome) if given.
  function afterSignOut(line) {
    signedOut();
    if (!view) return;
    renderChoose('', line);
  }

  if (typeof root.registerPage === 'function') root.registerPage('account', { init: init, destroy: destroy });
  if (root.MyNodes && typeof root.fetch === 'function' && root.document) boot();

  root.Account = {
    boot: boot,
    enabled: function () { return !!(state.config && state.config.enabled); },
    adminConsole: adminConsole,
    // booted: boot() has settled once on this page, so enabled() is known
    // now (#1396: a re-render sets what depends on it in its own task).
    booted: function () { return state.booted; },
    // isOn resolves true once boot knows that owner accounts are switched on.
    isOn: function () { return boot().then(function () { return !!(state.config && state.config.enabled); }); },
    // #1303 M2 review F2: accounts.maxMyNodes (the summary's key cap) from
    // the config alone, so My Mesh does not wait for the account itself;
    // 0 when unknown.
    maxMyNodes: function () {
      boot();
      return state.configP.then(function (cfg) { return (cfg && Number(cfg.maxMyNodes)) || 0; });
    },
    call: call,
    waitApplied: waitApplied,
    linkFor: linkFor,
    // refresh reads the account again (#1306 M4: once the node page's claim
    // has linked a node, linkFor knows the new link without a reload).
    refresh: refreshAccount,
    // signedIn: boot found a signed-in account (#1306: the node page's
    // "Sign in to manage it" or "Link it in your account").
    signedIn: function () { return !!state.account; },
    mountEntry: mountEntry,
    utf8Bytes: utf8Bytes,
    utf8Prefix: utf8Prefix,
    nameFits: nameFits,
    nameFitsText: nameFitsText,
    statusLine: statusLine,
    revocationLine: revocationLine,
    REVOKE_TEXT: REVOKE_TEXT,
    loginError: loginError,
    signedError: signedError,
    NOT_ACCEPTED_TEXT: NOT_ACCEPTED_TEXT,
    loginChallengeOk: loginChallengeOk,
    addChallengeOk: addChallengeOk,
    challengeError: challengeError,
    refuseChallenge: refuseChallenge,
    firmwareNote: firmwareNote,
    normalizeKey: normalizeKey,
    companions: companions,
    toServerNode: toServerNode,
    fromServerNode: fromServerNode,
    pendingUsable: pendingUsable,
    profileBody: profileBody,
    profileSaved: profileSaved,
    profileOutcome: profileOutcome,
    dateText: dateText,
    // #1762
    followed: followed,
    settingsState: settingsState,
    tabAddress: tabAddress,
    TAB_ROWS: TAB_ROWS,
    tabRow: tabRow,
    landFocus: landFocus,
    openConfirm: openConfirm,
    // #342 M2
    setFavoritesSync: setFavoritesSync,
    addAllFavorites: addAllFavorites,
    favNoticeText: favNoticeText,
    FAV_TEXT: FAV_TEXT
  };
})(typeof window !== 'undefined' ? window : this);
