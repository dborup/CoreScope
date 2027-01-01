/* enrol.js — the admin console's node and key screen
 * (docs/specs/gateway-downlink.md §10 and §11 step 1).
 *
 * Signed in, the console lists the account's repeaters with a verified link
 * (GET /api/console/nodes). A hand-over may name one, which is chosen
 * first; the chosen node's key is shown in full. The keys unlock with the
 * user's admin passkey (passkey.js), or with a new one made
 * here the first time; nothing else is asked. Unlocked, "Use my admin key
 * for this node" works out the passkey's key for the node and keeps its
 * record in this browser (keystore ensureKey), reports it to the account,
 * and shows the command the owner runs from their own admin client,
 * `setperm <key> 3`, with the key's fingerprint, the console's mark and the
 * signed-in companion on the same screen. The key counts as enrolled only
 * when an access list shows it.
 *
 * The account's other reports for the node are listed as "reported by
 * another admin passkey of this account, not checked here": the server's
 * records are the account's word, for display (§10).
 *
 * Under an existing key the access check screen (check.js) is shown
 * for the node; a check that enrols the key updates its status here, and
 * keys that locked during a check bring back the unlock form.
 *
 * Everything is set as text: the console's CSP requires Trusted Types.
 *
 * IIFE attaching window.MVEnrol; module.exports under Node.
 */
(function () {
  'use strict';

  var KEY_RE = /^[0-9a-f]{64}$/;
  var IDLE_POLL_MS = 5000;
  var MAX_NAME = 64; // code points shown of a node's advertised name
  // How far a node record's last timestamp may run ahead of this device's
  // clock before the screen says so. Commands in a burst take
  // last + 1 each, so a few seconds ahead is normal. A customizer value
  // later (rule 8).
  var CLOCK_SLACK_S = 60;
  // The locked screen's read of the account's reports: what waits for it
  // ("No admin passkey yet?", "Lost your admin passkey?") shows after this
  // at the latest.
  var HINT_READ_MS = 8000;

  // The owner's command for your admin key on the node (firmware:
  // `setperm {pubkey-hex} {permissions}`): 3 makes it admin, perms 0 removes
  // it.
  function setpermCommand(pubKey, perms) {
    if (typeof pubKey !== 'string' || !KEY_RE.test(pubKey)) throw new Error('a key is 64 lower-case hex digits');
    return 'setperm ' + pubKey + (perms === 0 ? ' 0' : ' 3');
  }

  // A text map's own entry for k, never an inherited property.
  function own(map, k, fallback) { return Object.prototype.hasOwnProperty.call(map, k) ? map[k] : fallback; }

  // This browser's own status of the key, from its record.
  var STATUS_TEXT = {
    pending: 'Not enrolled yet.',
    enrolled: 'Enrolled: an access list of the node showed this key as admin.',
    removal_requested: 'Removal requested: run the command below from your own admin client, then check that client\'s access ' +
      'list. To use this key again later, run it with 3 instead of 0.',
  };
  function statusText(status) { return own(STATUS_TEXT, status, 'Unknown status.'); }

  // The three steps before commands: 1 unlocked, 2 enrol the key (its
  // setperm command, run once), 3 Check access. The page marks step 2 as
  // where the user is; they show with no key yet ('') or a key not enrolled
  // yet.
  function showsSteps(status) {
    return status === '' || status === 'pending';
  }

  // The node header's mark for the key ('' for no key yet); '' to show none.
  var MARK_TEXT = { '': 'Not enrolled yet', pending: 'Not enrolled yet', enrolled: 'Enrolled', removal_requested: 'Removal requested' };
  function markText(status) { return own(MARK_TEXT, status, ''); }

  // An account's report of a key, as the account page words it (§11 step 5).
  var REPORT_TEXT = {
    pending: 'pending', enrolled: 'enrolled', removal_requested: 'removal requested',
    removed: 'removed (seen in the node\'s memory)',
  };
  function reportText(status) { return own(REPORT_TEXT, status, 'unknown'); }

  // The key store's and the passkey's errors (keystore.js, passkey.js).
  var ERROR_TEXT = {
    locked: 'The keys are locked. Unlock them to go on.',
    too_many_keys: 'This browser keeps as many nodes as it can.',
    no_identity: 'No admin key could be worked out for this node.',
    cancelled: 'The passkey prompt was closed. Try again when you are ready.',
    // Its first sentence is what the user guide quotes (owner-guide.md,
    // "Where to keep the admin passkey"); only stores tried are named.
    // Shown for a passkey just made and for one asked to unlock, so it
    // never says to delete the passkey: at unlock that could be the one
    // that holds the keys, used from a browser that gives no PRF result.
    no_prf: 'This passkey cannot make admin keys: it gives no PRF result. Use a passkey store that gives one, such as Apple ' +
      'Passwords; "Where to keep the admin passkey" in the user guide lists the stores tried. Bitwarden\'s passkeys give ' +
      'none yet: if its window opens, close it or choose your browser or device instead, and try again. If this admin ' +
      'passkey works on another device, unlock there instead.',
    bad_passkey_input: 'The passkey gave no usable result. Try again.',
    wrong_passkey: 'Another passkey answered. Try again with the one you just made.',
    prf_mismatch: 'The new admin passkey gave a different key when asked again, so the console does not use it. Try again, or ' +
      'use another admin passkey.',
    unsupported: 'This browser cannot make the admin passkey.',
    insecure_origin: 'The browser refused a passkey on this address.',
    no_webauthn: 'This browser has no passkeys.',
    insecure: 'Passkeys need a secure (https) address.',
    ip_origin: 'Passkeys need a host name, not an IP address.',
    failed: 'The passkey did not work. Try again.',
  };
  function errorText(e) {
    return own(ERROR_TEXT, e && e.code, 'Something went wrong. Try again.');
  }

  // Why the unlock card is not shown: the reason, then what it means.
  function unavailableText(code) {
    return errorText({ code: code }) + ' The admin console works out admin keys only from an admin passkey, so it cannot ' +
      'unlock them here.';
  }

  // The idle lock, as the unlocked bar says it.
  function idleText(ms) {
    var n = Math.max(1, Math.round(Number(ms) / 60000) || 0);
    return 'They lock after ' + n + (n === 1 ? ' minute' : ' minutes') + ' without a command, and when you leave the page.';
  }

  // A span of seconds in the largest whole unit that fits, about.
  function spanText(sec) {
    var units = [[86400, 'day'], [3600, 'hour'], [60, 'minute']];
    for (var i = 0; i < units.length; i++) {
      var n = Math.round(sec / units[i][0]);
      if (n >= 2 || i === units.length - 1) return 'about ' + Math.max(1, n) + ' ' + units[i][1] + (n === 1 ? '' : 's');
    }
    return '';
  }

  // The node record's last timestamp ahead of this device's clock (§10):
  // commands from here go on after it, which the node takes, but the node
  // then ignores the same key's commands from devices whose clocks are
  // behind it. '' when it is not ahead by more than CLOCK_SLACK_S.
  function clockText(last, nowSec) {
    if (!Number.isInteger(last) || typeof nowSec !== 'number' || !isFinite(nowSec)) return '';
    var ahead = last - nowSec;
    if (ahead <= CLOCK_SLACK_S) return '';
    return 'The last time this browser used for this node is ' + spanText(ahead) + ' ahead of this device\'s clock. ' +
      'Commands from here go on after it, and the node takes them. Commands from your other devices with this admin ' +
      'passkey may be ignored by the node until their clocks pass that time. Check this device\'s clock.';
  }

  // The account's reported keys for a node that may still be on it: every
  // status but removed.
  function liveReports(reports) {
    return (Array.isArray(reports) ? reports : []).filter(function (k) {
      return k && typeof k.key === 'string' && KEY_RE.test(k.key) && k.status !== 'removed';
    });
  }

  // While locked: the account already reported admin keys for the node, so
  // an admin passkey exists somewhere. A new one would give other keys,
  // which the node does not know.
  function reportedHint(n) {
    if (!(n > 0)) return '';
    return 'Your account has reported ' + (n === 1 ? 'an admin key' : n + ' admin keys') + ' for this node. If the admin ' +
      'passkey that made ' + (n === 1 ? 'it' : 'them') + ' is on this device, unlock with it: a new admin passkey gives a ' +
      'different key, which the node does not know.';
  }

  // The admin passkey's label: the day it was made, in this device's
  // calendar, so the password manager can tell several apart.
  function passkeyLabel(ms) {
    var d = new Date(ms);
    if (!isFinite(d.getTime())) return '';
    function two(n) { return (n < 10 ? '0' : '') + n; }
    return 'made ' + d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate());
  }

  // The checks before running setperm (§11 step 1), one per line.
  function checkItems(words, origin, companion) {
    return ['The console mark at the top reads "' + words + '".', 'This page\'s address is ' + origin + '.',
      'You are signed in as companion ' + companion + '.'];
  }

  // The node list from GET /api/console/nodes: well-formed entries only.
  function parseNodes(data) {
    var list = data && Array.isArray(data.nodes) ? data.nodes : [];
    var seen = {};
    return list.filter(function (n) {
      if (!n || typeof n.pubkey !== 'string' || !KEY_RE.test(n.pubkey) || seen[n.pubkey]) return false;
      seen[n.pubkey] = true;
      return true;
    }).map(function (n) {
      var name = typeof n.name === 'string' ? Array.from(n.name).slice(0, MAX_NAME).join('') : '';
      return { pubkey: n.pubkey, name: name };
    });
  }

  // The node to show first: the one the hand-over named if the account
  // has it, the only one if there is one, else none.
  function pickNode(nodes, wanted) {
    for (var i = 0; i < nodes.length; i++) if (nodes[i].pubkey === wanted) return wanted;
    return nodes.length === 1 ? nodes[0].pubkey : '';
  }

  function nodeOptionText(n) { return (n.name ? n.name + ' · ' : '') + n.pubkey.slice(0, 8); }

  // The account's reports of keys for this node that are not this
  // browser's own key: shown as reported, never checked here (§10).
  function otherReports(reports, ownPubKey) {
    return (Array.isArray(reports) ? reports : []).filter(function (k) {
      return k && typeof k.key === 'string' && KEY_RE.test(k.key) && k.key !== ownPubKey;
    });
  }

  // Whether the account has no report of your admin key yet.
  function needsReport(reports, ownPubKey) {
    if (!ownPubKey) return false;
    return !(Array.isArray(reports) ? reports : []).some(function (k) { return k && k.key === ownPubKey; });
  }

  // --- the screen ---

  // mount wires the node and key screen. deps: {api(method, path, body),
  // keys (MVKeyStore instance), KS (MVKeyStore), passkey (MVPasskey
  // instance), now() (ms, Date.now by default), me {companion, account},
  // mark {words}, persisted, wanted (node key from the hand-over or ''),
  // origin, onSignedOut(), makeCheck(onEnrolled(node), onLocked(),
  // onRequested(node), onPending(node)) → the
  // check screen {show(handle, node), hide()} or null, overview (the
  // chosen node's overview, overview.js: {show(pubKey), hide()}) or null,
  // onNode(node) (told the chosen node {pubkey, name} or null, for the top
  // bar's way back and the tabs) or none, onKeyStatus(node,
  // status) (told the key's status on the node each time it is read, for the
  // tabs' landing) or none}.
  // Returns {hide}.
  function mount(win, deps) {
    var doc = win.document;
    // previous: the admin passkey a node was last moved from, kept
    // unlocked with the current one so the next node moves without asking
    // for both again; prevEnrolled: it is enrolled on the chosen node.
    var st = { nodes: [], node: '', handle: null, previous: null, prevEnrolled: false, own: null, gen: 0, busy: false,
      commandOpen: false };
    var now = deps.now || Date.now;
    var check = typeof deps.makeCheck === 'function' ? deps.makeCheck(onEnrolled, onLocked, onRequested, onPending) : null;
    var overview = deps.overview;
    function $(id) { return doc.getElementById(id); }
    function show(id, on) { var e = $(id); if (e) e.hidden = !on; }
    function text(id, t) { var e = $(id); if (e) e.textContent = t; }
    function setKeys(state) { var r = $('console-admin'); if (r) r.setAttribute('data-keys', state); }
    function error(t) { text('console-key-error', t || ''); show('console-key-error', !!t); }
    // The key error sits under both cards, below the fold on a phone:
    // bring it into view after the tap that caused it.
    function errorInView() {
      var e = $('console-key-error');
      if (e && typeof e.scrollIntoView === 'function') e.scrollIntoView({ block: 'nearest' });
    }
    function busy(on, t) {
      st.busy = on;
      ['console-setup-go', 'console-unlock-go', 'console-create', 'console-lock'].forEach(function (id) {
        var b = $(id);
        if (b) b.disabled = on;
      });
      if (t !== undefined) text('console-key-note', t);
    }

    async function call(method, path, body, timeoutMs) {
      var r = await deps.api(method, path, body, timeoutMs);
      if (r.status === 401) {
        hide();
        deps.onSignedOut();
      }
      return r;
    }

    function renderNodes() {
      var sel = $('console-node');
      var opts = [];
      if (st.node === '') {
        var o = doc.createElement('option');
        o.value = '';
        o.textContent = 'Choose a repeater';
        opts.push(o);
      }
      st.nodes.forEach(function (n) {
        var o = doc.createElement('option');
        o.value = n.pubkey;
        o.textContent = nodeOptionText(n);
        opts.push(o);
      });
      sel.replaceChildren.apply(sel, opts);
      sel.value = st.node;
      text('console-node-key', st.node ? 'Node key: ' + st.node : '');
      show('console-node-key', !!st.node);
      if (overview) overview.show(st.node);
      if (typeof deps.onNode === 'function') {
        deps.onNode(st.nodes.filter(function (n) { return n.pubkey === st.node; })[0] || null);
      }
    }

    // The key area for the chosen node: set up, unlock, or the key itself.
    async function refresh() {
      var gen = ++st.gen;
      error('');
      text('console-key-note', '');
      ['console-setup-more', 'console-lost', 'console-unlock', 'console-setup-hint', 'console-unavailable', 'console-keys-bar',
        'console-key', 'console-enrol', 'console-reports', 'console-create'].forEach(function (id) {
        show(id, false);
      });
      keyState(null);
      if (check) check.hide();
      if (!st.node) return;
      if (st.handle && st.handle.isLocked()) st.handle = null;
      // Both stay unlocked only together.
      if (st.previous && (!st.handle || st.previous.isLocked())) {
        st.previous.lock();
        st.previous = null;
      }
      st.prevEnrolled = false;
      if (!st.handle) {
        setKeys('locked');
        var why = deps.passkey.unavailable();
        if (why) {
          text('console-unavailable', unavailableText(why));
          show('console-unavailable', true);
          return;
        }
        // "No admin passkey yet?" comes once the account's reports are read,
        // folded or not, so it does not jump under a tap.
        show('console-unlock', true);
        await showReportedHint(gen);
        if (gen === st.gen) {
          show('console-setup-more', true);
          show('console-lost', true);
        }
        return;
      }
      setKeys('unlocked');
      text('console-idle-note', idleText(deps.keys.idleMs));
      show('console-keys-bar', true);
      show('console-key', true);
      var own = null;
      try {
        var all = await st.handle.listKeys();
        own = all.filter(function (k) { return k.nodePub === st.node; })[0] || null;
        if (st.previous) {
          var before = await st.previous.listKeys();
          st.prevEnrolled = before.some(function (k) { return k.nodePub === st.node && k.status === 'enrolled'; });
        }
      } catch (e) {
        if (gen === st.gen) await lockedOrError(e);
        return;
      }
      if (gen !== st.gen) return;
      st.own = own;
      if (own) showKey(own);
      else {
        show('console-create', true);
        keyState('');
      }
      await showReports(gen);
    }

    // refresh from an event: a failure shows as an error, never as an
    // unhandled rejection; note is shown once the area is drawn.
    function rerender(note) {
      return refresh().then(function () {
        if (note) text('console-key-note', note);
      }, function (e) {
        error(errorText(e));
      });
    }

    async function lockedOrError(e) {
      if (e && e.code === 'locked') {
        st.handle = null;
        await refresh();
      }
      error(errorText(e));
    }

    // The key's status and the owner's command for it: enrol it, or remove
    // it once its removal was requested. Once enrolled, the command folds
    // behind a button: there is nothing left to run.
    // keyState: what the key's status shows beyond its card: the
    // steps before enrolment, the node header's mark, and the card folded
    // once enrolled. null: not known (locked, or no node).
    function keyState(status) {
      show('console-steps', showsSteps(status));
      var mark = status === null ? '' : markText(status);
      var m = $('console-node-status');
      if (m) {
        m.textContent = mark;
        m.setAttribute('data-status', status || 'none');
        m.hidden = !mark;
      }
      var card = $('console-enrol');
      if (card) card.setAttribute('data-status', status || 'none');
      show('console-enrol-title', status !== 'enrolled');
    }

    function showStatus(k) {
      keyState(k.status);
      text('console-key-status', statusText(k.status));
      text('console-setperm', setpermCommand(k.pubKey, k.status === 'removal_requested' ? 0 : 3));
      text('console-copy', 'Copy');
      st.commandOpen = false;
      showCommand(k.status === 'enrolled');
      renderMoveOffer(k);
    }

    // Moving: from this key once it is enrolled, or to it from the
    // previous admin passkey when that one is enrolled on the node.
    function renderMoveOffer(k) {
      var fromHere = k.status === 'enrolled';
      var fromPrevious = !fromHere && st.prevEnrolled && !!st.previous;
      show('console-move-offer', !!(check && check.move) && (fromHere || fromPrevious));
      text('console-move-open', fromHere ? 'Move to another admin passkey…' : 'Move from your previous admin passkey…');
    }

    function openMove() {
      if (st.busy || !check || !check.move || !st.handle || !st.own) return;
      var fromHere = st.own.status === 'enrolled';
      if (!fromHere && !(st.prevEnrolled && st.previous)) return;
      check.move({
        node: st.node, from: fromHere ? st.handle : st.previous, to: fromHere ? null : st.handle,
        newHandle: moveHandle, errorText: errorText, onMoved: moved,
      });
    }

    // From the move: the new key is the one in use, the one moved from
    // stays unlocked with it (any older one locks).
    function moved(to, from, note) {
      if (st.previous && st.previous !== from && st.previous !== to) st.previous.lock();
      st.previous = from;
      st.handle = to;
      rerender(note);
    }

    function showCommand(folded) {
      var b = $('console-show-command');
      show('console-show-command', folded);
      show('console-command', !folded || st.commandOpen);
      b.textContent = st.commandOpen ? 'Hide the setperm command' : 'Show the setperm command';
      b.setAttribute('aria-expanded', st.commandOpen ? 'true' : 'false');
    }

    function toggleCommand() {
      st.commandOpen = !st.commandOpen;
      showCommand(true);
    }

    function showKey(k) {
      showStatus(k);
      text('console-fingerprint', 'Key fingerprint: ' + k.fingerprint);
      var items = checkItems(deps.mark.words.join(' '), deps.origin, deps.me.companion).map(function (t) {
        var li = doc.createElement('li');
        li.textContent = t;
        return li;
      });
      var list = $('console-check');
      list.replaceChildren.apply(list, items);
      var clock = clockText(k.last, now() / 1000);
      text('console-clock', clock);
      show('console-clock', !!clock);
      show('console-enrol', true);
      if (typeof deps.onKeyStatus === 'function') deps.onKeyStatus(st.node, k.status);
      if (check && st.handle) check.show(st.handle, st.node, k.status);
    }

    // From the check screen: the key's status on node changed, so it follows
    // here (the key store already says so, and the next refresh reads it).
    function followStatus(node, status) {
      if (!st.own || st.node !== node) return;
      st.own = Object.assign({}, st.own, { status: status });
      showStatus(st.own);
    }
    function onEnrolled(node) { followStatus(node, 'enrolled'); }
    function onRequested(node) { followStatus(node, 'removal_requested'); }
    // The node logged the key in without admin, so it is pending again.
    function onPending(node) { followStatus(node, 'pending'); }

    // From the check screen: the keys locked during a check.
    function onLocked() {
      st.handle = null;
      rerender('The keys locked during the check. Unlock them to go on.');
    }

    // The account's reports for the node; reports your admin key when
    // the account has none of it.
    async function showReports(gen) {
      var r = await call('GET', '/api/console/nodes/' + st.node + '/admin-keys');
      if (gen !== st.gen || r.status === 401) return;
      if (r.status !== 200 || !r.data) {
        text('console-key-note', 'Could not read your account\'s reports for this node.');
        return;
      }
      var reports = Array.isArray(r.data.keys) ? r.data.keys : [];
      var own = st.own;
      if (own && needsReport(reports, own.pubKey)) {
        var w = await call('POST', '/api/console/nodes/' + st.node + '/admin-keys', { key: own.pubKey, status: own.status });
        if (gen !== st.gen || w.status === 401) return;
        text('console-key-note', w.status === 202 ? 'Recorded on your account.' :
          'Could not record the key on your account' + (w.data && typeof w.data.error === 'string' ? ': ' + w.data.error : '') +
          '. Its record stays in this browser.');
      }
      var others = otherReports(reports, own ? own.pubKey : '');
      var items = others.map(function (k) {
        var li = doc.createElement('li');
        li.textContent = deps.KS.fingerprint(k.key) + ' · ' + reportText(k.status) +
          ' · reported by another admin passkey of this account, not checked here';
        return li;
      });
      var list = $('console-report-list');
      list.replaceChildren.apply(list, items);
      show('console-reports', items.length > 0);
    }

    // While locked: the account's reports for the node, read without the
    // keys. Any key that may still be on the node folds "Make" away and
    // says to unlock instead. A failed read says nothing.
    async function showReportedHint(gen) {
      var r;
      try {
        r = await call('GET', '/api/console/nodes/' + st.node + '/admin-keys', undefined, HINT_READ_MS);
      } catch (e) {
        return; // offline or timed out: no hint, and the screen goes on
      }
      if (gen !== st.gen || r.status !== 200 || !r.data) return;
      var hint = reportedHint(liveReports(r.data.keys).length);
      text('console-setup-hint', hint);
      show('console-setup-hint', !!hint);
      if (hint) $('console-setup-more').open = false;
    }

    // An unlocked handle from the admin passkey: kind 'make' makes one,
    // 'use' asks for one. The passkey's prompt comes in this call, while the
    // tap is fresh; its PRF bytes go straight to the key store, which wipes
    // them. Resolves {handle}, or {made: true} when a passkey was made but
    // gave no PRF bytes yet. confirm: a new passkey is asked for again
    // before it counts (passkey.js register).
    function handleFrom(kind, confirm) {
      var ask = kind === 'make'
        ? deps.passkey.register(passkeyLabel(now()), !!confirm).then(function (r) { return r.prf; })
        : deps.passkey.unlock();
      return ask.then(function (prf) {
        if (!prf) return { made: true };
        return deps.keys.unlock(deps.me.account, prf).then(function (h) { return { handle: h }; });
      });
    }

    // The move's: it removes the old key once the new one is
    // admin, so a new passkey must be one this device can use again.
    function moveHandle(kind) { return handleFrom(kind, true); }

    // From a tap on "Make an admin passkey" or "Unlock".
    async function withPasskey(kind, note) {
      if (st.busy) return;
      var got = handleFrom(kind);
      error('');
      busy(true, note);
      var later = '';
      try {
        var r = await got;
        if (r.handle) st.handle = r.handle;
        else later = 'The admin passkey is made. Tap "Unlock with admin passkey" to finish.';
      } catch (e) {
        busy(false, '');
        error(errorText(e));
        errorInView();
        return;
      }
      busy(false, '');
      await rerender(later);
    }
    function setup() { return withPasskey('make', 'Making your admin passkey…'); }
    function unlock() { return withPasskey('use', 'Unlocking…'); }

    async function create() {
      if (st.busy || !st.handle || !st.node) return;
      busy(true, 'Working out the key…');
      try {
        await st.handle.ensureKey(st.node);
      } catch (e) {
        busy(false, '');
        await lockedOrError(e);
        return;
      }
      busy(false, '');
      await refresh();
    }

    function lock() {
      [st.handle, st.previous].forEach(function (h) { if (h) h.lock(); });
      st.handle = null;
      st.previous = null;
      rerender('Locked.');
    }

    async function copy() {
      var cmd = $('console-setperm').textContent;
      try {
        await win.navigator.clipboard.writeText(cmd);
        text('console-copy', 'Copied');
      } catch (e) {
        text('console-copy', 'Copy');
        text('console-key-note', 'Copying did not work. Select the command and copy it by hand.');
      }
    }

    function onSubmit(id, fn) {
      $(id).addEventListener('submit', function (ev) { ev.preventDefault(); fn(); });
    }
    onSubmit('console-setup', setup);
    onSubmit('console-unlock', unlock);
    $('console-create').addEventListener('click', create);
    $('console-lock').addEventListener('click', lock);
    $('console-copy').addEventListener('click', copy);
    $('console-show-command').addEventListener('click', toggleCommand);
    $('console-move-open').addEventListener('click', openMove);
    $('console-node').addEventListener('change', function () {
      st.node = $('console-node').value;
      st.own = null;
      renderNodes();
      rerender('');
    });
    // The handle locks itself after adminIdleMinutes without a command, and
    // on pagehide; the screen follows within IDLE_POLL_MS.
    var poll = win.setInterval(function () {
      if (st.handle && st.handle.isLocked()) {
        st.handle = null;
        rerender('The keys locked after a while without a command.');
      } else if (st.previous && st.previous.isLocked()) {
        rerender('Your previous admin passkey locked after a while without a command.');
      }
    }, IDLE_POLL_MS);
    win.addEventListener('pageshow', function (ev) { if (ev.persisted) rerender(''); });

    function hide() {
      win.clearInterval(poll);
      [st.handle, st.previous].forEach(function (h) { if (h) h.lock(); });
      st.handle = null;
      st.previous = null;
      st.gen++;
      if (check) check.hide();
      if (overview) overview.hide();
      show('console-admin', false);
      // The unlocked bar sits in the header, outside the admin part.
      show('console-keys-bar', false);
    }

    async function load() {
      show('console-about', !deps.persisted);
      // A browser that already keeps a node record most likely has an admin
      // passkey: making one is then folded away. Not secret, only a hint.
      var seen = false;
      try { seen = await deps.keys.hasNodeRecords(); } catch (e) { seen = false; }
      $('console-setup-more').open = !seen;
      var r = await call('GET', '/api/console/nodes');
      if (r.status === 401) return;
      show('console-admin', true);
      if (r.status !== 200) {
        text('console-node-note', 'Could not read your repeaters. Reload the page to try again.');
        show('console-node-note', true);
        return;
      }
      st.nodes = parseNodes(r.data);
      st.node = pickNode(st.nodes, deps.wanted);
      var notes = [];
      if (deps.wanted && st.node !== deps.wanted) {
        notes.push('The node in the link (' + deps.wanted.slice(0, 8) + '…) is not one of this account\'s repeaters with a verified link.');
      }
      if (st.nodes.length === 0) {
        notes.push('This account has no repeater with a verified link. Link one on your account page in CoreScope first.');
      }
      text('console-node-note', notes.join(' '));
      show('console-node-note', notes.length > 0);
      show('console-node-pick', st.nodes.length > 0);
      if (st.nodes.length > 0) renderNodes();
      await refresh();
    }

    load().catch(function () {
      text('console-node-note', 'The admin screen could not start. Reload the page to try again.');
      show('console-node-note', true);
    });
    return { hide: hide };
  }

  var api = {
    setpermCommand: setpermCommand, statusText: statusText, showsSteps: showsSteps, markText: markText,
    reportText: reportText, errorText: errorText, unavailableText: unavailableText, idleText: idleText,
    clockText: clockText, checkItems: checkItems, liveReports: liveReports, reportedHint: reportedHint,
    passkeyLabel: passkeyLabel, parseNodes: parseNodes, pickNode: pickNode,
    nodeOptionText: nodeOptionText, otherReports: otherReports, needsReport: needsReport, mount: mount,
  };
  if (typeof window !== 'undefined') {
    window.MVEnrol = api;
  } else if (typeof module !== 'undefined') {
    module.exports = api;
  }
})();
