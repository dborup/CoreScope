/* === CoreScope — analytics-owners.js (#1114 M2) ===
 * The Analytics "Owners" tab, from GET /api/analytics/owners (#1114 M1):
 * totals, links by proof tier and by method, owners per node, the coverage
 * of active repeaters and rooms (overall and per DAGI kommune / landsdel /
 * region), station data completeness, recent activity, and the public
 * owner list, one page at a time; and the Trends section (#1114 M4) from
 * GET /api/analytics/owners/trend, shared with the admin Summary.
 *
 * The owner list holds only owners who opted in under the owner-list label
 * on their account page, with only the nodes they opted in; an owner who
 * did not opt in to show their account name (#1186) and has no public
 * contact name is an "Anonymous owner" row of its own. The
 * aggregates count every active link (owner decisions on #1114 and #1115).
 *
 * Deep links: #/analytics?tab=owners&olayer=kommune|landsdel|dkregion
 * &osort=nodes|name&opage=N&oopen=areas,station,trends,details (#1188:
 * the folded sections that are open)&oasort=owned|share|active|name (the
 * areas' order)&oempty=1 (the table shows the areas without an owner). The keys carry an "o" so they never meet the Areas (DAGI)
 * tab's layer= and sort=, which analytics.js drops when another tab is
 * shown.
 *
 * The view models are pure and tested in Node (test-1114-m2-owners-tab.js);
 * render() only turns them into elements with textContent, never HTML from
 * data. Colours are existing CSS variables (style.css, the #1114 M2 block). */
(function (root) {
  'use strict';

  var PAGE_SIZE = 50;
  // The owner list is never cached in the page: consent withdrawn on the
  // account page must not linger here (#1114 M2 review F1).
  var OWNER_LIST_TTL_MS = 0;
  // An owner with more than OWNER_NODES_CAP + 1 nodes shows the first
  // OWNER_NODES_CAP and a "Show all N nodes" button (#1188 owner decision).
  var OWNER_NODES_CAP = 5;
  // The page, top to bottom (#1188): the owner list right under the summary.
  var SECTION_ORDER = ['summary', 'owners', 'coverage', 'completeness', 'trends', 'details'];
  var URL_PARAMS = ['olayer', 'osort', 'opage', 'oopen', 'oasort', 'oempty'];
  // The areas' orders (#1188): the first is the default.
  var AREA_SORTS = ['owned', 'share', 'active', 'name'];
  // The bar list shows this many areas, then "Show all N".
  var AREA_BARS_MAX = 10;
  // The folded sections a deep link can open (#1188), in page order.
  var OPEN_KEYS = ['areas', 'station', 'trends', 'details'];
  var SORTS = ['nodes', 'name'];
  // one / many: the noun in the page (as on the Areas (DAGI) tab); dagi:
  // that tab's layer= for the same areas.
  var LAYERS = [
    { param: 'kommune', label: 'Kommune', one: 'kommune', many: 'kommuner', dagi: 'kommune' },
    { param: 'landsdel', label: 'Landsdel', one: 'landsdel', many: 'landsdele', dagi: 'landsdel' },
    { param: 'dkregion', label: 'Region', one: 'region', many: 'regioner', dagi: 'region' },
  ];
  var MAX_PAGE = 100000;
  var METHODS = [
    { method: 'manual', label: 'Code in the name' },
    { method: 'admin_login', label: 'Admin login' },
  ];
  var ROLE_ONE = { repeater: 'Repeater', room: 'Room server', room_server: 'Room server' };
  var HEX_KEY = /^[0-9a-f]{64}$/;
  // The trend changes once a day; a minute in the page cache is plenty.
  var TREND_PATH = '/analytics/owners/trend';
  var TREND_TTL_MS = 60000;
  // A trend chart is drawn from this many days with a value; before that it
  // is one line of a note (#1188 owner decision: 7 on the public tab, 2 on
  // the admin summary).
  var TREND_MIN_DAYS = 7;
  var TREND_ADMIN_MIN_DAYS = 2;

  function num(v) { var n = Number(v); return isFinite(n) && n > 0 ? Math.floor(n) : 0; }
  function str(v) { return typeof v === 'string' ? v : ''; }
  function list(v) { return Array.isArray(v) ? v : []; }
  function obj(v) { return v && typeof v === 'object' ? v : {}; }

  // ── The view in the URL ───────────────────────────────────────────────

  function layerKnown(p) {
    for (var i = 0; i < LAYERS.length; i++) if (LAYERS[i].param === p) return true;
    return false;
  }

  // parseOpen reads oopen=: the known keys of a comma list, in page order,
  // each once; anything else is dropped.
  function parseOpen(v) {
    var want = str(v).split(',');
    return OPEN_KEYS.filter(function (k) { return want.indexOf(k) >= 0; });
  }

  // parseView reads the tab's hash params; an unknown value is the default.
  function parseView(params) {
    var p = obj(params);
    var page = /^[0-9]{1,6}$/.test(str(p.opage)) ? parseInt(p.opage, 10) : 1;
    return {
      layer: layerKnown(p.olayer) ? p.olayer : LAYERS[0].param,
      sort: SORTS.indexOf(p.osort) >= 0 ? p.osort : SORTS[0],
      page: page >= 1 && page <= MAX_PAGE ? page : 1,
      open: parseOpen(p.oopen),
      areaSort: AREA_SORTS.indexOf(p.oasort) >= 0 ? p.oasort : AREA_SORTS[0],
      showEmpty: p.oempty === '1',
    };
  }

  // viewParams is the hash update for a view; defaults are left out.
  function viewParams(v) {
    return {
      olayer: v.layer === LAYERS[0].param ? '' : v.layer,
      osort: v.sort === SORTS[0] ? '' : v.sort,
      opage: v.page > 1 ? String(v.page) : '',
      oopen: parseOpen(list(v.open).join(',')).join(','),
      oasort: AREA_SORTS.indexOf(v.areaSort) > 0 ? v.areaSort : '',
      oempty: v.showEmpty ? '1' : '',
    };
  }

  function requestPath(v) {
    return '/analytics/owners?sort=' + encodeURIComponent(v.sort) + '&offset=' + ((v.page - 1) * PAGE_SIZE) + '&limit=' + PAGE_SIZE;
  }

  // ── Formatting ────────────────────────────────────────────────────────

  // pct is a whole percent of n in d. A part is never shown as 0 % or
  // 100 %: that would read as none or all.
  function pct(n, d) {
    var a = num(n), b = num(d);
    if (!b) return '—';
    if (a <= 0) return '0%';
    if (a >= b) return '100%';
    var p = Math.round(a / b * 100);
    if (p < 1) return '<1%';
    if (p > 99) return '>99%';
    return p + '%';
  }

  function share(n, d) {
    var a = num(n), b = num(d);
    return b ? a + ' of ' + b + ' (' + pct(a, b) + ')' : a + ' of ' + b;
  }

  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

  function tierLabel(t) { return t === 'verified' ? 'Verified' : 'Self-reported'; }
  function roleLabel(r) { return ROLE_ONE[r] || str(r); }

  function methodsView(methods) {
    var by = {};
    list(methods).forEach(function (m) { if (m && typeof m.method === 'string') by[m.method] = num(m.links); });
    return METHODS.map(function (m) { return { method: m.method, label: m.label, links: by[m.method] || 0 }; });
  }

  function sectionOrder() { return SECTION_ORDER.slice(); }

  // summaryView is the four cards at the top (#1188): owners, listed
  // owners, nodes with an owner and the coverage of active repeaters and
  // room servers, with its meter (ratio 0…1).
  function summaryView(resp) {
    var r = obj(resp), t = obj(r.totals), o = obj(obj(r.coverage).overall);
    var active = num(o.activeRepeaters) + num(o.activeRooms);
    var owned = num(o.ownedActiveRepeaters) + num(o.ownedActiveRooms);
    return [
      { key: 'owners', label: 'Owners', hint: 'accounts with a linked node', value: String(num(t.owners)) },
      { key: 'publicOwners', label: 'Listed owners', hint: 'chose to be on the list below', value: String(num(t.publicOwners)) },
      { key: 'linkedNodes', label: 'Nodes with an owner', hint: 'repeaters and room servers', value: String(num(t.linkedNodes)) },
      { key: 'coverage', label: 'Coverage', hint: active ? owned + ' of ' + active + ' active' : 'no active nodes', value: pct(owned, active),
        meter: active ? Math.min(1, owned / active) : 0 },
    ];
  }

  // totalsView is the numbers of the folded "More numbers" section: the
  // proof rows (with the links and the owned nodes that are not active,
  // #1188), how links were made, owners per node.
  function totalsView(resp) {
    var r = obj(resp), t = obj(r.totals), ti = obj(r.tiers), o = obj(r.ownersPerNode), ov = obj(obj(r.coverage).overall);
    return {
      tiers: [
        { key: 'links', label: 'Links (owner × node)', value: num(t.links) },
        { key: 'verifiedLinks', label: 'Verified links (proved with a code)', value: num(ti.verifiedLinks) },
        { key: 'selfReportedLinks', label: 'Self-reported links (admin login)', value: num(ti.selfReportedLinks) },
        { key: 'nodesWithVerified', label: 'Nodes with a verified owner', value: num(ti.nodesWithVerified) },
        { key: 'nodesSelfReportedOnly', label: 'Nodes with self-reported owners only', value: num(ti.nodesSelfReportedOnly) },
        { key: 'notActive', label: 'Owned but degraded or silent', value: num(ov.ownedNotActive) },
      ],
      ownersPerNode: [
        { key: 'one', label: '1 owner', value: num(o.one) },
        { key: 'two', label: '2 owners', value: num(o.two) },
        { key: 'threeToFive', label: '3–5 owners', value: num(o.threeToFive) },
      ],
    };
  }

  function layerOf(param) {
    for (var i = 0; i < LAYERS.length; i++) if (LAYERS[i].param === param) return LAYERS[i];
    return LAYERS[0];
  }

  // coverageView is the overall coverage (#1188: one meter, then a line of
  // repeaters, room servers and verified owners) and the chosen layer's
  // areas in the answer's order (areaRowsView sorts them).
  function coverageView(cov, layer) {
    var c = obj(cov), o = obj(c.overall);
    var active = num(o.activeRepeaters) + num(o.activeRooms);
    var owned = num(o.ownedActiveRepeaters) + num(o.ownedActiveRooms);
    var overall = [
      { key: 'repeaters', label: 'Active repeaters with an owner', short: 'Repeaters', text: share(o.ownedActiveRepeaters, o.activeRepeaters) },
      { key: 'rooms', label: 'Active room servers with an owner', short: 'Room servers', text: share(o.ownedActiveRooms, o.activeRooms) },
      { key: 'verified', label: 'Active, with a verified owner', short: 'Verified owner', text: share(o.verifiedActive, active) },
    ];
    var layers = [];
    var byParam = {};
    list(c.layers).forEach(function (l) {
      if (!l || !layerKnown(l.param)) return;
      byParam[l.param] = l;
    });
    LAYERS.forEach(function (d) { if (byParam[d.param]) layers.push({ param: d.param, label: d.label }); });
    var chosen = layerKnown(layer) ? layer : LAYERS[0].param;
    var rows = list((byParam[chosen] || {}).rows).filter(Boolean).map(function (r) {
      var act = num(r.activeRepeaters) + num(r.activeRooms);
      var own = Math.min(num(r.ownedActiveRepeaters) + num(r.ownedActiveRooms), act);
      return {
        code: str(r.code), name: str(r.name) || str(r.code), active: act, owned: own, pct: pct(own, act),
        ratio: act ? own / act : 0,
        href: '#/nodes?' + chosen + '=' + encodeURIComponent(str(r.code)),
      };
    });
    return {
      overall: overall, total: { text: share(owned, active), ratio: active ? Math.min(1, owned / active) : 0 },
      layer: chosen, layers: layers, rows: rows,
    };
  }

  function byName(a, b) { return a.name.localeCompare(b.name, 'da') || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0); }
  var AREA_ORDER = {
    // Owned nodes, then share, then name.
    owned: function (a, b) { return (b.owned - a.owned) || (b.ratio - a.ratio) || byName(a, b); },
    share: function (a, b) { return (b.ratio - a.ratio) || (b.owned - a.owned) || byName(a, b); },
    active: function (a, b) { return (b.active - a.active) || (b.owned - a.owned) || byName(a, b); },
    name: byName,
  };

  // areaRowsView is the areas of one layer for the bars and the table
  // (#1188): sorted by sort (owned nodes, share, active nodes or name; an
  // unknown one is owned), the bars are the areas with an owner, the table
  // has them too unless showEmpty, which adds every other area (those
  // without active nodes last). barText is "owned of active · share".
  function areaRowsView(cov, layer, sort, showEmpty) {
    var v = coverageView(cov, layer);
    var key = AREA_SORTS.indexOf(sort) >= 0 ? sort : AREA_SORTS[0];
    var order = AREA_ORDER[key];
    var rows = v.rows.slice().sort(function (a, b) {
      if ((a.active > 0) !== (b.active > 0)) return a.active > 0 ? -1 : 1;
      return order(a, b);
    });
    rows.forEach(function (r) { r.barText = r.owned + ' of ' + r.active + ' · ' + r.pct; });
    var owned = rows.filter(function (r) { return r.owned > 0; });
    var activeCount = rows.filter(function (r) { return r.active > 0; }).length;
    var l = layerOf(v.layer);
    return {
      layer: v.layer, layers: v.layers, sort: key, showEmpty: !!showEmpty, one: l.one, many: l.many,
      bars: owned, table: showEmpty ? rows : owned,
      ownedCount: owned.length, activeCount: activeCount, withoutOwner: rows.length - owned.length,
      mapHref: '#/analytics?tab=dagi-areas&layer=' + l.dagi + '&map=1',
    };
  }

  // areasOpen says whether the per-area table starts unfolded: it is
  // folded on every width (#1188) unless a deep link chose a layer, an
  // order or the empty areas, or has oopen=areas.
  function areasOpen(params) {
    var p = obj(params);
    return layerKnown(p.olayer) || AREA_SORTS.indexOf(p.oasort) >= 0 || p.oempty === '1' || parseOpen(p.oopen).indexOf('areas') >= 0;
  }

  // completenessView is the station data of the owned nodes: a bar per
  // field (n of the owned nodes), the one-line hint of the folded section
  // and the note (direction, photos, unowned nodes), singular and plural
  // right (#1188).
  function completenessView(c0) {
    var c = obj(c0), d = num(c.ownedNodes);
    var row = function (key, label, n, of) {
      var a = num(n), b = num(of);
      return { key: key, label: label, n: a, of: b, text: share(a, b), ratio: b ? Math.min(1, a / b) : 0 };
    };
    var withStation = row('withStation', 'Any station data', c.withStation, d);
    var direction = row('direction', 'Direction (directional antennas)', c.direction, c.directionalAntennas);
    var photos = num(c.approvedPhotos), unowned = num(c.unownedWithStation);
    var note = [
      direction.of ? 'Direction: ' + direction.text + ' of the directional antennas.' : 'Direction: no directional antennas yet.',
      plural(photos, 'approved photo', 'approved photos') + ' in all.',
      unowned === 1 ? '1 repeater or room server without an owner has station data too.'
        : unowned ? unowned + ' repeaters and room servers without an owner have station data too.'
          : 'No repeater or room server without an owner has station data.',
    ].join(' ');
    return {
      ownedNodes: d,
      approvedPhotos: photos,
      unownedWithStation: unowned,
      withStation: withStation,
      direction: direction,
      hint: d ? withStation.n + ' of ' + plural(d, 'owned node', 'owned nodes') + (d === 1 ? ' has' : ' have') + ' some (' + pct(withStation.n, d) + ')' : 'no owned nodes yet',
      note: note,
      rows: [
        row('hardware', 'Hardware', c.hardware, d),
        row('antenna', 'Antenna', c.antenna, d),
        row('height', 'Antenna height', c.height, d),
        row('power', 'Power sources', c.power, d),
        row('txPower', 'TX power', c.txPower, d),
        row('photos', 'Approved photos', c.nodesWithPhotos, d),
      ],
    };
  }

  function activityView(a0) {
    var a = obj(a0), s = obj(a.last7d), l = obj(a.last30d);
    return [
      { key: 'newLinks', label: 'New owner links', d7: num(s.newLinks), d30: num(l.newLinks) },
      { key: 'linkEdits', label: 'Station edits by owners', d7: num(s.linkEdits), d30: num(l.linkEdits) },
      { key: 'advertEdits', label: 'Station edits by a code in the name', d7: num(s.advertEdits), d30: num(l.advertEdits) },
    ];
  }

  // ── Trends (#1114 M4) ─────────────────────────────────────────────────
  // GET /api/analytics/owners/trend: one point per UTC day, oldest first,
  // from the ingestor's daily snapshots or rebuilt from the link rows
  // (reconstructed: no public counts, no coverage). The admin summary's
  // trend adds accounts, open objections and pending photos; trendView
  // keeps those only with opts.admin, so the public tab can never show them.

  var DAY_MS = 86400000;
  var DAY_RE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/;
  var TREND_NUM_KEYS = ['links', 'verifiedLinks', 'selfReportedLinks', 'manualLinks', 'adminLoginLinks', 'owners', 'linkedNodes',
    'publicOwners', 'publicLinks', 'linkEdits', 'advertEdits'];
  var TREND_ADMIN_KEYS = ['accounts', 'openObjections', 'pendingPhotos'];
  var TREND_CHARTS = [
    { key: 'links', title: 'Links by proof', gate: 'Links', series: [
      { key: 'verifiedLinks', label: 'Verified links' },
      { key: 'selfReportedLinks', label: 'Self-reported links' },
      { key: 'owners', label: 'Owners' },
    ] },
    { key: 'coverage', title: 'Coverage', gate: 'Coverage', snapshots: true, unit: '%', empty: 'Coverage history starts with the first daily snapshot.', series: [
      { key: 'coverage', label: 'Active repeaters and room servers with an owner' },
    ] },
    { key: 'edits', title: 'Station edits per day', gate: 'Station edits', empty: 'No station edit counts in this period.', series: [
      { key: 'linkEdits', label: 'Station edits by owners' },
      { key: 'advertEdits', label: 'Station edits by a code in the name' },
    ] },
  ];
  var TREND_ADMIN_CHART = { key: 'admin', title: 'Accounts and open work', gate: 'Accounts and open work', snapshots: true, admin: true, empty: 'These counts start with the first daily snapshot.', series: [
    { key: 'accounts', label: 'Accounts' },
    { key: 'openObjections', label: 'Open objections' },
    { key: 'pendingPhotos', label: 'Pending photos' },
  ] };

  // count is a whole count ≥ 0, or null for a missing or unusable value
  // (null never becomes 0: a gap is not a zero).
  function count(v) {
    if (v == null || v === '' || typeof v === 'boolean') return null;
    var n = Number(v);
    return isFinite(n) && n >= 0 ? Math.floor(n) : null;
  }

  // dayIndex is the UTC day number of a YYYY-MM-DD string, or -1.
  function dayIndex(day) {
    var m = DAY_RE.exec(str(day));
    if (!m) return -1;
    var ms = Date.UTC(+m[1], +m[2] - 1, +m[3]);
    if (!isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== day) return -1;
    return Math.round(ms / DAY_MS);
  }

  // trendView normalises the trend answer: valid days only, sorted, one
  // point per day (a snapshot wins over a rebuilt one), counts cast,
  // coverage as a percent (null without coverage or without active nodes).
  function trendView(resp, opts) {
    var r = obj(resp), admin = !!obj(opts).admin;
    var byDay = {};
    list(r.points).forEach(function (p0) {
      var p = obj(p0), t = dayIndex(p.day);
      if (t < 0) return;
      var pt = { day: p.day, t: t, source: p.source === 'snapshot' ? 'snapshot' : 'reconstructed' };
      TREND_NUM_KEYS.forEach(function (k) { pt[k] = count(p[k]); });
      if (admin) TREND_ADMIN_KEYS.forEach(function (k) { pt[k] = count(p[k]); });
      var c = p.coverage && typeof p.coverage === 'object' ? p.coverage : null;
      var act = c ? num(c.activeRepeaters) + num(c.activeRooms) : 0;
      var own = c ? num(c.ownedActiveRepeaters) + num(c.ownedActiveRooms) : 0;
      pt.coverage = act ? Math.min(100, own / act * 100) : null;
      var old = byDay[p.day];
      if (!old || old.source !== 'snapshot' || pt.source === 'snapshot') byDay[p.day] = pt;
    });
    var points = Object.keys(byDay).map(function (k) { return byDay[k]; }).sort(function (a, b) { return a.t - b.t; });
    var firstSnapshot = '';
    for (var i = 0; i < points.length; i++) if (points[i].source === 'snapshot') { firstSnapshot = points[i].day; break; }
    return {
      enabled: r.enabled !== false,
      admin: admin,
      reconstructDays: num(r.reconstructDays) || 180,
      points: points,
      firstSnapshot: firstSnapshot,
      reconstructed: points.some(function (p) { return p.source === 'reconstructed'; }),
    };
  }

  // trendSeries splits one key's values into runs of consecutive UTC days:
  // a missing day or a null value ends a run, so the line breaks there.
  function trendSeries(points, key) {
    var segs = [], cur = null, prevT = null;
    list(points).forEach(function (p) {
      var v = p ? p[key] : null;
      if (v == null || typeof v !== 'number' || !isFinite(v)) { cur = null; return; }
      if (!cur || p.t !== prevT + 1) { cur = []; segs.push(cur); }
      cur.push({ t: p.t, day: p.day, v: v });
      prevT = p.t;
    });
    return segs;
  }

  function r1(x) { return Math.round(x * 10) / 10; }

  // niceTop is the top of a y-axis that starts at 0 (#1188): the max rounded
  // up to a multiple of the largest 1, 2 or 5 × 10ⁿ step not above it, so
  // the top is never more than twice the max (0.317 → 0.4, 6 → 10, 68.2 →
  // 100). A share stops at 100; no positive max is a range of 1.
  function niceTop(max, unit) {
    var m = Number(max);
    if (!(isFinite(m) && m > 0)) return 1;
    var base = Math.pow(10, Math.floor(Math.log10(m)));
    if (base * 10 <= m) base *= 10;
    if (base > m) base /= 10;
    var f = m / base;
    var step = f >= 5 ? 5 * base : f >= 2 ? 2 * base : base;
    var top = Number((Math.ceil(m / step - 1e-9) * step).toPrecision(12));
    return unit === '%' ? Math.min(100, top) : top;
  }

  function roundTo(x, d) { var f = Math.pow(10, d); return String(Math.round(x * f) / f); }

  function exactAt(x, d) { return Math.abs(Number(roundTo(x, d)) - x) <= 1e-9 * Math.max(1, Math.abs(x)); }

  // axisLabels is the text of the bottom and top of the drawn y range: the
  // fewest decimals (at most 2) that show both exactly and tell them apart,
  // so the two labels never read the same (0 and 0.4 % are "0%" and
  // "0.4%"; 0.05 % is never rounded to "0.1%"). A top too small for 2
  // decimals shows its first digit.
  function axisLabels(lo, hi, unit) {
    var u = unit === '%' ? '%' : '';
    for (var d = 0; d <= 2; d++) {
      var a = roundTo(lo, d), b = roundTo(hi, d);
      if (a !== b && exactAt(lo, d) && exactAt(hi, d)) return { min: a + u, max: b + u };
    }
    return { min: roundTo(lo, 2) + u, max: String(Number(Number(hi).toPrecision(1))) + u };
  }

  // chartModel scales the series (each a list of segments) into a w × h
  // box, y up: x from the first to the last day, y from 0 to niceTop of the
  // highest value (opts.unit '%' caps it at 100). One day sits in the
  // middle. A segment of one day is a dot ("M x y h 0", drawn with a round
  // cap).
  function chartModel(segmentsBySeries, w, h, opts) {
    var all = [];
    list(segmentsBySeries).forEach(function (segs) { list(segs).forEach(function (s) { list(s).forEach(function (q) { all.push(q); }); }); });
    if (!all.length) return { empty: true, paths: [], yMin: null, yMax: null, xFirst: '', xLast: '' };
    var tMin = Infinity, tMax = -Infinity, vMax = -Infinity, first = all[0], last = all[0];
    all.forEach(function (q) {
      if (q.t < tMin) { tMin = q.t; first = q; }
      if (q.t > tMax) { tMax = q.t; last = q; }
      if (q.v > vMax) vMax = q.v;
    });
    var lo = 0, hi = niceTop(vMax, obj(opts).unit);
    var x = function (t) { return tMax === tMin ? w / 2 : (t - tMin) / (tMax - tMin) * w; };
    var y = function (v) { return h - (v - lo) / (hi - lo) * h; };
    var paths = list(segmentsBySeries).map(function (segs) {
      return list(segs).map(function (s) {
        if (s.length === 1) return 'M' + r1(x(s[0].t)) + ' ' + r1(y(s[0].v)) + ' h0';
        return s.map(function (q, i) { return (i ? 'L' : 'M') + r1(x(q.t)) + ' ' + r1(y(q.v)); }).join(' ');
      });
    });
    return { empty: false, paths: paths, yMin: lo, yMax: hi, xFirst: first.day, xLast: last.day };
  }

  function trendValue(v, unit) {
    if (v == null) return '—';
    return unit === '%' ? r1(v) + '%' : String(v);
  }

  // gateDays is the days the gate counts (#1188 plan: "at least 7 days with
  // a value"): from the first day with a non-zero value of any of keys, every
  // day with a value, 0 included (a quiet day). Only null and missing days
  // are skipped. The 0 anchor trimPoints draws before the first value is not
  // counted (#1192 F1, F8).
  function gateDays(points, keys) {
    var out = [], started = false;
    list(points).forEach(function (p) {
      if (!p) return;
      var vals = keys.map(function (k) { return p[k]; }).filter(function (v) { return typeof v === 'number' && isFinite(v); });
      if (!started) started = vals.some(function (v) { return v > 0; });
      if (started && vals.length) out.push(p);
    });
    return out;
  }

  // trimPoints drops the empty start of a chart (#1188): it starts on the
  // day before the first non-zero value of any of keys (when that day is in
  // the list), so 177 rebuilt days of 0 links are not drawn. Nothing
  // non-zero is nothing to draw.
  function trimPoints(points, keys) {
    var ps = list(points), i;
    for (i = 0; i < ps.length; i++) {
      var p = ps[i];
      if (p && keys.some(function (k) { return typeof p[k] === 'number' && p[k] > 0; })) break;
    }
    if (i >= ps.length) return [];
    if (i > 0 && ps[i - 1] && ps[i - 1].t === ps[i].t - 1) i--;
    return ps.slice(i);
  }

  function chartDefs(view) { return TREND_CHARTS.concat(obj(view).admin ? [TREND_ADMIN_CHART] : []); }
  function seriesKeys(d) { return d.series.map(function (s) { return s.key; }); }

  // trendGate says per chart whether it is drawn: from minDays (opts.minDays,
  // else 7, or 2 with an admin view) gateDays. days and since (the first
  // non-zero day) feed the note for the others.
  function trendGate(view, opts) {
    var v = obj(view), o = obj(opts);
    var min = num(o.minDays) || (v.admin ? TREND_ADMIN_MIN_DAYS : TREND_MIN_DAYS);
    return chartDefs(v).map(function (d) {
      var keys = seriesKeys(d);
      var days = gateDays(v.points, keys);
      return { key: d.key, label: d.gate, snapshots: !!d.snapshots, show: days.length >= min, days: days.length, since: days.length ? days[0].day : '', min: min };
    });
  }

  // trendGateNote is one line for every chart that is not drawn yet, or ''.
  function trendGateNote(gate) {
    var g = list(gate).filter(function (x) { return x && !x.show; });
    if (!g.length) return '';
    var out = ['A chart appears once it has ' + g[0].min + ' days of data.'];
    g.forEach(function (x) {
      if (!x.days) out.push(x.label + ': ' + (x.snapshots ? 'no daily snapshot yet.' : 'no data yet.'));
      else if (x.snapshots) out.push(x.label + ': ' + x.days + (x.days === 1 ? ' daily snapshot' : ' daily snapshots') + ' so far.');
      else out.push(x.label + ': ' + x.days + (x.days === 1 ? ' day' : ' days') + ' so far (since ' + x.since + ').');
    });
    return out.join(' ');
  }

  // trendCharts is the charts for a trendView: each from its trimmed range,
  // the scaled lines, the axis labels of the drawn range and an accessible
  // summary of each series' first and last value.
  function trendCharts(view, w, h) {
    var v = obj(view);
    return chartDefs(v).map(function (d) {
      var ps = trimPoints(v.points, seriesKeys(d));
      var series = d.series.map(function (s) { return { key: s.key, label: s.label, segments: trendSeries(ps, s.key) }; });
      var model = chartModel(series.map(function (s) { return s.segments; }), w, h, { unit: d.unit });
      var parts = series.map(function (s) {
        var flat = [];
        s.segments.forEach(function (seg) { flat = flat.concat(seg); });
        if (!flat.length) return s.label + ': no data';
        var a = flat[0], b = flat[flat.length - 1];
        return s.label + ' ' + trendValue(a.v, d.unit) + ' on ' + a.day + ', ' + trendValue(b.v, d.unit) + ' on ' + b.day;
      });
      var ax = model.empty ? { min: '—', max: '—' } : axisLabels(model.yMin, model.yMax, d.unit);
      return {
        key: d.key, title: d.title, unit: d.unit || '', empty: model.empty ? (d.empty || 'No data yet.') : '',
        series: series, model: model,
        yMinText: ax.min, yMaxText: ax.max,
        ariaLabel: d.title + '. ' + parts.join('; ') + '.',
      };
    });
  }

  // trendNote says which days are rebuilt from link history and which come
  // from the daily snapshots.
  function trendNote(view) {
    var v = obj(view), n = num(v.reconstructDays) || 180;
    if (!list(v.points).length) return '';
    if (!v.firstSnapshot) return 'The lines are rebuilt from link history (' + n + ' days); the daily snapshots have not started yet, and coverage needs them.';
    if (!v.reconstructed) return 'The lines come from the daily snapshots.';
    return 'Before ' + v.firstSnapshot + ' the lines are rebuilt from link history (' + n + ' days); coverage needs the daily snapshots.';
  }

  function lastPage(total, limit) {
    var t = num(total), l = num(limit) || PAGE_SIZE;
    return Math.max(1, Math.ceil(t / l));
  }

  function pageInfo(owners) {
    var o = obj(owners);
    var total = num(o.total), limit = num(o.limit) || PAGE_SIZE, offset = num(o.offset);
    var n = list(o.rows).length;
    return {
      page: Math.floor(offset / limit) + 1,
      pages: lastPage(total, limit),
      from: n ? offset + 1 : 0,
      to: offset + n,
      total: total,
      hasPrev: offset > 0,
      hasNext: offset + n < total,
    };
  }

  function ownerRowsView(rows) {
    return list(rows).filter(Boolean).map(function (r) {
      var anon = r.anonymous === true || !str(r.name);
      var nodes = list(r.nodes).filter(Boolean).map(function (n) {
        var pk = str(n.pubkey).toLowerCase();
        var ok = HEX_KEY.test(pk);
        return {
          name: str(n.name) || pk.slice(0, 8), href: ok ? '#/nodes/' + pk : '', roleLabel: roleLabel(str(n.role)),
          tier: n.tier === 'verified' ? 'verified' : 'self_reported', tierLabel: tierLabel(n.tier),
        };
      });
      var count = num(r.nodeCount) || nodes.length;
      var shown = nodes.length > OWNER_NODES_CAP + 1 ? OWNER_NODES_CAP : nodes.length;
      return { label: anon ? 'Anonymous owner' : str(r.name), anonymous: anon, countText: plural(count, 'node', 'nodes'), nodes: nodes,
        shown: shown, hiddenCount: nodes.length - shown };
    });
  }

  // ── DOM (browser only) ────────────────────────────────────────────────

  function h(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function section(key, title, extra) {
    var s = h('section', 'analytics-card own-an-sec');
    s.dataset.sec = key;
    var t = h('h3', 'own-an-title', title);
    if (extra != null) { t.appendChild(document.createTextNode(' ')); t.appendChild(h('span', 'own-an-total', extra)); }
    s.appendChild(t);
    return s;
  }

  // kv is a two-column table of label → value rows.
  function kv(rows, key, caption) {
    var t = h('table', 'own-an-kv');
    if (caption) t.setAttribute('aria-label', caption);
    var body = t.createTBody();
    rows.forEach(function (r) {
      var tr = body.insertRow();
      tr.dataset.key = r.key;
      var th = h('th', null, r.label);
      th.scope = 'row';
      tr.appendChild(th);
      tr.appendChild(h('td', 'own-an-num', String(r[key])));
    });
    return t;
  }

  function select(id, label, options, value, onChange) {
    var wrap = h('label', 'own-an-control');
    wrap.htmlFor = id;
    wrap.appendChild(h('span', null, label));
    var s = h('select');
    s.id = id;
    options.forEach(function (o) {
      var opt = h('option', null, o.label);
      opt.value = o.value;
      if (o.value === value) opt.selected = true;
      s.appendChild(opt);
    });
    s.addEventListener('change', function () { onChange(s.value); });
    wrap.appendChild(s);
    return wrap;
  }

  // meter is a bar of ratio 0…1 (aria-hidden: the text beside it says
  // the same).
  function meter(ratio) {
    var m = h('div', 'own-an-meter');
    m.setAttribute('aria-hidden', 'true');
    var f = h('span', 'own-an-meter-fill');
    f.style.width = (Math.round(Math.max(0, Math.min(1, ratio)) * 1000) / 10) + '%';
    m.appendChild(f);
    return m;
  }

  // barRow is a label, a meter and its text ("4 of 39 (10%)").
  function barRow(key, labelEl, text, ratio) {
    var row = h('li', 'own-an-bar');
    row.dataset.key = key;
    var head = h('div', 'own-an-bar-head');
    head.appendChild(labelEl);
    head.appendChild(h('span', 'own-an-bar-text', text));
    row.appendChild(head);
    row.appendChild(meter(ratio));
    return row;
  }

  function summarySection(resp) {
    var s = section('summary', 'Summary');
    s.classList.add('own-an-summary');
    // The cards say what they are; the heading is for screen readers.
    s.firstChild.classList.add('sr-only');
    var cards = h('div', 'own-an-cards');
    summaryView(resp).forEach(function (c) {
      var d = h('div', 'own-an-card');
      d.dataset.key = c.key;
      d.appendChild(h('div', 'own-an-value', c.value));
      d.appendChild(h('div', 'own-an-label', c.label));
      d.appendChild(h('div', 'own-an-hint', c.hint));
      if (c.meter != null) d.appendChild(meter(c.meter));
      cards.appendChild(d);
    });
    s.appendChild(cards);
    return s;
  }

  var AREA_SORT_LABELS = { owned: 'Owned nodes', share: 'Share', active: 'Active nodes', name: 'Name' };
  // The table's columns; a header button sorts by its key.
  var AREA_COLS = [
    { key: 'name', label: 'Area' },
    { key: 'active', label: 'Active' },
    { key: 'owned', label: 'With an owner' },
    { key: 'share', label: 'Share' },
  ];

  // coverageSection (#1188 M3): the overall meter and its line, then the
  // areas with an owner as bars (layer and order selects, at most
  // AREA_BARS_MAX, then "Show all N"), then the folded table of every
  // area with sortable headers and the "without an owner" checkbox. A
  // layer, order or checkbox change redraws the bars and the table body
  // only, from the answer in hand (no request).
  function coverageSection(resp, state) {
    var s = section('coverage', 'Coverage');
    s.appendChild(h('p', 'own-an-note', 'The share of active repeaters and room servers that have at least one owner. "Active" is the same as in Areas (DAGI).'));
    var v = coverageView(resp.coverage, state.view.layer);
    var total = h('ul', 'own-an-bars own-an-cov-total');
    total.appendChild(barRow('total', h('span', 'own-an-bar-label', 'Active repeaters and room servers'), v.total.text, v.total.ratio));
    s.appendChild(total);
    s.appendChild(h('p', 'own-an-note own-an-cov-parts', v.overall.map(function (r) { return r.short + ' ' + r.text; }).join(' · ')));
    if (!v.layers.length) return s;

    var head = h('h4', 'own-an-sub own-an-areas-head');
    s.appendChild(head);
    var ctl = h('div', 'own-an-controls');
    var sortSel;
    ctl.appendChild(select('ownAnLayer', 'Areas by', v.layers.map(function (l) { return { value: l.param, label: l.label }; }), v.layer, function (val) {
      state.setView({ layer: val });
      draw();
    }));
    ctl.appendChild(sortSel = select('ownAnAreaSort', 'Sort', AREA_SORTS.map(function (k) { return { value: k, label: AREA_SORT_LABELS[k] }; }), state.view.areaSort, function (val) {
      state.setView({ areaSort: val });
      draw();
    }));
    s.appendChild(ctl);
    var bars = h('div', 'own-an-area-bars');
    s.appendChild(bars);
    var barsAll = false;

    var fold = h('details', 'own-an-areas-fold');
    fold.dataset.open = 'areas';
    var sum = h('summary', 'own-an-areas-sum');
    fold.appendChild(sum);
    var slot = h('div', 'own-an-areas');
    var empty = h('input');
    empty.type = 'checkbox';
    empty.id = 'ownAnEmpty';
    var emptyLabel = h('label', 'own-an-check');
    emptyLabel.htmlFor = 'ownAnEmpty';
    var emptyText = h('span');
    emptyLabel.appendChild(empty);
    emptyLabel.appendChild(emptyText);
    empty.addEventListener('change', function () {
      state.setView({ showEmpty: empty.checked });
      draw();
    });
    slot.appendChild(emptyLabel);
    var t = h('table', 'own-an-areas-table');
    var hr = t.createTHead().insertRow();
    var ths = {};
    AREA_COLS.forEach(function (c) {
      var th = h('th');
      th.scope = 'col';
      var btn = h('button', 'own-an-th-btn', c.label);
      btn.type = 'button';
      btn.dataset.sort = c.key;
      btn.addEventListener('click', function () {
        state.setView({ areaSort: c.key });
        sortSel.querySelector('select').value = c.key;
        draw();
      });
      th.appendChild(btn);
      hr.appendChild(th);
      ths[c.key] = th;
    });
    var tbody = t.createTBody();
    slot.appendChild(t);
    var note = h('p', 'own-an-note', 'Column headers sort the table. An area links to its nodes. ');
    var mapLink = h('a', 'own-an-map-link', 'Areas on the map');
    note.appendChild(mapLink);
    slot.appendChild(note);
    fold.appendChild(slot);
    fold.open = !!state.areasOpen;
    fold.addEventListener('toggle', function () { state.setOpen('areas', fold.open); });
    s.appendChild(fold);

    function areaLink(r, cls) {
      var a = h('a', cls, r.name);
      a.href = r.href;
      return a;
    }
    function draw() {
      var w = areaRowsView(resp.coverage, state.view.layer, state.view.areaSort, state.view.showEmpty);
      head.textContent = 'Areas with an owner · ' + w.ownedCount + ' of ' + plural(w.activeCount, w.one, w.many);
      bars.textContent = '';
      if (!w.bars.length) {
        bars.appendChild(h('p', 'own-an-note own-an-no-areas', 'No area has an owner yet.'));
      } else {
        var ul = h('ul', 'own-an-bars');
        ul.setAttribute('aria-label', 'Areas with an owner');
        var rest = [];
        w.bars.forEach(function (r, i) {
          var li = barRow(r.code, areaLink(r, 'own-an-bar-label'), r.barText, r.ratio);
          if (i >= AREA_BARS_MAX && !barsAll) { li.hidden = true; rest.push(li); }
          ul.appendChild(li);
        });
        bars.appendChild(ul);
        if (rest.length) {
          var more = h('button', 'own-an-more own-an-more-areas', 'Show all ' + w.bars.length);
          more.type = 'button';
          more.addEventListener('click', function () {
            barsAll = true;
            rest.forEach(function (li) { li.hidden = false; });
            more.remove();
            // The button is gone: focus the first area it showed.
            rest[0].querySelector('a').focus();
          });
          bars.appendChild(more);
        }
      }
      sum.textContent = 'All ' + w.many + ' as a table · ' + w.activeCount + ' with active nodes';
      empty.checked = w.showEmpty;
      emptyText.textContent = 'Show the ' + plural(w.withoutOwner, w.one, w.many) + ' without an owner';
      t.dataset.layer = w.layer;
      AREA_COLS.forEach(function (c) {
        if (c.key === w.sort) ths[c.key].setAttribute('aria-sort', c.key === 'name' ? 'ascending' : 'descending');
        else ths[c.key].removeAttribute('aria-sort');
      });
      mapLink.href = w.mapHref;
      tbody.textContent = '';
      w.table.forEach(function (r) {
        var tr = tbody.insertRow();
        tr.dataset.code = r.code;
        var td = h('td', 'own-an-area');
        td.appendChild(areaLink(r));
        tr.appendChild(td);
        tr.appendChild(h('td', 'own-an-num', String(r.active)));
        tr.appendChild(h('td', 'own-an-num', String(r.owned)));
        tr.appendChild(h('td', 'own-an-num', r.pct));
      });
    }
    draw();
    return s;
  }

  function completenessFold(resp, state) {
    var v = completenessView(resp.completeness);
    return foldSection('completeness', 'Station data', v.hint, 'station', state, function (body) {
      body.appendChild(h('p', 'own-an-note', 'What the owned repeaters and room servers show on their node page, of ' + plural(v.ownedNodes, 'owned node', 'owned nodes') + '.'));
      var ul = h('ul', 'own-an-bars');
      ul.setAttribute('aria-label', 'Station data');
      v.rows.forEach(function (r) { ul.appendChild(barRow(r.key, h('span', 'own-an-bar-label', r.label), r.text, r.ratio)); });
      body.appendChild(ul);
      body.appendChild(h('p', 'own-an-note own-an-station-note', v.note));
    });
  }

  function activityTable(resp) {
    var t = h('table', 'own-an-activity');
    t.setAttribute('aria-label', 'Recent activity');
    var hr = t.createTHead().insertRow();
    ['', 'Last 7 days', 'Last 30 days'].forEach(function (x) { var th = h('th', null, x); th.scope = 'col'; hr.appendChild(th); });
    var body = t.createTBody();
    activityView(resp.activity).forEach(function (r) {
      var tr = body.insertRow();
      tr.dataset.key = r.key;
      var th = h('th', null, r.label);
      th.scope = 'row';
      tr.appendChild(th);
      tr.appendChild(h('td', 'own-an-num', String(r.d7)));
      tr.appendChild(h('td', 'own-an-num', String(r.d30)));
    });
    return t;
  }

  // detailsFold is "More numbers" (#1188): proof, how links were made,
  // owners per node and recent activity, folded. Every number the tab
  // showed before #1188 is still on the page.
  function detailsFold(resp, state) {
    return foldSection('details', 'More numbers', 'proof, link methods, owners per node, activity', 'details', state, function (body) {
      var v = totalsView(resp);
      var grid = h('div', 'own-an-grid');
      var a = h('div');
      a.appendChild(h('h4', 'own-an-sub', 'Proof'));
      a.appendChild(kv(v.tiers, 'value', 'Proof'));
      grid.appendChild(a);
      var b = h('div');
      b.appendChild(h('h4', 'own-an-sub', 'How links were made'));
      var methods = kv(methodsView(resp.methods).map(function (m) { return { key: m.method, label: m.label, links: m.links }; }), 'links', 'How links were made');
      methods.classList.add('own-an-methods');
      b.appendChild(methods);
      b.appendChild(h('h4', 'own-an-sub', 'Owners per node'));
      b.appendChild(kv(v.ownersPerNode, 'value', 'Owners per node'));
      grid.appendChild(b);
      var c = h('div');
      c.appendChild(h('h4', 'own-an-sub', 'Recent activity'));
      c.appendChild(activityTable(resp));
      grid.appendChild(c);
      body.appendChild(grid);
    });
  }

  var SVG_NS = 'http://www.w3.org/2000/svg';
  var CHART_W = 300, CHART_H = 100;

  function svg(tag, attrs) {
    var e = document.createElementNS(SVG_NS, tag);
    Object.keys(attrs || {}).forEach(function (k) { e.setAttribute(k, attrs[k]); });
    return e;
  }

  // swatch is the legend's sample of a series' line (colour and dash).
  function swatch(key) {
    var s = svg('svg', { 'class': 'own-an-swatch', viewBox: '0 0 24 8', 'aria-hidden': 'true', focusable: 'false' });
    var l = svg('path', { d: 'M1 4 H23', 'class': 'own-an-line', 'data-series': key });
    s.appendChild(l);
    return s;
  }

  function trendChart(c) {
    var box = h('figure', 'own-an-chart');
    box.dataset.chart = c.key;
    box.appendChild(h('figcaption', 'own-an-chart-title', c.title));
    if (c.model.empty) {
      box.appendChild(h('p', 'own-an-note own-an-chart-empty', c.empty));
      return box;
    }
    var plot = h('div', 'own-an-plot');
    var yAxis = h('div', 'own-an-yaxis');
    yAxis.setAttribute('aria-hidden', 'true');
    yAxis.appendChild(h('span', 'own-an-ymax', c.yMaxText));
    yAxis.appendChild(h('span', 'own-an-ymin', c.yMinText));
    plot.appendChild(yAxis);
    var s = svg('svg', { 'class': 'own-an-svg', viewBox: '0 0 ' + CHART_W + ' ' + CHART_H, preserveAspectRatio: 'none', role: 'img', 'aria-label': c.ariaLabel });
    c.series.forEach(function (ser, i) {
      c.model.paths[i].forEach(function (d) {
        s.appendChild(svg('path', { d: d, 'class': 'own-an-line', 'data-series': ser.key, 'vector-effect': 'non-scaling-stroke' }));
      });
    });
    plot.appendChild(s);
    var xAxis = h('div', 'own-an-xaxis');
    xAxis.setAttribute('aria-hidden', 'true');
    xAxis.appendChild(h('span', 'own-an-xfirst', c.model.xFirst));
    xAxis.appendChild(h('span', 'own-an-xlast', c.model.xLast));
    plot.appendChild(xAxis);
    box.appendChild(plot);
    var legend = h('ul', 'own-an-legend');
    c.series.forEach(function (ser) {
      var li = h('li', 'own-an-legend-item');
      li.dataset.series = ser.key;
      li.appendChild(swatch(ser.key));
      li.appendChild(h('span', null, ser.label));
      legend.appendChild(li);
    });
    box.appendChild(legend);
    return box;
  }

  // trendBody is the Trends content for a trend answer: the notes and the
  // charts that pass trendGate (opts: admin, minDays).
  function trendBody(resp, opts) {
    var v = trendView(resp, opts);
    var box = h('div', 'own-an-trend-body');
    if (!v.points.length) {
      box.appendChild(h('p', 'own-an-note own-an-trend-empty', 'No history yet. The trends start with the first owner link.'));
      return box;
    }
    var gate = trendGate(v, opts);
    var gateNote = trendGateNote(gate);
    if (gateNote) box.appendChild(h('p', 'own-an-note own-an-trend-gate', gateNote));
    var shown = {};
    gate.forEach(function (g) { if (g.show) shown[g.key] = true; });
    var charts = trendCharts(v, CHART_W, CHART_H).filter(function (c) { return shown[c.key]; });
    if (!charts.length) return box;
    box.appendChild(h('p', 'own-an-note own-an-trend-note', trendNote(v)));
    var grid = h('div', 'own-an-charts');
    charts.forEach(function (c) { grid.appendChild(trendChart(c)); });
    box.appendChild(grid);
    return box;
  }

  // trendSection draws the Trends section, unfolded, from a trend answer
  // (the admin summary: owner-analytics' trend with opts.admin, which adds
  // the admin-only chart and draws a chart from 2 days).
  function trendSection(resp, opts) {
    var s = section('trends', 'Trends');
    s.appendChild(trendBody(resp, opts));
    return s;
  }

  // foldSection is a section folded behind its title (#1188): a <details>
  // whose summary holds the heading and a one-line hint. Its open state is
  // the openKey in oopen=. fill(body) draws the content once, at once;
  // onOpen(body) runs on every opening (the trend's first request). A
  // toggle draws nothing else.
  function foldSection(key, title, hint, openKey, state, fill, onOpen) {
    var s = h('section', 'analytics-card own-an-sec own-an-foldsec');
    s.dataset.sec = key;
    var d = h('details', 'own-an-fold');
    d.dataset.open = openKey;
    var sum = h('summary', 'own-an-fold-sum');
    sum.appendChild(h('h3', 'own-an-title', title));
    if (hint) sum.appendChild(h('span', 'own-an-fold-hint', hint));
    var body = h('div', 'own-an-fold-body');
    d.appendChild(sum);
    d.appendChild(body);
    s.appendChild(d);
    if (fill) fill(body);
    d.open = list(state.view.open).indexOf(openKey) >= 0;
    d.addEventListener('toggle', function () {
      state.setOpen(openKey, d.open);
      if (d.open && onOpen) onOpen(body);
    });
    if (d.open && onOpen) onOpen(body);
    return s;
  }

  function nodeItem(n) {
    var ni = h('li', 'own-an-node');
    var link = h(n.href ? 'a' : 'span', 'own-an-node-name', n.name);
    if (n.href) link.href = n.href;
    ni.appendChild(link);
    ni.appendChild(h('span', 'own-an-node-role', n.roleLabel));
    var tier = h('span', 'own-an-tier', n.tierLabel);
    tier.dataset.tier = n.tier;
    ni.appendChild(tier);
    return ni;
  }

  // ownerItem is one owner: the name, the count and the nodes; above
  // OWNER_NODES_CAP + 1 nodes the rest wait behind "Show all N nodes" (in
  // the page only: the nodes are in the answer already).
  function ownerItem(r) {
    var li = h('li', 'own-an-owner');
    li.dataset.anonymous = r.anonymous ? '1' : '0';
    var head = h('div', 'own-an-owner-head');
    head.appendChild(h('span', r.anonymous ? 'own-an-owner-name own-an-anon' : 'own-an-owner-name', r.label));
    head.appendChild(h('span', 'own-an-n', r.countText));
    li.appendChild(head);
    var ul = h('ul', 'own-an-nodes');
    var rest = [];
    r.nodes.forEach(function (n, i) {
      var ni = nodeItem(n);
      if (i >= r.shown) { ni.hidden = true; rest.push(ni); }
      ul.appendChild(ni);
    });
    li.appendChild(ul);
    if (rest.length) {
      var more = h('button', 'own-an-more own-an-more-nodes');
      more.type = 'button';
      var showText = 'Show all ' + r.nodes.length + ' nodes';
      more.textContent = showText;
      more.setAttribute('aria-expanded', 'false');
      more.addEventListener('click', function () {
        var open = more.getAttribute('aria-expanded') !== 'true';
        rest.forEach(function (x) { x.hidden = !open; });
        more.setAttribute('aria-expanded', open ? 'true' : 'false');
        more.textContent = open ? 'Show fewer nodes' : showText;
      });
      li.appendChild(more);
    }
    return li;
  }

  function addNodeLink() {
    var a = h('a', 'own-an-add', 'Add your own node');
    a.href = '#/account?tab=links';
    return a;
  }

  function ownersBody(resp, state) {
    var frag = h('div', 'own-an-owners');
    var o = obj(resp.owners);
    var info = pageInfo(o);
    if (!info.total) {
      var p = h('p', 'own-an-empty', 'No owner has chosen to be listed yet. Owners choose it per node on their account page. ');
      p.appendChild(addNodeLink());
      frag.appendChild(p);
      return frag;
    }
    var ol = h('ol', 'own-an-list');
    ol.start = info.from || 1;
    ownerRowsView(o.rows).forEach(function (r) { ol.appendChild(ownerItem(r)); });
    frag.appendChild(ol);
    var range = 'Owners ' + info.from + '–' + info.to + ' of ' + info.total;
    // The pager only when there is more than one page (#1188).
    if (info.pages > 1) {
      var nav = h('nav', 'own-an-pager');
      nav.setAttribute('aria-label', 'Owner list pages');
      var prev = h('button', 'btn btn-secondary own-an-prev', 'Previous');
      prev.type = 'button';
      prev.disabled = !info.hasPrev;
      prev.addEventListener('click', function () { state.loadOwners({ page: info.page - 1 }); });
      var next = h('button', 'btn btn-secondary own-an-next', 'Next');
      next.type = 'button';
      next.disabled = !info.hasNext;
      next.addEventListener('click', function () { state.loadOwners({ page: info.page + 1 }); });
      var at = h('span', 'own-an-page', range + ' · page ' + info.page + ' of ' + info.pages);
      at.setAttribute('aria-live', 'polite');
      nav.appendChild(prev);
      nav.appendChild(at);
      nav.appendChild(next);
      frag.appendChild(nav);
    }
    var foot = h('p', 'own-an-owner-foot');
    if (info.pages <= 1) foot.appendChild(h('span', 'own-an-page', range + '. '));
    foot.appendChild(addNodeLink());
    frag.appendChild(foot);
    return frag;
  }

  function ownersSection(resp, state) {
    var o = obj(resp.owners);
    var s = section('owners', 'Owner list', String(num(o.total)));
    s.appendChild(h('p', 'own-an-note', 'Owners who chose to be listed, with the nodes they chose to show. The name is the account name the owner chose to show, else their public contact; an owner with neither is anonymous.'));
    var ctl = h('div', 'own-an-controls');
    ctl.appendChild(select('ownAnSort', 'Sort by', [{ value: 'nodes', label: 'Most nodes' }, { value: 'name', label: 'Name' }], state.view.sort, function (val) {
      state.loadOwners({ sort: val, page: 1 });
    }));
    s.appendChild(ctl);
    var slot = h('div', 'own-an-owners-slot');
    slot.appendChild(ownersBody(resp, state));
    s.appendChild(slot);
    state.ownersSlot = slot;
    state.ownersTotal = s.querySelector('.own-an-total');
    return s;
  }

  // trendFold is the folded Trends section of the public tab (#1188): the
  // trend is asked for on the first opening only (a deep link with
  // oopen=trends opens it at once), so most visits make one request, not
  // two. An answer after the user left the tab (live() false) is dropped.
  function trendFold(state, fetchJSON, live) {
    var asked = false;
    return foldSection('trends', 'Trends', 'links, coverage and station edits per day', 'trends', state, null, function (body) {
      if (asked) return;
      asked = true;
      body.appendChild(h('p', 'own-an-note own-an-trend-loading', 'Loading the trends…'));
      body.setAttribute('aria-busy', 'true');
      Promise.resolve().then(function () { return fetchJSON(TREND_PATH, { ttl: TREND_TTL_MS }); }).then(function (t) {
        if (!live() || !body.isConnected) return;
        body.removeAttribute('aria-busy');
        body.textContent = '';
        body.appendChild(trendBody(t));
      }, function () {
        if (!live() || !body.isConnected) return;
        body.removeAttribute('aria-busy');
        body.textContent = '';
        body.appendChild(h('p', 'own-an-error own-an-trend-error', 'Could not load the trends.'));
      });
    });
  }

  function hashParams(getHash) {
    var hs = String(getHash() || '');
    var q = hs.indexOf('?') >= 0 ? hs.slice(hs.indexOf('?') + 1) : '';
    var out = {};
    if (q && typeof URLSearchParams !== 'undefined') new URLSearchParams(q).forEach(function (v, k) { out[k] = v; });
    return out;
  }

  function defaultSetHash(hs) {
    try { root.history.replaceState(root.history.state, '', hs); } catch (e) { /* Safari throttles replaceState */ }
  }

  // render draws the tab into el from fetchJSON(path, opts), the app's
  // cached api() in the page. An answer that arrives after the user left
  // the tab (current() false) or after a newer page was asked for is
  // dropped. deps (tests): getHash, setHash, urlState.
  function render(el, fetchJSON, current, deps) {
    deps = deps || {};
    var getHash = deps.getHash || function () { return root.location ? root.location.hash : ''; };
    var setHash = deps.setHash || defaultSetHash;
    var urlState = deps.urlState || root.URLState;
    var gen = 0;
    var live = function () { return el.isConnected && (!current || current()); };
    var params = hashParams(getHash);
    var state = { view: parseView(params) };
    state.areasOpen = areasOpen(params);
    // setOpen keeps oopen= in step with a fold's open state.
    state.setOpen = function (key, open) {
      var now = list(state.view.open).filter(function (k) { return k !== key; });
      if (open) now.push(key);
      now = parseOpen(now.join(','));
      if (now.join(',') !== list(state.view.open).join(',')) state.setView({ open: now });
    };
    state.setView = function (patch) {
      Object.keys(patch).forEach(function (k) { state.view[k] = patch[k]; });
      if (urlState && live()) {
        var nh = urlState.updateHashParams(viewParams(state.view), getHash());
        if (nh !== getHash()) setHash(nh);
      }
    };
    function fetchPage() {
      var my = ++gen;
      // No client cache (OWNER_LIST_TTL_MS): a withdrawn opt-in must leave
      // the list at once, and the server's pass is already cached and
      // rebuilt when a withdrawal is applied (#1114 M2 review F1).
      return Promise.resolve().then(function () { return fetchJSON(requestPath(state.view), { ttl: OWNER_LIST_TTL_MS }); }).then(function (d) {
        if (my !== gen || !live()) return null;
        var o = obj(obj(d).owners);
        // A page past the end (an old link): show the last page instead.
        if (state.view.page > 1 && !list(o.rows).length && num(o.total) && lastPage(o.total, o.limit) < state.view.page) {
          state.setView({ page: lastPage(o.total, o.limit) });
          return fetchPage();
        }
        return d;
      });
    }
    state.loadOwners = function (patch) {
      state.setView(patch);
      var slot = state.ownersSlot;
      if (slot) slot.setAttribute('aria-busy', 'true');
      return fetchPage().then(function (d) {
        if (!d || !slot || !slot.isConnected) return;
        slot.removeAttribute('aria-busy');
        slot.textContent = '';
        slot.appendChild(ownersBody(d, state));
        if (state.ownersTotal) state.ownersTotal.textContent = String(num(obj(d.owners).total));
        var sec = slot.parentNode;
        if (sec && typeof sec.scrollIntoView === 'function' && patch.page != null) sec.scrollIntoView({ block: 'start' });
      }, function () {
        if (!slot.isConnected) return;
        slot.removeAttribute('aria-busy');
        slot.textContent = '';
        slot.appendChild(h('p', 'own-an-error', 'Could not load the owner list.'));
      });
    };
    el.textContent = '';
    el.appendChild(h('div', 'text-center text-muted own-an-loading', 'Loading…'));
    return fetchPage().then(function (d) {
      if (!d || !live()) return;
      el.textContent = '';
      var wrap = h('div', 'own-an');
      wrap.dataset.ownTab = 'owners';
      wrap.appendChild(h('p', 'own-an-intro', 'Who owns the repeaters and room servers, and how much of the network has an owner. Hidden nodes are not counted.'));
      if (obj(d).enabled !== true) {
        wrap.appendChild(h('p', 'own-an-empty own-an-off', 'Owner accounts are not enabled on this instance.'));
        el.appendChild(wrap);
        return;
      }
      var build = {
        summary: function () { return summarySection(d); },
        owners: function () { return ownersSection(d, state); },
        coverage: function () { return coverageSection(d, state); },
        completeness: function () { return completenessFold(d, state); },
        trends: function () { return trendFold(state, fetchJSON, live); },
        details: function () { return detailsFold(d, state); },
      };
      sectionOrder().forEach(function (k) { wrap.appendChild(build[k]()); });
      el.appendChild(wrap);
    }, function () {
      if (!live()) return;
      el.textContent = '';
      var box = h('div', 'text-center text-muted own-an-error', 'Could not load the owner analytics.');
      el.appendChild(box);
      // #2038: a failed load can be tried again.
      if (root.RetryNotice) root.RetryNotice.showIn(box, el, 'Could not load the owner analytics.', function () { return render(el, fetchJSON, current, deps); });
    });
  }

  root.AnalyticsOwners = {
    PAGE_SIZE: PAGE_SIZE, URL_PARAMS: URL_PARAMS, LAYERS: LAYERS, OWNER_LIST_TTL_MS: OWNER_LIST_TTL_MS, OPEN_KEYS: OPEN_KEYS,
    OWNER_NODES_CAP: OWNER_NODES_CAP, AREA_SORTS: AREA_SORTS, AREA_BARS_MAX: AREA_BARS_MAX, areaRowsView: areaRowsView, parseOpen: parseOpen, sectionOrder: sectionOrder, summaryView: summaryView, plural: plural,
    areasOpen: areasOpen,
    parseView: parseView, viewParams: viewParams, requestPath: requestPath,
    pct: pct, share: share, tierLabel: tierLabel, roleLabel: roleLabel,
    methodsView: methodsView, totalsView: totalsView, coverageView: coverageView,
    completenessView: completenessView, activityView: activityView,
    pageInfo: pageInfo, lastPage: lastPage, ownerRowsView: ownerRowsView,
    TREND_PATH: TREND_PATH, TREND_TTL_MS: TREND_TTL_MS, TREND_ADMIN_KEYS: TREND_ADMIN_KEYS,
    trendView: trendView, trendSeries: trendSeries, chartModel: chartModel, trendCharts: trendCharts, trendNote: trendNote,
    TREND_MIN_DAYS: TREND_MIN_DAYS, TREND_ADMIN_MIN_DAYS: TREND_ADMIN_MIN_DAYS,
    niceTop: niceTop, axisLabels: axisLabels, trimPoints: trimPoints, trendGate: trendGate, trendGateNote: trendGateNote,
    trendSection: trendSection, trendBody: trendBody,
    render: render,
  };
})(typeof window !== 'undefined' ? window : this);
