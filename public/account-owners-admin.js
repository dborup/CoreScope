/* === CoreScope — account-owners-admin.js (#1018 M2a) === */
'use strict';

// The administrator's view of node owners: #/tools/node-owners[?filter=…],
// its Summary section: #/tools/node-owners?view=summary (#1114 M3), and,
// while the gateway collects repeater telemetry, its Telemetry section:
// #/tools/node-owners?view=telemetry (drawn by telemetry-admin.js), and
// its Scout updates section, where the operator asks a Scout to update:
// #/tools/node-owners?view=updates[&request=<id>] (gateway-update-admin.js).
// Every account link to a repeater or room server with the account id, the
// display name and the full companion key (owner decision 12), the tier and
// how it was made, the proof advert, and the open objections with their
// reasons and notes. Remove ends a link; Uphold removes the objected owner,
// Dismiss keeps them. Both are queued for the ingestor and confirmed by the
// request status.
//
// Server contract (cmd/server/accounts_links.go), all with X-API-Key:
//   GET  /api/admin/account-links?status=&tier=&objection=open&limit=&before= → {links, next}
//   POST /api/admin/account-links/{linkId}/remove                              → 202 {requestId}
//   POST /api/admin/link-objections/{id}/decide {decision: upheld|dismissed}   → 202 {requestId}
//   GET  /api/account/requests/{id}                                            → {status, error}
//   GET  /api/admin/owner-analytics → {enabled, totals, openObjections: {count, rows}, pendingPhotos: {count, nodes, rows},
//                                       recentChanges, trend} (#1114 M3; each list at most 50 rows, newest first;
//                                       trend: #1114 M4, drawn by analytics-owners.js trendSection)
//
// The key lives only in this module's memory (admin-key.js). Every server
// string reaches the page through textContent or a non-URL attribute.

(function (root) {
  var FILTERS = [
    ['active', 'Active', 'status=active'],
    ['objections', 'Objections open', 'status=active&objection=open'],
    ['self_reported', 'Self-reported', 'status=active&tier=self_reported'],
    ['all', 'All, with ended', 'status=all']
  ];
  var REASON_TEXT = {
    not_an_owner: 'does not know who this is',
    default_password: 'the node may have the factory admin password',
    other: 'something else'
  };
  var PUBKEY_RE = /^[0-9a-f]{64}$/;
  var HASH_RE = /^[0-9a-f]{8,64}$/i;

  // filterQuery maps a filter name to its query; unknown → active.
  function filterQuery(name) {
    for (var i = 0; i < FILTERS.length; i++) if (FILTERS[i][0] === name) return FILTERS[i][2];
    return FILTERS[0][2];
  }
  function parseFilter(hash) {
    var m = /[?&]filter=([^&]*)/.exec(String(hash || ''));
    var f = m ? decodeURIComponent(m[1]) : '';
    for (var i = 0; i < FILTERS.length; i++) if (FILTERS[i][0] === f) return f;
    return 'active';
  }
  // parseView is the section of a hash: summary (?view=summary), telemetry
  // (?view=telemetry), updates (?view=updates) or links.
  function parseView(hash) {
    var m = /[?&]view=(summary|telemetry|updates)(&|$)/.exec(String(hash || ''));
    return m ? m[1] : 'links';
  }
  // parseRequest is the update request a hash names (&request=<id>), "".
  function parseRequest(hash) {
    var m = /[?&]request=([0-9a-f]{32})(&|$)/.exec(String(hash || ''));
    return m ? m[1] : '';
  }
  // changeText describes one recent change of the summary.
  function changeText(c) {
    c = c || {};
    if (c.kind === 'linked') return 'Linked · ' + linkSummary({ tier: c.tier, method: c.method, status: 'active' });
    if (c.kind === 'link_ended') return 'Link ended · ' + (c.status || 'ended') + (c.endedBy ? ' by ' + c.endedBy : '');
    // Every approved edit, also one a newer edit replaced since, at the
    // time it was made (#1114 review F2).
    if (c.kind === 'station_edit') return 'Station details saved · ' + (c.via === 'link' ? 'by an owner' : 'code in the name');
    return String(c.kind || 'change');
  }
  // photosHeading is the pending photos' heading with both counts.
  function photosHeading(p) {
    var n = (p && p.count) || 0, nodes = (p && p.nodes) || 0;
    return 'Pending photos (' + n + (n ? ' on ' + nodes + (nodes === 1 ? ' node' : ' nodes') : '') + ')';
  }
  function linkSummary(l) {
    var tier = l.tier === 'self_reported' ? 'admin login (self-reported)' : 'verified';
    var how = l.method === 'manual' ? 'code in the name' : l.method === 'browser' ? 'one-click' : 'admin login';
    return tier + ' · ' + how + (l.status !== 'active' ? ' · ' + l.status + (l.endedBy ? ' by ' + l.endedBy : '') : '');
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function button(text, cls, attrs) {
    var b = el('button', cls || 'btn btn-secondary', text);
    b.type = 'button';
    Object.keys(attrs || {}).forEach(function (k) { b.setAttribute(k, attrs[k]); });
    return b;
  }
  function fmt(ms) {
    try { return new Date(ms).toLocaleString(); } catch (e) { return String(ms); }
  }

  var session = root.MCAdminKey ? root.MCAdminKey.create() : null;
  var view = null; // { container, filter, next, poller, telemetry, updates }

  function init(container) {
    destroy();
    view = { container: container, filter: parseFilter(root.location.hash), view: parseView(root.location.hash), next: '', poller: null };
    container.textContent = '';
    var page = el('div', 'tools-landing ac-admin');
    page.setAttribute('data-testid', 'owners-admin');
    var head = el('div', 'tools-header');
    head.appendChild(el('h2', null, 'Node Owners'));
    var help = el('p', 'help-text', 'Owners link a repeater or room server to their account by putting a code in its name and sending an advert. ' +
      'A node can have several owners; no owner can remove another. The other owners are told when one joins, and those who were there first can object here within the objection window.');
    head.appendChild(help);
    page.appendChild(head);
    var st = el('div', 'ac-status ac-admin-status');
    st.id = 'ownersAdminStatus';
    st.setAttribute('role', 'status');
    st.setAttribute('aria-live', 'polite');
    page.appendChild(st);
    var body = el('div', 'ac-admin-body');
    body.id = 'ownersAdminBody';
    page.appendChild(body);
    container.appendChild(page);
    // With owner accounts off there is nothing to unlock (#1170).
    var mine = view;
    var acct = root.Account;
    (acct && acct.isOn ? acct.isOn() : Promise.resolve(false)).then(function (on) {
      if (view !== mine) return;
      if (on) { renderBody(); return; }
      if (help.parentNode) help.parentNode.removeChild(help);
      var off = el('p', 'text-muted', 'Owner accounts are not switched on for this site.');
      off.setAttribute('data-testid', 'owners-admin-off');
      body.appendChild(off);
    });
  }

  function destroy() {
    if (view && view.poller) view.poller.cancel();
    if (view && view.telemetry) view.telemetry.cancel();
    if (view && view.updates) view.updates.cancel();
    view = null;
  }

  function setStatus(text, kind) {
    var s = document.getElementById('ownersAdminStatus');
    if (!s) return;
    s.textContent = text || '';
    s.setAttribute('data-kind', kind || 'info');
  }

  function renderBody() {
    var body = document.getElementById('ownersAdminBody');
    if (!body || !view) return;
    body.textContent = '';
    if (view.telemetry) view.telemetry.cancel();
    view.telemetry = null;
    if (view.updates) view.updates.cancel();
    view.updates = null;
    if (!session || !session.has()) {
      var form = el('form', 'ac-key-form');
      form.noValidate = true;
      var lab = el('label', 'ac-label', 'Admin API key');
      lab.htmlFor = 'ownersAdminKey';
      var key = el('input', 'input');
      key.id = 'ownersAdminKey';
      key.type = 'password';
      key.setAttribute('autocomplete', 'off');
      key.setAttribute('data-testid', 'owners-admin-key');
      var unlock = el('button', 'btn btn-primary', 'Unlock');
      unlock.type = 'submit';
      var row = el('div', 'ac-row');
      row.appendChild(lab); row.appendChild(key); row.appendChild(unlock);
      form.appendChild(row);
      form.appendChild(el('p', 'text-muted', 'The key is kept in this tab’s memory only and is forgotten on reload.'));
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        if (!key.value || !session) return;
        session.set(key.value);
        renderBody();
      });
      body.appendChild(form);
      return;
    }
    var bar = el('div', 'ac-toolbar');
    var group = el('div', 'ac-filters');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', 'Show links');
    var summary = view.view === 'summary';
    // telemetry-admin.js polls with antenna-claims.js's poller.
    var canTelemetry = !!(root.TelemetryAdmin && root.AntennaClaims);
    var telemetry = view.view === 'telemetry' && canTelemetry;
    var updates = view.view === 'updates' && !!root.GatewayUpdateAdmin;
    function sectionTab(name, label) {
      var b = button(label, 'btn btn-secondary ac-filter', { 'data-view': name, 'aria-pressed': String(view.view === name),
        'data-testid': 'owners-admin-' + name + '-tab' });
      b.addEventListener('click', function () {
        view.view = name;
        history.replaceState(null, '', '#/tools/node-owners?view=' + name);
        renderBody();
      });
      group.appendChild(b);
    }
    sectionTab('summary', 'Summary');
    // Only while the server collects telemetry (/api/config/client), or
    // when a link asks for it.
    if (canTelemetry && (root.MC_GATEWAY_TELEMETRY === true || telemetry)) sectionTab('telemetry', 'Telemetry');
    // Always, for the operator: the section says when the gateway or
    // updates are off on this server.
    if (root.GatewayUpdateAdmin) sectionTab('updates', 'Scout updates');
    FILTERS.forEach(function (f) {
      var b = button(f[1], 'btn btn-secondary ac-filter', { 'data-filter': f[0], 'aria-pressed': String(view.view === 'links' && view.filter === f[0]) });
      b.addEventListener('click', function () { showFilter(f[0]); });
      group.appendChild(b);
    });
    bar.appendChild(group);
    var refresh = button('Refresh');
    refresh.addEventListener('click', function () {
      if (view.telemetry) view.telemetry.load();
      else if (view.updates) view.updates.load();
      else if (view.view === 'summary') loadSummary();
      else load(false);
    });
    var lock = button('Lock');
    lock.addEventListener('click', function () { session.clear(); renderBody(); });
    bar.appendChild(refresh);
    bar.appendChild(lock);
    body.appendChild(bar);
    if (summary) {
      var box = el('div', 'owners-summary');
      box.id = 'ownersAdminSummary';
      box.setAttribute('data-testid', 'owners-admin-summary');
      body.appendChild(box);
      loadSummary();
      return;
    }
    if (telemetry) {
      var tbox = el('div', 'owners-telemetry');
      tbox.id = 'ownersAdminTelemetry';
      tbox.setAttribute('data-testid', 'owners-admin-telemetry');
      body.appendChild(tbox);
      var v = view;
      var AC = root.AntennaClaims;
      view.telemetry = root.TelemetryAdmin.render(tbox, {
        session: session,
        isAlive: function () { return view === v && v.view === 'telemetry' && tbox.isConnected; },
        onAuthError: onError,
        setStatus: setStatus,
        nodeLink: nodeLink,
        fmt: fmt,
        createPoller: AC.createStatusPoller,
        pollSettings: AC.DEFAULT_SETTINGS
      });
      return;
    }
    if (updates) {
      var ubox = el('div', 'owners-updates gw-upd');
      ubox.id = 'ownersAdminUpdates';
      ubox.setAttribute('data-testid', 'owners-admin-updates');
      body.appendChild(ubox);
      var uv = view;
      view.updates = root.GatewayUpdateAdmin.render(ubox, {
        session: session,
        isAlive: function () { return view === uv && uv.view === 'updates' && ubox.isConnected; },
        onAuthError: onError,
        setStatus: setStatus,
        fmt: fmt,
        requestID: parseRequest(root.location.hash),
        onRequest: function (id) { history.replaceState(null, '', '#/tools/node-owners?view=updates&request=' + id); }
      });
      return;
    }
    if (view.view === 'telemetry' || view.view === 'updates') view.view = 'links';
    var list = el('ul', 'ac-list');
    list.id = 'ownersAdminList';
    list.setAttribute('data-testid', 'owners-admin-list');
    body.appendChild(list);
    var more = button('Show older', 'btn btn-secondary', { 'data-testid': 'owners-admin-more' });
    more.id = 'ownersAdminMore';
    more.hidden = true;
    more.addEventListener('click', function () { load(true); });
    body.appendChild(more);
    load(false);
  }

  function showFilter(name) {
    view.view = 'links';
    view.filter = name;
    history.replaceState(null, '', '#/tools/node-owners' + (name === 'active' ? '' : '?filter=' + name));
    renderBody();
  }

  // loadSummary fetches and draws the Summary section (#1114 M3).
  function loadSummary() {
    var box = document.getElementById('ownersAdminSummary');
    if (!box || !view || !session) return Promise.resolve();
    box.setAttribute('aria-busy', 'true');
    return session.request('GET', '/admin/owner-analytics', { admin: true }).then(function (data) {
      if (!view || view.view !== 'summary' || !box.isConnected) return;
      box.textContent = '';
      renderSummary(box, data || {});
      box.setAttribute('aria-busy', 'false');
    }, onError);
  }

  function nodeLink(pubkey, name) {
    var key = PUBKEY_RE.test(String(pubkey || '')) ? pubkey : '';
    var a = el(key ? 'a' : 'span', 'ac-item-name', name || key.slice(0, 12) || '(unknown node)');
    if (key) a.setAttribute('href', '#/nodes/' + key);
    return a;
  }
  function account(id, name) {
    return String(id || '') + (name ? ' (' + name + ')' : '');
  }
  function section(box, heading, testid, rows, draw, empty) {
    var h = el('h3', 'owners-summary-heading', heading);
    h.setAttribute('data-testid', testid + '-heading');
    box.appendChild(h);
    var list = el('ul', 'ac-list');
    list.setAttribute('data-testid', testid);
    (rows || []).forEach(function (r) {
      var li = el('li', 'ac-item');
      var main = el('div', 'ac-item-main');
      draw(main, r);
      li.appendChild(main);
      list.appendChild(li);
    });
    if (!list.children.length) list.appendChild(el('li', 'ac-empty', empty));
    box.appendChild(list);
    return list;
  }

  function renderSummary(box, d) {
    if (!d.enabled) {
      box.appendChild(el('p', 'text-muted', 'Owner accounts are off on this server.'));
      return;
    }
    var t = d.totals || {};
    var tot = el('p', 'owners-summary-totals', (t.owners || 0) + ' owners · ' + (t.linkedNodes || 0) + ' linked nodes · ' + (t.links || 0) +
      ' links, ' + (t.publicLinks || 0) + ' shown publicly');
    tot.setAttribute('data-testid', 'owners-summary-totals');
    box.appendChild(tot);

    var obj = d.openObjections || {};
    section(box, 'Open objections (' + (obj.count || 0) + ')', 'owners-summary-objections', obj.rows, function (main, o) {
      main.appendChild(nodeLink(o.pubkey, o.nodeName));
      main.appendChild(el('span', 'ac-item-meta', (REASON_TEXT[o.reason] || o.reason || '') + ' — from account ' +
        account(o.byAccountId, o.byDisplayName) + ', ' + fmt(o.createdAt)));
    }, 'No open objections.');
    if (obj.count) {
      var decide = button('Decide them in the list', 'btn btn-secondary', { 'data-testid': 'owners-summary-to-objections' });
      decide.addEventListener('click', function () { showFilter('objections'); });
      box.appendChild(decide);
    }

    var ph = d.pendingPhotos || {};
    section(box, photosHeading(ph), 'owners-summary-photos', ph.rows, function (main, p) {
      main.appendChild(nodeLink(p.pubkey, p.nodeName));
      main.appendChild(el('span', 'ac-item-meta', 'Uploaded ' + fmt(p.createdAt) + ' · photo ' + String(p.photoId || '')));
    }, 'No photos waiting for review.');

    section(box, 'Recent changes', 'owners-summary-changes', d.recentChanges, function (main, c) {
      main.appendChild(nodeLink(c.pubkey, c.nodeName));
      main.appendChild(el('span', 'ac-item-meta', changeText(c) + ' · ' + fmt(c.at)));
      if (c.accountId) main.appendChild(el('span', 'ac-item-meta mono', 'Account ' + account(c.accountId, c.displayName)));
    }, 'No changes yet.');

    // Trends (#1114 M4): the public charts plus the admin-only one, drawn by
    // analytics-owners.js from this answer's trend (no extra request).
    if (root.AnalyticsOwners && typeof root.AnalyticsOwners.trendSection === 'function') {
      var tr = root.AnalyticsOwners.trendSection(d.trend || {}, { admin: true });
      tr.setAttribute('data-testid', 'owners-summary-trends');
      box.appendChild(tr);
    }
  }

  function load(append) {
    var list = document.getElementById('ownersAdminList');
    var more = document.getElementById('ownersAdminMore');
    if (!list || !view || !session) return Promise.resolve();
    var filter = view.filter;
    var q = filterQuery(filter) + (append && view.next ? '&before=' + encodeURIComponent(view.next) : '');
    list.setAttribute('aria-busy', 'true');
    return session.request('GET', '/admin/account-links?' + q, { admin: true }).then(function (data) {
      if (!view || view.filter !== filter || !list.isConnected) return;
      if (!append) list.textContent = '';
      var links = data && Array.isArray(data.links) ? data.links : [];
      links.forEach(function (l) { list.appendChild(row(l)); });
      if (!list.children.length) list.appendChild(el('li', 'ac-empty', 'No links.'));
      view.next = (data && data.next) || '';
      more.hidden = !view.next;
      list.setAttribute('aria-busy', 'false');
    }, onError);
  }

  function onError(err) {
    if (err && (err.status === 401 || err.status === 403)) {
      session.clear();
      renderBody();
      setStatus(err.status === 401 ? 'The API key was not accepted.' : err.message, 'error');
      return;
    }
    setStatus((err && err.message) || 'Something went wrong.', 'error');
  }

  function row(l) {
    var li = el('li', 'ac-item');
    li.setAttribute('data-link-id', String(l.linkId || ''));
    li.setAttribute('data-testid', 'owners-admin-row');
    var main = el('div', 'ac-item-main');
    var key = PUBKEY_RE.test(l.pubkey) ? l.pubkey : '';
    var who = el(key ? 'a' : 'span', 'ac-item-name', l.nodeName || key.slice(0, 12) || '(unknown node)');
    if (key) who.setAttribute('href', '#/nodes/' + key);
    main.appendChild(who);
    main.appendChild(el('span', 'ac-item-meta', (l.role || '') + ' · ' + linkSummary(l)));
    var acct = el('span', 'ac-item-part');
    acct.appendChild(el('span', 'ac-item-part-label', 'Account: '));
    acct.appendChild(el('span', 'ac-item-part-value mono', String(l.accountId || '') + (l.displayName ? ' (' + l.displayName + ')' : '')));
    main.appendChild(acct);
    var comp = el('span', 'ac-item-part');
    var keys = companionKeys(l.companionPubkeys);
    comp.appendChild(el('span', 'ac-item-part-label', keys.label + ': '));
    var ck = el('span', 'ac-item-part-value mono owners-key', keys.text);
    ck.setAttribute('data-testid', 'owners-admin-companion');
    comp.appendChild(ck);
    main.appendChild(comp);
    var meta = 'Linked ' + fmt(l.createdAt);
    if (l.endedAt) meta += ' · ended ' + fmt(l.endedAt);
    if (l.showPublic) meta += ' · counted publicly';
    if (l.tier === 'self_reported' && l.reportedPerms != null) meta += ' · reported perms ' + l.reportedPerms + ', firmware level ' + l.reportedFw;
    main.appendChild(el('span', 'ac-item-meta', meta));
    if (l.proofHash && HASH_RE.test(l.proofHash)) {
      var proof = el('a', 'ac-item-proof', 'Proof advert');
      proof.setAttribute('href', '#/packets/' + l.proofHash);
      main.appendChild(proof);
    }
    var line = el('p', 'ac-status ac-item-status');
    line.setAttribute('aria-live', 'polite');
    (l.objections || []).forEach(function (o) { main.appendChild(objectionRow(o, line)); });
    main.appendChild(line);
    li.appendChild(main);
    if (l.status === 'active') {
      var actions = el('div', 'ac-item-actions');
      var rm = button('Remove', 'btn btn-secondary', { 'data-testid': 'owners-admin-remove' });
      rm.setAttribute('aria-label', 'Remove this owner of ' + (l.nodeName || 'the node'));
      rm.addEventListener('click', function () {
        if (rm.getAttribute('data-confirm') !== 'yes') {
          rm.setAttribute('data-confirm', 'yes');
          rm.textContent = 'Confirm remove';
          return;
        }
        decide('/admin/account-links/' + encodeURIComponent(l.linkId) + '/remove', undefined, line, 'removed');
      });
      actions.appendChild(rm);
      li.appendChild(actions);
    }
    return li;
  }

  function objectionRow(o, line) {
    var box = el('div', 'owners-objection');
    box.setAttribute('data-testid', 'owners-admin-objection');
    box.appendChild(el('strong', null, 'Objection: '));
    box.appendChild(document.createTextNode((REASON_TEXT[o.reason] || o.reason) + ' — from account ' + o.byAccountId +
      (o.byDisplayName ? ' (' + o.byDisplayName + ')' : '') + ', ' + fmt(o.createdAt)));
    var byKeys = companionKeys(o.byCompanionPubkeys);
    var ck = el('div', 'ac-item-meta mono owners-key', byKeys.label + ' ' + byKeys.text);
    box.appendChild(ck);
    if (o.note) box.appendChild(el('div', 'owners-note', '“' + o.note + '”'));
    var actions = el('div', 'ac-item-actions');
    var up = button('Uphold: remove the owner', 'btn btn-primary', { 'data-testid': 'owners-admin-uphold' });
    var dis = button('Dismiss: keep the owner', 'btn btn-secondary', { 'data-testid': 'owners-admin-dismiss' });
    up.addEventListener('click', function () { decide('/admin/link-objections/' + encodeURIComponent(o.id) + '/decide', { decision: 'upheld' }, line, 'upheld'); });
    dis.addEventListener('click', function () { decide('/admin/link-objections/' + encodeURIComponent(o.id) + '/decide', { decision: 'dismissed' }, line, 'dismissed'); });
    actions.appendChild(up);
    actions.appendChild(dis);
    box.appendChild(actions);
    return box;
  }

  // decide queues a decision and waits for the ingestor to apply it.
  function decide(path, body, line, done) {
    line.textContent = 'Queued…';
    session.request('POST', path, { admin: true, body: body }).then(function (res) {
      var AC = root.AntennaClaims;
      if (!AC || !res || !res.requestId) { load(false); return; }
      if (view.poller) view.poller.cancel();
      var v = view;
      view.poller = AC.createStatusPoller({
        settings: AC.DEFAULT_SETTINGS,
        isAlive: function () { return view === v; },
        fetchStatus: function (id) { return session.request('GET', '/account/requests/' + encodeURIComponent(id)); },
        keepGoing: function (st) { return !!st && st.status === 'queued'; },
        onUpdate: function (st) {
          // Called on every poll: only an ended request (done, error, or
          // gone once its result was pruned) refreshes the list.
          if (st && st.status === 'queued') return;
          var failed = st && st.status === 'error';
          load(false).then(function () {
            setStatus(failed ? 'Not applied: ' + (st.error || 'refused') : 'Done: ' + done + '.', failed ? 'error' : 'success');
          });
        },
        onGiveUp: function () { setStatus('The decision is still queued. Refresh in a moment.', 'info'); }
      });
      view.poller.start(res.requestId);
    }, function (err) {
      if (err && (err.status === 401 || err.status === 403)) { onError(err); return; }
      line.textContent = (err && err.message) || 'That did not work.';
    });
  }

  if (typeof root.registerPage === 'function') root.registerPage('node-owners-tool', { init: init, destroy: destroy });
  // companionKeys is how the list shows an account's companions (#1129: the
  // account, every companion of it, oldest first).
  function companionKeys(list) {
    var keys = Array.isArray(list) ? list.map(String) : [];
    return { label: keys.length === 1 ? 'Companion key' : 'Companion keys', text: keys.join(', ') };
  }

  root.AccountOwnersAdmin = { filterQuery: filterQuery, parseFilter: parseFilter, linkSummary: linkSummary, parseView: parseView, parseRequest: parseRequest,
    changeText: changeText, photosHeading: photosHeading, companionKeys: companionKeys };
})(typeof window !== 'undefined' ? window : this);
