/* === CoreScope — account-links.js (#1018 M2a) === */
'use strict';

// Node links on the account page: link repeaters, room servers and Scouts
// you control with one code (the manual proof: the code in each node's name and
// an advert from each), one compact row per owned node with its anonymous
// co-owners (#1617: a disclosure; "Link a node" sits in the heading), leaving, the public opt-in (owner list and node page count,
// #1114 M2), objections to
// the administrator, and the notices. Also the node page's public owner
// count.
//
// Server contract (cmd/server/accounts_links.go):
//   POST   /api/account/links {pubkeys}            → 202 {requestId, code, expiresAt, nodes:[{pubkey, name, role, nameBudgetBytes, suggestedName}]}
//                                                     404 unknown/hidden/not a repeater, room or companion Scout · 409 at the cap / already an owner · 429
//   GET    /api/account/links/requests/{id}        → {status: queued|pending|error, error, expiresAt, nodes:[{pubkey, status: pending|linked|expired|refused, refusal, grantsBefore, sharedPerHour}]}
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
// unreadNotices; myNodes[].scout marks a companion whose key is a Scout now,
// which a code links like a repeater (channelregistry/account scout.go).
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
  // #1617: the label is short; its help text keeps what it means (the
  // public owner list and the count on the node page).
  var VISIBILITY_LABEL = 'Show me publicly as owner';
  var VISIBILITY_HELP = 'Puts you on the public owner list and in the owner count on the node page.';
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

  // canLink: a repeater or room, or a companion the server marks a Scout.
  function canLink(n) {
    var role = String(n.role || '').toLowerCase();
    return !!LINK_ROLES[role] || (role === 'companion' && n.scout === true);
  }

  // roleText is a node's role in the picker: a companion Scout is named a
  // Scout.
  function roleText(n) {
    var role = String(n && n.role || '');
    return role.toLowerCase() === 'companion' && n.scout === true ? 'Scout (companion)' : role;
  }

  // linkable is the account's My nodes that can be linked: repeaters, rooms
  // and companion Scouts it does not verifiably own yet. myNodes is the
  // server's list (it has the roles and the Scout mark); liveKeys, when
  // given, is MyNodes' list as it is now, so a node removed on this page
  // goes at once, before the server's list follows (review PR#1062 F4).
  function linkable(myNodes, links, liveKeys) {
    var owned = {};
    (links || []).forEach(function (l) { if (l && l.tier === 'verified') owned[l.pubkey] = true; });
    var live = null;
    if (Array.isArray(liveKeys)) {
      live = {};
      liveKeys.forEach(function (k) { live[String(k).toLowerCase()] = true; });
    }
    return (Array.isArray(myNodes) ? myNodes : []).filter(function (n) {
      return n && typeof n.pubkey === 'string' && canLink(n) && !owned[n.pubkey] &&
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
    if (st === 404) return 'One of these is not a repeater, room server or Scout heard here. Send an advert from it, then try again.';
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

  // byApp: a companion (a Scout) gets its name from the app it is connected
  // to, and its flood advert from there too, not from the repeater CLI. The
  // app takes any name up to its 31 bytes (firmware companion_radio
  // CMD_SET_ADVERT_NAME), so the CLI's character rule does not apply.
  function byApp(node) { return String(node && node.role || '').toLowerCase() === 'companion'; }

  // codeNote is the code view's instruction for the nodes of one code.
  var CODE_AFTER = 'Once it says Linked, give it its old name back and, a few seconds later, send one more advert. The code works for 24 hours.';
  function codeNote(nodes) {
    var list = Array.isArray(nodes) ? nodes : [];
    var app = list.filter(byApp).length;
    if (app && app === list.length) {
      return 'For each companion Scout: in the app you connect to it with, set its name to the one below, then send a flood advert from the app. ' + CODE_AFTER;
    }
    if (app) {
      return 'For a repeater or room server: run its two commands on it (over USB, or in the MeshCore app’s remote admin). For a companion Scout: in the app you connect to it with, set its name to the one shown, then send a flood advert from the app. ' + CODE_AFTER;
    }
    return 'For each node: run these two commands on it (over USB, or in the MeshCore app’s remote admin). ' + CODE_AFTER;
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

  // ── #1617: one compact row per owned node ─────────────────────────────

  // badgeLabel is the closed row's short badge; tierLabel keeps the long
  // words for the co-owner rows and the notices.
  function badgeLabel(tier) { return tier === 'self_reported' ? 'Admin login' : 'Verified owner'; }

  // keySet: MyNodes' keys as a Set of lower-case keys, built once per draw
  // (review N3: no scan of the list per owned row).
  function keySet(keys) {
    var s = new Set();
    if (Array.isArray(keys)) for (var i = 0; i < keys.length; i++) s.add(String(keys[i]).toLowerCase());
    return s;
  }
  // inMyMesh: pubkey is in keys (a keySet, or MyNodes' keys), any case.
  function inMyMesh(pubkey, keys) {
    return (keys instanceof Set ? keys : keySet(keys)).has(String(pubkey || '').toLowerCase());
  }

  // noticeSummary is the closed Notices row's state (#1762): "None", the
  // number of notices, and, when some are unread, "n new" to show beside it.
  function noticeSummary(acc) {
    var n = ((acc && acc.notices) || []).length;
    var unread = Number(acc && acc.unreadNotices) || 0;
    // Review N1: "2 notices", then "2 new" beside it.
    return { text: n ? n + ' notice' + (n === 1 ? '' : 's') : 'None', unread: unread, attention: unread ? unread + ' new' : '' };
  }

  // ownerCount: this account and its co-owners.
  function ownerCount(l) { return 1 + ((l && Array.isArray(l.coOwners)) ? l.coOwners.length : 0); }

  // rowSummary is the closed row's second line: "Only owner, shown
  // publicly", "3 owners, not shown publicly". owners is the first part on
  // its own, so more than one owner can be marked.
  function rowSummary(l) {
    var n = ownerCount(l);
    var st = visibilityState(l);
    return {
      owners: n === 1 ? 'Only owner' : n + ' owners',
      shown: st.checked ? 'shown publicly' : st.legacy ? 'only the count shown' : 'not shown publicly'
    };
  }

  // rowAttention: what the closed row must show (#1617): an objection
  // against this account, more than one owner, an opt-in given under the
  // old visibility label.
  function rowAttention(l) {
    return { objection: !!(l && l.objectionOpen), coOwners: ownerCount(l) > 1, legacy: visibilityState(l).legacy };
  }

  // linkedHow is the open row's line on when and how the node was linked.
  // An admin login is reported by the companion itself: MeshView cannot
  // check it (account-oneclick.js).
  function linkedHow(l) {
    var when = 'Linked ' + fmtDate(l && l.linkedAt);
    if ((l && l.method) === 'admin_login' || (l && l.tier) === 'self_reported') {
      return when + ' by an admin login. Your companion reported the login itself, so MeshView could not check it (self-reported). Link it with a code to become a verified owner.';
    }
    return when + ' with a code in its name and an advert (verified owner).';
  }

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

  function commandRow(host, cmd, testid) {
    var r = el('div', 'acct-name-row');
    var c = el('code', 'acct-name', cmd);
    c.setAttribute('data-testid', testid);
    r.appendChild(c);
    var b = button('Copy', 'btn btn-secondary acct-copy');
    b.setAttribute('aria-label', 'Copy: ' + cmd);
    b.addEventListener('click', function () { copyText(cmd, b); });
    r.appendChild(b);
    host.appendChild(r);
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
  // rows is what the page keeps across its redraws (#1617): every write
  // re-reads the account and draws the page again (deps.refresh), so the
  // rows that are open, whether "Link a node" is open and the control to
  // give focus back to are kept here, for one visit of the page
  // (deps.view; a new visit starts closed). open holds only keys of the
  // account's links: it is pruned on every draw.
  var rows = { view: null, open: {}, linkOpen: null, focus: null, ctx: null };

  function icon(id, cls) {
    var ns = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('class', 'ph-icon' + (cls ? ' ' + cls : ''));
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    var use = document.createElementNS(ns, 'use');
    use.setAttribute('href', '/icons/phosphor-sprite.svg#' + id);
    svg.appendChild(use);
    return svg;
  }

  // keepFocus says which control of a row gets focus back once the write
  // it started is applied and the page is drawn again. linkId: that
  // co-owner's Object or Withdraw, whichever the row shows then.
  function keepFocus(pubkey, testid, linkId) { rows.focus = { pubkey: pubkey, testid: testid, linkId: linkId }; }
  // refocus puts focus back on a control that lost it to <body> (it was
  // disabled while its write was queued); focus the owner moved elsewhere
  // stays where it is.
  function refocus(c) {
    var a = document.activeElement;
    if (c.isConnected && (!a || a === document.body)) c.focus({ preventScroll: true });
  }

  // openOnArrival: "Link a node" is open when there is nothing else to see
  // (no owned node), a link code is pending, a one-click run is going, or
  // the link (#/account?tab=links&node=…) names a node to link.
  function openOnArrival(acc, deps, pending) {
    if (pending || !(acc.links || []).length) return true;
    if (root.AccountOneClick && typeof root.AccountOneClick.busy === 'function' && root.AccountOneClick.busy()) return true;
    var want = hashParam('node').toLowerCase();
    return !!want && linkable(acc.myNodes, acc.links, deps.myNodeKeys).some(function (n) { return n.pubkey.toLowerCase() === want; });
  }

  function render(host, deps) {
    host.textContent = '';
    var acc = deps.account;
    var links = acc.links || [];
    var p = readPending();
    var pending = pendingUsable(p, Date.now());
    if (rows.view !== (deps.view || null)) {
      rows.view = deps.view || null;
      rows.open = {};
      rows.linkOpen = null;
      rows.focus = null;
      // #/account?tab=links&node=<key> of an owned node (the notice's "See
      // the owners") opens its row.
      var want = hashParam('node').toLowerCase();
      if (want) links.forEach(function (l) { if (String(l.pubkey).toLowerCase() === want) rows.open[l.pubkey] = true; });
    }
    var keep = {};
    links.forEach(function (l) { if (rows.open[l.pubkey]) keep[l.pubkey] = true; });
    rows.open = keep;
    if (rows.linkOpen === null) rows.linkOpen = openOnArrival(acc, deps, pending);
    var oneClick = root.AccountOneClick;
    if (oneClick && ((oneClick.hasRecovery && oneClick.hasRecovery()) ||
      (oneClick.hasResult && oneClick.hasResult(deps.linkSession)))) rows.linkOpen = true;

    var sec = el('section', 'acct-section');
    sec.id = 'acct-links';
    sec.setAttribute('data-testid', 'account-links');
    var head = el('div', 'acct-section-head');
    // #1762: "You own n"; the My Mesh nodes it does not own are "You follow".
    var h2 = el('h2', 'acct-h2', 'You own ');
    var count = el('span', 'acct-muted', String(links.length));
    count.setAttribute('data-testid', 'account-own-count');
    h2.appendChild(count);
    head.appendChild(h2);
    var linkBtn = button('', 'btn btn-secondary acct-head-btn acct-link-toggle', 'account-link-toggle');
    linkBtn.appendChild(icon('ph-link'));
    linkBtn.appendChild(document.createTextNode(' Link a node'));
    linkBtn.setAttribute('aria-controls', 'acct-link-panel');
    head.appendChild(linkBtn);
    sec.appendChild(head);
    var line = el('p', 'acct-status');
    line.setAttribute('aria-live', 'polite');
    line.setAttribute('data-testid', 'account-links-status');
    if (deps.flash && deps.flash.text) status(line, deps.flash.text, deps.flash.kind);

    // "Link a node": the explanation, one-click linking and the code flow.
    var panel = el('div', 'acct-link-panel');
    panel.id = 'acct-link-panel';
    panel.setAttribute('data-testid', 'account-link-panel');
    panel.appendChild(el('p', 'acct-note', 'Prove that you control a repeater, room server or Scout: put a code in its name and send an advert. Nobody else can see that you own it unless you choose to show it.'));
    // One-click linking (account-oneclick.js, #1018 M2b) sits next to the
    // manual flow; it shows nothing without the companion transport.
    if (root.AccountOneClick) {
      root.AccountOneClick.render(panel, deps);
    }
    var flow = el('div', 'acct-link-flow');
    flow.setAttribute('data-testid', 'account-link-flow');
    panel.appendChild(flow);
    function showLink(on) {
      rows.linkOpen = on;
      linkBtn.setAttribute('aria-expanded', on ? 'true' : 'false');
      panel.hidden = !on;
    }
    showLink(rows.linkOpen);
    linkBtn.addEventListener('click', function () { showLink(!rows.linkOpen); });
    sec.appendChild(panel);

    var listHost = el('div', 'acct-owned-list');
    sec.appendChild(listHost);
    rows.ctx = { line: line };
    drawRows(listHost, deps, line);
    sec.appendChild(line);
    host.appendChild(sec);
    if (pending) renderCode(flow, p, deps);
    else { writePending(null); renderPicker(flow, deps, line); }
    // #1762: the notices live in their own settings row (deps.noticesHost).
    var nHost = deps.noticesHost || host;
    if (deps.noticesHost) nHost.textContent = '';
    nHost.appendChild(noticesSection(acc, deps, line, !!deps.noticesHost));
    restoreFocus(sec);
  }

  // drawRows fills listHost with one row per owned node, or the line
  // saying there is none.
  function drawRows(listHost, deps, line) {
    listHost.textContent = '';
    var links = deps.account.links || [];
    if (links.length) {
      var list = el('ul', 'acct-links-list acct-rows');
      var mesh = keySet(deps.myNodeKeys);
      links.forEach(function (l) { list.appendChild(ownerCard(l, deps, line, mesh)); });
      listHost.appendChild(list);
    } else {
      listHost.appendChild(el('p', 'acct-muted', 'No linked nodes yet.'));
    }
    // #1340: records whose new node has no row here (left, hidden).
    if (root.AccountSuccessions) {
      var rowKeys = {};
      links.forEach(function (l) { rowKeys[String(l.pubkey).toLowerCase()] = true; });
      root.AccountSuccessions.mountOthers(listHost, deps, rowKeys, writeTools(deps, line, null));
    }
  }

  // writeTools hands a row's write helpers to account-successions.js:
  // queueWrite (own: see queueWrite) and the status line of this section,
  // and keepFocus for the row of pubkey (none for the list under the rows).
  function writeTools(deps, line, pubkey) {
    return {
      queueWrite: function (texts, send, restore, onFail, own) { queueWrite(deps, line, texts, send, restore, onFail, own); },
      status: function (text, kind) { status(line, text, kind); },
      keepFocus: pubkey ? function (testid) { keepFocus(pubkey, testid); } : null
    };
  }

  // redrawRows draws only the owned rows and their count again, from a
  // fresh account read (#1762: a code proven while the page is open moves
  // the node from "You follow" to "You own" without touching the open
  // link code, a form or the focus elsewhere). Open rows stay open.
  function redrawRows(container, deps) {
    var sec = container && container.querySelector('#acct-links');
    var listHost = sec && sec.querySelector('.acct-owned-list');
    if (!listHost || !rows.ctx) return false;
    var a = document.activeElement;
    var hadFocus = !!(a && listHost.contains(a));
    // #1762 review: focus goes back to the same control of the same row.
    var fCard = hadFocus && a.closest('[data-testid="account-owner-card"]');
    if (fCard) keepFocus(fCard.getAttribute('data-pubkey'), a.getAttribute('data-testid') || 'account-owner-toggle');
    var keep = {};
    (deps.account.links || []).forEach(function (l) { if (rows.open[l.pubkey]) keep[l.pubkey] = true; });
    rows.open = keep;
    drawRows(listHost, deps, rows.ctx.line);
    var c = sec.querySelector('[data-testid="account-own-count"]');
    if (c) c.textContent = String((deps.account.links || []).length);
    if (fCard) restoreFocus(sec);
    else if (hadFocus) {
      var first = listHost.querySelector('[data-testid="account-owner-toggle"]');
      if (first) first.focus({ preventScroll: true });
    }
    return true;
  }

  // restoreFocus gives focus back to the row control that started the
  // write this draw follows (keepFocus): the control itself, else its
  // row's toggle. A row that is gone (Leave) leaves it to the page, which
  // puts it on the outcome line (Account.landFocus).
  function restoreFocus(sec) {
    var f = rows.focus;
    rows.focus = null;
    if (!f) return;
    var cards = sec.querySelectorAll('[data-testid="account-owner-card"]');
    for (var i = 0; i < cards.length; i++) {
      if (cards[i].getAttribute('data-pubkey') !== f.pubkey) continue;
      var t = f.linkId ? coOwnerControl(cards[i], f.linkId) : cards[i].querySelector('[data-testid="' + f.testid + '"]');
      if (!t || t.disabled) t = cards[i].querySelector('[data-testid="account-owner-toggle"]');
      if (t) t.focus({ preventScroll: true });
      return;
    }
  }

  function coOwnerControl(card, linkId) {
    var li = Array.prototype.filter.call(card.querySelectorAll('[data-testid="account-coowner"]'), function (c) {
      return c.getAttribute('data-link-id') === String(linkId);
    })[0];
    return li ? li.querySelector('[data-testid="account-withdraw"], [data-testid="account-object"]') : null;
  }

  // afterWrite waits until the ingestor has applied a queued write (res is
  // the 202's {requestId}), then re-reads the account and shows the outcome:
  // texts.done when it was applied, texts.failed with the ingestor's reason
  // when it was refused. restore re-enables the control, for when the
  // re-read fails and the page is not drawn again. With own (queueWrite),
  // an outcome that is not success goes to own.outcome only.
  function afterWrite(res, deps, line, texts, restore, own) {
    deps.waitApplied(res && res.requestId, function (st) {
      var o = writeOutcome(st);
      var flash = o.ok ? { text: texts.done || '', kind: 'success' }
        : o.unknown ? { text: 'Not confirmed yet: the server has not applied it. Reload the page in a moment.', kind: 'warn' }
        : { text: texts.failed + (o.error ? ': ' + o.error + '.' : '.'), kind: 'error' };
      if (own && !o.ok) {
        own.outcome(flash);
        flash = null;
      } else status(line, flash.text, flash.kind);
      if (restore) restore();
      deps.refresh(flash);
    });
  }

  // queueWrite shows texts.waiting at the tap, not when the 202 arrives
  // (review PR#1062 N6), then sends the write (send() → the 202) and waits
  // for it with afterWrite. A send that fails calls restore and onFail(err).
  // own (optional, #1340 review F1) is for a control that shows its outcome
  // next to itself, where a phone shows it: own.waiting(text) takes
  // texts.waiting, own.outcome(flash) a refusal after the 202, and the
  // section's line is only cleared, so a screen reader hears each once.
  function queueWrite(deps, line, texts, send, restore, onFail, own) {
    if (own) {
      status(line, '', 'info');
      own.waiting(texts.waiting);
    } else status(line, texts.waiting, 'info');
    send().then(function (res) { afterWrite(res, deps, line, texts, restore, own); }, function (err) {
      if (restore) restore();
      onFail(err);
    });
  }

  // editStationHref is the node page's owner section with Edit open
  // (#1306 M2: &edit=1); the key is encoded, so no markup and no scheme
  // can reach the hash link.
  // stationEditable: station data (the node page's station section) is for
  // a repeater or room; an owned companion Scout has none. A link whose
  // node row is gone (no role) keeps the action, as before.
  function stationEditable(l) { return !!l && String(l.role || '').toLowerCase() !== 'companion'; }

  function editStationHref(pubkey) {
    return '#/nodes/' + encodeURIComponent(String(pubkey)) + '?section=node-antenna&edit=1';
  }

  // ownerCard is one row per owned node (#1617): closed, a button with the
  // name, the summary line, the short badge and a chevron; what needs
  // attention sits under it, outside the button. Open, one line per action
  // (node page, Edit station data, the opt-in, Leave), then when and how
  // the node was linked, the co-owners and the admin console's reports.
  // The links are never inside the button.
  function ownerCard(l, deps, line, mesh) {
    var li = el('li', 'acct-owner-card acct-row-item');
    li.setAttribute('data-testid', 'account-owner-card');
    li.setAttribute('data-pubkey', l.pubkey);
    var name = l.name || String(l.pubkey).slice(0, 12);
    var panelId = 'acct-owner-' + String(l.pubkey).replace(/[^0-9a-fA-F]/g, '').slice(0, 64);
    var att = rowAttention(l);
    var sum = rowSummary(l);

    var toggle = button('', 'acct-owner-toggle', 'account-owner-toggle');
    toggle.setAttribute('aria-controls', panelId);
    var text = el('span', 'acct-owner-text');
    text.appendChild(el('span', 'acct-owner-name', name));
    var sumLine = el('span', 'acct-owner-sum');
    var owners = el('span', att.coOwners ? 'acct-owner-attn' : null, sum.owners);
    owners.setAttribute('data-testid', 'account-owner-count');
    sumLine.appendChild(owners);
    sumLine.appendChild(document.createTextNode(', ' + sum.shown));
    text.appendChild(sumLine);
    toggle.appendChild(text);
    var badge = el('span', 'acct-tier', badgeLabel(l.tier));
    badge.setAttribute('data-tier', l.tier);
    toggle.appendChild(badge);
    toggle.appendChild(icon('ph-caret-down', 'acct-chevron'));
    li.appendChild(toggle);

    if (deps.verified && l.nameCarriesCode) {
      li.appendChild(el('p', 'acct-owner-warn', 'This node’s last advert still carries your link code. Check its name and send a fresh advert.'));
    }
    if (att.objection) {
      var warn = el('p', 'acct-owner-warn', 'Another owner objected to you as an owner. The administrator will decide.');
      warn.setAttribute('data-testid', 'account-objection-against');
      li.appendChild(warn);
    }
    // #1037 M3: the owner, and only the owner, is asked for the power
    // source of a repeater others depended on (links[].powerHint).
    var P = root.AnalyticsDagiPower;
    if (l.powerHint && P) {
      var hint = el('p', 'acct-owner-hint', P.ownerHintText(l.powerHint));
      hint.setAttribute('data-testid', 'account-power-hint');
      li.appendChild(hint);
    }
    if (att.legacy) {
      var flag = el('p', 'acct-owner-warn', 'Shown under the old label: only the owner count. Open the row to change it.');
      flag.setAttribute('data-testid', 'account-owner-legacy-flag');
      li.appendChild(flag);
    }
    // #1340: the closed row says which earlier key this node replaces.
    var S = root.AccountSuccessions;
    var replaces = S && S.forNew(deps.account, l.pubkey);
    if (replaces) {
      var rep = el('p', 'acct-owner-hint', 'Replaces ' + S.label(replaces.old, 'an earlier node'));
      rep.setAttribute('data-testid', 'account-succession-closed');
      li.appendChild(rep);
    }

    var panel = el('div', 'acct-owner-panel');
    panel.id = panelId;
    panel.setAttribute('data-testid', 'account-owner-panel');
    var actions = el('ul', 'acct-owner-actions');
    function action(node) { var it = el('li', 'acct-owner-action-item'); it.appendChild(node); actions.appendChild(it); return it; }

    var open = el('a', 'acct-owner-action', null);
    open.setAttribute('href', '#/nodes/' + encodeURIComponent(l.pubkey));
    open.setAttribute('data-testid', 'account-open-node');
    open.appendChild(el('span', 'acct-owner-action-label', 'Open node page'));
    open.appendChild(icon('ph-caret-right', 'acct-owner-action-end'));
    action(open);
    // #1018 M2d: the owner edits the station data on the node page, with
    // no code and no advert; Edit opens there at once (#1306 M2).
    // editStationHref encodes the key: the link is always #/nodes/….
    if (stationEditable(l)) {
      var href = editStationHref(l.pubkey);
      var edit = el('a', 'acct-owner-action acct-edit-station', null);
      edit.setAttribute('href', href);
      edit.setAttribute('data-testid', 'account-edit-station');
      edit.appendChild(el('span', 'acct-owner-action-label', 'Edit station data'));
      edit.appendChild(icon('ph-pencil-simple', 'acct-owner-action-end'));
      action(edit);
    }
    if (visibilityOffered(l)) action(visibilityControl(l, deps, line));
    // #1762: the owned node's place in My Mesh, said and changed here (the
    // "You follow" list leaves owned nodes out).
    if (deps.onMyMesh) {
      var inMesh = inMyMesh(l.pubkey, mesh || deps.myNodeKeys);
      var mesh = button(inMesh ? 'Remove from My Mesh' : 'Add to My Mesh', 'acct-owner-action acct-owner-mymesh', 'account-owner-mymesh');
      mesh.setAttribute('data-in-mesh', inMesh ? 'yes' : 'no');
      mesh.setAttribute('aria-label', (inMesh ? 'In My Mesh. Remove ' : 'Not in My Mesh. Add ') + name + (inMesh ? ' from My Mesh' : ' to My Mesh'));
      mesh.addEventListener('click', function () {
        keepFocus(l.pubkey, 'account-owner-mymesh');
        deps.onMyMesh(l.pubkey, l.name || '', !inMesh);
      });
      action(mesh);
    }
    var leave = button('Leave this node', 'acct-owner-action acct-leave', 'account-leave');
    leave.setAttribute('aria-label', 'Leave ' + name + ': stop being an owner of it');
    // Moving on cancels the question: a tap elsewhere on the page, focus
    // elsewhere, Escape, closing the row. Safari on iPhone gives a tapped
    // button no focus, so neither blur nor a key reaches it there: while the
    // question shows, the document listens. The listeners go with the
    // question; after a redraw, the replaced row's go at the next press.
    function onAway(e) { if (!leave.contains(e.target)) cancelLeave(); }
    function onKey(e) { if (e.key === 'Escape') cancelLeave(); }
    function listenAway(on) {
      var f = on ? 'addEventListener' : 'removeEventListener';
      document[f]('pointerdown', onAway, true);
      document[f]('keydown', onKey, true);
    }
    function cancelLeave() {
      if (leave.getAttribute('data-confirm') !== 'yes' || (leave.disabled && leave.isConnected)) return;
      listenAway(false);
      leave.removeAttribute('data-confirm');
      leave.textContent = 'Leave this node';
      leave.setAttribute('aria-label', 'Leave ' + name + ': stop being an owner of it');
    }
    leave.addEventListener('click', function () {
      if (leave.getAttribute('data-confirm') !== 'yes') {
        leave.setAttribute('data-confirm', 'yes');
        listenAway(true);
        leave.textContent = 'Confirm leave';
        leave.setAttribute('aria-label', 'Confirm: leave ' + name + '. The other owners are told.');
        return;
      }
      leave.disabled = true;
      keepFocus(l.pubkey, 'account-leave');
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
    leave.addEventListener('blur', cancelLeave);
    action(leave).className = 'acct-owner-action-item acct-owner-leave-item';
    panel.appendChild(actions);
    // #1340: "my new node replaces my old one" (account-successions.js).
    if (S) S.mount(panel, l, deps, writeTools(deps, line, l.pubkey));

    panel.appendChild(el('p', 'acct-muted acct-owner-meta', linkedHow(l)));
    panel.appendChild(el('p', 'acct-muted acct-owner-meta', rosterSummary(l.coOwners)));
    if ((l.coOwners || []).length) {
      var ul = el('ul', 'acct-coowners');
      l.coOwners.forEach(function (c) { ul.appendChild(coOwnerRow(l, c, deps, line)); });
      panel.appendChild(ul);
    }
    // The admin console's reports for this node, closed until opened
    // (account-adminkeys.js).
    if (root.AccountAdminKeys) root.AccountAdminKeys.mount(panel, l, deps);
    li.appendChild(panel);

    function show(on) {
      if (on) rows.open[l.pubkey] = true; else delete rows.open[l.pubkey];
      toggle.setAttribute('aria-expanded', on ? 'true' : 'false');
      li.setAttribute('data-open', on ? 'yes' : 'no');
      panel.hidden = !on;
      if (!on) cancelLeave();
    }
    show(!!rows.open[l.pubkey]);
    toggle.addEventListener('click', function () {
      var on = !rows.open[l.pubkey];
      show(on);
      // #1762: an open row can be shared by its address.
      if (deps.onRowToggle) deps.onRowToggle(l.pubkey, on);
    });
    return li;
  }

  // visibilityControl is the opt-in checkbox with its help text, plus, for
  // an opt-in given under the old label, a line that says so and a way to
  // withdraw it.
  function visibilityControl(l, deps, line) {
    var st = visibilityState(l);
    var wrap = el('div', 'acct-visibility');
    var lab = el('label', 'acct-check acct-owner-action');
    var box = el('input');
    box.type = 'checkbox';
    box.checked = st.checked;
    box.setAttribute('data-testid', 'account-show-public');
    var helpId = 'acct-vis-help-' + String(l.pubkey).replace(/[^0-9a-fA-F]/g, '').slice(0, 64);
    box.setAttribute('aria-describedby', helpId);
    lab.appendChild(box);
    lab.appendChild(document.createTextNode(' ' + VISIBILITY_LABEL));
    wrap.appendChild(lab);
    var help = el('p', 'acct-muted acct-hint acct-visibility-help', VISIBILITY_HELP);
    help.id = helpId;
    wrap.appendChild(help);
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
      keepFocus(l.pubkey, 'account-show-public');
      // Disabled, the box lost focus: give it back at once, so it is not on
      // <body> while the page reads the account again.
      send(box.checked, function () { box.disabled = false; refocus(box); }, function () {
        box.checked = !box.checked;
        status(line, 'That did not save. Try again.', 'error');
        box.focus();
      });
    });
    if (st.legacy) {
      var note = el('p', 'acct-muted acct-legacy-public', 'You chose earlier to show only the “N verified owners” count on the node page. That does not put you on the owner list. ');
      note.setAttribute('data-testid', 'account-show-public-legacy');
      var stop = button('Stop showing the count', 'btn btn-secondary', 'account-show-public-stop');
      stop.addEventListener('click', function () {
        stop.disabled = true;
        keepFocus(l.pubkey, 'account-show-public');
        send(false, function () { stop.disabled = false; }, function () { status(line, 'That did not save. Try again.', 'error'); stop.focus(); });
      });
      note.appendChild(stop);
      wrap.appendChild(note);
    }
    return wrap;
  }

  function coOwnerRow(l, c, deps, line) {
    var li = el('li', 'acct-coowner');
    li.setAttribute('data-testid', 'account-coowner');
    li.setAttribute('data-link-id', String(c.linkId));
    li.appendChild(el('span', 'acct-coowner-label', c.label));
    li.appendChild(el('span', 'acct-muted', ' · ' + tierLabel(c.tier) + ' · since ' + fmtDate(c.linkedAt)));
    if (c.myObjection) {
      var w = button('Withdraw objection', 'btn btn-secondary', 'account-withdraw');
      w.addEventListener('click', function () {
        w.disabled = true;
        keepFocus(l.pubkey, 'account-withdraw', c.linkId);
        queueWrite(deps, line, { waiting: 'Withdrawing…', done: 'Objection withdrawn.', failed: 'The objection was not withdrawn' }, function () {
          return deps.call('POST', '/account/objections/' + encodeURIComponent(c.myObjection) + '/withdraw');
        }, function () { w.disabled = false; }, function () { status(line, 'That did not work. Try again.', 'error'); });
      });
      li.appendChild(el('span', 'acct-chip', 'Objection open'));
      li.appendChild(w);
    } else if (c.canObject) {
      var o = button('Object', 'btn btn-secondary', 'account-object');
      o.setAttribute('aria-label', 'Object to ' + c.label + ' of ' + (l.name || 'this node'));
      o.addEventListener('click', function () { objectForm(li, l, c, deps, line, o); });
      li.appendChild(o);
    }
    return li;
  }

  function objectForm(li, l, c, deps, line, opener) {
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
      keepFocus(l.pubkey, 'account-withdraw', c.linkId);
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
    flow.appendChild(el('h3', 'acct-h3', 'Link with a code'));
    if (!cands.length) {
      // A My nodes change the server has not applied yet: the list follows
      // once it has (account.js re-reads the account then).
      flow.appendChild(el('p', 'acct-muted', deps.myNodesSyncing ? 'Saving your My Mesh list…'
        : 'Add your repeaters, room servers and Scouts to My Mesh first (search on Home → My Mesh), then link them here.'));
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
      lab.appendChild(el('span', 'acct-muted', ' ' + roleText(n)));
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
    box.appendChild(el('p', 'acct-note', codeNote(p.nodes)));
    if (p.nodes.some(function (n) { return !byApp(n); })) {
      box.appendChild(el('p', 'acct-note', 'Still using the factory admin password “password”? Anyone in radio range can then take control of the node: change it with the command password <new>.'));
    }
    var rows = el('ol', 'acct-link-rows');
    var chips = {};
    // #1762: the nodes this page has seen linked; each one newly linked
    // moves to "You own" at once (deps.onLinked).
    var seen = {};
    ((deps.account && deps.account.links) || []).forEach(function (l) { seen[String(l.pubkey).toLowerCase()] = true; });
    var noticed = {}; // the Scouts whose carried-over sharing is said

    p.nodes.forEach(function (n) {
      var li = el('li', 'acct-link-row');
      li.setAttribute('data-testid', 'account-link-row');
      li.setAttribute('data-pubkey', n.pubkey);
      li.appendChild(el('strong', 'acct-link-node', n.name || String(n.pubkey).slice(0, 12)));
      if (byApp(n)) {
        li.appendChild(el('p', 'acct-muted', 'Companion Scout: set this name in the app, then send a flood advert.'));
        commandRow(li, n.suggestedName, 'account-link-name');
      } else {
        if (cliNameProblem(n.suggestedName)) {
          li.appendChild(el('p', 'acct-owner-warn', 'The node’s CLI refuses names with [ ] \\ : , ? or *: set a shorter name without them that keeps the code as its own word.'));
        }
        cliLines(n).forEach(function (cmd) {
          commandRow(li, cmd, 'account-link-cmd');
        });
      }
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
      var linked = false;
      (st && st.nodes || []).forEach(function (n) {
        var ch = chips[n.pubkey];
        if (!ch) return;
        var c = chip(n.status, n.refusal);
        ch.textContent = c.text;
        ch.setAttribute('data-kind', c.kind);
        var k = String(n.pubkey).toLowerCase();
        if (n.status === 'linked' && !seen[k]) { seen[k] = true; linked = true; }
        var note = scoutNotice(n);
        if (note && !noticed[k]) {
          noticed[k] = true;
          var p = el('p', 'acct-note acct-link-scout-note', note.text + ' ');
          p.setAttribute('data-testid', 'account-link-scout-note');
          var a = el('a', null, 'See it under Telemetry through your Scouts');
          a.href = note.href;
          p.appendChild(a);
          ch.parentNode.appendChild(p);
        }
      });
      if (linked && deps.onLinked) deps.onLinked();
      if (batchDone(st)) {
        writePending(null);
        status(line, 'Every node is decided. Remember to give each node its old name back, then send an advert.', 'success');
      }
    });
  }

  // scoutNotice: on a node linked now that is a Scout whose earlier owners
  // shared its radio, what it carries over, in words, and the link to its
  // row under Telemetry through your Scouts: {text, href}, or null when
  // there is nothing to say. grantsBefore counts the approvals its owners
  // before gave (absent at 0); sharedPerHour is its own share for others,
  // present only when it differs from the site's default.
  function scoutNotice(n) {
    if (!n || n.status !== 'linked' || typeof n.pubkey !== 'string' || !/^[0-9a-fA-F]{64}$/.test(n.pubkey)) return null;
    var before = typeof n.grantsBefore === 'number' && n.grantsBefore >= 1 && n.grantsBefore % 1 === 0 ? n.grantsBefore : 0;
    var share = typeof n.sharedPerHour === 'number' && n.sharedPerHour >= 0 && n.sharedPerHour % 1 === 0 ? n.sharedPerHour : null;
    if (!before && share == null) return null;
    var parts = [];
    if (before) {
      parts.push('This Scout’s owners before you approved ' + before + ' repeater' + (before === 1 ? '' : 's') +
        ' of others for background telemetry through it. The approvals stand until you stop them.');
    }
    if (share != null) parts.push('Its share for others’ repeaters stays as they set it: up to ' + share + ' requests an hour.');
    return { text: parts.join(' '), href: '#/account?scout=' + n.pubkey.toUpperCase() };
  }

  // inRow (#1762): the section sits in the page's Notices row, whose
  // summary names it and says how many are new; it has its own status line.
  function noticesSection(acc, deps, line, inRow) {
    var sec = el('section', 'acct-section');
    sec.id = 'acct-notices';
    sec.setAttribute('data-testid', 'account-notices');
    if (!inRow) {
      var head = el('div', 'acct-section-head');
      var h = el('h2', 'acct-h2', 'Notices');
      head.appendChild(h);
      if (acc.unreadNotices) {
        var dot = el('span', 'acct-unread', String(acc.unreadNotices) + ' new');
        dot.setAttribute('data-testid', 'account-unread');
        h.appendChild(document.createTextNode(' '));
        h.appendChild(dot);
      }
      sec.appendChild(head);
    } else {
      line = el('p', 'acct-status');
      line.setAttribute('aria-live', 'polite');
      line.setAttribute('data-testid', 'account-notices-status');
      if (deps.noticesFlash && deps.noticesFlash.text) status(line, deps.noticesFlash.text, deps.noticesFlash.kind);
    }
    var notes = acc.notices || [];
    if (!notes.length) {
      sec.appendChild(el('p', 'acct-muted', 'No notices. You are told here when an owner joins or leaves one of your nodes.'));
      if (inRow) sec.appendChild(line);
      return sec;
    }
    var ul = el('ul', 'acct-notices acct-rows');
    notes.forEach(function (n) {
      var li = el('li', 'acct-notice acct-row-item' + (n.read ? '' : ' acct-notice-unread'));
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
        var d = inRow ? withWhere(deps, 'notices') : deps;
        queueWrite(d, line, { waiting: 'Marking the notices read…', done: '', failed: 'The notices were not marked read' }, function () {
          return deps.call('POST', '/account/notices/read', { noticeId: notes[0].id });
        }, function () { mark.disabled = false; }, function () { status(line, 'The notices were not marked read. Try again.', 'error'); });
      });
      sec.appendChild(mark);
    }
    if (inRow) sec.appendChild(line);
    return sec;
  }

  // withWhere: deps whose refresh(flash) says where the outcome is shown.
  function withWhere(deps, where) {
    var d = {};
    for (var k in deps) if (Object.prototype.hasOwnProperty.call(deps, k)) d[k] = deps[k];
    d.refresh = function (flash) { deps.refresh(flash ? { text: flash.text, kind: flash.kind, where: where } : flash); };
    return d;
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
      // A node still to link: the open "Link a node" part (#1617).
      if (!card) card = container.querySelector('#acct-link-panel:not([hidden])');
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
    redrawRows: redrawRows,
    noticeSummary: noticeSummary,
    inMyMesh: inMyMesh,
    scrollToTab: scrollToTab,
    mountNodeOwners: mountNodeOwners,
    tierLabel: tierLabel,
    badgeLabel: badgeLabel,
    rowSummary: rowSummary,
    rowAttention: rowAttention,
    linkedHow: linkedHow,
    VISIBILITY_LABEL: VISIBILITY_LABEL,
    VISIBILITY_HELP: VISIBILITY_HELP,
    visibilityState: visibilityState,
    visibilityBody: visibilityBody,
    visibilityOffered: visibilityOffered,
    linkable: linkable,
    chip: chip,
    batchDone: batchDone,
    writeOutcome: writeOutcome,
    issueError: issueError,
    cliLines: cliLines,
    byApp: byApp,
    codeNote: codeNote,
    roleText: roleText,
    commandRow: commandRow,
    cliNameProblem: cliNameProblem,
    rosterSummary: rosterSummary,
    editStationHref: editStationHref,
    stationEditable: stationEditable,
    noticeText: noticeText,
    scoutNotice: scoutNotice,
    objectionValid: objectionValid,
    pendingUsable: pendingUsable,
    PENDING_KEY: PENDING_KEY
  };
})(typeof window !== 'undefined' ? window : this);
