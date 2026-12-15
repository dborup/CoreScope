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
// The badge is about owning the node, not about the person. A click goes to
// the node page's owner/antenna section (?section=node-antenna; a second
// tap scrolls again, see DeepLinkScroll.retap). The compact
// form (icon only, with an accessible label) is for the Nodes list and the
// map popup. The owner name (ownerName, node detail only) is given under the
// #1114 owner-list consent: the owner's display name when they opted in to
// show it (#1301), with the station's public contact then a separate
// ownerContact ("Contact: …"); otherwise the public contact itself. The
// server leaves both out without the consent.
//
// Every helper returns an HTML string; every server value in it goes through
// esc() (the name, the date) or encodeURIComponent (the key). No DOM, no
// network: tested in Node (test-1127-owner-badge.js).

(function (root) {
  var SPRITE = '/icons/phosphor-sprite.svg#';
  var VERIFIED = 'verified';
  var SELF = 'self_reported';
  var CLAIM_ROLES = { repeater: true, room: true };

  function esc(s) {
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

  function icon(n) {
    return tier(n) === VERIFIED ? 'ph-seal-check' : 'ph-user-check';
  }

  function svg(n) {
    return '<svg class="ph-icon" aria-hidden="true" focusable="false"><use href="' + SPRITE + icon(n) + '"/></svg>';
  }

  function key(n) { return encodeURIComponent(String((n && n.public_key) || '')); }

  function sectionHref(n) { return '#/nodes/' + key(n) + '?section=node-antenna'; }
  function claimHref(n) { return '#/account?tab=links&node=' + key(n); }

  function cls(n) { return tier(n) === VERIFIED ? 'owner-badge-verified' : 'owner-badge-self'; }

  // header is the node page badge: a link to the owner section. '' without
  // an active link.
  function header(n) {
    if (!tier(n)) return '';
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

  // claimLink is offered on a repeater or room with no active link.
  function claimLink(n) {
    if (!n || tier(n) || !CLAIM_ROLES[n.role]) return '';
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
    compact: compact,
    upgradeHint: upgradeHint
  };
})(typeof window !== 'undefined' ? window : this);
