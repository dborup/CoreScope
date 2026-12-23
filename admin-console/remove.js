/* remove.js — removing keys from the node's access list
 * (docs/specs/gateway-downlink.md §11 step 4).
 *
 * Under the access check's list, each entry the console can remove has a
 * button (offerFor). It opens a confirmation here, with a warning before
 * removing the owner's companion. Remove then runs session.js remove for
 * that entry through the command box's observer, and says whether the list
 * read afterwards still has it; the check screen draws that new list.
 *
 * Your own admin key is never removed from here: it would lose its
 * admin before it could read the list back. Its button requests the removal
 * (session.js requestRemoval, nothing on air), and the key screen then
 * shows the command for the owner's own admin client.
 *
 * Everything is set as text: the console's CSP requires Trusted Types.
 * IIFE attaching window.MVRemove; module.exports under Node.
 */
(function () {
  'use strict';

  var BUSY_TEXT = 'Another tab of this browser is talking to this node with this key. Try again when it is done.';
  var NO_OBSERVER = 'None of the observers that heard this repeater passes CLI on, so the console cannot remove keys from it.';
  var OBSERVER_CHANGED = 'The observer for commands changed. Check the one named here, then press Remove again.';
  // session.js removeTarget's reasons, for a list that changed under the
  // confirmation (the buttons are offered only where it has none).
  var REFUSED_TEXT = {
    own: 'Your admin key is not removed from here: request its removal instead.',
    telemetry: 'MeshView\'s telemetry key is withdrawn on its own block, not here.',
    shared_prefix: 'Two entries start with these 6 bytes, so the console cannot tell which one a removal would take. Remove it from your own admin client.',
    not_listed: 'This entry is not in the list any more. Check access again.',
  };

  function own(map, k, fallback) { return Object.prototype.hasOwnProperty.call(map, k) ? map[k] : fallback; }

  // What an entry of the list offers: 'request' for your own admin key,
  // 'remove' when removeTarget takes it, else '' (MeshView's telemetry key,
  // or 6 bytes that two entries share).
  function offerFor(row, rows, removeTarget) {
    if (row.who === 'own') return 'request';
    return removeTarget(rows, row.prefix).why ? '' : 'remove';
  }

  // The confirmation for an entry: { text, note, warning, go }. target is
  // removeTarget's for it (not read for your own admin key); waitMs the wait
  // before the list is read again; pathFirst whether a PATH goes first
  // (session.js pathDue), which adds one packet.
  function askText(row, target, waitMs, pathFirst) {
    if (row.who === 'own') {
      return {
        text: 'Your admin key cannot remove itself: it would lose its admin before it could read the list back. ' +
          'Request its removal here, then run the command it gives you from your own admin client (the MeshCore app or ' +
          'the repeater\'s console). That client\'s access list confirms it. Nothing is sent from here.',
        note: '', warning: '', go: 'Request removal',
      };
    }
    var key = target && target.key ? target.key : '';
    return {
      text: 'Remove ' + row.prefix + ' from the node? The console sends "setperm ' + (key || row.prefix) + ' 0" through the ' +
        'observer for commands, waits ' + Math.round(waitMs / 1000) + ' s for the node to save its list, then reads the list ' +
        'again' + (pathFirst ? '. A PATH goes first, since this observer\'s way back is not the one this key last sent the node: ' +
        'three packets on air, five when no list comes the first time.' : ': two packets on air, four when no list comes the first time.'),
      note: key ? '' : 'CoreScope does not know this key, so the console sends its first 6 bytes. The node removes the first ' +
        'entry whose key starts with them.',
      warning: row.who === 'companion' ? 'This is your companion. Removing it ends that client\'s admin on this node, and only ' +
        'another admin client can give it back.' : '',
      go: 'Remove',
    };
  }

  // One line per entry a removal sent (or may have sent: r.uncertain, the
  // transport's words for a send it could not confirm), and one for the
  // setperm that did not go out: { kind, text }, kind 'gone', 'kept',
  // 'unknown' or 'failed'. Only the list read afterwards says gone or kept.
  function removalLines(removal) {
    var lines = removal.results.map(function (r) {
      var unsure = r.uncertain ? String(r.uncertain.text || '') : '';
      if (r.gone === true) {
        return { kind: 'gone', text: r.prefix + ': removed. The node\'s access list no longer has it (seen in the node\'s memory).' +
          (r.report === 'failed' ? ' Could not record the removal on your account.' : '') };
      }
      if (r.gone === false) {
        return { kind: 'kept', text: r.prefix + ': still in the node\'s access list, so the removal did not take. ' +
          (unsure ? unsure + ' ' : '') + 'Check access, then try again.' };
      }
      if (r.uncertain) {
        return { kind: 'unknown', text: r.prefix + ': the command may have gone out, but no list came back to say whether it took. ' + unsure };
      }
      return { kind: 'unknown', text: r.prefix + ': the command went out, but no list came back to say whether it took.' };
    });
    if (removal.failed) lines.push({ kind: 'failed', text: removal.failed.prefix + ': not sent. ' + String(removal.failed.text || '') });
    return lines;
  }

  // Where an engine outcome goes: { to: 'done', lines, list } once a setperm
  // went out or may have (list: the new list for the check screen, or null
  // when none came), { to: 'error', text } when nothing did, or { to: 'signed_out' |
  // 'locked' }.
  function resultFor(out) {
    if (out.outcome === 'signed_out' || out.status === 'http_401') return { to: 'signed_out' };
    if (out.outcome === 'locked') return { to: 'locked' };
    if (out.outcome === 'busy') return { to: 'error', text: BUSY_TEXT };
    if (out.outcome === 'refused') return { to: 'error', text: own(REFUSED_TEXT, out.why, 'The console does not remove this entry.') };
    if (!out.removal) {
      if (out.outcome === 'error' && (out.step === 'remove' || out.step === 'path')) return { to: 'error', text: 'Not sent: ' + String(out.text || '') };
      return { to: 'error', text: 'The removal stopped: ' + String(out.text || 'something went wrong.') };
    }
    var lines = removalLines(out.removal);
    if (out.outcome === 'no_list') {
      lines.push({ kind: 'note', text: 'No access list came after the removal: ' + String(out.text || '') + ' Check access to read it.' });
    } else if (out.outcome === 'not_sent') {
      // CoreScope refused the list request (a 429, a full queue): it never
      // went on air, so nothing was matched and the node was not silent.
      lines.push({ kind: 'note', text: 'CoreScope did not send the access-list request after the removal: ' +
        String(out.text || 'CoreScope refused it.') + ' Check access to read the list.' });
    } else if (out.outcome !== 'list') {
      lines.push({ kind: 'note', text: 'The list read after the removal could not be matched: ' + String(out.text || 'something went wrong.') +
        ' Check access to read it again.' });
    }
    return { to: 'done', lines: lines, list: out.outcome === 'list' ? out : null };
  }

  // The words after a removal request.
  function requestedLine(report) {
    return { kind: 'requested', text: 'Removal requested. Run the command shown under "Your admin key for the node" from your own ' +
      'admin client; that client\'s access list confirms it.' +
      (report === 'failed' ? ' Could not record the request on your account. It is kept in this browser.' : '') };
  }

  // mount wires the confirmation. deps: {api, feed {acquire(), release(),
  // listen(fn)}, createSession (MVSession.create), session {tryLock, now,
  // sleep, setTimer, clearTimer, random}, removeTarget
  // (MVSession.removeTarget), waitMs (MVSession.REMOVE_WAIT_MS), observer()
  // → the command box's observer (a MeshSession candidate) or null, MS
  // (MeshSession: candidateKey, observerLabel), onRunning(running),
  // onList(out or null), onRequested(node), onSignedOut(), onLocked()}.
  // Returns {offer(row, rows), ask(handle, node, row, rows, spacingMs),
  // hold(on), hide()}.
  function mount(win, deps) {
    var doc = win.document;
    var st = { handle: null, node: '', row: null, rows: [], spacingMs: 0, observer: '', gen: 0, running: false, held: false, asking: false };
    function $(id) { return doc.getElementById(id); }
    function show(id, on) { var e = $(id); if (e) e.hidden = !on; }
    function text(id, t) { var e = $(id); if (e) e.textContent = t; }
    function shown(id, t) { text(id, t); show(id, t !== ''); }
    function setState(s) { $('console-remove').setAttribute('data-state', s); }

    function renderControls() {
      var needsObserver = st.row && st.row.who !== 'own';
      $('console-remove-go').disabled = st.running || st.held || st.asking || !!(needsObserver && !deps.observer());
      $('console-remove-cancel').disabled = st.running;
    }

    function renderLines(lines) {
      var items = lines.map(function (l) {
        var li = doc.createElement('li');
        li.setAttribute('data-kind', l.kind);
        li.textContent = l.text;
        return li;
      });
      var list = $('console-remove-result');
      list.replaceChildren.apply(list, items);
      show('console-remove-result', items.length > 0);
    }

    function session(handle, node) {
      return deps.createSession(Object.assign({}, deps.session, { handle: handle, node: node, api: deps.api, listen: deps.feed.listen }));
    }

    // The confirmation for row of rows, the last list read for node: it
    // names the command box's observer and counts a PATH that goes first.
    // A removal goes through the observer named (remove). note: a line for
    // the error line. Resolves once drawn.
    function ask(handle, node, row, rows, spacingMs, note) {
      if (st.running) return Promise.resolve();
      var gen = ++st.gen;
      st.handle = handle;
      st.node = node;
      st.row = row;
      st.rows = rows;
      st.spacingMs = spacingMs;
      var c = row.who !== 'own' ? deps.observer() : null;
      st.observer = c ? deps.MS.candidateKey(c) : '';
      // The state above already names this entry and observer, while the
      // confirmation on screen still names the last: Remove stays off
      // until this one is drawn.
      st.asking = true;
      renderControls();
      return (c ? session(handle, node).pathDue(c) : Promise.resolve(false)).then(function (pathFirst) {
        if (gen !== st.gen || st.running) return;
        st.asking = false;
        var a = askText(row, deps.removeTarget(rows, row.prefix), deps.waitMs, pathFirst);
        shown('console-remove-text', a.text);
        shown('console-remove-observer', c ? 'Observer: ' + deps.MS.observerLabel(c) : '');
        shown('console-remove-note', a.note);
        shown('console-remove-warning', a.warning);
        text('console-remove-go', a.go);
        show('console-remove-go', true);
        text('console-remove-cancel', 'Cancel');
        shown('console-remove-error', row.who !== 'own' && !c ? NO_OBSERVER : note || '');
        renderLines([]);
        setState('ask');
        renderControls();
        show('console-remove', true);
      });
    }

    // After a run: what came of it, and the confirmation gone.
    function done(lines) {
      setState('done');
      ['console-remove-text', 'console-remove-observer', 'console-remove-note', 'console-remove-warning', 'console-remove-go'].forEach(function (id) { show(id, false); });
      text('console-remove-cancel', 'Close');
      renderLines(lines);
    }

    function finish(r) {
      if (r.to === 'signed_out') { deps.onSignedOut(); return; }
      if (r.to === 'locked') { deps.onLocked(); return; }
      if (r.to === 'error') { shown('console-remove-error', r.text); return; }
      done(r.lines);
      deps.onList(r.list);
    }

    function begin() {
      st.running = true;
      deps.onRunning(true);
      shown('console-remove-error', '');
      setState('running');
      renderControls();
    }

    // The run ended: the other controls come back, also when the screen
    // moved on meanwhile. Whether its outcome is still wanted here.
    function end(gen) {
      st.running = false;
      deps.onRunning(false);
      renderControls();
      if (gen !== st.gen) return false;
      text('console-remove-progress', '');
      setState('ask');
      return true;
    }

    async function remove() {
      var c = deps.observer();
      if (!c) { shown('console-remove-error', NO_OBSERVER); return; }
      // Another observer chosen since the confirmation, or the one it named
      // gone from the list: the confirmation names the new one first.
      if (deps.MS.candidateKey(c) !== st.observer) {
        await ask(st.handle, st.node, st.row, st.rows, st.spacingMs, OBSERVER_CHANGED);
        return;
      }
      var gen = st.gen, handle = st.handle, node = st.node, row = st.row, rows = st.rows;
      begin();
      var out;
      try {
        text('console-remove-progress', 'Opening CoreScope\'s live feed…');
        await deps.feed.acquire();
      } catch (e) {
        out = { outcome: 'error', text: 'Could not open CoreScope\'s live feed, which brings the list. Try again.' };
      }
      if (!out) {
        try {
          out = await session(handle, node).remove(c, rows, [row.prefix], st.spacingMs, function (t) {
            if (gen === st.gen) text('console-remove-progress', t);
          }, false);
        } catch (e) {
          out = { outcome: 'error', text: 'something went wrong.' };
        } finally {
          deps.feed.release();
        }
      }
      if (end(gen)) finish(resultFor(out));
    }

    async function request() {
      var gen = st.gen, handle = st.handle, node = st.node;
      begin();
      var out;
      try {
        out = await session(handle, node).requestRemoval();
      } catch (e) {
        out = { outcome: 'error', text: 'something went wrong.' };
      }
      if (!end(gen)) return;
      if (out.outcome !== 'removal_requested') { finish(resultFor(out)); return; }
      done([requestedLine(out.report)]);
      deps.onRequested(node);
    }

    function go() {
      // st.asking: a press that came anyway, before the confirmation for the
      // entry now in st was drawn.
      if (st.running || st.held || st.asking || !st.row || !st.handle) return Promise.resolve();
      return st.row.who === 'own' ? request() : remove();
    }

    // hide closes the confirmation; a run still going ends unseen.
    function hide() {
      st.gen++;
      st.asking = false;
      st.handle = null;
      st.node = '';
      st.row = null;
      st.rows = [];
      st.observer = '';
      text('console-remove-progress', '');
      shown('console-remove-error', '');
      renderLines([]);
      show('console-remove', false);
    }

    $('console-remove-go').addEventListener('click', function () {
      go().catch(function () {
        st.running = false;
        deps.onRunning(false);
        renderControls();
        text('console-remove-progress', '');
        shown('console-remove-error', 'The removal stopped: something went wrong.');
      });
    });
    $('console-remove-cancel').addEventListener('click', function () {
      if (!st.running) hide();
    });

    return {
      offer: function (row, rows) { return offerFor(row, rows, deps.removeTarget); },
      ask: ask,
      hold: function (on) { st.held = !!on; renderControls(); },
      hide: hide,
    };
  }

  var api = { offerFor: offerFor, askText: askText, removalLines: removalLines, resultFor: resultFor, requestedLine: requestedLine, mount: mount };
  if (typeof window !== 'undefined') {
    window.MVRemove = api;
  } else if (typeof module !== 'undefined') {
    module.exports = api;
  }
})();
