/* #1247 M1 — an observer's role on its detail page: the "Type" card.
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

  window.ObserverRole = { info: info, renderCard: renderCard };
})();
