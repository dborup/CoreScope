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

(function (root) {
  var SPRITE = '/icons/phosphor-sprite.svg#';
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var SEP = ' · ';
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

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

  // fmtDay is a time in ms as "13 Dec 2026" (the viewer's day), or ''.
  function fmtDay(ms) {
    if (typeof ms !== 'number' || !isFinite(ms) || ms <= 0) return '';
    var d = new Date(ms);
    return d.getDate() + ' ' + MONTHS[d.getMonth()] + ' ' + d.getFullYear();
  }

  // ownerHeight is the /antenna answer's height when the owner gave it
  // ("18.5 m above ground"), otherwise '': an estimate, an operator height
  // or a role default is the site's, not the owner's (those stay on the
  // "This site's height" line).
  function ownerHeight(a) {
    if (!a || a.antennaSource !== 'owner' || typeof a.antennaM !== 'number' || !isFinite(a.antennaM)) return '';
    return a.antennaM.toFixed(1).replace(/\.0$/, '') + ' m above ground';
  }

  // cardModel is the card for a /station answer, an /antenna answer, the
  // hardware catalogue and the node: { rows: [{key, icon, label, value}],
  // cover, photos, footer: {tier, approvedAt, text, caveat} }, or null when
  // there is nothing to show. deps = { stationView, coverPhoto, tier,
  // caveat } (AntennaClaims.stationView, MCStationPhotos.popupPhoto,
  // OwnerBadge.tier and OwnerBadge.tooltip).
  function cardModel(station, antenna, entries, node, deps) {
    var sv = deps.stationView(station, entries);
    var parts = {};
    (sv ? sv.rows : []).forEach(function (r) {
      var k = groupOf(r[0]);
      if (k) (parts[k] = parts[k] || []).push(r[1]);
    });
    var h = ownerHeight(antenna);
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
      var day = fmtDay(approvedAt);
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

  // answersHidden: /antenna or /station answered the #743 404, which a
  // hidden identity (#1023), an unknown node and a node with no position
  // share. Then the section is not shown at all. 503 (the terrain profile
  // is off) and other errors are not that answer.
  function answersHidden(antennaStatus, stationStatus) {
    return antennaStatus === 404 || stationStatus === 404;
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
  dlg.addEventListener('close', function () { if (thumb.isConnected !== false && thumb.focus) thumb.focus(); });
    card.appendChild(dlg);
    return dlg;
  }

  // renderCard fills host with the card of model m (cardModel). deps =
  // { pubkey, node, badgeEl, photoUrl, renderPhotos }.
  function renderCard(host, m, deps) {
    var card = el('div', 'sc-card');
    card.setAttribute('data-testid', 'station-card');
    var head = el('div', 'sc-head');
    head.appendChild(el('h5', 'sc-title', 'Station'));
    card.appendChild(head);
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
    fmtDay: fmtDay,
    ownerHeight: ownerHeight,
    cardModel: cardModel,
    viewerLine: viewerLine,
    claimForm: claimForm,
    answersHidden: answersHidden,
    renderCard: renderCard
  };
})(typeof window !== 'undefined' ? window : this);
