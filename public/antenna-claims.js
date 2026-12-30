/* #789 M2b — owner antenna-height claims: the owner flow on the node page
 * and the administrator's queue (Tools → Antenna Height Claims).
 *
 * Server contract (cmd/server/antenna_claims.go, #789 M2a and M3):
 *   GET  /api/antenna-claims/config                → {enabled, detailsEnabled, autoApproveDetails, photosEnabled,
 *        maxPendingPerNode, maxApprovedPerNode (#1304 M3), pollInitialMs, pollBackoff, pollMaxMs, pollMaxAttempts,
 *        adminDefaultFilter}   (antennaClaims.* in config.json)
 *   GET  /api/nodes/{pubkey}/antenna               → {antennaM, antennaSource, assumed, estimatePending}
 *   GET  /api/nodes/{pubkey}/station (#898)        → {details: {antennaType, gainDbi, power,
 *        installation, installationNote, contactPublic} | null, approvedAt, stale, photos}   (never contactAdmin)
 *   POST /api/nodes/{pubkey}/antenna-claims: one combined claim (#898) with a
 *        height part ({heightM} | {clear:true}) and/or a details part
 *        ({details:{…, contactAdmin}} | {clearDetails:true}); photo:"keep" with details moves the
 *        node's photos to the new claim (#1017 M5)
 *        → 202 {requestId, code, expiresAt, nameBudgetBytes, suggestedName}
 *          403 closed · 404 hidden/unknown/no position · 429/503 Retry-After
 *   GET  /api/antenna-claims/requests/{id}         → {status, expiresAt, error}
 *   GET  /api/admin/antenna-claims[?status=]       → {claims, enabled, autoApprove, autoApproveDetails}  (X-API-Key)
 *        each claim: heightOp/detailsOp (set|clear, absent when not carried),
 *        details, heightInForce/detailsInForce, contactAdmin (proven/approved only)
 *   POST /api/admin/antenna-claims/{id}/approve|reject|revoke → 202 {requestId}
 *        or 409 (wrong status, or a newer approved claim for the node)    (X-API-Key)
 *
 * #1306 M4: a viewer who does not own the node claims it through the
 * "Claim this node" stepper (renderStepper): the antenna height, Get code,
 * then the code in the name. Signed in, the code is the account link code
 * (AccountStation.issueLink, POST /api/account/links, accounts_links.go)
 * and the height is saved through the new link once it reads linked;
 * otherwise it is the anonymous claim above, with the height only where the
 * site has accounts and the station details too where it has none.
 *
 * The owner proves control of the node by putting the code into the node's
 * advert name and sending an advert; the ingestor matches it. The code is
 * not a secret (the advert signature does the security work), so it is kept
 * in sessionStorage per request id to survive a reload of the tab, with the
 * claim's parts and height only: no station detail and no contact is ever
 * stored in the browser or put in the URL. The admin key lives only in this
 * module's memory until "Lock" or a page reload.
 *
 * Every string from the server or the node reaches the page through
 * textContent or a non-URL attribute; there is no HTML built from data.
 *
 * Station photos (#1017 M6, station-photos.js): the upload in the claim view
 * once the claim is proven, the thumbnails in the Station block, and the
 * Photos view of the admin queue (#/tools/antenna-claims?filter=photos).
 *
 * Pure helpers (parseHeight, parseGain, checkContact, buildClaimBody,
 * stationView, adminParts, checkName, statusInfo, pollDelay,
 * createStatusPoller, parseFilter, …) have no DOM or network access so
 * test-antenna-claims.js can run them in Node.
 */
(function (root) {
  'use strict';

  // Firmware: an advert with a position leaves 23 bytes for the name
  // (MAX_ADVERT_DATA_SIZE 32 − flags − lat/lon). The 202 answer repeats it.
  var NAME_BUDGET = 23;
  var CODE_RE = /^[0-9A-HJKMNP-TV-Z]{6}$/;
  var ID_RE = /^[0-9a-f]{16,64}$/;
  var PUBKEY_RE = /^[0-9a-f]{64}$/;
  // The firmware's CLI `set name` refuses these (AdvertDataParser::isValidName).
  var CLI_BAD_RE = /[\[\]\\:,?*]/;
  var CLAIM_ROLES = { repeater: true, room: true };

  function maxHeight() {
    var m = root.MCAntennaHeight && root.MCAntennaHeight.MAX_M;
    return typeof m === 'number' ? m : 100;
  }

  function utf8Length(s) {
    try { return encodeURIComponent(s).replace(/%[0-9A-F]{2}/gi, 'x').length; } catch (e) { return Infinity; }
  }

  // parseHeight reads the owner's height: 0–100 m on the 0.1 m grid the
  // server accepts. A finer value is refused, not rounded: the owner must
  // see the number that will be stored. A decimal comma is accepted.
  function parseHeight(raw) {
    var s = String(raw == null ? '' : raw).trim().replace(',', '.');
    if (!s) return { error: 'Enter the antenna height in metres.' };
    if (!/^[0-9]{1,3}(\.[0-9]+)?$/.test(s)) return { error: 'Enter a number of metres, like 18.5.' };
    if (/\.[0-9]{2,}$/.test(s) && !/\.[0-9]0+$/.test(s)) return { error: 'Use steps of 0.1 m, like 18.5.' };
    var n = Math.round(Number(s) * 10) / 10;
    if (!(n >= 0) || n > maxHeight()) return { error: 'The height must be between 0 and ' + maxHeight() + ' m.' };
    return { heightM: n };
  }

  // ── Station details (#898) ─────────────────────────────────────────────
  // The values and labels the server accepts (antennaclaim/details.go).
  // POWER is in the server's canonical order.
  var ANTENNA_TYPES = [['omni', 'Omni'], ['yagi', 'Yagi'], ['panel', 'Panel'], ['other', 'Other']];
  // INSTALLATION_GROUPS is the form's grouped list (#1150), in the order of
  // antennaclaim.Installations; cmd/server/installations_sync_1150_test.go
  // parses it, so keep one [value, label] pair per option.
  var INSTALLATION_GROUPS = [
    ['Outdoor on a building', [['roof', 'Roof'], ['chimney', 'Chimney'], ['wall', 'Wall / facade'], ['balcony', 'Balcony']]],
    ['Indoor', [['attic', 'Attic / under the roof'], ['window', 'Window'], ['indoor', 'Indoor']]],
    ['High places', [['mast', 'Mast'], ['tower', 'Tower / tall structure'], ['tree', 'Tree']]],
    ['Mobile', [['vehicle', 'Vehicle (car, boat)'], ['portable', 'Portable']]],
    ['Other', [['other', 'Other']]]
  ];
  var INSTALLATIONS = [];
  INSTALLATION_GROUPS.forEach(function (g) { INSTALLATIONS = INSTALLATIONS.concat(g[1]); });
  var INST_OTHER = 'other';
  var POWER = [['mains', 'Mains'], ['solar', 'Solar'], ['battery', 'Battery']];
  var GAIN_MIN = -5, GAIN_MAX = 20, GAIN_REVIEW_MIN = 0, GAIN_REVIEW_MAX = 15;
  var CONTACT_MAX_RUNES = 32, CONTACT_MAX_BYTES = 64;

  function labelOf(list, v) {
    for (var i = 0; i < list.length; i++) if (list[i][0] === v) return list[i][1];
    return null;
  }

  // parseGain reads the optional antenna gain: −5 to 20 dBi on the 0.1 dBi
  // grid, refused (never rounded) like a height. Empty means "not given".
  function parseGain(raw) {
    var s = String(raw == null ? '' : raw).trim().replace(',', '.').replace(/^\u2212/, '-');
    if (!s) return { gainDbi: null };
    if (!/^-?[0-9]{1,2}(\.[0-9]+)?$/.test(s)) return { error: 'Enter the gain in dBi, like 6 or 2.5.' };
    if (/\.[0-9]{2,}$/.test(s) && !/\.[0-9]0+$/.test(s)) return { error: 'Use steps of 0.1 dBi, like 2.5.' };
    var n = Math.round(Number(s) * 10) / 10;
    if (n === 0) n = 0; // no −0 on the wire
    if (!(n >= GAIN_MIN && n <= GAIN_MAX)) return { error: 'The gain must be between ' + GAIN_MIN + ' and ' + GAIN_MAX + ' dBi.' };
    return { gainDbi: n };
  }

  function fmtGain(g) {
    return typeof g === 'number' && isFinite(g) ? g.toFixed(1) + ' dBi' : null;
  }

  // powerList turns the ticked power sources ({mains: true, …}) into the
  // server's canonical order; null when none is ticked.
  function powerList(ticked) {
    var out = [];
    for (var i = 0; i < POWER.length; i++) if (ticked && ticked[POWER[i][0]]) out.push(POWER[i][0]);
    return out.length ? out : null;
  }

  // A contact (public or admin) mirrors antennaclaim.ValidContact: 1–32
  // characters and at most 64 bytes of letters, marks, decimal digits,
  // single spaces and . _ - @ # + /. Everything else is refused, never
  // rewritten: control and format characters (bidi overrides, zero-width
  // joiners), ':' (so no links) and markup. Empty means "not given".
  var CONTACT_CHAR_RE = /^[\p{L}\p{M}\p{Nd}._\-@#+/ ]$/u;
  var CONTACT_RULE = 'Use up to 32 letters, digits, single spaces and . _ - @ # + / (no spaces at the ends).';
  // checkText is the shared allow-list check of the free-text fields
  // (antennaclaim validText): 1–32 characters, at most 64 bytes, each one
  // matching charRe, single spaces only and none at the ends.
  function checkText(raw, charRe, rule, tooLong) {
    var s = String(raw == null ? '' : raw);
    if (s === '') return { value: '' };
    var chars = Array.from(s);
    if (chars.length > CONTACT_MAX_RUNES || utf8Length(s) > CONTACT_MAX_BYTES) return { error: tooLong + ' ' + rule };
    if (s[0] === ' ' || s[s.length - 1] === ' ' || s.indexOf('  ') >= 0) return { error: rule };
    for (var i = 0; i < chars.length; i++) if (!charRe.test(chars[i])) return { error: rule };
    return { value: s };
  }
  function checkContact(raw) {
    return checkText(raw, CONTACT_CHAR_RE, CONTACT_RULE, 'The contact is too long.');
  }

  // ── Hardware (#1017) ───────────────────────────────────────────────────
  // A catalogue key (hardware.MaxKeyBytes, the claims table's shape CHECK)
  // and the free-text model under `other`, which mirrors
  // antennaclaim.ValidHardwareModel: the same bounds as a contact, with
  // . _ - + / ( ) as its punctuation.
  var HW_KEY_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
  var HW_KEY_MAX = 40;
  var HW_OTHER = 'other';
  var MODEL_CHAR_RE = /^[\p{L}\p{M}\p{Nd}._\-+/() ]$/u;
  var MODEL_RULE = 'Use up to 32 letters, digits, single spaces and . _ - + / ( ) (no spaces at the ends).';
  function checkHardwareModel(raw) {
    return checkText(raw, MODEL_CHAR_RE, MODEL_RULE, 'The model name is too long.');
  }
  // The note under installation Other (#1150) has the model name's rules
  // (antennaclaim.ValidInstallationNote).
  function checkInstallationNote(raw) {
    return checkText(raw, MODEL_CHAR_RE, MODEL_RULE, 'The note is too long.');
  }
  function validHardwareKey(k) {
    return typeof k === 'string' && k.length <= HW_KEY_MAX && HW_KEY_RE.test(k);
  }
  // hw is hardware.js (MCHardware) when the page has it.
  function hw() { return root.MCHardware || null; }
  // sp is station-photos.js (MCStationPhotos, #1017 M6) when the page has it.
  function sp() { return root.MCStationPhotos || null; }
  // photosOf is the approved photos a /station answer shows (none without
  // station-photos.js).
  function photosOf(r) {
    var P = sp();
    return P ? P.stationPhotos(r) : [];
  }
  // hardwareText is the label of a catalogue key, '' when the catalogue is
  // not there or does not know the key.
  function hardwareText(entries, key, model) {
    var H = hw();
    var e = H && H.find(entries, key);
    return e ? H.label(e, model) : '';
  }

  // buildClaimBody turns the owner's choices into the POST body. Each part
  // is 'keep' (nothing sent for it), 'set' or 'clear'; nothing is inferred
  // from an empty value (the clear trap of #898 §1.4). The details part is
  // one unit: a set sends every given field, both contacts included.
  //   choice = { height: {op, raw}, details: {op, antennaType, gainRaw,
  //              power: {mains, solar, battery}, installation,
  //              contactPublic, contactAdmin} }
  // → { body } or { error, field }. Never an empty body.
  function buildClaimBody(choice) {
    var h = (choice && choice.height) || { op: 'keep' };
    var d = (choice && choice.details) || { op: 'keep' };
    var body = {};
    if (h.op === 'set') {
      var ph = parseHeight(h.raw);
      if (ph.error) return { error: ph.error, field: 'height' };
      body.heightM = ph.heightM;
    } else if (h.op === 'clear') body.clear = true;
    if (d.op === 'set') {
      var det = {};
      if (labelOf(ANTENNA_TYPES, d.antennaType)) det.antennaType = d.antennaType;
      var g = parseGain(d.gainRaw);
      if (g.error) return { error: g.error, field: 'gain' };
      if (g.gainDbi !== null) det.gainDbi = g.gainDbi;
      var p = powerList(d.power);
      if (p) det.power = p;
      if (labelOf(INSTALLATIONS, d.installation)) det.installation = d.installation;
      // The note belongs to Other only: a hidden field is not sent (#1150).
      if (det.installation === INST_OTHER) {
        var note = checkInstallationNote(d.installationNote);
        if (note.error) return { error: 'Installation note: ' + note.error, field: 'installationNote' };
        if (note.value) det.installationNote = note.value;
      }
      var kept = d.kept;
      if (d.stationRaw) {
        var sf = parseStationFields(d.stationRaw);
        if (sf.error) return { error: sf.error, field: sf.field };
        kept = sf.values;
      }
      addKept(det, kept);
      if (d.hardware) {
        if (!validHardwareKey(d.hardware)) return { error: 'Choose the hardware from the list.', field: 'hardware' };
        det.hardware = d.hardware;
        // The model belongs to `other` only: a hidden field is not sent.
        if (d.hardware === HW_OTHER) {
          var hm = checkHardwareModel(d.hardwareModel);
          if (hm.error) return { error: 'Model name: ' + hm.error, field: 'hardwareModel' };
          if (hm.value) det.hardwareModel = hm.value;
        }
      }
      var cp = checkContact(d.contactPublic);
      if (cp.error) return { error: 'Public contact: ' + cp.error, field: 'contactPublic' };
      if (cp.value) det.contactPublic = cp.value;
      var ca = checkContact(d.contactAdmin);
      if (ca.error) return { error: 'Administrator contact: ' + ca.error, field: 'contactAdmin' };
      if (ca.value) det.contactAdmin = ca.value;
      if (!Object.keys(det).length) return { error: 'Fill in at least one station detail.', field: 'details' };
      body.details = det;
      // #1017 M5: a details set drops the node's photos unless it keeps them.
      if (d.keepPhotos === true) body.photo = 'keep';
    } else if (d.op === 'clear') body.clearDetails = true;
    if (!Object.keys(body).length) return { error: 'Choose what to change: the height, the station details or both.', field: 'mode' };
    return { body: body };
  }

  // ── The owner's Edit (#1306 M2) ─────────────────────────────────────────
  // Edit has no Keep/Set/Remove radios: the fields start from what is in
  // force, and Save sends the height only when it changed, with the full
  // details set (a details set replaces every value). Removing is the ⋯
  // menu's job (owner decision 2), so Edit never sends a clear.
  var EDIT_NOTHING = 'Nothing to save yet: fill in the antenna height or a station detail.';
  var EDIT_EMPTY_HEIGHT = 'Fill in the antenna height. To take it away, use ⋯ → Remove height.';
  var EDIT_EMPTY_DETAILS = 'Fill in at least one station detail. To take them away, use ⋯ → Remove details.';

  // editBefore is what Edit starts from, from the /station and /antenna
  // answers: {heightM, heightRaw, hadDetails}. The height is the owner's
  // only (an estimate, an operator height or a role default is the site's
  // and is not pre-filled); stale details are not in force.
  function editBefore(station, antenna) {
    var h = antenna && antenna.antennaSource === 'owner' && isNum(antenna.antennaM) ? Math.round(antenna.antennaM * 10) / 10 : null;
    var d = station && !station.stale && station.details;
    return { heightM: h, heightRaw: h == null ? '' : h.toFixed(1).replace(/\.0$/, ''), hadDetails: !!(d && typeof d === 'object') };
  }

  // editBody is the owner's Save: before is editBefore's, form = {heightRaw,
  // details: detailsFields().read(), or null where the site has no station
  // details} → { body } or { error, field }, through buildClaimBody (the
  // one body builder). The height goes only when it changed; an emptied
  // one, or details emptied while some are in force, point at the ⋯ menu.
  // No details in force and none filled in sends the height alone.
  function editBody(before, form) {
    before = before || {};
    form = form || {};
    var raw = String(form.heightRaw == null ? '' : form.heightRaw).trim();
    var height = { op: 'keep' };
    if (!raw) {
      if (before.heightM != null) return { error: EDIT_EMPTY_HEIGHT, field: 'height' };
    } else {
      var ph = parseHeight(raw);
      if (ph.error) return { error: ph.error, field: 'height' };
      if (ph.heightM !== before.heightM) height = { op: 'set', raw: raw };
    }
    var details = form.details ? Object.assign({}, form.details, { op: 'set' }) : { op: 'keep' };
    var built = buildClaimBody({ height: height, details: details });
    if (built.error && built.field === 'details') {
      if (before.hadDetails) return { error: EDIT_EMPTY_DETAILS, field: 'details' };
      built = buildClaimBody({ height: height, details: { op: 'keep' } });
    }
    if (built.error && built.field === 'mode') return { error: EDIT_NOTHING, field: 'height' };
    return built;
  }

  // ── The "Claim this node" stepper's step 1 (#1306 M4) ───────────────────
  // stepOneBody is step 1's claim body, through buildClaimBody (the one body
  // builder). form = {heightRaw, details: detailsFields().read() or absent,
  // detailsTouched}. Without the details fields (decision 7: height only,
  // the details come later through Edit) the height is required and the
  // body is {heightM}. With them (accounts off, open question C) the height
  // and the details are each optional: details go only when the claimant
  // touched one of their fields, since the fields start from the details in
  // force and a details set replaces them all (and waits for review
  // again); details touched and then emptied are not sent.
  var STEP_ONE_NOTHING = 'Fill in the antenna height, a station detail or both.';
  function stepOneBody(form, withDetails) {
    form = form || {};
    var raw = String(form.heightRaw == null ? '' : form.heightRaw).trim();
    if (!withDetails) return buildClaimBody({ height: { op: 'set', raw: raw } });
    var height = raw ? { op: 'set', raw: raw } : { op: 'keep' };
    var details = form.detailsTouched && form.details ? Object.assign({}, form.details, { op: 'set' }) : { op: 'keep' };
    var built = buildClaimBody({ height: height, details: details });
    if (built.error && built.field === 'details') built = buildClaimBody({ height: height, details: { op: 'keep' } });
    if (built.error && built.field === 'mode') return { error: STEP_ONE_NOTHING, field: 'height' };
    return built;
  }

  // stepSummary is step 2's line: what Get code will do. via is the route
  // (StationCard.claimRoute): 'link' links the node to the viewer's
  // account, 'code' is the anonymous claim.
  function stepSummary(body, via) {
    if (via === 'link') {
      return body && body.heightM != null
        ? 'Linking this node to your account and setting its antenna height to ' + fmtHeight(body.heightM) + '.'
        : 'Linking this node to your account.';
    }
    return describeClaim(partsOf(body), body && body.heightM);
  }

  // EDIT_LATER is the line after the proof: the station details and a
  // photo come through Edit (decision 7; the completeness meter reminds
  // the owner). CODE_EDIT_LATER is its form for the anonymous claim, whose
  // claimant still has to sign in and link the node.
  var EDIT_LATER = 'Add the station details and a photo from Edit.';
  var CODE_EDIT_LATER = 'Add the station details and a photo from Edit once you manage this node.';
  // ACCOUNT_NOT_READ ends the linked line when the account read again does
  // not show the new link (finishLink).
  var ACCOUNT_NOT_READ = 'This page could not read your account again: reload it to manage the node from Edit.';

  // linkStatus is the account link code's poll (GET /api/account/links/
  // requests/{id}) for this node in the claim's words: {text, kind, done,
  // linked}. 'gone' is the poller's 404, 'signedout' the 401 of a session
  // that ended (AccountStation.linkRequest).
  function linkStatus(st, pubkey) {
    var s = st && st.status;
    function out(text, kind, done, linked) { return { text: text, kind: kind, done: done, linked: !!linked }; }
    if (s === 'signedout') return out('You are signed out. Sign in on the Account page, then open this link again to follow the claim.', 'warn', true);
    if (s === 'gone' || s === 'expired') { var g = statusInfo({ status: s }); return out(g.text, g.kind, true); }
    if (s === 'error') return out(st.error ? String(st.error) : 'The code could not be registered.', 'error', true);
    if (s === 'pending') {
      var pk = String(pubkey || '').toLowerCase(), node = null;
      (Array.isArray(st.nodes) ? st.nodes : []).forEach(function (x) { if (x && String(x.pubkey || '').toLowerCase() === pk) node = x; });
      var ns = node && node.status;
      if (ns === 'linked') return out('Proven: the node sent the code. It is linked to your account.', 'success', true, true);
      if (ns === 'expired') return linkStatus({ status: 'expired' }, pubkey);
      if (ns === 'refused') {
        return out(node.refusal === 'rate' ? 'Refused: too many new owners for this node today. Try again tomorrow.'
          : 'Refused: the node has the maximum number of owners.', 'error', true);
      }
      return out(statusInfo({ status: 'pending' }).text, 'info', false);
    }
    return out(statusInfo({ status: 'queued' }).text, 'info', false);
  }

  // linkedText is the owner's line once the link is proven and the height
  // went through the link (out = {saved, review, error}, or null when no
  // height was kept, e.g. the tab that asked for the code was closed):
  // what happened, the Edit line and the node's name back.
  function linkedText(info, out) {
    info = info || {};
    var base = 'Linked: you manage this node now';
    var r;
    if (info.heightM == null || !out) r = { text: base + '. Add the antenna height, the station details and a photo from Edit.', kind: 'success' };
    else if (!out.saved) {
      var why = String(out.error || '').replace(/\.$/, '');
      r = { text: base + ', but the antenna height was not saved' + (why ? ' (' + why + ')' : '') + '. Add it, the station details and a photo from Edit.', kind: 'warn' };
    } else if (out.review) r = { text: base + '. Your antenna height waits for the administrator. ' + EDIT_LATER, kind: 'info' };
    else r = { text: base + ', and your antenna height is saved. ' + EDIT_LATER, kind: 'success' };
    r.text += ' Give the node its usual name back' + (info.originalName ? ' (set name ' + info.originalName + ')' : '') + ' and send an advert again.';
    return r;
  }

  // partsOf reads which parts a claim carries from a POST body, a stored
  // claim or an admin row: '' (not carried), 'set' or 'clear'. A stored
  // claim from before #898 has {clear} for its one height part.
  function partsOf(x) {
    x = x || {};
    if (x.parts) return { height: x.parts.height || '', details: x.parts.details || '' };
    if ('heightOp' in x || 'detailsOp' in x) return { height: x.heightOp || '', details: x.detailsOp || '' };
    return {
      height: x.heightM != null ? 'set' : x.clear ? 'clear' : '',
      details: x.details ? 'set' : x.clearDetails ? 'clear' : ''
    };
  }

  // describeClaim is the owner's line for what a claim does.
  function describeClaim(parts, heightM) {
    var bits = [];
    if (parts.height === 'set') bits.push('setting the antenna height to ' + fmtHeight(heightM));
    if (parts.height === 'clear') bits.push('removing the owner antenna height');
    if (parts.details === 'set') bits.push('replacing the station details');
    if (parts.details === 'clear') bits.push('removing the station details');
    if (!bits.length) return '';
    var s = bits.join(' and ');
    return s.charAt(0).toUpperCase() + s.slice(1) + ' of this node.';
  }

  // detailValues lists a StationDetails' public values in display order:
  // [label, text] pairs, unknown enum values left out. full (the public
  // Station block, #1017) adds the M3 radio, direction and power values;
  // the admin row lists those through keptValues instead.
  function detailValues(d, full) {
    var out = [];
    if (!d) return out;
    var t = labelOf(ANTENNA_TYPES, d.antennaType);
    if (t) out.push(['Antenna', t]);
    var g = fmtGain(d.gainDbi);
    if (g) out.push(['Gain', g]);
    if (full) {
      var dir = directionText(d);
      if (dir) out.push(['Direction', dir]);
      var radio = radioText(d);
      if (radio) out.push(['Radio', radio]);
    }
    var power = [];
    if (Array.isArray(d.power)) {
      var p = d.power.map(function (v) { return labelOf(POWER, v); }).filter(Boolean);
      if (p.length) power.push(p.join(' + '));
    }
    if (full) {
      if (isNum(d.batteryWh)) power.push(fmtAmount(d.batteryWh) + ' Wh battery');
      if (isNum(d.solarW)) power.push(fmtAmount(d.solarW) + ' W solar panel');
    }
    if (power.length) out.push(['Power', power.join(SEP)]);
    var inst = labelOf(INSTALLATIONS, d.installation);
    if (inst && d.installation === INST_OTHER && typeof d.installationNote === 'string' && d.installationNote) inst += ': ' + d.installationNote;
    if (inst) out.push(['Installation', inst]);
    return out;
  }

  var SEP = ' · ';
  var COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

  // fmtOne is a value on the 0.1 grid as text, without "-0.0".
  function fmtOne(v) {
    var s = v.toFixed(1);
    return s === '-0.0' ? '0.0' : s;
  }

  // fmtAmount is an amount on the 0.1 grid (Wh, W, m) without a trailing
  // ".0": "3300", "48.2" (rc4 QA F12). Number() also turns "-0.0" into 0.
  // The one copy: the station card (station-card.js) and the Analytics
  // Stations tab (analytics-stations.js) call it through AntennaClaims.
  function fmtAmount(v) {
    return String(Number(v.toFixed(1)));
  }

  // compassPoint is the eight-point compass name of a whole number of
  // degrees 0-359 from true north, or '' for anything else.
  function compassPoint(deg) {
    if (typeof deg !== 'number' || deg % 1 !== 0 || deg < 0 || deg > 359) return '';
    return COMPASS[Math.round(deg / 45) % 8];
  }

  // directionText is "135° (SE) · 40° beam", or '' without a direction:
  // a beamwidth alone says nothing (it needs azimuthDeg, #1017 M3).
  function directionText(d) {
    var c = compassPoint(d.azimuthDeg);
    if (!c) return '';
    var s = d.azimuthDeg + '° (' + c + ')';
    if (isNum(d.beamwidthDeg)) s += SEP + d.beamwidthDeg + '° beam';
    return s;
  }

  // radioText is the TX power at the antenna port, the cable loss and,
  // with a TX power, the EIRP it gives (TX − cable loss + gain; a missing
  // gain is counted as 0 dBi and said so, #1017 M0 §9.2), or ''.
  function radioText(d) {
    var parts = [];
    var tx = isNum(d.txPowerDbm), loss = isNum(d.cableLossDb), gain = isNum(d.gainDbi);
    if (tx) parts.push(fmtOne(d.txPowerDbm) + ' dBm at the antenna port');
    if (loss) parts.push('cable loss ' + fmtOne(d.cableLossDb) + ' dB');
    if (tx) {
      var eirp = d.txPowerDbm - (loss ? d.cableLossDb : 0) + (gain ? d.gainDbi : 0);
      parts.push('≈ ' + fmtOne(eirp) + ' dBm EIRP' + (gain ? '' : ' (0 dBi antenna assumed)'));
    }
    return parts.join(SEP);
  }

  // stationHardwareKey is the hardware key a /station answer shows, or '':
  // the catalogue is asked for only then (#1017, +0 requests without).
  function stationHardwareKey(r) {
    var d = r && !r.stale && r.details;
    return d && typeof d === 'object' && typeof d.hardware === 'string' ? d.hardware : '';
  }

  // stationView is the public Station block for GET /station: null when
  // there is nothing to show (no details, stale, cleared, feature off).
  // entries is the hardware catalogue (#1017): the Hardware row comes first,
  // and there is none without the catalogue or for a key it does not know.
  function stationView(r, entries) {
    var d = r && r.details;
    // The server answers details:null when stale; the guard holds even if a
    // stale answer ever carries them (review PR#908 F4).
    if (!d || typeof d !== 'object' || r.stale) return null;
    var rows = detailValues(d, true);
    var hwText = hardwareText(entries, stationHardwareKey(r), d.hardwareModel);
    if (hwText) rows.unshift(['Hardware', hwText]);
    var contact = typeof d.contactPublic === 'string' && d.contactPublic ? d.contactPublic : '';
    if (contact) rows.push(['Owner contact', contact]);
    var photos = photosOf(r);
    if (!rows.length && !photos.length) return null;
    return { rows: rows, approvedAt: typeof r.approvedAt === 'number' ? r.approvedAt : null, photos: photos };
  }

  // KEPT_FIELDS are the #1017 M3 radio, direction and power fields. A
  // details set replaces every field, so a caller without inputs for them
  // carries the approved values forward (addKept).
  var KEPT_FIELDS = ['txPowerDbm', 'cableLossDb', 'azimuthDeg', 'beamwidthDeg', 'batteryWh', 'solarW'];
  function isNum(v) { return typeof v === 'number' && isFinite(v); }

  // keptStationFields is the M3 values of a /station answer: finite numbers
  // only, none when stale.
  function keptStationFields(r) {
    var d = r && !r.stale && r.details;
    var out = {};
    if (!d || typeof d !== 'object') return out;
    KEPT_FIELDS.forEach(function (f) { if (isNum(d[f])) out[f] = d[f]; });
    return out;
  }

  // addKept puts the kept M3 values into a details set, each only while its
  // cross-field rule (antennaclaim.DetailsInput.Validate) still holds:
  // direction and beamwidth for yagi or panel, the beamwidth with a
  // direction, the battery with power battery, the panel with power solar.
  function addKept(det, kept) {
    if (!kept) return;
    if (isNum(kept.txPowerDbm)) det.txPowerDbm = kept.txPowerDbm;
    if (isNum(kept.cableLossDb)) det.cableLossDb = kept.cableLossDb;
    if ((det.antennaType === 'yagi' || det.antennaType === 'panel') && isNum(kept.azimuthDeg)) {
      det.azimuthDeg = kept.azimuthDeg;
      if (isNum(kept.beamwidthDeg)) det.beamwidthDeg = kept.beamwidthDeg;
    }
    var power = det.power || [];
    if (power.indexOf('battery') >= 0 && isNum(kept.batteryWh)) det.batteryWh = kept.batteryWh;
    if (power.indexOf('solar') >= 0 && isNum(kept.solarW)) det.solarW = kept.solarW;
  }

  // STATION_FIELDS are the form's inputs for the #1017 M3 values (#1018
  // M2d: an owner fills in everything in one sitting): [key, label, unit,
  // min, max, step (0.1 or 1), example], with the bounds of
  // antennaclaim.DetailsInput.Validate. A value off its grid is refused,
  // never rounded, like a height; empty means "not given".
  var STATION_FIELDS = [
    ['txPowerDbm', 'TX power at the antenna port', 'dBm', -9, 37, 0.1, '22'],
    ['cableLossDb', 'Cable and connector loss', 'dB', 0, 20, 0.1, '1.5'],
    ['azimuthDeg', 'Direction the antenna points', '\u00b0 from north', 0, 359, 1, '270'],
    ['beamwidthDeg', 'Beamwidth', '\u00b0', 10, 180, 1, '60'],
    ['batteryWh', 'Battery capacity', 'Wh', 0.1, 5000, 0.1, '100'],
    ['solarW', 'Solar panel', 'W', 0.1, 500, 0.1, '20']
  ];

  // parseStationFields reads the raw inputs ({txPowerDbm: '22', …}) into
  // numbers: → { values } or { error, field }. A decimal comma and a minus
  // sign (U+2212) are accepted. Which values are sent is addKept's rule.
  function parseStationFields(raw) {
    var values = {};
    raw = raw || {};
    for (var i = 0; i < STATION_FIELDS.length; i++) {
      var f = STATION_FIELDS[i];
      var s = String(raw[f[0]] == null ? '' : raw[f[0]]).trim().replace(',', '.').replace(/^\u2212/, '-');
      if (!s) continue;
      var whole = f[5] === 1;
      var ok = whole ? /^-?[0-9]{1,4}$/.test(s) : /^-?[0-9]{1,4}(\.[0-9]+)?$/.test(s);
      var unit = f[2].charAt(0) === '\u00b0' ? '\u00b0' : ' ' + f[2];
      var range = f[1] + ' must be ' + f[3] + ' to ' + f[4] + unit + (whole ? ', a whole number.' : ', in steps of 0.1.');
      if (!ok || (!whole && /\.[0-9]{2,}$/.test(s) && !/\.[0-9]0+$/.test(s))) return { error: range, field: f[0] };
      var n = whole ? Number(s) : Math.round(Number(s) * 10) / 10;
      if (n === 0) n = 0; // no -0 on the wire
      if (!(n >= f[3] && n <= f[4])) return { error: range, field: f[0] };
      values[f[0]] = n;
    }
    if (isNum(values.beamwidthDeg) && !isNum(values.azimuthDeg)) return { error: 'Give the direction too, or leave the beamwidth empty.', field: 'beamwidthDeg' };
    return { values: values };
  }

  // #1300: owners type the mAh printed on their cells into the Wh field.
  // One factor turns mAh into Wh, for the hint and the suggestion alike:
  // the 3.6 V Seeed gives for an 18650 cell (plan #1300 D1).
  var LIION_NOMINAL_V = 3.6;
  var MAH_SOFT_MIN = 500;
  function mahToWh(mah) { return Math.round(mah * LIION_NOMINAL_V / 100) / 10; }
  var BATTERY_WH_HINT = 'Wh, not mAh. For Li-ion: mAh \u00d7 ' + LIION_NOMINAL_V + ' V \u00f7 1000 \u2248 Wh (13400 mAh \u2248 ' +
    mahToWh(13400).toFixed(1) + ' Wh).';
  var BATTERY_WH_MAX = STATION_FIELDS.filter(function (f) { return f[0] === 'batteryWh'; })[0][4];

  // mahSuggestion reads the battery input as mAh where it looks like mAh:
  // → {mah, wh, blocking[, savesWh]} or null. blocking is exactly whether
  // Save refuses the field (parseStationFields), so the note and Save agree
  // (review PR#1323 N2): a whole number above the field's 5000 Wh, one
  // typed with "mAh" and a space digit group ("13 400", "2 000") block. A
  // whole number from 500 to 5000 saves as typed and only gets a note; so
  // does a dot or comma thousands group ("13.400", "13,400"), which Save
  // takes as 13.4 Wh: savesWh says what Save takes (review PR#1323 N1, the
  // D5 soft note). A zero decimal ("13400,0") is read; nothing else is.
  // Advice only: the field changes when the owner takes it.
  function mahSuggestion(raw) {
    var s = String(raw == null ? '' : raw).trim();
    var unit = /\s*mah$/i.test(s);
    if (unit) s = s.replace(/\s*mah$/i, '');
    var digits;
    if (/^[0-9]{1,3}(?:\.[0-9]{3})+$/.test(s) || /^[0-9]{1,3}(?:,[0-9]{3})+$/.test(s)) {
      digits = s;
    } else {
      var m = /^([0-9]+|[0-9]{1,3}(?:[ \u00a0\u202f][0-9]{3})+)(?:[.,]([0-9]+))?$/.exec(s);
      if (!m || (m[2] && !/^0+$/.test(m[2]))) return null;
      digits = m[1];
    }
    var mah = Number(digits.replace(/[^0-9]/g, ''));
    var saved = parseStationFields({ batteryWh: raw });
    var blocking = !!saved.error;
    if (!blocking && mah < MAH_SOFT_MIN) return null;
    var wh = mahToWh(mah);
    if (!(wh >= 0.1 && wh <= BATTERY_WH_MAX)) return null;
    return blocking ? { mah: mah, wh: wh, blocking: true } : { mah: mah, wh: wh, blocking: false, savesWh: saved.values.batteryWh };
  }

  function mahSuggestionText(sg) {
    if (!sg) return '';
    if (sg.blocking) return sg.mah + ' looks like mAh. At ' + LIION_NOMINAL_V + ' V that is about ' + sg.wh.toFixed(1) + ' Wh.';
    if (sg.savesWh !== sg.mah) return 'Saves as ' + sg.savesWh.toFixed(1) + ' Wh. If you meant ' + sg.mah + ' mAh, that is about ' + sg.wh.toFixed(1) + ' Wh.';
    return 'If ' + sg.mah + ' is mAh, that is about ' + sg.wh.toFixed(1) + ' Wh.';
  }

  // stationFieldsShown is which of the M3 inputs apply to the form's other
  // choices: the direction and beamwidth for yagi or panel, the battery with
  // power battery, the solar panel with power solar (the server's
  // cross-field rules). A hidden input is not sent.
  function stationFieldsShown(antennaType, power) {
    var directional = antennaType === 'yagi' || antennaType === 'panel';
    power = power || {};
    return { txPowerDbm: true, cableLossDb: true, azimuthDeg: directional, beamwidthDeg: directional,
      batteryWh: !!power.battery, solarW: !!power.solar };
  }

  // KIT_FIELDS are the inputs a hardware kit fills (#1302), each with the
  // power box that shows it.
  var KIT_FIELDS = [['batteryWh', 'battery'], ['solarW', 'solar']];

  // applyKit is the details form's rule for a chosen kit (#1302 M3, plan D4
  // on #1300); kit null is "Neither / modified" or hardware without kits.
  // state: {values, touched, auto} per field (the raw input, whether the
  // owner changed it, whether a kit filled it and nobody changed it since),
  // {power, powerAuto} per box (ticked, ticked by a kit) and powerTouched
  // (the owner changed the power row). Only an auto or an empty, untouched
  // field takes the kit's value, or is cleared without one; a box is ticked
  // for a filled value, and an auto tick taken back with its value, only
  // while powerTouched is false. noteOf(kit, field) is the note text for a
  // filled field (MCHardware.kitNote on the page); without it no note.
  // → {set, tick} (only the changes), {notes, auto} per field and
  // {powerAuto} per box: the form's next state.
  function applyKit(state, kit, noteOf) {
    var out = { set: {}, tick: {}, notes: {}, auto: {}, powerAuto: {} };
    KIT_FIELDS.forEach(function (fb) {
      var f = fb[0], box = fb[1];
      var cur = String(state.values[f] == null ? '' : state.values[f]);
      var wasAuto = !!state.auto[f] && !state.touched[f];
      var free = wasAuto || (!state.touched[f] && cur.trim() === '');
      var v = kit && isNum(kit[f]) ? kit[f] : null;
      var auto = free && v !== null;
      if (free) {
        var nv = v === null ? '' : v.toFixed(1);
        if (nv !== cur) out.set[f] = nv;
      }
      out.auto[f] = auto;
      out.notes[f] = auto && noteOf ? noteOf(kit, f) : '';
      out.powerAuto[box] = false;
      if (state.powerTouched) return;
      if (auto) {
        if (!state.power[box]) { out.tick[box] = true; out.powerAuto[box] = true; } else out.powerAuto[box] = !!state.powerAuto[box];
      } else if (wasAuto && state.powerAuto[box] && state.power[box]) out.tick[box] = false;
    });
    return out;
  }

  // kitOnEntry is the kit id chosen with a newly selected entry, '' for
  // none (plan D4 and M3 on #1300): the owner's own pick ('pick') of an
  // entry with exactly one kit chooses it; the observer's Use ('use')
  // offers the Kit row and never chooses, so it never fills by itself.
  function kitOnEntry(kitList, how) {
    return how === 'pick' && kitList && kitList.length === 1 ? kitList[0].id : '';
  }

  // keptValues is the admin row's text for the M3 values a claim sets.
  function keptValues(d) {
    var out = [];
    if (!d) return out;
    if (isNum(d.txPowerDbm)) out.push('TX ' + d.txPowerDbm.toFixed(1) + ' dBm at the antenna port');
    if (isNum(d.cableLossDb)) out.push('cable loss ' + d.cableLossDb.toFixed(1) + ' dB');
    if (isNum(d.azimuthDeg)) out.push('direction ' + d.azimuthDeg + '\u00b0');
    if (isNum(d.beamwidthDeg)) out.push('beamwidth ' + d.beamwidthDeg + '\u00b0');
    if (isNum(d.batteryWh)) out.push('battery ' + d.batteryWh.toFixed(1) + ' Wh');
    if (isNum(d.solarW)) out.push('solar panel ' + d.solarW.toFixed(1) + ' W');
    return out;
  }

  // stationPrefill is what the details form starts from: the public values
  // only. contactAdmin is never pre-filled, because no route returns it.
  function stationPrefill(r) {
    var d = (r && r.details) || {};
    var power = {};
    (Array.isArray(d.power) ? d.power : []).forEach(function (v) { if (labelOf(POWER, v)) power[v] = true; });
    var hwKey = typeof d.hardware === 'string' ? d.hardware : '';
    return {
      antennaType: labelOf(ANTENNA_TYPES, d.antennaType) ? d.antennaType : '',
      gainRaw: typeof d.gainDbi === 'number' && isFinite(d.gainDbi) ? d.gainDbi.toFixed(1) : '',
      power: power,
      installation: labelOf(INSTALLATIONS, d.installation) ? d.installation : '',
      installationNote: d.installation === INST_OTHER && typeof d.installationNote === 'string' ? d.installationNote : '',
      contactPublic: typeof d.contactPublic === 'string' ? d.contactPublic : '',
      hardware: hwKey,
      hardwareModel: hwKey === HW_OTHER && typeof d.hardwareModel === 'string' ? d.hardwareModel : ''
    };
  }

  // hardwareModelOf is a details set's free-text hardware model, or ''.
  function hardwareModelOf(c) {
    var m = c && c.detailsOp === 'set' && c.details && c.details.hardwareModel;
    return typeof m === 'string' ? m : '';
  }

  // adminParts is the admin row's per-part lines for a claim, from heightOp
  // and detailsOp only: a claim without a height part never reads as a
  // height removal. The admin contact is listed only for proven and
  // approved claims (an unproven one is anyone's text, Q5).
  // entries is the hardware catalogue, or nothing: the key is then shown as
  // given (#1017).
  function adminParts(c, entries) {
    c = c || {};
    var lines = [];
    var approved = c.status === 'approved';
    if (c.heightOp === 'set' || c.heightOp === 'clear') {
      lines.push({ part: 'height', label: 'Height', text: c.heightOp === 'set' ? (fmtHeight(c.heightM) || '?') : 'remove',
        replaced: approved && !c.heightInForce });
    }
    if (c.detailsOp === 'set' || c.detailsOp === 'clear') {
      var text = 'remove';
      if (c.detailsOp === 'set') {
        var vals = detailValues(c.details).map(function (v) { return v[1]; }).concat(keptValues(c.details));
        // #1017: the hardware key as given and the free-text model, so the
        // reviewer sees the text they approve (review PR#1047 F1).
        if (c.details && typeof c.details.hardware === 'string' && c.details.hardware) {
          vals.push('hardware ' + (hardwareText(entries, c.details.hardware) || c.details.hardware));
        }
        if (hardwareModelOf(c)) vals.push('model ' + hardwareModelOf(c));
        if (c.details && typeof c.details.contactPublic === 'string' && c.details.contactPublic) vals.push('public contact ' + c.details.contactPublic);
        text = vals.length ? vals.join(' \u00b7 ') : 'administrator contact only';
      }
      lines.push({ part: 'details', label: 'Station details', text: text, replaced: approved && !c.detailsInForce });
    }
    var contact = (c.status === 'proven' || approved) && typeof c.contactAdmin === 'string' ? c.contactAdmin : '';
    return { lines: lines, contactAdmin: contact };
  }

  // adminNeedsHardware: some claim in the list sets a hardware key, so the
  // admin list asks the catalogue for its labels (#1017).
  function adminNeedsHardware(claims) {
    return Array.isArray(claims) && claims.some(function (c) {
      return c && c.detailsOp === 'set' && c.details && typeof c.details.hardware === 'string' && !!c.details.hardware;
    });
  }

  // observerPath is the observer route of a node's key: observers are
  // stored by the upper-case key (nodes.js links them the same way).
  function observerPath(pubkey) {
    return '/observers/' + encodeURIComponent(String(pubkey || '').toUpperCase());
  }

  // observerPrefill is the claim form's "Reported by this node" offer from
  // GET /api/observers/{pk} (#1017): the catalogue key the reported model
  // matches, when the picker offers it, and its line; null otherwise.
  function observerPrefill(obs, entries) {
    var H = hw();
    var key = obs && typeof obs.hardware === 'string' ? obs.hardware : '';
    if (!H || !key) return null;
    var e = H.find(H.pickable(entries), key);
    if (!e) return null;
    var model = typeof obs.model === 'string' ? obs.model.trim() : '';
    return { key: key, text: 'Reported by this node: ' + (model ? '\u201c' + model + '\u201d \u2192 ' : '') + H.label(e) };
  }

  // reviewReasons says why the server flagged a claim. One needsReview flag
  // covers an unusual height and an unusual gain, and only the server knows
  // the surface estimate: so every reason that can apply is listed, and with
  // an unusual gain the height reason says it may also apply (review PR#908
  // F3) instead of being dropped. A free-text hardware model is no longer a
  // reason (#1018, 2026-12-03: only photos are reviewed).
  function reviewReasons(c) {
    if (!c || !c.needsReview) return [];
    var g = c.details && c.details.gainDbi;
    var gainOdd = c.detailsOp === 'set' && typeof g === 'number' && (g < GAIN_REVIEW_MIN || g > GAIN_REVIEW_MAX);
    var out = [];
    if (gainOdd) out.push('Check: gain outside the usual ' + GAIN_REVIEW_MIN + '\u2013' + GAIN_REVIEW_MAX + ' dBi');
    if (c.heightOp === 'set') out.push(gainOdd ? 'Check: the height may also be far from the surface estimate' : 'Check: far from the surface estimate');
    if (!out.length) out.push('Check: flagged for review');
    return out;
  }

  // utf8Prefix is the longest prefix of s that fits in max bytes.
  function utf8Prefix(s, max) {
    var out = '';
    var used = 0;
    for (var i = 0; i < s.length;) {
      var cp = s.codePointAt(i);
      var ch = String.fromCodePoint(cp);
      var b = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
      if (used + b > max) break;
      out += ch;
      used += b;
      i += ch.length;
    }
    return out;
  }

  // checkName mirrors antennaclaim.ContainsCode: the code must be a whole
  // space-separated word inside the first `budget` bytes of the name,
  // because the firmware cuts the rest before it goes on air.
  function checkName(name, code, budget) {
    name = String(name == null ? '' : name);
    budget = budget > 0 ? budget : NAME_BUDGET;
    var bytes = utf8Length(name);
    var r = { bytes: bytes, budget: budget, ok: false, reason: '' };
    var words = name.split(' ');
    if (words.indexOf(code) < 0) { r.reason = 'missing'; return r; }
    if (utf8Prefix(name, budget).split(' ').indexOf(code) < 0) { r.reason = 'cut'; return r; }
    if (CLI_BAD_RE.test(name)) { r.reason = 'chars'; return r; }
    r.ok = true;
    return r;
  }

  var NAME_PROBLEMS = {
    missing: 'The code must appear in the name as a separate word.',
    cut: 'The name is too long: the node only sends the first ' + NAME_BUDGET + ' bytes, so the code would be cut off. Shorten the name before the code.',
    chars: 'The node’s CLI refuses names with [ ] \\ : , ? or *.'
  };

  // nameCheckText is the line under the name field for a checkName result.
  // Words after the code may run past the budget; the code still goes on
  // air, so that is said plainly instead of "38 / 23 bytes" in green.
  function nameCheckText(r) {
    if (r.ok && r.bytes > r.budget) return r.bytes + ' bytes; only the first ' + r.budget + ' go on air — the code is inside them.';
    return r.bytes + ' / ' + r.budget + ' bytes — ' + (r.ok ? 'the code fits.' : NAME_PROBLEMS[r.reason]);
  }

  // statusInfo is the owner-facing line for a request status. `done` stops
  // polling; `kind` styles the line.
  function statusInfo(st, opts) {
    var parts = partsOf(opts);
    var status = st && st.status;
    switch (status) {
      case 'queued': return { text: 'Registering your request…', kind: 'info', done: false };
      case 'pending': return { text: 'Waiting for an advert from the node with the code in its name…', kind: 'info', done: false };
      case 'proven': return { text: 'Proven: the node sent the code. An administrator of this site reviews the claim next.', kind: 'success', done: false };
      case 'approved': return { text: approvedText(parts), kind: 'success', done: true };
      case 'rejected': return { text: 'An administrator rejected this claim.', kind: 'warn', done: true };
      case 'revoked': return { text: 'An administrator withdrew this claim.', kind: 'warn', done: true };
      case 'expired': return { text: 'The code expired before the node sent it. Ask for a new code.', kind: 'warn', done: true };
      case 'superseded': return { text: 'A newer claim for this node replaced this one.', kind: 'info', done: true };
      case 'gone': return { text: 'This claim is no longer known here (expired or removed). Ask for a new code.', kind: 'warn', done: true };
      default: return { text: (st && st.error) || 'The claim could not be processed.', kind: 'error', done: true };
    }
  }

  function approvedText(parts) {
    var bits = [];
    if (parts.height === 'clear') bits.push('your antenna height is removed');
    if (parts.details === 'clear') bits.push('your station details are removed');
    if (parts.height === 'set') bits.push('profiles now use your antenna height');
    if (parts.details === 'set') bits.push('your station details are shown on the node page');
    if (!bits.length) return 'Approved.';
    var lead = parts.height !== 'set' && parts.details !== 'set' ? 'Done: ' : 'Approved: ';
    return lead + bits.join(' and ') + '.';
  }

  // giveUpText replaces the status line when the poller stops on its own.
  // After `proven` the advert is done and an administrator decides next.
  function giveUpText(last) {
    if (last && last.status === 'proven') return 'Proven; waiting for review. Check again later.';
    return 'Stopped checking automatically. The claim keeps waiting; check again after sending the advert.';
  }

  // The operator's settings (antennaClaims.* in config.json, #789 M3)
  // arrive with the config read. DEFAULT_SETTINGS are the server's own
  // defaults, used only until that read answers or when it fails.
  var DEFAULT_SETTINGS = { pollInitialMs: 2000, pollBackoff: 1.5, pollMaxMs: 30000, pollMaxAttempts: 60, adminDefaultFilter: 'proven' };
  var settings = DEFAULT_SETTINGS;

  // clientSettings takes the settings from a config answer; a missing or
  // unusable value keeps its default (the server already bounds them).
  function clientSettings(c) {
    c = c || {};
    var pos = function (v) { return typeof v === 'number' && isFinite(v) && v > 0; };
    var out = {
      pollInitialMs: pos(c.pollInitialMs) ? c.pollInitialMs : DEFAULT_SETTINGS.pollInitialMs,
      pollBackoff: pos(c.pollBackoff) && c.pollBackoff >= 1 ? c.pollBackoff : DEFAULT_SETTINGS.pollBackoff,
      pollMaxMs: pos(c.pollMaxMs) ? c.pollMaxMs : DEFAULT_SETTINGS.pollMaxMs,
      pollMaxAttempts: pos(c.pollMaxAttempts) && Math.floor(c.pollMaxAttempts) === c.pollMaxAttempts ? c.pollMaxAttempts : DEFAULT_SETTINGS.pollMaxAttempts,
      adminDefaultFilter: DEFAULT_SETTINGS.adminDefaultFilter
    };
    for (var i = 0; i < FILTERS.length; i++) if (FILTERS[i][0] === c.adminDefaultFilter) out.adminDefaultFilter = c.adminDefaultFilter;
    return out;
  }

  // Bounded backoff: pollInitialMs, growing by pollBackoff, each wait capped
  // at pollMaxMs, at most pollMaxAttempts checks, then "Check again". With
  // the defaults: 2 s, 3 s, 4.5 s … 30 s, 60 checks (about 25 minutes).
  function pollDelay(attempt, s) {
    s = s || settings;
    return Math.min(Math.round(s.pollInitialMs * Math.pow(s.pollBackoff, Math.max(0, attempt))), s.pollMaxMs);
  }

  // One poller per view. opts.fetchStatus(id) → Promise<status>;
  // opts.onUpdate(status); opts.onGiveUp(); opts.isAlive() stops it once the
  // view is gone; opts.keepGoing(status) says whether to poll again (default:
  // until statusInfo says done). Timers and opts.settings are injectable for
  // tests; without them the delays follow the operator's settings as they
  // are when a check is scheduled.
  function createStatusPoller(opts) {
    var setT = opts.setTimeout || root.setTimeout.bind(root);
    var clearT = opts.clearTimeout || root.clearTimeout.bind(root);
    function cfg() { return opts.settings || settings; }
    var keepGoing = opts.keepGoing || function (st) { return !statusInfo(st).done; };
    var alive = opts.isAlive || function () { return true; };
    var timer = null;
    var generation = 0;

    function cancel() {
      generation++;
      if (timer !== null) { clearT(timer); timer = null; }
    }

    function start(id) {
      cancel();
      var gen = generation;
      var attempt = 0;
      function schedule() {
        if (attempt >= (opts.maxAttempts || cfg().pollMaxAttempts)) {
          timer = null;
          if (opts.onGiveUp) opts.onGiveUp();
          return;
        }
        timer = setT(tick, pollDelay(attempt, cfg()));
        attempt++;
      }
      function tick() {
        timer = null;
        if (!alive()) { cancel(); return; }
        Promise.resolve().then(function () { return opts.fetchStatus(id); }).then(function (st) {
          if (gen !== generation || !alive()) return;
          opts.onUpdate(st);
          if (keepGoing(st)) schedule();
        }, function (err) {
          if (gen !== generation || !alive()) return;
          if (err && err.status === 404) { opts.onUpdate({ status: 'gone' }); return; }
          schedule(); // a transient network or server error: keep backing off
        });
      }
      schedule();
    }

    return { start: start, cancel: cancel, isActive: function () { return timer !== null; } };
  }

  // Deep links. The node section: #/nodes/{pk}?section=node-antenna[&claim=id
  // [&via=link]]. via=link marks an account link code (#1306 M4), so a tab
  // without the stored claim still polls the link (the code is not in it).
  function hashParams(hash) {
    var q = String(hash || '').split('?')[1] || '';
    try { return new URLSearchParams(q); } catch (e) { return null; }
  }
  function claimParam(hash) {
    var p = hashParams(hash);
    var id = p && p.get('claim');
    return id && ID_RE.test(id) ? id : null;
  }
  function claimVia(hash) {
    var p = hashParams(hash);
    return p && p.get('via') === 'link' ? 'link' : '';
  }
  function claimHash(pubkey, id, via) {
    return '#/nodes/' + encodeURIComponent(pubkey) + '?section=node-antenna' + (id ? '&claim=' + id + (via === 'link' ? '&via=link' : '') : '');
  }

  // The admin queue: #/tools/antenna-claims[?filter=…]. The operator's
  // adminDefaultFilter ("proven", the review queue, unless configured) is
  // the first view and is left out of the link.
  var FILTERS = [['proven', 'To review'], ['pending', 'Waiting for advert'], ['approved', 'Approved'],
    ['rejected', 'Rejected'], ['revoked', 'Revoked'], ['expired', 'Expired'], ['superseded', 'Superseded']];
  // The views of the admin page: the claim filters, then the station photos
  // (#1017 M6), each with its own link.
  var PHOTOS_VIEW = 'photos';
  var ADMIN_VIEWS = FILTERS.concat([[PHOTOS_VIEW, 'Photos']]);
  function parseFilter(v, def) {
    for (var i = 0; i < ADMIN_VIEWS.length; i++) if (ADMIN_VIEWS[i][0] === v) return v;
    return def || settings.adminDefaultFilter;
  }
  function adminHash(filter, def) {
    def = def || settings.adminDefaultFilter;
    return '#/tools/antenna-claims' + (filter && filter !== def ? '?filter=' + encodeURIComponent(filter) : '');
  }
  // The decisions the server accepts per status (claimDecisionSources).
  function decisionsFor(status) {
    if (status === 'proven') return ['approve', 'reject'];
    if (status === 'pending') return ['reject'];
    if (status === 'approved') return ['revoke'];
    return [];
  }
  var NEWER_APPROVED = 'a newer claim for this node is already approved';
  // decisionError explains a refused decision; the 409 for a newer approved
  // claim (#866 F2) says what to do instead and, given the claim c, which of
  // its parts overlap (#898: the check is per part).
  function decisionError(err, c) {
    var msg = (err && err.message) || '';
    if (msg === NEWER_APPROVED) {
      var p = partsOf(c || {});
      var what = p.height && p.details ? 'height or station details' : p.details ? 'station details' : 'height';
      return 'Not approved: a newer approved claim already sets this node’s ' + what + ' (it may be the owner’s own later change or removal). ' +
        'Approving this older proof would undo it. Reject this claim instead.';
    }
    if (err && err.status === 409) return 'Not possible any more: the ' + msg + '. The list is refreshed.';
    if (err && err.status === 404) return 'This claim is no longer listed. The list is refreshed.';
    return msg || 'Something went wrong.';
  }

  // ── Network ────────────────────────────────────────────────────────────
  // The admin key, in memory only (public/admin-key.js).
  var adminSession = root.MCAdminKey.create();
  var request = adminSession.request;

  function statusOf(id) {
    return request('GET', '/antenna-claims/requests/' + encodeURIComponent(id));
  }

  // configFlags reads the switches of GET /api/antenna-claims/config: each
  // needs the one before it (photos need station details, #1017 M5).
  function configFlags(c) {
    var enabled = !!(c && c.enabled === true);
    var details = enabled && c.detailsEnabled === true;
    return { enabled: enabled, detailsEnabled: details, photosEnabled: details && c.photosEnabled === true };
  }

  // One config read per page load; a failed read is retried next time.
  var configPromise = null;
  var configAnswer = null; // its per-node photo caps (#1304 M3, photoCaps)
  function loadConfig() {
    if (!configPromise) {
      configPromise = request('GET', '/antenna-claims/config').then(function (c) {
        settings = clientSettings(c);
        configAnswer = c;
        return configFlags(c);
      }, function () {
        configPromise = null;
        return configFlags(null);
      });
    }
    return configPromise;
  }

  // popupStation (#1146) is the /station answer the Map popup's photo comes
  // from, or null. One GET per node per page session, asked only when a
  // popup opens (never while markers are drawn), and only for a role that
  // can have station details, a node the server can place, and while
  // station photos are on. Answers and the 404 of a hidden, unknown or
  // unplaced node are kept (at most POPUP_STATION_MAX nodes, oldest out
  // first); a network error or another refusal is asked again next time.
  var POPUP_STATION_MAX = 200;
  var popupStations = new Map();
  function popupStation(n) {
    var pk = n && typeof n.public_key === 'string' ? n.public_key.toLowerCase() : '';
    if (!PUBKEY_RE.test(pk) || !CLAIM_ROLES[n.role] || !hasPosition(n)) return Promise.resolve(null);
    return loadConfig().then(function (flags) {
      if (!flags.photosEnabled) return null;
      var hit = popupStations.get(pk);
      if (hit) return hit;
      var p = request('GET', '/nodes/' + pk + '/station').then(function (r) {
        return r || null;
      }, function (err) {
        if (err && err.status === 404) return null;
        if (popupStations.get(pk) === p) popupStations.delete(pk);
        return null;
      });
      popupStations.set(pk, p);
      if (popupStations.size > POPUP_STATION_MAX) popupStations.delete(popupStations.keys().next().value);
      return p;
    });
  }

  // The code survives a reload of the tab (it is not a secret).
  var STORE_PREFIX = 'mc-antenna-claim:';
  // storedInfo is what is kept per request id: the code, the name budget,
  // the parts and the height. Station details and both contacts are never
  // stored (#898 §6).
  function storedInfo(info) {
    var p = partsOf(info);
    var out = {
      code: info.code, suggestedName: info.suggestedName, expiresAt: info.expiresAt, budget: info.budget,
      heightM: p.height === 'set' && typeof info.heightM === 'number' ? info.heightM : null,
      parts: { height: p.height, details: p.details }, originalName: info.originalName
    };
    // #1306 M4: an account link code (the signed-in stepper) is polled
    // through the account; a claim without the marker is the anonymous one,
    // as every claim stored before it.
    if (info.kind === 'link') out.kind = 'link';
    return out;
  }
  function remember(id, info) {
    try { root.sessionStorage.setItem(STORE_PREFIX + id, JSON.stringify(storedInfo(info))); } catch (e) { /* private mode */ }
  }
  function forget(id) {
    try { root.sessionStorage.removeItem(STORE_PREFIX + id); } catch (e) { /* private mode */ }
  }
  function recall(id) {
    try {
      var v = JSON.parse(root.sessionStorage.getItem(STORE_PREFIX + id) || 'null');
      return v && typeof v.code === 'string' && CODE_RE.test(v.code) ? v : null;
    } catch (e) { return null; }
  }

  // ── DOM helpers ────────────────────────────────────────────────────────
  function el(tag, className, text) {
    var e = document.createElement(tag);
    if (className) e.className = className;
    if (text != null) e.textContent = text;
    return e;
  }
  function button(text, className, attrs) {
    var b = el('button', className || 'btn btn-secondary', text);
    b.type = 'button';
    for (var k in attrs || {}) b.setAttribute(k, attrs[k]);
    return b;
  }
  function fmtTime(ms) {
    if (!ms) return '';
    try { return new Date(ms).toLocaleString(); } catch (e) { return ''; }
  }
  function fmtHeight(h) {
    return h == null ? null : Number(h).toFixed(1).replace(/\.0$/, '') + ' m';
  }
  function setStatus(line, info) {
    line.textContent = info.text;
    line.setAttribute('data-kind', info.kind);
    if (info.field) line.setAttribute('data-field', info.field);
    else line.removeAttribute('data-field');
  }
  // focusQuietly moves the focus to a line the page just put in place of
  // the control that had it (a re-render took that control away), so a
  // keyboard or screen-reader user goes on from there instead of from the
  // top of the page. A line is focusable from code only.
  function focusQuietly(node) {
    if (!node || !node.focus) return;
    if (!node.matches('a,button,input,select,textarea')) node.setAttribute('tabindex', '-1');
    node.focus({ preventScroll: true });
  }
  function lostFocus() {
    var a = document.activeElement;
    return !a || a === document.body || !a.isConnected;
  }
  function copy(text, btn) {
    var done = function () { btn.textContent = 'Copied'; setTimeout(function () { btn.textContent = 'Copy'; }, 2000); };
    if (typeof root.copyToClipboard === 'function') root.copyToClipboard(text, done);
    else if (root.navigator && root.navigator.clipboard) root.navigator.clipboard.writeText(text).then(done, function () {});
  }

  // trackFocus remembers the field in the section that has the focus, so a
  // re-render that detaches it can give it back. Focus that moves on, or a
  // blur of a field still in the page, forgets it.
  function trackFocus(view, section) {
    if (!section || !section.addEventListener) return;
    section.addEventListener('focusin', function (e) { view.focused = e.target; });
    section.addEventListener('focusout', function (e) {
      var t = e.target;
      if (e.relatedTarget) { view.focused = null; return; }
      setTimeout(function () { if (view.focused === t && t.isConnected && document.activeElement !== t) view.focused = null; }, 0);
    });
  }

  // markSection makes `section` the owner section: its test id and a region
  // landmark named by the title. Both the first render and adopt() set it,
  // since the page's re-render hands over a bare element (review PR#893 F2).
  function markSection(section) {
    section.setAttribute('data-testid', 'antenna-claim');
    section.setAttribute('role', 'region');
    section.setAttribute('aria-labelledby', 'antennaClaimTitle');
  }

  // ── Owner section on the node page ─────────────────────────────────────
  // mountOwnerSection fills `section` (hidden until the feature is known to
  // be on) for node n and returns the view ({ pubkey, captureEditScroll,
  // destroy, adopt }). The node page rebuilds all its sections on some
  // events (theme-refresh); passing the previous view of the same node
  // moves its content — typed values,
  // the code and the running poller — into the new section instead of
  // starting over. A view of another node is destroyed.
  function mountOwnerSection(section, n, prev) {
    var pubkey = n && n.public_key;
    if (prev && prev.pubkey === pubkey && pubkey && section && prev.adopt(section)) return prev;
    if (prev) prev.destroy();
    var view = { section: section, poller: null, alive: true, rendered: false, focused: null };
    trackFocus(view, section);
    var api = {
      pubkey: pubkey,
      // Capture before the page detaches the old section, not just on a
      // scroll event: a cached theme-refresh can render before the next
      // frame delivers that event. A detached dialog loses its scrollTop.
      captureEditScroll: function () {
        var ed = view.edit;
        if (view.alive && ed && ed.sheet && ed.sheet.isConnected && ed.sheet.open) ed.sheetTop = ed.sheet.scrollTop;
      },
      destroy: function () {
        view.alive = false;
        if (view.poller) view.poller.cancel();
        closeEdit(view, { keepHash: true });
        disposeUploaders(view);
        disposeOwnerPhoto(view);
        stopSavedWatch(view); // #1914
      },
      adopt: function (next) {
        if (!view.alive) return false;
        var old = view.section;
        view.section = next;
        trackFocus(view, next);
        if (view.rendered) {
          // The focused field, read before the move: showModal() below
          // focuses the sheet's first field, which trackFocus would take
          // for it (review PR#1348 F1).
          var f = view.focused;
          // A moved open modal <dialog> (the station card's gallery) leaves
          // the top layer but stays open: no backdrop, the page behind it
          // takes clicks and Esc no longer closes it (review PR#1333 F1).
          // Close it before the move and open it modal again after.
          var modals = Array.prototype.filter.call(old.querySelectorAll('dialog'), function (d) { return d.open; });
          // The photo lightbox is over the gallery but not in the section:
          // reopened, the gallery would land on top of it and take its Esc
          // (#1409).
          var LB = root.MCPhotoLightbox;
          var raiseLightbox = modals.length && LB ? LB.hold() : null;
          modals.forEach(function (d) { d.close(); });
          while (old.firstChild) next.appendChild(old.firstChild);
          markSection(next);
          next.hidden = false;
          modals.forEach(function (d) { if (d.isConnected) d.showModal(); });
          if (raiseLightbox) raiseLightbox();
          // The page's re-render detached the focused field, which blurs it:
          // typing goes nowhere and a phone keyboard closes (#868 N9).
          if (f && next.contains(f) && (!document.activeElement || document.activeElement === document.body || modals.length)) {
            var sel = typeof f.selectionStart === 'number' ? [f.selectionStart, f.selectionEnd] : null;
            f.focus({ preventScroll: true });
            if (sel) try { f.setSelectionRange(sel[0], sel[1]); } catch (_) {}
          }
          // The page took the old section out before this move, which
          // reset the sheet's scroll: put Edit's sheet back where the owner
          // scrolled it (Save, the photo block), not at its top.
          var ed = view.edit;
          if (ed && ed.sheet && ed.sheet.open) ed.sheet.scrollTop = ed.sheetTop;
        }
        return true;
      }
    };
    if (!section || !n || !CLAIM_ROLES[n.role]) { view.alive = false; return api; }
    function alive() { return view.alive && view.section.isConnected; }
    // A link claim (#1306 M4) is polled through the account: renderClaim
    // sets view.fetchStatus and view.keepGoing for it.
    view.poller = createStatusPoller({
      fetchStatus: function (id) { return view.fetchStatus ? view.fetchStatus(id) : statusOf(id); },
      keepGoing: function (st) { return view.keepGoing ? view.keepGoing(st) : !statusInfo(st).done; },
      isAlive: alive,
      onUpdate: function (st) { if (view.onUpdate) view.onUpdate(st); },
      onGiveUp: function () { if (view.onGiveUp) view.onGiveUp(); }
    });
    loadConfig().then(function (cfg) {
      if (!alive() || !cfg.enabled) return;
      view.detailsEnabled = cfg.detailsEnabled;
      view.photosEnabled = cfg.photosEnabled;
      // #1306: a positioned node is asked /antenna and /station (each once
      // per view, as before) before the section shows; their #743 404 (a
      // hidden identity, #1023) keeps the whole section out, the claim form
      // included.
      return hasPosition(n) ? Promise.all([loadAntenna(n, view), loadStation(n, view)]) : null;
    }).then(function (probed) {
      if (probed === undefined || !alive() || answersHidden(view)) return;
      var target = view.section;
      renderOwnerSection(target, n, view);
      view.rendered = true;
      target.hidden = false;
      if ((hashParams(location.hash) || { get: function () {} }).get('section') === 'node-antenna') {
        // A field= link can already have opened Edit and focused a field
        // below the fold. Do not scroll it away from that field: #1106's
        // hold follows the focus. A plain section link still gets the
        // delayed scroll, but only on the section this timer belongs to.
        setTimeout(function () {
          var params = hashParams(location.hash);
          if (alive() && view.section === target && params && params.get('section') === 'node-antenna' && !view.edit) {
            target.scrollIntoView({ block: 'start' });
          }
        }, 50);
      }
    });
    return api;
  }

  // The sources a viewer's own Customize settings can replace in their
  // own path profiles (terrain-profile.js promotable, FLOORED_SOURCES): an
  // owner height through "Prefer owner heights", an estimate and a role
  // default through their role heights. Operator heights stay.
  var VIEWER_NOTE = 'Your own path profiles may use another height: your role heights and Prefer owner heights in Customize \u2192 Display apply there.';
  var VIEWER_SOURCES = { owner: true, 'dsm-estimate': true, 'role-default': true };
  var CURRENT_LABEL = 'This site\u2019s height: ';

  // currentHeight is the node page's line for GET /api/nodes/{pk}/antenna:
  // the height this site uses, the profile's badge for its source (owner,
  // estimate, operator, default) and the profile's wording for it. #1033 E:
  // one sentence that names the source; a pending surface estimate is a
  // clause in it, and the note on the viewer's own settings (viewer) is the
  // line's tooltip, not a further line. tp is TerrainProfile (heightBadge,
  // sourceLabel); null without an answer.
  function currentHeight(r, tp) {
    if (!r || typeof r.antennaM !== 'number' || !isFinite(r.antennaM) || typeof r.antennaSource !== 'string') return null;
    var out = {
      height: fmtHeight(r.antennaM),
      label: (tp && tp.sourceLabel ? tp.sourceLabel(r.antennaSource) : '') || r.antennaSource,
      note: r.estimatePending ? 'a path profile may raise it to a surface estimate' : '',
      viewer: VIEWER_SOURCES[r.antennaSource] ? VIEWER_NOTE : '',
      badge: tp && tp.heightBadge ? tp.heightBadge(r.antennaSource) : null,
      source: r.antennaSource
    };
    out.sourceText = ', source: ' + out.label + (out.note ? ' (' + out.note + ')' : '') + '.';
    out.text = CURRENT_LABEL + out.height + out.sourceText;
    return out;
  }

  // renderCurrent fills the site's height line once the server answers;
  // without an answer (terrain profile off, an error) the line stays out.
  // An owner height is in the station card instead (#1306), so the line
  // is the site's own height only: an estimate, an operator height or a
  // role default.
  function renderCurrent(line, n, view) {
    loadAntenna(n, view).then(function (r) {
      var cur = currentHeight(r, root.TerrainProfile);
      if (!cur || !view.alive || cur.source === 'owner') return;
      line.textContent = '';
      line.appendChild(el('span', 'ac-current-label', CURRENT_LABEL));
      line.appendChild(el('strong', 'ac-current-value', cur.height));
      line.appendChild(el('span', 'ac-current-source', cur.sourceText));
      if (cur.badge) {
        var b = el('span', 'tp-hbadge tp-hbadge-' + cur.badge.key, cur.badge.label);
        b.title = cur.badge.title;
        b.setAttribute('data-testid', 'ac-current-badge');
        line.appendChild(document.createTextNode(' '));
        line.appendChild(b);
      }
      // N1: a touch screen shows no title, so a tappable (i) opens the
      // same note as a muted line below; the title stays for a mouse.
      var note = line.nextElementSibling;
      if (!note || !note.classList.contains('ac-current-note')) {
        note = el('p', 'ac-current-note');
        note.setAttribute('data-testid', 'ac-current-note');
        line.parentNode.insertBefore(note, line.nextSibling);
      }
      note.textContent = cur.viewer;
      note.hidden = true;
      if (cur.viewer) {
        line.title = cur.viewer;
        var info = el('button', 'ac-current-info', '\u24d8');
        info.type = 'button';
        info.setAttribute('data-testid', 'ac-current-info');
        info.setAttribute('aria-label', 'About your own path profiles');
        info.setAttribute('aria-expanded', 'false');
        info.addEventListener('click', function () {
          note.hidden = !note.hidden;
          info.setAttribute('aria-expanded', String(!note.hidden));
        });
        line.appendChild(document.createTextNode(' '));
        line.appendChild(info);
      } else line.removeAttribute('title');
      line.setAttribute('data-source', cur.source);
      line.hidden = false;
    }, function () { /* no line */ });
  }

  // loadStation asks GET /station once per view (with station details on)
  // and keeps the answer for the Station block and the form's pre-fill;
  // Start over and a theme refresh reuse it. Null without an answer.
  // The status of a refused answer is kept (view.stationStatus) for the
  // hidden-identity rule (#1306).
  function loadStation(n, view) {
    if (!view.detailsEnabled) return Promise.resolve(null);
    if (!view.station) {
      view.stationStatus = 0;
      view.station = request('GET', '/nodes/' + encodeURIComponent(n.public_key) + '/station').then(null, function (err) {
        view.stationStatus = (err && err.status) || 0;
        return null;
      });
    }
    return view.station;
  }

  // antennaServed: GET /antenna answers, as GET /api/antenna-claims/config
  // says (#1734, antennaHeights: the terrain profile is on; off it is 503).
  // An unread config or an older server that does not say: asked.
  function antennaServed(c) {
    return !(c && c.antennaHeights === false);
  }

  // loadAntenna asks GET /antenna once per view, for the height line and
  // the station card (#1306); a save clears it like view.station. Null
  // without an answer; the status of a refused one is view.antennaStatus.
  // It asks nothing while the claims config says the terrain profile is
  // off: the server's 503, as before (#1734).
  function loadAntenna(n, view) {
    if (!view.antenna) {
      view.antennaStatus = 0;
      view.antenna = loadConfig().then(function () {
        if (!antennaServed(configAnswer)) { view.antennaStatus = 503; return null; }
        return request('GET', '/nodes/' + encodeURIComponent(n.public_key) + '/antenna').then(null, function (err) {
          view.antennaStatus = (err && err.status) || 0;
          return null;
        });
      });
    }
    return view.antenna;
  }

  function sc() { return root.StationCard || null; }

  // answersHidden: /antenna or /station answered the #743 404 (#1306).
  function answersHidden(view) {
    var SC = sc();
    return !!SC && SC.answersHidden(view.antennaStatus, view.stationStatus);
  }

  // loadObserver asks GET /api/observers/{pk} once per view, for the
  // hardware pre-fill (#1017); null when the node is no observer (404).
  function loadObserver(n, view) {
    if (!view.observer) view.observer = request('GET', observerPath(n.public_key)).then(null, function () { return null; });
    return view.observer;
  }

  // renderStation fills the read-only station card (#1306, station-card.js)
  // for everyone from the /station and /antenna answers: the owner's
  // values and height, the cover photo and who gave them. Hidden when there
  // is nothing to show. owner (#1306 M2, the viewer's account is linked to
  // the node) = { actions(count), meter(count) }: the card gets Edit and ⋯
  // in its header and the completeness meter under it (#1306 M3), and an
  // owner gets the card with nothing given yet too. count is the ONE
  // completeness count (StationCompleteness, as on My Mesh), read from the
  // same two answers: no request of its own.
  function renderStation(block, n, r, a, entries, owner) {
    var SC = sc(), OB = root.OwnerBadge, P = sp(), C = root.StationCompleteness;
    block.textContent = '';
    var m = SC && OB ? SC.cardModel(r, a, entries, n, {
      stationView: stationView, fmtAmount: fmtAmount, coverPhoto: P ? P.popupPhoto : null, tier: OB.tier, caveat: OB.tooltip,
      dateText: root.Account ? root.Account.dateText : null
    }) : null;
    if (!m && owner && SC) m = SC.emptyModel();
    if (!m) { block.hidden = true; return; }
    var count = owner && C ? C.compute(C.fromNodePage(r, a)) : null;
    SC.renderCard(block, m, {
      pubkey: n.public_key, node: n, badgeEl: OB ? OB.badgeEl : null,
      photoUrl: P ? P.photoUrl : null, renderPhotos: P ? P.renderPhotos : null,
      actions: owner ? owner.actions(count) : null,
      meter: owner ? owner.meter(count) : null
    });
    block.hidden = false;
    // #1304 M3: #/nodes/{pk}?photo={id} opens that photo, when it is shown.
    if (P && P.openPhotoLink) P.openPhotoLink(n.public_key, m.photos, location.hash);
  }

  var NO_POSITION = 'This node sends no position in its adverts, so nothing can be claimed for it.';

  // hasPosition: the server can place the node (HasGPS and
  // isValidNodePosition in cmd/server/db.go). Without that /antenna,
  // /station and a claim all answer the #743 404, so none is asked (#979).
  function hasPosition(n) {
    if (!n || n.lat == null || n.lon == null || n.lat === '' || n.lon === '') return false;
    var lat = Number(n.lat), lon = Number(n.lon);
    if (!isFinite(lat) || !isFinite(lon) || (lat === 0 && lon === 0)) return false;
    return lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
  }

  function renderOwnerSection(section, n, view) {
    // A Save or a removal draws the section again: Edit (the sheet too)
    // closes first.
    closeEdit(view, null);
    disposeOwnerPhoto(view);
    view.savedLineClaim = null;
    view.savedLine = null;
    stopSavedWatch(view);
    section.textContent = '';
    markSection(section);
    var title = el('h4', null, view.detailsEnabled ? 'Antenna and station (owner)' : 'Antenna height (owner)');
    title.id = 'antennaClaimTitle';
    section.appendChild(title);
    var hasPos = hasPosition(n);
    var current = el('p', 'ac-current');
    current.setAttribute('data-testid', 'ac-current');
    current.hidden = true;
    section.appendChild(current);
    if (hasPos) renderCurrent(current, n, view);
    // #1306: the station card, for everyone (the owner height too, so also
    // without station details). Drawn once the viewer is known: an owner's
    // card has Edit and ⋯ (#1306 M2).
    var station = null;
    if (hasPos) {
      station = el('div', 'ac-station');
      station.setAttribute('data-testid', 'ac-station');
      station.hidden = true;
      section.appendChild(station);
    }
    function drawStation(owner) {
      return Promise.all([loadStation(n, view), loadAntenna(n, view)]).then(function (rs) {
        // The catalogue only when the details name hardware (#1017): +0
        // requests on a node page without it.
        var H = hw();
        var ready = stationHardwareKey(rs[0]) && H ? H.load() : Promise.resolve(null);
        return ready.then(function (entries) {
          if (!view.alive || !station.isConnected) return;
          renderStation(station, n, rs[0], rs[1], entries, owner);
        });
      });
    }
    var body = el('div', 'ac-body');
    section.appendChild(body);
    var id = claimParam(location.hash);
    if (id) {
      if (hasPos) drawStation(null);
      // A claim resumed from its link is step 3 of the stepper (#1306 M4);
      // a claim stored before the stepper resumes as it was.
      var info = recall(id);
      var shell = claimShell(body, !!(info && partsOf(info).details === 'set'), 3);
      renderClaim(shell.stage, n, view, id, info, claimVia(location.hash));
      return;
    }
    if (!hasPos) {
      body.appendChild(el('p', 'text-muted', NO_POSITION));
      // An owner can still withdraw what they gave for the node (review
      // PR#1095 N4); the server takes a clear-only edit without a position.
      var AS0 = root.AccountStation;
      if (AS0) AS0.ownerLink(n.public_key).then(function (link) {
        if (link && view.alive && body.isConnected) renderRemove(body, n, view);
      });
      return;
    }
    // An owner linked to this node through their account (#1018 M2d)
    // edits the card in place, without a code (#1306 M2). Anyone else
    // (#1306): no code form on a node with a verified owner, the code form
    // behind "Claim this node" otherwise, and a sign-in line on a node that
    // has an owner.
    var AS = root.AccountStation;
    var viewer = AS && AS.viewer ? AS.viewer(n.public_key) : Promise.resolve({ accountsOn: false, signedIn: false, link: null });
    viewer.then(function (v) {
      if (!view.alive || !body.isConnected) return;
      var link = v.link || null;
      view.link = link;
      if (!link) {
        drawStation(null);
        renderEntry(body, n, view, v);
        return;
      }
      renderOwner(station, body, n, view, drawStation);
    });
  }

  // ── The owner's card: Edit in place and the ⋯ menu (#1306 M2) ────────────
  // An owner linked to the node through their account gets Edit (pencil)
  // and ⋯ in the card header. Edit swaps the card for the edit fields in
  // place; on a phone (≤ 640 px, the site's phone breakpoint) the same
  // fields open in a bottom sheet, a modal <dialog> (focus trap and Esc for
  // free). Save sends one edit through the account link (AccountStation.save)
  // and draws the section again; Cancel throws the typed values away. ⋯
  // holds Remove height and Remove details, each with an inline confirm.
  // The permanent photo upload (#1145) is in Edit. The change log stays a
  // collapsed <details> under the card. #/nodes/{pk}?section=node-antenna
  // &edit=1[&field=…] opens Edit for the owner (a non-owner sees the card);
  // a My Mesh completeness chip is that link (#1306 decision D,
  // StationCompleteness.fieldHash). Opening writes ?section=node-antenna
  // &edit=1 and drops field=, which is used once; Cancel and Save drop
  // edit= and the section (replaceState), so a later re-render of the
  // page does not scroll back to it (review PR#1348 N1). No request of
  // its own beyond the edit: the card, the pre-fill and the photo state come
  // from the /station, /antenna and change-log answers the section has; a
  // verified owner's photo strip reads the node's photo list once per Edit
  // (#1304 M3: pending photos are not in /station).
  var PHONE_MEDIA = '(max-width: 640px)';
  function onPhone() { return !!(root.matchMedia && root.matchMedia(PHONE_MEDIA).matches); }

  function renderOwner(station, body, n, view, drawStation) {
    var SC = sc(), AS = root.AccountStation;
    var link = view.link;
    // The ⋯ removal's confirm, then the line for what a Save or a removal
    // did ("Saved." after the section is drawn again).
    var confirm = el('div', 'acst-remove-box sc-confirm');
    confirm.setAttribute('data-testid', 'station-card-confirm');
    confirm.hidden = true;
    body.appendChild(confirm);
    var line = el('div', 'ac-status acst-line');
    line.id = 'acOwnerStatus';
    line.setAttribute('role', 'status');
    line.setAttribute('aria-live', 'polite');
    line.setAttribute('data-testid', 'ac-form-status');
    body.appendChild(line);
    if (view.flash) {
      setStatus(line, view.flash);
      view.flash = null;
      view.savedLine = line;
      stopSavedWatch(view);
      view.savedWatch = watchSavedLine(line, document);
      // #1017 M6 (review PR#1102 F4, #1018 M2d): the edit just saved set
      // station details and photos are on, so its request id is a claim id
      // the photo upload takes: an owner without the permanent upload (not
      // verified) adds a photo right under the "Saved." line.
      if (view.savedClaimId && savedPhotoOffered(link, view)) {
        var up = el('div', 'ac-photo-host');
        up.setAttribute('data-testid', 'ac-owner-photo-host');
        up.setAttribute('data-claim-id', view.savedClaimId);
        body.appendChild(up);
        trackUploader(view, mountPhotoUpload(up, view.savedClaimId));
        // Edit's photo block does not offer the same edit a second time.
        view.savedLineClaim = view.savedClaimId;
      }
      view.savedClaimId = null;
    }
    var hist = el('div', 'acst-history-host');
    hist.hidden = true;
    body.parentNode.appendChild(hist);
    var H = hw();
    var log = (H ? H.load().then(null, function () { return null; }) : Promise.resolve(null)).then(function (entries) {
      return AS.mountHistory(hist, n.public_key, function (d) { return detailsText(d, entries); }, function (text, review) {
        applyOwnerReview(view.section, view, text, review);
      });
    }).then(function (h) { settleOwnerHint(view.section, view, h); return h; });
    // The photo block in Edit waits for the change log too: an edit of an
    // owner's that waits for review is read from it (review PR#1148 G1).
    view.photoState = !view.detailsEnabled ? Promise.resolve(null) : Promise.all([loadStation(n, view), log]).then(function (rs) {
      return ownerPhotoState(link, rs[0], view, AS.heldDetailsEdit ? AS.heldDetailsEdit(rs[1]) : null);
    });
    var owner = {
      // Edit is filled while details are missing and quiet at 6 of 6
      // (decision 3); filled while the count is not known.
      actions: function (count) {
        var a = SC.ownerActions({ kind: SC.editButtonKind(count), detailsEnabled: !!view.detailsEnabled,
          onEdit: function () { openEdit(station, n, view, ''); },
          onRemove: function (part) { askRemovePart(confirm, line, n, view, part); } });
        view.editButton = a.edit;
        view.moreButton = a.more;
        return a.el;
      },
      // #1306 M3: "Station details 4 of 6", the bar and a chip per missing
      // item, gone at 6 of 6 (decision 4). A chip is the My Mesh chip's
      // link (&edit=1&field=); a plain click opens Edit at that field here,
      // with the deep link's focus (openEdit), without reloading the page.
      meter: function (count) {
        var C = root.StationCompleteness;
        return C ? C.meterEl(document, count, n.public_key, { cls: 'sc-meter',
          onChip: function (field) { openEdit(station, n, view, field); } }) : null;
      }
    };
    drawStation(owner).then(function () {
      if (!view.alive || !body.isConnected) return;
      var ep = SC.editParams(location.hash);
      if (ep.edit) openEdit(station, n, view, ep.field);
      else if (view.focusEdit && view.editButton && lostFocus()) view.editButton.focus({ preventScroll: true });
      view.focusEdit = false;
      // The card above it has grown: show the "Saved." line again if it was
      // pushed under the bottom nav (review PR#1095 F7), unless the reader
      // has scrolled away from it since Save (#1914: the card can be late).
      var watch = view.savedWatch;
      stopSavedWatch(view);
      if (view.savedLine && view.savedLine.isConnected && (!watch || watch.wanted())) reveal(view.savedLine);
    });
  }

  // openEdit swaps the owner's card for the edit fields (a sheet on a
  // phone) and focuses field (StationCard.EDIT_FIELDS) or the first one.
  // view.edit = { panel, sheet, sheetTop, station, form, photoHost, field }
  // while open.
  function openEdit(station, n, view, field) {
    var SC = sc();
    if (!view.alive || !station || !station.parentNode) return;
    if (view.edit) { focusEditField(view.edit, field); return; }
    var panel = el('div', 'ac-edit');
    panel.setAttribute('data-testid', 'ac-edit');
    panel.setAttribute('role', 'group');
    panel.setAttribute('aria-labelledby', 'acEditTitle');
    var head = el('h5', 'ac-edit-title', 'Edit station');
    head.id = 'acEditTitle';
    panel.appendChild(head);
    var formHost = el('div', 'ac-edit-body');
    panel.appendChild(formHost);
    var ed = { panel: panel, sheet: null, sheetTop: 0, station: station, form: null, photoHost: null, field: field || '' };
    view.edit = ed;
    ed.form = renderEditForm(formHost, n, view);
    if (view.detailsEnabled) {
      // #1145: the owner's photo upload, drawn once the change log is read.
      var photoHost = el('div', 'ac-owner-photo');
      photoHost.setAttribute('data-testid', 'ac-owner-photo');
      photoHost.hidden = true;
      panel.appendChild(photoHost);
      ed.photoHost = photoHost;
      (view.photoState || Promise.resolve(null)).then(function (state) {
        if (!state || view.edit !== ed || !view.alive) return;
        renderOwnerPhoto(photoHost, n, view, state);
        refocusEditField(view, ed);
      });
    }
    if (onPhone()) {
      var dlg = el('dialog', 'sc-sheet');
      dlg.setAttribute('data-testid', 'station-edit-sheet');
      dlg.setAttribute('aria-labelledby', 'acEditTitle');
      dlg.appendChild(panel);
      // Esc closes the sheet (native: a cancel, then close); it must not
      // also reach the node page's own Esc (back to the list, nodes.js).
      dlg.addEventListener('keydown', function (e) { if (e.key === 'Escape') e.stopPropagation(); });
      // A close that a theme-refresh's move reopens at once (adopt()) is
      // not a Cancel.
      dlg.addEventListener('close', function () { if (!dlg.open && view.edit === ed) closeEdit(view, { focus: true }); });
      // Where the owner scrolled the sheet, for a re-render's move (adopt()):
      // a node taken out of the page loses its scroll. Read while it is in
      // the page only.
      dlg.addEventListener('scroll', function () { if (dlg.isConnected && dlg.open) ed.sheetTop = dlg.scrollTop; }, { passive: true });
      station.parentNode.insertBefore(dlg, station.nextSibling);
      ed.sheet = dlg;
      dlg.showModal();
    } else {
      station.parentNode.insertBefore(panel, station.nextSibling);
      station.hidden = true;
    }
    history.replaceState(null, '', SC.editHash(location.hash, true));
    var shown = ed.form.activate();
    focusEditField(ed, field);
    shown.then(function () { refocusEditField(view, ed); });
  }

  // closeEdit puts the card back and throws the edit fields away (Cancel
  // restores the values: the next Edit starts from what is in force).
  // o.focus gives the focus back to Edit; o.keepHash leaves the URL alone.
  function closeEdit(view, o) {
    var ed = view.edit;
    if (!ed) return;
    view.edit = null;
    disposeOwnerPhoto(view);
    if (ed.sheet) {
      if (ed.sheet.open) ed.sheet.close();
      ed.sheet.remove();
    } else {
      ed.panel.remove();
      ed.station.hidden = false;
    }
    var SC = sc();
    if (!(o && o.keepHash) && SC) history.replaceState(null, '', SC.editHash(location.hash, false));
    if (o && o.focus && view.editButton && view.editButton.isConnected) view.editButton.focus();
  }

  // focusEditField focuses an Edit field by its deep-link name, or the
  // first field, and remembers it (ed.focused). Photo is the photo block:
  // its first enabled button, or the block itself while the upload is off
  // (it says why); the first field until the block is drawn.
  function focusEditField(ed, field) {
    ed.field = field || '';
    var t = null;
    var ph = field === 'photo' && ed.photoHost && !ed.photoHost.hidden ? ed.photoHost : null;
    if (ph) {
      t = ph.querySelector('button:not([disabled])');
      if (!t) { ph.setAttribute('tabindex', '-1'); t = ph; }
    }
    if (!t) t = ed.form.fieldFor(field) || ed.form.first;
    ed.focused = t;
    if (t && t.focus) t.focus();
  }

  // refocusEditField moves the focus to the asked-for field once a field
  // that shows late is there: the photo button, the hardware picker, and
  // the Wh and W inputs, which show once /station has ticked that power
  // (review PR#1348 N1). Only while the focus is where Edit put it: a field
  // the owner went to keeps it.
  function refocusEditField(view, ed) {
    if (view.edit !== ed || !ed.field || document.activeElement !== ed.focused) return;
    focusEditField(ed, ed.field);
  }

  // renderEditForm fills host with the owner's edit fields: the hint, the
  // review line, the height and (with station details on) today's details
  // fields, pre-filled from what is in force, then Save and Cancel. Returns
  // { activate, fieldFor(name), first }.
  function renderEditForm(host, n, view) {
    var AS = root.AccountStation;
    var hint = el('p', 'ac-hint acst-owner-hint', ownerHintFor(view));
    hint.setAttribute('data-testid', 'acst-owner-hint');
    host.appendChild(hint);
    var review = el('p', 'acst-review', view.reviewText || '');
    review.setAttribute('data-testid', 'acst-review');
    review.hidden = !view.reviewText;
    host.appendChild(review);
    var form = el('form', 'ac-form ac-edit-form');
    form.noValidate = true;
    var input = textInput('ac-height', { inputmode: 'decimal', placeholder: '18.5' });
    input.className = 'input ac-height';
    form.appendChild(field('Antenna height above ground (m)', input,
      '0 to ' + maxHeight() + ' m, in steps of 0.1. To take it away, use \u22ef \u2192 Remove height.', 'acHeight'));
    input.setAttribute('aria-describedby', 'acHeightHint acEditStatus');
    var fields = view.detailsEnabled ? detailsFields(n, view) : null;
    if (fields) form.appendChild(fields.el);
    var actions = el('div', 'ac-row ac-submit-row ac-edit-actions');
    var save = el('button', 'btn btn-primary ac-submit', 'Save');
    save.type = 'submit';
    save.setAttribute('data-testid', 'ac-submit');
    var cancel = button('Cancel', 'btn btn-secondary ac-edit-cancel', { 'data-testid': 'ac-edit-cancel' });
    actions.appendChild(save);
    actions.appendChild(cancel);
    form.appendChild(actions);
    var status = el('div', 'ac-status');
    status.id = 'acEditStatus';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.setAttribute('data-testid', 'ac-edit-status');
    form.appendChild(status);
    host.appendChild(form);
    // The owner's height in force, unless the owner has typed already.
    var typed = false;
    input.addEventListener('input', function () { typed = true; });
    var before = Promise.all([loadStation(n, view), loadAntenna(n, view)]).then(function (rs) { return editBefore(rs[0], rs[1]); });
    before.then(function (b) { if (!typed && view.alive) input.value = b.heightRaw; });

    function fieldFor(name) {
      var f = fields && fields.focus;
      var shown = function (x) { return x && !x.closest('[hidden]'); };
      if (name === 'height') return input;
      if (!f) return null;
      if (name === 'hardware') return shown(f.hardware) ? f.hardware : null;
      if (name === 'antenna') return f.details;
      if (name === 'gain') return f.gain;
      if (name === 'contact') return f.contactPublic;
      // The battery and solar inputs show only with that power ticked.
      if (name === 'battery') return shown(f.batteryWh) ? f.batteryWh : fields.power.battery;
      if (name === 'solar') return shown(f.solarW) ? f.solarW : fields.power.solar;
      return null;
    }
    function fieldInput(name) { return name === 'height' ? input : fields && fields.focus[name]; }
    // An error about one field leaves the line once that field changes.
    form.addEventListener('input', function (e) {
      var f = status.getAttribute('data-field');
      if (f && status.getAttribute('data-kind') === 'error' && e.target === fieldInput(f)) setStatus(status, { text: '', kind: 'info' });
    });
    cancel.addEventListener('click', function () { closeEdit(view, { focus: true }); });
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (status.hasAttribute('data-busy')) return;
      save.disabled = true;
      cancel.disabled = true;
      status.setAttribute('data-busy', '');
      setStatus(status, { text: 'Saving\u2026', kind: 'info' });
      // The body is built once /station has answered: the inputs are
      // pre-filled from it by then, and a details set replaces every value
      // (review PR#1095 L1).
      before.then(function (b) {
        var built = editBody(b, { heightRaw: input.value, details: fields ? fields.read() : null });
        if (built.error) {
          setStatus(status, { text: built.error, kind: 'error', field: built.field });
          var f = fieldInput(built.field);
          if (f) f.focus();
          return;
        }
        var claim = built.body;
        return AS.save(n.public_key, claim, function () { return view.alive; }).then(function (res) {
          if (!view.alive) return;
          view.station = null;
          view.antenna = null;
          view.flash = AS.savedText(res.review);
          view.savedClaimId = ownerPhotoClaim(claim, res.requestId, view);
          view.focusEdit = true;
          // An edit that waits for review is in the change log the section
          // reads again: the photo block takes it from there (review
          // PR#1148 G1).
          renderOwnerSection(view.section, n, view);
        });
      }).then(null, function (err) {
        if (view.alive && status.isConnected) setStatus(status, { text: err.message, kind: 'error' });
      }).then(function () {
        status.removeAttribute('data-busy');
        if (save.isConnected) { save.disabled = false; cancel.disabled = false; }
      });
    });
    return {
      // activate starts the hardware list; it returns a promise of the
      // late fields shown (the hardware picker, the pre-filled power).
      activate: function () {
        if (!fields) return Promise.resolve();
        var done = function () {};
        return Promise.all([fields.activate(), fields.prefilled]).then(done, done);
      },
      fieldFor: fieldFor,
      first: input
    };
  }

  // askRemovePart is the ⋯ menu's inline confirm for one part ('height' or
  // 'details'): Yes sends the clear-only edit through the account link and
  // draws the section again with what it did on the owner's line; Cancel
  // sends nothing.
  function askRemovePart(box, line, n, view, part) {
    var AS = root.AccountStation;
    box.textContent = '';
    box.setAttribute('data-part', part);
    var q = el('p', 'ac-hint', AS.removePartAsk(part));
    q.id = 'acRemoveAsk';
    box.appendChild(q);
    var yes = button('Yes, remove', 'btn btn-primary', { 'data-testid': 'station-card-confirm-yes', 'aria-describedby': 'acRemoveAsk' });
    var no = button('Cancel', 'btn btn-secondary', { 'data-testid': 'station-card-confirm-no' });
    var row = el('div', 'ac-row ac-submit-row');
    row.appendChild(yes);
    row.appendChild(no);
    box.appendChild(row);
    var status = el('div', 'ac-status');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.setAttribute('data-testid', 'station-card-confirm-status');
    box.appendChild(status);
    box.hidden = false;
    setStatus(line, { text: '', kind: 'info' });
    yes.focus();
    no.addEventListener('click', function () {
      box.hidden = true;
      box.textContent = '';
      if (view.moreButton && view.moreButton.isConnected) view.moreButton.focus();
    });
    yes.addEventListener('click', function () {
      yes.disabled = true;
      no.disabled = true;
      setStatus(status, { text: 'Removing\u2026', kind: 'info' });
      AS.save(n.public_key, AS.removePartBody(part), function () { return view.alive; }).then(function (res) {
        if (!view.alive) return;
        view.station = null;
        view.antenna = null;
        view.flash = AS.removePartText(part, res.review);
        view.focusEdit = true;
        renderOwnerSection(view.section, n, view);
      }, function (err) {
        if (!view.alive) return;
        yes.disabled = false;
        no.disabled = false;
        setStatus(status, { text: err.message, kind: 'error' });
      });
    });
  }

  // renderEntry is the section's end for a viewer who does not own the
  // node (#1306): the "Is this your node?" line on a node with an owner,
  // and the claim stepper (#1306 M4) folded behind "Claim this node"
  // unless the owner is verified. The stepper is built on the first open;
  // view.openClaim (Start over) opens it at once, with the focus in it.
  // Its Cancel folds it again.
  function renderEntry(body, n, view, viewer) {
    var SC = sc(), OB = root.OwnerBadge;
    var tierOf = OB ? OB.tier : function () { return ''; };
    var mode = SC ? SC.claimForm(n, null, tierOf) : 'folded';
    var line = SC && OB ? SC.viewerLine(n, viewer, { tier: OB.tier, claimHref: OB.claimHref }) : null;
    if (line) {
      var p = el('p', 'sc-viewer-line', line.text + ' ');
      p.setAttribute('data-testid', 'station-card-viewer');
      var a = el('a', 'sc-viewer-link', line.linkText);
      a.href = line.href;
      p.appendChild(a);
      body.appendChild(p);
    }
    var open = !!view.openClaim;
    view.openClaim = false;
    if (mode === 'none') {
      // Start over took the focused button away: go on from the line.
      if (open) focusQuietly(body.querySelector('.sc-viewer-line') || body);
      return;
    }
    var toggle = button('Claim this node', 'btn btn-secondary ac-claim-open', {
      'data-testid': 'ac-claim-open', 'aria-expanded': 'false', 'aria-controls': 'acClaimForm'
    });
    var host = el('div', 'ac-claim-form');
    host.id = 'acClaimForm';
    host.hidden = true;
    body.appendChild(toggle);
    body.appendChild(host);
    var stepper = null;
    var route = SC ? SC.claimRoute(viewer, view.detailsEnabled) : { via: 'code', details: !!view.detailsEnabled };
    function setOpen(on) {
      if (on && !stepper) {
        stepper = renderStepper(host, n, view, route, function () {
          setOpen(false);
          toggle.focus({ preventScroll: true });
        });
      }
      host.hidden = !on;
      toggle.setAttribute('aria-expanded', String(on));
    }
    toggle.addEventListener('click', function () { setOpen(host.hidden); });
    if (open) {
      setOpen(true);
      focusQuietly(stepper.input);
    }
  }

  // renderRemove adds "Remove my station data" for an owner of a node
  // that sends no position: one tap asks, a second confirms, then one
  // clear-only edit goes through the account link.
  function renderRemove(body, n, view) {
    var AS = root.AccountStation;
    var box = el('div', 'acst-remove-box');
    var ask = button('Remove my station data', 'btn btn-secondary acst-remove', { 'data-testid': 'acst-remove' });
    var confirmRow = el('div', 'acst-remove-confirm-row');
    confirmRow.hidden = true;
    confirmRow.appendChild(el('p', 'ac-hint', 'This removes the antenna height and station details you gave for this node from this site. Remove them?'));
    var yes = button('Yes, remove', 'btn btn-primary', { 'data-testid': 'acst-remove-confirm' });
    var no = button('Cancel', 'btn btn-secondary', { 'data-testid': 'acst-remove-cancel' });
    var actions = el('div', 'ac-row ac-submit-row');
    actions.appendChild(yes);
    actions.appendChild(no);
    confirmRow.appendChild(actions);
    var status = el('div', 'ac-status');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.setAttribute('data-testid', 'acst-remove-status');
    box.appendChild(ask);
    box.appendChild(confirmRow);
    box.appendChild(status);
    body.appendChild(box);
    ask.addEventListener('click', function () {
      ask.hidden = true;
      confirmRow.hidden = false;
      focusQuietly(yes);
    });
    no.addEventListener('click', function () {
      confirmRow.hidden = true;
      ask.hidden = false;
      focusQuietly(ask);
    });
    yes.addEventListener('click', function () {
      yes.disabled = true;
      no.disabled = true;
      setStatus(status, { text: 'Removing\u2026', kind: 'info' });
      AS.save(n.public_key, AS.removeBody(!!view.detailsEnabled), function () { return view.alive; }).then(function (res) {
        if (!view.alive) return;
        view.station = null;
        view.antenna = null;
        confirmRow.hidden = true;
        ask.hidden = true;
        setStatus(status, AS.removedText(res.review));
      }, function (err) {
        if (!view.alive) return;
        yes.disabled = false;
        no.disabled = false;
        setStatus(status, { text: err.message, kind: 'error' });
      });
    });
  }

  // detailsText is a details set in one line, for the owner's change log.
  function detailsText(d, entries) {
    if (!d) return '';
    var out = [];
    var hwText = hardwareText(entries, typeof d.hardware === 'string' ? d.hardware : '', d.hardwareModel);
    if (hwText) out.push(hwText);
    else if (d.hardware) out.push(String(d.hardware) + (d.hardwareModel ? ' ' + String(d.hardwareModel) : ''));
    detailValues(d).forEach(function (r) { out.push(r[0].toLowerCase() + ' ' + r[1]); });
    out = out.concat(keptValues(d));
    if (typeof d.contactPublic === 'string' && d.contactPublic) out.push('public contact ' + d.contactPublic);
    return out.join(', ');
  }

  // field is one labelled control; `badge` is a visible tag inside the
  // label (and so in its accessible name), such as who can see the value.
  function field(labelText, control, hint, id, badge) {
    var row = el('div', 'ac-row');
    var lab = el('label', 'ac-label', labelText);
    if (badge) { lab.appendChild(document.createTextNode(' ')); lab.appendChild(el('span', 'ac-visibility', badge)); }
    lab.htmlFor = id;
    control.id = id;
    row.appendChild(lab);
    if (hint) {
      var h = el('p', 'ac-field-hint', hint);
      h.id = id + 'Hint';
      control.setAttribute('aria-describedby', h.id);
      row.appendChild(h);
    }
    row.appendChild(control);
    return row;
  }

  function selectOf(options, testid) {
    var sel = el('select', 'input ac-select');
    sel.appendChild(el('option', null, 'Not given')).value = '';
    options.forEach(function (o) { var opt = el('option', null, o[1]); opt.value = o[0]; sel.appendChild(opt); });
    sel.setAttribute('data-testid', testid);
    return sel;
  }

  // installationPicker is the details form's Installation row (#1150): a
  // native <select> with an optgroup per group, "Not given" first, and the
  // note field, shown only under Other (as the hardware model is).
  function installationPicker() {
    var box = el('div', 'ac-installation');
    var sel = el('select', 'input ac-select');
    sel.appendChild(el('option', null, 'Not given')).value = '';
    INSTALLATION_GROUPS.forEach(function (g) {
      var og = el('optgroup');
      og.label = g[0];
      g[1].forEach(function (o) { og.appendChild(el('option', null, o[1])).value = o[0]; });
      sel.appendChild(og);
    });
    sel.setAttribute('data-testid', 'ac-installation');
    box.appendChild(field('Installation', sel, 'Tower covers a church tower, water tower, silo or lattice mast.', 'acInstallation'));
    var note = textInput('ac-installation-note', { maxlength: '64' });
    note.className = 'input ac-installation-note';
    var noteRow = field('Installation note (optional)', note, 'Shown on the node page as you write it.', 'acInstallationNote');
    noteRow.hidden = true;
    box.appendChild(noteRow);
    function sync() { noteRow.hidden = sel.value !== INST_OTHER; }
    sel.addEventListener('change', sync);
    return {
      el: box, select: sel, note: note, noteRow: noteRow,
      // set is the /station pre-fill.
      set: function (inst, n) { sel.value = inst || ''; note.value = n || ''; sync(); },
      // read: the note under Other only.
      read: function () { return { installation: sel.value, installationNote: sel.value === INST_OTHER ? note.value : '' }; }
    };
  }

  function textInput(testid, opts) {
    var i = el('input', 'input');
    i.type = 'text';
    i.setAttribute('autocomplete', 'off');
    i.setAttribute('spellcheck', 'false');
    i.setAttribute('data-testid', testid);
    for (var k in opts || {}) i.setAttribute(k, opts[k]);
    return i;
  }

  // hardwarePicker is the details form's Hardware row (#1017): a search box
  // and a native <select> with an optgroup per MCU family, offering the
  // repeater-capable, non-retired catalogue entries and `other`, which
  // shows a free-text model field. Nothing is asked until activate() (the
  // details fields are shown): then the catalogue once per page and the
  // node's observer record once per view, whose reported model is offered
  // through Use for an empty field only. Without a catalogue the row stays
  // hidden and a pre-filled key is kept as it was.
  // #1302 M3: an entry with kits gets a Kit row of radios, nothing chosen
  // until the owner picks (one kit is chosen with an entry the owner picks,
  // and a search that names a kit, "P1-Pro", lands on its entry with the
  // kit chosen). onKit(kit or null) hears every choice: a kit, "Neither /
  // modified", or other hardware. The /station pre-fill and the observer's
  // Use show the row and choose nothing (review I1 on PR #1353).
  var SEARCH_DEBOUNCE_MS = 100;
  var KIT_NONE = 'Neither / modified';
  function hardwarePicker(n, view, onKit) {
    var box = el('div', 'ac-hardware');
    box.setAttribute('data-testid', 'ac-hardware-row');
    box.hidden = true;
    var row = el('div', 'ac-row');
    var lab = el('label', 'ac-label', 'Hardware');
    lab.htmlFor = 'acHardware';
    var search = el('input', 'input ac-hardware-search');
    search.type = 'search';
    search.setAttribute('placeholder', 'Search hardware\u2026');
    search.setAttribute('aria-label', 'Search hardware');
    search.setAttribute('aria-controls', 'acHardware');
    search.setAttribute('autocomplete', 'off');
    search.setAttribute('spellcheck', 'false');
    search.setAttribute('data-testid', 'ac-hardware-search');
    var sel = el('select', 'input ac-select ac-hardware-select');
    sel.id = 'acHardware';
    sel.setAttribute('data-testid', 'ac-hardware');
    row.appendChild(lab);
    row.appendChild(search);
    row.appendChild(sel);
    box.appendChild(row);
    var kitSet = el('fieldset', 'ac-fieldset ac-kit');
    kitSet.setAttribute('data-testid', 'ac-kit-row');
    kitSet.hidden = true;
    kitSet.appendChild(el('legend', 'ac-label', 'Kit'));
    var kitModes = el('div', 'ac-modes ac-kit-modes');
    kitModes.setAttribute('role', 'radiogroup');
    kitModes.setAttribute('aria-label', 'Kit');
    kitSet.appendChild(kitModes);
    // What the chosen kit filled in, next to the rows a phone tapped: the
    // fields themselves are further down the form (review N2 on PR #1353).
    var kitSum = el('p', 'ac-kit-summary');
    kitSum.setAttribute('data-testid', 'ac-kit-summary');
    kitSum.setAttribute('aria-live', 'polite');
    kitSum.hidden = true;
    kitSet.appendChild(kitSum);
    box.appendChild(kitSet);
    var offer = el('p', 'ac-hardware-offer');
    offer.setAttribute('data-testid', 'ac-hardware-offer');
    offer.hidden = true;
    var offerText = el('span', 'ac-hardware-offer-text');
    var use = button('Use', 'btn btn-secondary ac-hardware-use', { 'data-testid': 'ac-hardware-use' });
    offer.appendChild(offerText);
    offer.appendChild(use);
    box.appendChild(offer);
    var model = textInput('ac-hardware-model', { maxlength: '64' });
    model.className = 'input ac-hardware-model';
    var modelRow = field('Model name (not in the list)', model, 'Shown on the node page as you write it.', 'acHardwareModel');
    modelRow.hidden = true;
    box.appendChild(modelRow);

    var entries = null, pending = '', offerKey = '', started = false, timer = null, shown = Promise.resolve();
    var kitList = [], kitRadios = [];
    function sync() {
      modelRow.hidden = sel.value !== HW_OTHER;
      offer.hidden = !offerKey || !!sel.value;
    }
    // drawKits shows the Kit row for the selected entry, nothing chosen.
    function drawKits() {
      var H = hw();
      kitList = entries && sel.value ? H.kits(H.find(entries, sel.value)) : [];
      kitModes.textContent = '';
      kitRadios = [];
      kitList.map(function (k) { return [k.id, k.name]; }).concat(kitList.length ? [['', KIT_NONE]] : []).forEach(function (o) {
        var l = el('label', 'ac-mode');
        var r = el('input');
        r.type = 'radio'; r.name = 'acKit'; r.value = o[0];
        r.setAttribute('data-testid', 'ac-kit-' + (o[0] || 'none'));
        l.appendChild(r);
        l.appendChild(document.createTextNode(' ' + o[1]));
        kitModes.appendChild(l);
        kitRadios.push(r);
      });
      kitSet.hidden = !kitList.length;
    }
    function kitById(id) {
      for (var i = 0; i < kitList.length; i++) if (kitList[i].id === id) return kitList[i];
      return null;
    }
    // chooseKit ticks a kit's radio as the owner would, so the form hears it.
    function chooseKit(id) {
      for (var i = 0; i < kitRadios.length; i++) {
        if (kitRadios[i].value !== id || kitRadios[i].checked) continue;
        kitRadios[i].checked = true;
        kitRadios[i].dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
    kitModes.addEventListener('change', function (e) {
      if (e.target && e.target.name === 'acKit' && e.target.checked && onKit) onKit(kitById(e.target.value));
    });
    // A search that leaves one entry and names one of its kits chooses both,
    // once: typing on in the same search does not undo the owner's later
    // choice of another kit.
    var searchChose = '';
    function kitFromSearch() {
      var H = hw();
      var found = H.filter(H.pickable(entries, sel.value), search.value).filter(function (x) { return x.key !== HW_OTHER; });
      var kit = found.length === 1 && H.searchKit(found[0], search.value);
      var tag = kit ? found[0].key + '/' + kit.id : '';
      if (tag === searchChose) return;
      searchChose = tag;
      if (!kit) return;
      if (sel.value !== found[0].key) {
        sel.value = found[0].key;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      }
      chooseKit(kit.id);
    }
    // rebuild fills the select for the current search, keeping cur (the
    // selected key) in the list: at most 61 options plus a retired value.
    function rebuild(cur) {
      var H = hw();
      var base = H.pickable(entries, cur);
      var hit = {};
      H.filter(base, search.value).forEach(function (x) { hit[x.key] = true; });
      var list = base.filter(function (x) { return hit[x.key] || x.key === cur; });
      sel.textContent = '';
      sel.appendChild(el('option', null, 'Not given')).value = '';
      H.groups(list).forEach(function (g) {
        var og = el('optgroup');
        og.label = g.label;
        g.entries.forEach(function (x) { og.appendChild(el('option', null, H.optionLabel(x))).value = x.key; });
        sel.appendChild(og);
      });
      sel.value = cur || '';
      sync();
    }
    search.addEventListener('input', function () {
      clearTimeout(timer);
      timer = setTimeout(function () {
        timer = null;
        if (!entries) return;
        rebuild(sel.value);
        kitFromSearch();
      }, SEARCH_DEBOUNCE_MS);
    });
    // Another entry: its kits, nothing chosen unless the owner picked an
    // entry with just one (kitOnEntry); what the last kit filled in
    // follows (onKit).
    var viaUse = false;
    sel.addEventListener('change', function () {
      sync();
      drawKits();
      var id = kitOnEntry(kitList, viaUse ? 'use' : 'pick');
      if (id) chooseKit(id);
      else if (onKit) onKit(null);
    });
    use.addEventListener('click', function () {
      if (!entries || !offerKey || sel.value) return; // only an empty field
      search.value = '';
      rebuild(offerKey);
      viaUse = true;
      try { sel.dispatchEvent(new Event('change', { bubbles: true })); } finally { viaUse = false; }
      sel.focus();
    });
    return {
      el: box,
      // set is the /station pre-fill.
      set: function (key, m) {
        pending = key || '';
        model.value = m || '';
        if (entries) { rebuild(pending); drawKits(); }
      },
      // activate loads the list; it returns a promise of the picker shown.
      activate: function () {
        var H = hw();
        if (started || !H) return shown;
        started = true;
        shown = H.load().then(function (list) {
          if (!view.alive) return;
          if (!list) { started = false; return; }
          entries = list;
          box.hidden = false;
          rebuild(sel.value || pending);
          drawKits();
          loadObserver(n, view).then(function (obs) {
            var o = view.alive && observerPrefill(obs, entries);
            if (!o) return;
            offerKey = o.key;
            offerText.textContent = o.text;
            sync();
          });
        });
      },
      // kitSummary shows text under the Kit rows ('' hides it); with
      // show, scrolled into view clear of the fixed bars.
      kitSummary: function (text, show) {
        kitSum.textContent = text;
        kitSum.hidden = !text;
        if (show) reveal(kitSum);
      },
      // read: the visible fields only; the model under `other` only.
      read: function () {
        var key = entries ? sel.value : pending;
        return { hardware: key, hardwareModel: key === HW_OTHER ? model.value : '' };
      },
      focus: { hardware: sel, hardwareModel: model }
    };
  }

  // mahOffer is the #1300 suggestion under the battery input: what the
  // typed number gives in Wh if it is mAh, and a button that puts that in
  // the field. It never changes the field by itself. Returns its update.
  function mahOffer(row, inp) {
    var box = el('div', 'ac-mah');
    box.id = inp.id + 'Mah';
    box.setAttribute('data-testid', 'ac-battery-mah');
    box.setAttribute('aria-live', 'polite');
    var text = el('span', 'ac-mah-text');
    var use = button('', 'btn btn-secondary ac-mah-use', { 'data-testid': 'ac-battery-mah-use' });
    box.appendChild(text);
    box.appendChild(use);
    row.appendChild(box);
    inp.setAttribute('aria-describedby', (inp.getAttribute('aria-describedby') || '') + ' ' + box.id);
    var sg = null;
    function update() {
      sg = mahSuggestion(inp.value);
      box.hidden = !sg;
      box.setAttribute('data-kind', sg && sg.blocking ? 'warn' : 'info');
      text.textContent = mahSuggestionText(sg);
      use.textContent = sg ? 'Use ' + sg.wh.toFixed(1) + ' Wh' : '';
    }
    inp.addEventListener('input', update);
    use.addEventListener('click', function () {
      if (!sg) return;
      inp.value = sg.wh.toFixed(1);
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      inp.focus({ preventScroll: true });
    });
    update();
    return update;
  }

  // detailsFields builds the details "Set" fields. The public values are
  // pre-filled from /station once it answers, each unless the owner has
  // already touched it; the administrator contact always starts empty (N5).
  function detailsFields(n, view) {
    var wrap = el('div', 'ac-details');
    wrap.setAttribute('data-testid', 'ac-details-fields');
    var hwp = hardwarePicker(n, view, function (kit) { kitChosen(kit); });
    wrap.appendChild(hwp.el);
    var type = selectOf(ANTENNA_TYPES, 'ac-antenna-type');
    wrap.appendChild(field('Antenna type', type, null, 'acAntennaType'));
    var gain = textInput('ac-gain', { inputmode: 'decimal', placeholder: '6.0' });
    gain.className = 'input ac-gain';
    wrap.appendChild(field('Antenna gain (dBi)', gain, GAIN_MIN + ' to ' + GAIN_MAX + ' dBi, in steps of 0.1.', 'acGain'));
    var powerSet = el('fieldset', 'ac-fieldset ac-power');
    powerSet.appendChild(el('legend', 'ac-label', 'Power (choose any)'));
    var powerBoxes = {};
    var powerRow = el('div', 'ac-modes');
    POWER.forEach(function (p) {
      var l = el('label', 'ac-mode');
      var c = el('input');
      c.type = 'checkbox'; c.value = p[0];
      c.setAttribute('data-testid', 'ac-power-' + p[0]);
      l.appendChild(c);
      l.appendChild(document.createTextNode(' ' + p[1]));
      powerRow.appendChild(l);
      powerBoxes[p[0]] = c;
    });
    powerSet.appendChild(powerRow);
    wrap.appendChild(powerSet);
    var inst = installationPicker();
    wrap.appendChild(inst.el);
    // The radio, direction and power values (#1017 M3), each shown only
    // where the server's rules let it apply.
    var radio = el('fieldset', 'ac-fieldset ac-radio');
    radio.appendChild(el('legend', 'ac-label', 'Radio and power (optional)'));
    var sfInputs = {}, sfRows = {}, syncMah = null, kitNotes = {};
    STATION_FIELDS.forEach(function (f) {
      var inp = textInput('ac-' + f[0], { inputmode: f[3] < 0 ? 'text' : (f[5] === 1 ? 'numeric' : 'decimal'), placeholder: f[6] });
      inp.className = 'input ac-num';
      var id = 'ac' + f[0].charAt(0).toUpperCase() + f[0].slice(1);
      var battery = f[0] === 'batteryWh';
      var row = field(f[1] + ' (' + f[2] + ')', inp, battery ? BATTERY_WH_HINT : null, id);
      if (battery) {
        row.appendChild(row.querySelector('.ac-field-hint')); // under the input
        syncMah = mahOffer(row, inp);
      }
      if (f[0] === 'batteryWh' || f[0] === 'solarW') {
        // #1302 M3: where a value the kit filled in comes from, right under it.
        var note = el('p', 'ac-kit-note');
        note.id = id + 'Kit';
        note.hidden = true;
        note.setAttribute('data-testid', 'ac-kit-note-' + f[0]);
        row.insertBefore(note, inp.nextSibling);
        inp.setAttribute('aria-describedby', ((inp.getAttribute('aria-describedby') || '') + ' ' + note.id).trim());
        kitNotes[f[0]] = note;
        // The owner's edit makes the value theirs: the note goes.
        inp.addEventListener('input', function () { kitAuto[f[0]] = false; note.hidden = true; note.textContent = ''; });
      }
      sfInputs[f[0]] = inp;
      sfRows[f[0]] = row;
      radio.appendChild(row);
    });
    wrap.appendChild(radio);
    function syncShown() {
      var ticked = {};
      POWER.forEach(function (p) { ticked[p[0]] = powerBoxes[p[0]].checked; });
      var shown = stationFieldsShown(type.value, ticked);
      STATION_FIELDS.forEach(function (f) { sfRows[f[0]].hidden = !shown[f[0]]; });
    }
    type.addEventListener('change', syncShown);
    powerSet.addEventListener('change', syncShown);
    syncShown();
    var pub = textInput('ac-contact-public', { maxlength: '64' });
    pub.className = 'input ac-contact';
    var pubRow = field('Public contact (optional)', pub, 'Shown publicly to everyone on this node\u2019s page.', 'acContactPublic', 'Shown publicly');
    pubRow.classList.add('ac-contact-public');
    wrap.appendChild(pubRow);
    var adm = textInput('ac-contact-admin', { maxlength: '64' });
    adm.className = 'input ac-contact';
    var admRow = field('Contact for this site\u2019s administrator (optional)', adm,
      'Only visible to this site\u2019s administrators, never shown publicly. Deleted when these details are replaced, removed, rejected, withdrawn or expire.',
      'acContactAdmin', 'Admin only');
    admRow.classList.add('ac-contact-admin');
    wrap.appendChild(admRow);
    wrap.appendChild(el('p', 'ac-field-hint ac-replace-note', 'Saving details replaces all of them: an administrator contact you leave empty is removed.'));
    // #1017 M5/M6: new details drop the node's photos unless they keep them;
    // offered only when the node has photos, and ticked.
    var keepRow = el('label', 'ac-mode ac-keep-photos');
    var keep = el('input');
    keep.type = 'checkbox';
    keep.checked = true;
    keep.setAttribute('data-testid', 'ac-keep-photos');
    var keepText = el('span');
    keepRow.appendChild(keep);
    keepRow.appendChild(keepText);
    keepRow.hidden = true;
    wrap.appendChild(keepRow);
    var stationKnown = false;

    // Each input is pre-filled from /station unless the owner has already
    // touched that input (#1017 M4, M3 review nit 3; #1018 M2d): typing in
    // one field before /station answers must not leave the others empty,
    // since a details set replaces every value.
    var touched = [];
    function touch(e) { if (e.target && touched.indexOf(e.target) < 0) touched.push(e.target); }
    function untouched(inp) { return touched.indexOf(inp) < 0; }
    wrap.addEventListener('input', touch);
    wrap.addEventListener('change', touch);
    // An edited value or a power box (both fire input) can change what
    // the Kit row's summary lists.
    wrap.addEventListener('input', function () { syncKitSummary(false); });

    // #1302 M3: a kit fills battery and solar by applyKit's rules; the
    // values and ticks it made stay "auto" until the owner changes them.
    var kitAuto = { batteryWh: false, solarW: false }, powerAuto = { battery: false, solar: false };
    var curKit = null;
    // syncKitSummary lists, in the Kit row, the kit's values still shown
    // as filled: auto, with their box ticked.
    function syncKitSummary(show) {
      var H = hw();
      var shownAuto = KIT_FIELDS.filter(function (fb) { return kitAuto[fb[0]] && powerBoxes[fb[1]].checked; }).map(function (fb) { return fb[0]; });
      hwp.kitSummary(H && curKit ? H.kitSummary(curKit, shownAuto) : '', show);
    }
    function kitChosen(kit) {
      var st = { values: {}, touched: {}, auto: kitAuto, power: {}, powerAuto: powerAuto,
        powerTouched: POWER.some(function (p) { return !untouched(powerBoxes[p[0]]); }) };
      KIT_FIELDS.forEach(function (fb) {
        st.values[fb[0]] = sfInputs[fb[0]].value;
        st.touched[fb[0]] = !untouched(sfInputs[fb[0]]);
        st.power[fb[1]] = powerBoxes[fb[1]].checked;
      });
      var H = hw();
      var r = applyKit(st, kit, H && H.kitNote);
      curKit = kit;
      Object.keys(r.set).forEach(function (f) { sfInputs[f].value = r.set[f]; });
      Object.keys(r.tick).forEach(function (b) { powerBoxes[b].checked = r.tick[b]; });
      kitAuto = r.auto;
      powerAuto = r.powerAuto;
      KIT_FIELDS.forEach(function (fb) {
        kitNotes[fb[0]].textContent = r.notes[fb[0]];
        kitNotes[fb[0]].hidden = !r.notes[fb[0]];
      });
      syncMah();
      syncShown();
      syncKitSummary(true);
    }
    var prefilled = loadStation(n, view).then(function (r) {
      // Keep the node's photos unless the owner unticks the box; until
      // /station answers, or when it fails, the photos are kept, since an
      // unknown photo count must not delete them (review PR#1102 F6).
      stationKnown = !!r;
      var shown = photosOf(r).length;
      keepText.textContent = ' Keep the ' + (shown === 1 ? 'photo' : shown + ' photos') + ' shown on this node’s page';
      keepRow.hidden = !shown;
      if (!view.alive || !r || !r.details) return;
      var pf = stationPrefill(r);
      if (untouched(type)) type.value = pf.antennaType;
      if (untouched(gain)) gain.value = pf.gainRaw;
      // A kit's fill and ticks made before /station answered stay (#1302).
      POWER.forEach(function (p) { if (untouched(powerBoxes[p[0]]) && !powerAuto[p[0]]) powerBoxes[p[0]].checked = !!pf.power[p[0]]; });
      if (untouched(inst.select) && untouched(inst.note)) inst.set(pf.installation, pf.installationNote);
      if (untouched(pub)) pub.value = pf.contactPublic;
      if (untouched(hwp.focus.hardware) && untouched(hwp.focus.hardwareModel)) hwp.set(pf.hardware, pf.hardwareModel);
      var kept = keptStationFields(r);
      STATION_FIELDS.forEach(function (f) {
        if (!untouched(sfInputs[f[0]]) || kitAuto[f[0]]) return;
        var v = kept[f[0]];
        sfInputs[f[0]].value = isNum(v) ? (f[5] === 1 ? String(v) : v.toFixed(1)) : '';
      });
      syncMah();
      syncShown();
    });
    return {
      el: wrap,
      read: function () {
        var power = {};
        POWER.forEach(function (p) { power[p[0]] = powerBoxes[p[0]].checked; });
        var shown = stationFieldsShown(type.value, power);
        var stationRaw = {};
        STATION_FIELDS.forEach(function (f) { if (shown[f[0]]) stationRaw[f[0]] = sfInputs[f[0]].value; });
        return Object.assign({ antennaType: type.value, gainRaw: gain.value, power: power,
          contactPublic: pub.value, contactAdmin: adm.value, stationRaw: stationRaw,
          keepPhotos: keepPhotosChoice(stationKnown, !keepRow.hidden, keep.checked) }, inst.read(), hwp.read());
      },
      activate: hwp.activate,
      prefilled: prefilled,
      power: powerBoxes,
      focus: Object.assign({ gain: gain, contactPublic: pub, contactAdmin: adm, details: type, hardware: hwp.focus.hardware, hardwareModel: hwp.focus.hardwareModel,
        installationNote: inst.note }, sfInputs)
    };
  }

  // The owner hint under review (review PR#1148 round 3 N2, J1, J2). Until
  // /history has answered, the hint makes no promise either way: a link
  // that may be held must not first read "used straight away".
  function ownerHintFor(view) {
    var AS = root.AccountStation;
    return view.reviewKnown ? AS.ownerHint(view.link, view.review) : AS.ownerHintPending(view.link);
  }

  // applyOwnerReview is the /history answer: the review line and the hint.
  function applyOwnerReview(body, view, text, review) {
    view.reviewKnown = true;
    view.review = review;
    // Edit's panel is built later, on Edit (#1306 M2): it reads the line
    // from here.
    view.reviewText = text || '';
    var line = body.querySelector('.acst-review');
    if (line) { line.textContent = text; line.hidden = !text; }
    var hint = body.querySelector('.acst-owner-hint');
    if (hint) hint.textContent = ownerHintFor(view);
  }

  // settleOwnerHint ends the neutral state when /history failed: the
  // server decides on save anyway, so the default hint is shown.
  function settleOwnerHint(body, view, answer) {
    if (view.reviewKnown) return;
    applyOwnerReview(body, view, '', (answer && answer.review) || '');
  }

  // ── The "Claim this node" stepper (#1306 M4) ─────────────────────────────
  // For a viewer who does not own the node (no owner, or a self-reported
  // one a verified claim can upgrade): 1. the antenna height (decision 7;
  // with accounts off the station details too, open question C), 2. Get
  // code, 3. the code in the name and an advert (renderClaim). The route
  // is StationCard.claimRoute's: a signed-in viewer gets the account link
  // code, which links the node and then saves the height through the link
  // (open question A); anyone else the anonymous claim. The steps follow
  // StationCard.claimStep. Step 1's body is stepOneBody's (buildClaimBody,
  // the one body builder). onCancel closes the stepper (renderEntry).
  var HEIGHT_HINT = 'From the ground to the antenna, in metres: 0 to 100, in steps of 0.1.';
  var GET_CODE_HINT = 'Get code asks this site for a short code. You then put it in the node’s name and send an advert: that proves you control the node.';

  function claimIntro(route) {
    if (route.via === 'link') {
      return 'Prove that you control this node and it is linked to your account. Start with the antenna height: terrain profiles use it instead of an estimate. ' +
        'You add the station details and a photo from Edit afterwards.';
    }
    if (route.details) {
      return 'Tell this site how high this node’s antenna is and how the station is built. Terrain profiles use the height instead of an estimate; the station details are shown on this page.';
    }
    return 'Tell this site how high this node’s antenna is. Terrain profiles use it instead of an estimate.';
  }

  // stepIndicator is the "1 · 2 · 3" row: the current step has
  // aria-current="step", the ones before it are done.
  function stepIndicator(labels) {
    var ol = el('ol', 'ac-stepper-steps');
    ol.setAttribute('aria-label', 'Claim steps');
    ol.setAttribute('data-testid', 'ac-step-indicator');
    var items = labels.map(function (text, i) {
      var li = el('li', 'ac-stepper-step');
      li.setAttribute('data-step', String(i + 1));
      li.appendChild(el('span', 'ac-stepper-num', String(i + 1)));
      li.appendChild(el('span', 'ac-stepper-label', text));
      ol.appendChild(li);
      return li;
    });
    return {
      el: ol,
      set: function (step) {
        ol.setAttribute('data-current', String(step));
        items.forEach(function (li, i) {
          li.classList.toggle('is-done', i + 1 < step);
          if (i + 1 === step) li.setAttribute('aria-current', 'step');
          else li.removeAttribute('aria-current');
        });
      }
    };
  }

  // claimShell is the stepper's frame: the indicator and the stage the
  // step draws in. A claim resumed from ?claim= draws in it at step 3.
  function claimShell(host, details, step) {
    host.textContent = '';
    var wrap = el('div', 'ac-stepper');
    wrap.setAttribute('data-testid', 'ac-stepper');
    var ind = stepIndicator(sc() ? sc().claimStepLabels(details) : ['', '', '']);
    wrap.appendChild(ind.el);
    var stage = el('div', 'ac-stage');
    wrap.appendChild(stage);
    host.appendChild(wrap);
    function set(s) { wrap.setAttribute('data-step', String(s)); ind.set(s); }
    set(step);
    return { wrap: wrap, stage: stage, set: set };
  }

  function renderStepper(host, n, view, route, onCancel) {
    var SC = sc(), AS = root.AccountStation;
    disposeUploaders(view);
    var details = !!route.details;
    var shell = claimShell(host, details, 1);
    var stage = shell.stage;
    var step = 1;
    stage.appendChild(el('p', 'ac-hint', claimIntro(route)));
    if (route.signInHint) {
      var hint = el('p', 'ac-hint ac-signin-hint');
      hint.setAttribute('data-testid', 'ac-signin-hint');
      var a = el('a', 'ac-signin-link', 'Sign in first');
      a.href = '#/account';
      hint.appendChild(a);
      hint.appendChild(document.createTextNode(' to add the station details and a photo later without a second code.'));
      stage.appendChild(hint);
    }
    var form = el('form', 'ac-form');
    form.noValidate = true;
    var one = el('div', 'ac-step');
    one.setAttribute('data-testid', 'ac-step-1');
    var input = el('input', 'input ac-height');
    input.type = 'text';
    input.setAttribute('inputmode', 'decimal');
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('placeholder', '18.5');
    input.setAttribute('data-testid', 'ac-height');
    var row = field('Antenna height above ground (m)' + (details ? ' (optional)' : ''), input, HEIGHT_HINT, 'acHeight');
    input.setAttribute('aria-describedby', 'acHeightHint acFormStatus');
    one.appendChild(row);
    var fields = null, touched = false;
    if (details) {
      fields = detailsFields(n, view);
      one.appendChild(fields.el);
      // Details go only once one of their fields is touched (stepOneBody);
      // the hardware search box changes no value.
      fields.el.addEventListener('input', function (e) { if (!e.target.classList.contains('ac-hardware-search')) touched = true; });
      fields.el.addEventListener('change', function () { touched = true; });
      fields.activate();
    }
    form.appendChild(one);
    var two = el('div', 'ac-step');
    two.setAttribute('data-testid', 'ac-step-2');
    var summary = el('p', 'ac-what ac-summary');
    summary.setAttribute('data-testid', 'ac-summary');
    two.appendChild(summary);
    two.appendChild(el('p', 'ac-hint', GET_CODE_HINT));
    form.appendChild(two);
    var actions = el('div', 'ac-row ac-submit-row ac-step-actions');
    var back = button('Back', 'btn btn-secondary ac-back', { 'data-testid': 'ac-back' });
    var next = el('button', 'btn btn-primary ac-next', 'Next');
    next.type = 'submit';
    next.setAttribute('data-testid', 'ac-next');
    var submit = el('button', 'btn btn-primary ac-submit', 'Get code');
    submit.type = 'submit';
    submit.setAttribute('data-testid', 'ac-submit');
    var cancel = button('Cancel', 'btn btn-secondary ac-cancel', { 'data-testid': 'ac-cancel' });
    actions.appendChild(back);
    actions.appendChild(next);
    actions.appendChild(submit);
    actions.appendChild(cancel);
    form.appendChild(actions);
    var status = el('div', 'ac-status');
    status.id = 'acFormStatus';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.setAttribute('data-testid', 'ac-form-status');
    form.appendChild(status);
    stage.appendChild(form);

    var claim = null;
    function show(s) {
      step = s;
      shell.set(s);
      one.hidden = s !== 1;
      two.hidden = s !== 2;
      back.hidden = s !== 2;
      next.hidden = s !== 1;
      submit.hidden = s !== 2;
    }
    show(1);
    function fieldInput(name) { return name === 'height' ? input : fields && fields.focus[name]; }
    // An error about one field leaves the line once that field changes,
    // typed or filled by "Use … Wh" (review PR#1323 N3).
    form.addEventListener('input', function (e) {
      var f = status.getAttribute('data-field');
      if (f && status.getAttribute('data-kind') === 'error' && e.target === fieldInput(f)) setStatus(status, { text: '', kind: 'info' });
    });
    back.addEventListener('click', function () {
      show(SC.claimStep(step, 'back'));
      setStatus(status, { text: '', kind: 'info' });
      input.focus({ preventScroll: true });
    });
    cancel.addEventListener('click', function () {
      if (SC.claimStep(step, 'cancel') !== 0) return;
      // The typed values stay for the next open, which starts at step 1.
      show(1);
      setStatus(status, { text: '', kind: 'info' });
      if (onCancel) onCancel();
    });
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (status.hasAttribute('data-busy')) return;
      if (step === 1) {
        var built = stepOneBody({ heightRaw: input.value, details: fields ? fields.read() : null, detailsTouched: touched }, details);
        if (built.error) {
          setStatus(status, { text: built.error, kind: 'error', field: built.field });
          var f = fieldInput(built.field);
          if (f) f.focus();
          return;
        }
        claim = built.body;
        summary.textContent = stepSummary(claim, route.via);
        setStatus(status, { text: '', kind: 'info' });
        show(SC.claimStep(step, 'next'));
        submit.focus({ preventScroll: true });
        return;
      }
      if (step === 2 && claim) getCode(claim);
    });

    // getCode is step 2: the link code (signed in) or the anonymous claim.
    function getCode(body) {
      submit.disabled = true;
      back.disabled = true;
      cancel.disabled = true;
      status.setAttribute('data-busy', '');
      setStatus(status, { text: 'Asking for a code…', kind: 'info' });
      var link = route.via === 'link';
      var asked = link ? AS.issueLink(n.public_key).then(function (res) {
        var nodes = res && Array.isArray(res.nodes) ? res.nodes : [];
        var node = nodes.filter(function (x) { return x && String(x.pubkey || '').toLowerCase() === String(n.public_key).toLowerCase(); })[0] || {};
        return res && { requestId: res.requestId, code: res.code, expiresAt: res.expiresAt, suggestedName: node.suggestedName, nameBudgetBytes: node.nameBudgetBytes };
      }) : request('POST', '/nodes/' + encodeURIComponent(n.public_key) + '/antenna-claims', { body: body });
      asked.then(function (res) {
        if (!view.alive || !res || !ID_RE.test(res.requestId) || !CODE_RE.test(res.code)) {
          if (view.alive) setStatus(status, { text: 'The server sent an unexpected answer.', kind: 'error' });
          return;
        }
        var info = storedInfo({
          kind: link ? 'link' : '', code: res.code, suggestedName: String(res.suggestedName || res.code), expiresAt: res.expiresAt,
          budget: res.nameBudgetBytes > 0 ? res.nameBudgetBytes : NAME_BUDGET,
          heightM: body.heightM, parts: partsOf(body), originalName: n.name || ''
        });
        remember(res.requestId, info);
        history.replaceState(null, '', claimHash(n.public_key, res.requestId, link ? 'link' : ''));
        show(SC.claimStep(step, 'issued'));
        renderClaim(stage, n, view, res.requestId, info);
        // The form is gone: go on from what the claim is.
        if (lostFocus()) focusQuietly(stage.querySelector('.ac-what'));
      }, function (err) {
        setStatus(status, { text: link ? linkIssueError(err) : claimIssueError(err, body), kind: 'error' });
      }).then(function () {
        status.removeAttribute('data-busy');
        submit.disabled = false;
        back.disabled = false;
        cancel.disabled = false;
      });
    }
    return { input: input };
  }

  // claimIssueError is the anonymous claim's refusal in the claimant's words.
  function claimIssueError(err, body) {
    var s = err && err.status;
    if (s === 429) return 'Too many claims right now. Please try again later.';
    if (s === 403) return body && body.details ? 'Station details are closed on this site.' : 'Antenna height claims are closed on this site.';
    if (s === 404) return 'This node cannot take a claim (it may have no position).';
    if (s === 503) return 'The claim queue is full. Please try again later.';
    return (err && err.message) || 'That did not work. Please try again.';
  }

  // linkIssueError is the link code's refusal (the Account page's words).
  function linkIssueError(err) {
    if (err && err.status === 401) return 'You are signed out. Sign in on the Account page and try again.';
    var AL = root.AccountLinks;
    return AL ? AL.issueError(err) : (err && err.message) || 'The code could not be issued.';
  }

  // finishLink runs once the link code reads linked: the height kept with
  // the claim is saved through the new link (AccountStation.save), the
  // account is read again so the viewer is this node's owner, and the
  // section is drawn again as the owner's card with Edit, under the
  // linkedText line. The claim is forgotten and its id leaves the link.
  // When the account read again does not show the link (the session
  // ended, or the read failed), the line says so and Start over (fresh)
  // works again.
  function finishLink(n, view, id, info, line, fresh) {
    var AS = root.AccountStation, A = root.Account;
    var pk = n.public_key;
    var height = info && typeof info.heightM === 'number';
    if (height) setStatus(line, { text: 'Proven: the node is linked to your account. Saving your antenna height…', kind: 'info' });
    var saved = !height ? Promise.resolve(null) : AS.save(pk, { heightM: info.heightM }, function () { return view.alive; }).then(function (res) {
      return { saved: true, review: (res && res.review) || '' };
    }, function (err) { return { saved: false, error: err && err.message }; });
    saved.then(function (out) {
      forget(id);
      var again = A && A.refresh ? A.refresh() : Promise.resolve(null);
      return again.then(function () { return out; }, function () { return out; });
    }).then(function (out) {
      if (!view.alive) return;
      var flash = linkedText(info, out);
      if (view.poller) view.poller.cancel();
      history.replaceState(null, '', claimHash(pk, null));
      if (!A || !A.linkFor(pk)) {
        setStatus(line, { text: flash.text + ' ' + ACCOUNT_NOT_READ, kind: flash.kind === 'success' ? 'info' : flash.kind });
        if (fresh) fresh.disabled = false;
        return;
      }
      view.station = null;
      view.antenna = null;
      view.flash = flash;
      view.focusEdit = true;
      renderOwnerSection(view.section, n, view);
    });
  }

  // ownerPhotoClaim is the claim id an owner's saved edit offers a photo
  // for (#1017 M6, review PR#1102 F4): the edit's request id is its claim
  // row's id, which the photo upload takes while it sets station details;
  // null without details or with photos off.
  function ownerPhotoClaim(claim, requestId, cfg) {
    return claim && claim.details && cfg && cfg.photosEnabled && ID_RE.test(String(requestId || '')) ? String(requestId) : null;
  }

  // ── The owner's permanent photo upload (#1145) ──────────────────────────
  // Owner decision 2026-12-04: a signed-in owner adds a photo any time, with
  // no upload window and no Save first. Shown with photos on to every owner
  // the account is linked to; enabled for a verified link while the node
  // has station details in force (a /station answer with details), else
  // disabled with the reason. The server decides again.
  var OWNER_PHOTO_NO_DETAILS = 'Save station details first.';
  var OWNER_PHOTO_SELF_REPORTED = 'Adding a photo at any time needs a verified link (proven by an advert). You can add one right after saving station details.';
  var OWNER_PHOTO_IN_REVIEW = 'Your new station details wait for the administrator. A photo you add here goes with them.';
  var OWNER_PHOTO_IN_REVIEW_BELOW = 'Your new station details wait for the administrator. Add a photo with them under \u201cSent to the administrator\u201d below.';
  var OWNER_PHOTO_HELD = 'Station details for this node wait for the administrator. A photo can be added once they are decided.';
  // held (AccountStation.heldDetailsEdit of the change log the page reads
  // anyway): an owner's edit that sets or clears details waits for review
  // (probation or an objection), the viewer's or a co-owner's (owner
  // decision 2026-12-04). Its approval replaces the details in force and
  // their photos, and the server refuses a photo on them meanwhile (409,
  // review PR#1148 G1). The permanent button gives way to a note, with or
  // without details in force, naming no other owner; when the viewer's own
  // details set waits, the state names it (claimId) and the block offers
  // its own upload instead. From the data, not the view: a reload or a way
  // back shows the same.
  function ownerPhotoState(link, station, cfg, held) {
    if (!link || !cfg || !cfg.photosEnabled) return { show: false, enabled: false, reason: '' };
    if (held) {
      var claimId = held.mine && ID_RE.test(String(held.requestId || '')) ? String(held.requestId) : '';
      return { show: true, enabled: false, reason: claimId ? OWNER_PHOTO_IN_REVIEW : OWNER_PHOTO_HELD, note: true, claimId: claimId };
    }
    if (link.tier !== 'verified') return { show: true, enabled: false, reason: OWNER_PHOTO_SELF_REPORTED };
    var d = station && !station.stale && station.details;
    if (!d || typeof d !== 'object') return { show: true, enabled: false, reason: OWNER_PHOTO_NO_DETAILS };
    return { show: true, enabled: true, reason: '' };
  }

  // ownerPhotoPath is the owner's upload route for a node.
  function ownerPhotoPath(pubkey) {
    return '/account/nodes/' + encodeURIComponent(String(pubkey || '').toLowerCase()) + '/photo';
  }

  // savedPhotoOffered: the upload under "Saved." (#1017 M6) is for owners
  // without the permanent one; a verified owner has that, or the upload for
  // their edit that waits for review, under the Station block, so the page
  // never shows two.
  function savedPhotoOffered(link, cfg) {
    return !(link && link.tier === 'verified' && cfg && cfg.photosEnabled);
  }

  // ownerStripShown (#1304 M3): the photo strip (station-photo-owner.js)
  // is for the account's own verified link to the node, while photos are
  // on: the owner routes answer 403 for a self-reported link (owner Q6),
  // and a visitor has no link, so never asks them.
  function ownerStripShown(link, cfg) {
    return !!(link && link.tier === 'verified' && cfg && cfg.photosEnabled);
  }

  // mountOwnerStrip puts a verified owner's photo strip at the top of host.
  function mountOwnerStrip(host, n, view) {
    var PO = root.MCPhotoOwner;
    if (!PO || !ownerStripShown(view.link, view)) return;
    var box = el('div', 'ac-owner-strip-host');
    host.appendChild(box);
    view.ownerStrip = PO.mount(box, { pubkey: n.public_key, request: request, createStatusPoller: createStatusPoller });
  }

  // renderOwnerPhoto fills host with the owner's photo upload: "Upload
  // photo", which opens the uploader and its file picker in one tap, or the
  // button disabled with its reason, or, while the owner's edit waits for
  // review, a note and that edit's own upload (the claim-id route). No
  // request of its own: the link comes from the account's boot, the state
  // from the /station and change-log answers the section already has.
  function renderOwnerPhoto(host, n, view, state) {
    disposeOwnerPhoto(view);
    host.textContent = '';
    host.hidden = !state.show || !sp();
    if (host.hidden) return;
    mountOwnerStrip(host, n, view);
    if (state.note) {
      // The same edit already has its upload under "Sent to the
      // administrator" (an owner without a verified link, just saved).
      var below = state.claimId && state.claimId === view.savedLineClaim;
      var note = el('p', 'ac-hint ac-owner-photo-reason', below ? OWNER_PHOTO_IN_REVIEW_BELOW : state.reason);
      note.setAttribute('data-testid', 'ac-owner-photo-note');
      host.appendChild(note);
      if (state.claimId && !below) {
        var up = el('div', 'ac-photo-host');
        up.setAttribute('data-testid', 'ac-owner-photo-host');
        up.setAttribute('data-claim-id', state.claimId);
        host.appendChild(up);
        view.ownerPhoto = mountPhotoUpload(up, state.claimId);
      }
      return;
    }
    var open = button('Upload photo', 'btn btn-secondary ac-owner-photo-open', { 'data-testid': 'ac-owner-photo-open' });
    host.appendChild(open);
    if (!state.enabled) {
      open.disabled = true;
      var why = el('p', 'ac-hint ac-owner-photo-reason', state.reason);
      why.id = 'acOwnerPhotoReason';
      why.setAttribute('data-testid', 'ac-owner-photo-reason');
      open.setAttribute('aria-describedby', why.id);
      host.appendChild(why);
      return;
    }
    open.addEventListener('click', function () {
      if (view.ownerPhoto) return;
      // #1304 M3: the strip knows what already waits for review, and reads
      // the list again once the site has stored an upload.
      var strip = view.ownerStrip;
      view.ownerPhoto = sp().mountUploader(host, { uploadPath: ownerPhotoPath(n.public_key), owner: true, request: request,
        createStatusPoller: createStatusPoller, caps: sp().photoCaps(configAnswer),
        pendingNow: strip ? strip.pendingCount : null, onStored: strip ? strip.reload : null });
      open.hidden = true;
      // The picker opens from this tap: the file input itself, one
      // programmatic click deep as "Choose photo" does it (a click chained
      // through that button does not open it in every browser).
      var choose = host.querySelector('.ac-photo-choose'), file = host.querySelector('.ac-photo-file');
      if (choose) choose.focus({ preventScroll: true });
      if (file) file.click();
    });
  }
  function disposeOwnerPhoto(view) {
    if (view.ownerPhoto) view.ownerPhoto.destroy();
    if (view.ownerStrip) view.ownerStrip.destroy();
    view.ownerPhoto = null;
    view.ownerStrip = null;
  }

  // photoUploadOffered: the claim view offers a photo upload once the claim
  // is proven or approved, sets station details (unknown when another tab
  // made it: the server decides), and photos are on (cfg.photosEnabled).
  // Before the proof the upload route answers 409.
  function photoUploadOffered(st, info, cfg) {
    if (!cfg || !cfg.photosEnabled || !st || (st.status !== 'proven' && st.status !== 'approved')) return false;
    return !info || partsOf(info).details === 'set';
  }

  // mountPhotoUpload puts the owner's photo upload for claim requestId into
  // host (station-photos.js); null without that module. It is the one entry
  // point for any owner flow that holds a claim's request id.
  function mountPhotoUpload(host, requestId) {
    var P = sp();
    if (!P || !host || !ID_RE.test(requestId)) return null;
    return P.mountUploader(host, { requestId: requestId, request: request, createStatusPoller: createStatusPoller, caps: P.photoCaps(configAnswer) });
  }

  // trackUploader keeps an owner view's uploader so disposeUploaders can
  // stop its poller and revoke its preview's object URL when the view is
  // drawn again, started over or left (review PR#1102 F7).
  function trackUploader(view, u) {
    if (u) (view.uploaders || (view.uploaders = [])).push(u);
    return u;
  }
  function disposeUploaders(view) {
    var us = view.uploaders || [];
    view.uploaders = [];
    us.forEach(function (u) { u.destroy(); });
  }

  // keepPhotosChoice is whether a details set sends photo "keep": the
  // owner's tick when /station answered and the node has photos, nothing
  // when it answered without photos, and keep while the answer is unknown
  // (not yet there, or failed), so a quick Save never drops photos the form
  // could not show (review PR#1102 F6; the server takes "keep" with any
  // details).
  function keepPhotosChoice(known, offered, ticked) {
    if (!known) return true;
    return offered && ticked;
  }

  // renderClaim is step 3: the code, the name to set and the advert, and
  // the claim's status. A link claim (info.kind 'link', #1306 M4) is
  // polled through the account and, once linked, ends in finishLink; an
  // anonymous one as before #1306 M4, with the line that points at Edit
  // once proven where the site has accounts.
  function renderClaim(body, n, view, id, info, via) {
    disposeUploaders(view);
    body.textContent = '';
    var link = !!(info && info.kind === 'link') || via === 'link';
    var AS = root.AccountStation;
    view.fetchStatus = link && AS ? AS.linkRequest : null;
    view.keepGoing = link ? function (st) { return !linkStatus(st, n.public_key).done; } : null;
    var wrap = el('div', 'ac-claim');
    wrap.setAttribute('data-claim-id', id);
    if (link) wrap.setAttribute('data-claim-kind', 'link');
    body.appendChild(wrap);
    if (info) {
      wrap.appendChild(el('p', 'ac-what', link ? stepSummary(info, 'link') : describeClaim(partsOf(info), info.heightM)));
      var codeRow = el('p', 'ac-code-row', 'Your code: ');
      var code = el('code', 'ac-code', info.code);
      code.setAttribute('data-testid', 'ac-code');
      codeRow.appendChild(code);
      wrap.appendChild(codeRow);
      wrap.appendChild(renderSteps(info));
      if (info.expiresAt) wrap.appendChild(el('p', 'text-muted ac-expiry', 'The code works once and expires ' + fmtTime(info.expiresAt) + '.'));
    } else {
      wrap.appendChild(el('p', 'text-muted', 'The code was shown in the tab where this claim was made. The status below still updates.'));
    }
    var status = el('div', 'ac-status');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.setAttribute('data-testid', 'ac-status');
    wrap.appendChild(status);
    var actions = el('div', 'ac-actions');
    var again = button('Check again', 'btn btn-secondary', { 'data-testid': 'ac-check-again' });
    again.hidden = true;
    var fresh = button('Start over', 'btn btn-secondary', { 'data-testid': 'ac-new' });
    actions.appendChild(again);
    actions.appendChild(fresh);
    wrap.appendChild(actions);
    var restore = el('p', 'ac-restore');
    restore.hidden = true;
    wrap.appendChild(restore);
    // #1017 M6: once proven, the photo upload, in the same view.
    var photoHost = el('div', 'ac-photo-host');
    wrap.appendChild(photoHost);
    var uploader = null;
    var nextEdit = null, finishing = false;

    setStatus(status, statusInfo({ status: 'queued' }));
    var last = null;
    view.onUpdate = function (st) {
      last = st;
      if (link) {
        var ls = linkStatus(st, n.public_key);
        setStatus(status, ls);
        again.hidden = true;
        if (ls.linked && !finishing) {
          finishing = true;
          fresh.disabled = true;
          finishLink(n, view, id, info, status, fresh);
        }
        return;
      }
      var si = statusInfo(st, info);
      setStatus(status, si);
      again.hidden = true;
      if (st && (st.status === 'proven' || st.status === 'approved')) {
        restore.hidden = false;
        restore.textContent = 'You can now give the node its usual name back' +
          (info && info.originalName ? ' (set name ' + info.originalName + ')' : '') + ' and send an advert again.';
        if (!nextEdit) nextEdit = editLaterLine(wrap, restore, n);
      }
      if (!uploader && photoUploadOffered(st, info, view)) uploader = trackUploader(view, mountPhotoUpload(photoHost, id));
    };
    view.onGiveUp = function () {
      setStatus(status, { text: giveUpText(last), kind: 'info' });
      again.hidden = false;
    };
    again.addEventListener('click', function () {
      again.hidden = true;
      setStatus(status, { text: 'Checking…', kind: 'info' });
      view.poller.start(id);
    });
    fresh.addEventListener('click', function () {
      view.poller.cancel();
      disposeUploaders(view);
      history.replaceState(null, '', claimHash(n.public_key, null));
      if (hasPosition(n)) {
        // #1306: the section again, so the viewer's form is decided once,
        // in one place; the claim form opens with the focus in it.
        view.openClaim = true;
        renderOwnerSection(view.section, n, view);
      } else { body.textContent = ''; body.appendChild(el('p', 'text-muted', NO_POSITION)); }
    });
    view.poller.start(id);
  }

  // editLaterLine adds, under the name line of a proven anonymous claim,
  // where the station details and a photo come from (decision 7): Edit,
  // once the claimant manages the node through an account. Only where the
  // site has accounts and the viewer is no owner yet; no request beyond
  // the account's own boot.
  function editLaterLine(wrap, after, n) {
    var AS = root.AccountStation, OB = root.OwnerBadge;
    var p = el('p', 'ac-hint ac-next-edit');
    p.setAttribute('data-testid', 'ac-next-edit');
    p.hidden = true;
    wrap.insertBefore(p, after.nextSibling);
    if (!AS || !AS.viewer) return p;
    AS.viewer(n.public_key).then(function (v) {
      if (!v.accountsOn || v.link || !p.isConnected) return;
      p.appendChild(document.createTextNode(CODE_EDIT_LATER + ' '));
      var a = el('a', 'ac-next-edit-link', v.signedIn ? 'Link it in your account' : 'Sign in to manage it');
      a.href = v.signedIn && OB ? OB.claimHref(n) : '#/account';
      p.appendChild(a);
      p.hidden = false;
    });
    return p;
  }

  function renderSteps(info) {
    var steps = el('ol', 'ac-steps');
    var s1 = el('li');
    s1.appendChild(el('span', null, 'Give the node a name that ends with the code. Keep the code as a separate word at the end; the node only sends the first ' + info.budget + ' bytes of its name.'));
    var nameRow = el('div', 'ac-row');
    var nameLab = el('label', 'ac-label', 'Name to set');
    nameLab.htmlFor = 'acName';
    var name = el('input', 'input ac-name');
    name.id = 'acName';
    name.type = 'text';
    name.value = info.suggestedName;
    name.setAttribute('autocomplete', 'off');
    name.setAttribute('spellcheck', 'false');
    name.setAttribute('aria-describedby', 'acNameCheck');
    name.setAttribute('data-testid', 'ac-name');
    nameRow.appendChild(nameLab);
    nameRow.appendChild(name);
    s1.appendChild(nameRow);
    var check = el('div', 'ac-name-check');
    check.id = 'acNameCheck';
    check.setAttribute('aria-live', 'polite');
    check.setAttribute('data-testid', 'ac-name-check');
    s1.appendChild(check);
    var cmdRow = el('div', 'ac-cmd-row');
    var cmd = el('code', 'ac-cmd');
    cmd.setAttribute('data-testid', 'ac-cmd');
    var copyBtn = button('Copy', 'btn btn-secondary ac-copy', { 'aria-label': 'Copy the set name command' });
    cmdRow.appendChild(cmd);
    cmdRow.appendChild(copyBtn);
    s1.appendChild(cmdRow);
    steps.appendChild(s1);
    var s2 = el('li');
    s2.appendChild(el('span', null, 'Send an advert: the CLI command '));
    s2.appendChild(el('code', 'ac-cmd', 'advert'));
    s2.appendChild(el('span', null, ', or “Send advert” in the app.'));
    steps.appendChild(s2);
    steps.appendChild(el('li', null, 'Run both on the node’s CLI over USB, or remotely: log in to the repeater as admin in the MeshCore app and use its command line. ' +
      'Until you change it back, the code is part of the node’s public name.'));
    function update() {
      var r = checkName(name.value, info.code, info.budget);
      check.textContent = nameCheckText(r);
      check.setAttribute('data-kind', r.ok ? 'success' : 'error');
      cmd.textContent = 'set name ' + name.value;
    }
    name.addEventListener('input', update);
    copyBtn.addEventListener('click', function () { copy(cmd.textContent, copyBtn); });
    update();
    return steps;
  }

  // ── Admin queue: #/tools/antenna-claims[?filter=…] ──────────────────────
  var admin = null; // { container, filter, poller, deciding: {id, text} }

  function adminInit(container) {
    admin = { container: container, filter: null, deciding: null, disposers: [] };
    admin.poller = createStatusPoller({
      fetchStatus: statusOf,
      isAlive: function () { return !!admin && admin.container.isConnected; },
      // A decision is done once it has left the queue.
      keepGoing: function (st) { return !!st && st.status === 'queued'; },
      // The status route knows only the owner's claim requests: once the
      // ingestor has taken a decision off the queue it answers 404, which
      // the poller reports as `gone`. So `gone` means "applied" here (a
      // console 404 per decision is expected); a refused decision comes
      // back first as `error` with the ingestor's reason (#868 review N5).
      onUpdate: function (st) {
        if (!admin) return;
        var d = admin.deciding || {};
        var failed = st && st.status === 'error';
        loadAdminList().then(function () {
          showDecision(d.id, failed ? decisionError({ message: st.error }, d.claim) : 'Done: ' + d.text + '.', failed ? 'error' : 'success');
        });
      },
      onGiveUp: function () { if (admin) showDecision((admin.deciding || {}).id, 'The decision is still queued. Refresh in a moment.', 'info'); }
    });
    container.textContent = '';
    var page = el('div', 'tools-landing ac-admin');
    var head = el('div', 'tools-header');
    head.appendChild(el('h2', null, 'Antenna Height Claims'));
    head.appendChild(el('p', 'help-text', 'Node owners claim an antenna height, and where this site allows it station details, by putting a code into the node’s name and sending an advert. ' +
      'Review proven claims here; Approve and Reject decide the whole claim. Each node can have at most 3 claims waiting for an advert; if unproven claims block the real owner, reject them under “Waiting for advert”.'));
    page.appendChild(head);
    // List-level messages sit above the list, where a long queue cannot push
    // them out of sight; a decision's result goes into its row (#868 F2).
    var st = el('div', 'ac-status ac-admin-status');
    st.id = 'acAdminStatus';
    st.setAttribute('role', 'status');
    st.setAttribute('aria-live', 'polite');
    st.setAttribute('data-testid', 'ac-admin-status');
    page.appendChild(st);
    var bodyEl = el('div', 'ac-admin-body');
    bodyEl.id = 'acAdminBody';
    page.appendChild(bodyEl);
    container.appendChild(page);
    // The first view is the operator's adminDefaultFilter: wait for it.
    var mine = admin;
    loadConfig().then(function () {
      if (admin !== mine) return;
      admin.filter = parseFilter((hashParams(location.hash) || { get: function () {} }).get('filter'));
      renderAdminBody();
    });
  }

  function adminDestroy() {
    if (admin && admin.poller) admin.poller.cancel();
    disposePhotoRows();
    admin = null;
  }

  function adminStatus(text, kind) {
    var s = document.getElementById('acAdminStatus');
    if (!s) return null;
    s.textContent = text || '';
    s.setAttribute('data-kind', kind || 'info');
    return s;
  }

  // reveal scrolls a feedback line into view unless it is wholly clear of
  // the fixed top bar and bottom nav (its scroll-margin). It measures the
  // line itself: scrollIntoView({block:'nearest'}) leaves a line that is
  // partly in the viewport but under the bottom nav where it is (#868 F3).
  function reveal(line) {
    if (!line || !line.textContent || !line.scrollIntoView) return;
    var b = lineBounds(line);
    if (b.bottom > b.maxBottom) line.scrollIntoView({ block: 'end' });
    else if (b.top < b.minTop) line.scrollIntoView({ block: 'start' });
  }

  // lineBounds: a line's top and bottom in the viewport, and how far up and
  // down it is clear of the fixed top bar and bottom nav (its scroll-margin).
  function lineBounds(line) {
    var r = line.getBoundingClientRect(), cs = getComputedStyle(line);
    return { top: r.top, bottom: r.bottom, minTop: parseFloat(cs.scrollMarginTop) || 0,
      maxBottom: window.innerHeight - (parseFloat(cs.scrollMarginBottom) || 0) };
  }

  // watchSavedLine (#1914): whether the "Saved." line may be shown again when
  // the card above it is drawn after a Save (review PR#1095 F7). On a slow
  // line that comes late, and the reader may have scrolled away: wanted()
  // only while the reader has not scrolled since the line appeared, or the
  // line was in view at their last scroll. Not the reader's: a scroll of
  // something that does not hold the line (a list sideways), an event that
  // does not move its box, a box that got shorter clamping its scroll to
  // its new end (the section drawn again on Save), and (#1967) the browser
  // keeping its place (scroll anchoring): a part above the view drawn late
  // (the change log, the owners line, the badges) and the scroll moved by
  // as much as the box's scrollHeight changed. In doubt the scroll is the
  // reader's: one that moves by more or less than the change (theirs in the
  // same frame, a part below the view grown too), and every scroll once
  // they have used the wheel, a pointer, a mouse button (a scrollbar), a
  // touch or a key (smooth and momentum scrolling, a browser without scroll
  // anchoring). 1 px of play for a fractional scrollTop. So each box that
  // holds the line keeps its last scrollTop and scrollHeight, read now (the
  // line's ancestors) or at its first event. Left open: a box that grew
  // with no scroll event, then one jump with no input event (the browser's
  // find bar, a screen reader) by that growth to the pixel. Capture
  // listeners on doc until stop().
  var READER_INPUT = ['wheel', 'pointerdown', 'mousedown', 'touchstart', 'keydown'];
  function watchSavedLine(line, doc) {
    var scrolled = false, inView = true, input = false, last = [];
    for (var a = line.parentElement; a; a = a.parentElement) last.push([a, a.scrollTop, a.scrollHeight]);
    function onInput() { input = true; }
    function onScroll(e) {
      var t = e.target === doc ? doc.scrollingElement : e.target;
      if (!t || !t.contains || !t.contains(line)) return;
      var now = t.scrollTop, high = t.scrollHeight, prev = null, prevHigh = null, i;
      for (i = 0; i < last.length; i++) if (last[i][0] === t) { prev = last[i][1]; prevHigh = last[i][2]; last[i][1] = now; last[i][2] = high; break; }
      if (i === last.length) last.push([t, now, high]);
      if (now === prev || (prev !== null && now < prev && now >= high - t.clientHeight - 1)) return;
      if (!input && prev !== null && high !== prevHigh && Math.abs((now - prev) - (high - prevHigh)) <= 1) return;
      scrolled = true;
      var b = lineBounds(line);
      inView = b.top >= b.minTop && b.bottom <= b.maxBottom;
    }
    var opts = { capture: true, passive: true };
    doc.addEventListener('scroll', onScroll, opts);
    READER_INPUT.forEach(function (type) { doc.addEventListener(type, onInput, opts); });
    return {
      wanted: function () { return !scrolled || inView; },
      stop: function () {
        doc.removeEventListener('scroll', onScroll, { capture: true });
        READER_INPUT.forEach(function (type) { doc.removeEventListener(type, onInput, { capture: true }); });
      }
    };
  }

  function stopSavedWatch(view) {
    if (view.savedWatch) view.savedWatch.stop();
    view.savedWatch = null;
  }

  // rowOf is the list row of a claim or a photo id.
  function rowOf(id) {
    var rows = document.querySelectorAll('#acAdminList .ac-item');
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      if (id && (r.getAttribute('data-claim-id') === String(id) || r.getAttribute('data-photo-id') === String(id))) return r;
    }
    return null;
  }

  // showDecision puts a decision's result in the row it was taken on, or,
  // once that row has left the list, in the line above the list. Nothing is
  // shown once the key was dropped (a 401 on the refresh says why).
  function showDecision(id, text, kind) {
    if (!admin || !adminSession.has()) return;
    var row = rowOf(id);
    var line = row && row.querySelector('.ac-item-status');
    if (line) {
      adminStatus('', 'info');
      setStatus(line, { text: text, kind: kind });
    } else {
      line = adminStatus(text, kind);
    }
    reveal(line);
    // The decided row's buttons were rebuilt or left the list.
    if (lostFocus()) focusQuietly(line);
  }

  function renderAdminBody() {
    var body = document.getElementById('acAdminBody');
    if (!body || !admin || !admin.filter) return;
    // The photo rows' object URLs and observers go with the list: on a
    // filter switch (review PR#1102 F8), on Lock and on a refused key (N4).
    disposePhotoRows();
    body.textContent = '';
    if (!adminSession.has()) {
      var form = el('form', 'ac-key-form');
      form.noValidate = true;
      var lab = el('label', 'ac-label', 'Admin API key');
      lab.htmlFor = 'acAdminKey';
      var key = el('input', 'input');
      key.id = 'acAdminKey';
      key.type = 'password';
      key.setAttribute('autocomplete', 'off');
      key.setAttribute('data-testid', 'ac-admin-key');
      var unlock = el('button', 'btn btn-primary', 'Unlock');
      unlock.type = 'submit';
      var row = el('div', 'ac-row');
      row.appendChild(lab); row.appendChild(key); row.appendChild(unlock);
      form.appendChild(row);
      form.appendChild(el('p', 'text-muted', 'The key is kept in this tab’s memory only and is forgotten on reload.'));
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        if (!key.value) return;
        adminSession.set(key.value);
        adminStatus('', 'info');
        renderAdminBody();
        focusQuietly(document.querySelector('#acAdminBody .ac-filter[aria-pressed="true"]'));
      });
      body.appendChild(form);
      return;
    }
    var bar = el('div', 'ac-toolbar');
    var group = el('div', 'ac-filters');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', 'Show claims');
    ADMIN_VIEWS.forEach(function (f) {
      var b = button(f[1], 'btn btn-secondary ac-filter', { 'data-filter': f[0], 'aria-pressed': String(admin.filter === f[0]) });
      b.addEventListener('click', function () {
        admin.filter = f[0];
        history.replaceState(null, '', adminHash(f[0]));
        adminStatus('', 'info');
        renderAdminBody();
        focusQuietly(document.querySelector('#acAdminBody .ac-filter[aria-pressed="true"]'));
      });
      group.appendChild(b);
    });
    bar.appendChild(group);
    var refresh = button('Refresh', 'btn btn-secondary');
    refresh.addEventListener('click', loadAdminList);
    var lock = button('Lock', 'btn btn-secondary');
    lock.addEventListener('click', function () {
      adminSession.clear();
      adminStatus('', 'info');
      renderAdminBody();
      focusQuietly(document.getElementById('acAdminKey'));
    });
    bar.appendChild(refresh);
    bar.appendChild(lock);
    body.appendChild(bar);
    var list = el('ul', 'ac-list');
    list.id = 'acAdminList';
    list.setAttribute('aria-busy', 'true');
    list.setAttribute('data-testid', 'ac-admin-list');
    body.appendChild(list);
    loadAdminList();
  }

  function loadAdminList() {
    var list = document.getElementById('acAdminList');
    if (!list || !admin) return Promise.resolve();
    var filter = admin.filter;
    if (filter === PHOTOS_VIEW) return loadAdminPhotos(list);
    list.setAttribute('aria-busy', 'true');
    return request('GET', '/admin/antenna-claims?status=' + encodeURIComponent(filter), { admin: true }).then(function (data) {
      var claims = data && Array.isArray(data.claims) ? data.claims : [];
      // The hardware labels need the catalogue, asked only for a list with
      // hardware in it (#1017); without it the keys are shown as given.
      var H = hw();
      return (adminNeedsHardware(claims) && H ? H.load() : Promise.resolve(null)).then(function (entries) { return [data, claims, entries]; });
    }).then(function (got) {
      if (!got) return;
      var data = got[0], claims = got[1], entries = got[2];
      if (!admin || admin.filter !== filter || !list.isConnected) return;
      list.textContent = '';
      if (!claims.length) {
        var label = '';
        FILTERS.forEach(function (f) { if (f[0] === filter) label = f[1].toLowerCase(); });
        list.appendChild(el('li', 'ac-empty', 'No claims: ' + label + '.'));
      }
      claims.forEach(function (c) { list.appendChild(renderAdminRow(c, entries)); });
      list.setAttribute('aria-busy', 'false');
      if (data && data.enabled === false && filter === 'proven') adminStatus('Owner claims are currently closed; existing ones can still be reviewed.', 'info');
    }, onAdminError);
  }

  function onAdminError(err) {
    if (err && (err.status === 401 || err.status === 403)) {
      adminSession.clear();
      renderAdminBody();
      adminStatus(err.status === 401 ? 'The API key was not accepted.' : err.message, 'error');
      focusQuietly(document.getElementById('acAdminKey'));
      return;
    }
    adminStatus((err && err.message) || 'Something went wrong.', 'error');
  }

  // ── Admin Photos view (#1017 M6) ───────────────────────────────────────
  // The station photos, newest first, under the review checklist. Each
  // image is fetched with the key as a blob when its row nears the screen
  // (one request per photo, the key never in a URL); its object URL and
  // observer go with the list.
  function disposePhotoRows() {
    if (!admin) return;
    admin.disposers.forEach(function (f) { f(); });
    admin.disposers = [];
  }

  function loadAdminPhotos(list) {
    var P = sp();
    list.setAttribute('aria-busy', 'true');
    return request('GET', '/admin/antenna-claims/photos', { admin: true }).then(function (data) {
      if (!admin || admin.filter !== PHOTOS_VIEW || !list.isConnected) return;
      var photos = data && Array.isArray(data.photos) ? data.photos : [];
      disposePhotoRows();
      list.textContent = '';
      var parent = list.parentNode;
      var old = parent && parent.querySelector('.ac-photo-checklist');
      if (P && parent && !old) parent.insertBefore(P.renderChecklist(), list);
      if (!photos.length || !P) list.appendChild(el('li', 'ac-empty', 'No photos to review or shown.'));
      if (P) {
        // #1304 M3: grouped by node (one Map pass), each image a thumbnail.
        var maxApproved = P.photoCaps(configAnswer).maxApprovedPerNode;
        P.groupByNode(photos).forEach(function (g) {
          list.appendChild(P.renderAdminGroup(g, {
            loadImage: function (id, size) {
              return request('GET', '/admin/antenna-claims/photos/' + encodeURIComponent(id) + (size === 'thumb' ? '?size=thumb' : ''), { admin: true, blob: true });
            },
            track: function (f) { if (admin) admin.disposers.push(f); else f(); },
            nodeHref: function (pk) { return PUBKEY_RE.test(pk) ? claimHash(pk, null) : ''; },
            onDecide: decidePhoto,
            onDecideNode: decideNodePhotos,
            maxApproved: maxApproved
          }));
        });
      }
      list.setAttribute('aria-busy', 'false');
      if (data && data.enabled === false) adminStatus('Station photos are currently off; photos can still be removed.', 'info');
    }, onAdminError);
  }

  var PHOTO_DONE = { approve: 'approved', reject: 'taken down' };

  function decidePhoto(p, op, li) {
    var buttons = li.querySelectorAll('button');
    Array.prototype.forEach.call(buttons, function (b) { b.disabled = true; });
    admin.deciding = { id: p.id, text: 'the photo of ' + (p.name || 'the node') + ' ' + PHOTO_DONE[op], claim: null };
    showDecision(p.id, (op === 'approve' ? 'Approving' : 'Taking down') + ' the photo…', 'info');
    request('POST', '/admin/antenna-claims/photos/' + encodeURIComponent(p.id) + '/' + op, { admin: true }).then(function (res) {
      if (!admin) return;
      admin.poller.start(res.requestId);
    }, function (err) {
      Array.prototype.forEach.call(buttons, function (b) { b.disabled = false; });
      if (err && (err.status === 401 || err.status === 403) && err.message !== 'station photos are disabled') { onAdminError(err); return; }
      var text = 'Not possible: ' + ((err && err.message) || 'the request failed') + '.';
      if (err && (err.status === 409 || err.status === 404)) loadAdminList().then(function () { showDecision(p.id, text + ' The list is refreshed.', 'error'); });
      else showDecision(p.id, text, 'error');
    });
  }

  // decideNodePhotos approves the pending photos ids of group g's node that
  // the list showed and the administrator ticked, in one command (#1304 M2,
  // owner Q10; M3 review F1: never a photo that arrived after the list was
  // drawn); its result goes into the row of the node's first waiting
  // photo, or above the list once that row is gone.
  function decideNodePhotos(g, groupEl, ids) {
    var first = g.photos.filter(function (p) { return p.status === 'pending'; })[0];
    var buttons = groupEl.querySelectorAll('button');
    Array.prototype.forEach.call(buttons, function (b) { b.disabled = true; });
    admin.deciding = { id: first && first.id, text: 'the checked photos of ' + (g.name || 'the node') + ' approved', claim: null };
    showDecision(first && first.id, 'Approving the checked photos of the node…', 'info');
    request('POST', '/admin/antenna-claims/nodes/' + encodeURIComponent(g.pubkey) + '/photos/approve', { admin: true, body: { photoIds: ids } }).then(function (res) {
      if (!admin) return;
      admin.poller.start(res.requestId);
    }, function (err) {
      Array.prototype.forEach.call(buttons, function (b) { b.disabled = false; });
      if (err && (err.status === 401 || err.status === 403) && err.message !== 'station photos are disabled') { onAdminError(err); return; }
      var text = 'Not possible: ' + ((err && err.message) || 'the request failed') + '.';
      if (err && (err.status === 409 || err.status === 404)) loadAdminList().then(function () { showDecision(first && first.id, text + ' The list is refreshed.', 'error'); });
      else showDecision(first && first.id, text, 'error');
    });
  }

  var DECISION_LABEL = { approve: 'Approve', reject: 'Reject', revoke: 'Revoke' };
  var DECISION_DONE = { approve: 'approved', reject: 'rejected', revoke: 'revoked' };

  function renderAdminRow(c, entries) {
    var li = el('li', 'ac-item');
    li.setAttribute('data-claim-id', String(c.id || ''));
    li.setAttribute('data-status', String(c.status || ''));
    var main = el('div', 'ac-item-main');
    // Only a well-formed key becomes a link (the server sends lowercase hex).
    var key = PUBKEY_RE.test(c.pubkey) ? c.pubkey : '';
    var who = el(key ? 'a' : 'span', 'ac-item-name', c.name || key.slice(0, 12) || '(unknown node)');
    if (key) who.setAttribute('href', claimHash(key, null));
    main.appendChild(who);
    main.appendChild(el('span', 'ac-item-meta mono', key.slice(0, 8) + (c.role ? ' · ' + c.role : '')));
    // One line per part the claim carries, from heightOp/detailsOp only.
    var ap = adminParts(c, entries);
    ap.lines.forEach(function (line) {
      var row = el('span', 'ac-item-part');
      row.setAttribute('data-part', line.part);
      row.appendChild(el('span', 'ac-item-part-label', line.label + ': '));
      row.appendChild(el('span', 'ac-item-part-value', line.text));
      if (line.replaced) {
        var r = el('span', 'ac-chip ac-replaced', 'replaced');
        r.title = 'A newer approved claim replaced this part.';
        row.appendChild(document.createTextNode(' '));
        row.appendChild(r);
      }
      main.appendChild(row);
    });
    if (ap.contactAdmin) {
      var ca = el('span', 'ac-item-contact');
      ca.setAttribute('data-testid', 'ac-admin-contact');
      ca.appendChild(el('span', 'ac-item-part-label', 'Contact (admin only): '));
      ca.appendChild(el('span', 'ac-item-part-value', ap.contactAdmin));
      main.appendChild(ca);
    }
    var chip = el('span', 'ac-chip', String(c.status || ''));
    chip.setAttribute('data-state', String(c.status || ''));
    main.appendChild(chip);
    reviewReasons(c).forEach(function (t) { main.appendChild(el('span', 'ac-flag', t)); });
    if (c.stale) {
      var p = partsOf(c);
      var notUsed = p.height === 'set' && p.details === 'set' ? 'height and details' : p.details === 'set' ? 'details' : 'height';
      main.appendChild(el('span', 'ac-flag', 'Moved ' + Math.round(c.movedM) + ' m since the proof: ' + notUsed + ' not used'));
    }
    var meta = 'Asked ' + fmtTime(c.createdAt);
    if (c.provenAt) meta += ' · proven ' + fmtTime(c.provenAt);
    if (c.reviewedAt) meta += ' · decided ' + fmtTime(c.reviewedAt) + (c.approvedBy ? ' (' + c.approvedBy + ')' : '');
    main.appendChild(el('span', 'ac-item-meta', meta));
    if (c.proofHash && /^[0-9a-f]+$/i.test(c.proofHash)) {
      var proof = el('a', 'ac-item-proof', 'Proof advert');
      proof.setAttribute('href', '#/packets/' + c.proofHash);
      main.appendChild(proof);
    }
    li.appendChild(main);
    var actions = el('div', 'ac-item-actions');
    decisionsFor(c.status).forEach(function (op) {
      var b = button(DECISION_LABEL[op], op === 'approve' ? 'btn btn-primary' : 'btn btn-secondary', { 'data-decide': op });
      b.setAttribute('aria-label', DECISION_LABEL[op] + ' ' + (c.name || c.pubkey || ''));
      b.addEventListener('click', function () {
        if (op === 'revoke' && b.getAttribute('data-confirm') !== 'yes') {
          b.setAttribute('data-confirm', 'yes');
          b.textContent = 'Confirm revoke';
          return;
        }
        decide(c, op, li);
      });
      actions.appendChild(b);
    });
    li.appendChild(actions);
    var status = el('div', 'ac-status ac-item-status');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    li.appendChild(status);
    return li;
  }

  function decide(c, op, li) {
    var buttons = li.querySelectorAll('button');
    Array.prototype.forEach.call(buttons, function (b) { b.disabled = true; });
    var who = c.name || 'the claim';
    admin.deciding = { id: c.id, text: who + ' ' + DECISION_DONE[op], claim: c };
    showDecision(c.id, DECISION_LABEL[op] + ' ' + who + '…', 'info');
    request('POST', '/admin/antenna-claims/' + encodeURIComponent(c.id) + '/' + op, { admin: true }).then(function (res) {
      if (!admin) return;
      admin.poller.start(res.requestId);
    }, function (err) {
      Array.prototype.forEach.call(buttons, function (b) { b.disabled = false; });
      if (err && (err.status === 401 || err.status === 403)) { onAdminError(err); return; }
      var text = decisionError(err, c);
      if (err && (err.status === 409 || err.status === 404) && err.message !== NEWER_APPROVED) {
        loadAdminList().then(function () { showDecision(c.id, text, 'error'); });
      } else {
        showDecision(c.id, text, 'error');
      }
    });
  }

  if (typeof root.registerPage === 'function') root.registerPage('antenna-claims-tool', { init: adminInit, destroy: adminDestroy });

  root.AntennaClaims = {
    NAME_BUDGET: NAME_BUDGET,
    DEFAULT_SETTINGS: DEFAULT_SETTINGS,
    clientSettings: clientSettings,
    parseGain: parseGain,
    powerList: powerList,
    checkContact: checkContact,
    buildClaimBody: buildClaimBody,
    editBefore: editBefore,
    editBody: editBody,
    partsOf: partsOf,
    describeClaim: describeClaim,
    stationView: stationView,
    compassPoint: compassPoint,
    stationPrefill: stationPrefill,
    ownerPhotoClaim: ownerPhotoClaim,
    keptStationFields: keptStationFields,
    parseStationFields: parseStationFields,
    stationFieldsShown: stationFieldsShown,
    applyKit: applyKit,
    kitOnEntry: kitOnEntry,
    STATION_FIELDS: STATION_FIELDS,
    LIION_NOMINAL_V: LIION_NOMINAL_V,
    BATTERY_WH_HINT: BATTERY_WH_HINT,
    mahSuggestion: mahSuggestion,
    mahSuggestionText: mahSuggestionText,
    stationHardwareKey: stationHardwareKey,
    checkHardwareModel: checkHardwareModel,
    INSTALLATION_GROUPS: INSTALLATION_GROUPS,
    INSTALLATIONS: INSTALLATIONS,
    installationPicker: installationPicker,
    adminNeedsHardware: adminNeedsHardware,
    observerPath: observerPath,
    observerPrefill: observerPrefill,
    storedInfo: storedInfo,
    remember: remember,
    recall: recall,
    forget: forget,
    stepOneBody: stepOneBody,
    STEP_ONE_NOTHING: STEP_ONE_NOTHING,
    stepSummary: stepSummary,
    linkStatus: linkStatus,
    linkedText: linkedText,
    EDIT_LATER: EDIT_LATER,
    CODE_EDIT_LATER: CODE_EDIT_LATER,
    adminParts: adminParts,
    reviewReasons: reviewReasons,
    currentHeight: currentHeight,
    antennaServed: antennaServed,
    loadAntenna: loadAntenna,
    hasPosition: hasPosition,
    popupStation: popupStation,
    POPUP_STATION_MAX: POPUP_STATION_MAX,
    FILTERS: FILTERS,
    ADMIN_VIEWS: ADMIN_VIEWS,
    configFlags: configFlags,
    photoUploadOffered: photoUploadOffered,
    ownerPhotoState: ownerPhotoState,
    applyOwnerReview: applyOwnerReview,
    settleOwnerHint: settleOwnerHint,
    ownerHintFor: ownerHintFor,
    ownerPhotoPath: ownerPhotoPath,
    savedPhotoOffered: savedPhotoOffered,
    ownerStripShown: ownerStripShown,
    mountPhotoUpload: mountPhotoUpload,
    trackUploader: trackUploader,
    disposeUploaders: disposeUploaders,
    keepPhotosChoice: keepPhotosChoice,
    parseHeight: parseHeight,
    utf8Length: utf8Length,
    checkName: checkName,
    nameCheckText: nameCheckText,
    giveUpText: giveUpText,
    statusInfo: statusInfo,
    pollDelay: pollDelay,
    createStatusPoller: createStatusPoller,
    claimParam: claimParam,
    claimVia: claimVia,
    claimHash: claimHash,
    parseFilter: parseFilter,
    adminHash: adminHash,
    decisionsFor: decisionsFor,
    decisionError: decisionError,
    mountOwnerSection: mountOwnerSection,
    watchSavedLine: watchSavedLine,
    renderAdminRow: renderAdminRow,
    fmtAmount: fmtAmount
  };
})(typeof window !== 'undefined' ? window : this);
