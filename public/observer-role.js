/* #1247 — an observer's role: the detail page's "Type" card (M1) and, on
 * the Observers list (M3), the "Exit node" badge and the ?role=exitnode
 * filter.
 *
 * Reads only the API's two fields: role ("exitnode" or null) and
 * role_source ("device", "rule" or null); the server owns the precedence
 * (the device's own status `role` wins over the operator's firmware rule).
 * Every string in the card is a constant here, never observer data, so the
 * card is safe to interpolate into the detail page's HTML.
 *
 * The role is a label only, independent of the Relay card (can_relay).
 */
(function () {
  'use strict';

  // The display label is an open question on #1247 ("Exit node" or
  // "Gateway"); it lives here only.
  var LABELS = { exitnode: 'Exit node' };
  var SOURCES = { device: 'reported by the device', rule: 'by firmware rule' };

  function info(obs) {
    var role = obs && obs.role;
    if (typeof role !== 'string' || !Object.prototype.hasOwnProperty.call(LABELS, role)) return null;
    var src = obs.role_source;
    return {
      role: role,
      label: LABELS[role],
      source: typeof src === 'string' && Object.prototype.hasOwnProperty.call(SOURCES, src) ? SOURCES[src] : '',
    };
  }

  function renderCard(obs) {
    var i = info(obs);
    if (!i) return '';
    return '<div class="stat-card" data-obs-card="type">' +
      '<div class="stat-label">Type</div>' +
      '<div class="stat-value" data-observer-role="' + i.role + '">' + i.label +
      (i.source ? '<div class="obs-role-source text-muted">' + i.source + '</div>' : '') +
      '</div></div>';
  }

  // ── #1247 M3: the Observers list ──

  // The filter predicate. Only the API's resolved `role` counts, so an
  // unknown device value or a withdrawn role never passes.
  function matchesRole(o, filter) {
    if (!filter) return true;
    return !!o && o.role === filter;
  }

  function hashParam(hash, name) {
    var q = String(hash || '');
    var at = q.indexOf('?');
    return at < 0 ? '' : String(new URLSearchParams(q.slice(at + 1)).get(name) || '');
  }

  // parseRoleFilter(hash) -> 'exitnode' | null, from the hash's ?role=.
  function parseRoleFilter(hash) {
    var v = hashParam(hash, 'role').toLowerCase();
    return Object.prototype.hasOwnProperty.call(LABELS, v) ? v : null;
  }

  // withRoleFilter(hash, role) -> the hash with ?role= set to a known role,
  // or removed; the other params keep their order (ObserverPosition's
  // withHashParams, shared with ?position= and ?sort=).
  function withRoleFilter(hash, role) {
    var known = typeof role === 'string' && Object.prototype.hasOwnProperty.call(LABELS, role);
    return window.ObserverPosition.withHashParams(hash, { role: known ? role : null });
  }

  // rolePass(list, filter) -> { rows, counts: { exitnode } }. The count is
  // over the whole list, so the summary link keeps its number while the
  // filter is on. One pass; no copy without a filter.
  function rolePass(list, filter) {
    var arr = list || [];
    var n = 0;
    for (var i = 0; i < arr.length; i++) if (matchesRole(arr[i], 'exitnode')) n++;
    return { rows: filter ? arr.filter(function (o) { return matchesRole(o, filter); }) : arr, counts: { exitnode: n } };
  }

  // The badge in the list's Name cell, next to listener/repeater. Constants
  // only: never observer text.
  function badge(obs) {
    var i = info(obs);
    if (!i) return '';
    return ' <span class="badge-exitnode" data-observer-role="' + i.role + '" title="' + i.label +
      (i.source ? ': ' + i.source : '') + '. A label only; it changes nothing else (#1247).">' + i.label + '</span>';
  }

  var GLOBE = '<svg class="ph-icon" aria-hidden="true" focusable="false"><use href="/icons/phosphor-sprite.svg#ph-globe"></use></svg>';
  var X = '<svg class="ph-icon" aria-hidden="true" focusable="false"><use href="/icons/phosphor-sprite.svg#ph-x"></use></svg>';

  // The Observers summary's "N exit nodes" link (to #/observers?role=exitnode)
  // and, while the filter is on, its Clear chip. `role` is {exitnode, filter}.
  // Nothing on an instance without exit nodes unless the filter is on.
  function summaryHtml(role) {
    if (!role) return '';
    var n = Math.max(0, Math.floor(Number(role.exitnode) || 0));
    var f = typeof role.filter === 'string' && Object.prototype.hasOwnProperty.call(LABELS, role.filter) ? role.filter : null;
    if (!n && !f) return '';
    var html = '<a class="obs-stat obs-role-stat" href="#/observers?role=exitnode" data-action="obs-role-filter"' +
      ' data-testid="obs-role-stat" title="Show only the exit nodes">' + GLOBE + ' ' +
      n + ' exit node' + (n === 1 ? '' : 's') + '</a>';
    if (f) {
      html += '<button type="button" class="obs-position-chip obs-role-chip" data-action="obs-role-clear" data-testid="obs-role-clear"' +
        ' aria-label="Type: ' + LABELS[f] + ' — clear the filter">Type: ' + LABELS[f] + ' ' + X + ' Clear</button>';
    }
    return html;
  }

  // The badge's text colour: black or white, whichever is AA on the badge
  // colour in effect (style.css default, the customizer's obsExitNode, a
  // server theme), through the shared MCContrast helper (roles.js). Written
  // as --obs-exitnode-text on `el`; without the helper, or for a colour it
  // cannot read, the inline value is dropped and the stylesheet default
  // applies. One getComputedStyle read per call.
  var contrastOverride = null;
  function syncBadgeText(el) {
    if (!el || !el.style) return null;
    var mc = contrastOverride || window.MCContrast;
    var text = null;
    if (mc && typeof mc.readableTextOn === 'function' && typeof getComputedStyle === 'function') {
      var bg = String(getComputedStyle(el).getPropertyValue('--obs-exitnode') || '').trim();
      text = bg ? mc.readableTextOn(bg, null) : null;
    }
    if (text) el.style.setProperty('--obs-exitnode-text', text);
    else el.style.removeProperty('--obs-exitnode-text');
    return text;
  }

  window.ObserverRole = {
    info: info, renderCard: renderCard,
    matchesRole: matchesRole, parseRoleFilter: parseRoleFilter, withRoleFilter: withRoleFilter,
    rolePass: rolePass, badge: badge, summaryHtml: summaryHtml, syncBadgeText: syncBadgeText,
    _setContrast: function (mc) { contrastOverride = mc || null; },
  };
})();
