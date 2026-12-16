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
//   POST /api/account/links {pubkeys:[pubkey]} and GET /api/account/links/requests/{id}
//        (accounts_links.go): the node page's signed-in claim (#1306 M4)
//   GET  /api/account/nodes/{pubkey}/history  → {pubkey, entries: [{at, by, mine?, via, tier?,
//        heightOp?, heightM?, detailsOp?, details?, status, inForce, requestId?}], review?, reviewUntil?}
//        (owners only; never the administrator contact; requestId only on
//        the viewer's own details set that waits for review, #1145)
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

  // ownerHint is the line above the owner's form. review is the change
  // log's review state (probation or objection): then what the owner saves
  // waits for the administrator, and the hint must not say otherwise
  // (review PR#1148 round 3, N2).
  function ownerHint(link, review) {
    var how = link && link.tier === 'self_reported' ? 'linked by an admin login' : 'a verified owner';
    if (review) return 'You own this node (' + how + '). What you save here needs no code and no advert, but for now it waits for the administrator (see below).';
    return 'You own this node (' + how + '). What you save here is used straight away: no code and no advert needed.';
  }

  // ownerHintPending is the line before the change log has answered: it
  // does not say whether a save is used at once or waits.
  function ownerHintPending(link) {
    var how = link && link.tier === 'self_reported' ? 'linked by an admin login' : 'a verified owner';
    return 'You own this node (' + how + '). What you save here needs no code and no advert.';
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
  // POST answer's. Without one the whole edit, public contact and model
  // text included, is in use at once (owner decision 2026-12-03: only
  // photos wait for the administrator).
  function savedText(review) {
    if (review) return { text: 'Sent to the administrator. ' + reviewText(review, null), kind: 'info' };
    return { text: 'Saved. The node page shows it now.', kind: 'success' };
  }

  // removeBody is the clear-only edit of "Remove my station data" (review
  // PR#1095 N4): it sets nothing, so the server takes it for a node without
  // a position. The details part only where the site has station details.
  function removeBody(detailsEnabled) {
    return detailsEnabled ? { clear: true, clearDetails: true } : { clear: true };
  }

  // REMOVE_PARTS are the ⋯ menu's two removals on the station card (#1306
  // M2): [the clear-only body, the confirm question, the line once done].
  // Each clears its own part only.
  var REMOVE_PARTS = {
    height: [{ clear: true }, 'Terrain profiles then use this site\u2019s own height. Remove the antenna height you gave for this node?',
      'Your antenna height was removed.'],
    details: [{ clearDetails: true }, 'Their photos go from this node\u2019s page too. Remove the station details you gave for this node?',
      'Your station details were removed.']
  };
  function removePart(part) { return Object.prototype.hasOwnProperty.call(REMOVE_PARTS, part) ? REMOVE_PARTS[part] : null; }

  // removePartBody is the edit of one ⋯ removal, or null for anything else.
  function removePartBody(part) {
    var r = removePart(part);
    return r ? Object.assign({}, r[0]) : null;
  }

  // removePartAsk is the confirm step's question, or ''.
  function removePartAsk(part) {
    var r = removePart(part);
    return r ? r[1] : '';
  }

  // removePartText is the line after one ⋯ removal was applied, or sent
  // for review (review is the POST answer's, as savedText).
  function removePartText(part, review) {
    if (review) return { text: 'Sent to the administrator. ' + reviewText(review, null), kind: 'info' };
    var r = removePart(part);
    return { text: r ? r[2] : 'Removed.', kind: 'success' };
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

  // heldDetailsEdit says, from the change log's answer h, whether a claim
  // that sets or clears the node's station details waits for the
  // administrator: an owner's link edit under probation or an objection,
  // the viewer's or a co-owner's (owner decision 2026-12-04), or an advert
  // claim (owner decision 2026-12-05; the change log lists those too). Its
  // approval replaces the details in force and their photos, so the page
  // offers no photo on those meanwhile (#1145, review PR#1148 G1); the
  // server refuses one too (409). null when none waits, else
  // {mine, requestId}: mine when one of them is the viewer's, requestId the
  // id of the viewer's newest held details set (the server sends it for
  // nothing else), whose own upload the page can offer, or ''. Whatever
  // made an edit wait (h.review may be over by now, the edit still waits)
  // does not matter.
  function heldDetailsEdit(h) {
    var es = h && Array.isArray(h.entries) ? h.entries : [];
    var held = null;
    for (var i = 0; i < es.length; i++) {
      var e = es[i];
      if (!e || e.status !== 'proven' || (e.detailsOp !== 'set' && e.detailsOp !== 'clear')) continue;
      held = held || { mine: false, requestId: '' };
      if (!e.mine) continue;
      held.mine = true;
      if (!held.requestId && e.detailsOp === 'set' && typeof e.requestId === 'string') held.requestId = e.requestId;
    }
    return held;
  }

  // ── Network ───────────────────────────────────────────────────────────

  function acct() { return root.Account || null; }

  // ownerLink resolves with the account's link to pubkey, or null: signed
  // out, accounts off, or not an owner. No request beyond the account's
  // own boot (one per page load).
  function ownerLink(pubkey) {
    return viewer(pubkey).then(function (v) { return v.link; });
  }

  // viewer resolves with what the node page's owner section needs to know
  // about the viewer (#1306): {accountsOn, signedIn, link}, link as
  // ownerLink. No request beyond the account's own boot.
  function viewer(pubkey) {
    var A = acct();
    var none = { accountsOn: false, signedIn: false, link: null };
    if (!A || typeof A.boot !== 'function' || typeof A.linkFor !== 'function') return Promise.resolve(none);
    return A.boot().then(function () {
      if (!A.enabled()) return none;
      return { accountsOn: true, signedIn: typeof A.signedIn === 'function' ? A.signedIn() : false, link: A.linkFor(pubkey) };
    }, function () { return none; });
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

  // issueLink asks for the account link code of one node (#1306 M4, the
  // signed-in "Claim this node" stepper; open question A): the same
  // POST /api/account/links the Account page's picker sends, so no new
  // server path. Resolves with the 202 {requestId, code, expiresAt, nodes}.
  function issueLink(pubkey) {
    return acct().call('POST', '/account/links', { pubkeys: [String(pubkey).toLowerCase()] });
  }

  // linkRequest reads that code's status (GET /api/account/links/requests/
  // {id}). A 401 (the session ended) resolves as {status: 'signedout'}, so
  // the poll ends with a line instead of asking again; any other refusal
  // rejects (the poller's 404 is "gone").
  function linkRequest(id) {
    return acct().call('GET', '/account/links/requests/' + encodeURIComponent(id)).then(null, function (err) {
      if (err && err.status === 401) return { status: 'signedout' };
      throw err;
    });
  }

  // ── Change log ────────────────────────────────────────────────────────

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // mountHistory fills host with the node's change log (owners only), and
  // calls onReview(text, review) with the review state: its words and its
  // kind (probation, objection or ''). One request per call. It
  // resolves with the answer (null when there is none), which the owner's
  // photo block reads too (heldDetailsEdit): no second request.
  function mountHistory(host, pubkey, fmtDetails, onReview) {
    if (!host) return Promise.resolve(null);
    var A = acct();
    return A.call('GET', '/account/nodes/' + encodeURIComponent(pubkey) + '/history').then(function (h) {
      if (!host.isConnected) return h || null;
      if (onReview) onReview(reviewText(h && h.review, h && h.reviewUntil), (h && h.review) || '');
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
      return h || null;
    }, function () { return null; /* no change log */ });
  }

  root.AccountStation = {
    ownerHint: ownerHint,
    ownerHintPending: ownerHintPending,
    reviewText: reviewText,
    savedText: savedText,
    removeBody: removeBody,
    removedText: removedText,
    removePartBody: removePartBody,
    removePartAsk: removePartAsk,
    removePartText: removePartText,
    saveError: saveError,
    entryWhat: entryWhat,
    historyRows: historyRows,
    heldDetailsEdit: heldDetailsEdit,
    ownerLink: ownerLink,
    viewer: viewer,
    save: save,
    issueLink: issueLink,
    linkRequest: linkRequest,
    mountHistory: mountHistory
  };
})(typeof window !== 'undefined' ? window : this);
