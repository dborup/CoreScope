/* #1304 M3 — the verified owner's photo strip on the node page: every photo
 * of the node, the approved ones in the owner's order (the first is the
 * primary, the node's cover) and the ones waiting for review. Per approved
 * photo: ★ (make it the primary: move it to the front), ◀ ▶ (move it; buttons,
 * not drag, for a keyboard and a phone) and Remove with a confirm step. Per
 * pending photo: "Make primary when approved" and Remove.
 *
 * Server contract (cmd/server/station_photos_manage.go, #1304 M2):
 *   GET    /api/account/nodes/{pk}/photos → {photos: [{id, status, position,
 *          primary, primaryOnApprove, createdAt, approvedAt, autoApproved}],
 *          maxPendingPerNode, maxApprovedPerNode}: approved in the owner's
 *          order, then pending in upload order
 *   GET    /api/account/nodes/{pk}/photos/{id}.jpg?size=thumb → the owner's
 *          own thumbnail, pending ones too (private, no-store)
 *   POST   /api/account/nodes/{pk}/photos/order {order: [ids]} → 202 {requestId}
 *          (409 unless it names each approved photo once)
 *   POST   /api/account/nodes/{pk}/photos/{id}/primary-on-approve {on} → 202
 *   DELETE /api/account/nodes/{pk}/photos/{id} → 202
 *   GET    /api/antenna-claims/requests/{requestId} → queued, then error with
 *          the ingestor's reason, or 404 (the poller's `gone`) once applied
 * 401 signed out, 403 not a verified owner (or photos off), 404 a node the
 * account is not linked to or a hidden one, 429 the account's write windows.
 *
 * Each action sends one request, waits until the ingestor has applied it and
 * then reads the list again, once (stripState): one write at a time, no
 * per-photo request. Only the account's own link to the node draws the
 * strip (antenna-claims.js); a visitor never asks these routes.
 *
 * Every value reaches the page through textContent or a non-URL attribute;
 * image URLs are built only from a hex key and a 16-hex photo id
 * (ownerThumbUrl). Tested in Node (test-1304-photo-owner.js).
 */
(function (root) {
  'use strict';

  var PUBKEY_RE = /^[0-9a-f]{64}$/;
  var PHOTO_ID_RE = /^[0-9a-f]{16}$/;
  var SPRITE = '/icons/phosphor-sprite.svg#';
  var SVG_NS = 'http://www.w3.org/2000/svg';

  function posInt(v) { return typeof v === 'number' && isFinite(v) && v > 0 && Math.floor(v) === v; }
  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

  // ownerModel is the strip for a GET …/photos answer: the approved photos
  // in the server's order (the first is the primary), the pending ones,
  // the caps, the free pending places and whether the node is full (the
  // next approval replaces a photo, owner Q3). Malformed rows are left out.
  function ownerModel(r) {
    var m = { approved: [], pending: [], primaryId: '', maxPending: 5, maxApproved: 8, pendingLeft: 5, full: false };
    if (!r || typeof r !== 'object') return m;
    if (posInt(r.maxPendingPerNode)) m.maxPending = r.maxPendingPerNode;
    if (posInt(r.maxApprovedPerNode)) m.maxApproved = r.maxApprovedPerNode;
    var seen = {};
    (Array.isArray(r.photos) ? r.photos : []).forEach(function (p) {
      if (!p || typeof p.id !== 'string' || !PHOTO_ID_RE.test(p.id) || seen[p.id]) return;
      if (p.status !== 'approved' && p.status !== 'pending') return;
      seen[p.id] = true;
      var item = { id: p.id, status: p.status, primaryOnApprove: p.primaryOnApprove === true,
        createdAt: typeof p.createdAt === 'number' ? p.createdAt : null, approvedAt: typeof p.approvedAt === 'number' ? p.approvedAt : null };
      (p.status === 'approved' ? m.approved : m.pending).push(item);
    });
    m.primaryId = m.approved.length ? m.approved[0].id : '';
    m.pendingLeft = Math.max(0, m.maxPending - m.pending.length);
    m.full = m.approved.length >= m.maxApproved;
    return m;
  }

  // stripNote is the line above the strip: how many photos wait for review,
  // and, on a full node, what the next approval does. '' with nothing to say.
  function stripNote(m) {
    var parts = [];
    if (m.pending.length) parts.push(m.pending.length + ' of ' + plural(m.maxPending, 'photo', 'photos') +
      (m.pending.length === 1 ? ' waits' : ' wait') + ' for review.');
    if (m.full && m.pending.length) parts.push('The node has its ' + plural(m.maxApproved, 'photo', 'photos') +
      ': approving another replaces the oldest photo, never the primary.');
    return parts.join(' ');
  }

  // moveOrder is the order of ids after op on photo id: 'primary' puts it
  // first, 'left' and 'right' swap it with its neighbour. null when the
  // order would not change or id is not in it. ids is not changed.
  function moveOrder(ids, id, op) {
    var i = ids.indexOf(id);
    if (i < 0) return null;
    var out = ids.slice();
    if (op === 'primary') {
      if (i === 0) return null;
      out.splice(i, 1);
      out.unshift(id);
      return out;
    }
    var j = op === 'left' ? i - 1 : op === 'right' ? i + 1 : -1;
    if (j < 0 || j >= ids.length) return null;
    out[i] = ids[j];
    out[j] = id;
    return out;
  }

  // ownerThumbUrl is the owner's private thumbnail of photo id ('' when the
  // key or the id is malformed).
  function ownerThumbUrl(pubkey, id) {
    var pk = typeof pubkey === 'string' ? pubkey.toLowerCase() : '';
    if (!PUBKEY_RE.test(pk) || typeof id !== 'string' || !PHOTO_ID_RE.test(id)) return '';
    return '/api/account/nodes/' + pk + '/photos/' + id + '.jpg?size=thumb';
  }

  // stripState is the strip's next state ({phase, busyId, error}) after
  // event ev: load (read the list), loaded, loadFailed, send (one write;
  // ignored while another is on its way or the list is read), applied (the
  // ingestor took it: read the list again), refused (the list stays).
  function stripState(s, ev) {
    s = s || { phase: 'idle', busyId: '', error: '' };
    switch (ev.type) {
      case 'load': return s.phase === 'saving' ? s : { phase: 'loading', busyId: '', error: s.error };
      case 'loaded': return { phase: 'idle', busyId: '', error: s.error };
      case 'loadFailed': return { phase: 'error', busyId: '', error: ev.error || '' };
      case 'send': return s.phase === 'idle' ? { phase: 'saving', busyId: ev.id, error: '' } : s;
      case 'applied': return s.phase === 'saving' ? { phase: 'loading', busyId: '', error: '' } : s;
      case 'refused': return s.phase === 'saving' ? { phase: 'idle', busyId: '', error: ev.error || '' } : s;
    }
    return s;
  }

  // ownerErrorText explains a refused owner photo write or read.
  function ownerErrorText(err) {
    switch (err && err.status) {
      case 401: return 'Your session has ended. Sign in again to manage the photos.';
      case 403: return /disabled/i.test((err && err.message) || '') ? 'Station photos are closed on this site.'
        : 'Only a verified owner of this node can manage its photos.';
      case 404: return 'This photo is no longer here. The list is refreshed.';
      case 409: return 'The photos changed meanwhile. The list is refreshed.';
      case 429: return 'Too many changes right now. Please try again later.';
    }
    return (err && err.message) || 'That did not work. Please try again.';
  }

  // ── DOM ────────────────────────────────────────────────────────────────
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function icon(id) {
    var s = document.createElementNS(SVG_NS, 'svg');
    s.setAttribute('class', 'ph-icon');
    s.setAttribute('aria-hidden', 'true');
    s.setAttribute('focusable', 'false');
    var use = document.createElementNS(SVG_NS, 'use');
    use.setAttribute('href', SPRITE + id);
    s.appendChild(use);
    return s;
  }
  function iconButton(act, iconId, label) {
    var b = el('button', 'btn btn-secondary ac-owner-pbtn');
    b.type = 'button';
    b.setAttribute('data-act', act);
    b.setAttribute('aria-label', label);
    b.title = label;
    b.appendChild(icon(iconId));
    return b;
  }
  function setStatus(line, text, kind) {
    line.textContent = text || '';
    line.setAttribute('data-kind', kind || 'info');
  }

  // mount draws the strip of node deps.pubkey into host and reads the list.
  // deps = { pubkey, request (admin-key.js request), createStatusPoller,
  // onChange(model) }. Returns { el, reload, pendingCount (a number, a
  // promise of one while the list is read, or null), destroy }.
  function mount(host, deps) {
    var pk = String(deps.pubkey || '').toLowerCase();
    var base = '/account/nodes/' + encodeURIComponent(pk) + '/photos';
    var box = el('div', 'ac-owner-photos');
    box.setAttribute('data-testid', 'ac-owner-photos');
    box.hidden = true;
    var title = el('h5', 'ac-owner-photos-title', 'Your station photos');
    box.appendChild(title);
    box.appendChild(el('p', 'ac-hint', 'The first photo is the primary one, shown on the map and the share card. ' +
      'Use the star to make a photo the primary, the arrows to move it.'));
    var note = el('p', 'ac-hint ac-owner-photos-note');
    note.setAttribute('data-testid', 'ac-owner-photos-note');
    box.appendChild(note);
    var list = el('ul', 'ac-owner-strip');
    list.setAttribute('aria-label', 'Your station photos');
    box.appendChild(list);
    var status = el('p', 'ac-status ac-owner-photos-status');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.setAttribute('data-testid', 'ac-owner-photos-status');
    box.appendChild(status);
    host.appendChild(box);

    var state = stripState(null, { type: 'idle' });
    var model = ownerModel(null);
    var alive = true;
    var poller = null;
    var reading = false;
    var again = false; // a reload asked while the list is read
    var known = false; // the list has been read (#1304 M3 review F5)
    var waiters = [];  // pendingCount() promises waiting for a read
    function isAlive() { return alive && host.isConnected !== false; }
    function go(ev) { state = stripState(state, ev); }

    // load reads the list, unless a write is on its way (it reads once
    // applied); asked while a read is out, it reads once more after it.
    function load() {
      if (!isAlive()) return;
      if (reading) { again = true; return; }
      go({ type: 'load' });
      if (state.phase === 'loading') read();
    }
    function read() {
      reading = true;
      draw();
      deps.request('GET', base).then(function (r) {
        if (!isAlive()) return;
        model = ownerModel(r);
        known = true;
        go({ type: 'loaded' });
        draw();
        if (deps.onChange) deps.onChange(model);
      }, function (err) {
        if (!isAlive()) return;
        go({ type: 'loadFailed', error: ownerErrorText(err) });
        draw();
      }).then(function () {
        reading = false;
        if (again && isAlive()) { again = false; load(); }
        if (!reading) settleWaiters();
      });
    }
    // settleWaiters answers the pendingCount() promises once no read is
    // out: the count, or null while the list could not be read.
    function settleWaiters() {
      var w = waiters;
      waiters = [];
      var n = known && isAlive() ? model.pending.length : null;
      w.forEach(function (f) { f(n); });
    }
    // pendingCount is the node's photos waiting for review, for the
    // uploader's cap: the number once the list is read and no read is out;
    // while a read is out (the first one, or one after an upload was
    // stored), a promise of the count it brings; null when the list could
    // not be read.
    function pendingCount() {
      if (reading) return new Promise(function (resolve) { waiters.push(resolve); });
      return known ? model.pending.length : null;
    }

    // send is one write: method and path under base, and the JSON body.
    function send(id, method, path, body, doing) {
      go({ type: 'send', id: id });
      if (state.busyId !== id || state.phase !== 'saving') return;
      draw();
      setStatus(status, doing, 'info');
      deps.request(method, base + path, body === undefined ? undefined : { body: body }).then(function (res) {
        if (!isAlive()) return;
        poller = deps.createStatusPoller({
          fetchStatus: function (rid) { return deps.request('GET', '/antenna-claims/requests/' + encodeURIComponent(rid)); },
          isAlive: isAlive,
          keepGoing: function (st) { return !!st && st.status === 'queued'; },
          onUpdate: function (st) {
            if (!st || st.status === 'queued') return;
            if (st.status === 'error') { refused({ message: st.error }); return; }
            go({ type: 'applied' });
            setStatus(status, 'Saved.', 'success');
            read();
          },
          onGiveUp: function () { refused({ message: 'No answer yet. Reload the page in a moment to see whether it was saved.' }); }
        });
        poller.start(res && res.requestId);
      }, function (err) {
        if (!isAlive()) return;
        refused(err);
        if (err && (err.status === 404 || err.status === 409)) load();
      });
    }
    function refused(err) {
      go({ type: 'refused', error: ownerErrorText(err) });
      setStatus(status, state.error, 'error');
      draw();
    }

    function order(id, op) {
      var ids = model.approved.map(function (p) { return p.id; });
      var next = moveOrder(ids, id, op);
      if (!next) return;
      send(id, 'POST', '/order', { order: next }, op === 'primary' ? 'Making it the primary photo…' : 'Moving the photo…');
    }

    function photoItem(p, i, n) {
      var busy = state.phase !== 'idle' && state.phase !== 'error';
      var li = el('li', 'ac-owner-pitem');
      li.setAttribute('data-testid', 'ac-owner-pitem');
      li.setAttribute('data-photo-id', p.id);
      li.setAttribute('data-status', p.status);
      var label = p.status === 'approved' ? 'Photo ' + (i + 1) + (i === 0 ? ', the primary' : '') : 'Photo waiting for review';
      li.setAttribute('aria-label', label);
      var frame = el('div', 'ac-owner-pframe');
      var url = ownerThumbUrl(pk, p.id);
      if (url) {
        var img = el('img');
        img.loading = 'lazy';
        img.decoding = 'async';
        img.alt = label;
        img.src = url;
        frame.appendChild(img);
      }
      li.appendChild(frame);
      var chip = el('span', 'ac-chip ac-owner-pchip', p.status === 'pending' ? 'Waiting for review' : i === 0 ? 'Primary' : '');
      chip.setAttribute('data-state', p.status === 'pending' ? 'pending' : i === 0 ? 'primary' : '');
      if (chip.textContent) li.appendChild(chip);
      var row = el('div', 'ac-owner-pactions');
      if (p.status === 'approved') {
        var star = iconButton('primary', i === 0 ? 'ph-star-fill' : 'ph-star', i === 0 ? 'The primary photo' : 'Make photo ' + (i + 1) + ' the primary photo');
        star.setAttribute('aria-pressed', String(i === 0));
        star.disabled = busy || i === 0;
        star.addEventListener('click', function () { order(p.id, 'primary'); });
        var left = iconButton('left', 'ph-caret-left', 'Move photo ' + (i + 1) + ' to the left');
        left.disabled = busy || i === 0;
        left.addEventListener('click', function () { order(p.id, 'left'); });
        var right = iconButton('right', 'ph-caret-right', 'Move photo ' + (i + 1) + ' to the right');
        right.disabled = busy || i === n - 1;
        right.addEventListener('click', function () { order(p.id, 'right'); });
        row.appendChild(star);
        row.appendChild(left);
        row.appendChild(right);
      } else {
        var lab = el('label', 'ac-photo-check ac-owner-ppoa');
        var box2 = el('input');
        box2.type = 'checkbox';
        box2.checked = p.primaryOnApprove;
        box2.disabled = busy;
        box2.setAttribute('data-act', 'primary-on-approve');
        lab.appendChild(box2);
        lab.appendChild(el('span', null, 'Make primary when approved'));
        box2.addEventListener('change', function () {
          send(p.id, 'POST', '/' + p.id + '/primary-on-approve', { on: !!box2.checked }, 'Saving…');
        });
        li.appendChild(lab);
      }
      var rm = iconButton('remove', 'ph-trash', 'Remove ' + label.toLowerCase());
      rm.disabled = busy;
      rm.addEventListener('click', function () {
        if (rm.getAttribute('data-confirm') !== 'yes') {
          rm.setAttribute('data-confirm', 'yes');
          rm.textContent = 'Confirm remove';
          rm.setAttribute('aria-label', 'Confirm: remove ' + label.toLowerCase());
          return;
        }
        send(p.id, 'DELETE', '/' + p.id, undefined, 'Removing the photo…');
      });
      row.appendChild(rm);
      li.appendChild(row);
      return li;
    }

    function draw() {
      if (!isAlive()) return;
      var all = model.approved.concat(model.pending);
      list.textContent = '';
      all.forEach(function (p, i) {
        list.appendChild(photoItem(p, p.status === 'approved' ? i : i - model.approved.length, model.approved.length));
      });
      var text = stripNote(model);
      note.textContent = text;
      note.hidden = !text;
      if (state.phase === 'error') setStatus(status, state.error, 'error');
      box.hidden = !all.length && state.phase !== 'error';
      box.setAttribute('aria-busy', String(state.phase === 'loading' || state.phase === 'saving'));
    }

    load();
    return {
      el: box,
      reload: load,
      pendingCount: pendingCount,
      destroy: function () { alive = false; if (poller) poller.cancel(); settleWaiters(); }
    };
  }

  root.MCPhotoOwner = {
    ownerModel: ownerModel,
    stripNote: stripNote,
    moveOrder: moveOrder,
    ownerThumbUrl: ownerThumbUrl,
    stripState: stripState,
    ownerErrorText: ownerErrorText,
    mount: mount
  };
})(typeof window !== 'undefined' ? window : this);
