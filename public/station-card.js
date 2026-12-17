/* === CoreScope — station-card.js (#1306 M1) === */
'use strict';

// The read-only station card on the node page's owner section: what the
// owner gave for the station, for everyone. It replaces the old Station
// block (#898/#1017) and, for an owner height, the "This site's height"
// line.
//
//   Hardware      the catalogue label                         (ph-cpu)
//   Antenna       type · gain · direction · owner height      (ph-broadcast)
//   Radio         TX power · cable loss · EIRP                (ph-radio)
//   Power         sources · battery Wh · solar W              (ph-lightning)
//   Installation  the place (and the note for Other)          (ph-buildings)
//   Owner contact the public contact, never contactAdmin      (ph-envelope-simple)
//
// A row with no value is left out, never shown as "—". The cover photo of
// the /station answer (coverPhotoId, #1146) is a thumbnail; a tap opens the
// approved photos in a <dialog>. The footer says who gave the data: "Given
// by the node owner · confirmed 13 Dec 2026" with the verified badge, or
// "Self-reported by the owner" with the outlined badge and its caveat.
//
// The public values come from AntennaClaims.stationView (one formatter for
// the card, the admin queue and the change log); this module groups them.
// No globals are read inside the helpers: the caller passes stationView,
// the photo helpers and the OwnerBadge helpers in. No network: the card is
// built from the /station and /antenna answers the section already has.
// Every value reaches the page through textContent; icons are <use> of the
// sprite by a constant id. Tested in Node (test-1306-station-card.js).
//
// #1306 M2, the owner's tools: the Edit button (pencil) and the ⋯ menu
// (Remove height, Remove details) in the card header (ownerActions), the
// empty owner card (emptyModel), the Edit button's look (editButtonKind) and
// the &edit=1[&field=] deep link (editParams, editHash). The section
// (antenna-claims.js) decides who gets them: an owner linked to the node
// through their account, nobody else. Tested in Node
// (test-1306-owner-edit.js).
//
// #1306 M3, the owner's completeness meter: renderCard puts it under the
// header (deps.meter, StationCompleteness.meterEl, the one count My Mesh
// shows too) and editButtonKind turns Edit quiet at 6 of 6. Tested in Node
// (test-1306-completeness-meter.js).

(function (root) {
  var SPRITE = '/icons/phosphor-sprite.svg#';
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var SEP = ' · ';

  // ROWS are the card's rows in drawn order: [key, icon, label, the
  // stationView labels whose values make the row].
  var ROWS = [
    ['hardware', 'ph-cpu', 'Hardware', ['Hardware']],
    ['antenna', 'ph-broadcast', 'Antenna', ['Antenna', 'Gain', 'Direction']],
    ['radio', 'ph-radio', 'Radio', ['Radio']],
    ['power', 'ph-lightning', 'Power', ['Power']],
    ['installation', 'ph-buildings', 'Installation', ['Installation']],
    ['contact', 'ph-envelope-simple', 'Owner contact', ['Owner contact']]
  ];

  // groupOf is the card row key a stationView label belongs to, or ''.
  function groupOf(label) {
    for (var i = 0; i < ROWS.length; i++) if (ROWS[i][3].indexOf(label) >= 0) return ROWS[i][0];
    return '';
  }

  // ownerHeight is the /antenna answer's height when the owner gave it
  // ("18.5 m above ground", without a trailing ".0" by fmtAmount, which is
  // AntennaClaims.fmtAmount), otherwise '': an estimate, an operator height
  // or a role default is the site's, not the owner's (those stay on the
  // "This site's height" line).
  function ownerHeight(a, fmtAmount) {
    if (!a || a.antennaSource !== 'owner' || typeof a.antennaM !== 'number' || !isFinite(a.antennaM)) return '';
    return fmtAmount(a.antennaM) + ' m above ground';
  }

  // cardModel is the card for a /station answer, an /antenna answer, the
  // hardware catalogue and the node: { rows: [{key, icon, label, value}],
  // cover, photos, footer: {tier, approvedAt, text, caveat} }, or null when
  // there is nothing to show. deps = { stationView, fmtAmount, coverPhoto,
  // tier, caveat, dateText } (AntennaClaims.stationView and .fmtAmount,
  // MCStationPhotos.popupPhoto, OwnerBadge.tier, OwnerBadge.tooltip and
  // Account.dateText, the date format the gallery's captions use too).
  function cardModel(station, antenna, entries, node, deps) {
    var sv = deps.stationView(station, entries);
    var parts = {};
    (sv ? sv.rows : []).forEach(function (r) {
      var k = groupOf(r[0]);
      if (k) (parts[k] = parts[k] || []).push(r[1]);
    });
    var h = ownerHeight(antenna, deps.fmtAmount);
    if (h) (parts.antenna = parts.antenna || []).push(h);
    var rows = [];
    ROWS.forEach(function (r) {
      if (parts[r[0]]) rows.push({ key: r[0], icon: r[1], label: r[2], value: parts[r[0]].join(SEP) });
    });
    var cover = sv && deps.coverPhoto ? deps.coverPhoto(station) : null;
    if (!rows.length && !cover) return null;
    var tier = deps.tier(node);
    var approvedAt = sv && typeof sv.approvedAt === 'number' ? sv.approvedAt : null;
    var footer = { tier: tier, approvedAt: approvedAt, text: '', caveat: '' };
    if (tier === 'self_reported') {
      footer.text = 'Self-reported by the owner';
      footer.caveat = deps.caveat ? deps.caveat(node) : '';
    } else {
      var day = approvedAt && deps.dateText ? deps.dateText(approvedAt) : '';
      footer.text = 'Given by the node owner' + (day ? SEP + 'confirmed ' + day : '');
    }
    return { rows: rows, cover: cover || null, photos: sv ? sv.photos : [], footer: footer };
  }

  // viewerLine is the muted line under the card for a viewer who does not
  // own a node that has an owner: sign in (signed out) or link it in the
  // account (signed in). null for the owner, a node with no owner (the
  // "Claim this node" button is there instead) and a site without
  // accounts. viewer = {accountsOn, signedIn, link}; deps = {tier,
  // claimHref} (OwnerBadge).
  function viewerLine(node, viewer, deps) {
    if (!viewer || !viewer.accountsOn || viewer.link || !deps.tier(node)) return null;
    return viewer.signedIn
      ? { text: 'Is this your node?', linkText: 'Link it in your account', href: deps.claimHref(node) }
      : { text: 'Is this your node?', linkText: 'Sign in to manage it', href: '#/account' };
  }

  // claimForm is which form the section shows: 'owner' (the account link's
  // Save form), 'none' (a verified owner: no code form for anyone else) or
  // 'folded' (the code form behind "Claim this node": no owner, or a
  // self-reported one a verified claim can still upgrade).
  function claimForm(node, link, tierOf) {
    if (link) return 'owner';
    return tierOf(node) === 'verified' ? 'none' : 'folded';
  }

  // ── The "Claim this node" stepper (#1306 M4) ──────────────────────────────
  // Steps: 0 closed, 1 the antenna height (and, with accounts off, the
  // station details), 2 Get code, 3 the code in the name and an advert.
  // claimStep is the next step for an event: open (0 → 1), next (1 → 2),
  // back (2 → 1), cancel (1 or 2 → 0; a claim in flight at 3 is not
  // cancelled, Start over is its way back), issued (2 → 3, the server gave
  // the code) and startOver (3 → 1). An event a step does not take leaves
  // it where it is; a value that is no step is closed.
  var CLAIM_MOVES = {
    0: { open: 1 },
    1: { next: 2, cancel: 0 },
    2: { back: 1, cancel: 0, issued: 3 },
    3: { startOver: 1 }
  };
  function claimStep(step, ev) {
    var from = Object.prototype.hasOwnProperty.call(CLAIM_MOVES, step) ? Number(step) : 0;
    var to = CLAIM_MOVES[from][ev];
    return typeof to === 'number' ? to : from;
  }

  // claimRoute is how a viewer who does not own the node claims it, from
  // the viewer {accountsOn, signedIn} (AccountStation.viewer) and whether
  // the site has station details (owner decisions on #1306 A and C):
  //   via 'link': signed in: the account link code (POST /api/account/links);
  //     once the node reads linked, the height is saved through the link,
  //     so Edit is there at once for the details and a photo;
  //   via 'code' with signInHint: signed out: the anonymous height claim,
  //     with "Sign in first" above step 1;
  //   via 'code' with details: accounts off: there is no Edit to come
  //     back to, so step 1 keeps the station details fields too.
  // editLater: the line after the proof points at Edit.
  function claimRoute(viewer, detailsEnabled) {
    if (viewer && viewer.accountsOn) {
      return viewer.signedIn
        ? { via: 'link', details: false, signInHint: false, editLater: true }
        : { via: 'code', details: false, signInHint: true, editLater: true };
    }
    return { via: 'code', details: !!detailsEnabled, signInHint: false, editLater: false };
  }

  // claimStepLabels are the step indicator's three labels.
  function claimStepLabels(details) {
    return [details ? 'Height and details' : 'Antenna height', 'Get code', 'Name and advert'];
  }

  // answersHidden: /antenna or /station answered the #743 404, which a
  // hidden identity (#1023), an unknown node and a node with no position
  // share. Then the section is not shown at all. 503 (the terrain profile
  // is off) and other errors are not that answer.
  function answersHidden(antennaStatus, stationStatus) {
    return antennaStatus === 404 || stationStatus === 404;
  }

  // ── The owner's Edit (#1306 M2) ───────────────────────────────────────────
  // EDIT_FIELDS are the fields &field= can open Edit at: every My Mesh
  // completeness chip (StationCompleteness.ITEMS, #1303 M5) and gain and
  // contact; anything else opens Edit at its first field.
  var EDIT_FIELDS = ['height', 'hardware', 'antenna', 'gain', 'battery', 'solar', 'contact', 'photo'];
  // EDIT_SECTION is the node page section Edit is in: a link to Edit
  // anchors there (review PR#1348 N2).
  var EDIT_SECTION = 'node-antenna';

  // editButtonKind is the Edit button's look for the station's completeness
  // {done, total} (StationCompleteness.compute, #1306 M3): 'filled' while
  // details are missing, 'quiet' once all are given (owner decision 3).
  // Without a count (an answer the count needs is missing) it is 'filled'.
  function editButtonKind(c) {
    var ok = c && typeof c.done === 'number' && typeof c.total === 'number' && c.total > 0;
    return ok && c.done >= c.total ? 'quiet' : 'filled';
  }

  function splitHash(hash) {
    var s = String(hash == null ? '' : hash);
    var i = s.indexOf('?');
    return { path: i < 0 ? s : s.slice(0, i), query: i < 0 ? '' : s.slice(i + 1) };
  }

  // editParams reads the deep link: {edit, field}. edit is &edit=1 only;
  // field is one of EDIT_FIELDS, and only with edit.
  function editParams(hash) {
    var p;
    try { p = new URLSearchParams(splitHash(hash).query); } catch (e) { return { edit: false, field: '' }; }
    var edit = p.get('edit') === '1';
    var f = p.get('field') || '';
    return { edit: edit, field: edit && EDIT_FIELDS.indexOf(f) >= 0 ? f : '' };
  }

  // editHash is hash with Edit open (on: &edit=1, with the owner section
  // as the anchor, ?section=node-antenna) or closed (edit and that section
  // dropped, so a later re-render of the node page does not scroll back to
  // it, review PR#1348 N1). field= is dropped either way: the link opens
  // Edit at it once, and a re-render must not move the focus again. Every
  // other parameter is kept as it was.
  function editHash(hash, on) {
    var h = splitHash(hash);
    var p = new URLSearchParams(h.query);
    p.delete('edit');
    p.delete('field');
    if (on) {
      p.set('section', EDIT_SECTION);
      p.set('edit', '1');
    } else if (p.get('section') === EDIT_SECTION) {
      p.delete('section');
    }
    var q = p.toString();
    return h.path + (q ? '?' + q : '');
  }

  // emptyModel is the owner's card for a node with nothing given yet: the
  // header with Edit and ⋯, one muted line, no footer (nobody gave data).
  function emptyModel() {
    return { rows: [], cover: null, photos: [], footer: null, empty: true };
  }

  // ── DOM ─────────────────────────────────────────────────────────────────
  function el(tag, cls, text) {
    var e = root.document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function icon(id) {
    var doc = root.document;
    var s = doc.createElementNS(SVG_NS, 'svg');
    s.setAttribute('class', 'ph-icon sc-icon');
    s.setAttribute('aria-hidden', 'true');
    s.setAttribute('focusable', 'false');
    var use = doc.createElementNS(SVG_NS, 'use');
    use.setAttribute('href', SPRITE + id);
    s.appendChild(use);
    return s;
  }

  // buildGallery is the modal <dialog> of the approved photos, built on the
  // first tap of the thumbnail; Esc (native) and Close shut it, and the
  // focus goes back to the thumbnail.
  function buildGallery(card, thumb, m, deps) {
    var dlg = el('dialog', 'sc-gallery');
    dlg.setAttribute('data-testid', 'station-card-gallery');
    dlg.setAttribute('aria-label', 'Station photos');
    var head = el('div', 'sc-gallery-head');
    head.appendChild(el('h5', 'sc-gallery-title', 'Station photos'));
    var close = el('button', 'btn btn-secondary sc-gallery-close', 'Close');
    close.setAttribute('type', 'button');
    close.setAttribute('data-testid', 'station-card-gallery-close');
    close.addEventListener('click', function () { dlg.close(); });
    head.appendChild(close);
    dlg.appendChild(head);
    var pics = deps.renderPhotos ? deps.renderPhotos(deps.pubkey, m.photos) : null;
    if (pics) dlg.appendChild(pics);
    // Esc closes the dialog natively; it must not also reach the node
    // page's own Esc (back to the list, nodes.js).
    dlg.addEventListener('keydown', function (e) { if (e.key === 'Escape') e.stopPropagation(); });
    // A close that a theme-refresh's move reopens at once (adopt() in
    // antenna-claims.js) leaves the focus in the gallery.
    dlg.addEventListener('close', function () { if (!dlg.open && thumb.isConnected !== false && thumb.focus) thumb.focus(); });
    card.appendChild(dlg);
    return dlg;
  }

  // ownerActions builds the owner's tools for the card header (#1306 M2):
  // Edit (a pencil; filled or quiet, editButtonKind) and ⋯, a menu button
  // with Remove height and, where the site has station details, Remove
  // details. o = { kind, detailsEnabled, onEdit(), onRemove(part) }; part
  // is 'height' or 'details'. The menu closes on a choice, on Esc (which
  // then stays in the menu: the node page's own Esc goes back to the list)
  // and on a tap outside; the arrows move between its items. Returns
  // { el, edit, more, menu }.
  function ownerActions(o) {
    var doc = root.document;
    var box = el('div', 'sc-actions');
    var edit = el('button', 'btn ' + (o.kind === 'quiet' ? 'btn-secondary' : 'btn-primary') + ' sc-edit');
    edit.setAttribute('type', 'button');
    edit.setAttribute('data-testid', 'station-card-edit');
    edit.setAttribute('data-kind', o.kind === 'quiet' ? 'quiet' : 'filled');
    edit.appendChild(icon('ph-pencil-simple'));
    edit.appendChild(el('span', null, 'Edit'));
    edit.addEventListener('click', function () { o.onEdit(); });
    var more = el('button', 'btn btn-secondary sc-more');
    more.setAttribute('type', 'button');
    more.setAttribute('data-testid', 'station-card-more');
    more.setAttribute('aria-label', 'More station actions');
    more.setAttribute('aria-haspopup', 'menu');
    more.setAttribute('aria-expanded', 'false');
    more.setAttribute('aria-controls', 'scMoreMenu');
    more.appendChild(icon('ph-dots-three'));
    var menu = el('div', 'sc-menu');
    menu.id = 'scMoreMenu';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', 'More station actions');
    menu.setAttribute('data-testid', 'station-card-menu');
    menu.hidden = true;
    var items = [['height', 'Remove height']];
    if (o.detailsEnabled) items.push(['details', 'Remove details']);
    var buttons = items.map(function (it) {
      var b = el('button', 'sc-menu-item', it[1]);
      b.setAttribute('type', 'button');
      b.setAttribute('role', 'menuitem');
      b.setAttribute('tabindex', '-1');
      b.setAttribute('data-testid', 'station-card-remove-' + it[0]);
      b.addEventListener('click', function () { close(false); o.onRemove(it[0]); });
      menu.appendChild(b);
      return b;
    });
    function outside(e) { if (!box.contains(e.target)) close(false); }
    function open() {
      menu.hidden = false;
      more.setAttribute('aria-expanded', 'true');
      doc.addEventListener('click', outside);
      if (buttons[0]) buttons[0].focus();
    }
    function close(focusMore) {
      if (menu.hidden) return;
      menu.hidden = true;
      more.setAttribute('aria-expanded', 'false');
      doc.removeEventListener('click', outside);
      if (focusMore) more.focus();
    }
    more.addEventListener('click', function () { if (menu.hidden) open(); else close(false); });
    menu.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); close(true); return; }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      e.preventDefault();
      var i = buttons.indexOf(e.target);
      var next = buttons[(i + (e.key === 'ArrowDown' ? 1 : buttons.length - 1)) % buttons.length];
      if (next) next.focus();
    });
    more.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !menu.hidden) { e.stopPropagation(); e.preventDefault(); close(true); }
    });
    box.appendChild(edit);
    box.appendChild(more);
    box.appendChild(menu);
    return { el: box, edit: edit, more: more, menu: menu };
  }

  // renderCard fills host with the card of model m (cardModel, or
  // emptyModel for an owner). deps = { pubkey, node, badgeEl, photoUrl,
  // renderPhotos, actions, meter }: actions is the owner's
  // ownerActions().el, put in the header, and meter the owner's
  // completeness meter (StationCompleteness.meterEl, #1306 M3), right under
  // it; a visitor's card has neither.
  function renderCard(host, m, deps) {
    var card = el('div', 'sc-card');
    card.setAttribute('data-testid', 'station-card');
    var head = el('div', 'sc-head');
    head.appendChild(el('h5', 'sc-title', 'Station'));
    if (deps.actions) head.appendChild(deps.actions);
    card.appendChild(head);
    if (deps.meter) {
      card.classList.add('sc-has-meter');
      card.appendChild(deps.meter);
    }
    var thumbUrl = m.cover && deps.photoUrl ? deps.photoUrl(deps.pubkey, m.cover.id, 'thumb') : '';
    if (thumbUrl) {
      var thumb = el('button', 'sc-thumb');
      thumb.setAttribute('type', 'button');
      thumb.setAttribute('data-testid', 'station-card-thumb');
      thumb.setAttribute('aria-label', 'Station photo: open the photo gallery');
      thumb.setAttribute('aria-haspopup', 'dialog');
      var img = el('img');
      img.decoding = 'async';
      img.alt = '';
      img.width = m.cover.width;
      img.height = m.cover.height;
      img.src = thumbUrl;
      // A photo rejected meanwhile answers 404: no broken image.
      img.addEventListener('error', function () { thumb.remove(); });
      thumb.appendChild(img);
      var gallery = null;
      thumb.addEventListener('click', function () {
        if (!gallery) gallery = buildGallery(card, thumb, m, deps);
        if (!gallery.open) gallery.showModal();
      });
      card.appendChild(thumb);
    }
    if (m.rows.length) {
      var dl = el('dl', 'sc-rows');
      m.rows.forEach(function (r) {
        var row = el('div', 'sc-row');
        row.setAttribute('data-testid', 'station-card-row');
        row.setAttribute('data-row', r.key);
        var dt = el('dt', 'sc-label');
        dt.appendChild(icon(r.icon));
        dt.appendChild(el('span', null, r.label));
        var dd = el('dd', 'sc-value', r.value);
        if (r.key === 'contact') dd.setAttribute('data-testid', 'station-card-contact');
        row.appendChild(dt);
        row.appendChild(dd);
        dl.appendChild(row);
      });
      card.appendChild(dl);
    }
    if (m.empty) {
      var none = el('p', 'sc-empty', 'Nothing is given for this station yet. Add the height and the station details with Edit.');
      none.setAttribute('data-testid', 'station-card-empty');
      card.appendChild(none);
    }
    if (!m.footer) {
      host.appendChild(card);
      return card;
    }
    var foot = el('p', 'sc-footer');
    foot.setAttribute('data-testid', 'station-card-footer');
    foot.appendChild(el('span', 'sc-footer-text', m.footer.text));
    var badge = deps.badgeEl ? deps.badgeEl(deps.node) : null;
    if (badge) foot.appendChild(badge);
    card.appendChild(foot);
    if (m.footer.caveat) {
      var cav = el('p', 'sc-caveat', m.footer.caveat);
      cav.setAttribute('data-testid', 'station-card-caveat');
      card.appendChild(cav);
    }
    host.appendChild(card);
    return card;
  }

  root.StationCard = {
    ROWS: ROWS,
    groupOf: groupOf,
    ownerHeight: ownerHeight,
    cardModel: cardModel,
    viewerLine: viewerLine,
    claimForm: claimForm,
    claimStep: claimStep,
    claimRoute: claimRoute,
    claimStepLabels: claimStepLabels,
    answersHidden: answersHidden,
    EDIT_FIELDS: EDIT_FIELDS,
    editButtonKind: editButtonKind,
    editParams: editParams,
    editHash: editHash,
    emptyModel: emptyModel,
    ownerActions: ownerActions,
    renderCard: renderCard
  };
})(typeof window !== 'undefined' ? window : this);
