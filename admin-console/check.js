/* check.js — the admin console's access check screen
 * (docs/specs/gateway-downlink.md §11 step 2).
 *
 * Under the key of the chosen node, once it exists: the observers that can
 * reach the node (gateway observers that offer downlink and heard the node's
 * own transmission, never the node itself), a "Check access" button, what
 * the check is doing, and its outcome. A check (session.js) sends a PATH, a
 * blank login (not for an enrolled key) and the access-list
 * request (with no answer, a PATH and the request again), so the
 * node's answers come back on CoreScope's live feed, which is open only
 * while a check runs.
 *
 * The outcome:
 *   - not admin, or no login answer: "Not admin, or not heard";
 *   - a login answer whose clock is behind the last one taken: not taken,
 *     and how to set the node's clock;
 *   - a send CoreScope refused (too many commands from the account): not
 *     sent, and when the account can send a whole check again;
 *   - no list: why it may be missing (24 entries or more), and that it was
 *     asked for twice when it was; without a login, also that the key may
 *     no longer be admin, and the next check logs in;
 *   - the list: every entry with its role and who explains it, the new admin
 *     entries and the flagged ones marked, whether the key counts as
 *     enrolled, and whether the account's records were updated.
 *
 * After a check that read the list, the command box (cli.js) shows under it.
 * For a key enrolled in this browser it shows as soon as the node's
 * observers are known, with no check: its first command sends a
 * PATH first. A check with such a key reads the list without a login; when
 * no list comes, the next check on the page is a full one. Each entry the
 * console can remove has a button that opens the
 * removal's confirmation (remove.js); a removal's new list is drawn here as
 * a check's is. A check, a command and a removal never run at once on the
 * page. When one of them, or a move, ends, the gateway's observers are read
 * again, so the pickers show each observer's airtime as it is now.
 *
 * Everything is set as text: the console's CSP requires Trusted Types.
 * IIFE attaching window.MVCheck; module.exports under Node.
 */
(function () {
  'use strict';

  var ROLE_TEXT = ['guest', 'read-only', 'read-write', 'admin'];
  var WHO_TEXT = {
    own: 'your admin key',
    telemetry: 'MeshView\'s telemetry key',
    companion: 'your companion',
    unknown: 'no key you know',
  };

  function own(map, k, fallback) { return Object.prototype.hasOwnProperty.call(map, k) ? map[k] : fallback; }

  function roleText(perms) { return ROLE_TEXT[perms & 3]; }

  // One entry of the list, as its parts {kind, text}: the prefix, the role,
  // who explains it, and in a matched list whether it is new and why it is
  // marked (each a chip or a line of its own). matched is false when
  // CoreScope could not match the list: then only this key is named and
  // nothing is marked. first: the account had no earlier list of the node,
  // so nothing is new since one.
  function rowParts(r, reportText, matched, first) {
    var parts = [{ kind: 'prefix', text: r.prefix }, { kind: 'role', text: roleText(r.perms) }];
    if (!matched) {
      parts.push({ kind: 'who', text: r.who === 'own' ? WHO_TEXT.own : 'not matched' });
      return parts;
    }
    parts.push({ kind: 'who', text: r.who === 'reported'
      ? 'reported by another admin passkey of this account (' + reportText(r.status) + '), not checked here'
      : own(WHO_TEXT, r.who, WHO_TEXT.unknown) });
    if (r.isNew) parts.push({ kind: 'new', text: first ? 'new: no earlier list' : 'new since the last list' });
    if (r.flag) {
      parts.push({ kind: 'flag', text: r.backAfterRemoval ? 'Check this: it was reported removed, and it is back'
        : 'Check this: no key you know explains this admin entry' });
    }
    return parts;
  }

  // The entry as one line.
  function rowText(r, reportText, matched, first) {
    return rowParts(r, reportText, matched, first).map(function (p) { return p.text; }).join(' · ');
  }

  // The line above the list: the observer a removal goes through,
  // which is the command line's, chosen on Terminal.
  function viaText(label) {
    return label ? 'Removals go through ' + label + ', the observer for commands.'
      : 'No observer passes CLI replies on, so a removal cannot be sent now.';
  }

  var NOT_HEARD = 'Not admin, or not heard. ';
  // The firmware ignores a login whose timestamp is not after the last one
  // it took from the key (MyMesh.cpp, the replay check). With one admin
  // passkey on several devices, a device whose clock is behind another's
  // can hit that. The console in turn takes only an answer whose
  // clock is later than the last one it took (MeshSession's matches), which
  // a node that restarted without a battery-backed clock fails.
  var REPLAY_HINT = 'The node also ignores a login whose time is not later than the last one it took from this key, for ' +
    'example after a device whose clock is ahead used the same admin passkey. And a node without a battery-backed clock that ' +
    'restarted answers with a clock behind the last answer taken here, which the console does not take. Check the clocks and ' +
    'try again in a moment.';
  // A login answer came that only its clock kept out (session.js
  // clockBehind). An old answer sent again reads the same, so
  // nothing here says the key is admin.
  var CLOCK_BEHIND = 'No login answer taken: one came, but its clock is behind the clock of the last answer this browser took ' +
    'from this node. A node without a battery-backed clock that restarted does this. Set the node\'s clock (for example ' +
    'time <epoch> over USB, or a clock sync from your own client), then check again.';
  var CLOCK_BEHIND_NOTE = 'The console cannot tell such an answer from an old answer sent again, so it never takes one. It says ' +
    'nothing about this key\'s access.';
  // A key enrolled here that the node logged in without admin is pending
  // again, here and on the account (session.js notAdmin). A key
  // pending here that the account still had as enrolled is reported pending
  // again, with no step back to say: only a failed report is said.
  var STEPPED_BACK = 'This key no longer counts as enrolled, so its command box stays closed until a check finds it admin again.';
  var STEP_BACK_NOT_RECORDED = 'Could not record that on your account. It is kept in this browser.';
  var RUN_SETPERM = 'Check that the setperm command ran on the node, then check again, or try another observer.';
  var AFTER_REMOVAL = 'Once the removal command ran, that is what this key gets. Your own client\'s access list confirms the removal.';
  // An enrolled key asks for the list without logging in, so no
  // list says less than after a login.
  var LIST_ONLY_MISS = 'This key is enrolled, so the check asked for the list without logging in: the node did not hear it, ' +
    'its answer was lost, or this key is no longer admin. Check again: the next check also logs in, which tells them apart.';
  var NOT_YOURS = ' list has a new admin entry that is not this key, MeshView\'s telemetry key or your companion.';
  // The account's first list of the node blocks on every admin entry no key
  // explains, the owner's other admin clients too (§11 step 1): say why, and
  // that the next check counts the key.
  var FIRST_LIST = 'Not counted as enrolled yet: this is the first access list your account has read from this node, so every admin ' +
    'entry that is not this key, MeshView\'s telemetry key or your companion counts as new. Check the marked entries, and remove any ' +
    'that is not one of your own admin clients. Then check again: the next check compares with this list and counts this key.';

  // The most packets one check sends (session.js): the PATH, the login and
  // the access-list request, then a PATH and the request again when no list
  // came. A check after a refusal for too many commands may need
  // all five.
  var CHECK_PACKETS = 5;
  var TOO_MANY = 'your account has sent too many commands for now';
  // A 429 by the instance's limit: everyone's sending together.
  var TOO_MANY_HERE = 'MeshView is sending too many commands for now';
  // A refused send by the check's step: how the line starts, and what
  // CoreScope did not send.
  var NOT_SENT = {
    path: ['Not sent: ', 'sent nothing'],
    login: ['Not finished: the PATH went out, but ', 'did not send the login'],
    list: ['Not finished: the node logged this key in as admin, but ', 'did not send the access-list request'],
  };
  // The list request of a check without a login (an enrolled key).
  var NOT_SENT_LIST_ONLY = ['Not finished: the PATH went out, but ', 'did not send the access-list request'];

  // How long a new check waits after a refusal for too many commands:
  // the Retry-After (seconds, for one send) and the account's interval for
  // each other packet. sendEveryMs: the account's limit as one send per
  // that many ms; null when not known, and then so is the wait.
  function checkWaitMs(retryAfter, sendEveryMs) {
    if (!(typeof sendEveryMs === 'number' && sendEveryMs > 0)) return null;
    var first = typeof retryAfter === 'number' && retryAfter > 0 ? retryAfter * 1000 : sendEveryMs;
    return first + (CHECK_PACKETS - 1) * sendEveryMs;
  }

  // The wait after a refusal for too many commands. The instance's limit
  // (window 'instance': everyone's sending together) gives
  // only its Retry-After, as the account's interval says nothing of it;
  // the account's own limits give checkWaitMs.
  function refusalWaitMs(out, sendEveryMs) {
    if (out.window !== 'instance') return checkWaitMs(out.retryAfter, sendEveryMs);
    return typeof out.retryAfter === 'number' && out.retryAfter > 0 ? out.retryAfter * 1000 : null;
  }

  function waitText(ms) {
    if (ms == null) return 'try again in a few minutes';
    var s = Math.ceil(ms / 1000);
    return 'try again in about ' + (s < 90 ? s + ' s' : Math.ceil(s / 60) + ' min');
  }

  // A send CoreScope refused: nothing of it went on air, so neither the
  // setperm nor the clocks are to blame. waitMs, when set, is the wait
  // left (a check held back); else it comes from the refusal.
  function notSentText(out, sendEveryMs) {
    var s = out.step === 'list' && out.short ? NOT_SENT_LIST_ONLY : own(NOT_SENT, out.step, NOT_SENT.path);
    if (out.status === 'http_429') {
      var wait = typeof out.waitMs === 'number' ? out.waitMs : refusalWaitMs(out, sendEveryMs);
      if (out.window === 'instance') {
        var w = waitText(wait);
        return s[0] + TOO_MANY_HERE + ', so CoreScope ' + s[1] + '. ' + w.charAt(0).toUpperCase() + w.slice(1) + '.';
      }
      return s[0] + TOO_MANY + ', so CoreScope ' + s[1] + '. A check sends up to ' + CHECK_PACKETS + ' packets: ' + waitText(wait) + '.';
    }
    var why = String(out.text || 'CoreScope refused it.');
    return s === NOT_SENT.path ? s[0] + why : s[0] + 'CoreScope ' + s[1] + ': ' + why;
  }

  // How a no_list goes on after "sent no access list". The engine asks for
  // the list again once when its request went on air and got no answer, so
  // a no_list whose last request still went on air ('sent' or 'unknown')
  // was asked for twice.
  function askedTwice(out) {
    return out.status === 'sent' || out.status === 'unknown' ? ', though the console asked for it twice: ' : ': ';
  }

  // The outcome's main line and any notes under it, from MVSession's check.
  // status is this key's own (key store) status: after a removal request,
  // no admin is what the removal should bring. sendEveryMs as checkWaitMs.
  function outcomeText(out, status, sendEveryMs) {
    var then = status === 'removal_requested' ? AFTER_REMOVAL : RUN_SETPERM;
    switch (out.outcome) {
      case 'not_sent':
        return { text: notSentText(out, sendEveryMs), notes: [] };
      case 'busy':
        return { text: 'Another tab of this browser is checking this node with this key. Try again when it is done.', notes: [] };
      case 'locked':
        return { text: 'The keys locked during the check. Unlock them and check again.', notes: [] };
      case 'not_admin':
        return { text: NOT_HEARD + 'The node logged this key in without admin. ' + then,
          notes: (out.steppedBack ? [STEPPED_BACK] : []).concat(out.report === 'failed' ? [STEP_BACK_NOT_RECORDED] : []) };
      case 'no_login':
        if (out.clockBehind === true) return { text: CLOCK_BEHIND, notes: [CLOCK_BEHIND_NOTE] };
        // The replay hint only where a replay can be: the node has taken a
        // login from this key before. A first enrolment's silence is the
        // setperm not run, or not heard.
        return { text: NOT_HEARD + 'No login answer came: ' + String(out.text || '') + ' ' + then, notes: out.knownKey ? [REPLAY_HINT] : [] };
      case 'no_list':
        if (out.short) {
          return { text: 'No access list came' + askedTwice(out) + String(out.text || '') + ' ' + LIST_ONLY_MISS +
            ' A node whose list has 24 entries or more cannot send it in one packet.', notes: [] };
        }
        return { text: 'The node logged this key in as admin but sent no access list' + askedTwice(out) + String(out.text || '') +
          ' A node whose list has 24 entries or more cannot send it in one packet.', notes: [] };
      case 'error':
        return { text: 'The check stopped: ' + String(out.text || 'something went wrong.'), notes: [] };
      case 'list':
        return listText(out);
      default:
        return { text: 'The check stopped: something went wrong.', notes: [] };
    }
  }

  function listText(out) {
    var flagged = out.rows.some(function (r) { return r.flag; });
    var text;
    if (out.blocked) {
      text = !out.enrolled && out.firstList === true ? FIRST_LIST
        : (out.enrolled ? 'This key is enrolled, but the' : 'Not counted as enrolled: the') + NOT_YOURS + ' Check the marked entries.';
    } else {
      text = (out.enrolledNow ? 'Enrolled: ' : 'Still enrolled: ') + 'the node\'s access list shows this key as admin.' +
        (flagged ? ' Check the marked entries.' : '');
    }
    var notes = [];
    if (out.coOwners) notes.push('Another account also owns this node. Its admin keys show here as keys you do not know.');
    if (out.reports.status === 'failed') notes.push('Could not record the enrolment on your account. It is kept in this browser.');
    if (out.reports.list === 'failed') notes.push('Could not record this list on your account.');
    return { text: text, notes: notes };
  }

  // How the outcome reads at a glance: 'ok' (the list shows the key and
  // nothing to check), 'check' (a list with a marked entry or a block), 'no'.
  function verdict(out) {
    if (out.outcome !== 'list') return 'no';
    return out.blocked || out.rows.some(function (r) { return r.flag; }) ? 'check' : 'ok';
  }

  // The observers to offer for node: MeshSession.candidates, those that
  // heard it directly, then the routes through a repeater in
  // between, without the node itself (a radio does not hear its own
  // transmissions).
  function observersFor(MS, gwObservers, directObservers, routes, node) {
    return MS.candidates(gwObservers, directObservers, routes).filter(function (c) { return c.id.toLowerCase() !== node; });
  }

  // mount wires the check screen. deps: {api(method, path, body), feed
  // {acquire(), release(), listen(fn)}, MS (MeshSession), createSession
  // (MVSession.create), session {tryLock, now, sleep, setTimer, clearTimer,
  // random}, reportText(status), onSignedOut(), onEnrolled(node),
  // onRequested(node), onPending(node) (the key stepped back),
  // onLocked(), makeCli({onRunning, onSignedOut,
  // onLocked}) → the command box (cli.js mount), optional,
  // makeRemove({observer, onRunning, onList, onRequested, onSignedOut,
  // onLocked}) → the removal (remove.js mount), optional, makeMove({observer,
  // spacingMs, onRunning, onSignedOut, onLocked}) → the move (move.js mount),
  // optional, sendEveryMs (the account's send limit as one send per that many
  // ms, or null; as checkWaitMs), onMarked(n) (told how many entries of the
  // list are marked, 0 when none is shown, for the tab's count) or none,
  // onPickObserver() (opens the command line's observer picker) or
  // none, OwnRoutePicker (own-route-picker.js: the owner's own
  // route as the picker's last choice) or none}. Returns {show(handle, node,
  // status), hide(), move(a) or null}.
  function mount(win, deps) {
    var doc = win.document;
    // holdUntil: after a refusal for too many commands, the time (ms) the
    // account can send a whole check again, for every node on the page;
    // holdWindow: the limit that refused, as the server named it.
    var st = { node: '', handle: null, status: '', gen: 0, cands: [], spacingMs: 0, running: false, cliRunning: false,
      removeRunning: false, moveRunning: false, holdUntil: 0, holdWindow: null, fullNext: false, offers: 0, direct: null, routes: null, reads: 0,
      gw: [], own: null, noOwn: null };
    function $(id) { return doc.getElementById(id); }
    function show(id, on) { var e = $(id); if (e) e.hidden = !on; }
    function text(id, t) { var e = $(id); if (e) e.textContent = t; }
    function setState(s) { var e = $('console-access'); if (e) e.setAttribute('data-state', s); }

    function clearResult() {
      text('console-access-result', '');
      show('console-access-result', false);
      var notes = $('console-access-notes');
      notes.replaceChildren();
      show('console-access-notes', false);
      var rows = $('console-access-rows');
      rows.replaceChildren();
      show('console-access-rows', false);
      text('console-access-progress', '');
      st.offers = 0;
      renderVia();
      marked(0);
    }

    function marked(n) { if (typeof deps.onMarked === 'function') deps.onMarked(n); }

    // renderVia: the line above a list that offers removals, naming the
    // command line's observer, with a way to its picker on Terminal, and
    // the airtime warning for that observer: a removal is sent through it,
    // and the command line's own warning is not on Access.
    function renderVia() {
      var on = st.offers > 0;
      show('console-access-via', on);
      var c = cli ? cli.observer() : null;
      text('console-access-via-text', viaText(c ? deps.MS.observerLabel(c) : ''));
      show('console-access-via-go', !!c && typeof deps.onPickObserver === 'function');
      var hint = on ? deps.MS.airtimeHint(c) : '';
      text('console-access-via-hint', hint);
      show('console-access-via-hint', hint !== '');
    }

    function signedOut() {
      hide();
      deps.onSignedOut();
    }

    function busy() { return st.running || st.cliRunning || st.removeRunning || st.moveRunning; }

    // The buttons wait for observers, and for a check, a command or a
    // removal to end.
    function renderGo() {
      $('console-access-go').disabled = !chosen() || busy();
      if (st.own) st.own.setDisabled(busy());
      // Each entry's "Remove…" button, the entry's second child.
      var lis = $('console-access-rows').children;
      for (var i = 0; i < lis.length; i++) {
        if (lis[i].children[1]) lis[i].children[1].disabled = busy();
      }
      if (mover) mover.hold(st.running || st.cliRunning || st.removeRunning);
    }

    var cli = typeof deps.makeCli === 'function' ? deps.makeCli({
      onRunning: function (running) {
        st.cliRunning = running;
        if (remover) remover.hold(running);
        renderGo();
        if (!running) sent();
      },
      onSignedOut: signedOut,
      onLocked: function () { deps.onLocked(); },
    }) : null;

    var remover = typeof deps.makeRemove === 'function' ? deps.makeRemove({
      observer: function () { return cli ? cli.observer() : null; },
      onRunning: function (running) {
        st.removeRunning = running;
        if (cli) cli.hold(running);
        renderGo();
        if (!running) sent();
      },
      onList: onList,
      onRequested: function (node) {
        if (node !== st.node) return;
        st.status = 'removal_requested';
        deps.onRequested(node);
      },
      onSignedOut: signedOut,
      onLocked: function () { deps.onLocked(); },
    }) : null;

    // Moving the node's admin to another admin passkey (move.js),
    // through this screen's observer. Nothing else runs meanwhile.
    var mover = typeof deps.makeMove === 'function' ? deps.makeMove({
      observer: chosen,
      spacingMs: function () { return st.spacingMs; },
      onRunning: function (running) {
        st.moveRunning = running;
        if (cli) cli.hold(running);
        if (remover) remover.hold(running);
        renderGo();
        if (!running) sent();
      },
      onSignedOut: signedOut,
      onLocked: function () { deps.onLocked(); },
    }) : null;

    // The owner's own route: "Own route…" is the picker's
    // last choice when the page has the picker of own routes. Picked, that
    // picker shows under it, loading GET /api/gateway/hops/{node} once for
    // the node; its route is a candidate (MeshSession.ownCandidate) while
    // the server would take it and its observer is usable in the gateway's
    // list now, for the check, the move and the command box.
    function ownOffered() { return !!(deps.OwnRoutePicker && typeof deps.OwnRoutePicker.create === 'function'); }
    function isOwn() { return $('console-access-observer').value === deps.MS.OWN_KEY; }
    function ownCand() {
      var s = st.own && st.own.selection();
      if (!s || !s.observer || !s.usable || !s.usable.ok) return null;
      var up = String(s.observer).toUpperCase();
      var o = st.gw.filter(function (x) { return x && typeof x.id === 'string' && x.id.toUpperCase() === up; })[0];
      return deps.MS.ownCandidate(o, s.chain);
    }
    // The command box's observers: the check's, then the own route when it
    // has one (cli.js keeps those that pass CLI replies on).
    function cliCands() {
      var c = ownCand();
      return c ? st.cands.concat([c]) : st.cands;
    }
    function ownPicker() {
      if (!st.own) {
        var node = st.node, gen = st.gen;
        st.own = deps.OwnRoutePicker.create({
          doc: doc,
          load: function () {
            return deps.api('GET', '/api/gateway/hops/' + node).then(function (r) {
              if (r.status === 401 && gen === st.gen) signedOut();
              return { status: r.status, body: r.data };
            });
          },
          onChange: function () {
            if (gen !== st.gen) return;
            renderGo();
            renderHint();
            if (cli) cli.refresh(cliCands(), st.spacingMs);
          },
        });
        if ($('console-access-own')) $('console-access-own').replaceChildren(st.own.el);
      }
      st.own.setDisabled(busy());
    }
    function observerPicked() {
      if (isOwn()) ownPicker();
      show('console-access-own', isOwn());
      renderGo();
      renderHint();
    }

    function option(value, label, disabled) {
      var o = doc.createElement('option');
      o.value = value;
      o.textContent = label;
      if (disabled) o.disabled = true;
      return o;
    }

    // renderObservers draws the picker; the observer chosen stays while it
    // is offered (the observers read again), else the first. With
    // the own route offered and no route, the picker says so and holds the
    // own route, not opened by itself.
    function renderObservers() {
      var sel = $('console-access-observer');
      var keep = sel.value;
      var opts = st.cands.map(function (c) { return option(deps.MS.candidateKey(c), deps.MS.observerLabel(c)); });
      // An own route starts at one of the account's own observers: with
      // none listed (st.noOwn), none is offered, nor before the list has
      // come (null).
      var own = ownOffered() && st.noOwn === '';
      if (own) {
        if (!st.cands.length) opts.push(option('', 'No route offered', true));
        opts.push(option(deps.MS.OWN_KEY, 'Own route…'));
      }
      sel.replaceChildren.apply(sel, opts);
      var keys = st.cands.map(deps.MS.candidateKey);
      if (own) keys.push(deps.MS.OWN_KEY);
      sel.value = keys.indexOf(keep) >= 0 ? keep : st.cands.length ? keys[0] : '';
      show('console-access-pick', st.cands.length > 0 || own);
      observerPicked();
    }

    function chosen() {
      if (isOwn()) return ownCand();
      var key = $('console-access-observer').value;
      return st.cands.filter(function (c) { return deps.MS.candidateKey(c) === key; })[0] || null;
    }

    function renderHint() {
      var hint = deps.MS.airtimeHint(chosen());
      text('console-access-hint', hint);
      show('console-access-hint', hint !== '');
    }

    async function loadObservers(gen) {
      text('console-access-none', 'Looking for observers that heard this repeater…');
      show('console-access-none', true);
      // The routes through a repeater in between are an
      // extra: a read that fails or is refused leaves the direct ones.
      var got = await Promise.all([
        deps.api('GET', '/api/gateway/observers'),
        deps.api('GET', '/api/console/nodes/' + st.node + '/direct-observers'),
        Promise.resolve().then(function () { return deps.api('GET', '/api/gateway/routes/' + st.node); })
          .catch(function () { return { status: 0, data: null }; }),
      ]);
      if (gen !== st.gen) return;
      if (got[0].status === 401 || got[1].status === 401) { signedOut(); return; }
      var gw = got[0], direct = got[1];
      if (gw.status !== 200 || !gw.data || direct.status !== 200 || !direct.data) {
        text('console-access-none', gw.status === 404
          ? 'Sending to repeaters is not turned on in this CoreScope.'
          : 'Could not read the observers. Reload the page to try again.');
        st.cands = [];
        st.noOwn = '';
        renderObservers();
        return;
      }
      st.direct = direct.data.observers;
      st.routes = got[2].status === 200 && got[2].data && Array.isArray(got[2].data.routes) ? got[2].data.routes : [];
      setObservers(gw.data);
      // An enrolled key needs no check before a command; its first
      // command sends a PATH first, so the node answers this key directly.
      if (cli && st.status === 'enrolled' && !st.running && st.cands.length > 0) {
        var c = chosen();
        cli.show(st.handle, st.node, cliCands(), st.spacingMs, c ? deps.MS.candidateKey(c) : undefined, true);
      }
    }

    // setObservers draws the observers from the gateway's list (gw, the
    // answer's data), those that heard the node (st.direct) and the routes
    // through a repeater in between (st.routes), both as read when the node
    // was picked.
    function setObservers(gw) {
      st.gw = Array.isArray(gw.observers) ? gw.observers : [];
      st.cands = observersFor(deps.MS, gw.observers, st.direct, st.routes, st.node);
      st.spacingMs = Math.max(0, Number(gw.spacing_ms) || 0);
      var noOwn = st.noOwn = deps.MS.noOwnScout(gw);
      text('console-access-none', st.cands.length ? '' : noOwn
        ? (noOwn === 'quiet' ? deps.MS.OWN_SCOUT_QUIET
          : deps.MS.NO_OWN_SCOUT + ' To use one, link its node to your account on MeshView\u2019s Account page.')
        : ownOffered()
          ? 'No observer that can send heard this repeater lately, directly or through a repeater in between. You can still pick your own route.'
          : 'No observer that can send heard this repeater lately, directly or through a repeater in between, so the console cannot reach it.');
      show('console-access-none', st.cands.length === 0);
      renderObservers();
    }

    // refreshObservers reads the gateway's observers again when a check, a
    // command, a removal or a move ends: each result brings the
    // observer's airtime left to CoreScope, so the pickers, here and in the
    // command box, show it as it is now. Who heard the node stays as read
    // when the node was picked, and nothing is read before that. One small
    // read; a failed one keeps what is shown, and only the newest read is
    // drawn.
    async function refreshObservers() {
      if (!st.handle || !st.direct) return;
      var gen = st.gen, n = ++st.reads;
      var gw = await deps.api('GET', '/api/gateway/observers');
      if (gen !== st.gen || n !== st.reads) return;
      if (gw.status === 401) { signedOut(); return; }
      if (gw.status !== 200 || !gw.data || !Array.isArray(gw.data.observers)) return;
      setObservers(gw.data);
      if (cli) cli.refresh(cliCands(), st.spacingMs);
    }

    function sent() { refreshObservers().catch(function () {}); }

    // An entry of the list: its words, and in a matched list its removal
    // button when the console offers one.
    function rowItem(r, rows, matched, first) {
      var li = doc.createElement('li');
      var words = doc.createElement('div');
      words.className = 'console-access-entry';
      words.replaceChildren.apply(words, rowParts(r, deps.reportText, matched, first).map(function (p) {
        var part = doc.createElement('span');
        part.className = 'console-access-part console-access-' + p.kind + (p.kind === 'role' || p.kind === 'new' ? ' console-chip' : '');
        part.textContent = p.text;
        return part;
      }));
      var offer = matched && remover ? remover.offer(r, rows) : '';
      if (!offer) {
        li.replaceChildren(words);
        return li;
      }
      var b = doc.createElement('button');
      b.type = 'button';
      b.className = 'console-button console-access-remove';
      b.textContent = 'Remove…';
      b.setAttribute('aria-label', (offer === 'request' ? 'Request the removal of your admin key ' : 'Remove ') + r.prefix);
      b.setAttribute('data-testid', 'console-access-remove');
      b.setAttribute('data-offer', offer);
      b.addEventListener('click', function () {
        if (!busy() && st.handle) remover.ask(st.handle, st.node, r, rows, st.spacingMs);
      });
      li.replaceChildren(words, b);
      return li;
    }

    function renderOutcome(out) {
      var o = outcomeText(out, st.status, deps.sendEveryMs);
      var sec = $('console-access');
      sec.setAttribute('data-outcome', out.outcome);
      sec.setAttribute('data-verdict', verdict(out));
      text('console-access-result', o.text);
      show('console-access-result', true);
      var notes = o.notes.map(function (n) {
        var p = doc.createElement('p');
        p.textContent = n;
        return p;
      });
      var box = $('console-access-notes');
      box.replaceChildren.apply(box, notes);
      show('console-access-notes', notes.length > 0);
      var matched = out.outcome === 'list';
      var all = Array.isArray(out.rows) ? out.rows : [];
      var rows = all.map(function (r) {
        var li = rowItem(r, all, matched, out.firstList === true);
        li.setAttribute('data-who', matched ? r.who : (r.who === 'own' ? 'own' : 'unmatched'));
        li.setAttribute('data-flag', matched && r.flag ? 'yes' : 'no');
        li.setAttribute('data-new', matched && r.isNew ? 'yes' : 'no');
        return li;
      });
      var list = $('console-access-rows');
      list.replaceChildren.apply(list, rows);
      show('console-access-rows', rows.length > 0);
      // Only a removal goes through the observer: the request for this
      // key's own removal sends nothing from here (remove.js).
      st.offers = rows.filter(function (li) {
        var b = li.children[1];
        return !!b && b.getAttribute('data-offer') === 'remove';
      }).length;
      renderVia();
      marked(matched ? all.filter(function (r) { return r.flag; }).length : 0);
    }

    async function check() {
      var c = chosen();
      if (busy() || !st.handle || !c) return;
      var gen = st.gen, handle = st.handle, node = st.node;
      // Before the account can send a whole check again, nothing is sent:
      // the PATH would only use up what the next check needs.
      var held = st.holdUntil - deps.session.now();
      if (held > 0) {
        clearResult();
        setState('done');
        renderOutcome({ outcome: 'not_sent', step: 'path', status: 'http_429', waitMs: held, window: st.holdWindow });
        return;
      }
      st.running = true;
      renderGo();
      if (cli) cli.suspend();
      if (remover) remover.hide();
      clearResult();
      setState('running');
      var out;
      try {
        text('console-access-progress', 'Opening CoreScope\'s live feed…');
        await deps.feed.acquire();
      } catch (e) {
        out = { outcome: 'error', text: 'Could not open CoreScope\'s live feed, which brings the answers. Try again.' };
      }
      if (!out) {
        try {
          var s = deps.createSession(Object.assign({}, deps.session, {
            handle: handle, node: node, api: deps.api, listen: deps.feed.listen,
          }));
          out = await s.check(c, st.spacingMs, function (t) {
            if (gen === st.gen) text('console-access-progress', t);
          }, st.fullNext);
        } catch (e) {
          out = { outcome: 'error', text: 'something went wrong.' };
        } finally {
          deps.feed.release();
        }
      }
      // One check at a time on the page: the button comes back when it ends,
      // also when the screen moved on to another node meanwhile.
      st.running = false;
      renderGo();
      // The account's limit, and the instance's, hold for every node, so
      // also when the screen moved on meanwhile.
      if (out.outcome === 'not_sent' && out.status === 'http_429') {
        var wait = refusalWaitMs(out, deps.sendEveryMs);
        if (wait != null) {
          st.holdUntil = deps.session.now() + wait;
          st.holdWindow = out.window || null;
        }
      }
      if (gen !== st.gen) return;
      text('console-access-progress', '');
      setState('done');
      if (out.outcome === 'signed_out') { signedOut(); return; }
      if (out.outcome === 'locked') { deps.onLocked(); return; }
      renderOutcome(out);
      // A list read without a login that did not come: the next check logs
      // in, so it can tell "not admin" from "not heard".
      if (out.outcome === 'no_list' && out.short) st.fullNext = true;
      if (out.outcome === 'list') st.fullNext = false;
      // The key is admin: commands may follow, also when a new entry blocks
      // enrolment (that is about the list, not this key). The check's PATH
      // just went out. An enrolled key keeps its box after any other
      // outcome but not admin, with a PATH first (§11 step 2: after a
      // missing answer, the PATH again).
      if (out.outcome === 'list' && cli) cli.show(handle, node, cliCands(), st.spacingMs, deps.MS.candidateKey(c), false);
      else if (cli && st.status === 'enrolled' && out.outcome !== 'not_admin') cli.show(handle, node, cliCands(), st.spacingMs, deps.MS.candidateKey(c), true);
      if (out.outcome === 'list' && out.enrolledNow) enrolled(node);
      // Only a not_admin carries steppedBack (session.js notAdmin).
      if (out.steppedBack) steppedBack(node);
      sent();
    }

    function enrolled(node) {
      st.status = 'enrolled';
      deps.onEnrolled(node);
    }

    // The node logged a key enrolled here in without admin, so the session
    // set it back to pending: the box stays closed, and the key
    // screen follows.
    function steppedBack(node) {
      st.status = 'pending';
      deps.onPending(node);
    }

    // From the removal: the list read after it (drawn as a check's), or
    // null when none came, so the list shown is gone as out of date.
    function onList(out) {
      if (!out) {
        clearResult();
        text('console-access-result', 'Check access to read the node\'s list as it is now.');
        show('console-access-result', true);
        var sec = $('console-access');
        sec.removeAttribute('data-outcome');
        sec.removeAttribute('data-verdict');
        return;
      }
      renderOutcome(out);
      if (out.enrolledNow) enrolled(st.node);
    }

    $('console-access-go').addEventListener('click', function () {
      check().catch(function () {
        st.running = false;
        renderGo();
        text('console-access-progress', '');
        text('console-access-result', 'The check stopped: something went wrong.');
        show('console-access-result', true);
      });
    });
    $('console-access-observer').addEventListener('change', observerPicked);
    $('console-access-via-go').addEventListener('click', function () {
      if (typeof deps.onPickObserver === 'function') deps.onPickObserver();
    });
    if (cli && typeof cli.onObserver === 'function') cli.onObserver(renderVia);

    function hide() {
      st.gen++;
      st.handle = null;
      st.node = '';
      if (cli) cli.hide();
      if (remover) remover.hide();
      if (mover) mover.hide();
      show('console-access', false);
      marked(0);
    }

    // show draws the screen for node with this handle and this key's status;
    // again for the same pair it keeps what is shown and takes the status.
    function showFor(handle, node, status) {
      st.status = status || '';
      if (st.handle === handle && st.node === node) return;
      var gen = ++st.gen;
      st.handle = handle;
      st.node = node;
      st.cands = [];
      st.direct = null;
      st.routes = null;
      st.gw = [];
      st.noOwn = null;
      // The own route is the old node's: a new node starts without it
      // picked, so nothing is read for it unasked.
      st.own = null;
      if ($('console-access-own')) $('console-access-own').replaceChildren();
      show('console-access-own', false);
      if ($('console-access-observer').value === deps.MS.OWN_KEY) $('console-access-observer').value = '';
      st.fullNext = false;
      if (cli) cli.hide();
      if (remover) remover.hide();
      if (mover) mover.hide();
      clearResult();
      var sec = $('console-access');
      sec.removeAttribute('data-outcome');
      sec.removeAttribute('data-verdict');
      setState('idle');
      renderObservers();
      show('console-access', true);
      loadObservers(gen).catch(function () {
        if (gen !== st.gen) return;
        text('console-access-none', 'Could not read the observers. Reload the page to try again.');
        show('console-access-none', true);
      });
    }

    // move(a) opens move.js's panel (its open), unless something runs; null
    // without move.js.
    return {
      show: showFor, hide: hide,
      move: mover ? function (a) { if (!busy()) mover.open(a); } : null,
    };
  }

  var api = {
    roleText: roleText, rowParts: rowParts, rowText: rowText, viaText: viaText, outcomeText: outcomeText, verdict: verdict, observersFor: observersFor, mount: mount,
    checkWaitMs: checkWaitMs, refusalWaitMs: refusalWaitMs, CHECK_PACKETS: CHECK_PACKETS,
  };
  if (typeof window !== 'undefined') {
    window.MVCheck = api;
  } else if (typeof module !== 'undefined') {
    module.exports = api;
  }
})();
