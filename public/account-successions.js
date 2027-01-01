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
 * "Saving…", every refusal and every failure of Confirm show in the open
 * sheet, under Confirm, where a phone shows them (review F1 of PR#2008);
 * only the saved line goes to the section's status line. A refusal keeps
 * the sheet open on the confirmation, with the choice, across the redraw
 * every write ends with. Escape goes one step back.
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

  // sideText is label with "(no longer stored)" for a key that neither
  // nodes nor inactive_nodes holds any more.
  function sideText(n, fallback) {
    return label(n, fallback) + (n && n.gone ? ' (no longer stored)' : '');
  }

  // sentence ends s with one full stop: after the "…" of a key's start it
  // adds none.
  function sentence(s) { return /[.…]$/.test(s) ? s : s + '.'; }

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
    return sentence('Replaces ' + label(o, 'an earlier node') + (d ? ' (until ' + d + ')' : '') +
      (o && o.gone ? ' (no longer stored)' : '')) + ' Only you see this.';
  }

  // replacedByText is the old node's line.
  function replacedByText(rec) {
    return sentence('Replaced by ' + sideText(rec && rec.new, 'a later node')) + ' Only you see this.';
  }

  // confirmText says what Confirm records, naming both.
  function confirmText(newNode, oldNode) {
    return sentence(label(newNode, 'This node') + ' replaces ' + label(oldNode, 'an earlier node')) + ' Only you see this.';
  }

  // otherText is a record listed under the rows.
  function otherText(rec) {
    return sentence(sideText(rec && rec.new, 'A later node') + ' replaces ' + sideText(rec && rec.old, 'an earlier node')) + ' Only you see this.';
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

  // ── Kept across redraws ───────────────────────────────────────────────

  // held is, per owned row (lower-case key), a confirmation that was
  // refused: {chosen, text, kind, said}. Every write ends with the page
  // drawn again (deps.refresh), so the row's sheet reopens from it, on the
  // confirmation, with the choice and the reason (review F2 of PR#2008).
  // said: the reason was already put in a live line once. One visit of
  // the page (deps.view); at most one entry per owned row.
  var held = { view: null, rows: {} };
  function heldRows(deps) {
    if (held.view !== deps.view) { held.view = deps.view; held.rows = {}; }
    return held.rows;
  }

  // later runs fn after the redraw in progress is done (and focus is put
  // back), so a live line that gets its text then is heard once.
  function later(fn) {
    if (typeof root.setTimeout === 'function') root.setTimeout(fn, 0);
    else fn();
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
    if (mine) delete heldRows(deps)[lower(l.pubkey)];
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
    var key = lower(l.pubkey);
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
    // step is what the sheet shows: null (closed), 'choose' or 'confirm';
    // back is the confirmation's Back, disabled while Confirm saves.
    var step = null;
    var back = null;

    function forget() { delete heldRows(deps)[key]; }

    function close() {
      forget();
      step = null;
      sheet.hidden = true;
      sheet.textContent = '';
      start.setAttribute('aria-expanded', 'false');
      start.focus();
    }

    function choose() {
      forget();
      step = 'choose';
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
      var picked = null;
      opts.forEach(function (n) {
        var lab = el('label', 'acct-radio acct-succession-option');
        lab.setAttribute('data-testid', 'account-succession-option');
        lab.setAttribute('data-pubkey', n.pubkey);
        var r = el('input');
        r.type = 'radio';
        r.name = group;
        r.value = n.pubkey;
        if (chosen && chosen.pubkey === n.pubkey) { r.checked = true; picked = r; }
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
      next.disabled = !picked;
      next.addEventListener('click', function () { if (chosen) confirm(null); });
      row.appendChild(cancel);
      if (opts.length) row.appendChild(next);
      sheet.appendChild(row);
      (picked || sheet.querySelector('input') || cancel).focus();
    }

    // confirm shows the confirmation for chosen; kept is a refusal held
    // across the redraw ({text, kind, said}), else null.
    function confirm(kept) {
      step = 'confirm';
      sheet.textContent = '';
      var q = el('p', 'acct-succession-confirm', confirmText(l, chosen));
      q.setAttribute('data-testid', 'account-succession-confirm-text');
      sheet.appendChild(q);
      sheet.appendChild(el('p', 'acct-muted acct-hint', label(chosen, '') + ': ' + nodeDetail(chosen)));
      var row = el('div', 'acct-row acct-succession-actions');
      back = button('Back', 'btn btn-secondary', 'account-succession-back');
      back.addEventListener('click', choose);
      var ok = button('Confirm', 'btn btn-primary', 'account-succession-confirm');
      // The outcome line under Confirm: a live region, so each text in it
      // is heard once; it keeps its height while empty, so nothing moves.
      var out = el('p', 'acct-status acct-succession-outcome');
      out.setAttribute('data-testid', 'account-succession-outcome');
      out.setAttribute('aria-live', 'polite');
      function say(text, kind) {
        out.textContent = text || '';
        out.setAttribute('data-kind', kind || 'info');
        if (text && out.isConnected && typeof out.scrollIntoView === 'function') out.scrollIntoView({ block: 'nearest' });
      }
      ok.addEventListener('click', function () {
        var thisBack = back;
        ok.disabled = thisBack.disabled = true;
        var old = chosen;
        forget();
        if (tools.keepFocus) tools.keepFocus('account-succession-remove');
        tools.queueWrite({
          waiting: 'Saving…',
          done: 'Saved. ' + savedText({ old: old }),
          failed: 'This could not be saved'
        }, function () {
          return deps.call('POST', '/account/successions', { oldPubkey: old.pubkey, newPubkey: l.pubkey });
        }, function () { ok.disabled = thisBack.disabled = false; }, function (err) {
          // The server refused it (or the request failed): no redraw.
          var text = err && err.status === 404 ? REFUSED : 'This could not be saved. Try again.';
          heldRows(deps)[key] = { chosen: old, text: text, kind: 'error', said: true };
          ok.focus();
          say(text, 'error');
        }, {
          waiting: function (text) { say(text, 'info'); },
          // The ingestor refused it after the 202: the page is drawn again
          // at once, and the row's sheet reopens from held.
          outcome: function (flash) {
            heldRows(deps)[key] = { chosen: old, text: flash.text, kind: flash.kind, said: false };
            if (tools.keepFocus) tools.keepFocus('account-succession-confirm');
          }
        });
      });
      row.appendChild(back);
      row.appendChild(ok);
      sheet.appendChild(row);
      sheet.appendChild(out);
      if (!kept) {
        ok.focus();
        return;
      }
      if (kept.said) say(kept.text, kept.kind);
      else {
        kept.said = true;
        later(function () { if (out.isConnected) say(kept.text, kept.kind); });
      }
    }

    // Escape goes one step back: from the confirmation to the choice
    // (not while Confirm saves), from the choice to closed.
    sheet.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape' || !step || (step === 'confirm' && back && back.disabled)) return;
      e.preventDefault();
      e.stopPropagation();
      if (step === 'confirm') choose();
      else close();
    });

    start.addEventListener('click', function () {
      if (!sheet.hidden) { close(); return; }
      sheet.hidden = false;
      start.setAttribute('aria-expanded', 'true');
      choose();
    });

    // A refusal before this redraw: open on the confirmation again.
    var kept = heldRows(deps)[key];
    if (kept && kept.chosen) {
      chosen = kept.chosen;
      sheet.hidden = false;
      start.setAttribute('aria-expanded', 'true');
      confirm(kept);
    }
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
      var text = otherText(rec);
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
    otherText: otherText,
    others: others,
    REFUSED: REFUSED,
    mount: mount,
    mountOthers: mountOthers
  };
})(typeof window !== 'undefined' ? window : this);
