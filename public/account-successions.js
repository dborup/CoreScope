/* === CoreScope — account-successions.js (#1340, owner part, M1) ===
 *
 * "My new node replaces my old one" on the account page: in the open row of
 * an owned node, "Replaces an earlier key…" opens a short picker of the
 * account's other verified nodes, then a confirmation naming both; once
 * saved, the row says "Replaces <old> (until <date>). Only you see this."
 * with Remove. The old node's own row (when it is still shown) says
 * "Replaced by <new>". A record whose new node has no row here (left,
 * hidden) is listed under the rows.
 *
 * Nothing about it is shown to anyone else (owner decision 3), and it links
 * the two pages only (decision 4). A node that hides itself by its name may
 * be listed here, to its own account, while the account holds a verified
 * link to it (decision 2); the server never sends a blacklisted one, nor a
 * hidden one the account left: such a side has no key and no name, and is
 * "an earlier node" here.
 *
 * Server contract (cmd/server/accounts_successions.go):
 *   POST   /api/account/successions {oldPubkey, newPubkey} → 202 {requestId}
 *            404: either node is not a verified node of this account (one
 *            answer for unknown, another account's, self-reported, blacklisted)
 *   DELETE /api/account/successions/{id}                  → 202 {requestId}; 404 not the account's
 *   GET    /api/account/requests/{id}                     → {status: queued|done|error, error}
 *   GET /api/account carries successions:[{id, old, new, createdAt}] and
 *   successionCandidates:[node], node = {pubkey, name, role, lastSeen,
 *   hidden, gone}; limits.maxSuccessions.
 *
 * The picker is a short form inside the row, not a state to share, so it is
 * not in the address; the row itself is (#/account?tab=links&node=…).
 * Every server string reaches the page through textContent or a non-URL
 * attribute. The pure helpers have no DOM or network access and are tested
 * in Node (test-1340-account-successions.js).
 */
(function (root) {
  'use strict';

  // ── Pure helpers ──────────────────────────────────────────────────────

  function lower(s) { return String(s || '').toLowerCase(); }
  function list(acc, key) { return (acc && Array.isArray(acc[key])) ? acc[key] : []; }

  // forNew is the record in which pubkey is the new node, else null.
  function forNew(acc, pubkey) {
    var k = lower(pubkey);
    return list(acc, 'successions').filter(function (s) { return s && s.new && s.new.pubkey && lower(s.new.pubkey) === k; })[0] || null;
  }

  // forOld is the record in which pubkey is the old node, else null.
  function forOld(acc, pubkey) {
    var k = lower(pubkey);
    return list(acc, 'successions').filter(function (s) { return s && s.old && s.old.pubkey && lower(s.old.pubkey) === k; })[0] || null;
  }

  // candidates are the nodes the account may name as the one newKey
  // replaced: its verified nodes (the server's list), except newKey
  // itself, one that already has a replacement recorded, and one that would
  // make a loop (newKey already leads to it). The server checks all of it
  // again.
  function candidates(acc, newKey) {
    var nk = lower(newKey);
    var next = {};
    list(acc, 'successions').forEach(function (s) {
      if (s && s.old && s.old.pubkey && s.new && s.new.pubkey) next[lower(s.old.pubkey)] = lower(s.new.pubkey);
    });
    var after = {};
    for (var cur = nk, i = 0; next[cur] && i <= list(acc, 'successions').length; i++) {
      cur = next[cur];
      after[cur] = true;
    }
    return list(acc, 'successionCandidates').filter(function (n) {
      var k = lower(n && n.pubkey);
      return k && k !== nk && !next[k] && !after[k];
    });
  }

  // The account pages' one date format (account.js).
  function dateText(iso) {
    var ms = Date.parse(String(iso || ''));
    if (!isFinite(ms)) return '';
    return root.Account && root.Account.dateText ? root.Account.dateText(ms) : new Date(ms).toISOString().slice(0, 10);
  }

  // label is a node's name, else the start of its key, else fallback (a
  // side the server may not name).
  function label(n, fallback) {
    if (n && n.name) return String(n.name);
    if (n && n.pubkey) return String(n.pubkey).slice(0, 12) + '…';
    return fallback;
  }

  // nodeDetail is the picker's second line: role, last heard, and what
  // the owner alone sees.
  function nodeDetail(n) {
    var parts = [];
    if (n.role) parts.push(String(n.role));
    var d = dateText(n.lastSeen);
    parts.push(n.gone ? 'no longer stored' : d ? 'last heard ' + d : 'never heard');
    if (n.hidden) parts.push('hidden, only you see it');
    return parts.join(' · ');
  }

  // savedText is the new node's line: "Replaces Mast-Old (until 30 Dec
  // 2026). Only you see this."
  function savedText(rec) {
    var o = rec && rec.old;
    var d = o && !o.gone ? dateText(o.lastSeen) : '';
    return 'Replaces ' + label(o, 'an earlier node') + (d ? ' (until ' + d + ')' : '') +
      (o && o.gone ? ' (no longer stored)' : '') + '. Only you see this.';
  }

  // replacedByText is the old node's line.
  function replacedByText(rec) {
    return 'Replaced by ' + label(rec && rec.new, 'a later node') + '. Only you see this.';
  }

  // confirmText says what Confirm records, naming both.
  function confirmText(newNode, oldNode) {
    return label(newNode, 'This node') + ' replaces ' + label(oldNode, 'an earlier node') + '. Only you see this.';
  }

  // REFUSED is the one text for the server's 404 (owner decision 1 and the
  // plan's words): unknown, hidden, not yours and self-reported alike.
  var REFUSED = 'This could not be saved. Both nodes must be linked to your account as verified.';

  // others are the records whose new node has no row on this page (keys
  // is the set of owned rows' keys), oldest first: they are listed under
  // the rows.
  function others(acc, keys) {
    return list(acc, 'successions').filter(function (s) {
      var nk = s && s.new && lower(s.new.pubkey);
      return !(nk && keys[nk]);
    });
  }

  // ── DOM helpers ───────────────────────────────────────────────────────

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function button(text, cls, testid) {
    var b = el('button', cls, text);
    b.type = 'button';
    if (testid) b.setAttribute('data-testid', testid);
    return b;
  }

  // removeButton removes rec; tools come from the owner card
  // (account-links.js): {queueWrite(texts, send, restore, onFail),
  // status(text, kind), keepFocus(testid)}.
  function removeButton(rec, deps, tools, what) {
    var b = button('Remove', 'btn btn-secondary acct-succession-btn', 'account-succession-remove');
    b.setAttribute('aria-label', 'Remove: ' + what);
    b.addEventListener('click', function () {
      b.disabled = true;
      if (tools.keepFocus) tools.keepFocus('account-succession-start');
      tools.queueWrite({ waiting: 'Removing…', done: 'Removed.', failed: 'Removing did not work' }, function () {
        return deps.call('DELETE', '/account/successions/' + encodeURIComponent(rec.id));
      }, function () { b.disabled = false; }, function () {
        tools.status('Removing did not work. Try again.', 'error');
        b.focus();
      });
    });
    return b;
  }

  // mount adds the block for owned node l to its open row (panel).
  function mount(panel, l, deps, tools) {
    var acc = deps.account || {};
    var box = el('div', 'acct-succession');
    box.setAttribute('data-testid', 'account-succession');
    var mine = forNew(acc, l.pubkey);
    var after = forOld(acc, l.pubkey);
    if (mine) {
      var line = el('p', 'acct-succession-line', savedText(mine));
      line.setAttribute('data-testid', 'account-succession-saved');
      box.appendChild(line);
      box.appendChild(removeButton(mine, deps, tools, savedText(mine)));
    } else {
      startPicker(box, l, deps, tools);
    }
    if (after) {
      var by = el('p', 'acct-succession-line', replacedByText(after));
      by.setAttribute('data-testid', 'account-succession-replaced-by');
      box.appendChild(by);
      if (!mine) box.appendChild(removeButton(after, deps, tools, replacedByText(after)));
    }
    panel.appendChild(box);
  }

  // startPicker is "Replaces an earlier key…": choose, confirm, save.
  function startPicker(box, l, deps, tools) {
    var acc = deps.account || {};
    var start = button('Replaces an earlier key…', 'btn btn-secondary acct-succession-btn', 'account-succession-start');
    start.setAttribute('aria-expanded', 'false');
    var sheet = el('div', 'acct-succession-sheet');
    sheet.setAttribute('data-testid', 'account-succession-sheet');
    sheet.id = 'acct-succession-' + String(l.pubkey).replace(/[^0-9a-fA-F]/g, '').slice(0, 64);
    start.setAttribute('aria-controls', sheet.id);
    sheet.hidden = true;
    box.appendChild(start);
    box.appendChild(sheet);
    var chosen = null;

    function close() {
      sheet.hidden = true;
      sheet.textContent = '';
      start.setAttribute('aria-expanded', 'false');
      start.focus();
    }

    function choose() {
      sheet.textContent = '';
      var opts = candidates(acc, l.pubkey);
      var fs = el('fieldset', 'acct-fieldset');
      fs.appendChild(el('legend', null, 'Which key did ' + label(l, 'this node') + ' replace?'));
      if (!opts.length) {
        var none = el('p', 'acct-muted', 'None of your other nodes can be chosen. Link the old node first: only verified nodes of yours can be chosen.');
        none.setAttribute('data-testid', 'account-succession-none');
        fs.appendChild(none);
      }
      var group = 'acct-suc-' + sheet.id;
      opts.forEach(function (n) {
        var lab = el('label', 'acct-radio acct-succession-option');
        lab.setAttribute('data-testid', 'account-succession-option');
        lab.setAttribute('data-pubkey', n.pubkey);
        var r = el('input');
        r.type = 'radio';
        r.name = group;
        r.value = n.pubkey;
        if (chosen && chosen.pubkey === n.pubkey) r.checked = true;
        r.addEventListener('change', function () { chosen = n; next.disabled = false; });
        lab.appendChild(r);
        var text = el('span', 'acct-succession-option-text');
        text.appendChild(el('span', 'acct-succession-option-name', label(n, '')));
        text.appendChild(el('span', 'acct-muted acct-succession-option-detail', nodeDetail(n)));
        lab.appendChild(text);
        fs.appendChild(lab);
      });
      if (opts.length) fs.appendChild(el('p', 'acct-muted acct-hint', 'Only verified nodes of yours can be chosen.'));
      sheet.appendChild(fs);
      var row = el('div', 'acct-row acct-succession-actions');
      var cancel = button('Cancel', 'btn btn-secondary', 'account-succession-cancel');
      cancel.addEventListener('click', close);
      var next = button('Next', 'btn btn-primary', 'account-succession-next');
      next.disabled = !chosen || !opts.some(function (n) { return n.pubkey === chosen.pubkey; });
      next.addEventListener('click', function () { if (chosen) confirm(); });
      row.appendChild(cancel);
      if (opts.length) row.appendChild(next);
      sheet.appendChild(row);
      var first = sheet.querySelector('input');
      (first || cancel).focus();
    }

    function confirm() {
      sheet.textContent = '';
      var q = el('p', 'acct-succession-confirm', confirmText(l, chosen));
      q.setAttribute('data-testid', 'account-succession-confirm-text');
      sheet.appendChild(q);
      sheet.appendChild(el('p', 'acct-muted acct-hint', label(chosen, '') + ': ' + nodeDetail(chosen)));
      var row = el('div', 'acct-row acct-succession-actions');
      var back = button('Back', 'btn btn-secondary', 'account-succession-back');
      back.addEventListener('click', choose);
      var ok = button('Confirm', 'btn btn-primary', 'account-succession-confirm');
      ok.addEventListener('click', function () {
        ok.disabled = back.disabled = true;
        var old = chosen;
        if (tools.keepFocus) tools.keepFocus('account-succession-remove');
        tools.queueWrite({
          waiting: 'Saving…',
          done: 'Saved. ' + savedText({ old: old }),
          failed: 'This could not be saved'
        }, function () {
          return deps.call('POST', '/account/successions', { oldPubkey: old.pubkey, newPubkey: l.pubkey });
        }, function () { ok.disabled = back.disabled = false; }, function (err) {
          tools.status(err && err.status === 404 ? REFUSED : 'This could not be saved. Try again.', 'error');
          ok.focus();
        });
      });
      row.appendChild(back);
      row.appendChild(ok);
      sheet.appendChild(row);
      ok.focus();
    }

    start.addEventListener('click', function () {
      if (!sheet.hidden) { close(); return; }
      sheet.hidden = false;
      start.setAttribute('aria-expanded', 'true');
      choose();
    });
  }

  // mountOthers lists, under the owned rows, the records whose new node has
  // no row (keys: the rows' keys, lower-case). Nothing when there is none.
  function mountOthers(host, deps, keys, tools) {
    var recs = others(deps.account, keys);
    if (!recs.length) return;
    var box = el('div', 'acct-succession-others');
    box.setAttribute('data-testid', 'account-succession-others');
    box.appendChild(el('h3', 'acct-h3', 'Other replacements you recorded'));
    var ul = el('ul', 'acct-succession-list');
    recs.forEach(function (rec) {
      var li = el('li', 'acct-succession-item');
      li.setAttribute('data-testid', 'account-succession-other');
      var text = label(rec.new, 'A later node') + ' replaces ' + label(rec.old, 'an earlier node') + '. Only you see this.';
      li.appendChild(el('span', 'acct-succession-line', text));
      li.appendChild(removeButton(rec, deps, tools, text));
      ul.appendChild(li);
    });
    box.appendChild(ul);
    host.appendChild(box);
  }

  root.AccountSuccessions = {
    forNew: forNew,
    forOld: forOld,
    candidates: candidates,
    label: label,
    nodeDetail: nodeDetail,
    savedText: savedText,
    replacedByText: replacedByText,
    confirmText: confirmText,
    others: others,
    REFUSED: REFUSED,
    mount: mount,
    mountOthers: mountOthers
  };
})(typeof window !== 'undefined' ? window : this);
