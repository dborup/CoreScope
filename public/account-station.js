/* === CoreScope — account-station.js (#1018 M2d) === */
'use strict';

// Station data through owner links: an owner of a repeater or room server
// (linked to their account, verified or by admin login) edits its station
// data on the node page without a code or an advert, and sees the change
// log. The form itself is the node page's owner form (antenna-claims.js);
// this module decides whether the viewer is an owner, sends the edit,
// waits until the ingestor applied it, and renders the change log.
//
// Server contract (cmd/server/accounts_station.go):
//   POST /api/account/nodes/{pubkey}/station  {heightM|clear, details|clearDetails}
//        → 202 {requestId, review?: probation|objection}; requestId is also the
//          id of the edit's claim row, which a station photo upload takes
//          (#1017 M5/M6) while the edit sets details
//          403 closed · 404 not your node / hidden / no position · 429
//   GET  /api/account/requests/{id}           → {status: queued|done|error, error}
//   GET  /api/account/nodes/{pubkey}/history  → {pubkey, entries: [{at, by, mine?, via, tier?,
//        heightOp?, heightM?, detailsOp?, details?, status, inForce}], review?, reviewUntil?}
//        (owners only; never the administrator contact)
//
// Every server string reaches the page through textContent only. Nothing is
// stored in the browser. The pure helpers have no DOM or network access and
// are tested in Node (test-1018-m2d-station.js).

(function (root) {
  // ── Pure helpers ──────────────────────────────────────────────────────

  function fmtDate(ms) {
    var d = new Date(ms);
    return isFinite(d.getTime()) ? d.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
  }

  // ownerHint is the line above the owner's form.
  function ownerHint(link) {
    var how = link && link.tier === 'self_reported' ? 'linked by an admin login' : 'a verified owner';
    return 'You own this node (' + how + '). What you save here is used straight away: no code and no advert needed. ' +
      'A new public contact or hardware model text is checked by an administrator first.';
  }

  // reviewText says why every edit of this owner waits for the
  // administrator now, or '' when they apply at once.
  function reviewText(review, until) {
    if (review === 'probation') {
      return 'You joined a node that already had an owner, so your changes are checked by an administrator' +
        (until ? ' until ' + fmtDate(until) : ' for a few days') + '. This protects the owners who were here first.';
    }
    if (review === 'objection') return 'Another owner objected to your link, so your changes wait for the administrator’s decision.';
    return '';
  }

  // savedText is the line after a station edit was applied. review is the
  // POST answer's; heldFreeText whether the edit carried a new public
  // contact or model text (it waits for the administrator).
  function savedText(review, heldFreeText) {
    if (review) return { text: 'Sent to the administrator. ' + reviewText(review, null), kind: 'info' };
    if (heldFreeText) return { text: 'Saved. The public contact or model text is shown once an administrator has checked it.', kind: 'success' };
    return { text: 'Saved. The node page shows it now.', kind: 'success' };
  }

  // removeBody is the clear-only edit of "Remove my station data" (review
  // PR#1095 N4): it sets nothing, so the server takes it for a node without
  // a position. The details part only where the site has station details.
  function removeBody(detailsEnabled) {
    return detailsEnabled ? { clear: true, clearDetails: true } : { clear: true };
  }

  // removedText is the line after a removal was applied (or sent for review).
  function removedText(review) {
    if (review) return { text: 'Sent to the administrator. ' + reviewText(review, null), kind: 'info' };
    return { text: 'Your station data was removed.', kind: 'success' };
  }

  // saveError maps a refused POST to the owner's words.
  function saveError(err) {
    var s = err && err.status;
    if (s === 404) return 'You are not an owner of this node any more, or it has no position. Reload the page.';
    if (s === 403) return 'Station data cannot be changed on this site right now.';
    if (s === 429) return 'Too many changes right now. Please try again in a while.';
    if (s === 401) return 'You are signed out. Sign in on the Account page and try again.';
    return (err && err.message) || 'That did not work. Please try again.';
  }

  // heldFreeText: the body sets a public contact or model text other than
  // the one in force (current: the /station details, or null).
  function heldFreeText(body, current) {
    var d = body && body.details;
    if (!d) return false;
    var cur = current || {};
    return (!!d.contactPublic && d.contactPublic !== (cur.contactPublic || '')) ||
      (!!d.hardwareModel && d.hardwareModel !== (cur.hardwareModel || ''));
  }

  var STATUS = {
    approved: 'In use',
    superseded: 'Replaced',
    proven: 'Waiting for the administrator',
    rejected: 'Rejected by the administrator',
    revoked: 'Withdrawn by the administrator'
  };

  // entryWhat is what one change did, in words; fmtDetails turns a details
  // set into its "label value" text (AntennaClaims' wording).
  function entryWhat(e, fmtDetails) {
    var bits = [];
    if (e.heightOp === 'set' && typeof e.heightM === 'number') bits.push('height ' + e.heightM.toFixed(1) + ' m');
    if (e.heightOp === 'clear') bits.push('height removed');
    if (e.detailsOp === 'set') {
      var t = fmtDetails ? fmtDetails(e.details) : '';
      bits.push(t ? 'details: ' + t : 'details set');
    }
    if (e.detailsOp === 'clear') bits.push('details removed');
    return bits.join('; ');
  }

  // historyRows turns the change log into display rows.
  function historyRows(entries, fmtDetails) {
    return (Array.isArray(entries) ? entries : []).map(function (e) {
      var status = STATUS[e.status] || e.status || '';
      if (e.status === 'approved' && !e.inForce) status = 'Replaced';
      return {
        when: fmtDate(e.at),
        who: String(e.by || '') + (e.tier === 'self_reported' ? ' (admin login)' : ''),
        what: entryWhat(e, fmtDetails),
        status: status,
        inForce: !!e.inForce,
        mine: !!e.mine
      };
    });
  }

  // ── Network ───────────────────────────────────────────────────────────

  function acct() { return root.Account || null; }

  // ownerLink resolves with the account's link to pubkey, or null: signed
  // out, accounts off, or not an owner. No request beyond the account's
  // own boot (one per page load).
  function ownerLink(pubkey) {
    var A = acct();
    if (!A || typeof A.boot !== 'function' || typeof A.linkFor !== 'function') return Promise.resolve(null);
    return A.boot().then(function () { return A.enabled() ? A.linkFor(pubkey) : null; }, function () { return null; });
  }

  // save sends the edit and resolves once the ingestor applied it with
  // {review, requestId}, or rejects with an Error whose message is for the
  // owner.
  function save(pubkey, body, isAlive) {
    var A = acct();
    return A.call('POST', '/account/nodes/' + encodeURIComponent(pubkey) + '/station', body).then(function (res) {
      return new Promise(function (resolve, reject) {
        A.waitApplied(res && res.requestId, isAlive, function (st) {
          var out = root.AccountLinks ? root.AccountLinks.writeOutcome(st) : { ok: st && st.status === 'done', error: st && st.error };
          if (out.ok) resolve({ review: res.review || '', requestId: res.requestId });
          else reject(new Error(out.error || (out.unknown ? 'No answer yet. Reload the page in a moment to see whether it was saved.' : 'That did not work. Please try again.')));
        });
      });
    }, function (err) { throw new Error(saveError(err)); });
  }

  // ── Change log ────────────────────────────────────────────────────────

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // mountHistory fills host with the node's change log (owners only), and
  // calls onReview with the review state. One request per call.
  function mountHistory(host, pubkey, fmtDetails, onReview) {
    if (!host) return;
    var A = acct();
    A.call('GET', '/account/nodes/' + encodeURIComponent(pubkey) + '/history').then(function (h) {
      if (!host.isConnected) return;
      if (onReview) onReview(reviewText(h && h.review, h && h.reviewUntil));
      host.textContent = '';
      var rows = historyRows(h && h.entries, fmtDetails);
      var box = el('details', 'acst-history');
      box.setAttribute('data-testid', 'acst-history');
      box.appendChild(el('summary', null, 'Change log (' + rows.length + ')'));
      if (!rows.length) box.appendChild(el('p', 'text-muted', 'No changes yet.'));
      var list = el('ol', 'acst-history-list');
      rows.forEach(function (r) {
        var li = el('li', 'acst-entry' + (r.inForce ? ' acst-in-force' : ''));
        li.setAttribute('data-testid', 'acst-entry');
        var head = el('div', 'acst-entry-head');
        head.appendChild(el('strong', null, r.who));
        head.appendChild(el('span', 'acst-when', r.when));
        head.appendChild(el('span', 'acst-status', r.status));
        li.appendChild(head);
        if (r.what) li.appendChild(el('div', 'acst-what', r.what));
        list.appendChild(li);
      });
      box.appendChild(list);
      box.appendChild(el('p', 'ac-field-hint', 'Only the owners of this node see this. Other owners are not named; the administrator contact is never shown here.'));
      host.appendChild(box);
      host.hidden = false;
    }, function () { /* no change log */ });
  }

  root.AccountStation = {
    ownerHint: ownerHint,
    reviewText: reviewText,
    savedText: savedText,
    removeBody: removeBody,
    removedText: removedText,
    saveError: saveError,
    heldFreeText: heldFreeText,
    entryWhat: entryWhat,
    historyRows: historyRows,
    ownerLink: ownerLink,
    save: save,
    mountHistory: mountHistory
  };
})(typeof window !== 'undefined' ? window : this);
