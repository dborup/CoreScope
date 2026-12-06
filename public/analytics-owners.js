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
 * &osort=nodes|name&opage=N. The keys carry an "o" so they never meet the
 * Areas (DAGI) tab's layer= and sort=, which analytics.js drops when
 * another tab is shown.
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
  // Below this width the per-area table starts folded, so the owner list
  // (the tab's headline, #1114 owner decision) is not behind ~99 kommuner.
  var NARROW_QUERY = '(max-width: 640px)';
  var URL_PARAMS = ['olayer', 'osort', 'opage'];
  var SORTS = ['nodes', 'name'];
  var LAYERS = [
    { param: 'kommune', label: 'Kommune' },
    { param: 'landsdel', label: 'Landsdel' },
    { param: 'dkregion', label: 'Region' },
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

  function num(v) { var n = Number(v); return isFinite(n) && n > 0 ? Math.floor(n) : 0; }
  function str(v) { return typeof v === 'string' ? v : ''; }
  function list(v) { return Array.isArray(v) ? v : []; }
  function obj(v) { return v && typeof v === 'object' ? v : {}; }

  // ── The view in the URL ───────────────────────────────────────────────

  function layerKnown(p) {
    for (var i = 0; i < LAYERS.length; i++) if (LAYERS[i].param === p) return true;
    return false;
  }

  // parseView reads the tab's hash params; an unknown value is the default.
  function parseView(params) {
    var p = obj(params);
    var page = /^[0-9]{1,6}$/.test(str(p.opage)) ? parseInt(p.opage, 10) : 1;
    return {
      layer: layerKnown(p.olayer) ? p.olayer : LAYERS[0].param,
      sort: SORTS.indexOf(p.osort) >= 0 ? p.osort : SORTS[0],
      page: page >= 1 && page <= MAX_PAGE ? page : 1,
    };
  }

  // viewParams is the hash update for a view; defaults are left out.
  function viewParams(v) {
    return {
      olayer: v.layer === LAYERS[0].param ? '' : v.layer,
      osort: v.sort === SORTS[0] ? '' : v.sort,
      opage: v.page > 1 ? String(v.page) : '',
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

  function tierLabel(t) { return t === 'verified' ? 'Verified' : 'Self-reported'; }
  function roleLabel(r) { return ROLE_ONE[r] || str(r); }

  function methodsView(methods) {
    var by = {};
    list(methods).forEach(function (m) { if (m && typeof m.method === 'string') by[m.method] = num(m.links); });
    return METHODS.map(function (m) { return { method: m.method, label: m.label, links: by[m.method] || 0 }; });
  }

  function totalsView(resp) {
    var r = obj(resp), t = obj(r.totals), ti = obj(r.tiers), o = obj(r.ownersPerNode);
    return {
      cards: [
        { key: 'owners', label: 'Owners', hint: 'accounts with a linked node', value: String(num(t.owners)) },
        { key: 'linkedNodes', label: 'Nodes with an owner', hint: 'repeaters and room servers', value: String(num(t.linkedNodes)) },
        { key: 'links', label: 'Links', hint: 'owner × node', value: String(num(t.links)) },
        { key: 'publicOwners', label: 'Listed owners', hint: 'chose to be on the list below', value: String(num(t.publicOwners)) },
      ],
      tiers: [
        { key: 'verifiedLinks', label: 'Verified links (proved with a code)', value: num(ti.verifiedLinks) },
        { key: 'selfReportedLinks', label: 'Self-reported links (admin login)', value: num(ti.selfReportedLinks) },
        { key: 'nodesWithVerified', label: 'Nodes with a verified owner', value: num(ti.nodesWithVerified) },
        { key: 'nodesSelfReportedOnly', label: 'Nodes with self-reported owners only', value: num(ti.nodesSelfReportedOnly) },
      ],
      ownersPerNode: [
        { key: 'one', label: '1 owner', value: num(o.one) },
        { key: 'two', label: '2 owners', value: num(o.two) },
        { key: 'threeToFive', label: '3–5 owners', value: num(o.threeToFive) },
      ],
    };
  }

  // coverageView is the overall rows and the chosen layer's areas, the
  // lowest share first (where owners are missing), areas without active
  // nodes last.
  function coverageView(cov, layer) {
    var c = obj(cov), o = obj(c.overall);
    var active = num(o.activeRepeaters) + num(o.activeRooms);
    var overall = [
      { key: 'repeaters', label: 'Active repeaters with an owner', text: share(o.ownedActiveRepeaters, o.activeRepeaters) },
      { key: 'rooms', label: 'Active room servers with an owner', text: share(o.ownedActiveRooms, o.activeRooms) },
      { key: 'verified', label: 'Active, with a verified owner', text: share(o.verifiedActive, active) },
      { key: 'notActive', label: 'Owned but degraded or silent', text: String(num(o.ownedNotActive)) },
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
      var own = num(r.ownedActiveRepeaters) + num(r.ownedActiveRooms);
      return {
        code: str(r.code), name: str(r.name) || str(r.code), active: act, owned: own, pct: pct(own, act),
        ratio: act ? own / act : -1,
        href: '#/nodes?' + chosen + '=' + encodeURIComponent(str(r.code)),
      };
    });
    rows.sort(function (a, b) {
      if ((a.ratio < 0) !== (b.ratio < 0)) return a.ratio < 0 ? 1 : -1;
      if (a.ratio !== b.ratio) return a.ratio - b.ratio;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
    rows.forEach(function (r) { delete r.ratio; });
    return { overall: overall, layer: chosen, layers: layers, rows: rows };
  }

  // foldAreas splits coverageView's rows: the areas with active repeaters or
  // room servers are shown, the empty ones ("—") are folded behind a
  // button (#1114 M2 review F3).
  function foldAreas(rows) {
    var shown = [], folded = [];
    list(rows).forEach(function (r) { if (r) (r.active > 0 ? shown : folded).push(r); });
    return { shown: shown, folded: folded };
  }

  // areasOpen says whether the per-area table starts unfolded: always on a
  // wide screen; on a narrow one only when a deep link chose a layer.
  function areasOpen(narrow, params) {
    return !narrow || layerKnown(obj(params).olayer);
  }

  function areasSummary(layerParam, shownCount) {
    var label = 'area';
    LAYERS.forEach(function (l) { if (l.param === layerParam) label = l.label.toLowerCase(); });
    return 'Coverage per ' + label + ' · ' + shownCount + (shownCount === 1 ? ' area' : ' areas') + ' with active nodes';
  }

  function completenessView(c0) {
    var c = obj(c0), d = num(c.ownedNodes);
    var row = function (key, label, n, of) { return { key: key, label: label, text: share(n, of) }; };
    return {
      ownedNodes: d,
      approvedPhotos: num(c.approvedPhotos),
      unownedWithStation: num(c.unownedWithStation),
      rows: [
        row('withStation', 'Any station data', c.withStation, d),
        row('hardware', 'Hardware', c.hardware, d),
        row('antenna', 'Antenna', c.antenna, d),
        row('height', 'Antenna height', c.height, d),
        row('txPower', 'TX power', c.txPower, d),
        row('power', 'Power sources', c.power, d),
        row('direction', 'Direction (directional antennas)', c.direction, c.directionalAntennas),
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
    { key: 'links', title: 'Links by proof', series: [
      { key: 'verifiedLinks', label: 'Verified links' },
      { key: 'selfReportedLinks', label: 'Self-reported links' },
      { key: 'owners', label: 'Owners' },
    ] },
    { key: 'coverage', title: 'Coverage', unit: '%', empty: 'Coverage history starts with the first daily snapshot.', series: [
      { key: 'coverage', label: 'Active repeaters and room servers with an owner' },
    ] },
    { key: 'edits', title: 'Station edits per day', empty: 'No station edit counts in this period.', series: [
      { key: 'linkEdits', label: 'Station edits by owners' },
      { key: 'advertEdits', label: 'Station edits by a code in the name' },
    ] },
  ];
  var TREND_ADMIN_CHART = { key: 'admin', title: 'Accounts and open work', admin: true, empty: 'These counts start with the first daily snapshot.', series: [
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

  // chartModel scales the series (each a list of segments) into a w × h
  // box, y up: x from the first to the last day, y from the lowest to the
  // highest value. Equal values get a 2-wide range (never below 0) so the
  // line is not on the edge; one day sits in the middle. A segment of one
  // day is a dot ("M x y h 0", drawn with a round cap).
  function chartModel(segmentsBySeries, w, h) {
    var all = [];
    list(segmentsBySeries).forEach(function (segs) { list(segs).forEach(function (s) { list(s).forEach(function (q) { all.push(q); }); }); });
    if (!all.length) return { empty: true, paths: [], yMin: null, yMax: null, xFirst: '', xLast: '' };
    var tMin = Infinity, tMax = -Infinity, vMin = Infinity, vMax = -Infinity, first = all[0], last = all[0];
    all.forEach(function (q) {
      if (q.t < tMin) { tMin = q.t; first = q; }
      if (q.t > tMax) { tMax = q.t; last = q; }
      if (q.v < vMin) vMin = q.v;
      if (q.v > vMax) vMax = q.v;
    });
    var lo = vMin, hi = vMax;
    if (hi === lo) { lo = vMin - 1 < 0 ? 0 : vMin - 1; hi = lo + 2; }
    var x = function (t) { return tMax === tMin ? w / 2 : (t - tMin) / (tMax - tMin) * w; };
    var y = function (v) { return h - (v - lo) / (hi - lo) * h; };
    var paths = list(segmentsBySeries).map(function (segs) {
      return list(segs).map(function (s) {
        if (s.length === 1) return 'M' + r1(x(s[0].t)) + ' ' + r1(y(s[0].v)) + ' h0';
        return s.map(function (q, i) { return (i ? 'L' : 'M') + r1(x(q.t)) + ' ' + r1(y(q.v)); }).join(' ');
      });
    });
    return { empty: false, paths: paths, yMin: vMin, yMax: vMax, xFirst: first.day, xLast: last.day };
  }

  function trendValue(v, unit) {
    if (v == null) return '—';
    return unit === '%' ? r1(v) + '%' : String(v);
  }

  // trendCharts is the charts for a trendView: the scaled lines, the axis
  // labels and an accessible summary of each series' first and last value.
  function trendCharts(view, w, h) {
    var v = obj(view);
    var defs = TREND_CHARTS.concat(v.admin ? [TREND_ADMIN_CHART] : []);
    return defs.map(function (d) {
      var series = d.series.map(function (s) { return { key: s.key, label: s.label, segments: trendSeries(v.points, s.key) }; });
      var model = chartModel(series.map(function (s) { return s.segments; }), w, h);
      var parts = series.map(function (s) {
        var flat = [];
        s.segments.forEach(function (seg) { flat = flat.concat(seg); });
        if (!flat.length) return s.label + ': no data';
        var a = flat[0], b = flat[flat.length - 1];
        return s.label + ' ' + trendValue(a.v, d.unit) + ' on ' + a.day + ', ' + trendValue(b.v, d.unit) + ' on ' + b.day;
      });
      return {
        key: d.key, title: d.title, unit: d.unit || '', empty: model.empty ? (d.empty || 'No data yet.') : '',
        series: series, model: model,
        yMinText: trendValue(model.yMin, d.unit), yMaxText: trendValue(model.yMax, d.unit),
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
      return { label: anon ? 'Anonymous owner' : str(r.name), anonymous: anon, countText: count + (count === 1 ? ' node' : ' nodes'), nodes: nodes };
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

  function totalsSection(resp) {
    var v = totalsView(resp);
    var s = section('totals', 'Owners and claimed nodes');
    var cards = h('div', 'own-an-cards');
    v.cards.forEach(function (c) {
      var d = h('div', 'own-an-card');
      d.dataset.key = c.key;
      d.appendChild(h('div', 'own-an-value', c.value));
      d.appendChild(h('div', 'own-an-label', c.label));
      d.appendChild(h('div', 'own-an-hint', c.hint));
      cards.appendChild(d);
    });
    s.appendChild(cards);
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
    s.appendChild(grid);
    return s;
  }

  function coverageSection(resp, state) {
    var s = section('coverage', 'Coverage');
    s.appendChild(h('p', 'own-an-note', 'The share of active repeaters and room servers that have at least one owner. "Active" is the same as in Areas (DAGI).'));
    var v = coverageView(resp.coverage, state.view.layer);
    s.appendChild(kv(v.overall, 'text', 'Coverage'));
    if (!v.layers.length) return s;
    var fold = h('details', 'own-an-areas-fold');
    fold.open = !!state.areasOpen;
    var sum = h('summary', 'own-an-areas-sum');
    fold.appendChild(sum);
    var slot = h('div', 'own-an-areas');
    function draw(layer) {
      var w = coverageView(resp.coverage, layer);
      var f = foldAreas(w.rows);
      sum.textContent = areasSummary(w.layer, f.shown.length);
      slot.textContent = '';
      var head = h('div', 'own-an-controls');
      head.appendChild(select('ownAnLayer', 'Areas by', w.layers.map(function (l) { return { value: l.param, label: l.label }; }), w.layer, function (val) {
        state.setView({ layer: val });
        draw(val);
      }));
      slot.appendChild(head);
      var t = h('table', 'own-an-areas-table');
      t.dataset.layer = w.layer;
      var hr = t.createTHead().insertRow();
      ['Area', 'Active', 'With an owner', 'Share'].forEach(function (x) { var th = h('th', null, x); th.scope = 'col'; hr.appendChild(th); });
      var body = t.createTBody();
      var foldedRows = [];
      f.shown.concat(f.folded).forEach(function (r, i) {
        var tr = body.insertRow();
        tr.dataset.code = r.code;
        if (i >= f.shown.length) { tr.hidden = true; tr.dataset.empty = '1'; foldedRows.push(tr); }
        var td = h('td', 'own-an-area');
        var a = h('a', null, r.name);
        a.href = r.href;
        td.appendChild(a);
        tr.appendChild(td);
        tr.appendChild(h('td', 'own-an-num', String(r.active)));
        tr.appendChild(h('td', 'own-an-num', String(r.owned)));
        tr.appendChild(h('td', 'own-an-num', r.pct));
      });
      slot.appendChild(t);
      if (foldedRows.length) {
        var more = h('button', 'btn btn-secondary own-an-empty-toggle');
        more.type = 'button';
        var showText = 'Show ' + foldedRows.length + (foldedRows.length === 1 ? ' area' : ' areas') + ' without active repeaters or room servers';
        more.textContent = showText;
        more.setAttribute('aria-expanded', 'false');
        more.addEventListener('click', function () {
          var open = more.getAttribute('aria-expanded') !== 'true';
          foldedRows.forEach(function (tr) { tr.hidden = !open; });
          more.setAttribute('aria-expanded', open ? 'true' : 'false');
          more.textContent = open ? 'Hide the areas without active repeaters or room servers' : showText;
        });
        slot.appendChild(more);
      }
      slot.appendChild(h('p', 'own-an-note', 'Lowest share first. An area links to its nodes.'));
    }
    draw(v.layer);
    fold.appendChild(slot);
    s.appendChild(fold);
    return s;
  }

  function completenessSection(resp) {
    var v = completenessView(resp.completeness);
    var s = section('completeness', 'Station data', 'of ' + v.ownedNodes + ' owned');
    s.appendChild(h('p', 'own-an-note', 'What the owned repeaters and room servers show on their node page.'));
    s.appendChild(kv(v.rows, 'text', 'Station data'));
    s.appendChild(h('p', 'own-an-note', v.approvedPhotos + ' approved photos in all. ' + v.unownedWithStation + ' repeaters and room servers without an owner have station data too.'));
    return s;
  }

  function activitySection(resp) {
    var s = section('activity', 'Recent activity');
    var t = h('table', 'own-an-activity');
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
    s.appendChild(t);
    return s;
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

  // trendSection draws the Trends section from a trend answer (public:
  // /api/analytics/owners/trend; admin: owner-analytics' trend with
  // opts.admin, which adds the admin-only chart).
  function trendSection(resp, opts) {
    var v = trendView(resp, opts);
    var s = section('trends', 'Trends');
    if (!v.points.length) {
      s.appendChild(h('p', 'own-an-note own-an-trend-empty', 'No history yet. The trends start with the first owner link.'));
      return s;
    }
    s.appendChild(h('p', 'own-an-note own-an-trend-note', trendNote(v)));
    var grid = h('div', 'own-an-charts');
    trendCharts(v, CHART_W, CHART_H).forEach(function (c) { grid.appendChild(trendChart(c)); });
    s.appendChild(grid);
    return s;
  }

  function ownersBody(resp, state) {
    var frag = h('div', 'own-an-owners');
    var o = obj(resp.owners);
    var info = pageInfo(o);
    if (!info.total) {
      var p = h('p', 'own-an-empty', 'No owner has chosen to be listed yet. Owners choose it per node on their account page. ');
      var a = h('a', null, 'Your account');
      a.href = '#/account?tab=links';
      p.appendChild(a);
      frag.appendChild(p);
      return frag;
    }
    var ol = h('ol', 'own-an-list');
    ol.start = info.from || 1;
    ownerRowsView(o.rows).forEach(function (r) {
      var li = h('li', 'own-an-owner');
      li.dataset.anonymous = r.anonymous ? '1' : '0';
      var head = h('div', 'own-an-owner-head');
      head.appendChild(h('span', r.anonymous ? 'own-an-owner-name own-an-anon' : 'own-an-owner-name', r.label));
      head.appendChild(h('span', 'own-an-n', r.countText));
      li.appendChild(head);
      var ul = h('ul', 'own-an-nodes');
      r.nodes.forEach(function (n) {
        var ni = h('li', 'own-an-node');
        var link = h(n.href ? 'a' : 'span', 'own-an-node-name', n.name);
        if (n.href) link.href = n.href;
        ni.appendChild(link);
        ni.appendChild(h('span', 'own-an-node-role', n.roleLabel));
        var tier = h('span', 'own-an-tier', n.tierLabel);
        tier.dataset.tier = n.tier;
        ni.appendChild(tier);
        ul.appendChild(ni);
      });
      li.appendChild(ul);
      ol.appendChild(li);
    });
    frag.appendChild(ol);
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
    var at = h('span', 'own-an-page', 'Owners ' + info.from + '–' + info.to + ' of ' + info.total + ' · page ' + info.page + ' of ' + info.pages);
    at.setAttribute('aria-live', 'polite');
    nav.appendChild(prev);
    nav.appendChild(at);
    nav.appendChild(next);
    frag.appendChild(nav);
    return frag;
  }

  function ownersSection(resp, state) {
    var o = obj(resp.owners);
    var s = section('owners', 'Owner list', String(num(o.total)));
    s.appendChild(h('p', 'own-an-note', 'Owners who chose to be listed, with the nodes they chose to show. The name is the account name the owner chose to show, otherwise the public contact the owner gave in their station data; without either, the owner is anonymous.'));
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

  // trendSlot holds the Trends section until the trend answer is in; an
  // answer after the user left the tab (live() false) is dropped.
  function trendSlot(trend, live) {
    var slot = h('div', 'own-an-trend-slot');
    var wait = section('trends', 'Trends');
    wait.appendChild(h('p', 'own-an-note own-an-trend-loading', 'Loading the trends…'));
    slot.appendChild(wait);
    slot.setAttribute('aria-busy', 'true');
    trend.then(function (t) {
      if (!live() || !slot.isConnected) return;
      slot.removeAttribute('aria-busy');
      slot.textContent = '';
      slot.appendChild(trendSection(t));
    }, function () {
      if (!live() || !slot.isConnected) return;
      slot.removeAttribute('aria-busy');
      slot.textContent = '';
      var s = section('trends', 'Trends');
      s.appendChild(h('p', 'own-an-error own-an-trend-error', 'Could not load the trends.'));
      slot.appendChild(s);
    });
    return slot;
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
  // dropped. deps (tests): getHash, setHash, urlState, narrow (the
  // NARROW_QUERY match).
  function render(el, fetchJSON, current, deps) {
    deps = deps || {};
    var getHash = deps.getHash || function () { return root.location ? root.location.hash : ''; };
    var setHash = deps.setHash || defaultSetHash;
    var urlState = deps.urlState || root.URLState;
    var gen = 0;
    var live = function () { return el.isConnected && (!current || current()); };
    var params = hashParams(getHash);
    var state = { view: parseView(params) };
    var narrow = deps.narrow;
    if (narrow == null) {
      try { narrow = !!(root.matchMedia && root.matchMedia(NARROW_QUERY).matches); } catch (e) { narrow = false; }
    }
    state.areasOpen = areasOpen(narrow, params);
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
    // The trend is asked for once, beside the first page (#1114 M4).
    var trend = Promise.resolve().then(function () { return fetchJSON(TREND_PATH, { ttl: TREND_TTL_MS }); });
    trend.catch(function () { /* drawn as a note in the slot below */ });
    return fetchPage().then(function (d) {
      if (!d || !live()) return;
      el.textContent = '';
      var wrap = h('div', 'own-an');
      wrap.dataset.ownTab = 'owners';
      wrap.appendChild(h('p', 'own-an-intro', 'Who owns the repeaters and room servers, how much of the network has an owner, and how complete the station data is. Hidden nodes are not counted.'));
      if (obj(d).enabled !== true) {
        wrap.appendChild(h('p', 'own-an-empty own-an-off', 'Owner accounts are not enabled on this instance.'));
        el.appendChild(wrap);
        return;
      }
      wrap.appendChild(totalsSection(d));
      wrap.appendChild(coverageSection(d, state));
      wrap.appendChild(completenessSection(d));
      wrap.appendChild(activitySection(d));
      wrap.appendChild(trendSlot(trend, live));
      wrap.appendChild(ownersSection(d, state));
      el.appendChild(wrap);
    }, function () {
      if (!live()) return;
      el.textContent = '';
      el.appendChild(h('div', 'text-center text-muted own-an-error', 'Could not load the owner analytics.'));
    });
  }

  root.AnalyticsOwners = {
    PAGE_SIZE: PAGE_SIZE, URL_PARAMS: URL_PARAMS, LAYERS: LAYERS, OWNER_LIST_TTL_MS: OWNER_LIST_TTL_MS,
    foldAreas: foldAreas, areasOpen: areasOpen, areasSummary: areasSummary,
    parseView: parseView, viewParams: viewParams, requestPath: requestPath,
    pct: pct, share: share, tierLabel: tierLabel, roleLabel: roleLabel,
    methodsView: methodsView, totalsView: totalsView, coverageView: coverageView,
    completenessView: completenessView, activityView: activityView,
    pageInfo: pageInfo, lastPage: lastPage, ownerRowsView: ownerRowsView,
    TREND_PATH: TREND_PATH, TREND_TTL_MS: TREND_TTL_MS, TREND_ADMIN_KEYS: TREND_ADMIN_KEYS,
    trendView: trendView, trendSeries: trendSeries, chartModel: chartModel, trendCharts: trendCharts, trendNote: trendNote,
    trendSection: trendSection,
    render: render,
  };
})(typeof window !== 'undefined' ? window : this);
