/* #1017 M6 — station photos in the browser: the owner's upload (a canvas
 * downscale to at most 2048 px and a preview), the node page's thumbnails
 * and the administrator's review row. antenna-claims.js wires them into the
 * claim view, the Station block and Tools → Antenna Height Claims → Photos.
 *
 * Server contract (cmd/server/station_photos.go, #1017 M5):
 *   POST /api/antenna-claims/requests/{requestId}/photo   body: the image
 *        (image/jpeg) → 202 {photoId, status: queued, width, height}
 *        403 off · 404 hidden/unknown · 409 not proven/approved details or
 *        outside the upload window · 413/415/422 the image · 429/503
 *   POST /api/account/nodes/{pk}/photo (#1145)   the same, for a signed-in
 *        verified owner, no window: 403 not one · 409 no details in force,
 *        or while an owner's details edit waits for the administrator
 *   GET  /api/antenna-claims/photos/{photoId} → {status: queued|pending|
 *        approved|error, error?}; 404 once rejected, replaced or, still
 *        pending, deleted after the upload window (M5 N1)
 *   GET  /api/nodes/{pk}/station → {…, photos: [{id, width, height,
 *        approvedAt}]}   (approved photos of the shown details only)
 *   GET  /api/nodes/{pk}/photo/{id}.jpg[?size=thumb] → the public image
 *        (immutable cache; the thumbnail is at most 480 px)
 *   GET  /api/admin/antenna-claims/photos → {photos: [AdminClaimPhoto], enabled}
 *   GET  /api/admin/antenna-claims/photos/{id} → the image, X-API-Key
 *   POST /api/admin/antenna-claims/photos/{id}/approve|reject → 202 {requestId}
 *
 * The browser draws the photo on a canvas and sends that canvas as a JPEG:
 * a phone photo of 12–16 MP leaves as a few hundred kB, and no EXIF or GPS
 * data leaves the device. The server re-encodes it again and is the
 * authority on size and metadata.
 *
 * Every string from the server or the node reaches the page through
 * textContent or a non-URL attribute; image URLs are built only from a hex
 * key and a 16-hex photo id (photoUrl), or are blob: URLs of the admin's own
 * fetch. The pure helpers have no DOM or network access, so
 * test-station-photos.js runs them in Node.
 */
(function (root) {
  'use strict';

  // The long edge the client sends at most; M5's re-encode takes it from
  // there (1600 px full, 480 px thumbnail).
  var MAX_EDGE = 2048;
  var OUTPUT_TYPE = 'image/jpeg';
  var JPEG_QUALITY = 0.85;
  var ACCEPT = 'image/jpeg,image/png';
  // antennaclaim.MaxPhotoMaxApprovedPerNode: the most /station can list.
  var MAX_LISTED = 10;
  var PUBKEY_RE = /^[0-9a-f]{64}$/;
  var PHOTO_ID_RE = /^[0-9a-f]{16}$/;

  // The review checklist (#1017 M0 §8.4): reject a photo showing any of it.
  var CHECKLIST = [
    'People or faces',
    'House numbers, street names or signs that give an address',
    'Number plates',
    'Screens or documents',
    'Text other than on the equipment'
  ];

  // fitSize is the size a w × h image is drawn at: the long edge at most
  // max, never enlarged, at least 1 px a side. Null for no image size.
  function fitSize(w, h, max) {
    if (typeof w !== 'number' || typeof h !== 'number' || !isFinite(w) || !isFinite(h) || w <= 0 || h <= 0) return null;
    var scale = max / Math.max(w, h);
    if (scale >= 1) return { width: Math.round(w), height: Math.round(h), scaled: false };
    return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)), scaled: true };
  }

  // photoUrl is the public image of photo id of node pubkey ('' when either
  // is malformed): the thumbnail with size 'thumb', else the full image.
  function photoUrl(pubkey, id, size) {
    var pk = typeof pubkey === 'string' ? pubkey.toLowerCase() : '';
    if (!PUBKEY_RE.test(pk) || typeof id !== 'string' || !PHOTO_ID_RE.test(id)) return '';
    return '/api/nodes/' + pk + '/photo/' + id + '.jpg' + (size === 'thumb' ? '?size=thumb' : '');
  }

  function posInt(v) { return typeof v === 'number' && isFinite(v) && v > 0 && Math.floor(v) === v; }

  // stationPhotos is the approved photos a /station answer shows: well
  // formed, each id once, at most MAX_LISTED, none when the details are
  // stale or missing.
  function stationPhotos(r) {
    var out = [];
    if (!r || !r.details || typeof r.details !== 'object' || r.stale || !Array.isArray(r.photos)) return out;
    var seen = {};
    for (var i = 0; i < r.photos.length && out.length < MAX_LISTED; i++) {
      var p = r.photos[i];
      if (!p || typeof p !== 'object' || typeof p.id !== 'string' || !PHOTO_ID_RE.test(p.id) || seen[p.id]) continue;
      if (!posInt(p.width) || !posInt(p.height)) continue;
      seen[p.id] = true;
      out.push(p);
    }
    return out;
  }

  // popupPhoto (#1146) is the photo the Map popup shows: the cover photo a
  // /station answer names (coverPhotoId, the newest approved; the server's
  // shownPhotos decides it, so the popup and the share card agree), when it
  // is one of the photos stationPhotos keeps. Null otherwise.
  function popupPhoto(r) {
    var id = r && r.coverPhotoId;
    if (typeof id !== 'string' || !PHOTO_ID_RE.test(id)) return null;
    var list = stationPhotos(r);
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  }

  function fmtBytes(n) {
    if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
    return Math.max(1, Math.round(n / 1024)) + ' kB';
  }

  // sizeText is the preview's line: what is sent, and what it came from
  // when it was reduced.
  function sizeText(r) {
    var s = r.width + ' × ' + r.height + ' px, ' + fmtBytes(r.bytes);
    if (r.scaled) s += ' (reduced from ' + r.srcWidth + ' × ' + r.srcHeight + ')';
    return s;
  }

  // uploadErrorText explains a refused upload; owner is the signed-in
  // owner's route (#1145), whose 403, 404 and 409 mean something else.
  function uploadErrorText(err, owner) {
    if (owner) {
      switch (err && err.status) {
        case 403: return /disabled/i.test((err && err.message) || '') ? 'Station photos are closed on this site.'
          : 'Only a signed-in, verified owner of this node can add a photo. Sign in again if your session ended.';
        case 404: return 'This node cannot take a photo now (it may have no position).';
        // 409 also while an owner's edit of the details waits for the
        // administrator (review PR#1148 G1): the server says so.
        case 409: return /administrator/i.test((err && err.message) || '')
          ? 'Station details for this node wait for the administrator. A photo can be added once they are decided.'
          : 'Save station details first.';
      }
    }
    switch (err && err.status) {
      case 403: return 'Station photos are closed on this site.';
      case 404: return 'This claim is no longer available.';
      case 409: return 'A photo can be added to a proven or approved claim that sets station details, within a few days of its proof.';
      // M5 N3: a JPEG within the pixel caps that is too heavy to decode in
      // its form (large progressive or RGB-coded) is told so by the server.
      case 413: return /baseline/i.test((err && err.message) || '')
        ? 'The photo is too heavy to process in its form. Save it as a normal (baseline) JPEG, or smaller, and try again.'
        : 'The photo is too large to upload.';
      case 415: return 'Use a JPEG or PNG photo.';
      case 422: return 'The photo could not be made small enough. Try a smaller or less detailed photo.';
      case 429: return 'Too many uploads from here right now. Please try again later.';
      case 503: return 'The site is busy with other photos. Please try again in a moment.';
    }
    return (err && err.message) || 'The upload failed.';
  }

  // photoStatusInfo is the owner's line for GET /api/antenna-claims/photos/{id}
  // (`gone`: the poller's name for the 404 of a photo that was rejected,
  // replaced, or deleted after waiting the upload window unreviewed, M5 N1).
  function photoStatusInfo(st) {
    switch (st && st.status) {
      case 'queued': return { text: 'Uploaded. The site is storing the photo…', kind: 'info' };
      case 'pending': return { text: 'Waiting for review: an administrator looks at every photo before it is shown.', kind: 'info' };
      case 'approved': return { text: 'Approved: the photo is shown on the node page.', kind: 'success' };
      case 'error': return { text: 'Not stored: ' + ((st && st.error) || 'the site refused the photo') + '.', kind: 'error' };
      case 'gone': return { text: 'This photo is no longer here: it was rejected, replaced, or not reviewed in time. You can upload it again while the claim is open for photos.', kind: 'info' };
    }
    return { text: '', kind: 'info' };
  }

  // keepPolling: the photo still waits for the ingestor or for the review.
  function keepPolling(st) {
    return !!st && (st.status === 'queued' || st.status === 'pending');
  }

  // photoDecisions are the admin decisions the server takes for a photo:
  // approve or reject a pending one; reject (Remove) an approved one.
  function photoDecisions(p) {
    var s = p && p.status;
    if (s === 'pending') return ['approve', 'reject'];
    if (s === 'approved') return ['reject'];
    return [];
  }

  // approveBlocked is why Approve is off for photo p, or '' when it is on:
  // the server shows a photo only with approved station details, and the
  // checklist comes first.
  function approveBlocked(p, checked) {
    if (!p || !p.servable) return 'Approve the claim first: a photo is shown only with approved station details.';
    if (!checked) return 'Go through the checklist first.';
    return '';
  }

  // ── DOM ────────────────────────────────────────────────────────────────
  function el(tag, className, text) {
    var e = document.createElement(tag);
    if (className) e.className = className;
    if (text != null) e.textContent = text;
    return e;
  }
  function button(text, className, testid) {
    var b = el('button', className || 'btn btn-secondary', text);
    b.type = 'button';
    if (testid) b.setAttribute('data-testid', testid);
    return b;
  }
  function setStatus(line, info) {
    line.textContent = info.text;
    line.setAttribute('data-kind', info.kind);
  }
  // fmtDate is the app's one date format (Account.dateText), the station
  // card's footer too (review PR#1333 F7); account.js loads after this file.
  function fmtDate(ms) {
    return root.Account && root.Account.dateText ? root.Account.dateText(ms) : '';
  }
  function fmtTime(ms) {
    if (!ms) return '';
    try { return new Date(ms).toLocaleString(); } catch (e) { return ''; }
  }
  function unreadable() {
    var e = new Error('This file is not a photo the browser can read. Use a JPEG or PNG photo.');
    e.unreadable = true;
    return e;
  }

  // decode reads the file into something a canvas draws, upright: the
  // browser applies the EXIF orientation (imageOrientation from-image, and
  // image-orientation for an <img>), so the pixels sent need no tag.
  function decode(file) {
    function viaImage() {
      return new Promise(function (resolve, reject) {
        var url = root.URL.createObjectURL(file);
        var img = new Image();
        img.onload = function () {
          resolve({ src: img, width: img.naturalWidth, height: img.naturalHeight, close: function () { root.URL.revokeObjectURL(url); } });
        };
        img.onerror = function () { root.URL.revokeObjectURL(url); reject(unreadable()); };
        img.src = url;
      });
    }
    if (typeof root.createImageBitmap !== 'function') return viaImage();
    return root.createImageBitmap(file, { imageOrientation: 'from-image' }).then(function (bmp) {
      return { src: bmp, width: bmp.width, height: bmp.height, close: function () { if (bmp.close) bmp.close(); } };
    }, viaImage);
  }

  // downscale draws file at most max px on its long edge and encodes it as
  // a JPEG. Transparent pixels become white, as on the server.
  function downscale(file, max) {
    return decode(file).then(function (d) {
      var fit = fitSize(d.width, d.height, max || MAX_EDGE);
      if (!fit) { d.close(); throw unreadable(); }
      var c = document.createElement('canvas');
      c.width = fit.width;
      c.height = fit.height;
      var g = c.getContext('2d');
      // Image content, not a theme colour: a JPEG has no transparency, and
      // the server composes a PNG onto white too (station_photo_image.go).
      g.fillStyle = 'white';
      g.fillRect(0, 0, fit.width, fit.height);
      g.imageSmoothingEnabled = true;
      g.imageSmoothingQuality = 'high';
      g.drawImage(d.src, 0, 0, fit.width, fit.height);
      d.close();
      return new Promise(function (resolve, reject) {
        c.toBlob(function (blob) {
          c.width = 0;
          c.height = 0;
          if (!blob) { reject(unreadable()); return; }
          resolve({ blob: blob, width: fit.width, height: fit.height, srcWidth: d.width, srcHeight: d.height, scaled: fit.scaled, bytes: blob.size });
        }, OUTPUT_TYPE, JPEG_QUALITY);
      });
    });
  }

  // uploadPathOf is where an uploader sends its photo: opts.uploadPath (the
  // signed-in owner's route, #1145), else the route of claim opts.requestId.
  function uploadPathOf(opts) {
    return opts.uploadPath || '/antenna-claims/requests/' + encodeURIComponent(opts.requestId) + '/photo';
  }

  // mountUploader puts the owner's photo upload into host for claim
  // opts.requestId, or for opts.uploadPath with opts.owner (#1145).
  // opts.request is the page's API call (admin-key.js request),
  // opts.createStatusPoller the claim page's poller.
  var uploaderSeq = 0;
  function mountUploader(host, opts) {
    // A page can hold more than one upload (the claim view, the owner's
    // saved edit): each title gets its own id (review PR#1102 F9).
    var titleId = 'acPhotoTitle' + (++uploaderSeq);
    var wrap = el('div', 'ac-photo-upload');
    wrap.setAttribute('data-testid', 'ac-photo-upload');
    wrap.setAttribute('role', 'group');
    wrap.setAttribute('aria-labelledby', titleId);
    var title = el('h5', 'ac-photo-title', 'Photos of the installation (optional)');
    title.id = titleId;
    wrap.appendChild(title);
    wrap.appendChild(el('p', 'ac-hint', 'Add a photo of the mast, the antenna or the view; up to 3 are shown on the node page. ' +
      'An administrator of this site reviews every photo before it is shown, and a new photo replaces one still waiting for review.'));
    wrap.appendChild(el('p', 'ac-hint ac-photo-rules', 'Leave out people, house numbers, number plates and screens. ' +
      'The photo is made smaller in your browser, and its location data is removed before it is sent.'));
    var input = el('input', 'ac-photo-file');
    input.type = 'file';
    input.accept = ACCEPT;
    input.hidden = true;
    input.setAttribute('data-testid', 'ac-photo-file');
    input.setAttribute('aria-hidden', 'true');
    input.tabIndex = -1;
    wrap.appendChild(input);
    var row = el('div', 'ac-row ac-photo-actions');
    var choose = button('Choose photo', 'btn btn-secondary ac-photo-choose', 'ac-photo-choose');
    var send = button('Upload photo', 'btn btn-primary ac-photo-send', 'ac-photo-send');
    send.hidden = true;
    row.appendChild(choose);
    row.appendChild(send);
    var fig = el('figure', 'ac-photo-preview-wrap');
    fig.hidden = true;
    var preview = el('img', 'ac-photo-preview');
    preview.alt = 'The photo to upload';
    preview.setAttribute('data-testid', 'ac-photo-preview');
    var size = el('figcaption', 'ac-photo-size');
    size.setAttribute('data-testid', 'ac-photo-size');
    fig.appendChild(preview);
    fig.appendChild(size);
    wrap.appendChild(fig);
    wrap.appendChild(row);
    var status = el('div', 'ac-status ac-photo-status');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.setAttribute('data-testid', 'ac-photo-status');
    wrap.appendChild(status);
    host.appendChild(wrap);

    var ready = null;   // the downscaled photo waiting for Upload
    var shownUrl = null;
    var alive = true;
    function isAlive() { return alive && wrap.isConnected; }
    function showPreview(blob) {
      if (shownUrl) root.URL.revokeObjectURL(shownUrl);
      shownUrl = blob ? root.URL.createObjectURL(blob) : null;
      if (shownUrl) preview.src = shownUrl;
      else preview.removeAttribute('src');
      fig.hidden = !blob;
    }
    var poller = opts.createStatusPoller({
      fetchStatus: function (id) { return opts.request('GET', '/antenna-claims/photos/' + encodeURIComponent(id)); },
      isAlive: isAlive,
      keepGoing: keepPolling,
      onUpdate: function (st) { setStatus(status, photoStatusInfo(st)); },
      onGiveUp: function () { setStatus(status, { text: 'Still waiting for review. Look at this page again later.', kind: 'info' }); }
    });

    choose.addEventListener('click', function () { input.click(); });
    input.addEventListener('change', function () {
      var file = input.files && input.files[0];
      input.value = '';
      if (!file) return;
      poller.cancel();
      ready = null;
      send.hidden = true;
      showPreview(null);
      setStatus(status, { text: 'Preparing the photo…', kind: 'info' });
      downscale(file, MAX_EDGE).then(function (r) {
        if (!isAlive()) return;
        ready = r;
        showPreview(r.blob);
        size.textContent = sizeText(r);
        send.hidden = false;
        send.disabled = false;
        setStatus(status, { text: 'Check the photo, then upload it.', kind: 'info' });
      }, function (err) {
        if (!isAlive()) return;
        setStatus(status, { text: err && err.unreadable ? err.message : 'The photo could not be prepared.', kind: 'error' });
      });
    });
    send.addEventListener('click', function () {
      if (!ready) return;
      var r = ready;
      send.disabled = true;
      choose.disabled = true;
      setStatus(status, { text: 'Uploading…', kind: 'info' });
      opts.request('POST', uploadPathOf(opts), { raw: r.blob, contentType: OUTPUT_TYPE }).then(function (res) {
        if (!isAlive()) return;
        choose.disabled = false;
        if (!res || !PHOTO_ID_RE.test(res.photoId)) {
          send.disabled = false;
          setStatus(status, { text: 'The server sent an unexpected answer.', kind: 'error' });
          return;
        }
        ready = null;
        send.hidden = true;
        choose.textContent = 'Add another photo';
        setStatus(status, photoStatusInfo({ status: 'queued' }));
        poller.start(res.photoId);
      }, function (err) {
        if (!isAlive()) return;
        send.disabled = false;
        choose.disabled = false;
        setStatus(status, { text: uploadErrorText(err, !!opts.owner), kind: 'error' });
      });
    });
    return {
      el: wrap,
      destroy: function () { alive = false; poller.cancel(); showPreview(null); }
    };
  }

  // renderPhotos is the node page's thumbnails of the approved photos: each
  // a lazy image with its size set (no jump), linked to the full image, so
  // a page asks one thumbnail per photo and the full image only on a tap.
  function renderPhotos(pubkey, photos) {
    var box = el('div', 'ac-photos');
    box.setAttribute('data-testid', 'ac-photos');
    photos.forEach(function (p) {
      var thumb = photoUrl(pubkey, p.id, 'thumb'), full = photoUrl(pubkey, p.id);
      if (!thumb) return;
      var fig = el('figure', 'ac-photo-fig');
      var a = el('a', 'ac-photo');
      a.href = full;
      a.target = '_blank';
      a.rel = 'noopener';
      a.setAttribute('aria-label', 'Installation photo, full size');
      var img = el('img');
      img.loading = 'lazy';
      img.decoding = 'async';
      img.width = p.width;
      img.height = p.height;
      img.alt = 'Installation photo';
      img.src = thumb;
      a.appendChild(img);
      fig.appendChild(a);
      fig.appendChild(el('figcaption', 'ac-photo-caption', 'Confirmed by the owner' + (p.approvedAt ? ', ' + fmtDate(p.approvedAt) : '')));
      box.appendChild(fig);
    });
    return box.childNodes.length ? box : null;
  }

  // renderPopupPhoto (#1146) is the Map popup's thumbnail: a link to href
  // (the node page's Station block) around the photo's thumbnail at its
  // size. Null when the key or id is malformed: no URL is built from
  // anything else.
  function renderPopupPhoto(pubkey, photo, href) {
    var thumb = photo ? photoUrl(pubkey, photo.id, 'thumb') : '';
    if (!thumb) return null;
    var a = el('a', 'map-popup-photo');
    a.setAttribute('data-testid', 'map-popup-photo');
    a.href = href;
    a.setAttribute('aria-label', 'Station photo: open the station details');
    var img = el('img');
    img.decoding = 'async';
    img.width = photo.width;
    img.height = photo.height;
    img.alt = 'Station photo';
    img.src = thumb;
    a.appendChild(img);
    return a;
  }

  // insertPopupPhoto (#1146) adds the cover photo of /station answer r to
  // the popup box, between the badges and the <dl>, and calls refit; a
  // thumbnail that fails to load (rejected meanwhile: 404) is taken out
  // again and refit called. Without a photo the box is left exactly as it
  // is and refit is not called: nothing jumps. Answers the link or null.
  function insertPopupPhoto(box, pubkey, r, href, refit) {
    var photo = popupPhoto(r);
    var link = photo && renderPopupPhoto(pubkey, photo, href);
    if (!link) return null;
    box.insertBefore(link, box.querySelector('dl'));
    link.querySelector('img').addEventListener('error', function () {
      if (!link.parentNode) return;
      link.remove();
      refit();
    });
    refit();
    return link;
  }

  // renderChecklist is the review checklist above the admin's photo list.
  function renderChecklist() {
    var box = el('div', 'ac-photo-checklist');
    box.setAttribute('data-testid', 'ac-photo-checklist');
    box.appendChild(el('p', 'ac-photo-checklist-head', 'Before you approve a photo, check that it shows none of these:'));
    var ul = el('ul');
    CHECKLIST.forEach(function (t) { ul.appendChild(el('li', null, t)); });
    box.appendChild(ul);
    box.appendChild(el('p', 'text-muted', 'Reject the photo if it does. Approved photos are public on the node page; Remove takes one down.'));
    return box;
  }

  // renderAdminRow is one photo of the admin's Photos view. deps:
  //   loadImage(id) → Promise<Blob>: the image, fetched with the key;
  //   track(dispose): run when the list goes (an object URL, an observer);
  //   nodeHref(pubkey): the node's link, or '' (only for a well-formed key);
  //   onDecide(p, op, li): the decision, after Remove's confirmation.
  function renderAdminRow(p, deps) {
    var li = el('li', 'ac-item ac-photo-item');
    li.setAttribute('data-photo-id', String(p.id || ''));
    li.setAttribute('data-status', String(p.status || ''));
    var review = el('div', 'ac-photo-review');
    var link = el('a', 'ac-photo-review-link');
    link.target = '_blank';
    link.rel = 'noopener';
    link.setAttribute('aria-label', 'Open the photo full size');
    var img = el('img');
    img.alt = p.status === 'approved' ? 'Approved photo' : 'Photo waiting for review';
    img.setAttribute('data-testid', 'ac-photo-review-img');
    if (posInt(p.width) && posInt(p.height)) { img.width = p.width; img.height = p.height; }
    link.appendChild(img);
    review.appendChild(link);
    var loadLine = el('p', 'ac-photo-load text-muted', 'Loading the photo…');
    review.appendChild(loadLine);
    li.appendChild(review);

    var main = el('div', 'ac-item-main');
    var href = deps.nodeHref(p.pubkey);
    var who = el(href ? 'a' : 'span', 'ac-item-name', p.name || String(p.pubkey || '').slice(0, 12) || '(unknown node)');
    if (href) who.setAttribute('href', href);
    main.appendChild(who);
    main.appendChild(el('span', 'ac-item-meta mono', String(p.pubkey || '').slice(0, 8) + (p.role ? ' · ' + p.role : '')));
    var chip = el('span', 'ac-chip', String(p.status || ''));
    chip.setAttribute('data-state', String(p.status || ''));
    main.appendChild(chip);
    var meta = (posInt(p.width) && posInt(p.height) ? p.width + ' × ' + p.height + ' px' : '') +
      (posInt(p.bytes) ? ' · ' + fmtBytes(p.bytes) : '') + ' · uploaded ' + fmtTime(p.createdAt) +
      (p.reviewedAt ? ' · approved ' + fmtTime(p.reviewedAt) : '');
    main.appendChild(el('span', 'ac-item-meta', meta));
    var check = null;
    if (p.status === 'pending') {
      if (!p.servable) main.appendChild(el('span', 'ac-flag', approveBlocked(p, true)));
      var lab = el('label', 'ac-photo-check');
      check = el('input');
      check.type = 'checkbox';
      check.setAttribute('data-testid', 'ac-photo-checked');
      lab.appendChild(check);
      lab.appendChild(el('span', null, 'I checked the photo against the list above: it shows none of it.'));
      main.appendChild(lab);
    }
    li.appendChild(main);

    var actions = el('div', 'ac-item-actions');
    var approve = null;
    photoDecisions(p).forEach(function (op) {
      var label = op === 'approve' ? 'Approve' : p.status === 'approved' ? 'Remove' : 'Reject';
      var b = button(label, op === 'approve' ? 'btn btn-primary' : 'btn btn-secondary');
      b.setAttribute('data-decide', op);
      b.setAttribute('aria-label', label + ' the photo of ' + (p.name || p.pubkey || 'the node'));
      if (op === 'approve') approve = b;
      b.addEventListener('click', function () {
        if (label === 'Remove' && b.getAttribute('data-confirm') !== 'yes') {
          b.setAttribute('data-confirm', 'yes');
          b.textContent = 'Confirm remove';
          return;
        }
        deps.onDecide(p, op, li);
      });
      actions.appendChild(b);
    });
    function syncApprove() {
      if (!approve) return;
      var why = approveBlocked(p, !!(check && check.checked));
      approve.disabled = !!why;
      approve.title = why;
    }
    if (check) check.addEventListener('change', syncApprove);
    syncApprove();
    li.appendChild(actions);
    var status = el('div', 'ac-status ac-item-status');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    li.appendChild(status);

    // The image is fetched once the row is near the screen: one request per
    // photo, and none for rows nobody scrolls to.
    var asked = false;
    function load() {
      if (asked) return;
      asked = true;
      deps.loadImage(p.id).then(function (blob) {
        // The list went while the image was on its way (Lock, a filter
        // switch): no object URL for a row nobody sees.
        if (!li.isConnected) return;
        var url = root.URL.createObjectURL(blob);
        deps.track(function () { root.URL.revokeObjectURL(url); });
        img.src = url;
        link.href = url;
        loadLine.remove();
      }, function () {
        loadLine.textContent = 'The photo could not be loaded.';
        loadLine.setAttribute('data-kind', 'error');
      });
    }
    if (typeof root.IntersectionObserver === 'function') {
      var io = new root.IntersectionObserver(function (entries) {
        if (entries.some(function (e) { return e.isIntersecting; })) { io.disconnect(); load(); }
      }, { rootMargin: '200px' });
      io.observe(review);
      deps.track(function () { io.disconnect(); });
    } else {
      load();
    }
    return li;
  }

  root.MCStationPhotos = {
    MAX_EDGE: MAX_EDGE,
    OUTPUT_TYPE: OUTPUT_TYPE,
    JPEG_QUALITY: JPEG_QUALITY,
    ACCEPT: ACCEPT,
    CHECKLIST: CHECKLIST,
    fitSize: fitSize,
    photoUrl: photoUrl,
    stationPhotos: stationPhotos,
    popupPhoto: popupPhoto,
    renderPopupPhoto: renderPopupPhoto,
    insertPopupPhoto: insertPopupPhoto,
    sizeText: sizeText,
    uploadErrorText: uploadErrorText,
    uploadPathOf: uploadPathOf,
    photoStatusInfo: photoStatusInfo,
    keepPolling: keepPolling,
    photoDecisions: photoDecisions,
    approveBlocked: approveBlocked,
    downscale: downscale,
    mountUploader: mountUploader,
    renderPhotos: renderPhotos,
    renderChecklist: renderChecklist,
    renderAdminRow: renderAdminRow
  };
})(typeof window !== 'undefined' ? window : this);
