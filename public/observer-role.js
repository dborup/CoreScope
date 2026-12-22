/* #1247 — an observer's role: the detail page's "Type" card (M1) and, on
 * the Observers list (M3), the "Exit node" badge and the ?role=exitnode
 * filter.
 *
 * The card and the badge read only the API's two fields: role ("exitnode" or null) and
 * role_source ("device", "rule" or null); the server owns the precedence
 * (the device's own status `role` wins over the operator's firmware rule).
 * Every string in the card is a constant here, never observer data, so the
 * card is safe to interpolate into the detail page's HTML.
 *
 * The list's filter, count and role sort also take the #1282 exit-node
 * hint as a "measured" exit, through ExitNodeHint.hintShown (roleRank).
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

  // roleRank(o) -> 2 for a defined exit (the API's resolved `role`, from
  // the device or a rule), 1 for a measured exit (#1282: ExitNodeHint
  // .hintShown, the hint's own precedence check: the server's hint and
  // no role or role source, so a withdrawn device role is not one), 0 for
  // the rest. The ?role=exitnode filter, its count and the ?sort=role
  // order all read it (owner request on #1329).
  function roleRank(o) {
    if (!o) return 0;
    if (o.role === 'exitnode') return 2;
    var H = typeof window !== 'undefined' ? window.ExitNodeHint : null;
    return H && H.hintShown(o) ? 1 : 0;
  }

  // The filter predicate: a defined or a measured exit passes the
  // exitnode filter; an unknown device value or a withdrawn role never.
  function matchesRole(o, filter) {
    return !filter || rankMatches(roleRank(o), filter);
  }
  // The same predicate on a rank already computed (rolePass); one rule.
  function rankMatches(rank, filter) {
    return !filter || (filter === 'exitnode' && rank > 0);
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

  // rolePass(list, filter) -> { rows, counts: { exitnode, defined, measured } }.
  // The counts are over the whole list, so the summary link keeps its
  // number while the filter is on. One pass; no copy without a filter.
  function rolePass(list, filter) {
    var arr = list || [];
    var rows = filter ? [] : arr;
    var defined = 0, measured = 0;
    for (var i = 0; i < arr.length; i++) {
      var r = roleRank(arr[i]);
      if (r === 2) defined++;
      else if (r === 1) measured++;
      if (filter && rankMatches(r, filter)) rows.push(arr[i]);
    }
    return { rows: rows, counts: { exitnode: defined + measured, defined: defined, measured: measured } };
  }

  // The badge in the list's Name cell, next to listener/repeater. Constants
  // only: never observer text.
  function badge(obs) {
    var i = info(obs);
    if (!i) return '';
    return ' <span class="badge-exitnode" data-observer-role="' + i.role + '" title="' + i.label +
      (i.source ? ': ' + i.source : '') + '. A label only; it changes nothing else (#1247).">' + i.label + '</span>';
  }

  // The list's "Exit node" column (#1329, sorted by ?sort=role): the rank
  // as a word. Constants only.
  var RANK_TEXT = ['', 'Measured', 'Defined'];
  var RANK_TITLE = ['', 'Measured: behaves like an exit node, from its traffic (#1282)',
    'Defined: an exit node by the device or a firmware rule (#1247)'];
  function rankCell(rank) {
    var t = rank === 1 || rank === 2 ? RANK_TEXT[rank] : '';
    return t ? '<span data-role-rank="' + rank + '" title="' + RANK_TITLE[rank] + '">' + t + '</span>' : '<span class="text-muted">—</span>';
  }

  var GLOBE = '<svg class="ph-icon" aria-hidden="true" focusable="false"><use href="/icons/phosphor-sprite.svg#ph-globe"></use></svg>';
  var X = '<svg class="ph-icon" aria-hidden="true" focusable="false"><use href="/icons/phosphor-sprite.svg#ph-x"></use></svg>';

  function count(v) { return Math.max(0, Math.floor(Number(v) || 0)); }

  // The Observers summary's "N exit nodes" link (to #/observers?role=exitnode)
  // and, while the filter is on, its Clear chip. `role` is {exitnode,
  // defined, measured, filter}; with measured exits the count shows the
  // split: "6 exit nodes (2 defined, 4 measured)". Nothing on an instance
  // without exit nodes unless the filter is on.
  function summaryHtml(role) {
    if (!role) return '';
    var n = count(role.exitnode);
    var measured = count(role.measured);
    var split = measured ? ' (' + count(role.defined) + ' defined, ' + measured + ' measured)' : '';
    var f = typeof role.filter === 'string' && Object.prototype.hasOwnProperty.call(LABELS, role.filter) ? role.filter : null;
    if (!n && !f) return '';
    var html = '<a class="obs-stat obs-role-stat" href="#/observers?role=exitnode" data-action="obs-role-filter"' +
      ' data-testid="obs-role-stat" title="Show only the exit nodes: defined by the device or a firmware rule, or measured from their traffic">' +
      GLOBE + ' ' + n + ' exit node' + (n === 1 ? '' : 's') + split + '</a>';
    if (f) {
      html += '<button type="button" class="obs-position-chip obs-role-chip" data-action="obs-role-clear" data-testid="obs-role-clear"' +
        ' aria-label="Type: ' + LABELS[f] + ' — clear the filter">Type: ' + LABELS[f] + ' ' + X + ' Clear</button>';
    }
    return html;
  }

  window.ObserverRole = {
    info: info, renderCard: renderCard,
    roleRank: roleRank, matchesRole: matchesRole, parseRoleFilter: parseRoleFilter, withRoleFilter: withRoleFilter,
    rolePass: rolePass, rankCell: rankCell, badge: badge, summaryHtml: summaryHtml,
  };
})();
