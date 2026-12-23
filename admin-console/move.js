/* move.js — moving a node's admin to another admin passkey.
 *
 * The admin keys come from an admin passkey. To move a node to
 * another admin passkey (a new one after a device was lost or shared), the
 * node must take the new passkey's key and drop the old one. With both
 * unlocked, the console takes three steps through one observer:
 *   1. the old key sends "setperm <new key> 3", which the command box could
 *      send too, so nothing new is allowed here;
 *   2. the new key logs in and reads the access list, which must count it
 *      as enrolled (session.js check);
 *   3. the new key removes the old one and reads the list again
 *      (session.js remove).
 * The first step that fails stops the move and says where. The old key is
 * removed only once the node's own list shows the new key as admin, so
 * the node never ends up without a key the owner can use. A move counts as
 * a command for both passkeys (touch), so the old one does not lock from
 * idle time while the new key's steps run.
 *
 * Everything is set as text: the console's CSP requires Trusted Types.
 * IIFE attaching window.MVMove; module.exports under Node.
 */
(function () {
  'use strict';

  // At most: PATH + setperm; PATH + login + list request, and a PATH and the
  // request again when no list came; setperm + list request, and the same
  // two again.
  var PACKETS = 11;
  var CHOOSE_TEXT = 'Your admin key for this node then comes from another admin passkey, for example a new one after a ' +
    'device was lost or shared. Choose the admin passkey to move to.';
  var NO_OBSERVER = 'No observer that can send heard this repeater lately, directly or through a repeater in between, so the console cannot move its admin.';
  var SAME_TEXT = 'That is the admin passkey you are moving from. Choose another one.';
  var OBSERVER_CHANGED = 'The observer changed. Check the one named here, then press Move again.';
  var MADE_TEXT = 'The admin passkey is made. Tap "Use another admin passkey" to choose it.';
  var FAILED = 'Something went wrong. Try again.';
  var BUSY_TEXT = 'another tab of this browser is talking to this node.';
  var KEPT = ' Your current admin key was not removed.';

  function prefixOf(keyHex) { return String(keyHex).slice(0, 12); }

  // The confirmation: { text, steps }. from and to are the two keys'
  // fingerprints, waitMs the wait before the list is read again.
  function askText(from, to, newKey, waitMs) {
    return {
      text: 'Move this node\'s admin from key ' + from + ' to key ' + to + '? The console takes three steps, up to ' + PACKETS +
        ' packets on air. If one fails, the move stops there.',
      steps: [
        'Your current admin key adds the new key as admin: "setperm ' + newKey + ' 3".',
        'The new key logs in and reads the access list, which must show it as admin.',
        // By its full key when CoreScope knows it, as remove.js does.
        'The new key removes your current key from the access list, waits ' + Math.round(waitMs / 1000) + ' s for the node to ' +
          'save its list, and reads the list again.',
      ],
    };
  }

  // run moves a.node's admin from a.from to a.to (key store handles). a:
  // { from, to, node, observer (the check's MeshSession candidate, with its
  // route through a repeater in between when it has one; or an
  // id), spacingMs, progress(step, text) }.
  // session(handle) is a session.js session for the node; cliResult is
  // MVCli.resultFor. Resolves one of:
  //   { outcome: 'same' }  both give the node the same key; nothing sent
  //   { outcome: 'moved', noReply, removal, oldReport }  removal: session.js
  //       remove's removal, or null when the list no longer had the old
  //       key; then oldReport is the report of the old key removed
  //       ('queued' or 'failed'), else null
  //   { outcome: 'stopped', step: 1, text }  nothing changed on the node
  //   { outcome: 'stopped', step, failed: true }  a step threw; step is
  //       how far the move got (1 to 3)
  //   { outcome: 'stopped', step: 2, out, noReply }  out: check's
  //   { outcome: 'stopped', step: 3, out }  out: remove's
  //   { outcome: 'signed_out' } | { outcome: 'locked' }
  async function run(a, session, cliResult) {
    var to = await a.to.ensureKey(a.node);
    var from = await a.from.ensureKey(a.node);
    if (to.pubKey === from.pubKey) return { outcome: 'same' };
    var reached = 1;
    try {
      return await steps(a, session, cliResult, to, from, function (n) { reached = n; });
    } catch (e) {
      if (e && e.code === 'locked') throw e;
      return { outcome: 'stopped', step: reached, failed: true };
    }
  }

  // The three steps; at(n) as each one starts.
  async function steps(a, session, cliResult, to, from, at) {
    // The old key's passkey: a command for it too while the new key works.
    function touch() { try { a.from.touch(); } catch (e) { /* locked: the new key's next step says so */ } }
    // The new key's passkey while the old key's step 1 runs: its own
    // commands start only in step 2, and its last one can be old.
    function touchNew() { try { a.to.touch(); } catch (e) { /* locked: step 2 says so */ } }
    touchNew();
    var add = await session(a.from).command(a.observer, 'setperm ' + to.pubKey + ' 3', a.spacingMs,
      function (t) { touchNew(); a.progress(1, t); }, true);
    var r = cliResult(add);
    if (r.to === 'signed_out' || r.to === 'locked') return { outcome: r.to };
    if (r.to === 'error') return { outcome: 'stopped', step: 1, text: r.text };
    if (r.kind === 'reply' && String(add.text).trim() !== 'OK') {
      return { outcome: 'stopped', step: 1, text: 'The node did not take the new key. It answered: ' + String(add.text) };
    }
    // No reply: the setperm may have run anyway, and the new key's own
    // check says whether it did.
    var noReply = r.kind === 'no_reply';

    // Step 2 is a full check: it logs in also when this device still has
    // the new key as enrolled from before, so the node's own answer says
    // whether that key is admin now.
    at(2);
    touch();
    var c = await session(a.to).check(a.observer, a.spacingMs, function (t) { touch(); a.progress(2, t); }, true);
    if (c.outcome === 'signed_out' || c.outcome === 'locked') return { outcome: c.outcome };
    if (c.outcome !== 'list' || c.blocked || !c.enrolled) return { outcome: 'stopped', step: 2, out: c, noReply: noReply };

    var old = prefixOf(from.pubKey);
    var removal = null, oldReport = null;
    if (!c.rows.some(function (row) { return row.prefix === old; })) {
      // Already gone, as after a step 3 that removed it but could not read
      // the list again: the list just read is the evidence, as for a
      // removal, so the account hears of it the same way.
      touch();
      oldReport = await session(a.to).reportRemoved(from.pubKey);
    } else {
      at(3);
      touch();
      var rm = await session(a.to).remove(a.observer, c.rows, [old], a.spacingMs, function (t) { touch(); a.progress(3, t); }, false);
      if (rm.outcome === 'signed_out' || rm.status === 'http_401') return { outcome: 'signed_out' };
      if (rm.outcome === 'locked') return { outcome: 'locked' };
      var gone = !!rm.removal && rm.removal.results.length === 1 && rm.removal.results[0].gone === true;
      if (!gone) return { outcome: 'stopped', step: 3, out: rm };
      removal = rm.removal;
    }
    // The old key is not admin on the node any more: as this browser keeps
    // it, it waits to be enrolled again. The move is done on the node even
    // when this fails; the old key's next check corrects its record.
    try {
      touch();
      await a.from.setStatus(a.node, 'pending');
    } catch (e) { /* kept as it was */ }
    return { outcome: 'moved', noReply: noReply, removal: removal, oldReport: oldReport };
  }

  // The words after a move: the key screen's note.
  function movedText(out) {
    var t = out.removal
      ? 'Moved: the node\'s access list shows the new key as admin, and your old key is gone from it.'
      : 'Moved: the node\'s access list shows the new key as admin. Your old key was not in it.';
    if (out.noReply) t += ' No reply came to the setperm, but the new key\'s check showed it as admin.';
    if ((out.removal && out.removal.results[0].report === 'failed') || out.oldReport === 'failed') {
      t += ' Could not record the old key\'s removal on your account.';
    }
    return t;
  }

  // Why a move stopped at step 2: the new key's check.
  function checkStopText(out, noReply) {
    var why;
    switch (out.outcome) {
      case 'busy':
        why = BUSY_TEXT;
        break;
      case 'not_admin':
        why = 'the node logged the new key in without admin' + (noReply ? ', and no reply came to the setperm.' : '.');
        break;
      case 'no_login':
        why = 'no login answer came for the new key: ' + String(out.text || '');
        break;
      case 'no_list':
        why = 'the new key is admin, but no access list came: ' + String(out.text || '');
        break;
      case 'list':
        why = 'the new key is admin, but the access list has a new admin entry that is not one of your keys. Check access and ' +
          'look at the marked entries.';
        break;
      default:
        why = String(out.text || 'something went wrong.');
    }
    return 'Stopped at step 2: ' + why + KEPT;
  }

  // After a stop at step 3 the screen is still on the old passkey, where
  // the new key is the one "Remove…" would take: try again instead.
  var RETRY_3 = 'Tap "Try again": the new key then removes your current key.';

  // A step that threw: what may have changed on the node by then.
  function failedText(step) {
    if (step === 3) return 'Stopped at step 3: the new key is admin, but something went wrong while it removed your current key, ' +
      'which may be gone already. ' + RETRY_3;
    if (step === 2) return 'Stopped at step 2: something went wrong. The new key may be admin on the node already.' + KEPT + ' ' +
      'Try again.';
    return 'Stopped at step 1: something went wrong. The node may have taken the new key already.' + KEPT + ' Try again.';
  }

  // What a stopped move says: { text, lines } (lines: remove.js
  // removalLines for step 3, when a setperm went out).
  function stopText(out, removalLines) {
    if (out.failed) return { text: failedText(out.step), lines: [] };
    if (out.step === 1) return { text: 'Stopped at step 1, before anything changed on the node. ' + out.text, lines: [] };
    if (out.step === 2) return { text: checkStopText(out.out, out.noReply), lines: [] };
    var rm = out.out;
    var why = rm.outcome === 'busy' ? BUSY_TEXT : rm.outcome === 'refused'
      ? 'the console cannot tell which entry a removal by prefix would take.'
      : 'removing your current key did not finish.';
    return {
      text: 'Stopped at step 3: the new key is admin, but ' + why + ' ' + RETRY_3,
      lines: rm.removal ? removalLines(rm.removal) : [],
    };
  }

  // mount wires the move panel. deps: {api, feed {acquire(), release(),
  // listen(fn)}, createSession (MVSession.create), session {tryLock, now,
  // sleep, setTimer, clearTimer, random, removeWaitMs}, MS (MeshSession),
  // waitMs, cliResult (MVCli.resultFor), removalLines (MVRemove
  // .removalLines), fingerprint (MVKeyStore.fingerprint), observer() → the
  // check's observer (a MeshSession candidate) or null, spacingMs(),
  // onRunning(running), onSignedOut(), onLocked()}. Returns {open(a),
  // hold(on), hide()}; a = {node, from, to (a handle, or null to choose one
  // here), newHandle(kind) → Promise of {handle} or {made: true} for kind
  // 'make' or 'use' (the passkey prompt comes in the call), errorText(e),
  // onMoved(to, from, note)}.
  function mount(win, deps) {
    var doc = win.document;
    var st = { a: null, to: null, chosen: false, keys: null, observer: '', gen: 0, running: false, waiting: false, held: false };
    function $(id) { return doc.getElementById(id); }
    function show(id, on) { var e = $(id); if (e) e.hidden = !on; }
    function text(id, t) { var e = $(id); if (e) e.textContent = t; }
    function shown(id, t) { text(id, t); show(id, t !== ''); }
    function setState(s) { $('console-move').setAttribute('data-state', s); }

    function renderControls() {
      var asking = !!st.keys;
      show('console-move-make', !asking);
      show('console-move-use', !asking);
      show('console-move-go', asking);
      $('console-move-make').disabled = st.running || st.waiting;
      $('console-move-use').disabled = st.running || st.waiting;
      $('console-move-go').disabled = st.running || st.held || !deps.observer();
      $('console-move-cancel').disabled = st.running;
    }

    function renderLines(lines) {
      var items = lines.map(function (l) {
        var li = doc.createElement('li');
        li.setAttribute('data-kind', l.kind);
        li.textContent = l.text;
        return li;
      });
      var list = $('console-move-result');
      list.replaceChildren.apply(list, items);
      show('console-move-result', items.length > 0);
    }

    function renderSteps(steps) {
      var items = steps.map(function (t) {
        var li = doc.createElement('li');
        li.textContent = t;
        return li;
      });
      var list = $('console-move-steps');
      list.replaceChildren.apply(list, items);
      show('console-move-steps', items.length > 0);
    }

    // A handle chosen here and not kept is locked again.
    function drop() {
      if (st.chosen && st.to) st.to.lock();
      st.to = null;
      st.chosen = false;
      st.keys = null;
      st.observer = '';
    }

    function choose(why) {
      drop();
      setState('choose');
      text('console-move-text', CHOOSE_TEXT);
      shown('console-move-observer', '');
      renderSteps([]);
      shown('console-move-error', why || '');
      renderControls();
    }

    // The confirmation: both keys worked out first, so the same passkey
    // twice is caught before anything goes on air. It names the observer
    // the move goes through (go). note: a line for the error line.
    async function ask(note) {
      var gen = st.gen;
      var to, from;
      try {
        to = await st.to.ensureKey(st.a.node);
        from = await st.a.from.ensureKey(st.a.node);
      } catch (e) {
        if (gen !== st.gen) return;
        if (e && e.code === 'locked') { hide(); deps.onLocked(); return; }
        choose(st.a.errorText(e));
        return;
      }
      if (gen !== st.gen) return;
      if (to.pubKey === from.pubKey) { choose(SAME_TEXT); return; }
      st.keys = { from: from, to: to };
      var c = deps.observer();
      st.observer = c ? deps.MS.candidateKey(c) : '';
      var q = askText(deps.fingerprint(from.pubKey), deps.fingerprint(to.pubKey), to.pubKey, deps.waitMs);
      setState('ask');
      text('console-move-text', q.text);
      shown('console-move-observer', c ? 'Observer: ' + deps.MS.observerLabel(c) : '');
      renderSteps(q.steps);
      shown('console-move-error', c ? note || '' : NO_OBSERVER);
      renderControls();
    }

    function open(a) {
      if (st.running) return;
      drop();
      st.gen++;
      st.a = a;
      text('console-move-progress', '');
      renderLines([]);
      text('console-move-cancel', 'Cancel');
      text('console-move-go', 'Move');
      show('console-move', true);
      if (a.to) {
        st.to = a.to;
        ask();
      } else {
        choose('');
      }
    }

    // From a tap on "Make a new admin passkey" or "Use another admin
    // passkey": the prompt comes first, while the tap is fresh.
    function pick(kind) {
      if (st.running || st.waiting || !st.a) return Promise.resolve();
      var gen = st.gen, a = st.a;
      var p = a.newHandle(kind);
      st.waiting = true;
      shown('console-move-error', '');
      renderControls();
      return Promise.resolve(p).then(function (r) {
        st.waiting = false;
        if (gen !== st.gen) {
          if (r && r.handle) r.handle.lock();
          return;
        }
        if (!r || !r.handle) { choose(MADE_TEXT); return; }
        st.to = r.handle;
        st.chosen = true;
        return ask();
      }, function (e) {
        st.waiting = false;
        if (gen === st.gen) choose(a.errorText(e));
      });
    }

    // A run's sessions, on its own node: a panel closed meanwhile lets the
    // run end unseen, not fail on the next step.
    function sessions(node) {
      return function (handle) {
        return deps.createSession(Object.assign({}, deps.session, { handle: handle, node: node, api: deps.api, listen: deps.feed.listen }));
      };
    }

    async function go() {
      if (st.running || st.held || !st.keys) return;
      var c = deps.observer();
      if (!c) { shown('console-move-error', NO_OBSERVER); return; }
      // Another observer chosen since the confirmation, or the one it named
      // gone from the list: the confirmation names the new one first.
      if (deps.MS.candidateKey(c) !== st.observer) {
        await ask(OBSERVER_CHANGED);
        return;
      }
      var gen = st.gen, a = st.a, to = st.to;
      st.running = true;
      deps.onRunning(true);
      shown('console-move-error', '');
      renderLines([]);
      setState('running');
      renderControls();
      var out;
      try {
        text('console-move-progress', 'Opening CoreScope\'s live feed…');
        await deps.feed.acquire();
      } catch (e) {
        out = { outcome: 'stopped', step: 1, text: 'Could not open CoreScope\'s live feed, which brings the answers. Try again.' };
      }
      if (!out) {
        try {
          out = await run({ from: a.from, to: to, node: a.node, observer: c, spacingMs: deps.spacingMs(), progress: function (n, t) {
            if (gen === st.gen) text('console-move-progress', 'Step ' + n + ' of 3: ' + t);
          } }, sessions(a.node), deps.cliResult);
        } catch (e) {
          // Thrown before the first step (run catches the steps' own).
          out = e && e.code === 'locked' ? { outcome: 'locked' } : { outcome: 'stopped', step: 1, text: FAILED };
        } finally {
          deps.feed.release();
        }
      }
      st.running = false;
      deps.onRunning(false);
      if (gen !== st.gen) return;
      text('console-move-progress', '');
      finish(out, a, to);
    }

    function finish(out, a, to) {
      if (out.outcome === 'signed_out') { hide(); deps.onSignedOut(); return; }
      if (out.outcome === 'locked') { hide(); deps.onLocked(); return; }
      if (out.outcome === 'same') { choose(SAME_TEXT); return; }
      if (out.outcome === 'moved') {
        st.chosen = false; // kept: the new key is the one in use now
        hide();
        a.onMoved(to, a.from, movedText(out));
        return;
      }
      // Stopped: the same two keys can try again.
      var s = stopText(out, deps.removalLines);
      setState('ask');
      shown('console-move-error', s.text);
      renderLines(s.lines);
      text('console-move-go', 'Try again');
      renderControls();
    }

    // hide closes the panel; a run still going ends unseen.
    function hide() {
      st.gen++;
      drop();
      st.a = null;
      text('console-move-go', 'Move');
      text('console-move-progress', '');
      shown('console-move-error', '');
      renderLines([]);
      renderSteps([]);
      setState('choose'); // a closed panel holds no run
      show('console-move', false);
    }

    $('console-move-make').addEventListener('click', function () { pick('make'); });
    $('console-move-use').addEventListener('click', function () { pick('use'); });
    $('console-move-go').addEventListener('click', function () {
      go().catch(function () {
        st.running = false;
        deps.onRunning(false);
        text('console-move-progress', '');
        shown('console-move-error', 'The move stopped: something went wrong.');
        renderControls();
      });
    });
    $('console-move-cancel').addEventListener('click', function () {
      if (!st.running) hide();
    });

    return {
      open: open,
      hold: function (on) { st.held = !!on; renderControls(); },
      hide: hide,
    };
  }

  var api = { PACKETS: PACKETS, askText: askText, run: run, movedText: movedText, checkStopText: checkStopText, stopText: stopText, mount: mount };
  if (typeof window !== 'undefined') {
    window.MVMove = api;
  } else if (typeof module !== 'undefined') {
    module.exports = api;
  }
})();
