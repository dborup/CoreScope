/* === CoreScope — account-oneclick.js (#1018 M2b) === */
'use strict';

// One-click linking of a repeater or room server, in Chrome, Edge or Brave:
// the browser logs in to the node as admin through the owner's companion
// (node-login.js), logs out again, and asks MeshView to link the node to
// the account. Owner decision 2026-12-02 on #1018: a successful ADMIN login
// is enough proof of ownership. MeshView cannot check that login (a script
// could claim one), so the link is self-reported (method admin_login) and
// never counts as a verified owner. A link grants nothing yet: station data
// through links is M2d, which must decide whether a self-reported link may
// write it (anyone can make one). Nothing on the node is changed. The
// manual flow (account-links.js: the code in the node's name and an advert,
// the verified proof) stays, and is the only one offered when the browser
// cannot do this.
//
// #1154 M2 adds runVerifiedLink: the manual proof done for the owner over
// the same admin login (the code in the name, one advert, the name put
// back), with a restore record in localStorage. Its rules are above it. Only the
// explicit oneClickVerified switch selects it. Otherwise the page still
// calls runLink, which changes nothing on the node.
//
//   runLink(deps)    the flow; deps = { session, api: {linkAdminLogin(pubkey,
//                    perms, fwLevel) → {requestId}, waitApplied(requestId) →
//                    the write's last status}, node: {pubkey, name, role},
//                    password, onStep(id, state), onWarn(kind) }
//   render(host, d)  the section on the account page
//
// Rules:
//   - the admin password goes from this page to the companion only, in the
//     login frame; it is never stored, logged or sent to MeshView;
//   - no password, or the firmware's factory password `password`
//     (simple_repeater/MyMesh.cpp:32-33), is refused before anything is
//     sent: anyone can try those, so they prove nothing (owner decision
//     2026-12-02); a password over 15 bytes gets a warning (only 15 are
//     sent, src/helpers/BaseChatMesh.cpp:578-605);
//   - only an admin login links: is_admin and the admin role in the
//     permissions byte of the node's answer; a guest login logs out and
//     stops;
//   - a login with no answer is "wrong password, or out of reach": the node
//     never answers a wrong password (simple_repeater/MyMesh.cpp:100-110).
//     A login the node takes for a replay gets no answer either; setClock()
//     prevents that (node-login.js);
//   - the run takes the password off deps at once, and the session drops it
//     once the login frame is built (plan §4.3B.4);
//   - MeshView gets the node key and the login answer's permissions byte
//     and firmware level, nothing else; the page then waits for the
//     ingestor to apply the link (GET /api/account/requests/{id}), as every
//     account write does.
//
// Transport: public/companion-link.js (M1b, #1070), the namespace
// window.CompanionLink. Without it this section is not shown at all. This
// page uses, and test-1018-m2b-oneclick.js checks against the real module:
//   - CompanionLink.support() → {serial, bluetooth, any}: one button per
//     transport this browser has (none: one line and the manual flow);
//   - CompanionLink.serial() / .bluetooth() → a new link {kind, connect,
//     send, onFrame, close, connected}, made inside the tap: connect() opens
//     the browser's port or device picker, so it needs the user gesture;
//   - link.send(frame): one companion payload, without the USB header (the
//     link frames it); it copies frame (the login frame is zeroed afterwards)
//     and rejects when not connected; after a drop the browser API rejects
//     the write, and the flow stops on that;
//   - link.connected(): false once the link dropped (the USB read failed,
//     the Bluetooth GATT server disconnected); the verified flow watches it
//     (#1864, dropWatch);
//   - link.onFrame(cb) → unsubscribe; every incoming frame, pushes too;
//   - link.close(): never throws;
//   - CompanionLink.errorText(err): the owner's words for a failed connect,
//     '' when the owner only closed the picker (then nothing is shown).

(function (root) {
  var STEPS = [
    ['login', 'Log in to the node as admin'],
    ['logout', 'Log out of the node'],
    ['link', 'Link it to your account']
  ];
  var VERIFIED_STEPS = [STEPS[0], ['name', 'Read the name'], ['rename', 'Put the code in the name'],
    ['advert', 'Send an advert'], ['wait', 'Wait for MeshView'], ['restore', 'Restore the name']];
  var GUIDE_URL = 'https://github.com/meshcore-dev/MeshCore/blob/main/docs/cli_commands.md';
  var ROLES = { repeater: true, room: true };
  var KINDS = ['bluetooth', 'serial'];
  var KIND_TEXT = { bluetooth: 'Bluetooth', serial: 'USB' };

  function NL() { return root.NodeLogin; }
  function noop() {}

  // ── The flow ──────────────────────────────────────────────────────────

  // takePassword: the run's only reference; the caller's deps lose theirs.
  function takePassword(d) {
    var pw = d.password;
    d.password = null;
    return pw;
  }

  // writeStatus maps the link write's last status to an outcome; the
  // account page's own rule (AccountLinks.writeOutcome) when it is loaded.
  function writeStatus(st) {
    var AL = root.AccountLinks;
    var o = AL && typeof AL.writeOutcome === 'function' ? AL.writeOutcome(st)
      : { ok: !!st && st.status === 'done', unknown: !st || (st.status !== 'done' && st.status !== 'error'), error: (st && st.error) || '' };
    if (o.ok) return { outcome: 'linked' };
    if (o.unknown) return { outcome: 'link-unconfirmed' };
    return { outcome: 'link-refused', message: o.error || '' };
  }

  // linkErrorText: the server's refusal of the link request, in the owner's
  // words.
  function linkErrorText(err) {
    var st = err && err.status;
    if (st === 404) return 'MeshView has not heard this node as a repeater or room server. Send an advert from it, then try again.';
    if (st === 409) return (err && err.message) || 'The node cannot get another owner right now.';
    if (st === 429) return 'Too many links right now. Try again later.';
    if (st === 503) return 'Linking is not available right now. Try again in a few minutes.';
    return (err && err.message) || 'The request did not reach MeshView.';
  }

  async function logoutStep(s, step) {
    step('logout', 'active');
    var ok = false;
    try { ok = await s.logout(); } catch (e) { ok = false; }
    step('logout', ok ? 'done' : 'failed');
  }

  function errText(e) { return (e && e.message) || ''; }

  // loginStep: the password checks and the admin login, shared by runLink,
  // runVerifiedLink and restoreNow. It takes the password off d. Returns
  // { login } for an admin login, else { result } (a guest is logged out).
  async function loginStep(d, step, warn) {
    var s = d.session;
    var pw = takePassword(d);
    var refusal = NL().passwordRefusal(pw);
    if (refusal) return { result: { outcome: refusal } };
    if (NL().passwordWarning(pw)) warn('long-password');
    step('login', 'active');
    var login;
    try {
      await s.setClock();
      var loggingIn = s.login(pw);
      pw = null;
      login = await loggingIn;
    } catch (e) {
      step('login', 'failed');
      return { result: { outcome: 'error', message: errText(e) } };
    }
    if (!login.ok) {
      step('login', 'failed');
      return { result: login.reason === 'companion-refused' ? { outcome: login.reason, code: login.code } : { outcome: login.reason || 'error' } };
    }
    if (!login.isAdmin) {
      step('login', 'failed');
      await logoutStep(s, step);
      return { result: { outcome: 'guest' } };
    }
    step('login', 'done');
    return { login: login };
  }

  // linkStep asks MeshView for the self-reported link and waits for the
  // ingestor to apply it.
  async function linkStep(d, perms, fwLevel, step) {
    step('link', 'active');
    var res;
    try { res = await d.api.linkAdminLogin(d.node.pubkey, perms, fwLevel); } catch (e) {
      step('link', 'failed');
      return { outcome: 'link-error', message: linkErrorText(e) };
    }
    var r = writeStatus(await d.api.waitApplied(res && res.requestId));
    step('link', r.outcome === 'linked' ? 'done' : 'failed');
    return r;
  }

  async function runLink(d) {
    var step = d.onStep || noop, warn = d.onWarn || noop;
    var li = await loginStep(d, step, warn);
    if (li.result) return li.result;
    await logoutStep(d.session, step);
    return linkStep(d, li.login.perms, li.login.fwLevel, step);
  }

  // ── The verified flow (#1154 M2) ──────────────────────────────────────
  //
  // runVerifiedLink(deps) does the manual proof for the owner, over the same
  // admin login (plan on #1154 §3.1, approved 2026-12-07): it reads the
  // node's exact name, puts MeshView's link code in it, sends one advert,
  // waits for MeshView to prove the link from that signed advert (the
  // ingestor's MethodManual path: the link is verified), and gives the node
  // its own name back. deps = { session, cli, api: {issueCode(pubkey) → the
  // 202 of POST /api/account/links, linkStatus(requestId) → GET
  // /api/account/links/requests/{id}, linkAdminLogin, waitApplied}, node:
  // {pubkey, name, role}, password, waitSeconds, clock, storage,
  // onStep(id, state), onWarn(kind), onCountdown(secondsLeft) }. cli is a
  // NodeCli channel on the logged-in session's transport (node-cli.js).
  //
  // The one promise: the node gets its own name back, or the result says
  // exactly which lines put it back (restoreLines), and a record in storage
  // keeps saying so after the page closes:
  //   - from the first `set name` on, the restore runs in a finally, also
  //     when that line got no answer (the name may have changed) and when
  //     a line throws. When the transport says the link dropped (#1864,
  //     dropWatch), no restore line is sent: the record and the result give
  //     the lines, and the page shows them at once;
  //   - the restore writes the exact `get name` value read before, never
  //     the heard name (cut to 23 bytes on air) or the code name;
  //   - each of RESTORE_ATTEMPTS is `set name <name>` then `get name`: the
  //     restore counts only when the node reads back its own name. A bare
  //     "OK" is never trusted (review N1 on PR #1210: a late "OK" to the
  //     code rename can answer a lost restore line);
  //   - the record { pubkey, originalName, startedAt, attemptId } is written before
  //     the first `set name` and removed only once the name is confirmed.
  //     It holds no password and no code. When it cannot be written
  //     (storage blocked, quota full), or MAX_RESTORE_RECORDS nodes still
  //     wait for their name, the run stops before `set name` (outcome
  //     record-unwritable; nothing changed on the node). A record still
  //     needed is never thrown out;
  //   - a run does not start while a record for the node exists (outcome
  //     restore-pending, nothing sent): the node may still carry the old
  //     code, and `get name` would read that as its own name;
  //   - Restore now (restoreNow) logs in again and runs only the restore.
  // The code is used only after the ingestor has stored it (the request
  // reads "pending"): an advert heard before that proves nothing. The plan
  // did not list this wait; without it a fast advert would be wasted.
  // The code advert is sent once: a resend is more airtime. The restore
  // advert follows a confirmed restore; the node stamps adverts with
  // getCurrentTimeUnique (src/MeshCore.h:119), so it is newer than the
  // code advert and the ingestor applies it (#1048/#1050, ts > last).
  // When MeshView did not hear the advert in time, the result carries
  // fallback {perms, fwLevel}: linkSelfReported(deps, fallback) links by
  // the admin login already done, on the owner's tap, never on its own.
  // The admin password goes only into the login frame (loginStep).

  var RESTORE_KEY = 'meshcore-oneclick-restore';
  var MAX_RESTORE_RECORDS = 8;
  var RESTORE_ATTEMPTS = 3;
  var POLL_MS = 5000;
  var REGISTER_POLL_MS = 2000;
  var REGISTER_WAIT_MS = 60000;
  var WAIT_DEFAULT_S = 180, WAIT_MIN_S = 60, WAIT_MAX_S = 900;

  function AL() { return root.AccountLinks; }

  // safe: a page callback that cannot throw into the flow. A UI bug in
  // onStep must never skip the restore (review F3).
  function safe(fn) {
    if (typeof fn !== 'function') return noop;
    return function (a, b) { try { fn(a, b); } catch (e) { /* page code; the flow goes on */ } };
  }

  // waitSeconds: the configured wait for MeshView, bounded 60–900 s
  // (accounts.oneClickVerified.waitSeconds, M3); 180 when unset or bad.
  function waitSeconds(v) {
    var n = Number(v);
    if (v == null || !isFinite(n) || n <= 0) return WAIT_DEFAULT_S;
    return Math.min(Math.max(Math.round(n), WAIT_MIN_S), WAIT_MAX_S);
  }

  function realClock() {
    return { now: function () { return Date.now(); },
      setTimeout: function (fn, ms) { return root.setTimeout(fn, ms); },
      clearTimeout: function (id) { root.clearTimeout(id); } };
  }
  function sleep(clock, ms) { return new Promise(function (r) { clock.setTimeout(r, ms); }); }

  // ── A dropped radio link (#1864) ──────────────────────────────────────
  //
  // The run asks link.connected() before each line it would send, and every
  // DROP_CHECK_MS while the node may carry the code, so the owner hears of a
  // drop during the wait at once (onDrop), not when the wait is over. After
  // a drop the run sends nothing more to the node on its own: no restore
  // line, no logout. It keeps asking MeshView, and the record stays for
  // Restore now over a new connection. A drop before `set name` stops the
  // run with outcome 'dropped': nothing changed on the node. A link without
  // connected() never counts as dropped.
  var DROP_CHECK_MS = 1000;

  function dropWatch(link, clock) {
    var can = !!link && typeof link.connected === 'function';
    var seen = false, timer = null, cb = null;
    function dropped() {
      if (!seen && can) {
        var up = false;
        try { up = !!link.connected(); } catch (e) { up = false; }
        seen = !up;
      }
      return seen;
    }
    function tick() {
      timer = null;
      if (!cb) return;
      if (!dropped()) { timer = clock.setTimeout(tick, DROP_CHECK_MS); return; }
      var fn = cb;
      cb = null;
      fn();
    }
    return {
      dropped: dropped,
      // watch(fn): fn() once, at the first check that finds the link down.
      watch: function (fn) { if (can && !cb) { cb = fn; tick(); } },
      stop: function () { cb = null; if (timer != null) clock.clearTimeout(timer); timer = null; }
    };
  }

  // ── The restore record ────────────────────────────────────────────────

  function storageOf(d) {
    if (d && d.storage !== undefined) return d.storage;
    try { return root.localStorage; } catch (e) { return null; }
  }
  function validRecord(r) {
    return !!r && typeof r === 'object' && /^[0-9a-f]{64}$/.test(r.pubkey) && typeof r.originalName === 'string' && r.originalName.length > 0 &&
      typeof r.startedAt === 'number' && root.NodeCli && root.NodeCli.allowedCli('set name ' + r.originalName) && !AL().cliNameProblem(r.originalName);
  }
  // restoreRecords: the nodes whose name may still carry a link code.
  function restoreRecords(st) {
    var list;
    try { list = JSON.parse(st.getItem(RESTORE_KEY)); } catch (e) { return []; }
    if (!Array.isArray(list)) return [];
    return list.filter(validRecord).map(function (r) {
      var rec = { pubkey: r.pubkey, originalName: r.originalName, startedAt: r.startedAt };
      if (typeof r.attemptId === 'string') rec.attemptId = r.attemptId;
      return rec;
    });
  }
  function restoreRecord(st, pubkey) {
    var pk = String(pubkey || '').toLowerCase();
    return restoreRecords(st).filter(function (r) { return r.pubkey === pk; })[0] || null;
  }
  function writeRecords(st, list) {
    try {
      if (list.length) st.setItem(RESTORE_KEY, JSON.stringify(list));
      else st.removeItem(RESTORE_KEY);
      return true;
    } catch (e) { return false; }
  }
  // The key and millisecond alone cannot distinguish simultaneous tabs.
  // Read legacy records without an id, but never confuse one with a new run.
  function sameRecord(a, b) {
    return !!a && !!b && a.pubkey === b.pubkey && a.startedAt === b.startedAt &&
      a.originalName === b.originalName && a.attemptId === b.attemptId;
  }
  function attemptId() {
    var bytes = root.crypto.getRandomValues(new Uint8Array(16));
    return Array.prototype.map.call(bytes, function (n) { return ('0' + n.toString(16)).slice(-2); }).join('');
  }

  // putRecord: '' once rec is stored, else why not: 'pending' (another
  // tab wrote a record for the node since the start: never overwritten),
  // 'full' (every record is still needed, so none is thrown out: review
  // F5) or 'storage' (it cannot be written).
  function putRecord(st, rec) {
    var list = restoreRecords(st);
    if (list.some(function (r) { return r.pubkey === rec.pubkey; })) return 'pending';
    if (list.length >= MAX_RESTORE_RECORDS) return 'full';
    list.push(rec);
    if (!writeRecords(st, list)) return 'storage';
    var saved = restoreRecord(st, rec.pubkey);
    return sameRecord(saved, rec) ? '' : 'storage';
  }
  // dismissRestoreRecord: the owner closed the warning, or the name is back.
  // Internal callers always supply the exact record. Keep the legacy
  // timestamp-only interface for callers with pre-attempt-id records.
  function dismissRestoreRecord(st, pubkey, expected) {
    var pk = String(pubkey || '').toLowerCase();
    var list = restoreRecords(st);
    var left = list.filter(function (r) {
      if (r.pubkey !== pk) return true;
      if (typeof expected === 'object' && expected) return !sameRecord(r, expected);
      return expected != null && (r.attemptId != null || r.startedAt !== expected);
    });
    return left.length === list.length || (writeRecords(st, left) && !restoreRecord(st, pk));
  }

  // ── Steps ─────────────────────────────────────────────────────────────

  // tempName: the server's suggestedName (the heard name shortened to the
  // on-air budget, plus the code); the bare code when `set name` would
  // refuse it (CommonCLI.cpp:22-28) or the channel's allowlist would.
  function tempName(issued, pk) {
    var n = (issued && Array.isArray(issued.nodes) ? issued.nodes : []).filter(function (x) { return x && String(x.pubkey).toLowerCase() === pk; })[0];
    var x = n && typeof n.suggestedName === 'string' ? n.suggestedName : '';
    var NC = root.NodeCli;
    if (!x || AL().cliNameProblem(x) || (NC && !NC.allowedCli('set name ' + x))) x = String(issued.code || '');
    return x;
  }

  function nodeState(st, pk) {
    var n = st && Array.isArray(st.nodes) ? st.nodes.filter(function (x) { return x && String(x.pubkey).toLowerCase() === pk; })[0] : null;
    return n ? n.status : '';
  }

  // within: fn()'s promise, or LATE once ms have passed and it has not
  // settled; a rejection passes through. A request that stalls (lost mobile
  // data, a proxy holding the socket) must not keep the node on the code
  // name or the screen still for ever (review F2).
  var LATE = { late: true };
  function within(clock, ms, fn) {
    return new Promise(function (resolve, reject) {
      var t = clock.setTimeout(function () { resolve(LATE); }, Math.max(0, ms));
      Promise.resolve().then(fn).then(function (v) { clock.clearTimeout(t); resolve(v); },
        function (e) { clock.clearTimeout(t); reject(e); });
    });
  }

  // readStatus: one read of the link request; null when it failed, LATE
  // when it ran past ms. Each read gets at least one poll interval, so the
  // last read of a window is not cut off at once.
  async function readStatus(api, id, clock, ms) {
    try { return await within(clock, ms, function () { return api.linkStatus(id); }); } catch (e) { return null; }
  }

  // waitRegistered polls until the ingestor stored the code: 'pending', or
  // { error } when it refused the request, or 'timeout' at end (a read
  // still running then counts as one).
  async function waitRegistered(api, id, pk, clock, end) {
    for (;;) {
      var st = await readStatus(api, id, clock, Math.max(end - clock.now(), REGISTER_POLL_MS));
      if (st === LATE) return 'timeout';
      if (st && st.status === 'error') return { error: st.error || '' };
      var ns = nodeState(st, pk);
      if (ns === 'pending') return 'pending';
      if (ns) return { error: '' }; // expired or refused before the advert
      if (clock.now() >= end) return 'timeout';
      await sleep(clock, REGISTER_POLL_MS);
    }
  }

  // waitLinked polls every POLL_MS until the node is linked, refused or
  // expired, or the window ends ('timeout'; a read still running then
  // counts as one, and the restore runs).
  async function waitLinked(api, id, pk, clock, ms, tick) {
    var end = clock.now() + ms;
    for (;;) {
      var st = await readStatus(api, id, clock, Math.max(end - clock.now(), POLL_MS));
      if (st === LATE) return 'timeout';
      var ns = nodeState(st, pk);
      if (ns === 'linked') return 'linked';
      if (ns === 'refused' || ns === 'expired') return ns;
      if (st && st.status === 'error') return 'refused';
      var left = end - clock.now();
      if (left <= 0) return 'timeout';
      tick(Math.ceil(left / 1000));
      await sleep(clock, Math.min(POLL_MS, left));
    }
  }

  // notRestored: the node still needs rec. Another tab may have dismissed
  // it while this run was live: put it back, unless a newer one is there.
  function notRestored(st, rec, step) {
    if (!restoreRecord(st, rec.pubkey)) putRecord(st, rec);
    step('restore', 'failed');
    return { restored: false, originalName: rec.originalName, restoreLines: ['set name ' + rec.originalName, 'advert'] };
  }

  // restoreName: up to RESTORE_ATTEMPTS of `set name <original>` confirmed
  // by `get name`, then one `advert`; nothing more once drop says the link
  // dropped. Never throws.
  async function restoreName(cli, st, rec, step, lastReply, drop) {
    var original = rec.originalName;
    // Both firmware roles stamp their replies with getCurrentTimeUnique().
    // Receive order is unreliable. A queued pre-rename reply may arrive
    // during read-back. Require a positive write acknowledgement and a
    // strictly newer read in node time. Equal stamps are ambiguous (the
    // firmware may add one second). Preserve recovery on loss or ambiguity.
    var floor = lastReply || 0;
    step('restore', 'active');
    var ok = false;
    for (var i = 0; i < RESTORE_ATTEMPTS && !ok && !drop.dropped(); i++) {
      try {
        var set = await cli.setName(original);
        var ack = set && set.ok === true && set.ts > floor;
        floor = Math.max(floor, (set && set.ts) || 0);
        var g = await cli.getName();
        ok = !!ack && !!g && g.ok === true && g.name === original && g.ts > floor;
        floor = Math.max(floor, (g && g.ts) || 0);
      } catch (e) { ok = false; }
    }
    if (!ok) {
      var no = notRestored(st, rec, step);
      if (drop.dropped()) no.dropped = true;
      return no;
    }
    var sent = false;
    if (!drop.dropped()) {
      try { var a = await cli.advert(); sent = !!a && a.ok === true; } catch (e) { sent = false; }
    }
    var removed = dismissRestoreRecord(st, rec.pubkey, rec);
    step('restore', 'done');
    var r = { restored: true, originalName: original, advertSent: sent };
    if (!removed) r.recordRetained = true;
    if (!sent) r.restoreLines = ['advert'];
    if (!sent && drop.dropped()) r.dropped = true;
    return r;
  }

  // proveSteps: the code name, the advert and the wait. The node may carry
  // the code from its first line on.
  async function proveSteps(d, cx, step) {
    var set = await d.cli.setName(cx.tempName);
    cx.lastReply = Math.max(cx.lastReply, (set && set.ts) || 0);
    if (!set || !set.ok) {
      step('rename', 'failed');
      return { outcome: set && set.reason === 'bad-chars' ? 'set-name-refused' : 'set-name-failed', reason: set && set.reason };
    }
    step('rename', 'done');
    step('advert', 'active');
    var adv = await d.cli.advert();
    cx.lastReply = Math.max(cx.lastReply, (adv && adv.ts) || 0);
    if (!adv || !adv.ok) {
      step('advert', 'failed');
      return { outcome: 'advert-failed', reason: adv && adv.reason };
    }
    step('advert', 'done');
    step('wait', 'active');
    var w = await waitLinked(d.api, cx.requestId, cx.pk, cx.clock, waitSeconds(d.waitSeconds) * 1000, safe(d.onCountdown));
    if (w === 'linked') { step('wait', 'done'); return { outcome: 'verified' }; }
    step('wait', 'failed');
    if (w === 'timeout') return { outcome: 'not-heard', fallback: { perms: cx.login.perms, fwLevel: cx.login.fwLevel } };
    return { outcome: 'link-refused', status: w };
  }

  // verifiedSteps: steps 2–8 of the plan. cx collects what the caller
  // reports even when a step throws.
  async function verifiedSteps(d, cx, step, onDrop) {
    step('name', 'active');
    var got = await d.cli.getName();
    if (!got || !got.ok) { step('name', 'failed'); return { outcome: 'name-unread', reason: got && got.reason }; }
    var original = got.name;
    if (AL().cliNameProblem(original)) { step('name', 'failed'); return { outcome: 'name-bad-chars', originalName: original }; }
    // Six upper-case Crockford symbols (antennaclaim.CodeAlphabet).
    if (/(?:^|\s)[0-9A-HJKMNP-TV-Z]{6}\s*$/.test(original)) {
      step('name', 'failed');
      return { outcome: 'name-has-code', originalName: original };
    }
    step('name', 'done');
    step('rename', 'active');
    // No rename without a record: a page closed mid-wait must leave the
    // exact name on this device (review F4).
    cx.lastReply = got.ts || 0;
    var rec = { pubkey: cx.pk, originalName: original, startedAt: cx.clock.now(), attemptId: attemptId() };
    var unstored = putRecord(cx.storage, rec);
    if (unstored) {
      step('rename', 'failed');
      var prior = unstored === 'pending' && restoreRecord(cx.storage, cx.pk);
      return prior ? pendingResult(prior) : { outcome: 'record-unwritable', reason: unstored };
    }
    // A code request can take a minute. Check the same reservation again
    // before renaming: the owner could have dismissed it in another tab.
    var changed = false;
    try {
      var failure = await registerCode(d, cx, step);
      if (failure) return failure;
      var current = restoreRecord(cx.storage, cx.pk);
      if (!sameRecord(current, rec)) {
        step('rename', 'failed');
        return current ? pendingResult(current) : { outcome: 'record-unwritable',
          reason: restoreRecords(cx.storage).length >= MAX_RESTORE_RECORDS ? 'full' : 'storage' };
      }
      if (cx.drop.dropped()) { step('rename', 'failed'); return { outcome: 'dropped' }; }
      changed = cx.changed = true;
      cx.drop.watch(function () {
        onDrop({ originalName: original, restoreLines: ['set name ' + original, 'advert'], tempName: cx.tempName });
      });
      return await proveSteps(d, cx, step);
    } finally {
      cx.drop.stop();
      if (!changed) {
        if (!dismissRestoreRecord(cx.storage, cx.pk, rec)) cx.restore = { recordRetained: true };
      } else if (cx.drop.dropped()) {
        cx.restore = notRestored(cx.storage, rec, step);
        cx.restore.dropped = true;
      } else cx.restore = await restoreName(d.cli, cx.storage, rec, step, cx.lastReply, cx.drop);
    }
  }

  async function registerCode(d, cx, step) {
    // The code request and its reads share one REGISTER_WAIT_MS window.
    var end = cx.clock.now() + REGISTER_WAIT_MS;
    var issued;
    try { issued = await within(cx.clock, REGISTER_WAIT_MS, function () { return d.api.issueCode(cx.pk); }); } catch (e) {
      step('rename', 'failed');
      return { outcome: 'code-refused', message: AL().issueError(e) };
    }
    if (issued === LATE) { step('rename', 'failed'); return { outcome: 'code-unconfirmed' }; }
    cx.requestId = issued && issued.requestId;
    var reg = await waitRegistered(d.api, cx.requestId, cx.pk, cx.clock, end);
    if (reg !== 'pending') {
      step('rename', 'failed');
      return reg === 'timeout' ? { outcome: 'code-unconfirmed' } : { outcome: 'code-refused', message: reg.error || AL().issueError({}) };
    }
    cx.tempName = tempName(issued, cx.pk);
    return null;
  }

  // pendingResult: a record says the node may still carry a code from an
  // earlier run. A new run would read that code name as the node's own and
  // overwrite the only copy of the real one (review F1), so it stops before
  // anything is sent; the page offers Restore now instead.
  function pendingResult(rec) {
    return { outcome: 'restore-pending', restored: false, originalName: rec.originalName, restoreLines: ['set name ' + rec.originalName, 'advert'] };
  }

  async function runVerifiedLink(d) {
    var step = safe(d.onStep), warn = safe(d.onWarn);
    var st = storageOf(d);
    if (!st) { takePassword(d); return { outcome: 'record-unwritable', reason: 'storage' }; }
    var prior = restoreRecord(st, d.node.pubkey);
    if (prior) { takePassword(d); return pendingResult(prior); }
    if (restoreRecords(st).length >= MAX_RESTORE_RECORDS) { takePassword(d); return { outcome: 'record-unwritable', reason: 'full' }; }
    var clock = d.clock || realClock(), drop = dropWatch(d.link, clock);
    var li = await loginStep(d, step, warn);
    if (li.result) return li.result.outcome === 'error' && drop.dropped() ? { outcome: 'dropped' } : li.result;
    var cx = { pk: String(d.node.pubkey).toLowerCase(), clock: clock, storage: st, login: li.login, drop: drop, changed: false,
      requestId: null, tempName: null, originalName: null, restore: null };
    var res;
    try { res = await verifiedSteps(d, cx, step, safe(d.onDrop)); } catch (e) { res = { outcome: 'error', message: errText(e) }; }
    if (!cx.changed && res.outcome === 'error' && drop.dropped()) res = { outcome: 'dropped' };
    if (cx.restore) {
      for (var k in cx.restore) res[k] = cx.restore[k];
      res.tempName = cx.tempName;
    }
    if (!drop.dropped()) await logoutStep(d.session, step);
    res.drained = drainedOf(d.cli);
    return res;
  }

  function drainedOf(cli) {
    try { return typeof cli.drained === 'function' ? cli.drained() : []; } catch (e) { return []; }
  }

  // restoreNow: "Restore now" from the warning. It logs in again (a new
  // password tap) and runs only the restore, from the record.
  async function restoreNow(d) {
    var step = safe(d.onStep), warn = safe(d.onWarn);
    var st = storageOf(d);
    var pk = String(d.node.pubkey).toLowerCase();
    var rec = restoreRecord(st, pk);
    if (!rec) { takePassword(d); return { outcome: 'nothing-to-restore' }; }
    // Another tab can replace a record while the owner chooses a radio.
    // Never set a different name from the one shown next to Restore now.
    var expected = d.expectedRecord;
    if (expected && !sameRecord(rec, expected)) {
      takePassword(d);
      return pendingResult(rec);
    }
    var lines = ['set name ' + rec.originalName, 'advert'];
    var drop = dropWatch(d.link, d.clock || realClock());
    var li = await loginStep(d, step, warn);
    if (li.result) {
      li.result.restored = false;
      li.result.originalName = rec.originalName;
      li.result.restoreLines = lines;
      return li.result;
    }
    var current = restoreRecord(st, pk);
    if (!sameRecord(current, rec)) {
      await logoutStep(d.session, step);
      return current ? pendingResult(current) : { outcome: 'nothing-to-restore' };
    }
    var back = await restoreName(d.cli, st, rec, step, 0, drop);
    if (!drop.dropped()) await logoutStep(d.session, step);
    var res = { outcome: back.restored ? 'restored' : 'restore-failed' };
    for (var k in back) res[k] = back[k];
    res.drained = drainedOf(d.cli);
    return res;
  }

  // linkSelfReported: the fallback button after 'not-heard'.
  function linkSelfReported(d, fallback) {
    if (!fallback || typeof fallback !== 'object') return Promise.resolve({ outcome: 'error' });
    return linkStep(d, fallback.perms, fallback.fwLevel, d.onStep || noop);
  }

  // outcomeText: the result in the owner's words. A verified link, or a run
  // that lost its link, also says when the name is not back yet (#1864).
  function outcomeText(r) {
    var t = baseText(r);
    if (!r || r.restored !== false || !(r.dropped || r.outcome === 'verified')) return t;
    if (r.dropped && r.outcome !== 'error') t += ' The connection to your companion was lost.';
    return r.outcome === 'restore-failed' ? t : t + ' The name still has to be restored: follow the steps below.';
  }

  function baseText(r) {
    var o = r && r.outcome;
    switch (o) {
      case 'verified': return 'Verified owner. MeshView heard the signed advert.';
      case 'not-heard': return 'MeshView did not confirm the advert in time. Check observer coverage or use the manual steps.';
      case 'name-unread': return r.reason === 'unwritable-name' ? 'The CLI cannot put this name back. Nothing changed.' : 'Could not read the node’s exact name. Nothing changed. Try the manual steps.';
      case 'name-has-code': return 'The last word of the name has six characters, like a link code. If it is a code, put the original name back first. If it is the node’s own name, use the manual steps. Nothing changed.';
      case 'name-bad-chars': return 'The name contains characters the CLI cannot restore. Use the manual steps. Nothing changed.';
      case 'code-refused': return (r.message || 'MeshView refused the link code.') + ' Nothing changed on the node.';
      case 'code-unconfirmed': return 'MeshView did not confirm a code in time. Nothing changed on the node.';
      case 'set-name-refused': return 'The node refused the temporary name. Try the manual steps.';
      case 'set-name-failed': return 'The node did not confirm the temporary name. Check the name before trying again.';
      case 'advert-failed': return 'The node did not confirm sending the advert. Check your account before trying again.';
      case 'record-unwritable': return r.reason === 'full' ? 'Restore or dismiss an earlier name first. Nothing changed.' : 'This browser could not save the original name. Enable local storage or use the manual steps. Nothing changed.';
      case 'restore-pending': return 'An earlier link still needs a name check. Restore it first.';
      case 'dropped': return 'The connection to your companion was lost before the name was changed. Nothing changed on the node. Reconnect it and try again.';
      case 'restored': return 'The node confirmed its original name.';
      case 'restore-failed': return 'Could not confirm the original name. Follow the recovery steps below.';
      case 'nothing-to-restore': return 'The saved name is no longer here. Check the node before linking.';
      case 'linked': return 'Linked. You are an owner of this node by admin login (self-reported).';
      case 'empty-password':
      case 'default-password':
        return 'Change the node’s admin password first. A blank password or the factory password “password” does not prove that you own the node: anyone can try it. Nothing was sent to the node.';
      case 'no-answer': return 'No answer from the node: wrong password, or the node is out of reach of your companion.';
      case 'silent': return 'Your companion did not answer. Reconnect it and try again.';
      case 'not-contact': return 'The node is not in your companion’s contacts. Let your companion hear one of its adverts (or add it in the MeshCore app), then try again.';
      case 'companion-refused': return companionRefusedText(r.code);
      case 'fail': return 'The node answered the login in a way this page does not understand. Use the steps by hand.';
      case 'guest': return 'Logged in as a guest: linking needs the node’s admin password.';
      case 'link-error': return 'You logged in as admin, but MeshView did not link the node: ' + (r.message || 'the request failed') + '.';
      case 'link-refused':
        if (r.status) return r.status === 'expired' ? 'The code expired. Start again with a fresh code.' : 'MeshView refused the link. Check your account before trying again.';
        return 'You logged in as admin, but MeshView did not link the node' + (r.message ? ': ' + r.message : '') + '.';
      case 'link-unconfirmed': return 'You logged in as admin. MeshView has not confirmed the link yet: reload the page in a moment.';
    }
    return 'The connection to your companion was lost' + (r && r.message ? ' (' + r.message + ')' : '') + '.';
  }

  // companionRefusedText: the companion's ERR answer to the login frame
  // (node-login.js CODES), in the owner's words. Nothing reached the node.
  function companionRefusedText(code) {
    var C = NL().CODES;
    if (code === C.ERR_TABLE_FULL) return 'Your companion has no room to send the login right now (its send queue is full). Wait a moment and try again.';
    if (code === C.ERR_UNSUPPORTED) return 'Your companion’s firmware does not support logging in to a node. Update it, or use the steps by hand.';
    return 'Your companion refused the login (error code ' + code + '). Restart it and try again, or use the steps by hand.';
  }

  // ── Support ───────────────────────────────────────────────────────────

  // linkModule is the M1b seam: the CompanionLink namespace, or null.
  function linkModule(r) {
    var CL = r && r.CompanionLink;
    var ok = CL && ['serial', 'bluetooth', 'support', 'errorText'].every(function (k) { return typeof CL[k] === 'function'; });
    return ok ? CL : null;
  }

  // support: the module, and the transports this browser has, Bluetooth
  // first (a phone has no USB serial).
  function support(r) {
    var CL = linkModule(r);
    if (!CL) return { module: false, kinds: [] };
    var s = CL.support() || {};
    return { module: true, kinds: KINDS.filter(function (k) { return !!s[k]; }) };
  }

  // openLink makes a new link of that kind; it throws when the module's
  // link lacks a member this page uses.
  function openLink(r, kind) {
    var CL = linkModule(r);
    if (!CL || KINDS.indexOf(kind) < 0) throw new Error('no ' + kind + ' link');
    var link = CL[kind]();
    var ok = link && ['connect', 'send', 'onFrame', 'close'].every(function (k) { return typeof link[k] === 'function'; });
    if (!ok) throw new Error('CompanionLink.' + kind + '() is not a link');
    return link;
  }

  // connectText: the owner's words for a failed connect; '' for a closed
  // picker. kind is the link's transport, so CompanionLink.errorText can add
  // its firmware hint (a silent USB companion may run Bluetooth firmware).
  function connectText(r, err, kind) {
    var CL = linkModule(r);
    var t = CL ? CL.errorText(err, kind) : null;
    return typeof t === 'string' ? t : 'The connection to your companion failed.';
  }

  // resultText: the status line after a run. A silent companion gets
  // CompanionLink.errorText's words for a timeout (as at sign-in), with its
  // firmware hint for a USB link when Bluetooth is offered; the rest is
  // outcomeText.
  function resultText(r, result, linkKind) {
    if (result && result.outcome === 'silent' && linkModule(r)) return connectText(r, { timeout: true }, linkKind);
    return outcomeText(result);
  }

  // candidates: the account's repeaters and rooms in My nodes that it does
  // not own yet, in either tier (account-links.js linkable() leaves out only
  // the verified ones: a code upgrades a self-reported link).
  function candidates(account, liveKeys) {
    var AL = root.AccountLinks;
    if (!AL) return [];
    var own = {};
    (account.links || []).forEach(function (l) { if (l) own[l.pubkey] = true; });
    return AL.linkable(account.myNodes, account.links, liveKeys).filter(function (n) {
      return ROLES[String(n.role || '').toLowerCase()] && !own[n.pubkey];
    });
  }

  // verifiedCandidates: the nodes a verified one-click run can link, the
  // repeaters and rooms linkable() lists. A companion Scout is linkable by
  // a code, but it has no admin login to set its name through.
  function verifiedCandidates(account, liveKeys) {
    var AL = root.AccountLinks;
    if (!AL) return [];
    return AL.linkable(account.myNodes, account.links, liveKeys).filter(function (n) {
      return ROLES[String(n.role || '').toLowerCase()];
    });
  }

  // ── The section on the account page ───────────────────────────────────

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function setStatus(line, text, kind) {
    line.textContent = text || '';
    line.setAttribute('data-kind', kind || 'info');
  }
  function guideLink() {
    var a = el('a', 'acct-oneclick-guide', 'How to change the admin password (MeshCore CLI guide)');
    a.setAttribute('href', GUIDE_URL);
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noopener');
    a.setAttribute('data-testid', 'account-oneclick-guide');
    return a;
  }

  // A hash change tears down the account view without firing beforeunload.
  // Keep a single result panel in memory until acknowledged. A new account
  // may never resume it, even if the old radio session is still restoring.
  var running = null, completed = null;
  function forgetResult() {
    completed = null;
    if (running) {
      running.forgotten = true;
      running.messages = [];
    }
  }
  function hasResult(token) { return !!completed && completed.deps.linkSession === token; }
  function acknowledge(d) {
    if (completed && completed.deps === d) completed = null;
    d.refresh();
  }

  // The result is local. In particular, drained messages never go through
  // the account API. Show them even when a later step failed.
  function showDrained(host, messages) {
    if (!messages || !messages.length) return;
    host.appendChild(el('p', 'acct-note', 'Messages collected from your companion (only on this screen)'));
    var list = el('ul', 'acct-drained');
    messages.forEach(function (m) {
      var from = m.kind === 'contact' ? m.prefix : 'Channel ' + m.channel;
      list.appendChild(el('li', '', from + ' · ' + (m.kind === 'channel-data' ? 'Data message' : m.text)));
    });
    host.appendChild(list);
  }

  // recoveryBox: the lines that put the name back. live: shown during a
  // run that lost its link (#1864); Restore now and Dismiss come with the
  // result, once MeshView has answered.
  function recoveryBox(sec, d, rec, lines, tempName, live) {
    var box = el('div', 'acct-restore');
    box.setAttribute('data-testid', 'account-restore');
    sec.appendChild(box);
    if (!rec) {
      box.appendChild(el('strong', '', 'The name is back. The advert was not confirmed. Send this from the node’s admin console.'));
    } else {
      box.appendChild(el('strong', '', 'Check the name of ' + rec.pubkey.slice(0, 12) + '. It may still carry the link code' + (tempName ? ' (' + tempName + ')' : '') + '.'));
      box.appendChild(el('p', 'acct-note', 'In the node’s admin console, send these lines one at a time.'));
    }
    lines.forEach(function (cmd) { AL().commandRow(box, cmd, 'account-restore-cmd'); });
    if (rec) {
      var kinds = support(root).kinds;
      box.appendChild(el('p', 'acct-note', 'Saved name · ' + rec.originalName));
      if (live) {
        box.appendChild(el('p', 'acct-note', 'Restore now appears here when MeshView has answered. Then reconnect your companion.'));
        return box;
      }
      if (d.verified && kinds.length && rec.startedAt !== -1) {
        var form = el('form', 'acct-oneclick-form');
        box.appendChild(form);
        connectForm(form, kinds, 'acct-restore-' + rec.pubkey, 'account-restore-', 'Restore now over ', function (password, link) {
          start(sec, d, { pubkey: rec.pubkey, name: rec.originalName }, password, link, rec);
        });
      }
      var dismiss = el('button', 'btn btn-secondary', 'Name checked · Dismiss');
      dismiss.type = 'button';
      dismiss.addEventListener('click', function () {
        if (!dismissRestoreRecord(storageOf(), rec.pubkey, rec)) {
          dismiss.textContent = 'Could not remove the saved name. Try again.';
        } else if (hasResult(d.linkSession) && completed.sec === sec && completed.messages.length) {
          // Checking the name does not acknowledge the companion inbox.
          box.remove();
        } else acknowledge(d);
      });
      box.appendChild(dismiss);
    }
    return box;
  }

  // Keep the warning until a read-back or explicit dismissal. A matching
  // server name may be an old advert from before the rename.
  function showRecords(sec, d) {
    var records = restoreRecords(storageOf());
    records.forEach(function (rec) {
      recoveryBox(sec, d, rec, ['set name ' + rec.originalName, 'advert']);
    });
    return records.length;
  }

  // render adds the one-click section to host. d: { call, account,
  // myNodeKeys, refresh, waitApplied(id, onDone) }. Nothing is shown
  // without the transport module.
  function render(host, d) {
    var sup = support(root);
    var panel = running || completed;
    if (panel && !panel.forgotten && panel.deps.linkSession === d.linkSession && panel.deps.verified === d.verified) {
      // Hand the existing controls the current view's refresh callbacks.
      panel.deps.refresh = d.refresh;
      panel.deps.waitApplied = d.waitApplied;
      host.appendChild(panel.sec);
      return;
    }
    if (!sup.module && !restoreRecords(storageOf()).length) return;
    var sec = el('div', d.verified ? 'acct-oneclick acct-verified' : 'acct-oneclick');
    sec.setAttribute('data-testid', 'account-oneclick');
    sec.appendChild(el('h3', 'acct-h3', 'Link with Bluetooth or USB'));
    if (showRecords(sec, d) && (d.verified || !sup.module)) {
      host.appendChild(sec);
      return;
    }
    if (!sup.kinds.length) {
      sec.appendChild(el('p', 'acct-muted', 'One-click linking needs Chrome, Edge or Brave on a computer or an Android phone, with Bluetooth or USB. In Safari, Firefox and on iPhone, use the steps below.'));
      host.appendChild(sec);
      return;
    }
    var cands = d.verified ? verifiedCandidates(d.account, d.myNodeKeys) : candidates(d.account, d.myNodeKeys);
    if (!cands.length) {
      sec.appendChild(el('p', 'acct-muted', 'Add a repeater or room server you do not own yet to My nodes first, then link it here in one go.'));
      host.appendChild(sec);
      return;
    }
    if (d.verified) {
      sec.appendChild(el('p', 'acct-note', 'Open the MeshCore app first if messages are waiting, then close it. Linking reads the queue. Messages it collects appear only here.'));
      sec.appendChild(el('p', 'acct-note', 'The node briefly adds a code to its name and sends a public advert. The name may be shortened and stays in history. After confirmation or a ' + waitSeconds(d.waitSeconds) + ' second wait, the page puts the exact name back and sends another advert. Keep this page open and the radio connected.'));
    } else sec.appendChild(el('p', 'acct-note', 'Your browser logs in to the node as admin through your companion radio, logs out again, and links the node to your account. Nothing on the node is changed. MeshView cannot check the login, so this makes you an owner by admin login (self-reported); the steps below make you a verified owner. If your companion’s clock is behind, it is set to this computer’s time first, as the MeshCore app does. Close the MeshCore app on your phone first: a companion talks to one app at a time.'));
    var form = el('form', 'acct-oneclick-form');
    var nodeLab = el('label', 'acct-label', 'Node');
    var pick = el('select', 'acct-input');
    pick.id = 'acct-oneclick-node';
    nodeLab.htmlFor = pick.id;
    pick.setAttribute('data-testid', 'account-oneclick-node');
    cands.forEach(function (n) {
      var opt = el('option', null, (n.name || String(n.pubkey).slice(0, 12)) + ' (' + n.role + ')');
      opt.value = n.pubkey;
      pick.appendChild(opt);
    });
    form.appendChild(nodeLab);
    form.appendChild(pick);
    sec.appendChild(form);
    connectForm(form, sup.kinds, 'acct-oneclick-pw', 'account-oneclick-', d.verified ? 'Link and verify over ' : 'Link over ', function (password, link) {
      var node = cands.filter(function (n) { return n.pubkey === pick.value; })[0];
      if (!node) { closeLink(link); return; }
      start(sec, d, node, password, link, false);
    });
    host.appendChild(sec);
  }

  function connectForm(form, kinds, id, testid, label, startRun) {
    var pw = passwordField(id, testid + 'password');
    form.appendChild(pw.label);
    form.appendChild(pw.input);
    form.appendChild(pw.note);
    form.appendChild(pw.warn);
    var conn = connectControls(form, kinds, label, testid + 'start-', 'btn btn-primary');
    // A refusal or a failed connect is about the password or the tap
    // before; a new password clears it.
    pw.input.addEventListener('input', function () { if (conn.line.getAttribute('data-kind') === 'error') setStatus(conn.line, '', 'info'); });
    onConnect(form, conn, kinds, function () {
      if (running) return false;
      // Checked before the picker opens: nothing reaches the companion.
      var refusal = NL().passwordRefusal(pw.input.value);
      if (!refusal) return true;
      setStatus(conn.line, outcomeText({ outcome: refusal }), 'error');
      conn.line.appendChild(document.createTextNode(' '));
      conn.line.appendChild(guideLink());
      showNow(conn.line);
      return false;
    }, function (link) {
      if (running || !form.isConnected) return false;
      var password = pw.input.value;
      pw.input.value = '';
      pw.warn.hidden = true;
      startRun(password, link);
      return true;
    });
  }

  // connectControls adds one submit button per transport and the line that
  // says how the connect went.
  function connectControls(form, kinds, label, testid, cls) {
    var row = el('div', 'acct-actions');
    kinds.forEach(function (k) {
      var b = el('button', cls, label + KIND_TEXT[k]);
      b.type = 'submit';
      b.setAttribute('data-kind', k);
      b.setAttribute('data-testid', testid + k);
      row.appendChild(b);
    });
    form.appendChild(row);
    var line = el('p', 'acct-status');
    line.setAttribute('aria-live', 'polite');
    line.setAttribute('data-testid', testid + 'status');
    form.appendChild(line);
    return { row: row, line: line };
  }

  // onConnect: a tap on a transport button runs ready() (false: stop, it
  // said why), then makes that link and connects it inside the tap (the
  // browser's picker needs the gesture), then hands it to go(link). A
  // closed picker shows nothing and leaves the form as it was; another
  // failure shows CompanionLink.errorText. go returns false when it did not
  // take the link.
  function onConnect(form, conn, kinds, ready, go) {
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (!ready()) return;
      var b = e.submitter;
      var kind = b && b.getAttribute('data-kind') || kinds[0];
      var buttons = conn.row.querySelectorAll('button');
      var busy = function (on) { for (var i = 0; i < buttons.length; i++) buttons[i].disabled = on; };
      var link = null, connecting;
      try { link = openLink(root, kind); connecting = Promise.resolve(link.connect()); } catch (err) { connecting = Promise.reject(err); }
      busy(true);
      setStatus(conn.line, 'Connecting to your companion…', 'info');
      connecting.then(function () {
        busy(false);
        setStatus(conn.line, '', 'info');
        if (!go(link)) closeLink(link);
      }, function (err) {
        busy(false);
        closeLink(link);
        var t = connectText(root, err, kind);
        setStatus(conn.line, t, t ? 'error' : 'info');
        if (t) showNow(conn.line);
      });
    });
  }

  // focusedIn: the aria-label of the focused element in box ('' when it
  // has none), or null when the focus is elsewhere.
  function focusedIn(box) {
    var a = document.activeElement;
    return a && box.contains(a) ? a.getAttribute('aria-label') || '' : null;
  }
  // refocus: the button with the same label in the result box (a Copy
  // button has one per line), else the box's heading, else the status line.
  function refocus(box, label, line) {
    var t = null;
    var buttons = box && label ? box.querySelectorAll('button') : [];
    for (var i = 0; i < buttons.length && !t; i++) if (buttons[i].getAttribute('aria-label') === label) t = buttons[i];
    if (!t) {
      t = (box && box.querySelector('strong')) || line;
      t.setAttribute('tabindex', '-1');
    }
    t.focus();
  }

  // showNow scrolls e into view, clear of the fixed bars (scroll-margin in
  // account.css), only as far as needed: the result panel, and the line
  // under the buttons for a refusal or a failed connect (it can sit under
  // the bottom nav right after the tap).
  // block 'nearest' is not enough: a browser leaves an element that is
  // inside the window alone, even under the bottom nav, so the bars are
  // measured here by e's scroll margins.
  function showNow(e) {
    if (!e.isConnected || typeof e.scrollIntoView !== 'function') return;
    var r = e.getBoundingClientRect();
    var cs = typeof root.getComputedStyle === 'function' ? root.getComputedStyle(e) : null;
    var top = cs ? parseFloat(cs.scrollMarginTop) || 0 : 0;
    var bottom = cs ? parseFloat(cs.scrollMarginBottom) || 0 : 0;
    var h = root.innerHeight || document.documentElement.clientHeight;
    if (r.top < top) e.scrollIntoView({ block: 'start' });
    else if (r.bottom > h - bottom) e.scrollIntoView({ block: r.height <= h - top - bottom ? 'end' : 'start' });
  }

  function closeLink(link) {
    if (!link) return Promise.resolve();
    return Promise.resolve().then(function () { return link.close(); }).catch(noop);
  }

  function passwordField(id, testid) {
    var label = el('label', 'acct-label', 'The node’s admin password');
    var input = el('input', 'acct-input');
    input.type = 'password';
    input.id = id;
    input.autocomplete = 'off';
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('data-testid', testid);
    label.htmlFor = id;
    var note = el('p', 'acct-muted', 'It never leaves this browser: your radio sends it to the node, encrypted. MeshView never sees it.');
    var warn = el('p', 'acct-owner-warn');
    warn.setAttribute('data-testid', testid + '-warn');
    warn.hidden = true;
    input.addEventListener('input', function () {
      var w = NL().passwordWarning(input.value);
      warn.textContent = w;
      warn.hidden = !w;
    });
    return { label: label, input: input, note: note, warn: warn };
  }

  // Wake Lock can be unavailable, denied, released by the OS or resolve
  // after the run. The unload guard is independent of it.
  function protectRun(sec) {
    var lock = null, finished = false;
    var hint = el('p', 'acct-muted', 'Keep the screen on.');
    sec.appendChild(hint);
    function leave(e) { e.preventDefault(); e.returnValue = ''; }
    root.addEventListener('beforeunload', leave);
    function release() { if (lock) Promise.resolve().then(function () { return lock.release(); }).catch(noop); }
    Promise.resolve().then(function () {
      return navigator.wakeLock.request('screen');
    }).then(function (sentinel) {
      lock = sentinel;
      if (finished) { release(); return; }
      lock.addEventListener('release', function () { if (!finished) hint.hidden = false; });
      hint.hidden = !!lock && !lock.released;
    }).catch(noop);
    return function () {
      finished = true;
      root.removeEventListener('beforeunload', leave);
      hint.remove();
      release();
    };
  }

  function linkApi(d) {
    return {
      issueCode: function (pk) { return d.call('POST', '/account/links', { pubkeys: [pk] }); },
      linkStatus: function (id) { return d.call('GET', '/account/links/requests/' + encodeURIComponent(id)); },
      linkAdminLogin: function (pk, perms, fwLevel) {
        var body = { pubkey: pk, perms: perms };
        if (fwLevel != null) body.fwLevel = fwLevel;
        return d.call('POST', '/account/admin-login-links', body);
      },
      waitApplied: function (id) { return new Promise(function (resolve) { d.waitApplied(id, resolve); }); }
    };
  }

  function offerFallback(actions, line, node, d, fallback) {
    var b = el('button', 'btn btn-secondary', 'Link as admin login (self-reported) instead');
    b.type = 'button';
    b.setAttribute('data-testid', 'account-oneclick-fallback');
    actions.appendChild(b);
    b.addEventListener('click', function () {
      b.disabled = true;
      setStatus(line, 'Waiting for the admin login link…');
      linkSelfReported({ api: linkApi(d), node: node }, fallback).then(function (r) {
        setStatus(line, outcomeText(r), r.outcome === 'linked' ? 'success' : 'error');
        b.remove();
      }).catch(function () { setStatus(line, 'Check your account for the link.', 'warn'); });
    });
  }

  // start runs the flow with the progress list on a connected link.
  function start(sec, d, node, password, link, restore) {
    sec.textContent = '';
    // A restore retry opens a new channel. The previous channel already
    // removed its messages from the radio. Keep them only for this panel
    // and account session, without retaining its old controls or channel.
    var panel = running = { sec: sec, deps: d,
      messages: restore && hasResult(d.linkSession) && completed.sec === sec ? completed.messages : [] };
    completed = null;
    sec.appendChild(el('h3', 'acct-h3', (restore ? 'Restoring ' : 'Linking ') + (node.name || 'the node')));
    var steps = el('ol', 'acct-oneclick-steps');
    steps.setAttribute('data-testid', 'account-oneclick-steps');
    steps.setAttribute('aria-live', 'polite');
    var rows = {};
    var plan = restore ? [VERIFIED_STEPS[0], VERIFIED_STEPS[5]] : d.verified ? VERIFIED_STEPS : STEPS;
    plan.forEach(function (s) {
      var li = el('li', 'acct-oneclick-step');
      li.setAttribute('data-step', s[0]);
      li.setAttribute('data-state', 'pending');
      li.appendChild(el('span', null, s[1]));
      var chip = el('span', 'acct-chip');
      li.appendChild(document.createTextNode(' '));
      li.appendChild(chip);
      rows[s[0]] = { li: li, chip: chip };
      steps.appendChild(li);
    });
    sec.appendChild(steps);
    var line = el('p', 'acct-status');
    line.setAttribute('aria-live', 'polite');
    line.setAttribute('data-testid', 'account-oneclick-status');
    sec.appendChild(line);
    var warnBox = el('div', 'acct-oneclick-warnings');
    sec.appendChild(warnBox);
    var actions = el('div', 'acct-actions');
    sec.appendChild(actions);
    // The panel is much shorter than the form it replaces: on a phone the
    // page would be left below it.
    showNow(sec);

    var STATE_TEXT = { active: 'Working…', done: 'Done', failed: 'Failed' };
    function onStep(id, state) {
      var r = rows[id];
      if (!r) return;
      r.li.setAttribute('data-state', state);
      r.chip.textContent = STATE_TEXT[state] || '';
      r.chip.setAttribute('data-kind', state === 'done' ? 'success' : state === 'failed' ? 'error' : 'info');
    }
    function onWarn(kind) {
      if (kind !== 'long-password') return;
      var p = el('p', 'acct-owner-warn', 'Only the first 15 bytes of the password were sent: a MeshCore limit.');
      p.setAttribute('data-testid', 'account-oneclick-long-pw');
      warnBox.appendChild(p);
    }
    // The link dropped while the node may carry the code: say so now. The
    // run keeps asking MeshView and ends with the full recovery box.
    var dropBox = null;
    function onDrop(info) {
      if (dropBox) return;
      setStatus(line, 'The connection to your companion was lost. MeshView is still checking for the advert. The node’s name still has to be restored.', 'error');
      dropBox = recoveryBox(sec, d, { pubkey: node.pubkey, originalName: info.originalName }, info.restoreLines, info.tempName, true);
      dropBox.setAttribute('data-live', 'true');
      showNow(dropBox);
    }
    var unprotect = d.verified ? protectRun(sec) : noop;
    function done(result, kind) {
      unprotect();
      var focused = dropBox && focusedIn(dropBox);
      if (dropBox) dropBox.remove();
      running = null;
      if (d.verified && !panel.forgotten) completed = panel;
      setStatus(line, resultText(root, result, link && link.kind), kind);
      var box;
      if (result.recordRetained) warnBox.appendChild(el('p', 'acct-owner-warn', 'The saved name could not be removed from this browser. Check the name, then dismiss the warning.'));
      if (result.restored && result.advertSent) warnBox.appendChild(el('p', 'acct-note', 'The node confirmed its original name and sent an advert.'));
      if (result.restoreLines) {
        var rec = result.restored ? null : restoreRecord(storageOf(), node.pubkey);
        if (!result.restored && (!rec || rec.originalName !== result.originalName)) {
          rec = { pubkey: node.pubkey, originalName: result.originalName, startedAt: -1 };
        }
        box = recoveryBox(sec, d, rec, result.restoreLines, result.tempName);
      }
      if (d.verified && !panel.forgotten && root.NodeCli) {
        panel.messages = panel.messages.concat(result.drained || []).slice(-root.NodeCli.MAX_DRAINED);
        showDrained(sec, panel.messages);
      }
      if (result.fallback && !(d.account.links || []).some(function (l) { return l.pubkey === node.pubkey; })) {
        offerFallback(actions, line, node, d, result.fallback);
      }
      var close = el('button', 'btn btn-secondary', 'Done');
      close.type = 'button';
      close.setAttribute('data-testid', 'account-oneclick-done');
      close.addEventListener('click', function () { acknowledge(d); });
      actions.appendChild(close);
      showNow(actions);
      showNow(box || line);
      // The focus was in the live box: keep the owner's place (review F2
      // on PR #1868) instead of dropping it to the page.
      if (focused != null) refocus(box, focused, line);
    }

    setStatus(line, 'Working: keep this page open.', 'info');
    Promise.resolve().then(async function () {
      var session, cli;
      try {
        var opts = { transport: link, pubkey: node.pubkey };
        session = NL().createSession(opts);
        if (d.verified) cli = root.NodeCli.createChannel(opts);
        var deps = { session: session, cli: cli, api: linkApi(d), node: node, password: password, link: link,
          waitSeconds: d.waitSeconds, expectedRecord: restore, onStep: onStep, onWarn: onWarn, onDrop: onDrop,
          onCountdown: function (seconds) { rows.wait.chip.textContent = seconds + ' s left'; } };
        password = null;
        return await (restore ? restoreNow : d.verified ? runVerifiedLink : runLink)(deps);
      } finally {
        password = null;
        if (cli) cli.dispose();
        if (session) session.dispose();
        await closeLink(link);
      }
    }).then(function (result) {
      // A verified link whose name is not back yet is a warning (#1864).
      var success = ['linked', 'verified', 'restored'].indexOf(result.outcome) >= 0;
      done(result, success && result.restored !== false ? 'success' : success || result.outcome === 'link-unconfirmed' ? 'warn' : 'error');
    }, function () {
      var rec = d.verified && restoreRecord(storageOf(), node.pubkey);
      done(rec ? pendingResult(rec) : { outcome: 'error' }, 'error');
    });
  }

  root.AccountOneClick = {
    runLink: runLink,
    runVerifiedLink: runVerifiedLink,
    restoreNow: restoreNow,
    linkSelfReported: linkSelfReported,
    forgetResult: forgetResult,
    hasResult: hasResult,
    hasPanel: function (token) {
      return hasResult(token) || !!(running && !running.forgotten && running.deps.verified && running.deps.linkSession === token);
    },
    hasRecovery: function () { return restoreRecords(storageOf()).length > 0; },
    restoreRecords: restoreRecords,
    restoreRecord: restoreRecord,
    dismissRestoreRecord: dismissRestoreRecord,
    waitSeconds: waitSeconds,
    MAX_RESTORE_RECORDS: MAX_RESTORE_RECORDS,
    outcomeText: outcomeText,
    resultText: resultText,
    linkErrorText: linkErrorText,
    candidates: candidates,
    verifiedCandidates: verifiedCandidates,
    support: support,
    linkModule: linkModule,
    openLink: openLink,
    connectText: connectText,
    // busy: a run is going; the account page keeps "Link a node" open
    // for it (#1617).
    busy: function () { return !!running; },
    render: render
  };
})(typeof window !== 'undefined' ? window : this);
