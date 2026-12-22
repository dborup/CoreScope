/* #1340 M2: the neighbour list's honest "unknown" (shared by the node page and
 * the node side pane through nodes.js renderNeighborData).
 *
 * The server's /api/nodes/{pubkey}/neighbors sends three kinds of row:
 *   - resolved:  a pubkey (the neighbour is known);
 *   - ambiguous: no pubkey, ambiguous=true and the candidate nodes the hop
 *                prefix matches. The server already drops hidden and
 *                blacklisted candidates (#1023 M3);
 *   - unknown:   no pubkey and no visible candidate (unresolved=true): the
 *                prefix matches no node, or only hidden ones.
 *
 * A weak row (score under WEAK_SCORE_MAX and at most WEAK_OBS_MAX
 * observations) is hidden behind "Include N weak", which ?neighbors=all on
 * the hash deep-links. The two limits are hardcoded for now and belong in
 * the customizer later (AGENTS.md rule 8). The whole rule is
 * isWeakNeighbor: change it there and nowhere else.
 *
 * Pure functions only: no DOM, no globals, no requests. The HTML helper takes
 * its escape function as a parameter.
 */
(function (root) {
  'use strict';

  var WEAK_SCORE_MAX = 0.05; // a row is weak when its score is under this…
  var WEAK_OBS_MAX = 2;      // …and it was seen at most this many times
  var SHOW_ALL_PARAM = 'neighbors';
  var SHOW_ALL_VALUE = 'all';
  var KINDS = ['resolved', 'ambiguous', 'unknown'];

  function shortKey(pk) { return String(pk || '').slice(0, 8); }

  function visibleCandidates(nb) {
    var out = [];
    var list = nb && Array.isArray(nb.candidates) ? nb.candidates : [];
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      if (c && typeof c.pubkey === 'string' && c.pubkey) out.push(c);
    }
    return out;
  }

  // classifyNeighbor → { kind: 'resolved' | 'ambiguous' | 'unknown', candidates }
  function classifyNeighbor(nb) {
    if (nb && nb.pubkey && !nb.ambiguous) return { kind: 'resolved', candidates: [] };
    var c = visibleCandidates(nb);
    if (c.length) return { kind: 'ambiguous', candidates: c };
    return { kind: 'unknown', candidates: [] };
  }

  function readNumber(v) {
    if (v == null || v === '') return NaN;
    return Number(v);
  }

  // The hide rule, in this one place. A row with a missing or non-numeric
  // score or count is never weak: nothing is hidden on data we cannot read.
  function isWeakNeighbor(nb) {
    if (!nb) return false;
    var score = readNumber(nb.score);
    var count = readNumber(nb.count);
    return isFinite(score) && isFinite(count) && score < WEAK_SCORE_MAX && count <= WEAK_OBS_MAX;
  }

  // partitionNeighbors → { rows, total, weak, hiddenCount, hiddenByKind, weakByKind, showAll }
  // rows keeps the input order. O(n).
  function partitionNeighbors(list, showAll) {
    list = Array.isArray(list) ? list : [];
    var rows = [];
    var weakByKind = { resolved: 0, ambiguous: 0, unknown: 0 };
    var weak = 0;
    for (var i = 0; i < list.length; i++) {
      var nb = list[i];
      if (isWeakNeighbor(nb)) {
        weak++;
        weakByKind[classifyNeighbor(nb).kind]++;
        if (!showAll) continue;
      }
      rows.push(nb);
    }
    var none = { resolved: 0, ambiguous: 0, unknown: 0 };
    return {
      rows: rows,
      total: list.length,
      weak: weak,
      hiddenCount: showAll ? 0 : weak,
      hiddenByKind: showAll ? none : weakByKind,
      weakByKind: weakByKind,
      showAll: !!showAll,
    };
  }

  function neighborLabel(nb) {
    var c = classifyNeighbor(nb);
    if (c.kind === 'resolved') return (nb.name || shortKey(nb.pubkey));
    // One visible candidate left means the server removed the others
    // (hidden or blacklisted, #1023): no count, so the page does not tell
    // how many were removed.
    if (c.kind === 'ambiguous') return c.candidates.length > 1 ? 'ambiguous: ' + c.candidates.length + ' possible' : 'ambiguous';
    return 'unknown node';
  }

  function plural(n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); }

  function kindBreakdown(byKind) {
    var parts = [];
    for (var i = 0; i < KINDS.length; i++) {
      if (byKind[KINDS[i]]) parts.push(byKind[KINDS[i]] + ' ' + KINDS[i]);
    }
    return parts.join(', ');
  }

  function headingText(part) {
    if (part.hiddenCount) return 'Neighbors (' + part.rows.length + ' of ' + part.total + ')';
    return 'Neighbors (' + part.total + ')';
  }

  var RULE_TEXT = 'weak means a score under ' + WEAK_SCORE_MAX + ' and at most ' + WEAK_OBS_MAX + ' observations';

  function hiddenNoteText(part) {
    if (!part.weak) return '';
    if (part.showAll) return 'Showing ' + plural(part.weak, 'weak neighbor') + ' too (' + RULE_TEXT + ').';
    var breakdown = kindBreakdown(part.hiddenByKind);
    if (!part.rows.length) {
      if (part.total === 1) return 'The only neighbor is weak, so it is hidden: ' + breakdown + ' (' + RULE_TEXT + ').';
      return 'All ' + plural(part.total, 'neighbor') + ' are weak, so they are hidden: ' + breakdown + ' (' + RULE_TEXT + ').';
    }
    return plural(part.hiddenCount, 'weak neighbor') + ' hidden: ' + breakdown + ' (' + RULE_TEXT + ').';
  }

  function toggleLabel(part) {
    if (!part.weak) return '';
    return (part.showAll ? 'Hide ' : 'Include ') + part.weak + ' weak';
  }

  function splitHash(hash) {
    var h = String(hash || '');
    var q = h.indexOf('?');
    return q < 0 ? { path: h, params: new URLSearchParams('') } : { path: h.slice(0, q), params: new URLSearchParams(h.slice(q + 1)) };
  }

  function showAllFromHash(hash) {
    return splitHash(hash).params.get(SHOW_ALL_PARAM) === SHOW_ALL_VALUE;
  }

  // hashWithShowAll returns hash with ?neighbors=all set (on) or removed,
  // every other param kept in its order.
  function hashWithShowAll(hash, on) {
    var s = splitHash(hash);
    s.params.delete(SHOW_ALL_PARAM);
    if (on) s.params.append(SHOW_ALL_PARAM, SHOW_ALL_VALUE);
    var q = s.params.toString();
    return s.path + (q ? '?' + q : '');
  }

  // <bdi> isolates the name: a right-to-left override in a name from the air
  // cannot flip the text after it (the candidate's role).
  function nodeLink(pk, text, esc) {
    return '<a href="#/nodes/' + esc(encodeURIComponent(pk)) + '"><bdi>' + esc(text) + '</bdi></a>';
  }

  // nameCellHtml: the Neighbor cell. esc is the page's escape helper; every
  // name, role and prefix (they come from the air) goes through it.
  function nameCellHtml(nb, esc) {
    var c = classifyNeighbor(nb);
    if (c.kind === 'resolved') return nodeLink(nb.pubkey, neighborLabel(nb), esc);
    var prefix = '<code class="nb-prefix">' + esc(nb && nb.prefix) + '</code>';
    if (c.kind === 'unknown') {
      return '<span class="text-muted nb-unknown" title="No visible node has this hash prefix">' + prefix + ' unknown node</span>';
    }
    var items = '';
    for (var i = 0; i < c.candidates.length; i++) {
      var cand = c.candidates[i];
      var role = cand.role ? ' <span class="text-muted">' + esc(cand.role) + '</span>' : '';
      items += '<li>' + nodeLink(cand.pubkey, cand.name || shortKey(cand.pubkey), esc) + role + '</li>';
    }
    return '<details class="nb-candidates"><summary title="This hash prefix matches more than one node">' + prefix + ' ' + esc(neighborLabel(nb)) + '</summary>' +
      '<ul class="nb-candidate-list">' + items + '</ul></details>';
  }

  root.NeighborList = {
    WEAK_SCORE_MAX: WEAK_SCORE_MAX,
    WEAK_OBS_MAX: WEAK_OBS_MAX,
    SHOW_ALL_PARAM: SHOW_ALL_PARAM,
    SHOW_ALL_VALUE: SHOW_ALL_VALUE,
    classifyNeighbor: classifyNeighbor,
    isWeakNeighbor: isWeakNeighbor,
    partitionNeighbors: partitionNeighbors,
    neighborLabel: neighborLabel,
    headingText: headingText,
    hiddenNoteText: hiddenNoteText,
    toggleLabel: toggleLabel,
    showAllFromHash: showAllFromHash,
    hashWithShowAll: hashWithShowAll,
    nameCellHtml: nameCellHtml,
  };
})(typeof window !== 'undefined' ? window : this);
