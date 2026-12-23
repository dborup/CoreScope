/* === CoreScope — account-links.js (#1018 M2a) === */
'use strict';

// Node links on the account page: link repeaters and room servers you
// control with one code (the manual proof: the code in each node's name and
// an advert from each), the owner card per node with its anonymous
// co-owners, leaving, the public opt-in (owner list and node page count,
// #1114 M2), objections to
// the administrator, and the notices. Also the node page's public owner
// count.
//
// Server contract (cmd/server/accounts_links.go):
//   POST   /api/account/links {pubkeys}            → 202 {requestId, code, expiresAt, nodes:[{pubkey, name, nameBudgetBytes, suggestedName}]}
//                                                     404 unknown/hidden/not a repeater or room · 409 at the cap / already an owner · 429
//   GET    /api/account/links/requests/{id}        → {status: queued|pending|error, error, expiresAt, nodes:[{pubkey, status: pending|linked|expired|refused, refusal}]}
//   DELETE /api/account/links/{pubkey}             → 202 {requestId} (leave; never budget-blocked)
//   POST   /api/account/links/{pubkey}/visibility  {showPublic, consent} → 202 {requestId}
//                                                     consent 1 = the owner-list label (#1114); 400 for consent with showPublic false
//   POST   /api/account/notices/read {noticeId}    → 202 {requestId}
//   POST   /api/account/objections {linkId, reason, note} → 202 {requestId} · 403 not allowed · 409 already open
//   POST   /api/account/objections/{id}/withdraw   → 202 {requestId}
//   GET    /api/account/requests/{id}              → {status: queued|done|error, error}
//   A 202 means queued, not applied: the ingestor applies the write on its
//   next tick, or refuses it. So the page waits for the request's "done"
//   before it re-reads the account and says it worked (review PR#1062 F2).
//   GET    /api/nodes/{pubkey}/owners              → {verifiedOwners}  (public)
// GET /api/account carries links (each with coOwners), notices and
// unreadNotices.
//
// Node names and every other server string reach the page through
// textContent or a non-URL attribute only. The pending link (request id,
// code, the per-node names) is kept in sessionStorage so a reload resumes
// it; never in the URL. The pure helpers have no DOM or network access and
// are tested in Node (test-1018-m2a-links.js).

(function (root) {
  var PENDING_KEY = 'meshcore-account-link';
  var LINK_ROLES = { repeater: true, room: true };
  var REASONS = [
    ['not_an_owner', 'I don’t know who this is'],
    ['default_password', 'The node may still have the factory admin password'],
    ['other', 'Something else']
  ];

  // ── Pure helpers ──────────────────────────────────────────────────────

  function tierLabel(tier) {
    return tier === 'self_reported' ? 'Admin login (self-reported)' : 'Verified owner';
  }

  // #1114 M2: the public opt-in, under the owner-list label. Only an opt-in
  // given under this label (showPublicConsent 1) puts the owner on the
  // public owner list; one given under the old "Show 'N verified owners'"
  // label (consent 0) does not (owner decision on the #1115 review), so the
  // box is ticked only for consent 1 and an old opt-in is told apart.
  var VISIBILITY_LABEL = 'Show me as an owner of this node publicly (owner list and the node page count)';
  var CONSENT_OWNER_LIST = 1;

  function visibilityState(l) {
    var on = !!(l && l.showPublic);
    var listed = on && Number(l.showPublicConsent) === CONSENT_OWNER_LIST;
    return { checked: listed, legacy: on && !listed };
  }

  // visibilityBody is the POST body: an opt-out carries no consent (the
  // server refuses consent 1 with showPublic false, so none is sent).
  function visibilityBody(checked) {
    return checked ? { showPublic: true, consent: CONSENT_OWNER_LIST } : { showPublic: false };
  }

  // Offered to both tiers (owner decision 1 on #1114).
  function visibilityOffered(l) {
    return !!(l && (l.tier === 'verified' || l.tier === 'self_reported'));
  }

  // linkable is the account's My nodes that can be linked: repeaters and
  // rooms it does not verifiably own yet. myNodes is the server's list (it
  // has the roles); liveKeys, when given, is MyNodes' list as it is now, so
  // a node removed on this page goes at once, before the server's list
  // follows (review PR#1062 F4).
  function linkable(myNodes, links, liveKeys) {
    var owned = {};
    (links || []).forEach(function (l) { if (l && l.tier === 'verified') owned[l.pubkey] = true; });
    var live = null;
    if (Array.isArray(liveKeys)) {
      live = {};
      liveKeys.forEach(function (k) { live[String(k).toLowerCase()] = true; });
    }
    return (Array.isArray(myNodes) ? myNodes : []).filter(function (n) {
      return n && typeof n.pubkey === 'string' && LINK_ROLES[String(n.role || '').toLowerCase()] && !owned[n.pubkey] &&
        (!live || live[n.pubkey.toLowerCase()]);
    });
  }

  // chip is a node's state in the linking flow.
  function chip(status, refusal) {
    switch (status) {
      case 'linked': return { text: 'Linked', kind: 'success', done: true };
      case 'pending': return { text: 'Waiting for its advert', kind: 'info', done: false };
      case 'expired': return { text: 'Code expired', kind: 'warn', done: true };
      case 'refused':
        return { text: refusal === 'rate' ? 'Refused: too many new owners today' : 'Refused: the node has the maximum number of owners', kind: 'error', done: true };
      default: return { text: 'Registering…', kind: 'info', done: false };
    }
  }

  // batchDone: every node of a link request is decided (or the request was
  // refused as a whole).
  function batchDone(st) {
    if (!st) return false;
    if (st.status === 'error') return true;
    if (st.status !== 'pending' || !Array.isArray(st.nodes) || !st.nodes.length) return false;
    for (var i = 0; i < st.nodes.length; i++) if (!chip(st.nodes[i].status, st.nodes[i].refusal).done) return false;
    return true;
  }

  function issueError(err) {
    var st = err && err.status;
    if (st === 404) return 'One of these is not a repeater or room server heard here. Send an advert from it, then try again.';
    if (st === 409) return err.message || 'One of these nodes cannot get another owner right now.';
    if (st === 429) return 'Too many link codes right now. Try again later.';
    if (st === 503) return 'Linking is not available right now. Try again in a few minutes.';
    if (st === 400) return err.message || 'Choose at least one node.';
    return 'The code could not be issued.';
  }

  // cliLines are the commands for one node: set the name, send an advert.
  // The owner runs them on the node (USB, or remote admin in the app).
  function cliLines(node) {
    return ['set name ' + node.suggestedName, 'advert'];
  }

  // cliNameProblem: the repeater CLI's `set name` refuses these characters
  // (firmware src/helpers/CommonCLI.cpp isValidName :22-28, set name :523-530).
  function cliNameProblem(name) { return /[\[\]\\:,?*]/.test(String(name || '')); }

  // rosterSummary: "Only you", or "3 co-owners (2 verified, 1 self-reported)".
  function rosterSummary(coOwners) {
    var list = Array.isArray(coOwners) ? coOwners : [];
    if (!list.length) return 'You are the only owner.';
    var v = 0, s = 0;
    list.forEach(function (c) { if (c.tier === 'self_reported') s++; else v++; });
    var parts = [];
    if (v) parts.push(v + ' verified');
    if (s) parts.push(s + ' self-reported');
    return list.length + ' co-owner' + (list.length === 1 ? '' : 's') + ' (' + parts.join(', ') + ')';
  }

  // The account pages' one date format (account.js, #1170 I2).
  function fmtDate(ms) { return root.Account.dateText(ms); }

  // noticeText is a notice in the owner's words. Other owners are never
  // named.
  function noticeText(n) {
    var node = (n && n.nodeName) || 'your node';
    switch (n && n.kind) {
      case 'co_owner_added':
        return 'A new co-owner was added to ' + node + ' on ' + fmtDate(n.createdAt) + ' (' + tierLabel(n.tier).toLowerCase() +
          '). If you don’t know who this is, you can object.';
      case 'co_owner_left': return 'A co-owner left ' + node + '.';
      case 'link_removed_by_admin': return 'The administrator removed you as an owner of ' + node + '.';
      case 'evicted_at_cap': return 'Your self-reported link to ' + node + ' was replaced by a verified owner: the node has the maximum number of owners.';
      case 'objection_opened': return 'Another owner of ' + node + ' objected to you as an owner. The administrator will decide.';
      case 'objection_decided':
        return 'The administrator decided your objection about ' + node + ': the co-owner was ' + (n.outcome === 'upheld' ? 'removed' : 'kept') + '.';
    }
    return 'Something changed on ' + node + '.';
  }

  // writeOutcome maps the status of a queued account write (GET
  // /api/account/requests/{id}) to the page. Only the ingestor's "done" is
  // success; "error" carries its reason (an objection already open, one
  // that is no longer open, …). Anything else once the poll has ended (its
  // 404 "gone", its give-up, no request id) is unknown: not confirmed.
  function writeOutcome(st) {
    var s = st && st.status;
    if (s === 'done') return { done: true, ok: true, unknown: false, error: '' };
    if (s === 'queued') return { done: false, ok: false, unknown: false, error: '' };
    if (s === 'error') return { done: true, ok: false, unknown: false, error: st.error ? String(st.error) : '' };
    return { done: true, ok: false, unknown: true, error: '' };
  }

  function objectionValid(reason, note) {
    var okReason = REASONS.some(function (r) { return r[0] === reason; });
    var len = Array.from ? Array.from(String(note || '')).length : String(note || '').length;
    return okReason && len <= 200;
  }

  function pendingUsable(p, nowMs) {
    return !!(p && typeof p.requestId === 'string' && typeof p.code === 'string' && Array.isArray(p.nodes) && p.expiresAt > nowMs);
  }

  // ── DOM helpers ───────────────────────────────────────────────────────

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function button(text, cls, testid) {
    var b = el('button', cls || 'btn btn-secondary', text);
    b.type = 'button';
    if (testid) b.setAttribute('data-testid', testid);
    return b;
  }
  function status(line, text, kind) {
    line.textContent = text || '';
    line.setAttribute('data-kind', kind || 'info');
  }
  function copyText(text, btn) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { btn.textContent = 'Copied'; }, function () {});
    }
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

  // ── The account page's sections ───────────────────────────────────────

  // render fills host with the owned nodes, the linking flow and the
  // notices. deps: { call, account, adminConsole, myNodeKeys,
  // myNodesSyncing, refresh(flash), poll, stopPoll, waitApplied(id,
  // onDone), flash }; adminConsole is Account.adminConsole();
  // myNodeKeys is MyNodes' keys now (see linkable), myNodesSyncing says a
  // My nodes change is still queued; flash ({text, kind}) is the outcome
  // of the write that led to this render, shown in the status line.
  function render(host, deps) {
    host.textContent = '';
    var acc = deps.account;
    var links = el('section', 'acct-section');
    links.id = 'acct-links';
    links.setAttribute('data-testid', 'account-links');
    links.appendChild(el('h2', 'acct-h2', 'Nodes you own'));
    links.appendChild(el('p', 'acct-note', 'Prove that you control a repeater or room server: put a code in its name and send an advert. Nobody else can see that you own it unless you choose to show it below.'));
    var line = el('p', 'acct-status');
    line.setAttribute('aria-live', 'polite');
    line.setAttribute('data-testid', 'account-links-status');
    if (deps.flash && deps.flash.text) status(line, deps.flash.text, deps.flash.kind);
    var list = el('ul', 'acct-links-list');
    (acc.links || []).forEach(function (l) { list.appendChild(ownerCard(l, deps, line)); });
    if (list.children.length) links.appendChild(list);
    // One-click linking (account-oneclick.js, #1018 M2b) sits next to the
    // manual flow; it shows nothing without the companion transport.
    if (root.AccountOneClick) {
      root.AccountOneClick.render(links, { call: deps.call, account: acc, myNodeKeys: deps.myNodeKeys, refresh: deps.refresh, waitApplied: deps.waitApplied });
    }
    var flow = el('div', 'acct-link-flow');
    flow.setAttribute('data-testid', 'account-link-flow');
    links.appendChild(flow);
    links.appendChild(line);
    host.appendChild(links);
    var p = readPending();
    if (pendingUsable(p, Date.now())) renderCode(flow, p, deps);
    else { writePending(null); renderPicker(flow, deps, line); }
    host.appendChild(noticesSection(acc, deps, line));
  }

  // afterWrite waits until the ingestor has applied a queued write (res is
  // the 202's {requestId}), then re-reads the account and shows the outcome:
  // texts.done when it was applied, texts.failed with the ingestor's reason
  // when it was refused. restore re-enables the control, for when the
  // re-read fails and the page is not drawn again.
  function afterWrite(res, deps, line, texts, restore) {
    deps.waitApplied(res && res.requestId, function (st) {
      var o = writeOutcome(st);
      var flash = o.ok ? { text: texts.done || '', kind: 'success' }
        : o.unknown ? { text: 'Not confirmed yet: the server has not applied it. Reload the page in a moment.', kind: 'warn' }
        : { text: texts.failed + (o.error ? ': ' + o.error + '.' : '.'), kind: 'error' };
      status(line, flash.text, flash.kind);
      if (restore) restore();
      deps.refresh(flash);
    });
  }

  // queueWrite shows texts.waiting at the tap, not when the 202 arrives
  // (review PR#1062 N6), then sends the write (send() → the 202) and waits
  // for it with afterWrite. A send that fails calls restore and onFail(err).
  function queueWrite(deps, line, texts, send, restore, onFail) {
    status(line, texts.waiting, 'info');
    send().then(function (res) { afterWrite(res, deps, line, texts, restore); }, function (err) {
      if (restore) restore();
      onFail(err);
    });
  }

  // editStationHref is the node page's owner section with Edit open
  // (#1306 M2: &edit=1); the key is encoded, so no markup and no scheme
  // can reach the hash link.
  function editStationHref(pubkey) {
    return '#/nodes/' + encodeURIComponent(String(pubkey)) + '?section=node-antenna&edit=1';
  }

  function ownerCard(l, deps, line) {
    var li = el('li', 'acct-owner-card');
    li.setAttribute('data-testid', 'account-owner-card');
    li.setAttribute('data-pubkey', l.pubkey);
    var head = el('div', 'acct-owner-head');
    var a = el('a', 'acct-owner-name', l.name || String(l.pubkey).slice(0, 12));
    a.setAttribute('href', '#/nodes/' + encodeURIComponent(l.pubkey));
    head.appendChild(a);
    var badge = el('span', 'acct-tier', tierLabel(l.tier));
    badge.setAttribute('data-tier', l.tier);
    head.appendChild(badge);
    li.appendChild(head);
    li.appendChild(el('p', 'acct-muted acct-owner-meta', 'Linked ' + fmtDate(l.linkedAt) + '. ' + rosterSummary(l.coOwners)));
    if (l.objectionOpen) {
      var warn = el('p', 'acct-owner-warn', 'Another owner objected to you as an owner. The administrator will decide.');
      warn.setAttribute('data-testid', 'account-objection-against');
      li.appendChild(warn);
    }
    if ((l.coOwners || []).length) {
      var ul = el('ul', 'acct-coowners');
      l.coOwners.forEach(function (c) { ul.appendChild(coOwnerRow(l, c, deps, line)); });
      li.appendChild(ul);
    }
    var actions = el('div', 'acct-actions');
    // #1018 M2d: the owner edits the station data on the node page, with
    // no code and no advert; Edit opens there at once (#1306 M2).
    // editStationHref encodes the key: the link is always #/nodes/….
    var href = editStationHref(l.pubkey);
    var edit = el('a', 'btn btn-primary acct-edit-station', 'Edit station data');
    edit.setAttribute('href', href);
    edit.setAttribute('data-testid', 'account-edit-station');
    actions.appendChild(edit);
    if (visibilityOffered(l)) actions.appendChild(visibilityControl(l, deps, line));
    var leave = button('Leave', 'btn btn-secondary acct-btn-danger', 'account-leave');
    leave.setAttribute('aria-label', 'Stop being an owner of ' + (l.name || 'this node'));
    leave.addEventListener('click', function () {
      if (leave.getAttribute('data-confirm') !== 'yes') {
        leave.setAttribute('data-confirm', 'yes');
        leave.textContent = 'Confirm leave';
        return;
      }
      leave.disabled = true;
      queueWrite(deps, line, {
        waiting: 'Leaving…',
        done: 'You left ' + (l.name || 'the node') + '. The other owners are told.',
        failed: 'Leaving did not work'
      }, function () {
        return deps.call('DELETE', '/account/links/' + encodeURIComponent(l.pubkey));
      }, function () { leave.disabled = false; }, function () {
        status(line, 'Leaving did not work. Try again.', 'error');
      });
    });
    actions.appendChild(leave);
    li.appendChild(actions);
    // The admin console's reports for this node, closed until opened
    // (account-adminkeys.js).
    if (root.AccountAdminKeys) root.AccountAdminKeys.mount(li, l, deps);
    return li;
  }

  // visibilityControl is the opt-in checkbox, plus, for an opt-in given
  // under the old label, a line that says so and a way to withdraw it.
  function visibilityControl(l, deps, line) {
    var st = visibilityState(l);
    var wrap = el('div', 'acct-visibility');
    var lab = el('label', 'acct-check');
    var box = el('input');
    box.type = 'checkbox';
    box.checked = st.checked;
    box.setAttribute('data-testid', 'account-show-public');
    lab.appendChild(box);
    lab.appendChild(document.createTextNode(' ' + VISIBILITY_LABEL));
    wrap.appendChild(lab);
    function send(checked, restore, onFail) {
      queueWrite(deps, line, {
        waiting: 'Saving…',
        done: checked ? 'Saved: you are shown as an owner of this node on the public owner list.' : 'Saved: you are not shown publicly as an owner of this node.',
        failed: 'That did not save'
      }, function () {
        return deps.call('POST', '/account/links/' + encodeURIComponent(l.pubkey) + '/visibility', visibilityBody(checked));
      }, restore, onFail);
    }
    box.addEventListener('change', function () {
      box.disabled = true;
      send(box.checked, function () { box.disabled = false; }, function () {
        box.checked = !box.checked;
        status(line, 'That did not save. Try again.', 'error');
      });
    });
    if (st.legacy) {
      var note = el('p', 'acct-muted acct-legacy-public', 'You chose earlier to show only the “N verified owners” count on the node page. That does not put you on the owner list. ');
      note.setAttribute('data-testid', 'account-show-public-legacy');
      var stop = button('Stop showing the count', 'btn btn-secondary', 'account-show-public-stop');
      stop.addEventListener('click', function () {
        stop.disabled = true;
        send(false, function () { stop.disabled = false; }, function () { status(line, 'That did not save. Try again.', 'error'); });
      });
      note.appendChild(stop);
      wrap.appendChild(note);
    }
    return wrap;
  }

  function coOwnerRow(l, c, deps, line) {
    var li = el('li', 'acct-coowner');
    li.setAttribute('data-testid', 'account-coowner');
    li.appendChild(el('span', 'acct-coowner-label', c.label));
    li.appendChild(el('span', 'acct-muted', ' · ' + tierLabel(c.tier) + ' · since ' + fmtDate(c.linkedAt)));
    if (c.myObjection) {
      var w = button('Withdraw objection', 'btn btn-secondary', 'account-withdraw');
      w.addEventListener('click', function () {
        w.disabled = true;
        queueWrite(deps, line, { waiting: 'Withdrawing…', done: 'Objection withdrawn.', failed: 'The objection was not withdrawn' }, function () {
          return deps.call('POST', '/account/objections/' + encodeURIComponent(c.myObjection) + '/withdraw');
        }, function () { w.disabled = false; }, function () { status(line, 'That did not work. Try again.', 'error'); });
      });
      li.appendChild(el('span', 'acct-chip', 'Objection open'));
      li.appendChild(w);
    } else if (c.canObject) {
      var o = button('Object', 'btn btn-secondary', 'account-object');
      o.setAttribute('aria-label', 'Object to ' + c.label + ' of ' + (l.name || 'this node'));
      o.addEventListener('click', function () { objectForm(li, c, deps, line, o); });
      li.appendChild(o);
    }
    return li;
  }

  function objectForm(li, c, deps, line, opener) {
    opener.hidden = true;
    var form = el('form', 'acct-object-form');
    form.setAttribute('data-testid', 'account-object-form');
    var fs = el('fieldset', 'acct-fieldset');
    fs.appendChild(el('legend', null, 'Why do you object to ' + c.label + '?'));
    REASONS.forEach(function (r, i) {
      var lab = el('label', 'acct-radio');
      var input = el('input');
      input.type = 'radio';
      input.name = 'acct-reason-' + c.linkId;
      input.value = r[0];
      input.checked = i === 0;
      lab.appendChild(input);
      lab.appendChild(document.createTextNode(' ' + r[1]));
      fs.appendChild(lab);
    });
    form.appendChild(fs);
    var noteLab = el('label', 'acct-label', 'Note for the administrator (optional, not shown to anyone else)');
    var note = el('textarea', 'acct-input acct-note-input');
    note.maxLength = 200;
    note.rows = 2;
    note.id = 'acct-note-' + c.linkId;
    noteLab.htmlFor = note.id;
    form.appendChild(noteLab);
    form.appendChild(note);
    var row = el('div', 'acct-actions');
    var send = el('button', 'btn btn-primary', 'Send objection');
    send.type = 'submit';
    send.setAttribute('data-testid', 'account-object-send');
    var cancel = button('Cancel');
    row.appendChild(send);
    row.appendChild(cancel);
    form.appendChild(row);
    cancel.addEventListener('click', function () { form.remove(); opener.hidden = false; });
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var reason = (form.querySelector('input[type=radio]:checked') || {}).value;
      if (!objectionValid(reason, note.value)) { status(line, 'Choose a reason; the note is at most 200 characters.', 'error'); return; }
      send.disabled = true;
      queueWrite(deps, line, { waiting: 'Sending the objection…', done: 'Objection sent to the administrator.', failed: 'The objection was not sent' }, function () {
        return deps.call('POST', '/account/objections', { linkId: c.linkId, reason: reason, note: note.value.trim() });
      }, function () { send.disabled = false; }, function (err) {
        status(line, err && err.status === 409 ? 'You already have an open objection to this owner.' : err && err.status === 403 ? 'You cannot object to this owner (only owners who were there first can, within ' +
          ((deps.account.limits && deps.account.limits.objectionDays) || 30) + ' days).' : 'The objection could not be sent.', 'error');
      });
    });
    li.appendChild(form);
    if (typeof form.scrollIntoView === 'function') form.scrollIntoView({ block: 'nearest' });
  }

  // renderPicker: tick repeaters and rooms from My nodes, get one code.
  function renderPicker(flow, deps, line) {
    flow.textContent = '';
    var acc = deps.account;
    var max = (acc.limits && acc.limits.maxNodesPerCode) || 20;
    var cands = linkable(acc.myNodes, acc.links, deps.myNodeKeys);
    flow.appendChild(el('h3', 'acct-h3', 'Link a node'));
    if (!cands.length) {
      // A My nodes change the server has not applied yet: the list follows
      // once it has (account.js re-reads the account then).
      flow.appendChild(el('p', 'acct-muted', deps.myNodesSyncing ? 'Saving your My nodes list…'
        : 'Add your repeaters and room servers to My nodes first (search on Home → My Mesh), then link them here.'));
      return;
    }
    var want = hashParam('node');
    var form = el('form', 'acct-pick-form');
    var fs = el('fieldset', 'acct-fieldset');
    fs.appendChild(el('legend', null, 'Which nodes? One code covers up to ' + max + '.'));
    cands.forEach(function (n) {
      var lab = el('label', 'acct-check acct-pick-node');
      var box = el('input');
      box.type = 'checkbox';
      box.value = n.pubkey;
      box.checked = want && want.toLowerCase() === n.pubkey;
      box.setAttribute('data-testid', 'account-link-pick');
      lab.appendChild(box);
      lab.appendChild(document.createTextNode(' ' + (n.name || String(n.pubkey).slice(0, 12))));
      lab.appendChild(el('span', 'acct-muted', ' ' + n.role));
      fs.appendChild(lab);
    });
    form.appendChild(fs);
    var go = el('button', 'btn btn-primary', 'Get one code');
    go.type = 'submit';
    go.setAttribute('data-testid', 'account-link-get-code');
    form.appendChild(go);
    function picked() { return Array.prototype.map.call(form.querySelectorAll('input[type=checkbox]:checked'), function (b) { return b.value; }); }
    function update() {
      var n = picked().length;
      go.disabled = n === 0 || n > max;
      go.textContent = n > 1 ? 'Get one code for ' + n + ' nodes' : 'Get one code';
    }
    form.addEventListener('change', update);
    update();
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var keys = picked();
      if (!keys.length) return;
      go.disabled = true;
      deps.call('POST', '/account/links', { pubkeys: keys }).then(function (res) {
        var p = { requestId: res.requestId, code: res.code, expiresAt: res.expiresAt, nodes: res.nodes || [] };
        writePending(p);
        renderCode(flow, p, deps);
      }, function (err) {
        go.disabled = false;
        status(line, issueError(err), 'error');
      });
    });
    flow.appendChild(form);
  }

  // renderCode: one row per node with its commands and a state chip; the
  // page polls the one request.
  function renderCode(flow, p, deps) {
    flow.textContent = '';
    var box = el('div', 'acct-link-code');
    box.setAttribute('data-testid', 'account-link-code');
    box.appendChild(el('h3', 'acct-h3', 'Your link code'));
    var code = el('p', 'acct-code', p.code);
    code.setAttribute('data-testid', 'account-link-code-value');
    box.appendChild(code);
    box.appendChild(el('p', 'acct-note', 'For each node: run these two commands on it (over USB, or in the MeshCore app’s remote admin). Once it says Linked, give it its old name back and, a few seconds later, send one more advert. The code works for 24 hours.'));
    box.appendChild(el('p', 'acct-note', 'Still using the factory admin password “password”? Anyone in radio range can then take control of the node: change it with the command password <new>.'));
    var rows = el('ol', 'acct-link-rows');
    var chips = {};
    p.nodes.forEach(function (n) {
      var li = el('li', 'acct-link-row');
      li.setAttribute('data-testid', 'account-link-row');
      li.setAttribute('data-pubkey', n.pubkey);
      li.appendChild(el('strong', 'acct-link-node', n.name || String(n.pubkey).slice(0, 12)));
      if (cliNameProblem(n.suggestedName)) {
        li.appendChild(el('p', 'acct-owner-warn', 'The node’s CLI refuses names with [ ] \\ : , ? or *: set a shorter name without them that keeps the code as its own word.'));
      }
      cliLines(n).forEach(function (cmd) {
        var r = el('div', 'acct-name-row');
        var c = el('code', 'acct-name', cmd);
        c.setAttribute('data-testid', 'account-link-cmd');
        r.appendChild(c);
        var b = button('Copy', 'btn btn-secondary acct-copy');
        b.setAttribute('aria-label', 'Copy: ' + cmd);
        b.addEventListener('click', function () { copyText(cmd, b); });
        r.appendChild(b);
        li.appendChild(r);
      });
      var ch = el('span', 'acct-chip');
      ch.setAttribute('data-testid', 'account-link-chip');
      var c0 = chip('queued');
      ch.textContent = c0.text;
      ch.setAttribute('data-kind', c0.kind);
      chips[n.pubkey] = ch;
      li.appendChild(ch);
      rows.appendChild(li);
    });
    box.appendChild(rows);
    var line = el('p', 'acct-status');
    line.setAttribute('aria-live', 'polite');
    line.setAttribute('data-testid', 'account-link-status');
    box.appendChild(line);
    var actions = el('div', 'acct-actions');
    var done = button('Done', 'btn btn-secondary', 'account-link-done');
    done.addEventListener('click', function () {
      if (deps.stopPoll) deps.stopPoll();
      writePending(null);
      deps.refresh();
    });
    actions.appendChild(done);
    box.appendChild(actions);
    flow.appendChild(box);
    status(line, 'Waiting for an advert from each node with the code in its name…', 'info');
    deps.poll(p.requestId, function (st) {
      if (st && st.status === 'error') {
        status(line, st.error || 'The code could not be registered.', 'error');
        writePending(null);
        return;
      }
      (st && st.nodes || []).forEach(function (n) {
        var ch = chips[n.pubkey];
        if (!ch) return;
        var c = chip(n.status, n.refusal);
        ch.textContent = c.text;
        ch.setAttribute('data-kind', c.kind);
      });
      if (batchDone(st)) {
        writePending(null);
        status(line, 'Every node is decided. Remember to give each node its old name back, then send an advert.', 'success');
      }
    });
  }

  function noticesSection(acc, deps, line) {
    var sec = el('section', 'acct-section');
    sec.id = 'acct-notices';
    sec.setAttribute('data-testid', 'account-notices');
    var h = el('h2', 'acct-h2', 'Notices');
    if (acc.unreadNotices) {
      var dot = el('span', 'acct-unread', String(acc.unreadNotices) + ' new');
      dot.setAttribute('data-testid', 'account-unread');
      h.appendChild(document.createTextNode(' '));
      h.appendChild(dot);
    }
    sec.appendChild(h);
    var notes = acc.notices || [];
    if (!notes.length) {
      sec.appendChild(el('p', 'acct-muted', 'No notices. You are told here when an owner joins or leaves one of your nodes.'));
      return sec;
    }
    var ul = el('ul', 'acct-notices');
    notes.forEach(function (n) {
      var li = el('li', 'acct-notice' + (n.read ? '' : ' acct-notice-unread'));
      li.setAttribute('data-testid', 'account-notice');
      li.setAttribute('data-kind', n.kind);
      li.appendChild(el('span', null, noticeText(n)));
      if (n.kind === 'co_owner_added' && n.pubkey) {
        var a = el('a', 'acct-notice-link', 'See the owners');
        a.setAttribute('href', '#/account?tab=links&node=' + encodeURIComponent(n.pubkey));
        li.appendChild(document.createTextNode(' '));
        li.appendChild(a);
      }
      ul.appendChild(li);
    });
    sec.appendChild(ul);
    if (acc.unreadNotices) {
      var mark = button('Mark all read', 'btn btn-secondary', 'account-notices-read');
      mark.addEventListener('click', function () {
        mark.disabled = true;
        queueWrite(deps, line, { waiting: 'Marking the notices read…', done: '', failed: 'The notices were not marked read' }, function () {
          return deps.call('POST', '/account/notices/read', { noticeId: notes[0].id });
        }, function () { mark.disabled = false; }, function () { status(line, 'The notices were not marked read. Try again.', 'error'); });
      });
      sec.appendChild(mark);
    }
    return sec;
  }

  function hashParam(name) {
    var q = (root.location && root.location.hash.split('?')[1]) || '';
    var m = new RegExp('(?:^|&)' + name + '=([^&]*)').exec(q);
    return m ? decodeURIComponent(m[1]) : '';
  }

  // scrollToTab brings #/account?tab=links|notices into view.
  function scrollToTab(container) {
    var tab = hashParam('tab');
    var target = tab === 'links' ? container.querySelector('#acct-links') : tab === 'notices' ? container.querySelector('#acct-notices') : null;
    var node = hashParam('node');
    if (tab === 'links' && node) {
      var card = container.querySelector('.acct-owner-card[data-pubkey="' + node.toLowerCase().replace(/[^0-9a-f]/g, '') + '"]');
      if (card) target = card;
    }
    if (target && typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'start' });
  }

  // ── Node page: the public owner count ─────────────────────────────────

  // mountNodeOwners fills el with "N verified owners" when the node has
  // opted-in owners; it stays hidden otherwise. One request per node view,
  // only when accounts are on.
  function mountNodeOwners(el0, n) {
    if (!el0 || !n || !n.public_key || !root.Account || typeof root.Account.boot !== 'function') return;
    root.Account.boot().then(function () {
      if (!root.Account.enabled() || !el0.isConnected) return;
      return fetch('/api/nodes/' + encodeURIComponent(n.public_key) + '/owners', { credentials: 'same-origin' }).then(function (r) {
        return r.ok ? r.json() : null;
      }).then(function (d) {
        var count = d && Number(d.verifiedOwners);
        if (!count || !el0.isConnected) return;
        el0.textContent = '';
        var p = el('p', 'node-owners-line');
        p.setAttribute('data-testid', 'node-verified-owners');
        p.appendChild(el('strong', null, count + ' verified owner' + (count === 1 ? '' : 's')));
        p.appendChild(document.createTextNode(': people who proved they control this node with a signed advert.'));
        el0.appendChild(p);
        el0.hidden = false;
      });
    }).catch(function () { /* no line */ });
  }

  root.AccountLinks = {
    render: render,
    scrollToTab: scrollToTab,
    mountNodeOwners: mountNodeOwners,
    tierLabel: tierLabel,
    VISIBILITY_LABEL: VISIBILITY_LABEL,
    visibilityState: visibilityState,
    visibilityBody: visibilityBody,
    visibilityOffered: visibilityOffered,
    linkable: linkable,
    chip: chip,
    batchDone: batchDone,
    writeOutcome: writeOutcome,
    issueError: issueError,
    cliLines: cliLines,
    cliNameProblem: cliNameProblem,
    rosterSummary: rosterSummary,
    editStationHref: editStationHref,
    noticeText: noticeText,
    objectionValid: objectionValid,
    pendingUsable: pendingUsable,
    PENDING_KEY: PENDING_KEY
  };
})(typeof window !== 'undefined' ? window : this);
