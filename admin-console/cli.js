/* cli.js — the admin console's command box
 * (docs/specs/gateway-downlink.md §11 step 3).
 *
 * Under the access check, once a check read the node's access list with
 * your admin key, or at once for a key enrolled in this browser:
 * one CLI command at a time (session.js command), its reply as text, and
 * the page's history of them.
 *
 *   - Only observers whose status says cli: true are offered (CoreScope
 *     refuses the others, and one on a node the account does not own, with
 *     its own words). The check's observer comes first when it is one.
 *   - What the console never sends (session.js commandProblem) is refused
 *     before anything opens.
 *   - Nothing is resent by itself. After a command that got no reply, the
 *     next one sends a PATH first, so the repeater answers this key directly.
 *   - The history (HISTORY_MAX entries, kept newest first) stays in this
 *     page's memory for this node and key; hiding the screen or locking the
 *     keys clears it. On the page it reads oldest first, so the newest stands
 *     right above the command line, and the newest also stands as one
 *     line in the command line's bar, for the Settings and Scopes tabs.
 *   - The box tells who listens (onBox: tabs.js) whether it is shown,
 *     and usable: an observer passes CLI replies on; and (onObserver:
 *     check.js) when the chosen observer may have changed.
 *   - A removal (remove.js) goes through the observer chosen here, and holds
 *     the box while it runs.
 *   - The quick buttons (PRESETS): a read sends its command at
 *     once and changes nothing on the node; an action only fills in its
 *     command, so Send stays the one step that changes the node. They wait
 *     whenever Send does.
 *   - A tool may show a reply as a view of its own instead of text
 *     (viewReply: neighbours.js); the view is built once, when the
 *     reply comes, and a view that fails leaves the text.
 *
 * Everything is set as text: the console's CSP requires Trusted Types.
 * IIFE attaching window.MVCli; module.exports under Node.
 */
(function () {
  'use strict';

  var HISTORY_MAX = 50;
  // A node ignores a command from a key that is not admin (MyMesh.cpp, the
  // TXT_MSG branch), and the box may show with no check.
  var STILL_ADMIN = 'If no command gets a reply, Check access shows whether this key is still admin.';
  var BUSY_TEXT = 'Another tab of this browser is talking to this node with this key. Try again when it is done.';
  // The transport's final statuses for a packet that never went on air
  // (MeshSession resultText; 'busy' from its own retry).
  var NOT_SENT = ['busy', 'refused', 'dropped', 'failed', 'publish_failed'];
  // A reply came that only its clock kept out (session.js
  // clockBehind). An old reply sent again reads the same, so nothing here says
  // the key is admin. Sync clock is a quick button below (PRESETS).
  var CLOCK_BEHIND = 'No reply taken: one came, but its clock is behind the clock of the last answer this browser took from ' +
    'this node. A node without a battery-backed clock that restarted does this. Set the node\'s clock (Sync clock here, ' +
    'time <epoch> over USB, or a clock sync from your own client), then send the command again if it is still needed: it may ' +
    'have run. The next command sends a PATH first.';

  // The quick buttons. Firmware v1.19.0 (CommonCLI.cpp, CommonRadioPrefs.cpp,
  // simple_repeater MyMesh.cpp) answers each of these over the air; the
  // statistics and the log answer only over serial, so they are not here.
  // clock sync sets the node's clock to this browser's, forwards only;
  // reboot sends no reply.
  function preset(kind, label, command) { return Object.freeze({ kind: kind, label: label, command: command }); }
  var PRESETS = Object.freeze([
    preset('read', 'Version', 'ver'),
    preset('read', 'Board', 'board'),
    preset('read', 'Clock', 'clock'),
    preset('read', 'Neighbours', 'neighbors'),
    preset('read', 'Radio', 'get radio'),
    preset('read', 'TX power', 'get tx'),
    preset('read', 'Airtime factor', 'get af'),
    preset('action', 'Sync clock', 'clock sync'),
    preset('action', 'Flood advert', 'advert'),
    preset('action', 'Zero-hop advert', 'advert.zerohop'),
    preset('action', 'Discover neighbours', 'discover.neighbors'),
    preset('action', 'Reboot', 'reboot'),
  ]);

  // The observers a command can go through: the check's candidates
  // (MeshSession.candidates) whose status says they pass CLI replies on.
  function cliObservers(cands) {
    return cands.filter(function (c) { return c.cli === true; });
  }

  // Where an engine outcome goes: { to: 'history', kind, text, meta } for a
  // command that went (or may have gone) out, { to: 'error', text } for one
  // that did not, or { to: 'signed_out' | 'locked' }. pathFirst, when set,
  // is whether the next command sends a PATH first.
  function resultFor(out) {
    if (out.status === 'http_401') return { to: 'signed_out' };
    switch (out.outcome) {
      case 'reply':
        return { to: 'history', kind: 'reply', text: out.text === '' ? '(an empty reply)' : String(out.text),
          meta: 'reply in ' + (out.ms / 1000).toFixed(1) + ' s', pathFirst: false };
      case 'no_reply':
        // Refused by CoreScope or the ingestor, dropped or failed at the
        // observer, or the observer stayed busy: nothing went out.
        if (/^http_/.test(String(out.status)) || NOT_SENT.indexOf(out.status) >= 0) return { to: 'error', text: 'Not sent: ' + String(out.text || '') };
        // Not taken, so as no reply: kept to send again, and a PATH first.
        if (out.clockBehind === true) return { to: 'history', kind: 'no_reply', text: CLOCK_BEHIND, meta: 'reply not taken', pathFirst: true };
        return { to: 'history', kind: 'no_reply', text: 'No reply. ' + String(out.text || '') +
          ' It may have run anyway: send it again to retry. The next command sends a PATH first. ' + STILL_ADMIN, meta: 'no reply', pathFirst: true };
      case 'refused':
        return { to: 'error', text: String(out.text || '') };
      case 'busy':
        return { to: 'error', text: BUSY_TEXT };
      case 'locked':
        return { to: 'locked' };
      case 'error':
        if (out.step === 'path') return { to: 'error', text: 'Not sent: the PATH before it failed. ' + String(out.text || ''), pathFirst: true };
        return { to: 'error', text: 'The command stopped: ' + String(out.text || 'something went wrong.') };
      default:
        return { to: 'error', text: 'The command stopped: something went wrong.' };
    }
  }

  // revealNewest scrolls the history's newest entry, the last on the page,
  // into view: after a reply, and when Terminal is picked (console.js),
  // since a reply that came on Settings or Scopes, with the history hidden,
  // scrolled nothing.
  function revealNewest(doc) {
    var list = doc.getElementById('console-cli-history');
    var items = list ? list.children : null;
    var newest = items && items.length ? items[items.length - 1] : null;
    if (newest && typeof newest.scrollIntoView === 'function') newest.scrollIntoView({ block: 'nearest' });
  }

  // The history with entry first, at most max entries.
  function pushHistory(list, entry, max) {
    return [entry].concat(list).slice(0, max);
  }

  // mount wires the command box. deps: {api, feed {acquire(), release(),
  // listen(fn)}, MS (MeshSession), createSession (MVSession.create),
  // commandProblem (MVSession.commandProblem), session {tryLock, now, sleep,
  // setTimer, clearTimer, random}, onRunning(running), onSignedOut(),
  // onLocked()}. Returns {show(handle, node, cands, spacingMs, preferred,
  // pathFirst), refresh(cands, spacingMs) → the observers read again (check.js),
  // suspend(), hide(), observer() → the observer chosen, or null while the
  // box shows none, hold(on) → no command while on}, and for the tools under
  // it (settings.js): run(command) as a read button, fill(command)
  // as an action, problem(text) on the error line ('' clears it),
  // track(buttons) → they wait whenever Send waits, onReply(fn(command, text,
  // node)) for each reply in the history (scopes.js),
  // onShow(fn(node)) on each show, with '' when the box is hidden, and
  // viewReply(fn(command, text, node) → an element or null): the first view
  // that gives an element shows the reply (neighbours.js).
  function mount(win, deps) {
    var doc = win.document;
    var st = { handle: null, node: '', gen: 0, cands: [], spacingMs: 0, running: false, held: false, history: [], pathFirst: false, controls: [], replyFns: [], showFns: [], viewFns: [],
      shown: false, boxFns: [], observerFns: [] };
    function $(id) { return doc.getElementById(id); }
    function show(id, on) { var e = $(id); if (e) e.hidden = !on; }
    function text(id, t) { var e = $(id); if (e) e.textContent = t; }

    function setError(t) {
      text('console-cli-error', t);
      show('console-cli-error', t !== '');
    }

    function chosen() {
      var key = $('console-cli-observer').value;
      return st.cands.filter(function (c) { return deps.MS.candidateKey(c) === key; })[0] || null;
    }

    function renderHint() {
      var hint = deps.MS.airtimeHint(chosen());
      text('console-cli-hint', hint);
      show('console-cli-hint', hint !== '');
    }

    // waiting: Send and the quick buttons wait for a command or a removal to
    // end, and for an observer that passes CLI replies on.
    function waiting() { return st.running || st.held || st.cands.length === 0; }

    function renderControls() {
      $('console-cli-go').disabled = waiting();
      $('console-cli-observer').disabled = st.running || st.held;
      st.controls.forEach(function (b) { b.disabled = waiting(); });
    }

    function renderObservers(preferred) {
      var sel = $('console-cli-observer');
      var keep = sel.value;
      var opts = st.cands.map(function (c) {
        var o = doc.createElement('option');
        o.value = deps.MS.candidateKey(c);
        o.textContent = deps.MS.observerLabel(c);
        return o;
      });
      sel.replaceChildren.apply(sel, opts);
      var keys = st.cands.map(deps.MS.candidateKey);
      sel.value = keys.indexOf(keep) >= 0 ? keep : keys.indexOf(preferred) >= 0 ? preferred : keys.length ? keys[0] : '';
      text('console-cli-none', st.cands.length ? '' :
        'None of the observers that heard this repeater passes CLI replies on, so the console cannot send it commands.');
      show('console-cli-none', st.cands.length === 0);
      show('console-cli-form', st.cands.length > 0);
      renderControls();
      observerChanged();
    }

    // observerChanged: the chosen observer may differ; its hint, and who
    // listens (the access list's line about removals).
    function observerChanged() {
      renderHint();
      st.observerFns.forEach(function (fn) { fn(); });
    }

    // shownBox shows or hides the box and tells who listens.
    function shownBox(on) {
      st.shown = on;
      show('console-cli', on);
      told();
    }

    function boxState() { return { shown: st.shown, usable: st.shown && st.cands.length > 0 }; }

    function told() {
      var state = boxState();
      st.boxFns.forEach(function (fn) { fn(state); });
    }

    // lastText: the newest entry for the command line's bar on Settings and
    // Scopes. A reply of one line follows its command on the same line; one
    // of several (a scope list) goes whole under it. Its text is never empty:
    // an empty reply reads "(an empty reply)".
    function lastText(h) {
      var t = String(h.text);
      return h.command + ' · ' + h.meta + (t.indexOf('\n') < 0 ? ': ' : ':\n') + t;
    }

    function renderHistory() {
      var items = st.history.map(function (h) {
        var li = doc.createElement('li');
        li.setAttribute('data-kind', h.kind);
        var cmd = doc.createElement('p');
        cmd.className = 'console-cli-command';
        cmd.textContent = h.command + ' · ' + h.meta;
        var reply;
        if (h.view) {
          reply = doc.createElement('div');
          reply.className = 'console-cli-reply console-cli-view';
          reply.replaceChildren(h.view);
        } else {
          reply = doc.createElement('p');
          reply.className = 'console-cli-reply';
          reply.textContent = h.text;
        }
        li.replaceChildren(cmd, reply);
        return li;
      });
      // Oldest first on the page: the newest right above the command line.
      items.reverse();
      var list = $('console-cli-history');
      list.replaceChildren.apply(list, items);
      show('console-cli-history', items.length > 0);
      text('console-cli-last', st.history.length ? lastText(st.history[0]) : '');
      show('console-cli-last', st.history.length > 0);
    }

    // viewFor: the first view a tool gives for a reply, or null for text.
    function viewFor(command, replyText, node) {
      for (var i = 0; i < st.viewFns.length; i++) {
        var el = null;
        try { el = st.viewFns[i](command, replyText, node); } catch (e) { el = null; }
        if (el) return el;
      }
      return null;
    }

    // send runs one command; fromField: it is the text in the box, which a
    // reply then clears.
    async function send(command, fromField) {
      var c = chosen();
      if (st.running || st.held || !st.handle || !c) return;
      var why = deps.commandProblem(command);
      if (why) { setError(why); return; }
      var gen = st.gen, handle = st.handle, node = st.node;
      st.running = true;
      deps.onRunning(true);
      renderControls();
      setError('');
      var out;
      try {
        text('console-cli-progress', 'Opening CoreScope\'s live feed…');
        await deps.feed.acquire();
      } catch (e) {
        out = { outcome: 'error', text: 'Could not open CoreScope\'s live feed, which brings the reply. Try again.' };
      }
      if (!out) {
        try {
          var s = deps.createSession(Object.assign({}, deps.session, {
            handle: handle, node: node, api: deps.api, listen: deps.feed.listen,
          }));
          out = await s.command(c, command, st.spacingMs, function (t) {
            if (gen === st.gen) text('console-cli-progress', t);
          }, st.pathFirst);
        } catch (e) {
          out = { outcome: 'error', text: 'something went wrong.' };
        } finally {
          deps.feed.release();
        }
      }
      // One command at a time on the page: the box and the check come back
      // when it ends, also when the screen moved on meanwhile.
      st.running = false;
      deps.onRunning(false);
      renderControls();
      if (gen !== st.gen) return;
      text('console-cli-progress', '');
      var r = resultFor(out);
      if (r.to === 'signed_out') { deps.onSignedOut(); return; }
      if (r.to === 'locked') { deps.onLocked(); return; }
      if (r.pathFirst !== undefined) st.pathFirst = r.pathFirst;
      if (r.to === 'error') { setError(r.text); return; }
      var entry = { command: command.trim(), kind: r.kind, text: r.text, meta: r.meta };
      if (r.kind === 'reply') entry.view = viewFor(entry.command, r.text, node);
      st.history = pushHistory(st.history, entry, HISTORY_MAX);
      if (r.kind === 'reply') st.replyFns.forEach(function (fn) { fn(command.trim(), r.text, node); });
      renderHistory();
      revealNewest(doc);
      if (r.kind === 'reply' && fromField) $('console-cli-text').value = '';
    }

    function run(command, fromField) {
      send(command, fromField).catch(function () {
        st.running = false;
        deps.onRunning(false);
        renderControls();
        text('console-cli-progress', '');
        setError('The command stopped: something went wrong.');
      });
    }

    $('console-cli-form').addEventListener('submit', function (ev) {
      ev.preventDefault();
      run($('console-cli-text').value, true);
    });

    // fill puts an action's command in the box for Send.
    function fill(command) {
      if (waiting()) return;
      var input = $('console-cli-text');
      input.value = command;
      setError('');
      if (typeof input.focus === 'function') input.focus();
    }

    // The quick buttons, made once: a read runs, an action fills in.
    function makePresets() {
      var rows = { read: [], action: [] };
      st.controls = PRESETS.map(function (p) {
        var b = doc.createElement('button');
        b.setAttribute('type', 'button');
        b.className = 'console-button console-cli-preset';
        b.setAttribute('data-testid', 'console-cli-preset');
        b.setAttribute('data-kind', p.kind);
        b.setAttribute('data-command', p.command);
        b.setAttribute('title', p.command);
        b.textContent = p.label;
        b.addEventListener('click', function () {
          if (p.kind === 'read') run(p.command, false); else fill(p.command);
        });
        rows[p.kind].push(b);
        return b;
      });
      var reads = $('console-cli-reads'), actions = $('console-cli-actions');
      reads.replaceChildren.apply(reads, rows.read);
      actions.replaceChildren.apply(actions, rows.action);
    }
    makePresets();
    $('console-cli-observer').addEventListener('change', observerChanged);

    // show draws the box for node with this handle, after a check that read
    // its list, or for an enrolled key with no check. Again for the
    // same pair it keeps the history and the observer picked. pathFirst,
    // when a boolean, is whether the next command sends a PATH first: true
    // with no check or after one that heard nothing, false after a check
    // whose PATH just went out.
    function showFor(handle, node, cands, spacingMs, preferred, pathFirst) {
      if (st.handle !== handle || st.node !== node) {
        st.gen++;
        st.handle = handle;
        st.node = node;
        st.history = [];
        st.pathFirst = false;
        $('console-cli-observer').value = '';
        $('console-cli-text').value = '';
        setError('');
        text('console-cli-progress', '');
        renderHistory();
      }
      if (typeof pathFirst === 'boolean') st.pathFirst = pathFirst;
      st.cands = cliObservers(cands);
      st.spacingMs = spacingMs;
      renderObservers(preferred);
      shownBox(true);
      st.showFns.forEach(function (fn) { fn(node); });
    }

    // refresh takes the observers read again after something sent (check.js):
    // their airtime as it is now, the observer chosen kept while
    // it is offered. The box stays as it is: shown, or hidden while a check
    // runs. Nothing without a node and key.
    function refresh(cands, spacingMs) {
      if (!st.handle) return;
      st.cands = cliObservers(cands);
      st.spacingMs = spacingMs;
      renderObservers();
      told();
    }

    // suspend hides the box while a check runs; the history stays.
    function suspend() {
      shownBox(false);
    }

    // hide clears the box: the screen hidden, the keys locked or the session
    // gone. Whatever shows it next is a new node and key to it, so the PATH
    // owed goes too (showFor).
    function hide() {
      st.gen++;
      st.handle = null;
      st.node = '';
      st.history = [];
      renderHistory();
      $('console-cli-text').value = '';
      setError('');
      text('console-cli-progress', '');
      shownBox(false);
      st.showFns.forEach(function (fn) { fn(''); });
    }

    return {
      show: showFor, refresh: refresh, suspend: suspend, hide: hide,
      observer: function () { return st.handle ? chosen() : null; },
      hold: function (on) { st.held = !!on; renderControls(); },
      run: function (command) { run(command, false); },
      fill: fill,
      problem: setError,
      track: function (buttons) { st.controls = st.controls.concat(buttons); renderControls(); },
      onReply: function (fn) { st.replyFns.push(fn); },
      onShow: function (fn) { st.showFns.push(fn); },
      viewReply: function (fn) { st.viewFns.push(fn); },
      onBox: function (fn) { st.boxFns.push(fn); fn(boxState()); },
      onObserver: function (fn) { st.observerFns.push(fn); },
    };
  }

  var api = { HISTORY_MAX: HISTORY_MAX, PRESETS: PRESETS, cliObservers: cliObservers, resultFor: resultFor, pushHistory: pushHistory, revealNewest: revealNewest,
    mount: mount };
  if (typeof window !== 'undefined') {
    window.MVCli = api;
  } else if (typeof module !== 'undefined') {
    module.exports = api;
  }
})();
