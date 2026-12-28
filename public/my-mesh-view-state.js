/* === CoreScope — my-mesh-view-state.js (#1303 M2, M3) ===
 *
 * The My Mesh deep link, sorting and paging, as pure functions (no DOM, no
 * request; test-issue-1303-view-state.js runs them in Node).
 *
 *   #/home?view=list&map=1&sort=heard&node=<pubkey>
 *
 *   key      values                          default (omitted)
 *   view     overview | list                 the viewer's default view (overview)
 *   map      1 | 0                           the viewer's map default (closed)
 *   sort     my-order | attention | name | heard | score my-order (List: attention)
 *   find     node name or public key text    none
 *   node     a pubkey in My nodes            none
 *
 * Unknown values, and a node= that is not in My nodes, are dropped. The
 * keys sit beside the Find-your-area postnr= (home-area.js) and are written
 * with URLState.updateHashParams, so every other parameter is kept.
 * Defaults are written as '' (removed), so a default state adds nothing to
 * the URL. An old link's watched= (the dropped overview attention list's
 * "Nodes you watch" group) is removed on the next write.
 *
 * #1303 M6: the default view and whether the map starts open are the
 * viewer's (customizer, MyMeshSettings.viewDefaults); parse, toParams,
 * fromHash and hashWith take them as `defs` ({ view, map }; none or a bad
 * value is the built-in). The URL names only what differs from them, so
 * map=0 closes a panel that opens by default.
 */
'use strict';

(function (root) {
  var VIEWS = ['overview', 'list'];
  var LIST_SORTS = ['attention', 'name', 'heard', 'score'];
  var SORTS = ['my-order'].concat(LIST_SORTS);
  var DEFAULTS = { view: 'overview', map: false, sort: 'my-order', node: '', find: '' };
  var MAX_FIND = 100;
  // The cards drawn at a time; "Show more" draws the next page from data
  // already loaded (#1303 M2: paging is DOM only, never a request).
  var PAGE = 24;
  var KEY_RE = /^[0-9a-f]{64}$/;
  // #1303 M3 / Q6: the List view needs a desktop width. Below it (home.css's
  // 768 px breakpoint) view=list shows the Overview and stays in the URL.
  // The List needs a wide screen (Q6). WIDE_QUERY is the exact complement
  // of NARROW_QUERY, the home.css query that hides the toggle, so a
  // fractional width under browser zoom (768.5 px) falls into one of them,
  // never neither (PR #1336 review 7).
  var NARROW_QUERY = '(max-width: 768px)';
  var WIDE_QUERY = 'not all and ' + NARROW_QUERY;

  function pick(v, allowed, dflt) {
    var s = v == null ? '' : String(v).trim().toLowerCase();
    return allowed.indexOf(s) >= 0 ? s : dflt;
  }
  // A 1 / 0 switch whose omission is the default.
  function flagOr(v, dflt) {
    var s = String(v == null ? '' : v).trim();
    return s === '1' ? true : s === '0' ? false : dflt;
  }
  function findText(v) {
    // Drop a final high surrogate when the length limit splits a character.
    return String(v == null ? '' : v).trim().slice(0, MAX_FIND).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
  }

  function matches(entries, query) {
    var needle = findText(query).toLowerCase();
    return (entries || []).filter(function (e) {
      return !needle || String(e.name || '').toLowerCase().includes(needle) || String(e.key || '').toLowerCase().includes(needle);
    });
  }
  /** defaultsOf(defs) -> { view, map }: the viewer's valid defaults, else the built-ins. */
  function defaultsOf(defs) {
    defs = defs || {};
    return {
      view: VIEWS.indexOf(defs.view) >= 0 ? defs.view : DEFAULTS.view,
      map: defs.map === true || defs.map === false ? defs.map : DEFAULTS.map
    };
  }

  /**
   * parse(params, myKeys, defs) -> state. params is
   * URLState.parseHash(hash).params; myKeys (optional) the My nodes
   * pubkeys: a node= outside them is dropped; defs (optional) the viewer's
   * { view, map } defaults (#1303 M6).
   */
  function parse(params, myKeys, defs) {
    params = params || {};
    var d = defaultsOf(defs);
    var node = String(params.node == null ? '' : params.node).trim().toLowerCase();
    if (!KEY_RE.test(node)) node = '';
    if (node && Array.isArray(myKeys)) {
      var mine = false;
      for (var i = 0; i < myKeys.length && !mine; i++) mine = String(myKeys[i]).toLowerCase() === node;
      if (!mine) node = '';
    }
    return {
      view: pick(params.view, VIEWS, d.view),
      map: flagOr(params.map, d.map),
      sort: pick(params.sort, SORTS, DEFAULTS.sort),
      node: node,
      find: findText(params.find)
    };
  }

  /**
   * toParams(state, defs) -> the URLState update ('' removes a key that is
   * the default; defs as in parse).
   */
  function toParams(state, defs) {
    var d = defaultsOf(defs);
    var s = parse(state && {
      view: state.view, sort: state.sort, node: state.node, find: state.find,
      map: state.map ? '1' : '0'
    }, null, d);
    return {
      view: s.view === d.view ? '' : s.view,
      map: s.map === d.map ? '' : (s.map ? '1' : '0'),
      sort: s.sort === DEFAULTS.sort ? '' : s.sort,
      node: s.node,
      find: s.find,
      watched: ''
    };
  }

  function urlState() { return root.URLState || (root.window && root.window.URLState); }

  /** fromHash(hash, myKeys, defs) -> state. */
  function fromHash(hash, myKeys, defs) { return parse(urlState().parseHash(hash).params, myKeys, defs); }

  /** hashWith(hash, state, defs) -> hash with the My Mesh keys set, the rest kept. */
  function hashWith(hash, state, defs) { return urlState().updateHashParams(toParams(state, defs), hash); }

  function ms(v) {
    if (v === null || v === undefined || v === '') return null;
    var t = typeof v === 'number' ? v : Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  var STATUS_RANK = { silent: 0, degraded: 1, healthy: 2 };
  var SEVERITY_RANK = { high: 0, medium: 1, low: 2 };
  function byName(a, b) {
    var x = String(a.name || '').toLowerCase(), y = String(b.name || '').toLowerCase();
    return (x < y ? -1 : x > y ? 1 : 0) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  }

  // An omitted sort (or My order) keeps the List's original Attention
  // default. Other explicit choices work in both views and stay in the URL.
  function listSort(sort) { return pick(sort, LIST_SORTS, 'attention'); }

  /**
   * sorted(entries, sort, worst) -> a new array. entries are
   * MyMeshAttention.entryOf results; worst (optional) maps key -> the
   * node's worst attention severity. Ties are broken by name, then key.
   *   attention: the owned nodes first, then the watched ones (owner
   *     decision, PR #1336 finding 5: a watched node never sorts above an
   *     owned one); within each, worst item first, then silent, degraded,
   *     healthy, unknown. With nothing owned, that is severity alone;
   *   heard: newest status time first (never heard last);
   *   score: lowest observer score first (no score last);
   *   name: A to Z;
   *   my-order: preserve the input's saved My nodes order.
   */
  function sorted(entries, sort, worst) {
    var list = (Array.isArray(entries) ? entries : []).slice();
    var s = pick(sort, SORTS, 'attention');
    if (s === 'my-order') return list;
    var w = worst || {};
    var rank = function (e) { var r = SEVERITY_RANK[w[e.key]]; return r === undefined ? 3 : r; };
    var cmp;
    if (s === 'name') cmp = byName;
    else if (s === 'heard') cmp = function (a, b) {
      var x = ms(a.statusAt), y = ms(b.statusAt);
      if (x !== y) { if (x === null) return 1; if (y === null) return -1; return y - x; }
      return byName(a, b);
    };
    else if (s === 'score') cmp = function (a, b) {
      var x = a.score == null ? null : a.score, y = b.score == null ? null : b.score;
      if (x !== y) { if (x === null) return 1; if (y === null) return -1; return x - y; }
      return byName(a, b);
    };
    else cmp = function (a, b) {
      var sa = STATUS_RANK[a.status], sb = STATUS_RANK[b.status];
      return ((a.owned ? 0 : 1) - (b.owned ? 0 : 1)) || (rank(a) - rank(b)) ||
        ((sa === undefined ? 3 : sa) - (sb === undefined ? 3 : sb)) || byName(a, b);
    };
    return list.sort(cmp);
  }

  /** effectiveView(state, wide) -> the view drawn: 'list' only when wide. */
  function effectiveView(state, wide) {
    return state && state.view === 'list' && wide ? 'list' : 'overview';
  }

  /** page(list, shown) -> { visible, more }: at least PAGE items. */
  function page(list, shown) {
    var all = Array.isArray(list) ? list : [];
    var n = Math.max(PAGE, shown | 0);
    return { visible: all.slice(0, n), more: Math.max(0, all.length - n) };
  }

  root.MyMeshViewState = {
    PAGE: PAGE,
    MAX_FIND: MAX_FIND,
    DEFAULTS: DEFAULTS,
    VIEWS: VIEWS,
    SORTS: SORTS,
    WIDE_QUERY: WIDE_QUERY,
    NARROW_QUERY: NARROW_QUERY,
    effectiveView: effectiveView,
    parse: parse,
    toParams: toParams,
    fromHash: fromHash,
    hashWith: hashWith,
    findText: findText,
    matches: matches,
    listSort: listSort,
    sorted: sorted,
    page: page
  };
})(typeof window !== 'undefined' ? window : this);
