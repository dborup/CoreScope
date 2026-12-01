/* === CoreScope — account-oneclick.js (#1018 M2b) === */
'use strict';

// One-click linking of a repeater or room server, in Chrome, Edge or Brave:
// the browser logs in to the node as admin through the owner's companion
// (remote-cli.js), puts the account's link code in its name, makes it
// advert, waits until MeshView has heard the signed advert and proven the
// link (the same proof as the manual flow: one verification rule), gives
// the node its old name back and sends a second flood advert at least 2 s
// later, then logs out. The manual flow (account-links.js) stays, and is
// the only one offered when the browser cannot do this.
//
//   runLink(deps)    the flow; deps = { session, api: {issue(pubkey),
//                    status(requestId)}, store, clock, node: {pubkey, name,
//                    role}, password, onStep(id, state, detail),
//                    onWarn(kind), isCancelled(), settings }
//   runRestore(deps) the name back only, from the restore record
//   render(host, d)  the section on the account page
//
// Rules (owner decisions of 2026-11-29 on #1018):
//   - the admin password goes from this page to the companion only, in the
//     login frame; it is never stored, logged or sent to MeshView;
//   - the default password `password` gets a local warning only, after an
//     admin login (decision 6); a password over 15 bytes gets a warning (only
//     15 are sent, src/helpers/BaseChatMesh.cpp:581-586);
//   - a login with no answer is "wrong password, or out of reach": the node
//     never answers a wrong password (simple_repeater/MyMesh.cpp:100-110);
//   - the run takes the password off deps at once, and the session drops it
//     once the login frame is built (plan §4.3B.4);
//   - once anything may have been renamed, the old name is put back in a
//     finally, proof or not; the restore record {pubkey, nodeName,
//     originalName, role, at} is saved in localStorage BEFORE the rename and
//     cleared only after the node said OK to the old name, so a dropped link
//     leaves a "Restore name" offer on this page. The role is the node's own:
//     a room gets CLI_DATA, and PLAIN would be a post to the room
//     (simple_room_server/MyMesh.cpp:466-486). A record without a known role
//     is refused: the owner gets the commands to run by hand;
//   - the second advert (decision 12) goes out at least ADVERT_GAP_MS after
//     the restore and after the coded advert: advert timestamps are whole
//     seconds (src/Mesh.cpp createAdvert) and the ingestor ignores one that
//     is not newer than the last (#1050);
//   - messages drained from the companion's queue are shown here, never
//     uploaded (decision 11);
//   - radio settings are never touched (remote-cli.js allowlist).
//
// The proof wait polls the existing GET /api/account/links/requests/{id}
// every pollMs, sends one more `advert` after readvertAfterMs without a
// proof, and gives up after giveUpMs.
//
// Transport: public/companion-link.js (M1b, #1070), the namespace
// window.CompanionLink. Without it this section is not shown at all. This
// page uses, and test-1018-m2b-oneclick.js checks against the real module:
//   - CompanionLink.support() → {serial, bluetooth, any}: one button per
//     transport this browser has (none: one line and the manual flow);
//   - CompanionLink.serial() / .bluetooth() → a new link {kind, connect,
//     send, onFrame, close, connected}, made inside the tap: connect() opens
//     the browser's port or device picker, so it needs the user gesture. A
//     restore is a new tap, so a new link;
//   - link.send(frame): one companion payload, without the USB header (the
//     link frames it); it copies frame (the login frame is zeroed afterwards)
//     and rejects when not connected; after a drop the browser API rejects
//     the write, and the flow stops on that;
//   - link.onFrame(cb) → unsubscribe; every incoming frame, pushes too;
//   - link.close(): never throws;
//   - CompanionLink.errorText(err): the owner's words for a failed connect,
//     '' when the owner only closed the picker (then nothing is shown).
// connect() sends no CMD_APP_START, so the companion answers with v1
// message frames (app_target_ver stays 0, companion_radio/MyMesh.cpp:907,
// 1057); remote-cli.js reads v1 and v3.

(function (root) {
  var STORE_KEY = 'meshcore-oneclick-restore';
  var MAX_RECORDS = 20;
  var MAX_MESSAGES = 50;
  var SETTINGS = { pollMs: 4000, readvertAfterMs: 60000, giveUpMs: 180000, advertGapMs: 2000 };
  var STEPS = [
    ['login', 'Log in to the node as admin'],
    ['code', 'Get a link code from MeshView'],
    ['rename', 'Put the code in the node’s name'],
    ['advert', 'Send an advert'],
    ['proof', 'Heard by MeshView'],
    ['restore', 'Give the node its old name back'],
    ['advert2', 'Send an advert with the old name'],
    ['logout', 'Log out']
  ];
  var GUIDE_URL = 'https://github.com/meshcore-dev/MeshCore/blob/main/docs/cli_commands.md';
  var ROLES = { repeater: true, room: true };
  var KINDS = ['bluetooth', 'serial'];
  var KIND_TEXT = { bluetooth: 'Bluetooth', serial: 'USB' };

  function RC() { return root.RemoteCli; }
  function noop() {}
  function knownRole(role) { var r = String(role || '').toLowerCase(); return ROLES[r] ? r : ''; }

  // ── The restore record ────────────────────────────────────────────────

  function createStore(storage) {
    function readAll() {
      try {
        var v = JSON.parse(storage.getItem(STORE_KEY));
        return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
      } catch (e) { return {}; }
    }
    function writeAll(m) {
      try {
        if (Object.keys(m).length) storage.setItem(STORE_KEY, JSON.stringify(m));
        else storage.removeItem(STORE_KEY);
      } catch (e) { /* private mode: the page still says what to do by hand */ }
    }
    function all() {
      var m = readAll();
      return Object.keys(m).map(function (k) { return m[k]; }).filter(function (r) {
        return r && typeof r.pubkey === 'string' && typeof r.originalName === 'string';
      }).sort(function (a, b) { return (a.at || 0) - (b.at || 0); });
    }
    return {
      get: function (pk) {
        var r = readAll()[String(pk).toLowerCase()];
        return r && typeof r.originalName === 'string' ? r : null;
      },
      save: function (rec) {
        var m = readAll();
        var pk = String(rec.pubkey).toLowerCase();
        m[pk] = { pubkey: pk, nodeName: String(rec.nodeName || ''), originalName: String(rec.originalName), role: knownRole(rec.role), at: Number(rec.at) || 0 };
        var keys = Object.keys(m).sort(function (a, b) { return (m[a].at || 0) - (m[b].at || 0); });
        while (keys.length > MAX_RECORDS) delete m[keys.shift()];
        writeAll(m);
      },
      clear: function (pk) {
        var m = readAll();
        delete m[String(pk).toLowerCase()];
        writeAll(m);
      },
      all: all
    };
  }

  // restoreTarget: the node a restore offer works on, from the record alone
  // (the node may have left My nodes); null when its role is unknown.
  function restoreTarget(rec) {
    var role = knownRole(rec && rec.role);
    return role ? { pubkey: rec.pubkey, name: rec.nodeName || '', role: role } : null;
  }

  // ── The flow ──────────────────────────────────────────────────────────

  // takePassword: the run's only reference; the caller's deps lose theirs.
  function takePassword(d) {
    var pw = d.password;
    d.password = null;
    return pw;
  }

  function sleep(clock, ms) {
    return new Promise(function (resolve) { clock.setTimeout(resolve, Math.max(0, ms)); });
  }

  // nodeStatus: this node's state in a link request's status.
  function nodeStatus(st, pubkey) {
    if (!st) return 'pending';
    if (st.status === 'error' || st.status === 'gone') return 'error';
    var n = (st.nodes || []).filter(function (x) { return x && x.pubkey === pubkey; })[0];
    return n && n.status ? n.status : 'pending';
  }

  function issueText(err) {
    if (root.AccountLinks && typeof root.AccountLinks.issueError === 'function') return root.AccountLinks.issueError(err);
    return (err && err.message) || 'The code could not be issued.';
  }

  // loginAsAdmin: clock sync, login, the warnings. Returns null when logged
  // in as admin, else the result to end with.
  async function loginAsAdmin(d, pw, step, warn) {
    var s = d.session;
    var isDefault = RC().isDefaultPassword(pw);
    if (RC().passwordWarning(pw)) warn('long-password');
    step('login', 'active');
    await s.syncClock();
    var loggingIn = s.login(pw);
    pw = null;
    var login = await loggingIn;
    if (!login.ok) { step('login', 'failed'); return { outcome: login.reason || 'error', restored: null }; }
    if (!login.isAdmin) {
      step('login', 'failed');
      await s.logout();
      return { outcome: 'guest', restored: null };
    }
    step('login', 'done');
    if (isDefault) warn('default-password');
    return null;
  }

  // restoreName sends `set name <original>`, then the second advert at
  // least advertGapMs after the node said OK to it (so also after every
  // earlier advert: the restore always comes last).
  async function restoreName(d, cfg, step, original) {
    var s = d.session, clock = d.clock;
    step('restore', 'active');
    var r = null;
    try { r = await s.command('set name ' + original); } catch (e) { r = null; }
    if (!r || !r.ok) { step('restore', 'failed'); return false; }
    var restoredAt = clock.now();
    d.store.clear(d.node.pubkey);
    step('restore', 'done');
    step('advert2', 'active');
    var due = restoredAt + cfg.advertGapMs;
    if (clock.now() < due) await sleep(clock, due - clock.now());
    var a = null;
    try { a = await s.command('advert'); } catch (e) { a = null; }
    step('advert2', a && (a.ok || a.acked) ? 'done' : 'failed');
    return true;
  }

  async function finish(d, step, result) {
    step('logout', 'active');
    try { await d.session.logout(); step('logout', 'done'); } catch (e) { step('logout', 'failed'); }
    return result;
  }

  // linkSteps runs from the code to the proof; st carries what the restore
  // needs (renamed: false | 'maybe' | true). Any return ends the steps; the
  // caller restores and logs out.
  async function linkSteps(d, cfg, step, cancelled, result, st) {
    var s = d.session, clock = d.clock, node = d.node;
    step('code', 'active');
    var issued;
    try { issued = await d.api.issue(node.pubkey); } catch (e) {
      step('code', 'failed');
      result.outcome = 'issue-error';
      result.message = issueText(e);
      return;
    }
    var mine = (issued.nodes || []).filter(function (n) { return n && n.pubkey === node.pubkey; })[0] || (issued.nodes || [])[0] || {};
    step('code', 'done', { code: issued.code });

    step('rename', 'active');
    var g = await s.command('get name');
    if (!g.ok || g.value == null) { step('rename', 'failed'); result.outcome = 'no-reply'; return; }
    var prior = d.store.get(node.pubkey);
    st.original = prior ? prior.originalName : g.value;
    if (!RC().nameAllowed(st.original) || !RC().nameAllowed(mine.suggestedName || '')) {
      step('rename', 'failed');
      result.outcome = 'name-chars';
      return;
    }
    if (cancelled()) { step('rename', 'failed'); result.outcome = 'cancelled'; return; }
    if (!prior) { d.store.save({ pubkey: node.pubkey, nodeName: node.name, originalName: st.original, role: node.role, at: clock.now() }); st.savedHere = true; }
    st.renamed = 'maybe';
    var r = await s.command('set name ' + mine.suggestedName);
    if (!r.ok) {
      step('rename', 'failed');
      if (r.reply != null) { st.renamed = false; result.outcome = 'rename-refused'; result.message = r.reply; }
      else result.outcome = 'no-reply';
      return;
    }
    st.renamed = true;
    step('rename', 'done');

    step('advert', 'active');
    var a = await s.command('advert');
    if (!a.ok && !a.acked) { step('advert', 'failed'); result.outcome = 'no-reply'; return; }
    step('advert', 'done');

    step('proof', 'active');
    var t0 = clock.now();
    var readvert = false;
    for (;;) {
      if (cancelled()) { result.outcome = 'cancelled'; break; }
      var status = null;
      try { status = await d.api.status(issued.requestId); } catch (e) { status = null; }
      var ns = nodeStatus(status, node.pubkey);
      if (ns === 'linked') { result.outcome = 'linked'; break; }
      if (ns === 'refused' || ns === 'expired' || ns === 'error') { result.outcome = ns; break; }
      var waited = clock.now() - t0;
      if (waited >= cfg.giveUpMs) { result.outcome = 'timeout'; break; }
      if (!readvert && waited >= cfg.readvertAfterMs) {
        readvert = true;
        await s.command('advert');
      }
      await sleep(clock, cfg.pollMs);
    }
    step('proof', result.outcome === 'linked' ? 'done' : 'failed');
  }

  async function runLink(d) {
    var cfg = Object.assign({}, SETTINGS, d.settings || {});
    var step = d.onStep || noop, warn = d.onWarn || noop;
    var cancelled = d.isCancelled || function () { return false; };
    var result = { outcome: '', restored: null, message: '' };
    try {
      var early = await loginAsAdmin(d, takePassword(d), step, warn);
      if (early) return early;
    } catch (e) {
      step('login', 'failed');
      return { outcome: 'error', restored: null, message: (e && e.message) || '' };
    }
    var st = { renamed: false, savedHere: false, original: null };
    try {
      await linkSteps(d, cfg, step, cancelled, result, st);
    } catch (e) {
      result.outcome = 'error';
      result.message = (e && e.message) || '';
    }
    if (st.renamed) result.restored = await restoreName(d, cfg, step, st.original);
    else if (st.savedHere) d.store.clear(d.node.pubkey);
    return finish(d, step, result);
  }

  // runRestore: the node still has a code in its name after a run that
  // could not finish; log in again and give it the stored name back.
  async function runRestore(d) {
    var cfg = Object.assign({}, SETTINGS, d.settings || {});
    var step = d.onStep || noop, warn = d.onWarn || noop;
    var rec = d.store.get(d.node.pubkey);
    // The session's text type follows d.node.role: it must be the node's
    // own, as recorded, or `set name` could become a post to a room.
    var target = rec && restoreTarget(rec);
    if (!target || target.role !== knownRole(d.node.role)) {
      takePassword(d);
      return rec ? { outcome: 'role-unknown', restored: null, original: rec.originalName } : { outcome: 'nothing', restored: null };
    }
    try {
      var early = await loginAsAdmin(d, takePassword(d), step, warn);
      if (early) return early;
    } catch (e) {
      step('login', 'failed');
      return { outcome: 'error', restored: false, message: (e && e.message) || '' };
    }
    var restored = await restoreName(d, cfg, step, rec.originalName);
    return finish(d, step, { outcome: restored ? 'restored' : 'no-reply', restored: restored });
  }

  // outcomeText: the result in the owner's words.
  function outcomeText(r) {
    var o = r && r.outcome;
    var t;
    switch (o) {
      case 'linked': t = 'Linked: MeshView heard the node’s advert with the code.'; break;
      case 'restored': t = 'Done.'; break;
      case 'no-answer': t = 'No answer from the node: wrong password, or the node is out of reach of your companion.'; break;
      case 'silent': t = 'Your companion did not answer. Reconnect it and try again.'; break;
      case 'not-contact': t = 'The node is not in your companion’s contacts. Let your companion hear one of its adverts (or add it in the MeshCore app), then try again.'; break;
      case 'fail': t = 'The node answered the login in a way this page does not understand. Use the steps by hand.'; break;
      case 'guest': t = 'Logged in as a guest: linking needs the node’s admin password.'; break;
      case 'issue-error': t = r.message || 'The code could not be issued.'; break;
      case 'name-chars': t = 'The node’s name has a character its CLI refuses ([ ] \\ : , ? *), so the name could not be set back afterwards. Nothing was changed: use the steps by hand.'; break;
      case 'rename-refused': t = 'The node refused the new name (' + (r.message || 'no reason') + '). Nothing was changed.'; break;
      case 'no-reply': t = 'The node stopped answering.'; break;
      case 'refused': t = 'MeshView did not link the node: it has the maximum number of owners, or too many new owners today.'; break;
      case 'expired': t = 'The code expired before MeshView heard the advert.'; break;
      case 'timeout': t = 'MeshView did not hear the advert within 3 minutes. Try again, or use the steps by hand.'; break;
      case 'cancelled': t = 'Cancelled.'; break;
      case 'role-unknown': t = 'This page does not know whether the node is a repeater or a room server, so it sent nothing: on a room server the command would be posted to the room. Give it its old name back by hand in the MeshCore app’s remote admin: run “set name ' + (r.original || '<its old name>') + '”, then “advert”.'; break;
      default: t = 'The connection to your companion was lost' + (r && r.message ? ' (' + r.message + ')' : '') + '.';
    }
    if (r && r.restored === true) t += ' The node has its old name back.';
    if (r && r.restored === false) t += ' The node may still have the code in its name. Tap Done, then Restore name, or run “set name <its old name>” and then “advert” on it.';
    return t;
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
  function realClock() {
    return { now: function () { return Date.now(); },
      setTimeout: function (fn, ms) { return root.setTimeout(fn, ms); },
      clearTimeout: function (id) { root.clearTimeout(id); } };
  }
  function localStore() {
    var storage = null;
    try { storage = root.localStorage; } catch (e) { storage = null; }
    return createStore(storage || { getItem: function () { return null; }, setItem: noop, removeItem: noop });
  }

  var running = null; // the panel of the run in progress: kept across redraws
  var focusRestore = null; // the pubkey whose offer is scrolled into view on the next render

  // render adds the one-click section to host. d: { call, account,
  // myNodeKeys, refresh }. Nothing is shown without the transport module.
  function render(host, d) {
    var sup = support(root);
    if (!sup.module) return;
    if (running) { host.appendChild(running); return; }
    var sec = el('div', 'acct-oneclick');
    sec.setAttribute('data-testid', 'account-oneclick');
    sec.appendChild(el('h3', 'acct-h3', 'Link with Bluetooth or USB'));
    if (!sup.kinds.length) {
      sec.appendChild(el('p', 'acct-muted', 'One-click linking needs Chrome, Edge or Brave with Bluetooth or USB. Use the steps below.'));
      host.appendChild(sec);
      return;
    }
    var store = localStore();
    var focus = focusRestore;
    focusRestore = null;
    store.all().forEach(function (rec) {
      var box = restoreBanner(rec, store, d, sup.kinds);
      sec.appendChild(box);
      if (rec.pubkey === focus) showSoon(box);
    });
    var AL = root.AccountLinks;
    var cands = AL ? AL.linkable(d.account.myNodes, d.account.links, d.myNodeKeys) : [];
    if (!cands.length) {
      sec.appendChild(el('p', 'acct-muted', 'Add a repeater or room server to My nodes first, then link it here in one go.'));
      host.appendChild(sec);
      return;
    }
    sec.appendChild(el('p', 'acct-note', 'Your browser logs in to the node through your companion radio, puts the code in its name, sends an advert, and gives it its old name back once MeshView has heard it. Close the MeshCore app on your phone first: a companion talks to one app at a time.'));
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
    var pw = passwordField('acct-oneclick-pw', 'account-oneclick-password');
    form.appendChild(pw.label);
    form.appendChild(pw.input);
    form.appendChild(pw.note);
    form.appendChild(pw.warn);
    var conn = connectControls(form, sup.kinds, 'Link over ', 'account-oneclick-start-', 'btn btn-primary');
    sec.appendChild(form);
    onConnect(form, conn, sup.kinds, function (link) {
      var node = cands.filter(function (n) { return n.pubkey === pick.value; })[0];
      if (!node) return false;
      var password = pw.input.value;
      pw.input.value = '';
      pw.warn.hidden = true;
      start(sec, d, store, { pubkey: node.pubkey, name: node.name || '', role: String(node.role || '').toLowerCase() }, password, 'link', link);
      return true;
    });
    host.appendChild(sec);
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

  // onConnect: a tap on a transport button makes that link and connects it
  // inside the tap (the browser's picker needs the gesture), then hands it
  // to go(link). A closed picker shows nothing and leaves the form as it
  // was; another failure shows CompanionLink.errorText. go returns false
  // when it did not take the link.
  function onConnect(form, conn, kinds, go) {
    form.addEventListener('submit', function (e) {
      e.preventDefault();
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
      });
    });
  }

  function closeLink(link) {
    if (!link) return Promise.resolve();
    return Promise.resolve().then(function () { return link.close(); }).catch(noop);
  }

  // showSoon scrolls an offer into view once the redraw has put it on the
  // page: after Done it sits above the form, out of view on a phone.
  function showSoon(box) {
    root.setTimeout(function () {
      if (box.isConnected && typeof box.scrollIntoView === 'function') box.scrollIntoView({ block: 'center' });
    }, 0);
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
      var w = root.RemoteCli.passwordWarning(input.value);
      warn.textContent = w;
      warn.hidden = !w;
    });
    return { label: label, input: input, note: note, warn: warn };
  }

  function restoreBanner(rec, store, d, kinds) {
    var box = el('div', 'acct-oneclick-restore');
    box.setAttribute('data-testid', 'account-oneclick-restore');
    box.setAttribute('data-pubkey', rec.pubkey);
    box.appendChild(el('p', 'acct-owner-warn', (rec.nodeName || rec.pubkey.slice(0, 12)) + ' may still have the link code in its name. Give it its old name back: “' + rec.originalName + '”.'));
    var node = restoreTarget(rec);
    if (!node) {
      box.appendChild(el('p', 'acct-muted', outcomeText({ outcome: 'role-unknown', original: rec.originalName })));
      var forget = el('button', 'btn btn-secondary', 'I did it by hand');
      forget.type = 'button';
      forget.setAttribute('data-testid', 'account-oneclick-restore-forget');
      forget.addEventListener('click', function () { store.clear(rec.pubkey); d.refresh(); });
      box.appendChild(forget);
      return box;
    }
    var form = el('form', 'acct-oneclick-form');
    var pw = passwordField('acct-oneclick-rpw-' + rec.pubkey.slice(0, 12), 'account-oneclick-restore-password');
    form.appendChild(pw.label);
    form.appendChild(pw.input);
    form.appendChild(pw.warn);
    var conn = connectControls(form, kinds, 'Restore name over ', 'account-oneclick-restore-start-', 'btn btn-secondary');
    box.appendChild(form);
    onConnect(form, conn, kinds, function (link) {
      if (!box.parentNode) return false;
      var password = pw.input.value;
      pw.input.value = '';
      start(box.parentNode, d, store, node, password, 'restore', link);
      return true;
    });
    return box;
  }

  // start runs the flow with the progress list on a connected link.
  function start(sec, d, store, node, password, mode, link) {
    sec.textContent = '';
    running = sec;
    sec.appendChild(el('h3', 'acct-h3', mode === 'restore' ? 'Restoring the name of ' + (node.name || 'the node') : 'Linking ' + (node.name || 'the node')));
    var steps = el('ol', 'acct-oneclick-steps');
    steps.setAttribute('data-testid', 'account-oneclick-steps');
    steps.setAttribute('aria-live', 'polite');
    var rows = {};
    STEPS.forEach(function (s) {
      if (mode === 'restore' && ['code', 'rename', 'advert', 'proof'].indexOf(s[0]) >= 0) return;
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
    var msgs = el('div', 'acct-oneclick-messages');
    msgs.setAttribute('data-testid', 'account-oneclick-messages');
    msgs.hidden = true;
    msgs.appendChild(el('h4', 'acct-h3', 'Messages your companion received meanwhile'));
    msgs.appendChild(el('p', 'acct-muted', 'This page took them from your companion’s queue, so the MeshCore app will not show them. They are shown only here and sent nowhere.'));
    var msgList = el('ul', 'acct-oneclick-msglist');
    msgs.appendChild(msgList);
    sec.appendChild(msgs);
    var actions = el('div', 'acct-actions');
    var cancel = el('button', 'btn btn-secondary', 'Cancel');
    cancel.type = 'button';
    cancel.setAttribute('data-testid', 'account-oneclick-cancel');
    var cancelled = false;
    cancel.addEventListener('click', function () {
      cancelled = true;
      cancel.disabled = true;
      setStatus(line, 'Cancelling: the node gets its old name back first…', 'info');
    });
    actions.appendChild(cancel);
    sec.appendChild(actions);

    var STATE_TEXT = { active: 'Working…', done: 'Done', failed: 'Failed' };
    function onStep(id, state) {
      var r = rows[id];
      if (!r) return;
      r.li.setAttribute('data-state', state);
      r.chip.textContent = STATE_TEXT[state] || '';
      r.chip.setAttribute('data-kind', state === 'done' ? 'success' : state === 'failed' ? 'error' : 'info');
    }
    function onWarn(kind) {
      var p = el('p', 'acct-owner-warn');
      if (kind === 'default-password') {
        p.setAttribute('data-testid', 'account-oneclick-default-pw');
        p.appendChild(el('span', null, 'This node still uses the factory admin password “password”. Anyone in radio range can take control of it. Change it now: in the MeshCore app’s remote admin, run password <new> (not set password).'));
        var a = el('a', 'acct-oneclick-guide', 'How to change the admin password (MeshCore CLI guide)');
        a.setAttribute('href', GUIDE_URL);
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener');
        p.appendChild(a);
      } else {
        p.setAttribute('data-testid', 'account-oneclick-long-pw');
        p.textContent = 'Only the first 15 bytes of the password were sent: a MeshCore limit.';
      }
      warnBox.appendChild(p);
    }
    function onMessage(m) {
      if (msgList.children.length >= MAX_MESSAGES) msgList.removeChild(msgList.firstChild);
      var li = el('li', 'acct-oneclick-msg', (m.kind === 'channel' ? 'Channel ' + m.channel : 'From ' + String(m.prefix || '').slice(0, 8)) + ': ' + m.text);
      li.setAttribute('data-testid', 'account-oneclick-message');
      msgList.appendChild(li);
      msgs.hidden = false;
    }
    function done(result, kind) {
      running = null;
      cancel.remove();
      setStatus(line, resultText(root, result, link && link.kind), kind);
      var close = el('button', 'btn btn-secondary', 'Done');
      close.type = 'button';
      close.setAttribute('data-testid', 'account-oneclick-done');
      close.addEventListener('click', function () {
        if (result.restored === false) focusRestore = node.pubkey;
        d.refresh();
      });
      actions.appendChild(close);
    }

    setStatus(line, 'Working: keep this page open.', 'info');
    Promise.resolve().then(function () {
      var session = root.RemoteCli.createSession({ transport: link, pubkey: node.pubkey, role: node.role, onMessage: onMessage });
      var deps = {
        session: session,
        api: {
          issue: function (pk) { return d.call('POST', '/account/links', { pubkeys: [pk] }); },
          status: function (id) { return d.call('GET', '/account/links/requests/' + encodeURIComponent(id)); }
        },
        store: store, clock: realClock(), node: node, password: password,
        onStep: onStep, onWarn: onWarn, isCancelled: function () { return cancelled; }
      };
      password = null;
      return (mode === 'restore' ? runRestore(deps) : runLink(deps)).then(function (result) {
        session.dispose();
        return closeLink(link).then(function () {
          var ok = result.outcome === 'linked' || result.outcome === 'restored';
          done(result, ok && result.restored !== false ? 'success' : result.restored === false ? 'warn' : 'error');
        });
      });
    }).catch(function (err) {
      password = null;
      closeLink(link);
      done({ outcome: 'error', restored: null, message: (err && err.message) || '' }, 'error');
    });
  }

  root.AccountOneClick = {
    SETTINGS: SETTINGS,
    STORE_KEY: STORE_KEY,
    createStore: createStore,
    restoreTarget: restoreTarget,
    runLink: runLink,
    runRestore: runRestore,
    outcomeText: outcomeText,
    resultText: resultText,
    nodeStatus: nodeStatus,
    support: support,
    linkModule: linkModule,
    openLink: openLink,
    connectText: connectText,
    render: render
  };
})(typeof window !== 'undefined' ? window : this);
