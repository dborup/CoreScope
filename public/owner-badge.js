/* === CoreScope — owner-badge.js (#1127 M2) === */
'use strict';

// The owner badge: what we know about who owns a node, next to its name.
//
// Owner decision of 2026-12-03 on #1127, three states from the node's
// ownerTier (GET /api/nodes and GET /api/nodes/{pubkey}, #1127 M1):
//   verified       filled accent badge, rosette-with-check, "Verified owner";
//                  tooltip "Ownership proven by the node's own advert, <date>"
//   self_reported  outlined muted badge, user-check, "Owner"; tooltip "The
//                  owner signed in to the node as admin; MeshView has not
//                  checked this itself"
//   (absent)       no badge; the node page offers "Is this your node? Claim it"
//                  on a node that can be owned (ownable): a repeater, a room,
//                  or a companion the server marks a Scout (node detail
//                  scout; channelregistry/account scout.go)
// The badge is about owning the node, not about the person. A click goes to
// the node page's owner/antenna section (?section=node-antenna; a second
// tap scrolls again, see DeepLinkScroll.retap). On a companion the node page
// badge is not a link: a companion has no station section, and its owner
// count shows only when an owner chose to show it. The compact
// form (icon only, with an accessible label) is for the Nodes list and the
// map popup. The owner name (ownerName, node detail only) is given under the
// #1114 owner-list consent: the owner's display name when they opted in to
// show it (#1301), with the station's public contact then a separate
// ownerContact ("Contact: …"); otherwise the public contact itself. The
// server leaves both out without the consent.
//
// Every helper returns an HTML string; every server value in it goes through
// esc() (the name, the date) or encodeURIComponent (the key). The one
// exception is badgeEl (#1306 M1), the station card footer's badge: a DOM
// builder (createElement + textContent, the icon by a constant sprite id),
// so no HTML is made from it. No network: tested in Node
// (test-1127-owner-badge.js, test-1306-station-card.js).

(function (root) {
  var SPRITE = '/icons/phosphor-sprite.svg#';
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var VERIFIED = 'verified';
  var SELF = 'self_reported';
  var CLAIM_ROLES = { repeater: true, room: true };

  // #1751: the shared escapeHtml of app.js, which also drops a name's
  // direction marks; exact=true keeps them for a value that is read back.
  // The body below only runs without app.js, as in unit tests.
  function esc(s, exact) {
    if (typeof window !== 'undefined' && typeof window.escapeHtml === 'function') return window.escapeHtml(s, exact === true);
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // tier is the node's ownerTier when it is one of the two known values,
  // otherwise '' (no badge): an unknown value never shows as verified.
  function tier(n) {
    var t = n && n.ownerTier;
    return t === VERIFIED || t === SELF ? t : '';
  }

  // sinceDate is ownerSince as YYYY-MM-DD (UTC), or '' when it is missing
  // or not a date.
  function sinceDate(n) {
    var d = new Date(n && n.ownerSince);
    return n && n.ownerSince && !isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : '';
  }

  function label(n) {
    var t = tier(n);
    return t === VERIFIED ? 'Verified owner' : t === SELF ? 'Owner' : '';
  }

  function tooltip(n) {
    var t = tier(n);
    if (t === VERIFIED) {
      var d = sinceDate(n);
      return 'Ownership proven by the node’s own advert' + (d ? ', ' + d : '');
    }
    if (t === SELF) return 'The owner signed in to the node as admin; MeshView has not checked this itself';
    return '';
  }

  // note is the same facts as the tooltip, as visible text: a title never
  // shows on a touch screen, and a tap on the badge navigates away
  // (review of PR #1166, F5).
  function note(n) {
    var t = tier(n);
    if (!t) return '';
    var text = t === VERIFIED
      ? 'Proven by the node’s own advert' + (sinceDate(n) ? ', ' + sinceDate(n) : '')
      : 'The owner signed in as admin; MeshView has not checked this itself';
    return '<span class="owner-note" data-testid="owner-note">' + esc(text) + '</span>';
  }

  // iconId is the sprite id of the tier's icon, '' without a tier.
  function iconId(n) {
    var t = tier(n);
    return t === VERIFIED ? 'ph-seal-check' : t === SELF ? 'ph-user-check' : '';
  }

  function svg(n) {
    return '<svg class="ph-icon" aria-hidden="true" focusable="false"><use href="' + SPRITE + iconId(n) + '"/></svg>';
  }

  function key(n) { return encodeURIComponent(String((n && n.public_key) || '')); }

  function sectionHref(n) { return '#/nodes/' + key(n) + '?section=node-antenna'; }
  function claimHref(n) { return '#/account?tab=links&node=' + key(n); }

  function cls(n) { return tier(n) === VERIFIED ? 'owner-badge-verified' : 'owner-badge-self'; }

  // header is the node page badge: a link to the owner section, or on a
  // companion the badge alone (it has no station section). '' without an
  // active link.
  function header(n) {
    if (!tier(n)) return '';
    if (isCompanion(n)) {
      return '<span class="owner-badge owner-badge-static ' + cls(n) + '" title="' + esc(tooltip(n)) + '"' +
        ' data-owner-tier="' + tier(n) + '" data-testid="owner-badge">' + svg(n) + '<span>' + esc(label(n)) + '</span></span>';
    }
    return '<a class="owner-badge ' + cls(n) + '" href="' + sectionHref(n) + '" title="' + esc(tooltip(n)) + '"' +
      ' data-owner-tier="' + tier(n) + '" data-section-link data-testid="owner-badge">' + svg(n) + '<span>' + esc(label(n)) + '</span></a>';
  }

  // ownerName is "Owned by …" when the server sent a public name.
  function ownerName(n) {
    var name = n && typeof n.ownerName === 'string' ? n.ownerName.trim() : '';
    return name ? '<span class="owner-name" data-testid="owner-name">Owned by ' + esc(name) + '</span>' : '';
  }

  // ownerContact is "Contact: …" when the server sent the public contact
  // apart from the owner name (#1301).
  function ownerContact(n) {
    var c = n && typeof n.ownerContact === 'string' ? n.ownerContact.trim() : '';
    return c ? '<span class="owner-contact" data-testid="owner-contact">Contact: ' + esc(c) + '</span>' : '';
  }

  function isCompanion(n) { return String(n && n.role || '').toLowerCase() === 'companion'; }

  // ownable: a node an account can own, so the node page has its owner
  // count: a repeater or room, or a companion while it is a Scout or once it
  // has an owner (only a Scout can be linked; it stays owned after).
  function ownable(n) {
    if (!n) return false;
    if (CLAIM_ROLES[n.role]) return true;
    return isCompanion(n) && (n.scout === true || !!tier(n));
  }

  // claimLink is offered on an ownable node with no active link.
  function claimLink(n) {
    if (!n || tier(n) || !ownable(n)) return '';
    return '<a class="owner-claim" href="' + claimHref(n) + '" data-testid="owner-claim">Is this your node? Claim it</a>';
  }

  // compact is the icon-only badge for the Nodes list and the map popup.
  function compact(n) {
    if (!tier(n)) return '';
    // One empty span, its icon a CSS mask (style.css): rendered on every
    // row of a 2,000-node list, so no <svg><use> here.
    return '<span class="owner-badge-compact ' + cls(n) + '" role="img" aria-label="' + esc(label(n)) + '" title="' +
      esc(label(n) + ': ' + tooltip(n)) + '" data-owner-tier="' + tier(n) + '" data-testid="owner-badge-compact"></span>';
  }

  // badgeEl is the badge as an element, not a link (#1306 M1: the station
  // card's footer is in the section the header badge links to), or null
  // without a tier.
  function badgeEl(n) {
    var id = iconId(n);
    if (!id) return null;
    var doc = root.document;
    var b = doc.createElement('span');
    b.className = 'owner-badge owner-badge-static ' + cls(n);
    b.title = tooltip(n);
    b.setAttribute('data-owner-tier', tier(n));
    b.setAttribute('data-testid', 'station-card-badge');
    var s = doc.createElementNS(SVG_NS, 'svg');
    s.setAttribute('class', 'ph-icon');
    s.setAttribute('aria-hidden', 'true');
    s.setAttribute('focusable', 'false');
    var use = doc.createElementNS(SVG_NS, 'use');
    use.setAttribute('href', SPRITE + id);
    s.appendChild(use);
    b.appendChild(s);
    var t = doc.createElement('span');
    t.textContent = label(n);
    b.appendChild(t);
    return b;
  }

  // upgradeHint is the owner section's hint on a self-reported link.
  function upgradeHint(n) {
    if (tier(n) !== SELF) return '';
    return '<p class="owner-upgrade-hint" data-testid="owner-upgrade-hint">' + svg(n) +
      ' <a href="' + claimHref(n) + '">Make it verified: put the code in the node’s name</a></p>';
  }

  root.OwnerBadge = {
    tier: tier,
    label: label,
    tooltip: tooltip,
    sinceDate: sinceDate,
    sectionHref: sectionHref,
    claimHref: claimHref,
    header: header,
    note: note,
    ownerName: ownerName,
    ownerContact: ownerContact,
    claimLink: claimLink,
    ownable: ownable,
    compact: compact,
    upgradeHint: upgradeHint,
    iconId: iconId,
    badgeEl: badgeEl
  };
})(typeof window !== 'undefined' ? window : this);
