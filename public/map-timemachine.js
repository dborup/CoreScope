/* === CoreScope — map-timemachine.js ===
 *
 * #1038 M5: the map time machine. Scrub or play through time and watch
 * where nodes appear: each node shows from the day MeshView first heard it
 * and fades when it went silent.
 *
 * Data: one GET /api/nodes/timeline when the mode first opens on a map
 * mount (cmd/server/node_timeline.go), columnar: per node its short key
 * (a unique prefix the node page resolves, #772), name, role, position,
 * the UTC day numbers f (first heard) and l (last heard), and x (1: the
 * position is outside Denmark). Nothing is requested per step.
 *
 * A step shows a period: a day, an ISO week (Monday to Sunday) or a
 * calendar month. A node's state in a period [lo, hi]:
 *   absent  f > hi (not heard yet), or silent for more than FADE_DAYS
 *   new     lo <= f <= hi (first heard in this period)
 *   active  f < lo and l >= lo (heard in or after this period)
 *   faded   l < lo and l >= lo - FADE_DAYS (gone silent)
 * The counter is "N active, M new this <period>" (active includes new).
 * Under it a legend: the roles in the data and the role filter, in their
 * colours, then "new" and "fading", each swatch drawn with the dots' own
 * markerStyle so it cannot differ from the map. (The static map legend's
 * makeRoleMarkerSVG draws role shapes, which these dots do not have.) On
 * a phone it is closed behind a Legend button in the header row, so the
 * panel is no taller until asked.
 *
 * Perf (AGENTS.md rule 0), at ~3K nodes:
 *   - buildIndex sorts the included node ids by f and by l once per filter
 *     change (role filter, foreign toggle): O(n log n), a user action.
 *   - countsAt is four binary searches: O(log n) per step.
 *   - diffStep visits only the nodes whose f or l lies between the old and
 *     the new period's bounds (four binary-searched ranges): O(log n + Δ),
 *     and every node visited changes state, so the marker operations per
 *     step are exactly Δ: an add, a remove or a restyle. Nothing is ever
 *     rebuilt or cleared.
 *   - Slider input and play ticks only record the wanted cursor; one
 *     requestAnimationFrame applies the newest. Play runs on that frame
 *     loop and stops by itself (a hidden tab runs no frames).
 *   - The markers are circle markers on one canvas renderer in their own
 *     pane, made the first time each node is shown and kept for reuse.
 *     Their size follows the zoom (markerRadius): 6-7 px dots at country
 *     zoom, up to the static map's 16 px; a zoom restyles the shown
 *     markers once (O(shown), one event per zoom).
 *   - The deep link is written at most once per LINK_WRITE_MS while
 *     playing (Safari refuses more than 100 replaceState calls in 30 s).
 *
 * Deep link: #/map?time=YYYY-MM[-DD]&speed=week&play=1&foreign=1. A month
 * (time=YYYY-MM) steps by month, a day (YYYY-MM-DD) by day; speed=week
 * steps by week. Foreign nodes are hidden unless foreign=1.
 *
 * Customizer later (AGENTS.md rule 8): FADE_DAYS, PLAY_MS and HOLD_MS.
 *
 * Every text node-controlled (names) is set with textContent; no
 * innerHTML. Colours come from the role colours (ROLE_COLORS, CSS
 * variables) and --text, resolved when drawn and again on a theme change.
 */
'use strict';

(function (root) {
  var DAY_MS = 86400000;
  var SPEEDS = ['day', 'week', 'month'];
  // How long a silent node stays on the map, faded, before it leaves.
  var FADE_DAYS = 30;
  // Milliseconds per play step, by speed.
  var PLAY_MS = { day: 150, week: 300, month: 700 };
  // While playing, a milestone stays in the header for this long in steps
  // (ceil(HOLD_MS / PLAY_MS): 14 days, 7 weeks or 3 months), so it can be
  // read; the steps keep their pace (#1417). When play reaches the last
  // step, the header keeps them for the same time.
  var HOLD_MS = 2000;
  var LINK_WRITE_MS = 1000;
  var ABSENT = 0, ACTIVE = 1, NEW = 2, FADED = 3;
  var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  var NOTE = 'First heard by MeshView: more observers also make nodes appear.';
  var SPEED_LABEL = { day: 'Day', week: 'Week', month: 'Month' };
  // #1460: the map roles the timelapse GIF's link reads (GrowthShare drops
  // observers, which are no node type in the GIF, and says so).
  var GIF_ROLES = ['repeater', 'companion', 'room', 'sensor', 'observer'];
  var LINK_KEYS = { time: 1, speed: 1, play: 1, foreign: 1 };
  // The legend: roles in the static map legend's order (roles.js
  // ROLE_LABELS); a role the data has beyond these follows, by name. Its
  // swatches are drawn at LEGEND_ZOOM's size (a 10 px dot, a 12 px new
  // one). Below LEGEND_NARROW (a phone) it is closed behind a button.
  var LEGEND_ORDER = ['repeater', 'companion', 'room', 'sensor', 'observer'];
  var LEGEND_ZOOM = 10;
  var LEGEND_NARROW = '(max-width: 640px)';
  // Space kept between a popup and the map edge or the panel, in px
  // (Leaflet's default autoPanPadding).
  var POPUP_PAD = 5;
  // #1471: the room the open panel takes from the bottom of its mount, a
  // CSS variable on the mount: on a phone style.css stops Map Controls
  // above it, so Map Controls no longer covers the panel's buttons.
  var ROOM_VAR = '--tm-panel-room';
  var legendSeq = 0;

  // ── Dates: UTC day numbers (days since 1970-01-01) ───────────────────

  function ymd(day) {
    var d = new Date(day * DAY_MS);
    return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() };
  }
  function dayOf(y, m, d) { return Math.floor(Date.UTC(y, m - 1, d) / DAY_MS); }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  // dayFromISO reads YYYY-MM-DD strictly: NaN for anything else or a date
  // that does not exist (2026-02-30).
  function dayFromISO(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s == null ? '' : s));
    if (!m) return NaN;
    var y = +m[1], mo = +m[2], d = +m[3];
    var day = dayOf(y, mo, d), back = ymd(day);
    return back.y === y && back.m === mo && back.d === d ? day : NaN;
  }
  function isoDay(day) { var t = ymd(day); return t.y + '-' + pad2(t.m) + '-' + pad2(t.d); }
  function isoMonth(day) { var t = ymd(day); return t.y + '-' + pad2(t.m); }
  function monthIndex(day) { var t = ymd(day); return t.y * 12 + t.m - 1; }
  function lastDayOfMonthIndex(mi) { return dayOf(Math.floor(mi / 12), mi % 12 + 2, 1) - 1; }
  function firstDayOfMonthIndex(mi) { return dayOf(Math.floor(mi / 12), mi % 12 + 1, 1); }
  // ISO weekday, 0 = Monday (1970-01-01 was a Thursday).
  function weekday(day) { return ((day + 3) % 7 + 7) % 7; }

  // normalizeCursor: the last day of the step that holds day.
  function normalizeCursor(day, speed) {
    if (speed === 'week') return day + 6 - weekday(day);
    if (speed === 'month') return lastDayOfMonthIndex(monthIndex(day));
    return day;
  }

  // periodFor: the days [lo, hi] the step ending at cursor covers.
  function periodFor(cursor, speed) {
    if (speed === 'week') return { lo: cursor - 6, hi: cursor };
    if (speed === 'month') return { lo: firstDayOfMonthIndex(monthIndex(cursor)), hi: cursor };
    return { lo: cursor, hi: cursor };
  }

  function stepCursor(cursor, speed, dir) {
    if (speed === 'week') return cursor + 7 * dir;
    if (speed === 'month') return lastDayOfMonthIndex(monthIndex(cursor) + dir);
    return cursor + dir;
  }

  // buildRange: every step from the one holding firstDay to the one
  // holding today; the slider's index runs 0..count-1.
  function buildRange(firstDay, today, speed) {
    if (!(firstDay <= today)) firstDay = today;
    var start = normalizeCursor(firstDay, speed), end = normalizeCursor(today, speed), count;
    if (speed === 'week') count = (end - start) / 7 + 1;
    else if (speed === 'month') count = monthIndex(end) - monthIndex(start) + 1;
    else count = end - start + 1;
    return { speed: speed, start: start, end: end, count: count, startMonth: monthIndex(start) };
  }
  function cursorAt(range, i) {
    i = Math.max(0, Math.min(range.count - 1, i | 0));
    if (range.speed === 'week') return range.start + 7 * i;
    if (range.speed === 'month') return lastDayOfMonthIndex(range.startMonth + i);
    return range.start + i;
  }
  function indexOf(range, day) {
    var c = normalizeCursor(Math.max(range.start, Math.min(range.end, day)), range.speed);
    if (range.speed === 'week') return (c - range.start) / 7;
    if (range.speed === 'month') return monthIndex(c) - range.startMonth;
    return c - range.start;
  }

  function shortDay(day) { var t = ymd(day); return t.d + ' ' + MONTHS[t.m - 1].slice(0, 3); }
  function labelFor(cursor, speed) {
    var t = ymd(cursor);
    if (speed === 'month') return MONTHS[t.m - 1] + ' ' + t.y;
    if (speed === 'day') return shortDay(cursor) + ' ' + t.y;
    var lo = ymd(cursor - 6);
    if (lo.y !== t.y) return shortDay(cursor - 6) + ' ' + lo.y + ' – ' + shortDay(cursor) + ' ' + t.y;
    if (lo.m !== t.m) return shortDay(cursor - 6) + ' – ' + shortDay(cursor) + ' ' + t.y;
    return lo.d + '–' + shortDay(cursor) + ' ' + t.y;
  }
  function fmtCount(n) { return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
  function counterText(c, speed) {
    return fmtCount(c.active) + ' active, ' + fmtCount(c.fresh) + ' new this ' + speed;
  }

  // ── Deep link ────────────────────────────────────────────────────────

  // parseLink(qs): the time machine's state from a hash query string, or
  // null when it has no valid time (the time machine is closed).
  function parseLink(qs) {
    var p = new URLSearchParams(String(qs || '').replace(/^\?/, ''));
    var time = p.get('time');
    if (!time) return null;
    var cursor, speed;
    if (/^\d{4}-\d{2}$/.test(time)) {
      cursor = dayFromISO(time + '-01');
      if (isFinite(cursor)) cursor = lastDayOfMonthIndex(monthIndex(cursor));
      speed = 'month';
    } else {
      cursor = dayFromISO(time);
      speed = 'day';
    }
    if (!isFinite(cursor)) return null;
    var s = p.get('speed');
    if (SPEEDS.indexOf(s) >= 0) speed = s;
    return { cursor: normalizeCursor(cursor, speed), speed: speed, play: p.get('play') === '1', foreign: p.get('foreign') === '1' };
  }

  // withLinkParams(hash, st): hash with the time machine's params set to
  // st (removed for null). Other params keep their place and spelling.
  function withLinkParams(hash, st) {
    var h = String(hash || '');
    var qi = h.indexOf('?');
    var route = qi >= 0 ? h.slice(0, qi) : h;
    var parts = qi >= 0 ? h.slice(qi + 1).split('&') : [];
    var keep = parts.filter(function (kv) {
      if (!kv) return false;
      var k = kv.split('=')[0];
      try { k = decodeURIComponent(k); } catch (_) { /* keep the raw key */ }
      return !LINK_KEYS[k];
    });
    if (st) {
      keep.push('time=' + (st.speed === 'month' ? isoMonth(st.cursor) : isoDay(st.cursor)));
      if (st.speed === 'week') keep.push('speed=week');
      if (st.play) keep.push('play=1');
      if (st.foreign) keep.push('foreign=1');
    }
    return route + (keep.length ? '?' + keep.join('&') : '');
  }

  // ── Data ─────────────────────────────────────────────────────────────

  // The map keys roles as roles.js does: a missing role is a companion.
  function roleKey(r) {
    r = String(r || '').toLowerCase();
    if (r === 'room_server') return 'room';
    if (r === '' || r === 'unknown') return 'companion';
    return r;
  }

  // decode: the columnar /api/nodes/timeline response as typed arrays. Only
  // the entries every column has are read; one without a string key, a
  // finite position or finite days is dropped; l is clamped to >= f.
  function decode(resp) {
    var cols = ['k', 'n', 'r', 'la', 'lo', 'f', 'l', 'x'], len = Infinity;
    for (var c = 0; c < cols.length; c++) {
      var col = resp && resp[cols[c]];
      len = Math.min(len, Array.isArray(col) ? col.length : 0);
    }
    var today = resp && isFinite(resp.today) ? Math.floor(resp.today) : Math.floor(Date.now() / DAY_MS);
    var ok = [];
    for (var j = 0; j < len; j++) {
      var la = resp.la[j], lo = resp.lo[j], f = resp.f[j], l = resp.l[j];
      if (typeof resp.k[j] === 'string' && resp.k[j] && typeof la === 'number' && typeof lo === 'number'
        && isFinite(la) && isFinite(lo) && isFinite(f) && isFinite(l)) ok.push(j);
    }
    var n = ok.length;
    var data = {
      n: n, today: today, minDay: today,
      key: new Array(n), name: new Array(n), role: new Array(n),
      lat: new Float64Array(n), lon: new Float64Array(n),
      first: new Int32Array(n), last: new Int32Array(n), foreign: new Uint8Array(n),
    };
    for (var i = 0; i < n; i++) {
      var s = ok[i];
      data.key[i] = resp.k[s];
      data.name[i] = typeof resp.n[s] === 'string' ? resp.n[s] : '';
      data.role[i] = roleKey(resp.r[s]);
      data.lat[i] = resp.la[s];
      data.lon[i] = resp.lo[s];
      data.first[i] = Math.floor(resp.f[s]);
      data.last[i] = Math.max(data.first[i], Math.floor(resp.l[s]));
      data.foreign[i] = resp.x[s] ? 1 : 0;
      if (data.first[i] < data.minDay) data.minDay = data.first[i];
    }
    return data;
  }

  // ── Marker size ──────────────────────────────────────────────────────
  // A dot is 2 * radius + its 1 px border wide: 7 px at zoom 7 (all of
  // Denmark on a laptop) and 6 px from zoom 6 out (Denmark on a phone), so
  // thousands of nodes stay apart. It grows by 2/3 px of radius per zoom
  // level, in half pixels, up to 15 px from zoom 13: the static map's node
  // icon (about 16 px: roles.js ROLE_STYLE radius 8, map.js
  // makeMarkerIcon). Customizer later (AGENTS.md rule 8): the sizes.
  var MARKER_ZOOM0 = 7, MARKER_R0 = 3, MARKER_RMIN = 2.5, MARKER_RMAX = 7, MARKER_GROWTH = 2 / 3;
  function markerRadius(zoom) {
    if (!isFinite(zoom)) zoom = MARKER_ZOOM0;
    var r = MARKER_R0 + (zoom - MARKER_ZOOM0) * MARKER_GROWTH;
    return Math.max(MARKER_RMIN, Math.min(MARKER_RMAX, Math.round(r * 2) / 2));
  }
  // markerStyle: the circle marker style of a node in state s at zoom.
  // colours: { text, stroke } (--text, --mc-marker-stroke-color). A half-
  // transparent 1 px border in the static map's marker stroke keeps
  // touching dots apart; a new node is 1 px larger with a 1 px ring in the
  // text colour, so a month with many new nodes does not turn a town dark.
  function markerStyle(s, fill, zoom, colours) {
    var r = markerRadius(zoom);
    if (s === NEW) return { radius: r + 1, color: colours.text, weight: 1, opacity: 0.75, fillColor: fill, fillOpacity: 1 };
    if (s === FADED) return { radius: r, color: fill, weight: 1, opacity: 0.3, fillColor: fill, fillOpacity: 0.2 };
    return { radius: r, color: colours.stroke, weight: 1, opacity: 0.5, fillColor: fill, fillOpacity: 0.85 };
  }

  // fadeLabel: the legend's words for FADED, as stateOf decides it: a node
  // fades from its first silent day and is gone once silent for more than
  // fade days.
  function fadeLabel(fade) { return 'Fading: silent, gone after ' + fade + ' days'; }

  // legendRoles: the roles of the legend, from the roles in the data
  // (repeats allowed) and the map's role filter.
  function legendRoles(present, enabled) {
    var seen = {}, extra = [];
    for (var i = 0; i < present.length; i++) {
      var r = present[i];
      if (seen[r]) continue;
      seen[r] = 1;
      if (LEGEND_ORDER.indexOf(r) < 0) extra.push(r);
    }
    return LEGEND_ORDER.filter(function (r) { return seen[r]; }).concat(extra.sort())
      .filter(function (r) { return !enabled || enabled(r); });
  }

  // ── Visible at time t ────────────────────────────────────────────────

  function stateOf(f, l, p, fade) {
    if (f > p.hi) return ABSENT;
    if (l >= p.lo) return f >= p.lo ? NEW : ACTIVE;
    if (l >= p.lo - fade) return FADED;
    return ABSENT;
  }

  function sortedBy(ids, vals) {
    var out = Int32Array.from(ids);
    out.sort(function (a, b) { return (vals[a] - vals[b]) || (a - b); });
    var v = new Int32Array(out.length);
    for (var i = 0; i < out.length; i++) v[i] = vals[out[i]];
    return { ids: out, vals: v };
  }

  // buildIndex: the included nodes sorted by first and by last heard.
  function buildIndex(data, include) {
    var ids = [];
    for (var i = 0; i < data.n; i++) if (include[i]) ids.push(i);
    var f = sortedBy(ids, data.first), l = sortedBy(ids, data.last);
    return { byFirst: f.ids, firstVals: f.vals, byLast: l.ids, lastVals: l.vals, size: ids.length };
  }

  // lowerBound: the first index whose value is >= x.
  function lowerBound(vals, x) {
    var lo = 0, hi = vals.length;
    while (lo < hi) {
      var mid = (lo + hi) >>> 1;
      if (vals[mid] < x) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  // countsAt: active (new included), new and faded at period p.
  function countsAt(index, p, fade) {
    var fHi = lowerBound(index.firstVals, p.hi + 1);
    var fLo = lowerBound(index.firstVals, p.lo);
    var lLo = lowerBound(index.lastVals, p.lo);
    var lFade = lowerBound(index.lastVals, p.lo - fade);
    return { active: fHi - lLo, fresh: fHi - fLo, faded: lLo - lFade };
  }

  // diffStep moves states from period p0 (null: nothing shown yet) to p1
  // and calls onChange(id, old, new) for each node whose state changed.
  // A state changes only when f or l crosses one of the bounds stateOf
  // compares with, so only the nodes whose f or l lies between the old and
  // the new bound are visited. Returns how many were visited.
  function diffStep(data, index, states, p0, p1, fade, onChange) {
    var examined = 0;
    function check(id) {
      examined++;
      var ns = stateOf(data.first[id], data.last[id], p1, fade), os = states[id];
      if (ns !== os) { states[id] = ns; onChange(id, os, ns); }
    }
    function visit(ids, vals, a, b) { // values in [a, b)
      if (a >= b) return;
      for (var i = lowerBound(vals, a), end = lowerBound(vals, b); i < end; i++) check(ids[i]);
    }
    if (!p0) {
      var lv = index.lastVals, bl = index.byLast;
      for (var i = lowerBound(lv, p1.lo - fade); i < bl.length; i++) {
        if (data.first[bl[i]] <= p1.hi) check(bl[i]);
      }
      return examined;
    }
    var loA = Math.min(p0.lo, p1.lo), loB = Math.max(p0.lo, p1.lo);
    visit(index.byFirst, index.firstVals, Math.min(p0.hi, p1.hi) + 1, Math.max(p0.hi, p1.hi) + 1);
    visit(index.byFirst, index.firstVals, loA, loB);
    visit(index.byLast, index.lastVals, loA, loB);
    visit(index.byLast, index.lastVals, loA - fade, loB - fade);
    return examined;
  }

  // diffAll applies a new include mask at period p: O(n), on a filter
  // change only; ops only for the nodes whose state changed.
  function diffAll(data, include, states, p, fade, onChange) {
    for (var i = 0; i < data.n; i++) {
      var ns = include[i] ? stateOf(data.first[i], data.last[i], p, fade) : ABSENT, os = states[i];
      if (ns !== os) { states[i] = ns; onChange(i, os, ns); }
    }
  }

  // ── The controller ───────────────────────────────────────────────────

  function el(doc, tag, cls, text) {
    var e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  // glyph is one of this file's constant icon ids (x, play, pause, clock).
  function icon(doc, glyph) {
    var svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'ph-icon');
    svg.setAttribute('aria-hidden', 'true');
    var use = doc.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '/icons/phosphor-sprite.svg#ph-' + glyph);
    svg.appendChild(use);
    return svg;
  }

  /* create(opts) puts the time machine on a map. opts:
   *   L, map, mount    Leaflet, the map, the element the panel goes in
   *   fetchData()      a Promise of the /api/nodes/timeline response
   *   roleEnabled(r)   the map's role filter
   *   roleColor(r)     the role's colour (ROLE_COLORS)
   *   roleLabel(r)     the role's legend label (ROLE_LABELS)
   *   writeLink(st)    the deep link changed (null: closed)
 *   timelapseLink(q) #1038 M6, #1460: the timelapse GIF's button for
 *                    {step: 'day' | 'week' | 'month', foreign, roles (the
 *                    map's ticked roles of GIF_ROLES), days (from the first
 *                    node the GIF shows, 0 until the history loads)}: null when not offered
 *                    (the Download timelapse link is hidden), else {href,
 *                    title, reason, hint}; href '' is off, with the reason
 *                    shown under the panel's header, as is a hint
   *   onOpen, onClose  the mode opened / closed (the map hides its markers)
   *   now, setTimeout, clearTimeout   injectable clock (tests) */
  function create(opts) {
    var L = opts.L, map = opts.map, doc = root.document;
    var raf = root.requestAnimationFrame ? root.requestAnimationFrame.bind(root) : function (f) { return setTimeout(f, 16); };
    var caf = root.cancelAnimationFrame ? root.cancelAnimationFrame.bind(root) : clearTimeout;
    var now = opts.now || function () { return Date.now(); };
    var setT = opts.setTimeout || function (f, ms) { return setTimeout(f, ms); };
    var clearT = opts.clearTimeout || function (id) { clearTimeout(id); };
    var touch = !!(root.matchMedia && root.matchMedia('(pointer: coarse)').matches);

    var dataPromise = null, data = null, include = null, index = null, states = null, markers = [];
    var range = null, period = null;
    var st = { cursor: 0, speed: 'month', play: false, foreign: false };
    var isOpen = false, generation = 0;
    var pendingCursor = null, frameId = null, lastTick = 0;
    var linkTimer = null, lastLinkWrite = -Infinity;
    // The step this run of play started from (Play, a jump or a new speed),
    // and the timer that ends the hold after play reached the last step.
    var playFrom = 0, endTimer = null;
    var group = null, renderer = null, panel = null, ui = {}, toggle = null, toggleBtn = null, unwatch = null;
    var roomObs = null;
    var colours = null, zoom = MARKER_ZOOM0;
    var roles = [], legendSig = '', legendOpen = false;
    var narrowMq = root.matchMedia ? root.matchMedia(LEGEND_NARROW) : null;
    var stats = { frames: 0, adds: 0, removes: 0, restyles: 0, examined: 0 };

    function cssVar(name) {
      try { return String(root.getComputedStyle(doc.documentElement).getPropertyValue(name) || '').trim(); } catch (_) { return ''; }
    }
    function readColours() {
      // Only theme variables: a missing one falls back to another, never
      // to a colour name.
      var text = cssVar('--text') || 'currentColor';
      colours = { text: text, muted: cssVar('--text-muted') || text,
        stroke: cssVar('--mc-marker-stroke-color') || cssVar('--card-bg') || text, role: {} };
    }
    function roleColour(r) {
      if (!(r in colours.role)) colours.role[r] = (opts.roleColor && opts.roleColor(r)) || colours.muted;
      return colours.role[r];
    }
    function styleFor(id, s) {
      return markerStyle(s, roleColour(data.role[id]), zoom, colours);
    }
    function marker(id) {
      var m = markers[id];
      if (!m) {
        m = L.circleMarker([data.lat[id], data.lon[id]], { renderer: renderer, interactive: true, bubblingMouseEvents: false });
        m.tmIdx = id;
        markers[id] = m;
      }
      return m;
    }
    function onChange(id, os, ns) {
      if (ns === ABSENT) { group.removeLayer(markers[id]); stats.removes++; return; }
      var m = marker(id);
      m.setStyle(styleFor(id, ns));
      if (os === ABSENT) { group.addLayer(m); stats.adds++; } else stats.restyles++;
    }

    // ── panel ──
    function buildPanel() {
      panel = el(doc, 'section', 'tm-panel');
      panel.setAttribute('role', 'region');
      panel.setAttribute('aria-label', 'Time machine');
      panel.setAttribute('data-testid', 'tm-panel');
      var head = el(doc, 'div', 'tm-head');
      head.appendChild(el(doc, 'h3', 'tm-title', 'Time machine'));
      var close = el(doc, 'button', 'tm-close');
      close.type = 'button';
      close.setAttribute('aria-label', 'Close the time machine');
      close.appendChild(icon(doc, 'x'));
      close.addEventListener('click', function () { closeMode(); });
      ui.legendBtn = el(doc, 'button', 'tm-legend-btn', 'Legend');
      ui.legendBtn.type = 'button';
      ui.legendBtn.setAttribute('data-testid', 'tm-legend-btn');
      ui.legendBtn.addEventListener('click', function () { legendOpen = !legendOpen; syncLegendOpen(); });
      head.appendChild(ui.legendBtn);
      // #1038 M6: the timelapse GIF of this step and foreign toggle, a
      // download link (an icon, so the panel is no taller).
      ui.gif = el(doc, 'a', 'tm-gif');
      ui.gif.setAttribute('download', '');
      ui.gif.setAttribute('aria-label', 'Download timelapse');
      ui.gif.setAttribute('title', 'Download timelapse (GIF)');
      ui.gif.setAttribute('data-testid', 'tm-gif');
      ui.gif.appendChild(icon(doc, 'download-simple'));
      head.appendChild(ui.gif);
      head.appendChild(close);
      panel.appendChild(head);
      // #1460: why the GIF is off (no node type ticked), visible on touch.
      ui.gifNote = el(doc, 'p', 'tm-gif-note');
      ui.gifNote.setAttribute('id', 'tm-gif-note-' + (++legendSeq));
      ui.gifNote.setAttribute('data-testid', 'tm-gif-note');
      ui.gifNote.hidden = true;
      panel.appendChild(ui.gifNote);

      var now1 = el(doc, 'div', 'tm-now');
      ui.date = el(doc, 'span', 'tm-date');
      ui.date.setAttribute('data-testid', 'tm-date');
      ui.counter = el(doc, 'span', 'tm-counter');
      ui.counter.setAttribute('data-testid', 'tm-counter');
      ui.counter.setAttribute('aria-live', 'polite');
      now1.appendChild(ui.date);
      now1.appendChild(ui.counter);
      panel.appendChild(now1);

      ui.legend = el(doc, 'div', 'tm-legend');
      ui.legend.setAttribute('id', 'tm-legend-' + (++legendSeq));
      ui.legend.setAttribute('data-testid', 'tm-legend');
      ui.legendBtn.setAttribute('aria-controls', ui.legend.getAttribute('id'));
      panel.appendChild(ui.legend);
      legendOpen = false;
      legendSig = '';
      if (narrowMq && narrowMq.addEventListener) narrowMq.addEventListener('change', syncLegendOpen);
      syncLegendOpen();

      ui.slider = el(doc, 'input', 'tm-slider');
      ui.slider.type = 'range';
      ui.slider.setAttribute('aria-label', 'Time');
      ui.slider.setAttribute('data-testid', 'tm-slider');
      ui.slider.min = '0';
      ui.slider.step = '1';
      ui.slider.addEventListener('input', function () {
        if (!range) return;
        setPlay(false);
        seek(cursorAt(range, Number(ui.slider.value)));
      });
      panel.appendChild(ui.slider);

      var row = el(doc, 'div', 'tm-controls');
      ui.play = el(doc, 'button', 'tm-play');
      ui.play.type = 'button';
      ui.play.setAttribute('data-testid', 'tm-play');
      ui.play.addEventListener('click', function () { togglePlay(); });
      row.appendChild(ui.play);
      var speeds = el(doc, 'div', 'tm-speed');
      speeds.setAttribute('role', 'group');
      speeds.setAttribute('aria-label', 'Step');
      ui.speeds = SPEEDS.map(function (s) {
        var b = el(doc, 'button', 'tm-speed-btn', SPEED_LABEL[s]);
        b.type = 'button';
        b.setAttribute('data-speed', s);
        b.addEventListener('click', function () { setSpeed(s); });
        speeds.appendChild(b);
        return b;
      });
      row.appendChild(speeds);
      var fl = el(doc, 'label', 'tm-foreign');
      ui.foreign = el(doc, 'input');
      ui.foreign.type = 'checkbox';
      ui.foreign.setAttribute('data-testid', 'tm-foreign');
      ui.foreign.addEventListener('change', function () { setForeign(!!ui.foreign.checked); });
      fl.appendChild(ui.foreign);
      fl.appendChild(el(doc, 'span', null, 'Foreign'));
      row.appendChild(fl);
      panel.appendChild(row);

      ui.status = el(doc, 'p', 'tm-status');
      ui.status.setAttribute('role', 'status');
      panel.appendChild(ui.status);
      panel.appendChild(el(doc, 'p', 'tm-note', NOTE));
      if (L.DomEvent) { L.DomEvent.disableClickPropagation(panel); L.DomEvent.disableScrollPropagation(panel); }
      opts.mount.appendChild(panel);
      publishRoom();
      if (root.ResizeObserver) {
        roomObs = new root.ResizeObserver(publishRoom);
        roomObs.observe(panel);
        roomObs.observe(opts.mount);
      }
    }
    // panelRoom: how far the panel's top is above el's bottom (0 if either
    // cannot be measured). Read after layout: the panel's height follows
    // the legend, the hint lines and the window.
    function panelRoom(el) {
      if (!panel || !el || !panel.getBoundingClientRect || !el.getBoundingClientRect) return 0;
      return Math.max(0, Math.ceil(el.getBoundingClientRect().bottom - panel.getBoundingClientRect().top));
    }
    // publishRoom (#1471): the panel's room above the mount's bottom as
    // --tm-panel-room, on every resize of the panel or the mount.
    function publishRoom() {
      var s = opts.mount.style;
      if (panel && s && s.setProperty) s.setProperty(ROOM_VAR, panelRoom(opts.mount) + 'px');
    }
    // ── legend ──
    // syncLegendOpen: a wide screen always shows it; a phone shows it while
    // the Legend button is pressed.
    function syncLegendOpen() {
      if (!ui.legend) return;
      var narrow = !!(narrowMq && narrowMq.matches);
      var shown = !narrow || legendOpen;
      ui.legend.hidden = !shown;
      ui.legendBtn.hidden = !narrow;
      ui.legendBtn.setAttribute('aria-expanded', shown ? 'true' : 'false');
    }
    // syncLegend: rebuilt only when what it shows changed (roles, step,
    // colours), so a play frame costs one string compare.
    function syncLegend() {
      if (!ui.legend || !colours) return;
      var shown = legendRoles(roles, opts.roleEnabled);
      var sig = st.speed + '|' + colours.text + '|' + colours.muted + '|' + colours.stroke + '|' +
        shown.map(function (r) { return r + ':' + roleColour(r); }).join(',');
      if (sig === legendSig) return;
      legendSig = sig;
      ui.legend.textContent = '';
      var list = el(doc, 'ul', 'tm-legend-row');
      shown.forEach(function (r) {
        var item = legendItem(ACTIVE, roleColour(r), (opts.roleLabel && opts.roleLabel(r)) || r);
        item.setAttribute('data-role', r);
        list.appendChild(item);
      });
      ui.legend.appendChild(list);
      // The states in the first role's colour: a grey dot would hide the
      // new one's ring, which is what tells it apart on the map.
      var fill = shown.length ? roleColour(shown[0]) : colours.muted;
      var stateRow = el(doc, 'ul', 'tm-legend-row');
      stateRow.appendChild(legendItem(NEW, fill, 'New this ' + st.speed)).setAttribute('data-state', 'new');
      stateRow.appendChild(legendItem(FADED, fill, fadeLabel(FADE_DAYS))).setAttribute('data-state', 'faded');
      ui.legend.appendChild(stateRow);
    }
    // legendItem: a swatch drawn with the dots' own style, and its label.
    function legendItem(s, fill, label) {
      var item = el(doc, 'li', 'tm-legend-item');
      var ns = 'http://www.w3.org/2000/svg';
      var svg = doc.createElementNS(ns, 'svg');
      svg.setAttribute('class', 'tm-legend-swatch');
      svg.setAttribute('viewBox', '0 0 14 14');
      svg.setAttribute('aria-hidden', 'true');
      var c = doc.createElementNS(ns, 'circle');
      var m = markerStyle(s, fill, LEGEND_ZOOM, colours);
      c.setAttribute('cx', '7');
      c.setAttribute('cy', '7');
      c.setAttribute('r', String(m.radius));
      c.setAttribute('fill', m.fillColor);
      c.setAttribute('fill-opacity', String(m.fillOpacity));
      c.setAttribute('stroke', m.color);
      c.setAttribute('stroke-width', String(m.weight));
      c.setAttribute('stroke-opacity', String(m.opacity));
      svg.appendChild(c);
      item.appendChild(svg);
      item.appendChild(el(doc, 'span', null, label));
      return item;
    }
    function setStatus(text) {
      ui.status.textContent = text || '';
      ui.status.hidden = !text;
    }
    function syncControls() {
      if (!panel) return;
      ui.play.textContent = '';
      ui.play.appendChild(icon(doc, st.play ? 'pause' : 'play'));
      ui.play.setAttribute('aria-label', st.play ? 'Pause' : 'Play');
      ui.play.setAttribute('aria-pressed', st.play ? 'true' : 'false');
      ui.speeds.forEach(function (b) {
        var on = b.getAttribute('data-speed') === st.speed;
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
        b.classList.toggle('active', on);
      });
      ui.foreign.checked = st.foreign;
      ui.play.disabled = ui.slider.disabled = !range;
      syncGif();
    }
    // gifDays: the days from the first node the GIF keeps (its types, and
    // foreign ones only when asked) to today: the server starts there too.
    // O(n), once per user action.
    function gifDays(roles) {
      if (!data) return 0;
      var first = data.today;
      for (var i = 0; i < data.n; i++) {
        if (data.first[i] < first && (st.foreign || !data.foreign[i]) &&
            data.role[i] !== 'observer' && roles.indexOf(data.role[i]) >= 0) first = data.first[i];
      }
      return data.today - first + 1;
    }
    // syncGif (#1460): the GIF of this step, the foreign toggle and the
    // map's ticked roles; hidden while not offered, off with its reason
    // shown when no node type is ticked (GrowthShare.showTimelapse, the
    // Growth tab's too).
    function syncGif() {
      var roles = GIF_ROLES.filter(function (r) { return !opts.roleEnabled || opts.roleEnabled(r); });
      var days = gifDays(roles);
      var link = opts.timelapseLink ? opts.timelapseLink({ step: st.speed, foreign: st.foreign, roles: roles, days: days }) : null;
      var gs = root.GrowthShare;
      if (gs && gs.showTimelapse) gs.showTimelapse(ui.gif, ui.gifNote, link);
      else ui.gif.hidden = ui.gifNote.hidden = true;
    }
    function syncReadout() {
      if (!range || !panel) return;
      var label = labelFor(st.cursor, st.speed);
      // Playing, the header also keeps the milestones of the last
      // HOLD_MS of steps that this run of play has passed; paused, only
      // those of the period shown.
      var lo = !st.play && endTimer == null ? period.lo : Math.max(periodFor(playFrom, st.speed).lo,
        periodFor(stepCursor(st.cursor, st.speed, 1 - Math.ceil(HOLD_MS / PLAY_MS[st.speed])), st.speed).lo);
      var from = isoDay(lo), through = isoDay(Math.min(data.today, period.hi));
      (root.MC_GROWTH_EVENTS || []).forEach(function (event) {
        if (event.date >= from && event.date <= through) label += ' · ' + event.label;
      });
      ui.date.textContent = label;
      ui.counter.textContent = counterText(countsAt(index, period, FADE_DAYS), st.speed);
      syncLegend();
      ui.slider.max = String(range.count - 1);
      ui.slider.value = String(indexOf(range, st.cursor));
      ui.slider.setAttribute('aria-valuetext', label);
    }

    // ── link ──
    function linkState() { return { cursor: st.cursor, speed: st.speed, play: st.play, foreign: st.foreign }; }
    function writeLinkNow() {
      if (linkTimer != null) { clearT(linkTimer); linkTimer = null; }
      lastLinkWrite = now();
      if (opts.writeLink) opts.writeLink(isOpen ? linkState() : null);
    }
    // While playing, at most one write per LINK_WRITE_MS; the last one is
    // never lost (a trailing timer).
    function writeLinkSoon() {
      var wait = lastLinkWrite + LINK_WRITE_MS - now();
      if (wait <= 0) { writeLinkNow(); return; }
      if (linkTimer == null) linkTimer = setT(function () { linkTimer = null; if (isOpen) writeLinkNow(); }, wait);
    }

    // ── stepping ──
    function rebuildIndex() {
      include = new Uint8Array(data.n);
      for (var i = 0; i < data.n; i++) {
        include[i] = (st.foreign || !data.foreign[i]) && (!opts.roleEnabled || opts.roleEnabled(data.role[i])) ? 1 : 0;
      }
      index = buildIndex(data, include);
    }
    function applyCursor(cursor) {
      st.cursor = cursorAt(range, indexOf(range, cursor));
      var p1 = periodFor(st.cursor, st.speed);
      stats.examined += diffStep(data, index, states, period, p1, FADE_DAYS, onChange);
      period = p1;
      syncReadout();
    }
    function schedule() {
      if (frameId == null && isOpen) frameId = raf(frame);
    }
    function frame() {
      frameId = null;
      if (!isOpen || !data) return;
      stats.frames++;
      var moved = false;
      if (pendingCursor != null) {
        var c = pendingCursor;
        pendingCursor = null;
        playFrom = cursorAt(range, indexOf(range, c));
        applyCursor(c);
        moved = true;
        if (!st.play) writeLinkNow();
      }
      if (st.play) {
        var t = now();
        if (!moved && t - lastTick >= PLAY_MS[st.speed]) {
          if (indexOf(range, st.cursor) >= range.count - 1) {
            endTimer = setT(function () { endTimer = null; if (isOpen && period) syncReadout(); }, HOLD_MS);
            stopPlay();
            return;
          }
          lastTick = t;
          applyCursor(stepCursor(st.cursor, st.speed, 1));
          writeLinkSoon();
        }
        schedule();
      }
    }
    function seek(cursor) {
      endHold();
      pendingCursor = cursor;
      schedule();
    }
    function endHold() {
      if (endTimer != null) { clearT(endTimer); endTimer = null; }
    }
    function stopPlay() {
      st.play = false;
      syncControls();
      writeLinkNow();
    }
    function setPlay(on) {
      if (st.play === on) return;
      endHold();
      if (!on) {
        stopPlay();
        if (period) syncReadout(); // a pause drops the held milestones
        return;
      }
      st.play = true;
      lastTick = now();
      if (pendingCursor == null) playFrom = st.cursor;
      syncControls();
      writeLinkNow();
      schedule();
    }
    function togglePlay() {
      if (!range) return;
      if (st.play) { setPlay(false); return; }
      // Play at the end starts again from the beginning.
      if (indexOf(range, st.cursor) >= range.count - 1) seek(cursorAt(range, 0));
      setPlay(true);
    }
    function setSpeed(s) {
      if (s === st.speed || SPEEDS.indexOf(s) < 0) return;
      st.speed = s;
      if (data) {
        range = buildRange(data.minDay, data.today, s);
        seek(normalizeCursor(st.cursor, s));
      }
      syncControls();
    }
    function setForeign(on) {
      if (st.foreign === on) return;
      st.foreign = on;
      refilter();
      writeLinkNow();
    }
    // refilter: the role filter or the foreign toggle changed. The GIF's
    // link follows the roles at once, also while the history loads.
    function refilter() {
      if (panel) syncGif();
      if (!isOpen || !data || !period) return;
      rebuildIndex();
      diffAll(data, include, states, period, FADE_DAYS, onChange);
      syncControls();
      syncReadout();
    }
    // restyle: the theme or the role colours changed; O(shown).
    function restyle() {
      if (!isOpen || !data) return;
      readColours();
      restyleShown();
      syncLegend();
    }
    function restyleShown() {
      for (var i = 0; i < data.n; i++) if (states[i] !== ABSENT) markers[i].setStyle(styleFor(i, states[i]));
    }
    // onZoom: the markers take the new zoom's size; O(shown), once per zoom.
    function onZoom() {
      var z = map.getZoom ? map.getZoom() : MARKER_ZOOM0;
      if (!isOpen || !data || markerRadius(z) === markerRadius(zoom)) { zoom = z; return; }
      zoom = z;
      restyleShown();
    }

    // ── popup ──
    function showPopup(id) {
      var box = el(doc, 'div', 'tm-popup-body');
      box.appendChild(el(doc, 'strong', 'tm-popup-name', data.name[id] || data.key[id].slice(0, 8)));
      box.appendChild(el(doc, 'div', 'tm-popup-role', data.role[id]));
      box.appendChild(el(doc, 'div', null, 'First heard by MeshView: ' + labelFor(data.first[id], 'day')));
      box.appendChild(el(doc, 'div', null, 'Last heard: ' + labelFor(data.last[id], 'day')));
      var a = el(doc, 'a', 'tm-popup-link', 'Node details');
      a.href = '#/nodes/' + encodeURIComponent(data.key[id]);
      box.appendChild(a);
      L.popup({ className: 'tm-popup', autoPan: true, autoPanPaddingBottomRight: [POPUP_PAD, popupPadBottom()] })
        .setLatLng([data.lat[id], data.lon[id]]).setContent(box).openOn(map);
    }
    // popupPadBottom: how far above the map's bottom edge a popup must end
    // to clear the panel, which sits above Leaflet's popup pane. A popup
    // that would open under it (a dot tapped just below the panel on a
    // phone) is panned up instead. Read when a popup opens: the panel's
    // height changes with the legend and the window.
    function popupPadBottom() {
      return panelRoom(map.getContainer && map.getContainer()) + POPUP_PAD;
    }

    // ── open / close ──
    function load() {
      if (!dataPromise) {
        dataPromise = Promise.resolve().then(opts.fetchData).then(decode);
        dataPromise.catch(function () { dataPromise = null; });
      }
      return dataPromise;
    }
    function ensureLayers() {
      if (!renderer) {
        if (map.getPane && !map.getPane('tmPane')) {
          var pane = map.createPane('tmPane');
          if (pane && pane.style) pane.style.zIndex = '450';
        }
        renderer = L.canvas({ pane: 'tmPane', padding: 0.2, tolerance: touch ? 8 : 2 });
      }
      if (!group) {
        group = L.featureGroup();
        group.on('click', function (e) { if (e && e.layer && e.layer.tmIdx != null) showPopup(e.layer.tmIdx); });
      }
      group.addTo(map);
      zoom = map.getZoom ? map.getZoom() : MARKER_ZOOM0;
      if (map.on) map.on('zoomend', onZoom);
    }
    function open(link) {
      if (isOpen) return;
      isOpen = true;
      var gen = ++generation;
      if (link) {
        st.speed = link.speed; st.cursor = link.cursor; st.foreign = !!link.foreign; st.play = false;
      }
      if (map.closePopup) map.closePopup();
      buildPanel();
      setStatus('Loading the node history…');
      syncControls();
      if (opts.onOpen) opts.onOpen();
      syncToggle();
      Promise.resolve(root.MeshConfigReady).then(function () {
        if (gen === generation && isOpen && period && root.MC_GROWTH_EVENTS && root.MC_GROWTH_EVENTS.length) syncReadout();
      });
      var wantPlay = !!(link && link.play);
      load().then(function (d) {
        if (gen !== generation || !isOpen) return;
        data = d;
        roles = legendRoles(d.role, null);
        if (markers.length !== d.n) markers = new Array(d.n);
        states = new Uint8Array(d.n);
        readColours();
        if (!unwatch && root.ThemeWatch && root.ThemeWatch.watch) {
          unwatch = root.ThemeWatch.watch(function () { return cssVar('--text') + '|' + cssVar('--mc-marker-stroke-color') + '|' + SPEEDS.length + '|' + (opts.roleColor ? LEGEND_ORDER.map(opts.roleColor).join(',') : ''); }, restyle);
        }
        range = buildRange(d.minDay, d.today, st.speed);
        if (!link) st.cursor = range.end;
        st.cursor = cursorAt(range, indexOf(range, st.cursor));
        period = null;
        rebuildIndex();
        ensureLayers();
        setStatus(d.n ? '' : 'No nodes with a position yet.');
        syncControls();
        seek(st.cursor);
        if (wantPlay) setPlay(true);
        else writeLinkNow();
      }, function () {
        if (gen !== generation || !isOpen) return;
        setStatus('Could not load the node history. Close and open the time machine to try again.');
      });
    }
    function teardown() {
      generation++;
      if (frameId != null) { caf(frameId); frameId = null; }
      if (linkTimer != null) { clearT(linkTimer); linkTimer = null; }
      endHold();
      pendingCursor = null;
      st.play = false;
      // The markers leave the map with the group; their states restart.
      if (group) { group.clearLayers(); map.removeLayer(group); }
      if (map.off) map.off('zoomend', onZoom);
      if (states) states.fill(0);
      period = null;
      if (narrowMq && narrowMq.removeEventListener) narrowMq.removeEventListener('change', syncLegendOpen);
      if (roomObs) { roomObs.disconnect(); roomObs = null; }
      if (opts.mount.style && opts.mount.style.removeProperty) opts.mount.style.removeProperty(ROOM_VAR);
      if (panel) { panel.remove(); panel = null; ui = {}; }
    }
    function closeMode() {
      if (!isOpen) return;
      teardown();
      isOpen = false;
      writeLinkNow();
      syncToggle();
      if (opts.onClose) opts.onClose();
    }

    // ── the toggle button (a Leaflet control beside the zoom buttons) ──
    function syncToggle() {
      if (!toggleBtn) return;
      toggleBtn.setAttribute('aria-pressed', isOpen ? 'true' : 'false');
      toggleBtn.classList.toggle('active', isOpen);
    }
    function addToggle() {
      if (toggle) return;
      toggle = L.control({ position: 'topleft' });
      toggle.onAdd = function () {
        var bar = el(doc, 'div', 'leaflet-bar tm-toggle-bar');
        toggleBtn = el(doc, 'button', 'tm-toggle');
        toggleBtn.type = 'button';
        toggleBtn.setAttribute('aria-label', 'Time machine: watch nodes appear over time');
        toggleBtn.setAttribute('title', 'Time machine');
        toggleBtn.setAttribute('data-testid', 'tm-toggle');
        toggleBtn.appendChild(icon(doc, 'clock'));
        toggleBtn.addEventListener('click', function () { if (isOpen) closeMode(); else open(null); });
        bar.appendChild(toggleBtn);
        if (L.DomEvent) L.DomEvent.disableClickPropagation(bar);
        syncToggle();
        return bar;
      };
      toggle.addTo(map);
    }
    function destroy() {
      if (isOpen) { teardown(); isOpen = false; }
      // #1414: the owned canvas must leave the live map after its paths and
      // before map.remove() stops a pan. That stop fires moveend; a canvas
      // update there can redraw synchronously and lose the handle to an
      // already queued redraw, leaving it to run after its context is gone.
      if (renderer && map.hasLayer(renderer)) map.removeLayer(renderer);
      if (unwatch) { unwatch(); unwatch = null; }
      if (toggle) { toggle.remove(); toggle = null; toggleBtn = null; }
      group = null; renderer = null; markers = []; data = null; dataPromise = null;
    }

    return {
      open: open,
      close: closeMode,
      isOpen: function () { return isOpen; },
      seek: seek,
      refilter: refilter,
      restyle: restyle,
      addToggle: addToggle,
      destroy: destroy,
      state: function () { return linkState(); },
      stats: function () { return Object.assign({}, stats); },
    };
  }

  root.MapTimeMachine = {
    SPEEDS: SPEEDS, FADE_DAYS: FADE_DAYS, PLAY_MS: PLAY_MS, HOLD_MS: HOLD_MS, LINK_WRITE_MS: LINK_WRITE_MS,
    ABSENT: ABSENT, ACTIVE: ACTIVE, NEW: NEW, FADED: FADED,
    dayFromISO: dayFromISO, isoDay: isoDay, isoMonth: isoMonth,
    normalizeCursor: normalizeCursor, periodFor: periodFor, stepCursor: stepCursor,
    buildRange: buildRange, cursorAt: cursorAt, indexOf: indexOf,
    labelFor: labelFor, counterText: counterText,
    parseLink: parseLink, withLinkParams: withLinkParams,
    decode: decode, markerRadius: markerRadius, markerStyle: markerStyle,
    LEGEND_ZOOM: LEGEND_ZOOM, legendRoles: legendRoles, fadeLabel: fadeLabel,
    stateOf: stateOf, buildIndex: buildIndex, countsAt: countsAt,
    diffStep: diffStep, diffAll: diffAll,
    create: create,
  };
})(typeof window !== 'undefined' ? window : this);
