/* === CoreScope — analytics-growth.js (#1038 M2) ===
 * The Analytics "Growth" tab: how the network grows over time, from GET
 * /api/analytics/growth (#1038 M1, cmd/server/network_growth.go).
 *
 * What it shows, top to bottom: the controls (range, roles, foreign), the
 * active nodes per day (one line per role from the ingestor's daily
 * snapshot, foreign nodes dashed and hidden by default), the new nodes per
 * month (bars per role, "first heard by MeshView", foreign stacked on top
 * when shown) and two notes: more observers also mean more nodes heard, and
 * companions are only heard near an observer (owner decisions on #1038).
 *
 * Honest history: a day without a snapshot is left out (a gap in the line),
 * never drawn as zero. A history younger than the range starts at its first
 * day and says so ("History starts …"). Observers have no first-heard count
 * (they are no node rows), so the monthly chart leaves them out.
 *
 * Requests (AGENTS.md rule 0): one per visit and scope, for the server's
 * longest range (FETCH_DAYS); the range, the roles and the foreign toggle
 * switch client-side with no request. The answer goes through the app's
 * api() cache (CACHE_TTL_MS); the server caches it until the next snapshot.
 *
 * Deep links: #/analytics?tab=growth&role=<role>[,<role>…]&range=30d|90d|1y|all
 * &scope=all|region:<code>|area:<code>&foreign=1&areas=region|area|
 * region:<code>|area:<code>. Values are only compared with === or matched
 * by shape; they never go into a selector or markup.
 *
 * Per area (#1038 M3): a table of the new repeaters per month in every DAGI
 * region or kommune, sorted by growth (the range's total), from one more
 * request per visit (GET /api/analytics/growth/areas, every area at once).
 * The selector (`areas`) picks the level and an area; a pick makes no
 * request and, within a level, only moves the highlight. "Show the charts
 * for <area>" sets the charts' scope, M2's one request per scope. Names are
 * DagiFilter's labels (the Danish area filter's config, loaded once per
 * page session), so neither the table nor the scope row shows a raw code
 * once they are in.
 *
 * The models are pure and tested in Node (test-1038-growth-tab.js); render()
 * builds elements with textContent only, never HTML from data. Colours are
 * the --role-* tokens (style.css) through CSS classes, so a theme change
 * needs no redraw.
 *
 * Download timelapse (#1038 M6), beside Share: a link to the timelapse GIF
 * (window.GrowthShare.timelapseLink) of what the tab shows (#1460): the
 * scope, the node types, the range (30 and 90 days by day, 1 year and All
 * by week) and the foreign toggle; shown while the server offers it
 * (share.growth). Observers are no node type in the GIF: with only
 * Observers chosen the button is off, still focusable, and a note under it
 * says why.
 *
 * Share (#1038 M4): a button under the monthly chart shares the month in
 * the readout (the newest by default) through window.GrowthShare
 * (node-share.js): /p?growth=<YYYY-MM>, which previews as a card of that
 * month, when the server offers it. The card is the whole network, foreign
 * nodes hidden, whatever the roles and foreign toggle show here.
 *
 * Customizer, later (AGENTS.md rule 8): the default range (DEFAULT_RANGE)
 * and the default role set (ROLES). */
(function (root) {
  'use strict';

  var ROLES = ['repeater', 'companion', 'room', 'sensor', 'observer'];
  // Roles with a first-heard count (node rows); observers have none.
  var NODE_ROLES = ['repeater', 'companion', 'room', 'sensor'];
  var ROLE_LABEL = {
    repeater: ['repeater', 'repeaters', 'Repeaters'],
    companion: ['companion', 'companions', 'Companions'],
    room: ['room', 'rooms', 'Rooms'],
    sensor: ['sensor', 'sensors', 'Sensors'],
    observer: ['observer', 'observers', 'Observers'],
  };
  var RANGES = [
    { key: '30d', days: 30, label: '30 days' },
    { key: '90d', days: 90, label: '90 days' },
    { key: '1y', days: 365, label: '1 year' },
    { key: 'all', days: 0, label: 'All' },
  ];
  var DEFAULT_RANGE = '90d';
  // The server's longest range (growthMaxDays): fetched once, cut here.
  var FETCH_DAYS = 731;
  var URL_PARAMS = ['role', 'range', 'scope', 'foreign', 'areas'];
  var CACHE_TTL_MS = 5 * 60 * 1000;
  var SCOPE_RE = /^(region|area):[0-9]{1,10}$/;
  // The per-area table's level, or one area of it (#1038 M3).
  var AREAS_RE = /^(region|area)(?::([0-9]{1,10}))?$/;
  var DEFAULT_AREAS = 'region';
  // The table counts repeaters (#1038 plan, M3: "new repeaters per month
  // per area"); the server takes any node role.
  var AREA_ROLE = 'repeater';
  var DAY_RE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/;
  var MONTH_RE = /^([0-9]{4})-([0-9]{2})$/;
  var DAY_MS = 86400000;
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var PAD = { l: 40, r: 10, t: 10, b: 24 };
  var NARROW_QUERY = '(max-width: 640px)';
  var SHARE_FEEDBACK_MS = 1500;

  function num(v) { var n = Number(v); return isFinite(n) && n > 0 ? n : 0; }
  function str(v) { return typeof v === 'string' ? v : ''; }
  function list(v) { return Array.isArray(v) ? v : []; }
  function obj(v) { return v && typeof v === 'object' ? v : {}; }

  // ── days and months ───────────────────────────────────────────────────

  // dayMs is a YYYY-MM-DD key's UTC midnight, NaN for anything else.
  function dayMs(k) {
    var m = DAY_RE.exec(str(k));
    if (!m) return NaN;
    var ms = Date.UTC(+m[1], +m[2] - 1, +m[3]);
    return new Date(ms).toISOString().slice(0, 10) === k ? ms : NaN;
  }
  function dayKey(ms) { return new Date(ms).toISOString().slice(0, 10); }
  function monthOk(k) { var m = MONTH_RE.exec(str(k)); return !!m && +m[2] >= 1 && +m[2] <= 12; }

  function fmtDay(k) {
    if (isNaN(dayMs(k))) return '';
    return (+k.slice(8, 10)) + ' ' + MONTHS[+k.slice(5, 7) - 1] + ' ' + k.slice(0, 4);
  }
  function fmtDayShort(k) {
    if (isNaN(dayMs(k))) return '';
    return (+k.slice(8, 10)) + ' ' + MONTHS[+k.slice(5, 7) - 1];
  }
  function fmtMonth(k) { return monthOk(k) ? MONTHS[+k.slice(5, 7) - 1] + ' ' + k.slice(0, 4) : ''; }
  function fmtMonthShort(k) { return monthOk(k) ? MONTHS[+k.slice(5, 7) - 1] + ' ' + k.slice(2, 4) : ''; }
  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }
  function roleCount(n, role) { var l = ROLE_LABEL[role]; return plural(n, l[0], l[1]); }

  // ── the view in the URL ───────────────────────────────────────────────

  function rangeOf(k) {
    for (var i = 0; i < RANGES.length; i++) if (RANGES[i].key === k) return RANGES[i];
    return null;
  }

  // timelapseSel (#1460) is the timelapse GIF's selection for a view
  // (GrowthShare.timelapseLink): 30 and 90 days by day, 1 year and All by
  // week; the roles as shown (observers included: GrowthShare drops them
  // and says so); the scope's name for the tooltip.
  function timelapseSel(v, label) {
    return {
      scope: v.scope, range: v.range, roles: v.roles.slice(), foreign: v.foreign,
      step: v.range === '30d' || v.range === '90d' ? 'day' : 'week',
      scopeName: v.scope === 'all' ? '' : scopeLabel(v.scope, label),
    };
  }

  // parseView reads the tab's hash params; an unknown value is the default.
  function parseView(params) {
    var p = obj(params);
    var want = str(p.role).split(',');
    var roles = ROLES.filter(function (r) { return want.indexOf(r) >= 0; });
    var scope = str(p.scope);
    return {
      roles: roles.length ? roles : ROLES.slice(),
      range: rangeOf(p.range) ? p.range : DEFAULT_RANGE,
      scope: SCOPE_RE.test(scope) ? scope : 'all',
      foreign: p.foreign === '1',
      areas: AREAS_RE.test(str(p.areas)) ? p.areas : DEFAULT_AREAS,
    };
  }

  // viewParams is the hash update for a view; defaults are left out.
  function viewParams(v) {
    var roles = ROLES.filter(function (r) { return v.roles.indexOf(r) >= 0; });
    return {
      role: roles.length === ROLES.length ? '' : roles.join(','),
      range: v.range === DEFAULT_RANGE ? '' : v.range,
      scope: v.scope === 'all' ? '' : v.scope,
      foreign: v.foreign ? '1' : '',
      areas: v.areas === DEFAULT_AREAS ? '' : v.areas,
    };
  }

  // requestPath is the one request of a visit: FETCH_DAYS UTC days ending
  // yesterday (the newest day that can have a snapshot), every role.
  function requestPath(scope, nowMs) {
    var to = Math.floor(nowMs / DAY_MS) * DAY_MS - DAY_MS;
    var from = to - (FETCH_DAYS - 1) * DAY_MS;
    var p = '/analytics/growth?from=' + dayKey(from) + '&to=' + dayKey(to);
    if (SCOPE_RE.test(str(scope))) p += '&scope=' + encodeURIComponent(scope);
    return p;
  }

  // areaName is DagiFilter's label of a region or kommune (label(level,
  // code), '' before the names are loaded), else the code.
  function areaName(level, code, label) {
    var n = typeof label === 'function' ? str(label(level, code)) : '';
    return n || (level === 'region' ? 'Region ' : 'Kommune ') + code;
  }

  // scopeLabel names the charts' scope (#1351 review F4: no raw code once
  // the names are in). A kommune says so, unless its label already
  // explains itself (Christiansø).
  function scopeLabel(scope, label) {
    var m = SCOPE_RE.exec(str(scope));
    if (!m) return 'The whole network';
    var code = scope.slice(m[1].length + 1);
    var n = typeof label === 'function' ? str(label(m[1], code)) : '';
    if (!n) return areaName(m[1], code);
    return m[1] === 'area' && !/\)$/.test(n) ? n + ' (kommune)' : n;
  }

  function shownRoles(view, pool) {
    return pool.filter(function (r) { return view.roles.indexOf(r) >= 0; });
  }

  // ── active nodes per day ──────────────────────────────────────────────

  // dailyModel: the snapshotted days of the range, ending on the newest
  // snapshot. x is the calendar day from `from`, so a day without a
  // snapshot is a gap. rows[x] is that day's counts per role, or null.
  function dailyModel(resp, view) {
    var r = obj(resp);
    if (r.available === false) return { state: 'unavailable' };
    var days = list(r.days).filter(function (d) { return !isNaN(dayMs(obj(d).day)); });
    if (!days.length) return { state: 'empty' };
    days = days.slice().sort(function (a, b) { return a.day < b.day ? -1 : a.day > b.day ? 1 : 0; });
    var first = days[0].day, last = days[days.length - 1].day;
    var lastMs = dayMs(last), firstMs = dayMs(first);
    var rng = rangeOf(view.range) || rangeOf(DEFAULT_RANGE);
    var startMs = rng.days ? lastMs - (rng.days - 1) * DAY_MS : firstMs;
    var fromMs = Math.max(startMs, firstMs);
    var span = Math.round((lastMs - fromMs) / DAY_MS) + 1;
    var roles = shownRoles(view, ROLES);
    var rows = new Array(span);
    var shown = 0, backfilled = 0, max = 0;
    var dom = roles.map(function (role) { return { role: role, foreign: false, points: [] }; });
    var frn = view.foreign ? roles.map(function (role) { return { role: role, foreign: true, points: [] }; }) : [];
    for (var i = 0; i < days.length; i++) {
      var d = days[i];
      var ms = dayMs(d.day);
      if (ms < fromMs) continue;
      var x = Math.round((ms - fromMs) / DAY_MS);
      if (rows[x]) continue; // a day listed twice counts once
      var by = {};
      list(d.roles).forEach(function (rd) { rd = obj(rd); if (ROLE_LABEL[rd.role]) by[rd.role] = rd; });
      var row = { day: d.day, roles: {} };
      for (var j = 0; j < roles.length; j++) {
        var c = obj(by[roles[j]]);
        var a = num(c.active), af = num(c.activeForeign);
        row.roles[roles[j]] = [a, af];
        dom[j].points.push({ x: x, v: a, day: d.day });
        if (a > max) max = a;
        if (view.foreign) {
          frn[j].points.push({ x: x, v: af, day: d.day });
          if (af > max) max = af;
        }
      }
      rows[x] = row;
      shown++;
      if (d.backfilled === true) backfilled++;
    }
    for (var k = 0; k < span; k++) if (!rows[k]) rows[k] = null;
    return {
      state: 'ok', first: first, last: last, from: dayKey(fromMs), span: span,
      short: firstMs > startMs, shown: shown, missing: span - shown, backfilled: backfilled,
      foreign: !!view.foreign, roles: roles, series: dom.concat(frn), rows: rows, max: max,
    };
  }

  // segments splits a series' points where a day has no snapshot.
  function segments(points) {
    var out = [], cur = null;
    for (var i = 0; i < points.length; i++) {
      if (!cur || points[i].x !== points[i - 1].x + 1) { cur = []; out.push(cur); }
      cur.push(points[i]);
    }
    return out;
  }

  function historyText(m) {
    if (!m || m.state !== 'ok') return '';
    var gaps = m.missing ? ', ' + plural(m.missing, 'day', 'days') + ' without a snapshot' : '';
    if (m.short) {
      return 'History starts ' + fmtDay(m.first) + ': ' + plural(m.shown, 'day', 'days') + ' so far' + gaps +
        '. Earlier days have no snapshot, so they are left out, not drawn as zero.';
    }
    return fmtDay(m.from) + ' to ' + fmtDay(m.last) + ' (' + plural(m.span, 'day', 'days') + gaps + ').';
  }

  // staleText: a note when the newest snapshot is older than yesterday, so
  // the daily range ends earlier than the monthly bars.
  function staleText(m, nowMs) {
    if (!m || m.state !== 'ok') return '';
    var yesterday = Math.floor(nowMs / DAY_MS) * DAY_MS - DAY_MS;
    return dayMs(m.last) < yesterday ? 'The newest snapshot is from ' + fmtDay(m.last) + '; the daily chart ends there.' : '';
  }

  function dayReadout(m, x) {
    if (!m || m.state !== 'ok' || x < 0 || x >= m.span) return '';
    var row = m.rows[x];
    var day = dayKey(dayMs(m.from) + x * DAY_MS);
    if (!row) return fmtDay(day) + ': no snapshot';
    var dom = m.roles.map(function (r) { return roleCount(row.roles[r][0], r); }).join(', ');
    var s = fmtDay(day) + ': ' + dom;
    if (m.foreign) s += '; foreign: ' + m.roles.map(function (r) { return roleCount(row.roles[r][1], r); }).join(', ');
    return s;
  }

  // ── new nodes per month ───────────────────────────────────────────────

  // monthlyModel: first-heard counts per month of the range (counted back
  // from now), per shown node role; foreign only when shown, else summed
  // into hiddenForeign.
  function monthlyModel(resp, view, nowMs) {
    var months = list(obj(resp).firstHeardByMonth).filter(function (m) { return monthOk(obj(m).month); });
    var roles = shownRoles(view, NODE_ROLES);
    if (!roles.length) return { state: 'noroles' };
    if (!months.length) return { state: 'empty' };
    months = months.slice().sort(function (a, b) { return a.month < b.month ? -1 : a.month > b.month ? 1 : 0; });
    var today = Math.floor(nowMs / DAY_MS) * DAY_MS;
    var rng = rangeOf(view.range) || rangeOf(DEFAULT_RANGE);
    var first = months[0].month;
    var startMonth = rng.days ? dayKey(today - (rng.days - 1) * DAY_MS).slice(0, 7) : first;
    var cur = dayKey(today).slice(0, 7);
    var max = 0, hidden = 0;
    var bars = [];
    months.forEach(function (m) {
      if (m.month < startMonth) return;
      var by = {};
      list(m.roles).forEach(function (rm) { rm = obj(rm); by[rm.role] = rm; });
      bars.push({ month: m.month, partial: m.month === cur, roles: roles.map(function (role) {
        var c = obj(by[role]);
        var d = num(c.domestic), f = num(c.foreign);
        if (!view.foreign) { hidden += f; f = 0; }
        if (d + f > max) max = d + f;
        return { role: role, domestic: d, foreign: f };
      }) });
    });
    return { state: bars.length ? 'ok' : 'empty', first: first, short: first > startMonth, foreign: !!view.foreign,
      roles: roles, bars: bars, max: max, hiddenForeign: hidden };
  }

  function monthReadout(m, i) {
    if (!m || m.state !== 'ok' || i < 0 || i >= m.bars.length) return '';
    var b = m.bars[i];
    var s = fmtMonth(b.month) + (b.partial ? ' (so far)' : '') + ': ' +
      b.roles.map(function (r) { return roleCount(r.domestic, r.role); }).join(', ') + ' first heard';
    if (m.foreign) s += '; foreign: ' + b.roles.map(function (r) { return roleCount(r.foreign, r.role); }).join(', ');
    return s;
  }

  // ── new repeaters per area (#1038 M3) ────────────────────────────────

  // byName orders area names as the Danish area filter does
  // (DagiFilter.compareNames: Danish collation), one collator reused.
  var collator = null;
  function byName(a, b) {
    if (collator === null) {
      try { collator = typeof Intl !== 'undefined' ? new Intl.Collator('da') : false; } catch (e) { collator = false; }
    }
    return collator ? collator.compare(a, b) : a < b ? -1 : a > b ? 1 : 0;
  }
  // nameRank: each name's place in Danish order. A collator compare is
  // slow (about 1 µs, 8 in a vm), so each name set is sorted once and kept
  // (the names change once per page session): a pick, a range or a level
  // switch then sorts by number. At most 4 sets are kept.
  var ranks = {}, rankKeys = [];
  function nameRank(names) {
    var key = names.join('\n');
    if (!ranks[key]) {
      var rank = {};
      names.slice().sort(byName).forEach(function (n, i) { if (!(n in rank)) rank[n] = i; });
      if (rankKeys.push(key) > 4) delete ranks[rankKeys.shift()];
      ranks[key] = rank;
    }
    return ranks[key];
  }

  function areasPath() { return '/analytics/growth/areas?role=' + AREA_ROLE; }

  // monthsFrom lists the month keys from a to b, both included.
  function monthsFrom(a, b) {
    var out = [];
    var y = +a.slice(0, 4), m = +a.slice(5, 7);
    for (var k = a; k <= b && out.length < 1200; ) {
      out.push(k);
      m++; if (m > 12) { m = 1; y++; }
      k = y + '-' + (m < 10 ? '0' : '') + m;
    }
    return out;
  }

  // areaCounts is one area's {month: count} from the server's sparse
  // months, foreign added only when shown. A month that counts nothing
  // shown (only hidden foreign nodes) has no key, so it starts no history.
  function areaCounts(months, foreign) {
    var by = {};
    list(months).forEach(function (m) {
      m = obj(m);
      var n = num(m.domestic) + (foreign ? num(m.foreign) : 0);
      if (n && monthOk(m.month)) by[m.month] = (by[m.month] || 0) + n;
    });
    return by;
  }

  // areaModel: the table for the view's level (`areas`), every area listed,
  // with its new repeaters per month of the range (counted back from now,
  // as the monthly chart; the current month "so far"), sorted by growth:
  // the range's total, then the name in Danish order. A history younger
  // than the range starts at its first month (any area or unplaced node of
  // the answer). label(level, code) is DagiFilter's name. O(areas × months).
  function areaModel(resp, view, nowMs, label) {
    var r = obj(resp);
    var m = AREAS_RE.exec(str(view.areas)) || AREAS_RE.exec(DEFAULT_AREAS);
    var level = m[1];
    var areas = list(level === 'region' ? r.regions : r.areas).filter(function (a) { return typeof obj(a).code === 'string'; });
    if (r.available === false || !areas.length) return { state: 'unavailable', level: level };
    var counts = areas.map(function (a) { return areaCounts(a.months, view.foreign); });
    var unplaced = areaCounts(r.unplaced, view.foreign);
    var first = '';
    counts.concat([unplaced]).forEach(function (by) {
      Object.keys(by).forEach(function (k) { if (!first || k < first) first = k; });
    });
    var today = Math.floor(nowMs / DAY_MS) * DAY_MS;
    var cur = dayKey(today).slice(0, 7);
    var rng = rangeOf(view.range) || rangeOf(DEFAULT_RANGE);
    var startMonth = rng.days ? dayKey(today - (rng.days - 1) * DAY_MS).slice(0, 7) : (first || cur);
    var short = !!first && first > startMonth;
    var months = monthsFrom(short ? first : first ? startMonth : cur, cur);
    var rows = areas.map(function (a, i) {
      var by = counts[i], total = 0;
      var c = months.map(function (k) { var n = by[k] || 0; total += n; return n; });
      return { code: a.code, name: areaName(level, a.code, label), counts: c, total: total };
    });
    var rank = nameRank(rows.map(function (r) { return r.name; }));
    rows.sort(function (a, b) { return b.total - a.total || rank[a.name] - rank[b.name] || (a.code < b.code ? -1 : 1); });
    var lost = 0;
    months.forEach(function (k) { lost += unplaced[k] || 0; });
    return areaPick({
      state: 'ok', level: level, first: first, short: short, empty: !first,
      months: months.map(function (k) { return { month: k, partial: k === cur }; }),
      rows: rows, unplaced: lost,
    }, view.areas);
  }

  // areaPick is model m with the area that `areas` names selected (a copy;
  // m is kept): selected is its code when m lists it, unknown when `areas`
  // names an area m does not list. O(rows), so a pick within a level
  // reuses the model.
  function areaPick(m, areas) {
    var a = AREAS_RE.exec(str(areas)), want = a && a[1] === m.level ? a[2] || '' : '';
    var out = {};
    Object.keys(m).forEach(function (k) { out[k] = m[k]; });
    out.selected = '';
    for (var i = 0; want && i < m.rows.length; i++) if (m.rows[i].code === want) out.selected = want;
    out.unknown = !!want && !out.selected;
    return out;
  }

  // areaSentence: the selected area's last whole month of the range and
  // this month so far ("Region Nordjylland got 14 new repeaters in Nov
  // 2026"), '' with none selected.
  function areaSentence(m) {
    if (!m || m.state !== 'ok' || !m.selected) return '';
    var row = null;
    for (var i = 0; i < m.rows.length; i++) if (m.rows[i].code === m.selected) row = m.rows[i];
    var n = m.months.length, last = m.months[n - 1];
    var sofar = last.partial ? row.counts[n - 1] : null;
    var whole = last.partial ? n - 2 : n - 1;
    var l = ROLE_LABEL[AREA_ROLE], fh = ' (first heard by MeshView)';
    var news = function (k) { return plural(k, 'new ' + l[0], 'new ' + l[1]); };
    if (whole < 0) return row.name + ': ' + news(sofar) + ' so far in ' + fmtMonth(last.month) + fh + '.';
    var s = row.name + ' got ' + news(row.counts[whole]) + ' in ' + fmtMonth(m.months[whole].month) + fh;
    return s + (sofar != null ? '; ' + sofar + ' so far in ' + fmtMonth(last.month) : '') + '.';
  }

  // ── axes ──────────────────────────────────────────────────────────────

  // niceTicks: whole-number ticks from 0 to a round top at or above max,
  // about four steps.
  function niceTicks(max) {
    if (!(max > 0)) return [0, 1];
    var raw = max / 4;
    var mag = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10));
    var steps = mag >= 10 ? [1, 2, 2.5, 5, 10] : [1, 2, 5, 10];
    var step = 1;
    for (var i = 0; i < steps.length; i++) { step = Math.max(1, Math.round(steps[i] * mag)); if (step >= raw) break; }
    var out = [];
    var top = Math.ceil(max / step) * step;
    for (var v = 0; v <= top; v += step) out.push(v);
    return out;
  }

  // xTicks: at most n indices of 0..span-1, spread evenly, ends included.
  function xTicks(span, n) {
    var out = [];
    if (span <= n) { for (var i = 0; i < span; i++) out.push(i); return out; }
    for (var j = 0; j < n; j++) {
      var x = Math.round(j * (span - 1) / (n - 1));
      if (out[out.length - 1] !== x) out.push(x);
    }
    return out;
  }

  // The day axis (review #1351 N2) labels every day while the labels fit,
  // else every k-th day for the smallest k whose labels fit, counted back
  // from the newest day: the labelled days are evenly spaced and the latest
  // is among them. Past DAY_STEP_MAX_SPAN (a month) the axis reads in
  // dates, not days: 2 to 6 spread over the span, one per 70 px.
  var DAY_STEP_MAX_SPAN = 31;
  var TICK_FONT_PX = 11;      // .growth-an-tick font-size in style.css
  var TICK_GAP_PX = 3;
  // tickTextWidth is an upper bound on a tick label's width at 11 px, from
  // the widest common UI sans (DejaVu Sans: digits 0.64 em, space 0.32 em,
  // the month names' letters at most 0.72 em on average). A narrower font
  // only leaves more room.
  function tickTextWidth(t) {
    var w = 0;
    for (var i = 0; i < t.length; i++) {
      var c = t.charAt(i);
      w += c === ' ' ? 0.32 : c >= '0' && c <= '9' ? 0.64 : 0.72;
    }
    return w * TICK_FONT_PX;
  }
  // stepLabels: [{ i, text, anchor }] for every k-th of the day keys, back
  // from the newest; null as soon as a label would touch the one before it
  // (TICK_GAP_PX) or leave the SVG (it may reach into the pads: under the
  // y labels' rows on the left). The month is named on the first label and
  // wherever it changes.
  function stepLabels(keys, k, plotW) {
    var span = keys.length, out = [], prevMonth = '', right = -PAD.l;
    for (var i = (span - 1) % k; i < span; i += k) {
      var dk = keys[i], text = dk.slice(0, 7) === prevMonth ? String(+dk.slice(8, 10)) : fmtDayShort(dk);
      var anchor = i === 0 ? 'start' : i === span - 1 ? 'end' : 'middle';
      var w = tickTextWidth(text), c = i / (span - 1) * plotW;
      var l = anchor === 'start' ? c : anchor === 'end' ? c - w : c - w / 2;
      if (l < right || l + w > plotW + PAD.r) return null;
      right = l + w + TICK_GAP_PX;
      out.push({ i: i, text: text, anchor: anchor });
      prevMonth = dk.slice(0, 7);
    }
    return out;
  }
  // dayTickLabels: [{ i, text, anchor }] for the day axis from day key
  // `from` over span days drawn across plotW px.
  function dayTickLabels(from, span, plotW) {
    if (span <= 1) return [{ i: 0, text: fmtDayShort(from), anchor: 'middle' }];
    if (span <= DAY_STEP_MAX_SPAN) {
      var keys = [], t0 = dayMs(from);
      for (var d = 0; d < span; d++) keys.push(dayKey(t0 + d * DAY_MS));
      // k < span always leaves two labels: the newest day and one before it.
      for (var k = 1; k < span; k++) {
        var labels = stepLabels(keys, k, plotW);
        if (labels) return labels;
      }
    }
    var ticks = xTicks(span, Math.max(2, Math.min(6, Math.floor(plotW / 70))));
    return ticks.map(function (i, k) {
      return { i: i, text: fmtDayShort(dayKey(dayMs(from) + i * DAY_MS)), anchor: k === 0 ? 'start' : k === ticks.length - 1 ? 'end' : 'middle' };
    });
  }

  // ── the DOM ───────────────────────────────────────────────────────────

  var SVG_NS = 'http://www.w3.org/2000/svg';

  function mk(doc) {
    return function h(tag, cls, text) {
      var e = doc.createElement(tag);
      if (cls) e.className = cls;
      if (text != null) e.textContent = text;
      return e;
    };
  }
  function svgEl(doc, tag, attrs) {
    var e = doc.createElementNS(SVG_NS, tag);
    Object.keys(attrs || {}).forEach(function (k) { e.setAttribute(k, String(attrs[k])); });
    return e;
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
  function media(q) {
    try { return !!(root.matchMedia && root.matchMedia(q).matches); } catch (e) { return false; }
  }

  // chartFrame draws the y grid and labels into svg; returns the y scale.
  function chartFrame(doc, svg, w, hgt, max) {
    var ticks = niceTicks(max);
    var top = ticks[ticks.length - 1];
    var plotH = hgt - PAD.t - PAD.b;
    var y = function (v) { return PAD.t + plotH - (v / top) * plotH; };
    ticks.forEach(function (t) {
      svg.appendChild(svgEl(doc, 'line', { x1: PAD.l, x2: w - PAD.r, y1: y(t), y2: y(t), 'class': 'growth-an-grid' }));
      var tx = svgEl(doc, 'text', { x: PAD.l - 6, y: y(t) + 4, 'text-anchor': 'end', 'class': 'growth-an-tick' });
      tx.textContent = String(t);
      svg.appendChild(tx);
    });
    return y;
  }
  function xLabel(doc, svg, x, hgt, text, anchor) {
    var t = svgEl(doc, 'text', { x: x, y: hgt - 6, 'text-anchor': anchor, 'class': 'growth-an-tick' });
    t.textContent = text;
    svg.appendChild(t);
  }
  // pointerIndex maps a pointer event to an index of n slots across the plot.
  function pointerIndex(svg, ev, w, n, slots) {
    if (!svg.getBoundingClientRect || n < 1) return -1;
    var rect = svg.getBoundingClientRect();
    if (!rect || !(rect.width > 0)) return -1;
    var vx = (num(ev.clientX) - rect.left) / rect.width * w;
    var plotW = w - PAD.l - PAD.r;
    var f = (vx - PAD.l) / plotW;
    var i = slots ? Math.floor(f * n) : Math.round(f * (n - 1));
    return Math.max(0, Math.min(n - 1, i));
  }

  var mountGen = 0;
  // The newest mount's resize listener and the window it is on: a new
  // mount removes it, so tab switches without a resize do not pile up.
  var lastResize = null;

  // render draws the tab into el from fetchJSON(path, opts), the app's api()
  // in the page. Answers after the user left the tab (current() false) or
  // after a newer request are dropped. deps (tests): doc, win, now, getHash,
  // setHash, urlState, raf, narrow, names ({ready, label}: the area names),
  // shareURL, shareOrCopy, growthShare (window.GrowthShare: the timelapse
  // GIF's button, #1460), setTimeout, clearTimeout.
  function render(el, fetchJSON, current, deps) {
    deps = deps || {};
    var doc = deps.doc || root.document;
    var win = deps.win || root;
    var h = mk(doc);
    var getHash = deps.getHash || function () { return root.location ? root.location.hash : ''; };
    var setHash = deps.setHash || defaultSetHash;
    var urlState = deps.urlState || root.URLState;
    var now = deps.now || function () { return Date.now(); };
    var raf = deps.raf || function (fn) { return (root.requestAnimationFrame || setTimeout)(fn); };
    var shareURL = deps.shareURL || function (month, scope) {
      return root.GrowthShare ? root.GrowthShare.copyURL(month, scope) : '';
    };
    var growthShare = function () { return deps.growthShare || root.GrowthShare || null; };
    var shareOrCopy = deps.shareOrCopy || function (link, title, done) {
      if (root.DagiFilter && root.DagiFilter.shareOrCopy) root.DagiFilter.shareOrCopy(link, title, done);
      else if (root.copyToClipboard) root.copyToClipboard(link, done);
    };
    var later = deps.setTimeout || function (fn, ms) { return root.setTimeout(fn, ms); };
    var cancel = deps.clearTimeout || function (id) { root.clearTimeout(id); };
    var names = deps.names || dagiNames();
    var mine = ++mountGen;
    var live = function () { return mine === mountGen && el.isConnected !== false && (!current || current()); };
    var st = { view: parseView(hashParams(getHash)), data: null, gen: 0, ui: null, rafPending: false,
      areas: null, areasGen: 0, namesGen: 0, areaKey: '', area: null, areaScope: '', selectKey: '',
      shareMonth: '', shareCopied: false, shareTimer: null };

    function writeUrl() {
      if (!urlState || !live()) return;
      try {
        var nh = urlState.updateHashParams(viewParams(st.view), getHash());
        if (nh !== getHash()) setHash(nh);
      } catch (e) { /* URL sync is best effort */ }
    }

    // ── shell ──
    var ui = {};
    var wrap = h('div', 'growth-an');
    wrap.setAttribute('data-growth-tab', '1');
    wrap.appendChild(h('p', 'growth-an-intro', 'How the network grows: the nodes heard each day, and the nodes heard for the first time each month.'));
    var notice = h('p', 'growth-an-scope-notice', 'This tab is network-wide: the Region, Area and Danish area filters and the time window above do not apply here. Pick the range below.');
    notice.setAttribute('role', 'note');
    wrap.appendChild(notice);

    ui.scopeRow = h('div', 'growth-an-scope');
    ui.scopeText = h('span', 'growth-an-scope-text');
    ui.scopeRow.appendChild(ui.scopeText);
    ui.scopeClear = h('button', 'growth-an-btn growth-an-scope-clear', 'Whole network');
    ui.scopeClear.type = 'button';
    ui.scopeClear.addEventListener('click', function () { st.view.scope = 'all'; writeUrl(); load(); });
    ui.scopeRow.appendChild(ui.scopeClear);
    wrap.appendChild(ui.scopeRow);

    var ctl = h('div', 'growth-an-controls');
    var ranges = h('div', 'growth-an-group');
    ranges.setAttribute('role', 'group');
    ranges.setAttribute('aria-label', 'Range');
    ui.rangeBtns = RANGES.map(function (r) {
      var b = h('button', 'growth-an-btn growth-an-range-btn', r.label);
      b.type = 'button';
      b.setAttribute('data-range', r.key);
      b.addEventListener('click', function () { st.view.range = r.key; writeUrl(); draw(); });
      ranges.appendChild(b);
      return b;
    });
    ctl.appendChild(ranges);
    var roles = h('div', 'growth-an-group');
    roles.setAttribute('role', 'group');
    roles.setAttribute('aria-label', 'Roles');
    ui.roleBtns = ROLES.map(function (r) {
      var b = h('button', 'growth-an-btn growth-an-role-btn');
      b.type = 'button';
      b.setAttribute('data-role', r);
      b.appendChild(h('span', 'growth-an-swatch growth-an-swatch--' + r));
      b.appendChild(h('span', null, ROLE_LABEL[r][2]));
      b.addEventListener('click', function () {
        var on = st.view.roles.indexOf(r) >= 0;
        if (on && st.view.roles.length === 1) return; // the last shown role stays
        st.view.roles = on ? st.view.roles.filter(function (x) { return x !== r; })
          : ROLES.filter(function (x) { return x === r || st.view.roles.indexOf(x) >= 0; });
        writeUrl();
        draw();
      });
      roles.appendChild(b);
      return b;
    });
    ctl.appendChild(roles);
    ui.foreign = h('button', 'growth-an-btn growth-an-foreign', 'Include foreign nodes');
    ui.foreign.type = 'button';
    ui.foreign.addEventListener('click', function () { st.view.foreign = !st.view.foreign; writeUrl(); draw(); });
    ctl.appendChild(ui.foreign);
    wrap.appendChild(ctl);

    ui.status = h('div', 'growth-an-status');
    ui.status.setAttribute('role', 'status');
    wrap.appendChild(ui.status);

    var sd = h('section', 'growth-an-section growth-an-days-sec');
    sd.appendChild(h('h3', 'growth-an-h', 'Active nodes per day'));
    ui.dayHistory = h('p', 'growth-an-history');
    sd.appendChild(ui.dayHistory);
    ui.dayBox = h('div', 'growth-an-chart');
    sd.appendChild(ui.dayBox);
    ui.dayReadout = h('p', 'growth-an-readout');
    ui.dayReadout.setAttribute('aria-live', 'polite');
    sd.appendChild(ui.dayReadout);
    ui.dayLegend = h('p', 'growth-an-legend');
    sd.appendChild(ui.dayLegend);
    wrap.appendChild(sd);

    var sm = h('section', 'growth-an-section growth-an-months-sec');
    var mh = h('h3', 'growth-an-h', 'New nodes per month');
    mh.appendChild(h('span', 'growth-an-sub', ' — first heard by MeshView'));
    sm.appendChild(mh);
    ui.monthHistory = h('p', 'growth-an-history');
    sm.appendChild(ui.monthHistory);
    ui.monthBox = h('div', 'growth-an-chart');
    sm.appendChild(ui.monthBox);
    ui.monthReadout = h('p', 'growth-an-readout');
    ui.monthReadout.setAttribute('aria-live', 'polite');
    sm.appendChild(ui.monthReadout);
    ui.monthLegend = h('p', 'growth-an-legend');
    sm.appendChild(ui.monthLegend);
    // #1038 M4: Share hands out the readout's month as a card link.
    ui.share = h('button', 'growth-an-btn growth-an-share');
    ui.share.type = 'button';
    ui.share.hidden = true;
    ui.share.setAttribute('aria-live', 'polite');
    ui.share.addEventListener('click', shareMonth);
    var shareRow = h('div', 'growth-an-share-row');
    shareRow.appendChild(ui.share);
    // #1038 M6: the timelapse GIF of the charts' scope, a download link.
    ui.timelapse = h('a', 'growth-an-btn growth-an-timelapse', 'Download timelapse');
    ui.timelapse.setAttribute('download', '');
    ui.timelapse.hidden = true;
    shareRow.appendChild(ui.timelapse);
    sm.appendChild(shareRow);
    // #1460: why the GIF is off (only observers chosen), visible on touch.
    ui.timelapseNote = h('p', 'growth-an-legend growth-an-timelapse-note');
    ui.timelapseNote.setAttribute('id', 'growthTimelapseNote');
    ui.timelapseNote.hidden = true;
    sm.appendChild(ui.timelapseNote);
    wrap.appendChild(sm);

    // ── per area (#1038 M3) ──
    var sa = h('section', 'growth-an-section growth-an-areas-sec');
    var ah = h('h3', 'growth-an-h', 'New repeaters per area');
    ah.appendChild(h('span', 'growth-an-sub', ' — first heard by MeshView'));
    sa.appendChild(ah);
    var actl = h('div', 'growth-an-area-controls');
    var albl = h('label', 'growth-an-area-label', 'Areas');
    albl.setAttribute('for', 'growthAreaSelect');
    actl.appendChild(albl);
    ui.areaSelect = h('select', 'growth-an-area-select');
    ui.areaSelect.id = 'growthAreaSelect';
    ui.areaSelect.addEventListener('change', function () {
      if (!AREAS_RE.test(str(ui.areaSelect.value))) return;
      st.view.areas = ui.areaSelect.value;
      writeUrl();
      drawAreas();
      revealArea();
    });
    actl.appendChild(ui.areaSelect);
    ui.areaScope = h('button', 'growth-an-btn growth-an-area-scope');
    ui.areaScope.type = 'button';
    ui.areaScope.hidden = true;
    ui.areaScope.addEventListener('click', function () {
      var m = AREAS_RE.exec(st.view.areas);
      if (!m || !m[2]) return;
      st.view.scope = m[1] + ':' + m[2];
      writeUrl();
      load();
    });
    actl.appendChild(ui.areaScope);
    sa.appendChild(actl);
    ui.areaStatus = h('div', 'growth-an-status growth-an-area-status');
    ui.areaStatus.setAttribute('role', 'status');
    sa.appendChild(ui.areaStatus);
    ui.areaSentence = h('p', 'growth-an-readout growth-an-area-sentence');
    ui.areaSentence.setAttribute('aria-live', 'polite');
    sa.appendChild(ui.areaSentence);
    ui.areaHistory = h('p', 'growth-an-history');
    sa.appendChild(ui.areaHistory);
    ui.areaWrap = h('div', 'growth-an-table-wrap');
    ui.areaWrap.setAttribute('role', 'region');
    ui.areaWrap.setAttribute('aria-label', 'New repeaters per area and month');
    ui.areaWrap.tabIndex = 0;
    sa.appendChild(ui.areaWrap);
    ui.areaNote = h('p', 'growth-an-legend growth-an-area-note');
    sa.appendChild(ui.areaNote);
    ui.areaCredit = h('div', 'growth-an-area-credit');
    sa.appendChild(ui.areaCredit);
    wrap.appendChild(sa);

    var notes = h('section', 'growth-an-section growth-an-notes');
    notes.appendChild(h('p', 'growth-an-note', 'More observers also mean more nodes heard: a rise can be new coverage, not only new nodes. "First heard" is when MeshView first heard a node, not when it was installed.'));
    notes.appendChild(h('p', 'growth-an-note', 'Companions are only heard near an observer, so their curve also follows observer coverage.'));
    ui.backfillNote = h('p', 'growth-an-note');
    ui.backfillNote.hidden = true;
    notes.appendChild(ui.backfillNote);
    wrap.appendChild(notes);
    st.ui = ui;

    el.textContent = '';
    el.appendChild(wrap);
    writeUrl();

    // The Share button (#1038 M4): the month in the monthly readout, as
    // GrowthShare's link (a /p?growth= card link when the server offers
    // one), shared or copied by shareOrCopy; "Link copied" for a moment.
    // The whole network only until #1038 M3 adds the area selector.
    function shareLabel() { return 'Share ' + fmtMonth(st.shareMonth); }
    function setShareMonth(month) {
      st.shareMonth = month;
      ui.share.hidden = !month || st.view.scope !== 'all';
      if (!st.shareCopied) ui.share.textContent = shareLabel();
      // A tooltip, not aria-label: the button's text is its name, so
      // "Link copied" is announced too (aria-live on the button).
      ui.share.title = month ? 'Share a card of ' + fmtMonth(month) + ', the whole network' : '';
    }
    function shareMonth() {
      if (!st.shareMonth || !live()) return;
      var link = shareURL(st.shareMonth, st.view.scope);
      shareOrCopy(link, 'Network growth, ' + fmtMonth(st.shareMonth), function () {
        if (!live()) return;
        st.shareCopied = true;
        ui.share.textContent = 'Link copied';
        cancel(st.shareTimer);
        st.shareTimer = later(function () {
          st.shareCopied = false;
          if (live()) ui.share.textContent = shareLabel();
        }, SHARE_FEEDBACK_MS);
      });
    }

    function syncControls() {
      var v = st.view;
      ui.rangeBtns.forEach(function (b) {
        var on = b.getAttribute('data-range') === v.range;
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
        b.classList.toggle('active', on);
      });
      ui.roleBtns.forEach(function (b) {
        var on = v.roles.indexOf(b.getAttribute('data-role')) >= 0;
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
        b.classList.toggle('active', on);
      });
      ui.foreign.setAttribute('aria-pressed', v.foreign ? 'true' : 'false');
      ui.foreign.classList.toggle('active', v.foreign);
      ui.scopeText.textContent = 'Scope: ' + scopeLabel(v.scope, names.label);
      ui.scopeRow.hidden = v.scope === 'all';
      syncAreaScope();
      syncTimelapse();
    }

    // syncTimelapse (#1460): Download timelapse follows the scope, the
    // node types, the range and the foreign toggle (timelapseSel); hidden
    // while the server does not offer the GIF (share.growth), off with its
    // reason shown when no node type is chosen (GrowthShare.showTimelapse).
    function syncTimelapse() {
      var gs = growthShare();
      if (!gs) { ui.timelapse.hidden = ui.timelapseNote.hidden = true; return; }
      gs.showTimelapse(ui.timelapse, ui.timelapseNote, gs.timelapseLink(timelapseSel(st.view, names.label)));
    }

    // syncAreaScope: "Show the charts for X" only while the charts show
    // something else. It follows the scope at once (in load(), before the
    // answer), so a used button never stays up while the charts load.
    function syncAreaScope() {
      ui.areaScope.hidden = !st.areaScope || st.areaScope === st.view.scope;
    }

    function chartWidth(box) {
      var w = Math.round(num(box.clientWidth));
      return w > 0 ? Math.max(260, w) : 960;
    }
    function narrow() { return deps.narrow != null ? deps.narrow : media(NARROW_QUERY); }
    function chartHeight() { return narrow() ? 200 : 240; }

    // Nearby events share a tap target; each date keeps its own line at the
    // chart's exact calendar coordinate. The same list supplies desktop
    // details and the always-visible, touch-friendly phone links.
    function drawEvents(box, svg, w, hgt, position) {
      var dates = new Map(), groups = [];
      list(win.MC_GROWTH_EVENTS).forEach(function (event) {
        var date = obj(event).date;
        if (!isFinite(dayMs(date)) || !str(event.label)) return;
        var px = position(date);
        if (!isFinite(px)) return;
        if (!dates.has(date)) dates.set(date, { x: px, events: [] });
        dates.get(date).events.push(event);
      });
      if (!dates.size) return;
      // The markers get a lane above the plot, so none covers a day or
      // month the pointer could pick (#1417).
      box.classList.add('growth-an-chart-events');
      var entries = h('div', 'growth-an-event-groups');
      entries.setAttribute('role', 'group');
      entries.setAttribute('aria-label', 'Media milestones');
      function select(group) {
        groups.forEach(function (g) {
          g.rows.forEach(function (row) { row.classList.toggle('growth-an-event-selected', g === group); });
        });
      }
      Array.from(dates.values()).sort(function (a, b) { return a.x - b.x; }).forEach(function (point) {
        var line = svgEl(doc, 'line', { x1: point.x, x2: point.x, y1: PAD.t, y2: hgt - PAD.b,
          'class': 'growth-an-event-line' });
        svg.appendChild(line);
        var center = Math.max(22, Math.min(w - 22, point.x));
        var group = groups[groups.length - 1];
        if (!group || center - group.center >= 44) {
          var button = h('button', 'growth-an-event-button');
          button.type = 'button';
          button.style.left = (center / w * 100) + '%';
          var articles = h('ul', 'growth-an-events');
          group = { center: center, rows: [], labels: [], button: button, articles: articles };
          groups.push(group);
          ['click', 'focus', 'pointerenter'].forEach(function (type) {
            button.addEventListener(type, function () { select(group); });
          });
          // Keep the marker immediately before its links in native tab order.
          entries.appendChild(button);
          entries.appendChild(articles);
        }
        line.addEventListener('pointerenter', function () { select(group); });
        point.events.forEach(function (event) {
          var row = h('li', '', fmtDay(event.date) + ' · ');
          var article;
          try {
            var url = new URL(event.url);
            if (url.protocol === 'https:' && !url.username && !url.password) {
              article = h('a', '', event.label);
              article.setAttribute('href', url.href);
              article.addEventListener('focus', function () { select(group); });
              article.setAttribute('target', '_blank');
              article.setAttribute('rel', 'noopener noreferrer');
            }
          } catch (_) { /* an event can have no link */ }
          row.appendChild(article || h('span', '', event.label));
          group.articles.appendChild(row);
          group.rows.push(row);
          group.labels.push(fmtDay(event.date) + ' · ' + event.label);
        });
        group.button.setAttribute('aria-label', group.labels.join('; '));
      });
      box.appendChild(entries);
    }

    function drawDays() {
      var m = dailyModel(st.data, st.view);
      ui.dayBox.textContent = '';
      ui.dayBox.classList.remove('growth-an-chart-events');
      ui.dayReadout.textContent = '';
      ui.dayLegend.textContent = '';
      ui.backfillNote.hidden = true;
      if (m.state === 'unavailable') {
        ui.dayHistory.textContent = 'This server does not record the daily snapshot yet, so there is no daily history.';
        return;
      }
      if (m.state === 'empty') {
        ui.dayHistory.textContent = 'No daily snapshot yet. The ingestor writes one after each UTC day closes, and the history starts there.';
        return;
      }
      var stale = staleText(m, now());
      ui.dayHistory.textContent = historyText(m) + (stale ? ' ' + stale : '');
      var w = chartWidth(ui.dayBox), hgt = chartHeight();
      var svg = svgEl(doc, 'svg', { viewBox: '0 0 ' + w + ' ' + hgt, width: '100%', height: hgt, 'class': 'growth-an-svg growth-an-svg-days', role: 'img',
        'aria-label': 'Active nodes per day, ' + historyText(m) });
      var y = chartFrame(doc, svg, w, hgt, m.max);
      var plotW = w - PAD.l - PAD.r;
      var x = function (i) { return m.span > 1 ? PAD.l + i / (m.span - 1) * plotW : PAD.l + plotW / 2; };
      dayTickLabels(m.from, m.span, plotW).forEach(function (t) { xLabel(doc, svg, x(t.i), hgt, t.text, t.anchor); });
      m.series.forEach(function (s) {
        var d = segments(s.points).map(function (seg) {
          var p = 'M' + x(seg[0].x).toFixed(1) + ' ' + y(seg[0].v).toFixed(1);
          if (seg.length === 1) return p + 'h0.01';
          for (var i = 1; i < seg.length; i++) p += 'L' + x(seg[i].x).toFixed(1) + ' ' + y(seg[i].v).toFixed(1);
          return p;
        }).join('');
        if (!d) return;
        svg.appendChild(svgEl(doc, 'path', { d: d, 'class': 'growth-an-line growth-an-line--' + s.role + (s.foreign ? ' growth-an-line-foreign' : '') }));
      });
      var cursor = svgEl(doc, 'line', { x1: 0, x2: 0, y1: PAD.t, y2: hgt - PAD.b, 'class': 'growth-an-cursor' });
      svg.appendChild(cursor);
      function show(i) {
        ui.dayReadout.textContent = dayReadout(m, i);
        cursor.setAttribute('x1', x(i).toFixed(1));
        cursor.setAttribute('x2', x(i).toFixed(1));
      }
      var pick = function (ev) { var i = pointerIndex(svg, ev, w, m.span, false); if (i >= 0) show(i); };
      svg.addEventListener('pointerdown', pick);
      svg.addEventListener('pointermove', pick);
      // A click listener makes the chart a tap target of its own: a finger
      // near a milestone marker then picks here, not the marker (#1417).
      svg.addEventListener('click', pick);
      ui.dayBox.appendChild(svg);
      drawEvents(ui.dayBox, svg, w, hgt, function (date) {
        return date < m.from || date > m.last ? NaN : x((dayMs(date) - dayMs(m.from)) / DAY_MS);
      });
      show(m.span - 1);
      ui.dayLegend.textContent = m.foreign ? 'Solid lines: nodes in Denmark. Dashed lines: foreign nodes.'
        : 'Nodes in Denmark only; foreign nodes are hidden.';
      if (m.backfilled) {
        ui.backfillNote.textContent = plural(m.backfilled, 'day in this range was', 'days in this range were') + ' rebuilt later from the stored packets, not recorded on the day itself.';
        ui.backfillNote.hidden = false;
      }
    }

    function drawMonths() {
      var m = monthlyModel(st.data, st.view, now());
      ui.monthBox.textContent = '';
      ui.monthBox.classList.remove('growth-an-chart-events');
      ui.monthReadout.textContent = '';
      ui.monthLegend.textContent = '';
      setShareMonth('');
      if (m.state === 'noroles') { ui.monthHistory.textContent = 'Observers have no first-heard count. Pick a node role to see new nodes per month.'; return; }
      if (m.state === 'empty') { ui.monthHistory.textContent = 'No node was first heard in this range.'; return; }
      ui.monthHistory.textContent = m.short ? 'First-heard counts start ' + fmtMonth(m.first) + '.' : '';
      var w = chartWidth(ui.monthBox), hgt = chartHeight();
      var svg = svgEl(doc, 'svg', { viewBox: '0 0 ' + w + ' ' + hgt, width: '100%', height: hgt, 'class': 'growth-an-svg growth-an-svg-months', role: 'img',
        'aria-label': 'New nodes per month, first heard by MeshView, ' + fmtMonth(m.bars[0].month) + ' to ' + fmtMonth(m.bars[m.bars.length - 1].month) });
      var y = chartFrame(doc, svg, w, hgt, m.max);
      var n = m.bars.length;
      var plotW = w - PAD.l - PAD.r;
      var gw = plotW / n;
      var bw = Math.max(1, Math.min(18, gw * 0.8 / m.roles.length));
      var every = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(plotW / 52))));
      var cursor = svgEl(doc, 'rect', { x: 0, y: PAD.t, width: gw, height: hgt - PAD.t - PAD.b, 'class': 'growth-an-band' });
      svg.appendChild(cursor);
      m.bars.forEach(function (b, i) {
        var gx = PAD.l + i * gw + (gw - bw * m.roles.length) / 2;
        b.roles.forEach(function (r, j) {
          var bx = (gx + j * bw).toFixed(1);
          var yd = y(r.domestic), yf = y(r.domestic + r.foreign);
          svg.appendChild(svgEl(doc, 'rect', { x: bx, y: yd.toFixed(1), width: Math.max(1, bw - 1).toFixed(1), height: (y(0) - yd).toFixed(1),
            'class': 'growth-an-bar growth-an-bar--' + r.role }));
          if (m.foreign && r.foreign) {
            svg.appendChild(svgEl(doc, 'rect', { x: bx, y: yf.toFixed(1), width: Math.max(1, bw - 1).toFixed(1), height: (yd - yf).toFixed(1),
              'class': 'growth-an-bar growth-an-bar-foreign growth-an-bar--' + r.role }));
          }
        });
        if (i % every === 0 || i === n - 1 && n <= 3) {
          xLabel(doc, svg, PAD.l + (i + 0.5) * gw, hgt, fmtMonthShort(b.month) + (b.partial ? '*' : ''), 'middle');
        }
      });
      function show(i) {
        ui.monthReadout.textContent = monthReadout(m, i);
        cursor.setAttribute('x', (PAD.l + i * gw).toFixed(1));
        setShareMonth(m.bars[i].month);
      }
      var pick = function (ev) { var i = pointerIndex(svg, ev, w, n, true); if (i >= 0) show(i); };
      svg.addEventListener('pointerdown', pick);
      svg.addEventListener('pointermove', pick);
      // A click listener makes the chart a tap target of its own: a finger
      // near a milestone marker then picks here, not the marker (#1417).
      svg.addEventListener('click', pick);
      ui.monthBox.appendChild(svg);
      var slots = new Map(m.bars.map(function (bar, i) { return [bar.month, i]; }));
      var today = dayKey(now());
      drawEvents(ui.monthBox, svg, w, hgt, function (date) {
        var month = date.slice(0, 7);
        if (date > today || !slots.has(month)) return NaN;
        var days = new Date(Date.UTC(+date.slice(0, 4), +date.slice(5, 7), 0)).getUTCDate();
        return PAD.l + (slots.get(month) + (+date.slice(8) - 0.5) / days) * gw;
      });
      show(n - 1);
      var legend = m.foreign ? 'Solid: nodes in Denmark. Faded on top: foreign nodes.'
        : 'Nodes in Denmark only' + (m.hiddenForeign ? '; ' + plural(m.hiddenForeign, 'foreign node', 'foreign nodes') + ' in this range are hidden.' : '.');
      if (m.bars[n - 1].partial) legend += ' * this month so far.';
      ui.monthLegend.textContent = legend;
    }

    // fillAreaSelect: the level choices and every area of the answer by
    // name, built again only for a new answer or the names; the view's
    // value selected.
    function fillAreaSelect() {
      var sel = ui.areaSelect, r = obj(st.areas);
      var key = st.areasGen + '|' + st.namesGen;
      if (key === st.selectKey) { sel.value = st.view.areas; return; }
      st.selectKey = key;
      sel.textContent = '';
      var opt = function (parent, value, text) {
        var o = h('option', null, text);
        o.value = value;
        parent.appendChild(o);
      };
      opt(sel, 'region', 'All regions');
      opt(sel, 'area', 'All kommuner');
      [['region', r.regions, 'Regions'], ['area', r.areas, 'Kommuner']].forEach(function (g) {
        var grp = h('optgroup');
        grp.setAttribute('label', g[2]);
        list(g[1]).filter(function (a) { return typeof obj(a).code === 'string'; })
          .map(function (a) { return { code: a.code, name: areaName(g[0], a.code, names.label) }; })
          .sort(function (a, b) { return byName(a.name, b.name); }) // on a level or names change only
          .forEach(function (a) { opt(grp, g[0] + ':' + a.code, a.name); });
        sel.appendChild(grp);
      });
      sel.value = st.view.areas;
    }

    // areaTable builds the table of model m: one row per area, one column
    // per month and the total.
    function areaTable(m) {
      var t = h('table', 'growth-an-area-table');
      var cap = h('caption', 'sr-only', 'New repeaters per ' + (m.level === 'region' ? 'region' : 'kommune') + ' and month, most growth first');
      t.appendChild(cap);
      var hr = h('tr');
      var corner = h('th', 'growth-an-area-name', m.level === 'region' ? 'Region' : 'Kommune');
      corner.setAttribute('scope', 'col');
      hr.appendChild(corner);
      m.months.forEach(function (mo) {
        var th = h('th', 'growth-an-area-month', fmtMonthShort(mo.month) + (mo.partial ? '*' : ''));
        th.setAttribute('scope', 'col');
        th.title = fmtMonth(mo.month) + (mo.partial ? ' (so far)' : '');
        hr.appendChild(th);
      });
      var tot = h('th', 'growth-an-area-total', 'Total');
      tot.setAttribute('scope', 'col');
      hr.appendChild(tot);
      var head = h('thead');
      head.appendChild(hr);
      t.appendChild(head);
      var body = h('tbody');
      ui.areaRows = {};
      m.rows.forEach(function (r) {
        var tr = h('tr', 'growth-an-area-row');
        tr.setAttribute('data-code', r.code);
        var th = h('th', 'growth-an-area-name', r.name);
        th.setAttribute('scope', 'row');
        tr.appendChild(th);
        r.counts.forEach(function (n) { tr.appendChild(h('td', n ? 'growth-an-area-n' : 'growth-an-area-n growth-an-area-zero', String(n))); });
        tr.appendChild(h('td', 'growth-an-area-total', String(r.total)));
        body.appendChild(tr);
        ui.areaRows[r.code] = tr;
      });
      t.appendChild(body);
      return t;
    }

    // areaSelection moves the highlight, the sentence and "Show the charts"
    // to the view's area: no rebuild.
    function areaSelection(m) {
      var prev = ui.areaSel;
      if (prev) { prev.classList.remove('growth-an-area-row--sel'); prev.removeAttribute('aria-current'); }
      var tr = m.selected ? ui.areaRows[m.selected] : null;
      if (tr) { tr.classList.add('growth-an-area-row--sel'); tr.setAttribute('aria-current', 'true'); }
      ui.areaSel = tr;
      ui.areaSentence.textContent = areaSentence(m);
      var scope = m.selected ? m.level + ':' + m.selected : '';
      st.areaScope = scope;
      syncAreaScope();
      if (scope) {
        var row = ui.areaRows[m.selected];
        ui.areaScope.textContent = 'Show the charts for ' + (row ? row.firstChild.textContent : m.selected);
      }
    }

    // drawAreas: the model and the table again when the level, the range,
    // foreign, the answer or the names changed; a pick within a level only
    // moves the selection (areaPick, O(rows)).
    function drawAreas() {
      if (!st.areas) return;
      var lv = AREAS_RE.exec(st.view.areas);
      // The day: the range's first month moves with it, not only the current one.
      var key = [lv ? lv[1] : '', st.view.range, st.view.foreign, st.areasGen, st.namesGen, dayKey(now())].join('|');
      var fresh = key !== st.areaKey || !st.area;
      var m = fresh ? areaModel(st.areas, st.view, now(), names.label) : areaPick(st.area, st.view.areas);
      if (m.unknown) {
        st.view.areas = m.level; // an unknown area: its level, and out of the URL
        writeUrl();
      }
      ui.areaSelect.hidden = m.state !== 'ok';
      if (m.state !== 'ok') {
        ui.areaWrap.textContent = ''; ui.areaSentence.textContent = ''; ui.areaNote.textContent = '';
        ui.areaHistory.textContent = 'This server has no Danish areas (DAGI is off), so there is no per-area table.';
        st.areaScope = '';
        syncAreaScope();
        st.areaKey = '';
        st.area = null;
        return;
      }
      if (fresh) {
        st.areaKey = key;
        st.area = m;
        fillAreaSelect();
        ui.areaSel = null;
        ui.areaWrap.textContent = '';
        ui.areaWrap.appendChild(areaTable(m));
        ui.areaHistory.textContent = m.empty ? 'No repeater was first heard in an area yet.'
          : m.short ? 'First-heard counts start ' + fmtMonth(m.first) + '.' : '';
        var note = 'Sorted by the most new repeaters in the range.';
        if (m.unplaced) note += ' ' + plural(m.unplaced, 'repeater', 'repeaters') + ' first heard in this range ' + (m.unplaced === 1 ? 'is' : 'are') + ' in no kommune (no usable position' + (st.view.foreign ? ', or abroad' : '') + '), so the areas add up to less than the whole network.';
        if (m.months[m.months.length - 1].partial) note += ' * this month so far.';
        ui.areaNote.textContent = note;
        ui.areaCredit.textContent = '';
        var credit = names.credit && names.credit();
        if (credit) ui.areaCredit.appendChild(credit);
      } else {
        ui.areaSelect.value = st.view.areas;
      }
      areaSelection(m);
    }

    // revealArea: on a phone the picked area's row can be far below the
    // fold (99 kommuner); a pick scrolls the page just far enough to show it
    // clear of the top bar and the bottom nav (the name cell's scroll
    // margins in style.css). Measured, not scrollIntoView: Chromium kept
    // the margin for a row mid-table but not near the table's end (it sits
    // in its own sideways scroll box), so the last rows landed under the
    // bottom nav. Only a pick: a load or a deep link leaves the page.
    function revealArea() {
      var tr = ui.areaSel;
      if (!tr || !narrow() || typeof win.scrollBy !== 'function') return;
      var cell = tr.firstChild || tr;
      if (typeof cell.getBoundingClientRect !== 'function') return;
      var r = cell.getBoundingClientRect();
      var cs = typeof win.getComputedStyle === 'function' ? win.getComputedStyle(cell) : null;
      var top = cs ? num(parseFloat(cs.scrollMarginTop)) : 0;
      var bottom = cs ? num(parseFloat(cs.scrollMarginBottom)) : 0;
      var vh = num(win.innerHeight);
      if (!vh) return;
      var dy = r.top < top ? r.top - top : r.bottom > vh - bottom ? r.bottom - (vh - bottom) : 0;
      if (dy) win.scrollBy(0, Math.round(dy));
    }

    function draw() {
      syncControls();
      drawAreas();
      if (!st.data) return;
      drawDays();
      drawMonths();
    }

    // Resize: one redraw per frame while the tab is shown; the listener
    // goes once the tab is left or mounted again.
    function onResize() {
      if (!live()) {
        if (win.removeEventListener) win.removeEventListener('resize', onResize);
        if (lastResize && lastResize.fn === onResize) lastResize = null;
        return;
      }
      if (st.rafPending) return;
      st.rafPending = true;
      raf(function () { st.rafPending = false; if (live() && st.data) draw(); });
    }
    if (lastResize && lastResize.win.removeEventListener) lastResize.win.removeEventListener('resize', lastResize.fn);
    lastResize = null;
    if (win.addEventListener) { win.addEventListener('resize', onResize); lastResize = { win: win, fn: onResize }; }

    function showError(e) {
      st.data = null;
      ui.dayBox.textContent = ''; ui.monthBox.textContent = '';
      ui.dayBox.classList.remove('growth-an-chart-events'); ui.monthBox.classList.remove('growth-an-chart-events');
      ui.dayHistory.textContent = ''; ui.monthHistory.textContent = '';
      ui.dayReadout.textContent = ''; ui.monthReadout.textContent = '';
      ui.dayLegend.textContent = ''; ui.monthLegend.textContent = '';
      setShareMonth('');
      ui.status.textContent = '';
      ui.status.appendChild(h('span', 'growth-an-error', 'Could not load the growth data' + (e && e.status === 400 ? ' for this scope.' : '.')));
      var retry = h('button', 'growth-an-btn growth-an-retry', 'Retry');
      retry.type = 'button';
      retry.addEventListener('click', function () { load(); });
      ui.status.appendChild(retry);
    }

    // ask is the tab's one way to the server (the app's api(), cached).
    function ask(path) {
      return Promise.resolve().then(function () { return fetchJSON(path, { ttl: CACHE_TTL_MS }); });
    }

    // loadAreas: every area's counts, once per visit (a pick asks nothing).
    function loadAreas() {
      var my = ++st.areasGen;
      ui.areaStatus.textContent = 'Loading…';
      return ask(areasPath()).then(function (d) {
        if (my !== st.areasGen || !live()) return;
        ui.areaStatus.textContent = '';
        st.areas = obj(d);
        drawAreas();
      }, function () {
        if (my !== st.areasGen || !live()) return;
        st.areas = null;
        ui.areaWrap.textContent = ''; ui.areaSentence.textContent = ''; ui.areaNote.textContent = ''; ui.areaHistory.textContent = '';
        ui.areaStatus.textContent = '';
        ui.areaStatus.appendChild(h('span', 'growth-an-error', 'Could not load the areas.'));
        var retry = h('button', 'growth-an-btn growth-an-area-retry', 'Retry');
        retry.type = 'button';
        retry.addEventListener('click', function () { loadAreas(); });
        ui.areaStatus.appendChild(retry);
      });
    }

    function load() {
      var my = ++st.gen;
      syncControls();
      wrap.setAttribute('aria-busy', 'true');
      ui.status.textContent = 'Loading…';
      return ask(requestPath(st.view.scope, now())).then(function (d) {
        if (my !== st.gen || !live()) return;
        wrap.removeAttribute('aria-busy');
        ui.status.textContent = '';
        st.data = obj(d);
        draw();
      }, function (e) {
        if (my !== st.gen || !live()) return;
        wrap.removeAttribute('aria-busy');
        showError(e);
      });
    }

    // The names come once per page session (DagiFilter's config); when they
    // are in, the table, the selector and the scope row are named again.
    Promise.resolve().then(names.ready).then(function () {
      if (!live()) return;
      st.namesGen++;
      syncControls();
      drawAreas();
    }, function () { /* no names: the codes stay */ });
    Promise.resolve(win.MeshConfigReady).then(function () {
      if (live() && st.data && list(win.MC_GROWTH_EVENTS).length) { drawDays(); drawMonths(); }
    });
    loadAreas();
    return load();
  }

  // dagiNames: the region and kommune names of the Danish area filter
  // (DagiFilter.labelFor, the Areas (DAGI) tab's rule), its config fetched
  // once per page session; without DagiFilter there are no names.
  function dagiNames() {
    var D = root.DagiFilter;
    if (!D || typeof D.labelFor !== 'function') return { ready: function () { return Promise.resolve(); }, label: function () { return ''; } };
    return {
      ready: function () { return D.enabled(); },
      label: function (level, code) { return D.labelFor(level === 'region' ? 'dkregion' : 'kommune', code); },
      credit: function () { return typeof D.creditElement === 'function' ? D.creditElement() : null; },
    };
  }

  root.AnalyticsGrowth = {
    ROLES: ROLES, NODE_ROLES: NODE_ROLES, RANGES: RANGES, DEFAULT_RANGE: DEFAULT_RANGE, FETCH_DAYS: FETCH_DAYS,
    URL_PARAMS: URL_PARAMS, SHARE_FEEDBACK_MS: SHARE_FEEDBACK_MS,
    parseView: parseView, viewParams: viewParams, requestPath: requestPath, scopeLabel: scopeLabel, timelapseSel: timelapseSel,
    areasPath: areasPath, areaModel: areaModel, areaPick: areaPick, areaSentence: areaSentence, areaName: areaName,
    dailyModel: dailyModel, segments: segments, monthlyModel: monthlyModel,
    fmtDay: fmtDay, fmtDayShort: fmtDayShort, fmtMonth: fmtMonth, fmtMonthShort: fmtMonthShort,
    historyText: historyText, staleText: staleText, dayReadout: dayReadout, monthReadout: monthReadout,
    PAD: PAD, niceTicks: niceTicks, xTicks: xTicks, dayTickLabels: dayTickLabels, tickTextWidth: tickTextWidth, TICK_GAP_PX: TICK_GAP_PX,
    render: render,
  };
})(typeof window !== 'undefined' ? window : this);
