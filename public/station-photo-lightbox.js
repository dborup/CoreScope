/* #1304 M3 — the lightbox of the public station photo gallery: one approved
 * photo at full size in a modal <dialog>, with Previous and Next (the index
 * wraps), the arrow keys, a swipe on a touch screen (pointer events), Esc
 * and Close. It opens from a thumbnail of the station card's gallery, or
 * from the deep link #/nodes/{pk}?photo={id} (AGENTS deep linking); the
 * link follows the photo shown (history.replaceState, so no route change)
 * and loses ?photo= when the lightbox closes.
 *
 * Only the open photo and its two neighbours are fetched at full size
 * (preloadIndexes): the gallery itself shows lazy thumbnails, and the
 * public images are immutable files, so moving back costs nothing.
 *
 * The photos are those of the public /station answer (approved only), so a
 * pending, rejected or hidden node's photo can never open: openFromHash
 * opens only an id in that list. No network of its own beyond the images;
 * the URL builder is passed in (MCStationPhotos.photoUrl: a hex key and a
 * 16-hex id only). Tested in Node (test-1304-photo-lightbox.js).
 */
(function (root) {
  'use strict';

  var PHOTO_ID_RE = /^[0-9a-f]{16}$/;
  var SWIPE_PX = 40;

  // wrapIndex is i within 0…n-1, going round both ways; -1 when n is 0.
  function wrapIndex(i, n) {
    if (!(n > 0)) return -1;
    return ((i % n) + n) % n;
  }

  // preloadIndexes is what is fetched at full size with photo i open: i,
  // then the next and the previous, each once.
  function preloadIndexes(i, n) {
    var out = [];
    [i, i + 1, i - 1].forEach(function (k) {
      var w = wrapIndex(k, n);
      if (w >= 0 && out.indexOf(w) < 0) out.push(w);
    });
    return out;
  }

  // swipeStep is the move a finger's swipe of dx, dy px makes: 1 (to the
  // left: the next photo), -1 (to the right: the previous) or 0 (short, or
  // mostly vertical: a scroll).
  function swipeStep(dx, dy) {
    if (!isFinite(dx) || !isFinite(dy) || Math.abs(dx) < SWIPE_PX || Math.abs(dx) <= Math.abs(dy)) return 0;
    return dx < 0 ? 1 : -1;
  }

  function splitHash(hash) {
    var s = String(hash == null ? '' : hash);
    var i = s.indexOf('?');
    return { path: i < 0 ? s : s.slice(0, i), query: i < 0 ? '' : s.slice(i + 1) };
  }

  // photoParam is the photo id the hash links to, or ''.
  function photoParam(hash) {
    var id = '';
    try { id = new URLSearchParams(splitHash(hash).query).get('photo') || ''; } catch (e) { return ''; }
    return PHOTO_ID_RE.test(id) ? id : '';
  }

  // photoHash is hash linking to photo id (or to none for ''), every other
  // parameter kept.
  function photoHash(hash, id) {
    var h = splitHash(hash);
    var p = new URLSearchParams(h.query);
    p.delete('photo');
    if (PHOTO_ID_RE.test(String(id || ''))) p.set('photo', id);
    var q = p.toString();
    return h.path + (q ? '?' + q : '');
  }

  // ── DOM ────────────────────────────────────────────────────────────────
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function button(cls, text, testid, label) {
    var b = el('button', 'btn btn-secondary ' + cls, text);
    b.type = 'button';
    b.setAttribute('data-testid', testid);
    if (label) b.setAttribute('aria-label', label);
    return b;
  }
  function setLink(hash) {
    try { if (root.history && root.location && root.location.hash !== hash) root.history.replaceState(null, '', hash); } catch (e) { /* no history */ }
  }

  var current = null; // the open lightbox: { dlg, close }

  // open shows photos[index] of node pubkey. o = { pubkey, photos, index,
  // opener (the element that gets the focus back), fullUrl(pk, id),
  // caption(photo) }. A lightbox already open is closed first.
  function open(o) {
    if (current) current.close();
    var photos = o.photos || [];
    var n = photos.length;
    var i = wrapIndex(o.index || 0, n);
    if (i < 0) return null;
    var dlg = el('dialog', 'pl-lightbox');
    dlg.setAttribute('data-testid', 'photo-lightbox');
    dlg.setAttribute('aria-label', 'Station photo');
    var head = el('div', 'pl-head');
    var count = el('span', 'pl-count');
    count.setAttribute('data-testid', 'photo-lightbox-count');
    count.setAttribute('aria-live', 'polite');
    var close = button('pl-close', 'Close', 'photo-lightbox-close');
    head.appendChild(count);
    head.appendChild(close);
    dlg.appendChild(head);
    var stage = el('figure', 'pl-stage');
    stage.setAttribute('data-testid', 'photo-lightbox-stage');
    var img = el('img', 'pl-img');
    img.setAttribute('data-testid', 'photo-lightbox-img');
    img.decoding = 'async';
    var cap = el('figcaption', 'pl-caption');
    stage.appendChild(img);
    stage.appendChild(cap);
    dlg.appendChild(stage);
    var prev = button('pl-prev', '‹', 'photo-lightbox-prev', 'Previous photo');
    var next = button('pl-next', '›', 'photo-lightbox-next', 'Next photo');
    prev.hidden = next.hidden = n < 2;
    dlg.appendChild(prev);
    dlg.appendChild(next);

    var fetched = {};
    function show(k) {
      i = wrapIndex(k, n);
      var p = photos[i];
      img.src = o.fullUrl(o.pubkey, p.id);
      img.width = p.width;
      img.height = p.height;
      img.alt = 'Station photo ' + (i + 1) + ' of ' + n;
      count.textContent = (i + 1) + ' / ' + n;
      cap.textContent = o.caption ? o.caption(p) : '';
      fetched[p.id] = true;
      preloadIndexes(i, n).forEach(function (w) {
        var q = photos[w];
        if (fetched[q.id]) return;
        fetched[q.id] = true;
        var pre = new Image();
        pre.src = o.fullUrl(o.pubkey, q.id);
      });
      setLink(photoHash(root.location ? root.location.hash : '', p.id));
    }
    prev.addEventListener('click', function () { show(i - 1); });
    next.addEventListener('click', function () { show(i + 1); });
    close.addEventListener('click', function () { dlg.close(); });
    dlg.addEventListener('keydown', function (e) {
      // Esc closes the dialog natively; neither it nor an arrow may reach
      // the node page's own keys (Esc: back to the list, nodes.js).
      if (e.key === 'Escape') { e.stopPropagation(); return; }
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.stopPropagation();
      if (e.preventDefault) e.preventDefault();
      show(i + (e.key === 'ArrowRight' ? 1 : -1));
    });
    var down = null;
    stage.addEventListener('pointerdown', function (e) {
      if (e.isPrimary === false) return;
      down = { id: e.pointerId, x: e.clientX, y: e.clientY };
    });
    stage.addEventListener('pointercancel', function () { down = null; });
    stage.addEventListener('pointerup', function (e) {
      if (!down || e.pointerId !== down.id) return;
      var step = swipeStep(e.clientX - down.x, e.clientY - down.y);
      down = null;
      if (step && n > 1) show(i + step);
    });
    var route = splitHash(root.location ? root.location.hash : '').path;
    function onHash() {
      if (splitHash(root.location.hash).path !== route) dlg.close();
    }
    var me = {
      dlg: dlg,
      close: function () { dlg.close(); },
      isOpen: function () { return current === me; },
      closeBtn: close
    };
    dlg.addEventListener('close', function () {
      if (dlg.open) return; // hold()'s raise reopened it at once: not a close
      if (current === me) current = null;
      if (root.removeEventListener) root.removeEventListener('hashchange', onHash);
      if (dlg.parentNode) dlg.parentNode.removeChild(dlg);
      if (root.location && splitHash(root.location.hash).path === route) setLink(photoHash(root.location.hash, ''));
      if (o.opener && o.opener.isConnected !== false && o.opener.focus) o.opener.focus();
    });
    if (root.addEventListener) root.addEventListener('hashchange', onHash);
    document.body.appendChild(dlg);
    current = me;
    show(i);
    dlg.showModal();
    close.focus();
    return me;
  }

  // openFromHash opens the photo hash links to (?photo=), when it is one of
  // photos and no lightbox is open: true when it opened one.
  function openFromHash(pubkey, photos, hash, fullUrl, caption) {
    var id = photoParam(hash);
    if (!id || current) return false;
    for (var k = 0; k < (photos || []).length; k++) {
      if (photos[k].id === id) return !!open({ pubkey: pubkey, photos: photos, index: k, opener: null, fullUrl: fullUrl, caption: caption });
    }
    return false;
  }

  // hold is for code that reopens a modal dialog under the open lightbox
  // (adopt() in antenna-claims.js, a theme-refresh with the gallery open):
  // the dialog opened last is on top, takes the clicks and gets Esc. Call
  // it before, while the lightbox still has the focus; the function it
  // returns puts the lightbox back on top with that focus (#1409). Null
  // when no lightbox is open.
  function hold() {
    if (!current) return null;
    var me = current;
    var focus = document.activeElement;
    return function () {
      if (current !== me || !me.dlg.open) return;
      me.dlg.close();
      me.dlg.showModal();
      (focus && me.dlg.contains(focus) ? focus : me.closeBtn).focus();
    };
  }

  root.MCPhotoLightbox = {
    wrapIndex: wrapIndex,
    preloadIndexes: preloadIndexes,
    swipeStep: swipeStep,
    photoParam: photoParam,
    photoHash: photoHash,
    open: open,
    openFromHash: openFromHash,
    hold: hold,
    isOpen: function () { return !!current; }
  };
})(typeof window !== 'undefined' ? window : this);
