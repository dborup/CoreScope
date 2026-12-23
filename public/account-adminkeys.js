/* === CoreScope — account-adminkeys.js (gateway downlink) ===
 *
 * The account page's view of the admin console's reports for one owned
 * repeater (contract docs/specs/gateway-downlink.md §11, step 5): the
 * phase 2 admin keys this account's admin console reported (worked out from
 * its admin passkeys), with the status it reported, and the last
 * access list an admin session of the account read
 * from the node, with the admin entries no known key explains marked.
 *
 * Server contract (cmd/server/accounts_adminkeys.go):
 *   GET /api/account/nodes/{pubkey}/admin-keys
 *     → {keys:[{key, status, firstAt, reportedAt}],
 *        accessList: null | {readAt, entries:[{prefix, perms, admin, known, key, status, backAfterRemoval}]},
 *        coOwners, max}
 *     401 signed out · 404 no console, or no active verified link
 *   known is "telemetry", "companion", "reported" or "" (no key the server
 *   knows of explains the entry).
 *
 * The block sits closed on the node's owner card (account-links.js) where
 * the config says the console can be opened from this host
 * (Account.adminConsole), for a verified link to a repeater: the
 * console handles repeaters only. It reads the node's reports when it is
 * first opened, one request for that node; a failed read is tried again on
 * the next open or with "Try again".
 *
 * The wording follows the console's own (admin-console/check.js and
 * enrol.js). The console runs on its own origin and loads none of the main
 * app's files, nor the main app its files (§10), so the words are kept here
 * too.
 *
 * Everything reaches the page through textContent or a non-URL attribute.
 * The pure helpers have no DOM or network access and are tested in Node
 * (test-account-adminkeys.js).
 */
(function (root) {
  'use strict';

  function own(map, k, fallback) { return Object.prototype.hasOwnProperty.call(map, k) ? map[k] : fallback; }

  // ── Pure helpers ──────────────────────────────────────────────────────

  // offered: the console can be opened from this host, the link is
  // verified (the server's read requires it), and the node is a repeater.
  function offered(l, adminConsole) {
    return !!(adminConsole && l && l.tier === 'verified' && String(l.role || '').trim().toLowerCase() === 'repeater');
  }

  // A key's status as the admin console reported it (§11 step 5).
  var STATUS_TEXT = {
    pending: 'pending',
    enrolled: 'enrolled',
    removal_requested: 'removal requested',
    removed: 'removed (seen in the node’s memory)'
  };
  function statusText(status) { return own(STATUS_TEXT, status, 'unknown'); }

  var ROLE_TEXT = ['guest', 'read-only', 'read-write', 'admin'];
  function roleText(perms) { return ROLE_TEXT[Number(perms) & 3]; }

  function when(ms, withTime) {
    var opts = { day: 'numeric', month: 'short', year: 'numeric' };
    if (withTime) { opts.hour = '2-digit'; opts.minute = '2-digit'; }
    try { return new Date(Number(ms)).toLocaleString(undefined, opts); } catch (e) { return ''; }
  }

  // A key: its first 6 bytes, as the access list shows them, its status
  // and since when.
  function keyText(k) {
    return String(k.key).slice(0, 12) + ' · ' + statusText(k.status) + ' · since ' + when(k.reportedAt);
  }

  var WHO_TEXT = {
    telemetry: 'MeshView’s telemetry key',
    companion: 'your companion'
  };

  // An entry of the list: its text, and flag when it is to be checked: an
  // admin entry no known key explains, or a key reported removed that is
  // back (a replayed enrollment after a reboot, §12).
  function entryText(e) {
    var parts = [String(e.prefix), roleText(e.perms)];
    if (e.known === 'reported') parts.push('one of your admin keys, ' + statusText(e.status));
    else parts.push(own(WHO_TEXT, e.known, 'no key you know'));
    var flag = '';
    if (e.backAfterRemoval) flag = 'Check this: it was reported removed, and it is back';
    else if (e.admin && !e.known) flag = 'Check this: no key you know explains this admin entry';
    if (flag) parts.push(flag);
    return { text: parts.join(' · '), flag: !!flag };
  }

  // The list's line: when it was read, its admin entries, and how many of
  // them are to be checked.
  function listSummary(list) {
    var entries = list.entries || [];
    var admins = entries.filter(function (e) { return e.admin; }).length;
    var marked = entries.filter(function (e) { return entryText(e).flag; }).length;
    return 'Read ' + when(list.readAt, true) + ': ' + admins + ' admin entr' + (admins === 1 ? 'y' : 'ies') + ', ' +
      (marked ? marked + ' to check.' : 'none to check.');
  }

  // Why the reports did not load.
  function loadError(err) {
    var status = err && err.status;
    if (status === 401) return 'You are signed out. Sign in again to see this.';
    if (status === 404) return 'Not available: the admin console is off on this site, or this node is no longer linked to your account.';
    var msg = status && err.message ? String(err.message) : '';
    if (!msg) return 'This did not load. Check the connection and try again.';
    return 'This did not load: ' + msg + (/[.!?]$/.test(msg) ? '' : '.');
  }

  // ── DOM ───────────────────────────────────────────────────────────────

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function rows(testid, items) {
    var ul = el('ul', 'acct-adminkeys-rows');
    ul.setAttribute('data-testid', testid);
    items.forEach(function (x) {
      var li = el('li', null, x.text);
      if (x.flag) li.setAttribute('data-flag', 'yes');
      ul.appendChild(li);
    });
    return ul;
  }

  function draw(body, r) {
    body.textContent = '';
    body.appendChild(el('p', 'acct-muted', 'What your admin console reported. Only you see this. To check or remove ' +
      'keys, open the admin console from the node’s page.'));
    body.appendChild(el('h3', 'acct-h3', 'Your admin keys'));
    var keys = (r && r.keys) || [];
    if (keys.length) body.appendChild(rows('account-admin-keys-keys', keys.map(function (k) { return { text: keyText(k) }; })));
    else body.appendChild(el('p', 'acct-muted', 'Your admin console has reported no admin key for this node.'));
    body.appendChild(el('h3', 'acct-h3', 'Last access list'));
    var list = r && r.accessList;
    if (list) {
      var sum = el('p', 'acct-adminkeys-sum', listSummary(list));
      sum.setAttribute('data-testid', 'account-admin-keys-summary');
      body.appendChild(sum);
      body.appendChild(rows('account-admin-keys-list', (list.entries || []).map(entryText)));
    } else {
      body.appendChild(el('p', 'acct-muted', 'No access list yet. The admin console reads one when it checks the node.'));
    }
    if (r && r.coOwners) {
      body.appendChild(el('p', 'acct-muted', 'Another account also owns this node. Its admin keys show in the list as keys you ' +
        'do not know.'));
    }
  }

  // mount adds the closed block to card when offered. deps: { call,
  // adminConsole }. Returns the block, or null.
  function mount(card, l, deps) {
    if (!card || !deps || typeof deps.call !== 'function' || !offered(l, deps.adminConsole)) return null;
    var box = el('details', 'acct-adminkeys');
    box.setAttribute('data-testid', 'account-admin-keys');
    box.appendChild(el('summary', 'acct-adminkeys-title', 'Admin keys and access list'));
    var body = el('div', 'acct-adminkeys-body');
    body.setAttribute('aria-live', 'polite');
    box.appendChild(body);
    var loading = false, loaded = false;
    function load() {
      loading = true;
      body.setAttribute('data-state', 'loading');
      body.textContent = '';
      body.appendChild(el('p', 'acct-muted', 'Loading…'));
      deps.call('GET', '/account/nodes/' + encodeURIComponent(l.pubkey) + '/admin-keys').then(function (r) {
        loading = false;
        loaded = true;
        draw(body, r);
        body.setAttribute('data-state', 'ready');
      }, function (err) {
        loading = false;
        body.textContent = '';
        var p = el('p', 'acct-adminkeys-error', loadError(err));
        p.setAttribute('role', 'alert');
        body.appendChild(p);
        var again = el('button', 'btn btn-secondary', 'Try again');
        again.type = 'button';
        again.setAttribute('data-testid', 'account-admin-keys-retry');
        again.addEventListener('click', load);
        body.appendChild(again);
        body.setAttribute('data-state', 'error');
      });
    }
    box.addEventListener('toggle', function () { if (box.open && !loading && !loaded) load(); });
    card.appendChild(box);
    return box;
  }

  root.AccountAdminKeys = {
    mount: mount,
    offered: offered,
    statusText: statusText,
    keyText: keyText,
    entryText: entryText,
    listSummary: listSummary,
    loadError: loadError
  };
})(typeof window !== 'undefined' ? window : this);
