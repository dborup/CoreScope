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
 *   POST /api/account/nodes/{pk}/photo[?primary=1] (#1145, #1304 M2) the
 *        same, for a signed-in verified owner, no window: 403 not one ·
 *        409 no details in force, or while an owner's details edit waits
 *        for the administrator; primary=1 makes it primary when approved
 *   GET  /api/antenna-claims/config → {…, maxPendingPerNode,
 *        maxApprovedPerNode} (#1304 M3): the per-node caps (photoCaps)
 *   GET  /api/antenna-claims/photos/{photoId} → {status: queued|pending|
 *        approved|error, error?}; 404 once rejected, removed or, still
 *        pending, deleted after the upload window (M5 N1)
 *   GET  /api/nodes/{pk}/station → {…, photos: [{id, width, height,
 *        approvedAt}]}   (approved photos of the shown details only)
 *   GET  /api/nodes/{pk}/photo/{id}.jpg[?size=thumb] → the public image
 *        (immutable cache; the thumbnail is at most 480 px)
 *   GET  /api/admin/antenna-claims/photos → {photos: [AdminClaimPhoto], enabled}
 *   GET  /api/admin/antenna-claims/photos/{id} → the image, X-API-Key
 *   POST /api/admin/antenna-claims/photos/{id}/approve|reject → 202 {requestId}
 *
 * #1304 M3: the owner chooses several photos at once. They are sent one
 * at a time (runQueue: the server has two decode slots and a per-address
 * hourly budget), each with its own progress bar (sendPhoto, an
 * XMLHttpRequest for its upload progress), at most as many as the node
 * may still have waiting for review (queuePlan); a 429 or 503 with
 * Retry-After pauses the queue that long.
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
  // stale or missing. The gallery's order (#1304 M3): the primary
  // (coverPhotoId) first, then the owner's order as the server sends it.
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
    for (var k = 1; k < out.length; k++) {
      if (out[k].id === r.coverPhotoId) { out.unshift(out.splice(k, 1)[0]); break; }
    }
    return out;
  }

  // popupPhoto (#1146) is the photo the Map popup shows: the cover photo a
  // /station answer names (coverPhotoId, the node's primary photo, #1304; the server's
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
  // removed (#1304: an approved one at the cap), or deleted after waiting
  // the upload window unreviewed, M5 N1).
  function photoStatusInfo(st) {
    switch (st && st.status) {
      case 'queued': return { text: 'Uploaded. The site is storing the photo…', kind: 'info' };
      case 'pending': return { text: 'Waiting for review: an administrator looks at every photo before it is shown.', kind: 'info' };
      case 'approved': return { text: 'Approved: the photo is shown on the node page.', kind: 'success' };
      case 'error': return { text: 'Not stored: ' + ((st && st.error) || 'the site refused the photo') + '.', kind: 'error' };
      case 'gone': return { text: 'This photo is no longer here: it was rejected, removed, or not reviewed in time. You can upload it again while the claim is open for photos.', kind: 'info' };
    }
    return { text: '', kind: 'info' };
  }

  // keepPolling: the photo still waits for the ingestor or for the review.
  function keepPolling(st) {
    return !!st && (st.status === 'queued' || st.status === 'pending');
  }

  // ── The upload queue (#1304 M3) ────────────────────────────────────────
  // The server's defaults and bound for the per-node caps
  // (antennaclaim.DefaultPhotoMaxPendingPerNode, …MaxApprovedPerNode, and
  // MaxPhotoMax…PerNode).
  var CAP_DEFAULT_PENDING = 5, CAP_DEFAULT_APPROVED = 8, CAP_BOUND = 10;

  // photoCaps is the per-node caps of a GET /api/antenna-claims/config
  // answer, each a whole number 1–10, else the server's default.
  function photoCaps(cfg) {
    var c = cfg || {};
    function cap(v, def) { return posInt(v) && v <= CAP_BOUND ? v : def; }
    return { maxPendingPerNode: cap(c.maxPendingPerNode, CAP_DEFAULT_PENDING), maxApprovedPerNode: cap(c.maxApprovedPerNode, CAP_DEFAULT_APPROVED) };
  }

  var ACCEPT_TYPES = ACCEPT.split(',');
  // fileRefusal is why a chosen file is refused before it is read: a type
  // the browser names and the server does not take. '' goes on to the
  // decode: a JPEG, a PNG, or a file without a type (decode tells).
  function fileRefusal(f) {
    if (!f) return 'No file was chosen.';
    var t = typeof f.type === 'string' ? f.type.toLowerCase() : '';
    return t && ACCEPT_TYPES.indexOf(t) < 0 ? 'This file is not a JPEG or PNG photo.' : '';
  }

  // queuePlan splits the chosen files: the first `left` (the node's free
  // pending places) are queued in the order chosen, the rest counted.
  function queuePlan(files, left) {
    var list = files ? Array.prototype.slice.call(files) : [];
    var n = Math.max(0, Math.floor(Number(left) || 0));
    return { take: list.slice(0, n), leftOut: Math.max(0, list.length - n) };
  }

  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

  // capText is the uploader's line about the cap: '' when every chosen
  // photo is queued; otherwise how many were left out, or, with none
  // queued, that the node is full.
  function capText(taken, leftOut, maxPending) {
    if (!leftOut) return '';
    if (!taken) return 'This node already has ' + plural(maxPending, 'photo', 'photos') + ' waiting for review. ' +
      'Wait for the administrator, or remove one, before you add more.';
    return 'Only ' + plural(taken, 'more photo', 'more photos') + ' can wait for review for this node, so ' +
      plural(leftOut, 'photo was', 'photos were') + ' left out.';
  }

  // progressPercent is the whole percent of an upload sent (0–100), or null
  // when the browser cannot tell.
  function progressPercent(loaded, total) {
    if (typeof loaded !== 'number' || typeof total !== 'number' || !isFinite(loaded) || !isFinite(total) || loaded < 0 || total <= 0) return null;
    return Math.min(100, Math.floor(loaded * 100 / total));
  }

  var RETRY_MIN_MS = 1000, RETRY_MAX_MS = 3600000;
  // retryAfterMs is a Retry-After header (seconds, or an HTTP date) in ms
  // from now, 1 s to 1 h; null without a readable one.
  function retryAfterMs(header, now) {
    var v = header == null ? '' : String(header).trim();
    var ms;
    if (/^[0-9]+$/.test(v)) ms = Number(v) * 1000;
    else if (/[a-z]/i.test(v)) ms = Date.parse(v) - now;
    if (typeof ms !== 'number' || !isFinite(ms)) return null;
    return Math.min(RETRY_MAX_MS, Math.max(RETRY_MIN_MS, ms));
  }

  // A refusal of the file itself: the next photo may still go.
  var FILE_REFUSALS = { 413: true, 415: true, 422: true };
  var MAX_RETRIES = 3;

  // runQueue sends items one at a time, never two at once: send(item) →
  // Promise of the answer. A 429 or 503 with Retry-After waits that long
  // (wait(ms) → Promise) and sends the same item again, at most MAX_RETRIES
  // times; a refusal of the file itself goes on with the next item; any
  // other refusal ends the queue and the rest are skipped. hooks: start,
  // done(item, answer), pause(item, ms), fail(item, err), skip. Nothing
  // more happens once isAlive() is false. Resolves when the queue ends.
  function runQueue(items, send, wait, hooks, isAlive) {
    var i = 0, tries = 0;
    function next() {
      if (!isAlive() || i >= items.length) return Promise.resolve();
      var it = items[i];
      hooks.start(it);
      return send(it).then(function (res) {
        if (!isAlive()) return null;
        hooks.done(it, res);
        i++;
        tries = 0;
        return next();
      }, function (err) {
        if (!isAlive()) return null;
        var st = err && err.status;
        if ((st === 429 || st === 503) && err.retryAfterMs != null && tries < MAX_RETRIES) {
          tries++;
          hooks.pause(it, err.retryAfterMs);
          return wait(err.retryAfterMs).then(next);
        }
        hooks.fail(it, err);
        i++;
        tries = 0;
        if (FILE_REFUSALS[st]) return next();
        for (; i < items.length; i++) hooks.skip(items[i]);
        return null;
      });
    }
    return next();
  }

  // UPLOAD_TIMEOUT_MS ends one photo's request on a stalled connection
  // (#1304 M3 review F7): the downscaled JPEG is at most a few hundred KB,
  // so two minutes is ample even on a slow mobile link.
  var UPLOAD_TIMEOUT_MS = 120000;
  // PENDING_WAIT_MS bounds the uploader's wait for the page's count of
  // photos waiting for review (#1354 N2); then it counts what it sent.
  var PENDING_WAIT_MS = 15000;

  // sendPhoto POSTs blob as a JPEG to /api + path with an XMLHttpRequest,
  // whose upload progress fetch does not give: onProgress(percent or
  // null). Resolves the JSON answer; rejects with an Error carrying the
  // server's message, the status (0: no answer, also after
  // UPLOAD_TIMEOUT_MS) and retryAfterMs. track(x) gets the request, so the
  // uploader can abort it when it goes.
  function sendPhoto(path, blob, onProgress, track) {
    return new Promise(function (resolve, reject) {
      var x = new root.XMLHttpRequest();
      if (track) track(x);
      x.open('POST', '/api' + path);
      x.timeout = UPLOAD_TIMEOUT_MS;
      x.setRequestHeader('Content-Type', OUTPUT_TYPE);
      x.setRequestHeader('Accept', 'application/json');
      // Before send(): a listener added later may miss the events (MDN).
      if (onProgress && x.upload) x.upload.onprogress = function (e) { onProgress(e.lengthComputable ? progressPercent(e.loaded, e.total) : null); };
      x.onload = function () {
        var data = null;
        try { data = x.responseText ? JSON.parse(x.responseText) : null; } catch (e) { data = null; }
        if (x.status >= 200 && x.status < 300) { resolve(data); return; }
        var err = new Error((data && data.error) || ('Request failed (' + x.status + ')'));
        err.status = x.status;
        err.retryAfterMs = retryAfterMs(x.getResponseHeader('Retry-After'), Date.now());
        reject(err);
      };
      x.onerror = x.onabort = x.ontimeout = function () {
        var err = new Error('The upload did not reach the site. Check the connection and try again.');
        err.status = 0;
        err.retryAfterMs = null;
        reject(err);
      };
      x.send(blob);
    });
  }

  // primaryFlags is the batch's "Make primary when approved" ticks after
  // photo i is ticked (on) or unticked: one primary at most.
  function primaryFlags(flags, i, on) {
    return flags.map(function (f, k) { return on ? k === i : f && k !== i; });
  }

  function sendLabel(n) { return n === 1 ? 'Upload photo' : 'Upload ' + n + ' photos'; }

  // notAddedText says that a choice of n photos was not added because an
  // upload started while the count was checked (#1354 N3).
  function notAddedText(n) {
    return (n === 1 ? 'The photo you chose was' : 'The ' + n + ' photos you chose were') +
      ' not added, because an upload started. Choose ' + (n === 1 ? 'it' : 'them') + ' again when it ends.';
  }

  // The states of a chosen photo, in the summary's order, with their words.
  var SUMMARY_STATES = [['preparing', 'being prepared'], ['ready', 'ready to upload'], ['uploading', 'uploading'],
    ['paused', 'paused'], ['queued', 'being stored'], ['pending', 'waiting for review'], ['approved', 'approved'],
    ['gone', 'no longer here'], ['error', 'not stored'], ['failed', 'not sent'], ['skipped', 'not sent'],
    ['unreadable', 'not readable']];
  var BAD_STATES = { error: true, failed: true, skipped: true, unreadable: true, gone: true };

  // queueSummary is the uploader's one status line for its photos
  // ({state, text, kind} each): one photo's own line, or for several a count
  // per state. kind: error when every photo failed, success when every one
  // is approved.
  function queueSummary(items) {
    if (!items.length) return { text: '', kind: 'info' };
    var ready = items.every(function (it) { return it.state === 'ready'; });
    if (ready) return { text: items.length === 1 ? 'Check the photo, then upload it.' : 'Check the photos, then upload them.', kind: 'info' };
    if (items.length === 1) return { text: items[0].text || '', kind: items[0].kind || 'info' };
    var counts = {};
    items.forEach(function (it) { counts[it.state] = (counts[it.state] || 0) + 1; });
    var parts = [], seen = {};
    SUMMARY_STATES.forEach(function (s) {
      if (!counts[s[0]]) return;
      if (seen[s[1]] != null) { parts[seen[s[1]]].n += counts[s[0]]; return; }
      seen[s[1]] = parts.length;
      parts.push({ n: counts[s[0]], w: s[1] });
    });
    var bad = items.every(function (it) { return BAD_STATES[it.state]; });
    var good = items.every(function (it) { return it.state === 'approved'; });
    return { text: items.length + ' photos: ' + parts.map(function (p) { return p.n + ' ' + p.w; }).join(', ') + '.',
      kind: bad ? 'error' : good ? 'success' : 'info' };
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
  // primary (#1304 M2) asks the owner's route to make the photo primary
  // when approved; the claim route has no such flag (owner Q11).
  function uploadPathOf(opts, primary) {
    if (opts.uploadPath) return opts.uploadPath + (primary ? '?primary=1' : '');
    return '/antenna-claims/requests/' + encodeURIComponent(opts.requestId) + '/photo';
  }

  // mountUploader puts the owner's photo upload into host for claim
  // opts.requestId, or for opts.uploadPath with opts.owner (#1145).
  // opts.request is the page's API call (admin-key.js request),
  // opts.createStatusPoller the claim page's poller. #1304 M3: several
  // photos at once; opts.caps (photoCaps) and opts.pendingNow() (the
  // node's photos waiting for review: a number, a promise of one while the
  // page reads them, or null when the page does not know) bound the
  // queue; opts.onStored() runs when the site has stored one.
  var uploaderSeq = 0;
  function mountUploader(host, opts) {
    var caps = opts.caps || photoCaps(null);
    var owner = !!opts.owner;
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
    wrap.appendChild(el('p', 'ac-hint', 'Add photos of the mast, the antenna or the view. You can choose several at once; ' +
      'up to ' + caps.maxPendingPerNode + ' can wait for review per node. ' +
      'An administrator of this site reviews each photo on its own before it is shown.'));
    wrap.appendChild(el('p', 'ac-hint ac-photo-rules', 'Leave out people, house numbers, number plates and screens. ' +
      'The photo is made smaller in your browser, and its location data is removed before it is sent.'));
    var input = el('input', 'ac-photo-file');
    input.type = 'file';
    input.accept = ACCEPT;
    input.multiple = true;
    input.hidden = true;
    input.setAttribute('data-testid', 'ac-photo-file');
    input.setAttribute('aria-hidden', 'true');
    input.tabIndex = -1;
    wrap.appendChild(input);
    var queue = el('ul', 'ac-photo-queue');
    queue.setAttribute('data-testid', 'ac-photo-queue');
    wrap.appendChild(queue);
    var capLine = el('p', 'ac-hint ac-photo-cap');
    capLine.setAttribute('data-testid', 'ac-photo-cap');
    capLine.hidden = true;
    wrap.appendChild(capLine);
    var row = el('div', 'ac-row ac-photo-actions');
    var choose = button('Choose photos', 'btn btn-secondary ac-photo-choose', 'ac-photo-choose');
    var send = button('Upload photo', 'btn btn-primary ac-photo-send', 'ac-photo-send');
    send.hidden = true;
    row.appendChild(choose);
    row.appendChild(send);
    wrap.appendChild(row);
    var status = el('div', 'ac-status ac-photo-status');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.setAttribute('data-testid', 'ac-photo-status');
    wrap.appendChild(status);
    host.appendChild(wrap);

    // items: the chosen photos, each { file, li, img, size, bar, line,
    // check, ready (the downscaled photo), state, text, kind, url, poller }.
    var items = [];
    var sent = 0;        // photos this uploader stored (the claim route's own count)
    var running = false; // a queue is on its way
    var xhr = null;      // the request on its way
    var retryTimer = null;
    var waitTimer = null; // the cap's wait for the page's count (#1354 N2)
    var alive = true;
    function isAlive() { return alive && wrap.isConnected; }

    function setItem(it, state, info) {
      it.state = state;
      it.text = info ? info.text : '';
      it.kind = info ? info.kind : 'info';
      if (it.line) { it.line.textContent = it.text; it.line.setAttribute('data-kind', it.kind); }
      if (it.li) it.li.setAttribute('data-state', state);
      sync();
    }
    function sendable() { return items.filter(function (it) { return it.state === 'ready' || it.state === 'failed' || it.state === 'skipped'; }); }
    function sync() {
      var n = sendable().length;
      send.hidden = !n || running;
      send.disabled = running;
      send.textContent = sendLabel(n);
      choose.disabled = running;
      setStatus(status, queueSummary(items));
    }
    function dropItems() {
      items.forEach(function (it) {
        if (it.poller) it.poller.cancel();
        if (it.url) root.URL.revokeObjectURL(it.url);
      });
      items = [];
      queue.textContent = '';
    }
    function setBar(it, pct) {
      it.bar.hidden = false;
      if (pct == null) it.bar.removeAttribute('value');
      else it.bar.value = pct;
    }

    function addItem(file, i) {
      var it = { file: file, ready: null, state: 'preparing', text: '', kind: 'info', url: null, poller: null, index: i };
      var li = el('li', 'ac-photo-qitem');
      li.setAttribute('data-testid', 'ac-photo-item');
      var fig = el('figure', 'ac-photo-preview-wrap');
      fig.hidden = true;
      var img = el('img', 'ac-photo-preview');
      img.alt = 'Photo ' + (i + 1) + ' to upload';
      img.setAttribute('data-testid', 'ac-photo-preview');
      var size = el('figcaption', 'ac-photo-size');
      size.setAttribute('data-testid', 'ac-photo-size');
      fig.appendChild(img);
      fig.appendChild(size);
      li.appendChild(fig);
      var bar = el('progress', 'ac-photo-progress');
      bar.max = 100;
      bar.value = 0;
      bar.hidden = true;
      bar.setAttribute('data-testid', 'ac-photo-progress');
      bar.setAttribute('aria-label', 'Upload of photo ' + (i + 1));
      li.appendChild(bar);
      if (owner) {
        var lab = el('label', 'ac-photo-check ac-photo-primary');
        var check = el('input');
        check.type = 'checkbox';
        check.setAttribute('data-testid', 'ac-photo-primary');
        lab.appendChild(check);
        lab.appendChild(el('span', null, 'Make primary when approved'));
        lab.hidden = true;
        li.appendChild(lab);
        it.check = check;
        it.checkLabel = lab;
        check.addEventListener('change', function () {
          var flags = primaryFlags(items.map(function (x) { return !!(x.check && x.check.checked); }), items.indexOf(it), check.checked);
          items.forEach(function (x, k) { if (x.check) x.check.checked = flags[k]; });
        });
      }
      var line = el('p', 'ac-photo-item-status');
      line.setAttribute('data-testid', 'ac-photo-item-status');
      line.setAttribute('data-kind', 'info');
      li.appendChild(line);
      queue.appendChild(li);
      it.li = li; it.img = img; it.fig = fig; it.size = size; it.bar = bar; it.line = line;
      items.push(it);
      return it;
    }

    function prepare(it) {
      var why = fileRefusal(it.file);
      if (why) { setItem(it, 'unreadable', { text: why + ' Use a JPEG or PNG photo.', kind: 'error' }); return Promise.resolve(); }
      setItem(it, 'preparing', { text: 'Preparing the photo…', kind: 'info' });
      return downscale(it.file, MAX_EDGE).then(function (r) {
        if (!isAlive()) return;
        it.ready = r;
        it.url = root.URL.createObjectURL(r.blob);
        it.img.src = it.url;
        it.fig.hidden = false;
        it.size.textContent = sizeText(r);
        if (it.checkLabel) it.checkLabel.hidden = false;
        setItem(it, 'ready', { text: 'Ready to upload.', kind: 'info' });
      }, function (err) {
        if (!isAlive()) return;
        setItem(it, 'unreadable', { text: err && err.unreadable ? err.message : 'The photo could not be prepared.', kind: 'error' });
      });
    }

    function pollStored(it, photoId) {
      var stored = false;
      it.poller = opts.createStatusPoller({
        fetchStatus: function (id) { return opts.request('GET', '/antenna-claims/photos/' + encodeURIComponent(id)); },
        isAlive: isAlive,
        keepGoing: keepPolling,
        onUpdate: function (st) {
          var s = st && st.status;
          setItem(it, s === 'queued' || s === 'pending' || s === 'approved' || s === 'error' || s === 'gone' ? s : it.state, photoStatusInfo(st));
          if (!stored && (s === 'pending' || s === 'approved')) {
            stored = true;
            if (opts.onStored) opts.onStored(photoId);
          }
        },
        onGiveUp: function () { setItem(it, it.state, { text: 'Still waiting for review. Look at this page again later.', kind: 'info' }); }
      });
      it.poller.start(photoId);
    }

    choose.addEventListener('click', function () { input.click(); });
    var choice = 0; // the newest choice of files; an older one is dropped
    input.addEventListener('change', function () {
      var files = input.files ? Array.prototype.slice.call(input.files) : [];
      input.value = '';
      if (!files.length || running) return;
      var mine = ++choice;
      // #1304 M3 review F5: the page's count may still be on its way (the
      // strip's first read); the files are queued once it is known.
      var known = opts.pendingNow ? opts.pendingNow() : null;
      if (known && typeof known.then === 'function') {
        choose.disabled = true;
        setStatus(status, { text: 'Checking how many photos already wait for review…', kind: 'info' });
        // #1354 N2: a read that never answers must not keep "Choose" off;
        // after PENDING_WAIT_MS the count is unknown (null).
        known = Promise.race([known, new Promise(function (resolve) {
          if (waitTimer) clearTimeout(waitTimer);
          waitTimer = setTimeout(function () { waitTimer = null; resolve(null); }, PENDING_WAIT_MS);
        })]);
      }
      Promise.resolve(known).then(function (n) {
        if (mine !== choice || !isAlive()) return;
        if (waitTimer) { clearTimeout(waitTimer); waitTimer = null; }
        if (running) {
          // #1354 N3: "Upload" was tapped for the earlier photos during the
          // wait; this choice is not queued over them, and the owner is told.
          capLine.textContent = notAddedText(files.length);
          capLine.hidden = false;
          return;
        }
        choose.disabled = false;
        queueFiles(files, waitingNow(n));
      });
    });
    // waitingNow is the node's photos waiting for review, for the cap: the
    // page's count n (the photos the site has stored) plus this uploader's
    // photos sent but not stored yet; without a count, what this uploader
    // sent.
    function waitingNow(n) {
      if (typeof n !== 'number' || !isFinite(n) || n < 0) return sent;
      return n + items.filter(function (it) { return it.state === 'queued'; }).length;
    }
    function queueFiles(files, waiting) {
      dropItems();
      var left = caps.maxPendingPerNode - waiting;
      var plan = queuePlan(files, left);
      var why = capText(plan.take.length, plan.leftOut, caps.maxPendingPerNode);
      capLine.textContent = why;
      capLine.hidden = !why;
      plan.take.forEach(addItem);
      sync();
      if (!plan.take.length) { setStatus(status, { text: why, kind: 'error' }); return; }
      // One photo is prepared at a time too: a 16 MP decode each.
      plan.take.reduce(function (p, it, k) { return p.then(function () { return isAlive() ? prepare(items[k]) : null; }); }, Promise.resolve());
    }
    send.addEventListener('click', function () {
      var batch = sendable();
      if (!batch.length || running) return;
      running = true;
      batch.forEach(function (it) { setItem(it, 'ready', { text: 'Waiting to upload…', kind: 'info' }); });
      runQueue(batch, function (it) {
        setBar(it, 0);
        return sendPhoto(uploadPathOf(opts, !!(it.check && it.check.checked)), it.ready.blob,
          function (pct) { setBar(it, pct); }, function (x) { xhr = x; });
      }, function (ms) {
        return new Promise(function (resolve) { retryTimer = setTimeout(function () { retryTimer = null; resolve(); }, ms); });
      }, {
        start: function (it) { setItem(it, 'uploading', { text: 'Uploading…', kind: 'info' }); },
        done: function (it, res) {
          xhr = null;
          setBar(it, 100);
          if (!res || !PHOTO_ID_RE.test(res.photoId)) { setItem(it, 'failed', { text: 'The server sent an unexpected answer.', kind: 'error' }); return; }
          sent++;
          if (it.check) it.check.disabled = true;
          setItem(it, 'queued', photoStatusInfo({ status: 'queued' }));
          pollStored(it, res.photoId);
        },
        pause: function (it, ms) {
          xhr = null;
          setItem(it, 'paused', { text: 'The site is busy. Trying again in ' + Math.ceil(ms / 1000) + ' s…', kind: 'info' });
        },
        fail: function (it, err) {
          xhr = null;
          it.bar.hidden = true;
          setItem(it, 'failed', { text: uploadErrorText(err, owner), kind: 'error' });
        },
        skip: function (it) { setItem(it, 'skipped', { text: 'Not sent: the upload stopped before this photo.', kind: 'error' }); }
      }, isAlive).then(function () {
        running = false;
        if (!isAlive()) return;
        choose.textContent = 'Add another photo';
        sync();
      });
    });
    return {
      el: wrap,
      destroy: function () {
        alive = false;
        if (retryTimer) clearTimeout(retryTimer);
        if (waitTimer) clearTimeout(waitTimer);
        if (xhr) xhr.abort();
        dropItems();
      }
    };
  }

  // photoCaption is a gallery photo's line: who confirmed it, and when.
  function photoCaption(p) {
    return 'Confirmed by the owner' + (p && p.approvedAt ? ', ' + fmtDate(p.approvedAt) : '');
  }

  // renderPhotos is the node page's thumbnails of the approved photos: each
  // a lazy image with its size set (no jump), linked to the full image, so
  // a page asks one thumbnail per photo and the full image only on a tap.
  // #1304 M3: the tap opens the lightbox (station-photo-lightbox.js) at
  // that photo; a click for a new tab still follows the link.
  function renderPhotos(pubkey, photos) {
    var box = el('div', 'ac-photos');
    box.setAttribute('data-testid', 'ac-photos');
    var shown = photos.filter(function (p) { return !!photoUrl(pubkey, p.id, 'thumb'); });
    shown.forEach(function (p, i) {
      var fig = el('figure', 'ac-photo-fig');
      var a = el('a', 'ac-photo');
      a.href = photoUrl(pubkey, p.id);
      a.target = '_blank';
      a.rel = 'noopener';
      a.setAttribute('aria-label', 'Installation photo ' + (i + 1) + ' of ' + shown.length + ', full size');
      a.addEventListener('click', function (e) {
        var LB = root.MCPhotoLightbox;
        if (!LB || e.button > 0 || e.ctrlKey || e.metaKey || e.shiftKey) return;
        e.preventDefault();
        LB.open({ pubkey: pubkey, photos: shown, index: i, opener: a, fullUrl: photoUrl, caption: photoCaption });
      });
      var img = el('img');
      img.loading = 'lazy';
      img.decoding = 'async';
      img.width = p.width;
      img.height = p.height;
      img.alt = 'Installation photo';
      img.src = photoUrl(pubkey, p.id, 'thumb');
      a.appendChild(img);
      fig.appendChild(a);
      fig.appendChild(el('figcaption', 'ac-photo-caption', photoCaption(p)));
      box.appendChild(fig);
    });
    return shown.length ? box : null;
  }

  // openPhotoLink (#1304 M3) opens the lightbox at the photo the deep link
  // #/nodes/{pk}?photo={id} names, when it is one of photos (the node's
  // shown, approved photos). True when it opened.
  function openPhotoLink(pubkey, photos, hash) {
    var LB = root.MCPhotoLightbox;
    return !!LB && LB.openFromHash(pubkey, photos, hash, photoUrl, photoCaption);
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
    link.setAttribute('aria-label', 'Show the photo full size');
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
    if (p.primary) main.appendChild(el('span', 'ac-chip ac-photo-primary-chip', 'Primary'));
    if (deps.evictId && deps.evictId === p.id) {
      li.setAttribute('data-evict', 'next');
      main.appendChild(el('span', 'ac-flag', 'The next approval for this node replaces this photo.'));
    }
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
    if (check) check.addEventListener('change', function () {
      syncApprove();
      if (deps.onCheck) deps.onCheck(p, !!check.checked);
    });
    syncApprove();
    li.appendChild(actions);
    var status = el('div', 'ac-status ac-item-status');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    li.appendChild(status);

    // The thumbnail is fetched once the row is near the screen: one request
    // per photo, and none for rows nobody scrolls to (#1304 M3: the
    // thumbnail, about a quarter of the bytes). The first tap on it fetches
    // the full image into the row; the link then opens that.
    var asked = false, full = false;
    function show(size, onFail) {
      return deps.loadImage(p.id, size).then(function (blob) {
        // The list went while the image was on its way (Lock, a filter
        // switch): no object URL for a row nobody sees.
        if (!li.isConnected) return;
        var url = root.URL.createObjectURL(blob);
        deps.track(function () { root.URL.revokeObjectURL(url); });
        img.src = url;
        link.href = url;
        link.setAttribute('data-size', size);
        if (loadLine.parentNode) loadLine.remove();
      }, onFail);
    }
    function load() {
      if (asked) return;
      asked = true;
      show('thumb', function () {
        loadLine.textContent = 'The photo could not be loaded.';
        loadLine.setAttribute('data-kind', 'error');
      });
    }
    link.addEventListener('click', function (e) {
      if (full) return;
      e.preventDefault();
      if (!link.getAttribute('data-size')) return;
      full = true;
      link.setAttribute('aria-label', 'Open the photo full size in a new tab');
      show('full', function () { full = false; });
    });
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

  // ── The admin queue by node (#1304 M3) ────────────────────────────────
  // groupByNode groups the admin list by node in one Map pass, in the order
  // the list first names each node (the newest photo first): per node its
  // photos, the pending ones first in upload order, then the approved ones
  // in the owner's order, and the counts.
  function groupByNode(photos) {
    var byPk = new Map(), out = [];
    (Array.isArray(photos) ? photos : []).forEach(function (p) {
      if (!p || typeof p !== 'object') return;
      var pk = String(p.pubkey || '');
      var g = byPk.get(pk);
      if (!g) {
        g = { pubkey: pk, name: p.name || '', role: p.role || '', photos: [], pending: 0, approved: 0, servablePending: 0 };
        byPk.set(pk, g);
        out.push(g);
      }
      g.photos.push(p);
      if (p.status === 'pending') { g.pending++; if (p.servable) g.servablePending++; } else if (p.status === 'approved') g.approved++;
    });
    out.forEach(function (g) {
      if (g.photos.length > 1) g.photos.sort(function (a, b) {
        var pa = a.status === 'pending', pb = b.status === 'pending';
        if (pa !== pb) return pa ? -1 : 1;
        return pa ? (a.createdAt || 0) - (b.createdAt || 0) : (a.primary ? -1 : b.primary ? 1 : (a.position || 0) - (b.position || 0));
      });
    });
    return out;
  }

  // nodeApproveState is "Approve all for this node" for group g with the
  // checklist ticks checked ({photoId: true}): shown while a photo waits;
  // enabled once one of them has its claim approved and every such photo is
  // ticked (the same gate as a photo's own Approve). why: what is missing.
  function nodeApproveState(g, checked) {
    if (!g || !g.pending) return { show: false, enabled: false, why: '' };
    if (!g.servablePending) return { show: true, enabled: false, why: approveBlocked({ servable: false }, true) };
    var all = g.photos.every(function (p) { return p.status !== 'pending' || !p.servable || (checked && checked[p.id] === true); });
    return all ? { show: true, enabled: true, why: '' } : { show: true, enabled: false, why: 'Go through the checklist for every photo first.' };
  }

  // nodeApproveIds is what "Approve all for this node" sends for group g
  // (#1304 M3 review F1): the ids of the pending photos on the screen whose
  // claim could be shown and whose checklist is ticked, in upload order.
  // The ingestor approves only these, so a photo uploaded after the list
  // was drawn, or one that was blocked when it was drawn, stays pending.
  function nodeApproveIds(g, checked) {
    if (!g || !Array.isArray(g.photos)) return [];
    return g.photos.filter(function (p) {
      return p.status === 'pending' && p.servable && checked && checked[p.id] === true;
    }).map(function (p) { return p.id; });
  }

  // evictCandidate is the photo the next approval of group g replaces at
  // the cap (owner Q3: the oldest approved one, never the primary), or ''
  // while there is room or nothing waits.
  function evictCandidate(g, maxApproved) {
    if (!g || !g.pending || g.approved < maxApproved) return '';
    var best = null;
    g.photos.forEach(function (p) {
      if (p.status !== 'approved' || p.primary) return;
      if (!best || (p.reviewedAt || 0) < (best.reviewedAt || 0)) best = p;
    });
    return best ? best.id : '';
  }

  // evictionNote is the group's line at the cap, or ''.
  function evictionNote(g, maxApproved) {
    if (!evictCandidate(g, maxApproved)) return '';
    return 'This node has ' + g.approved + ' of ' + plural(maxApproved, 'photo', 'photos') + ': each approval replaces the oldest ' +
      'approved photo (marked below), never the primary.';
  }

  // renderAdminGroup is one node of the admin's Photos view: the node, its
  // rows (renderAdminRow with deps) and "Approve all for this node". deps
  // adds onDecideNode(g, li, ids) (ids: nodeApproveIds) and maxApproved
  // (photoCaps).
  function renderAdminGroup(g, deps) {
    var li = el('li', 'ac-photo-group');
    li.setAttribute('data-testid', 'ac-photo-group');
    li.setAttribute('data-pubkey', g.pubkey);
    var head = el('div', 'ac-photo-group-head');
    var href = deps.nodeHref(g.pubkey);
    var name = el(href ? 'a' : 'span', 'ac-photo-group-name', g.name || g.pubkey.slice(0, 12) || '(unknown node)');
    if (href) name.setAttribute('href', href);
    head.appendChild(name);
    head.appendChild(el('span', 'ac-item-meta mono', g.pubkey.slice(0, 8) + (g.role ? ' · ' + g.role : '')));
    head.appendChild(el('span', 'ac-item-meta', plural(g.pending, 'photo waits', 'photos wait') + ' · ' + g.approved + ' approved'));
    li.appendChild(head);
    var note = el('p', 'ac-photo-group-note', evictionNote(g, deps.maxApproved));
    note.setAttribute('data-testid', 'ac-photo-group-note');
    note.hidden = !note.textContent;
    li.appendChild(note);
    var checked = {};
    var all = button('Approve all for this node', 'btn btn-primary ac-photo-approve-node', 'ac-photo-approve-node');
    function sync() {
      var st = nodeApproveState(g, checked);
      all.hidden = !st.show;
      all.disabled = !st.enabled;
      all.title = st.why;
    }
    var rowDeps = {};
    for (var k in deps) rowDeps[k] = deps[k];
    rowDeps.evictId = evictCandidate(g, deps.maxApproved);
    rowDeps.onCheck = function (p, on) { checked[p.id] = on; sync(); };
    var rows = el('ul', 'ac-list ac-photo-group-list');
    g.photos.forEach(function (p) { rows.appendChild(renderAdminRow(p, rowDeps)); });
    li.appendChild(rows);
    var foot = el('div', 'ac-photo-group-foot');
    all.setAttribute('aria-label', 'Approve every checked photo of ' + (g.name || 'the node'));
    all.addEventListener('click', function () {
      if (all.disabled) return;
      var ids = nodeApproveIds(g, checked);
      if (ids.length) deps.onDecideNode(g, li, ids);
    });
    foot.appendChild(all);
    li.appendChild(foot);
    sync();
    return li;
  }

  root.MCStationPhotos = {
    MAX_EDGE: MAX_EDGE,
    UPLOAD_TIMEOUT_MS: UPLOAD_TIMEOUT_MS,
    PENDING_WAIT_MS: PENDING_WAIT_MS,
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
    photoCaps: photoCaps,
    fileRefusal: fileRefusal,
    queuePlan: queuePlan,
    capText: capText,
    progressPercent: progressPercent,
    retryAfterMs: retryAfterMs,
    runQueue: runQueue,
    sendPhoto: sendPhoto,
    primaryFlags: primaryFlags,
    sendLabel: sendLabel,
    notAddedText: notAddedText,
    queueSummary: queueSummary,
    photoStatusInfo: photoStatusInfo,
    keepPolling: keepPolling,
    photoDecisions: photoDecisions,
    approveBlocked: approveBlocked,
    downscale: downscale,
    mountUploader: mountUploader,
    renderPhotos: renderPhotos,
    openPhotoLink: openPhotoLink,
    renderChecklist: renderChecklist,
    renderAdminRow: renderAdminRow,
    groupByNode: groupByNode,
    nodeApproveState: nodeApproveState,
    nodeApproveIds: nodeApproveIds,
    evictCandidate: evictCandidate,
    evictionNote: evictionNote,
    renderAdminGroup: renderAdminGroup
  };
})(typeof window !== 'undefined' ? window : this);
