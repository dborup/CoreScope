/* === CoreScope — account-identities.js (#1129 M2) === */
'use strict';

// "Your companions" on the account page: an account has one to
// limits.maxIdentities companions (home, work, pocket), and any of them signs
// in to the same account. The section lists them (label, the key's first 8
// hex characters, the last sign-in, which one this browser signed in with),
// renames one, removes one, and adds another with the sign-in's two proofs:
// Bluetooth/USB (the companion signs a challenge, Account.signWithCompanion)
// or the code in its name and a flood advert.
//
// Server contract (cmd/server/accounts_identities.go):
//   GET    /api/account                              → identities: [{id, prefix, label, name, addedAt, lastLoginAt, current, scout}], limits.maxIdentities
//   POST   /api/account/identities {pubkey}          → 202 {requestId, code, expiresAt, nameBudgetBytes, suggestedName}
//   POST   /api/account/identities/add/challenge {pubkey} → {challengeId, challenge, expiresAt}
//   POST   /api/account/identities/add/signed {challengeId, signature} → 202 {requestId}
//          404 unknown/not a companion/blacklisted · 409 on this account already / at the cap / a Scout's key · 429
//   GET    /api/account/identities/requests/{id}     → {status: queued|pending|added|expired|refused|error, refusal, error}
//   POST   /api/account/identities/{id}/label {label} → 202 {requestId} (then GET /api/account/requests/{id})
//   DELETE /api/account/identities/{id}               → 202 {requestId}: every session ends, this one at once · 409 the last one
// A companion that already has its own account is refused after its proof
// (refusal taken): the owner deletes that account first. No merging.
//
// Every server string reaches the page through textContent or a non-URL
// attribute only. The pending code is kept in sessionStorage so a reload
// (a phone switching to the MeshCore app) resumes it; never in the URL. The
// pure helpers have no DOM or network access and are tested in Node
// (test-1129-companions.js).

(function (root) {
  var PENDING_KEY = 'meshcore-account-add-companion';

  // ── Pure helpers ──────────────────────────────────────────────────────

  // title is how the page names a companion: its label, else its advert
  // name, else a neutral word. Never more of the key than the prefix.
  function title(id) {
    return (id && (id.label || id.name)) || 'Companion';
  }

  // The account pages' one date format (account.js, #1170 I2).
  function dateText(ms) { return root.Account.dateText(ms); }

  // lastSignInText is the line under a companion.
  function lastSignInText(id) {
    return id && id.lastLoginAt ? 'Last sign-in ' + dateText(id.lastLoginAt) : 'Not used to sign in yet';
  }

  // scoutWarning is the line under a companion whose key runs a Scout, or
  // did recently (scout: true): a Scout's key cannot sign in, so the owner
  // needs another way in before this browser's session ends. passkeys: the
  // site has passkeys on, so a passkey is one of the ways. '' otherwise.
  function scoutWarning(id, passkeys) {
    if (!id || !id.scout) return '';
    return 'This companion runs as a Scout, or did recently. A Scout\'s key cannot sign in, ' +
      'now or for some days after it stops. Add ' + (passkeys ? 'a passkey or ' : '') +
      'another companion so you can sign in again later.';
  }

  // atCap: the account has its maximum of companions.
  function atCap(identities, max) {
    return !!max && (identities || []).length >= max;
  }

  // statusLine maps an add's status to the owner's line; done stops polling,
  // ok says the companion is on the account now. signed: Bluetooth/USB, so
  // no advert is awaited.
  function statusLine(st, signed) {
    var s = st && st.status;
    switch (s) {
      case 'added': return { text: 'Added. This companion can now sign in to your account.', kind: 'success', done: true, ok: true };
      case 'refused': case 'error':
        return { text: refusalText(st), kind: 'error', done: true };
      case 'expired': return { text: signed ? 'Adding the companion ran out of time. Try again.' : 'The code expired before an observer heard it. Ask for a new code.', kind: 'warn', done: true };
      case 'gone': return { text: 'This request is no longer known. Start again.', kind: 'warn', done: true };
      case 'pending':
        if (!signed) return { text: 'Waiting for a flood advert from the companion with the code in its name…', kind: 'info', done: false };
        return { text: 'Checking the companion’s signature…', kind: 'info', done: false };
      default: return { text: signed ? 'Checking the companion’s signature…' : 'Registering the code…', kind: 'info', done: false };
    }
  }

  // refusalText is the line for a refused add: the decision-1 wording for a
  // companion with its own account, else the server's reason.
  var TAKEN_TEXT = 'This companion already has its own account. Sign in with it and remove it from that account ' +
    '(or delete that account if it is its only companion), then add it here. Accounts are never merged.';
  function refusalText(st) {
    if (st && st.refusal === 'taken') return TAKEN_TEXT;
    if (st && st.refusal === 'mine') return 'This companion is on your account already.';
    if (st && st.refusal === 'cap') return 'Your account has the maximum number of companions. Remove one first.';
    var e = st && st.error ? String(st.error) : '';
    if (/own account/.test(e)) return TAKEN_TEXT;
    return e ? e.charAt(0).toUpperCase() + e.slice(1) + '.' : 'The companion could not be added.';
  }

  // issueError is the line for a refused request to start an add.
  function issueError(err) {
    var st = err && err.status;
    if (st === 404) return 'No companion with that key has been heard here. Send a flood advert from it first, then try again.';
    if (st === 409) {
      var m = String((err && err.message) || '');
      if (/already/.test(m)) return 'This companion is on your account already.';
      return 'Your account has the maximum number of companions. Remove one first.';
    }
    if (st === 401) return 'Your session has ended. Sign in again.';
    if (st === 429) return 'Too many changes right now. Try again in a few minutes.';
    if (st === 503) return 'Adding a companion is not available right now. Try again in a few minutes.';
    return 'The companion could not be added. Try again.';
  }

  // removeError is the line for a refused removal.
  function removeError(err) {
    var st = err && err.status;
    if (st === 409) return 'This is your only companion. To stop using it, delete the account instead.';
    if (st === 404) return 'This companion is not on your account any more.';
    if (st === 401) return 'Your session has ended. Sign in again.';
    return 'The companion could not be removed. Try again.';
  }

  // pendingUsable: a stored code add can still be polled.
  function pendingUsable(p, nowMs) {
    return !!(p && typeof p.requestId === 'string' && typeof p.code === 'string' && p.expiresAt > nowMs);
  }

  // ── Storage ───────────────────────────────────────────────────────────

  function readPending() {
    try { return JSON.parse(root.sessionStorage.getItem(PENDING_KEY) || 'null'); } catch (e) { return null; }
  }
  function writePending(p) {
    try {
      if (p) root.sessionStorage.setItem(PENDING_KEY, JSON.stringify(p));
      else root.sessionStorage.removeItem(PENDING_KEY);
    } catch (e) { /* private mode: no resume */ }
  }

  // ── DOM ───────────────────────────────────────────────────────────────

  function el(tag, cls, text, attrs) {
    var e = root.document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    if (attrs) for (var k in attrs) if (Object.prototype.hasOwnProperty.call(attrs, k)) e.setAttribute(k, attrs[k]);
    return e;
  }
  function button(cls, text, testid) {
    var b = el('button', 'btn ' + cls, text, { type: 'button' });
    if (testid) b.setAttribute('data-testid', testid);
    return b;
  }
  function setLine(line, l) {
    line.textContent = l.text;
    line.setAttribute('data-kind', l.kind || 'info');
  }

  // render fills host with the section. deps (from account.js):
  //   account, call, poll(id, onUpdate), stopPoll(), waitApplied(id, onDone),
  //   refresh(flash), confirmRemove(identity, opener), signWithCompanion(kind, challengePath, signedPath, status),
  //   searchCompanions(input, results, onPick), flash, signatureAdd (the
  //   site offers adding by signature: config signatureAdd).
  function render(host, deps) {
    host.textContent = '';
    var acc = deps.account || {};
    var ids = Array.isArray(acc.identities) ? acc.identities : [];
    var max = (acc.limits && acc.limits.maxIdentities) || 0;
    // #1617: the account page's shared section heading, rows and spacing.
    var sec = el('section', 'acct-ids acct-section', null, { 'data-testid': 'account-companions', 'aria-labelledby': 'acctIdsTitle' });
    var head = el('div', 'acct-section-head');
    var h = el('h2', 'acct-h2', 'Your companions ', { id: 'acctIdsTitle' });
    h.appendChild(el('span', 'acct-muted', ids.length + (max ? ' / ' + max : ''), { 'data-testid': 'account-companion-count' }));
    head.appendChild(h);
    sec.appendChild(head);
    sec.appendChild(el('p', 'acct-note', 'Any of these companions signs in to this account. Only you see them; nobody else can tell they belong together.'));
    var line = el('p', 'acct-status', null, { 'aria-live': 'polite', 'data-testid': 'account-companions-status' });
    if (deps.flash) setLine(line, deps.flash);

    var list = el('ul', 'acct-ids-list acct-rows', null, { 'data-testid': 'account-companion-list' });
    ids.forEach(function (id) { list.appendChild(item(id, ids.length, deps, line)); });
    sec.appendChild(list);
    if (ids.length === 1) sec.appendChild(el('p', 'acct-muted', 'This is your only companion. To stop using it, delete the account.', { 'data-testid': 'account-companion-last' }));
    sec.appendChild(line);

    var add = el('div', 'acct-ids-add');
    sec.appendChild(add);
    host.appendChild(sec);

    var p = readPending();
    if (pendingUsable(p, Date.now())) { showCode(add, p, deps); return; }
    writePending(null);
    idle(add, ids, max, deps);
  }

  function item(id, count, deps, line) {
    var li = el('li', 'acct-id acct-row-item', null, { 'data-testid': 'account-companion', 'data-id': id.id });
    var head = el('div', 'acct-id-head');
    head.appendChild(el('strong', 'acct-id-title', title(id)));
    head.appendChild(el('span', 'acct-muted mono', ' ' + String(id.prefix || '') + '…'));
    if (id.current) head.appendChild(el('span', 'acct-id-current', 'This browser', { 'data-testid': 'account-companion-current' }));
    li.appendChild(head);
    var meta = lastSignInText(id);
    if (id.label && id.name && id.label !== id.name) meta = id.name + ' · ' + meta;
    li.appendChild(el('p', 'acct-muted acct-id-meta', meta));
    var warn = scoutWarning(id, !!deps.passkeys);
    if (warn) li.appendChild(el('p', 'acct-owner-warn', warn, { 'data-testid': 'account-companion-scout' }));
    var actions = el('div', 'acct-actions');
    var rename = button('btn-secondary', 'Rename', 'account-companion-rename');
    rename.setAttribute('aria-label', 'Rename ' + title(id));
    actions.appendChild(rename);
    if (count > 1) {
      var rm = button('btn-secondary acct-btn-danger', 'Remove', 'account-companion-remove');
      rm.setAttribute('aria-label', 'Remove ' + title(id));
      rm.addEventListener('click', function () { deps.confirmRemove(id, rm); });
      actions.appendChild(rm);
    }
    li.appendChild(actions);
    rename.addEventListener('click', function () { renameForm(li, actions, id, deps, line); });
    return li;
  }

  function renameForm(li, actions, id, deps, line) {
    actions.hidden = true;
    var form = el('form', 'acct-row acct-id-rename');
    var inputId = 'acctIdLabel-' + id.id;
    form.appendChild(el('label', 'acct-sr', 'Label for ' + title(id), { for: inputId }));
    var input = el('input', 'input acct-input', null, { id: inputId, maxlength: '32', autocomplete: 'off', placeholder: 'e.g. Home, Work, Pocket', 'data-testid': 'account-companion-label' });
    input.value = id.label || '';
    form.appendChild(input);
    var save = el('button', 'btn btn-primary', 'Save', { type: 'submit', 'data-testid': 'account-companion-label-save' });
    var cancel = button('btn-secondary', 'Cancel');
    form.appendChild(save);
    form.appendChild(cancel);
    li.appendChild(form);
    input.focus();
    cancel.addEventListener('click', function () { li.removeChild(form); actions.hidden = false; });
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var label = input.value.trim();
      save.disabled = cancel.disabled = true;
      setLine(line, { text: 'Saving the label…', kind: 'info' });
      deps.call('POST', '/account/identities/' + encodeURIComponent(id.id) + '/label', { label: label }).then(function (res) {
        deps.waitApplied(res && res.requestId, function (st) {
          if (st && st.status === 'done') deps.refresh({ text: label ? 'Label saved.' : 'Label cleared.', kind: 'success' });
          else setLine(line, { text: 'The label was not saved' + (st && st.error ? ' (' + st.error + ')' : '') + '. Try again.', kind: 'error' });
          save.disabled = cancel.disabled = false;
        });
      }, function (err) {
        save.disabled = cancel.disabled = false;
        setLine(line, { text: err && err.status === 400 ? 'Use 1-32 printable characters.' : 'The label was not saved. Try again.', kind: 'error' });
      });
    });
  }

  // idle is the "Add another companion" button, or why there is none.
  function idle(add, ids, max, deps) {
    add.textContent = '';
    if (atCap(ids, max)) {
      add.appendChild(el('p', 'acct-muted', 'Your account has the maximum of ' + max + ' companions. Remove one to add another.', { 'data-testid': 'account-companion-cap' }));
      return;
    }
    var b = button('btn-primary', 'Add another companion', 'account-add-companion');
    add.appendChild(b);
    b.addEventListener('click', function () { choose(add, deps); });
  }

  // choose: Bluetooth/USB where the browser has it, else (or also) a code.
  function choose(add, deps) {
    add.textContent = '';
    var box = el('div', 'acct-ids-flow', null, { 'data-testid': 'account-add-flow' });
    box.appendChild(el('h3', 'acct-h3', 'Add another companion'));
    box.appendChild(el('p', 'acct-note', 'The companion proves it is yours, as when you sign in. A companion that already has its own account cannot be added: remove it from that account first.'));
    var CL = root.CompanionLink;
    var sup = CL ? CL.support() : { any: false };
    // The site's operator may have the signature add off (no public
    // address configured, #1172): then a code only, and no browser note.
    var bySignature = !!deps.signatureAdd;
    var status = el('p', 'acct-status', null, { 'aria-live': 'polite', 'data-testid': 'account-add-status' });
    if (sup.any && bySignature) {
      var row = el('div', 'acct-actions');
      var btns = [];
      if (sup.bluetooth) btns.push(button('btn-primary', 'Add with Bluetooth', 'account-add-bluetooth'));
      if (sup.serial) btns.push(button('btn-primary', 'Add with USB', 'account-add-usb'));
      btns.forEach(function (b, i) {
        row.appendChild(b);
        var kind = b.getAttribute('data-testid') === 'account-add-usb' ? 'serial' : 'bluetooth';
        b.addEventListener('click', function () { viaDevice(kind, btns, status, add, deps, b); });
      });
      box.appendChild(row);
      box.appendChild(status);
      if (root.Account && root.Account.firmwareNote) box.appendChild(el('p', 'acct-note', root.Account.firmwareNote(sup)));
      box.appendChild(el('p', 'acct-or', 'Or add it with a code in its name:'));
    } else if (bySignature) {
      box.appendChild(el('p', 'acct-note', CL ? CL.UNSUPPORTED_TEXT : '', { 'data-testid': 'account-add-unsupported' }));
      box.appendChild(el('p', 'acct-or', 'Add it with a code in its name:'));
    } else {
      box.appendChild(el('p', 'acct-or', 'Add it with a code in its name:'));
    }
    var label = el('label', 'acct-label', 'Which companion?', { for: 'acctAddSearch' });
    var input = el('input', 'input acct-input', null, { id: 'acctAddSearch', type: 'text', autocomplete: 'off', spellcheck: 'false',
      placeholder: 'Companion name or public key', 'data-testid': 'account-add-search' });
    var results = el('ul', 'acct-results', null, { 'aria-live': 'polite' });
    box.appendChild(label);
    box.appendChild(input);
    box.appendChild(results);
    if (!(sup.any && bySignature)) box.appendChild(status);
    var cancel = button('btn-secondary', 'Cancel', 'account-add-cancel');
    var actions = el('div', 'acct-actions');
    actions.appendChild(cancel);
    box.appendChild(actions);
    add.appendChild(box);
    cancel.addEventListener('click', function () { deps.stopPoll(); idle(add, (deps.account || {}).identities, ((deps.account || {}).limits || {}).maxIdentities, deps); });
    deps.searchCompanions(input, results, function (pubkey) { startCode(pubkey, status, add, deps); });
  }

  // opener is the button pressed: a closed picker gives focus back to it.
  function viaDevice(kind, btns, status, add, deps, opener) {
    function busy(on) { btns.forEach(function (b) { b.disabled = on; }); }
    busy(true);
    deps.signWithCompanion(kind, '/account/identities/add/challenge', '/account/identities/add/signed', function (text) {
      setLine(status, { text: text, kind: 'info' });
    }).then(function (r) {
      poll(r.res.requestId, true, status, add, deps);
    }, function (e) {
      busy(false);
      var st = e && e.status;
      var bad = root.Account && root.Account.challengeError ? root.Account.challengeError(e) : '';
      var text = bad ? bad : st === 401 && /signature/.test(String(e.message)) ? 'The companion’s signature was not accepted. Try again.'
        : st ? issueError(e) : (root.CompanionLink ? root.CompanionLink.errorText(e, kind) : 'The connection to the companion failed.');
      setLine(status, { text: text || '', kind: text ? 'error' : 'info' });
      // The disabled buttons dropped focus (#1170 F1): onto the outcome.
      if (root.Account && root.Account.landFocus) root.Account.landFocus(add, text ? status : opener);
    });
  }

  function startCode(pubkey, status, add, deps) {
    deps.call('POST', '/account/identities', { pubkey: pubkey }).then(function (res) {
      var p = { requestId: res.requestId, code: res.code, expiresAt: res.expiresAt, budget: res.nameBudgetBytes,
        suggestedName: res.suggestedName, startedAt: Date.now() };
      writePending(p);
      showCode(add, p, deps);
    }, function (e) {
      setLine(status, { text: issueError(e), kind: 'error' });
    });
  }

  // showCode is the code card while the advert is awaited.
  function showCode(add, p, deps) {
    add.textContent = '';
    var A = root.Account;
    var box = el('div', 'acct-ids-flow', null, { 'data-testid': 'account-add-code' });
    box.appendChild(el('h3', 'acct-h3', 'Code for your other companion'));
    box.appendChild(el('p', 'acct-code', p.code, { 'data-testid': 'account-add-code-value' }));
    var steps = el('ol', 'acct-steps');
    var s1 = el('li', null, 'On the companion you are adding, set this as its name in the MeshCore app:');
    var nameRow = el('div', 'acct-name-row');
    nameRow.appendChild(el('code', 'acct-name', p.suggestedName, { 'data-testid': 'account-add-suggested-name' }));
    var copy = button('btn-secondary', 'Copy name');
    nameRow.appendChild(copy);
    s1.appendChild(nameRow);
    if (A && A.nameFits) {
      var fit = A.nameFits(p.suggestedName, p.code, p.budget);
      s1.appendChild(el('p', 'acct-muted acct-bytes', A.nameFitsText(fit), { 'data-kind': fit.ok ? 'success' : 'error' }));
    }
    steps.appendChild(s1);
    var s2 = el('li', null, 'Send a ');
    s2.appendChild(el('strong', null, 'Flood'));
    s2.appendChild(root.document.createTextNode(' advert from it. Then give it its old name back.'));
    steps.appendChild(s2);
    box.appendChild(steps);
    var status = el('p', 'acct-status', null, { 'aria-live': 'polite', 'data-testid': 'account-add-status' });
    box.appendChild(status);
    var cancel = button('btn-secondary', 'Cancel', 'account-add-cancel');
    var actions = el('div', 'acct-actions');
    actions.appendChild(cancel);
    box.appendChild(actions);
    add.appendChild(box);
    copy.addEventListener('click', function () {
      if (root.navigator && root.navigator.clipboard && root.navigator.clipboard.writeText) {
        root.navigator.clipboard.writeText(p.suggestedName).then(function () { copy.textContent = 'Copied'; }, function () {});
      }
    });
    cancel.addEventListener('click', function () {
      deps.stopPoll();
      writePending(null);
      idle(add, (deps.account || {}).identities, ((deps.account || {}).limits || {}).maxIdentities, deps);
    });
    poll(p.requestId, false, status, add, deps);
  }

  function poll(requestId, signed, status, add, deps) {
    setLine(status, statusLine({ status: 'queued' }, signed));
    deps.poll(requestId, function (st) {
      var l = statusLine(st, signed);
      setLine(status, l);
      if (!l.done) return;
      writePending(null);
      if (l.ok) { deps.refresh(l); return; }
      // The outcome is final: Close takes Cancel's place.
      var again = button('btn-secondary', 'Close', 'account-add-close');
      var cancel = status.parentNode.querySelector('[data-testid="account-add-cancel"]');
      if (cancel) cancel.parentNode.replaceChild(again, cancel);
      else {
        var row = el('div', 'acct-actions');
        row.appendChild(again);
        status.parentNode.appendChild(row);
      }
      again.addEventListener('click', function () { deps.refresh(null); });
      // A refusal after the queue (by signature: the add buttons are still
      // disabled; by code: Cancel just went) drops focus: onto the outcome.
      if (root.Account && root.Account.landFocus) root.Account.landFocus(add, status);
    });
  }

  root.AccountIdentities = {
    render: render,
    title: title,
    lastSignInText: lastSignInText,
    scoutWarning: scoutWarning,
    atCap: atCap,
    statusLine: statusLine,
    refusalText: refusalText,
    issueError: issueError,
    removeError: removeError,
    pendingUsable: pendingUsable,
    PENDING_KEY: PENDING_KEY
  };
})(typeof window !== 'undefined' ? window : this);
