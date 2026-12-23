/* === CoreScope — analytics-propagation.js (#1111 M2b) ===
 * The Analytics "Propagation" tab: long links (≥ rules.longHopKm) heard in
 * lifted conditions (tropospheric ducting), from GET
 * /api/analytics/propagation (#1111 M1 + M2a).
 *
 * What it shows, top to bottom: a status line, an hourly timeline (bar
 * height = hub-collapsed distinct links, Yh; lifted hours coloured, opening
 * periods shaded), one card per opening period, a Leaflet map of the listed
 * links, the list of long links (Openings / Suspect / Persistent) and a
 * "How we filter" explainer. The tab is network-wide (owner decision on
 * #1111): Region, Area, the Danish area filter and the global time window
 * do not apply, and the tab says so.
 *
 * Requests (AGENTS.md rule 0): one per window, one per selected opening
 * (?from=&to=, whole UTC hours in Z), and a refresh every REFRESH_MS while
 * the tab is shown and the page visible (every LOADING_REFRESH_MS while the
 * server still walks its history after a restart, #1258). Never one per
 * link or node: names and positions come in the edge payload.
 *
 * Windows: up to rules.maxHours, the server's longest window, which
 * follows its retention.packetDays (14 to 31 days, #1258).
 *
 * Privacy: hidden and blacklisted identities never reach this payload
 * (server, #1111 M1/M2a). withheldEdges is not shown: a count of hidden
 * long links would itself be a hint.
 *
 * Deep links: #/analytics?tab=propagation&pwin=24h|72h|7d|14d|30d
 * &popen=YYYY-MM-DDTHH&plist=top|suspect|persistent&pedge=<hex64>-<hex64>
 * &pnoise=show|hide&pmap=1&sort=km&nodes=<full-keys>. Values are only compared with ===; they never
 * go into a selector or markup (#193).
 *
 * The view models are pure and tested in Node (test-1111-propagation-tab.js);
 * render() builds elements with textContent only, never HTML from data.
 * Colours are CSS variables (--prop-*, style.css), mapped in the customizer. */
(function (root) {
  'use strict';

  var WINDOWS = [
    { key: '24h', hours: 24, label: '24 h', long: 'the last 24 hours' },
    { key: '72h', hours: 72, label: '72 h', long: 'the last 72 hours' },
    { key: '7d', hours: 168, label: '7 days', long: 'the last 7 days' },
    { key: '14d', hours: 336, label: '14 days', long: 'the last 14 days' },
    { key: '30d', hours: 720, label: '30 days', long: 'the last 30 days' },
  ];
  // The longest window of a server without rules.maxHours (before #1258).
  var OLD_MAX_HOURS = 336;
  var DEFAULT_WINDOW = '7d';
  var LISTS = [
    { key: 'top', label: 'Openings', field: 'topEdges' },
    { key: 'suspect', label: 'Suspect', field: 'suspectEdges' },
    { key: 'persistent', label: 'Persistent', field: 'persistentEdges' },
  ];
  var URL_PARAMS = ['pwin', 'popen', 'plist', 'pedge', 'pnoise', 'pmap', 'sort', 'nodes'];
  var MAX_NODES = 20;
  var REFRESH_MS = 5 * 60 * 1000;
  var LOADING_REFRESH_MS = 15 * 1000;
  var CACHE_TTL_MS = 60000;
  var NARROW_QUERY = '(max-width: 640px)';
  var COARSE_QUERY = '(pointer: coarse)';
  var HEX64 = /^[0-9a-f]{64}$/;
  var OPEN_KEY = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}$/;
  var EDGE_KEY = /^[0-9a-f]{64}-[0-9a-f]{64}$/;
  // A whole UTC hour in RFC3339 with a Z offset: the only form the server
  // takes for from/to (#1200 review N2).
  var UTC_HOUR = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:00:00Z$/;
  var STROKE_MIN = 2;
  var STROKE_MAX = 8;
  var TL_W = 1000;
  var TL_H = 120;

  function num(v) { var n = Number(v); return isFinite(n) ? n : 0; }
  function pos(v) { var n = num(v); return n > 0 ? n : 0; }
  function str(v) { return typeof v === 'string' ? v : ''; }
  function list(v) { return Array.isArray(v) ? v : []; }
  function obj(v) { return v && typeof v === 'object' ? v : {}; }

  // ── The view in the URL ───────────────────────────────────────────────

  function windowOf(key) {
    for (var i = 0; i < WINDOWS.length; i++) if (WINDOWS[i].key === key) return WINDOWS[i];
    return null;
  }
  // offeredWindows are the windows the server serves whole: hours up to
  // rules.maxHours.
  function offeredWindows(resp) {
    var max = pos(obj(obj(resp).rules).maxHours) || OLD_MAX_HOURS;
    return WINDOWS.filter(function (w) { return w.hours <= max; });
  }
  function listOf(key) {
    for (var i = 0; i < LISTS.length; i++) if (LISTS[i].key === key) return LISTS[i];
    return null;
  }

  // Preserve the first twenty distinct keys, then use a stable cache key.
  function nodeKeys(values) {
    var keys = new Set();
    for (var value of values) {
      var key = str(value).trim().toLowerCase();
      if (HEX64.test(key)) keys.add(key);
      if (keys.size === MAX_NODES) break;
    }
    return Array.from(keys).sort();
  }

  function parseView(params) {
    var p = obj(params);
    var open = str(p.popen), edge = str(p.pedge);
    return {
      win: windowOf(p.pwin) ? p.pwin : DEFAULT_WINDOW,
      open: OPEN_KEY.test(open) ? open : '',
      list: listOf(p.plist) ? p.plist : 'top',
      edge: EDGE_KEY.test(edge) ? edge : '',
      noise: p.pnoise === 'hide' ? 'hide' : 'show',
      map: p.pmap === '1',
      sort: p.sort === 'km' ? 'km' : 'packets',
      nodes: nodeKeys(str(p.nodes).split(',')),
    };
  }

  // viewParams is the hash update for a view; defaults are left out.
  function viewParams(v) {
    return {
      pwin: v.win === DEFAULT_WINDOW ? '' : v.win,
      popen: v.open || '',
      plist: v.list === 'top' ? '' : v.list,
      pedge: v.edge || '',
      pnoise: v.noise === 'hide' ? 'hide' : '',
      pmap: v.map ? '1' : '',
      sort: v.sort === 'km' ? 'km' : '',
      nodes: list(v.nodes).join(','),
    };
  }

  function linkQuery(v) {
    var nodes = list(obj(v).nodes).join(',');
    return (obj(v).sort === 'km' ? '&sort=km' : '') + (nodes ? '&nodes=' + encodeURIComponent(nodes) : '');
  }

  function requestPath(v) {
    var w = windowOf(v && v.win) || windowOf(DEFAULT_WINDOW);
    return '/analytics/propagation?hours=' + w.hours + linkQuery(v);
  }

  // rangePath is the one request for an opening's own lists, or '' when
  // its bounds are not whole UTC hours in Z (never sent then).
  function rangePath(opening, view) {
    var o = obj(opening);
    if (!UTC_HOUR.test(str(o.start)) || !UTC_HOUR.test(str(o.end))) return '';
    return '/analytics/propagation?from=' + encodeURIComponent(o.start) + '&to=' + encodeURIComponent(o.end) + linkQuery(view);
  }

  // openingKey is an opening's popen value: its first hour, YYYY-MM-DDTHH.
  function openingKey(o) {
    var s = str(obj(o).start);
    return s.length >= 13 && OPEN_KEY.test(s.slice(0, 13)) ? s.slice(0, 13) : '';
  }

  function findOpening(openings, key) {
    if (!key) return null;
    var l = list(openings);
    for (var i = 0; i < l.length; i++) if (openingKey(l[i]) === key) return l[i];
    return null;
  }

  // ── Edges ─────────────────────────────────────────────────────────────

  function endKey(end) {
    var k = str(obj(end).publicKey).toLowerCase();
    return HEX64.test(k) ? k : '';
  }

  // edgeKey is the client's id for an edge (the payload has none): the two
  // keys in the server's order (from has the smaller key). '' when a key is
  // not a 64-hex public key.
  function edgeKey(e) {
    var a = endKey(obj(e).from), b = endKey(obj(e).to);
    return a && b ? a + '-' + b : '';
  }

  // mergeEdges is every listed edge once, keyed by edgeKey, in list order
  // (top, suspect, persistent). The lists overlap: a suspect edge is in
  // both topEdges and suspectEdges.
  function mergeEdges(resp) {
    var r = obj(resp), seen = Object.create(null), out = [];
    LISTS.forEach(function (l) {
      list(r[l.field]).forEach(function (e) {
        var k = edgeKey(e);
        if (!k || seen[k]) return;
        seen[k] = true;
        out.push(e);
      });
    });
    return out;
  }

  // listEdges is the rows of one list. "Hide suspect" drops suspect edges
  // from the Openings list only; the Suspect list is what it says.
  function listEdges(resp, listKey, noise) {
    var l = listOf(listKey) || LISTS[0];
    var rows = list(obj(resp)[l.field]).filter(function (e) { return !!edgeKey(e); });
    if (l.key === 'top' && noise === 'hide') rows = rows.filter(function (e) { return !obj(e).suspect; });
    return rows;
  }

  // mapEdges is what the map draws: every listed edge once, without the
  // suspect ones while they are hidden.
  function mapEdges(resp, noise) {
    var all = mergeEdges(resp);
    return noise === 'hide' ? all.filter(function (e) { return !obj(e).suspect || obj(e).persistent; }) : all;
  }

  // edgeIndex: key -> edge for every listed edge, built once per data load.
  function edgeIndex(resp) {
    var idx = Object.create(null);
    mergeEdges(resp).forEach(function (e) { idx[edgeKey(e)] = e; });
    return idx;
  }

  function findEdge(resp, key) {
    if (!key) return null;
    var all = mergeEdges(resp);
    for (var i = 0; i < all.length; i++) if (edgeKey(all[i]) === key) return all[i];
    return null;
  }

  // strokeWidth: the line grows with the edge's total packets on a log
  // scale, STROKE_MIN for one packet, STROKE_MAX from 10,000.
  function strokeWidth(packets) {
    var p = pos(packets);
    if (p <= 1) return STROKE_MIN;
    var w = STROKE_MIN + (STROKE_MAX - STROKE_MIN) * Math.log10(p) / 4;
    return Math.round(Math.min(STROKE_MAX, w) * 10) / 10;
  }

  function edgeClass(e, selected) {
    var c = 'prop-an-edge';
    if (obj(e).persistent) c += ' prop-an-edge-persistent';
    else if (obj(e).suspect) c += ' prop-an-edge-suspect';
    if (selected) c += ' prop-an-edge-selected';
    return c;
  }

  // ── Formatting ────────────────────────────────────────────────────────

  function kmText(km) {
    var k = pos(km);
    return k ? Math.round(k) + ' km' : '—';
  }

  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

  function endName(end) {
    var n = str(obj(end).name).trim();
    if (n) return n;
    var k = endKey(end);
    return k ? k.slice(0, 8) : '?';
  }

  function snrText(e) {
    var s = obj(e).medianSnr, n = pos(obj(e).snrSamples);
    if (s == null || !isFinite(Number(s)) || !n) return 'SNR —';
    var v = Math.round(Number(s) * 10) / 10;
    return 'SNR ' + (v < 0 ? '−' + Math.abs(v) : String(v)) + ' dB (n=' + n + ')';
  }

  // fmtTime: deps.fmt (the app's formatChartAxisLabel, viewer's own
  // timezone setting) or an ISO-like UTC fallback.
  function fmtTimeWith(fmt) {
    return function (iso, short) {
      var d = new Date(str(iso));
      if (!isFinite(d.getTime())) return '—';
      if (typeof fmt === 'function') return fmt(d, !!short);
      var s = d.toISOString();
      return short ? s.slice(11, 16) + 'Z' : s.slice(5, 10) + ' ' + s.slice(11, 16) + 'Z';
    };
  }

  // sameDay: a and b on one calendar day, in UTC or the viewer's local zone.
  function sameDay(a, b, utc) {
    if (!isFinite(a.getTime()) || !isFinite(b.getTime())) return false;
    if (utc) return a.toISOString().slice(0, 10) === b.toISOString().slice(0, 10);
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  }

  // rangeText is the one "start – end" of this tab (#1295). The end is time
  // only when it falls on the start's calendar day in the viewer's timezone
  // (tz: 'utc' | 'local' or a getter for it, the app's
  // getTimestampTimezone); otherwise it keeps its date. Without the app's
  // formatter the fallback is UTC, so the day is the UTC day. fmt reads the
  // zone setting itself (formatChartAxisLabel), so the caller must pass the
  // same setting as tz, as render() does; a formatter in another zone would
  // decide the day differently from the text it prints (#1296 review N3).
  function rangeText(startIso, endIso, fmt, tz) {
    var f = fmtTimeWith(fmt);
    var zone = typeof tz === 'function' ? tz() : tz;
    var utc = typeof fmt !== 'function' || zone === 'utc';
    var same = sameDay(new Date(str(startIso)), new Date(str(endIso)), utc);
    return f(startIso) + ' – ' + f(endIso, same);
  }

  // hourEnd: the end of the hour that starts at iso, '' when invalid.
  function hourEnd(iso) {
    var t = new Date(str(iso)).getTime();
    return isFinite(t) ? new Date(t + 3600000).toISOString() : '';
  }

  // edgeRow is one row of the links list. packets, first and last heard
  // are totals since the edge was first tracked, not counts in the window
  // (#1111 M1), and the row says so. Rows keep the server's order (never
  // ranked by SNR, owner decision 6).
  function edgeRow(e, fmt) {
    var x = obj(e);
    var f = fmtTimeWith(fmt);
    var packets = pos(x.packets), days = pos(x.daysSeen);
    return {
      key: edgeKey(x),
      a: { name: endName(x.from), key: endKey(x.from), observer: !!obj(x.from).observer },
      b: { name: endName(x.to), key: endKey(x.to), observer: !!obj(x.to).observer },
      km: kmText(x.km),
      packets: plural(packets, 'packet', 'packets') + ' in total',
      lastSeen: 'last heard ' + f(x.lastSeen),
      days: 'on ' + plural(days, 'day', 'days'),
      snr: snrText(x),
      suspect: !!x.suspect,
      persistent: !!x.persistent,
    };
  }

  // openingCard is one opening period. Its "longest link" is the longest
  // link heard in it, which may be a hub-dropped one (#1200 review N4), and
  // its peak hour may be a merged gap hour (N3); the text says "heard".
  // tz: see rangeText.
  function openingCard(o, fmt, tz) {
    var x = obj(o), f = fmtTimeWith(fmt);
    var hours = pos(x.hours);
    return {
      key: openingKey(x),
      when: rangeText(x.start, hourEnd(x.end), fmt, tz),
      duration: plural(hours, 'hour', 'hours'),
      peak: 'Peak ' + f(x.peakHour) + ': ' + plural(pos(x.peakHubEdges), 'link', 'links') + ', ' + plural(pos(x.peakPackets), 'packet', 'packets'),
      links: plural(pos(x.distinctEdges), 'distinct link', 'distinct links') + ' · longest heard ' + kmText(x.maxKm),
    };
  }

  // historyLoading: the server is still walking the days before its
  // restart (#1258); the answer is not final yet.
  function historyLoading(resp) { return obj(obj(resp).history).loading === true; }

  // servedSpan names the window the server answered: the picked one, or
  // fewer hours when the server clamped them (a 30d deep link to a server
  // that keeps 14 days, #1298 review N2).
  function servedSpan(r, w) {
    var h = pos(r.hours);
    if (!h || h >= w.hours) return w.long;
    var same = WINDOWS.filter(function (x) { return x.hours === h; })[0];
    if (same) return same.long;
    return 'the last ' + (h % 24 ? plural(h, 'hour', 'hours') : plural(h / 24, 'day', 'days'));
  }

  // statusText is the line above the timeline.
  function statusText(resp, winKey, omitLinkSummary, selectedNodes) {
    var r = obj(resp), w = windowOf(winKey) || windowOf(DEFAULT_WINDOW);
    if (historyLoading(r)) {
      var hist = obj(r.history);
      return 'Loading history… (' + pos(hist.daysLoaded) + ' of ' + plural(pos(hist.days), 'day', 'days') + ')';
    }
    var n = list(r.openings).length;
    var span = servedSpan(r, w);
    var head = n ? plural(n, 'opening', 'openings') + ' in ' + span : 'No openings in ' + span;
    // Missing (an older response) is not the same as a known empty window.
    // The returned rows are capped, so never guess the maximum from them.
    if (omitLinkSummary || r.longestLink === undefined) return head;
    // A link whose ends are now over rules.maxKm apart stays listed but is
    // never the longest (#1456): name the limit, or the line contradicts
    // the list below it (#1525). A server without the limit left none out.
    var limit = pos(obj(r.rules).maxKm);
    var within = limit ? ' within ' + kmText(limit) : '';
    var scope = selectedNodes ? ' for selected nodes' : '';
    if (r.longestLink === null) return head + ' · no long links' + within + scope + ' in this window';
    var longest = pos(obj(r.longestLink).km);
    if (!longest) return head;
    return head + ' · longest link' + within + scope + (limit ? ': ' : ' ') + kmText(longest);
  }

  // indexCaveat: after a restart, or on an instance that keeps less than
  // rules.persistentWindowDays of packets, "persistent" cannot be judged
  // yet. '' when the index reaches back far enough.
  function indexCaveat(resp, nowMs, fmt) {
    var r = obj(resp), rules = obj(r.rules);
    if (historyLoading(r)) return '';
    var winDays = pos(rules.persistentWindowDays) || 14, minDays = pos(rules.persistentMinDays) || 7;
    var need = plural(minDays, 'day', 'days');
    if (r.indexFrom == null) return 'No history yet; persistent links need ' + need + ' of data';
    var t = new Date(str(r.indexFrom)).getTime();
    if (!isFinite(t)) return '';
    if (t <= num(nowMs) - winDays * 86400000) return '';
    var f = fmtTimeWith(fmt);
    return 'History since ' + f(r.indexFrom) + '; persistent links need ' + need + ' of data';
  }

  // ── Timeline geometry ────────────────────────────────────────────────

  // timelineModel lays out one bar per bucket in a TL_W × TL_H viewBox
  // (so 24 or 336 bars scale with the width instead of overflowing), the
  // lifted threshold line and one shaded band per opening.
  function timelineModel(resp) {
    var r = obj(resp), b = list(r.buckets), rules = obj(r.rules);
    var n = b.length;
    var thr = pos(rules.liftedMinHubEdges) || 5;
    var maxY = thr + 1;
    b.forEach(function (h) { maxY = Math.max(maxY, pos(obj(h).hubEdges)); });
    var bw = n ? TL_W / n : TL_W;
    var plotH = TL_H - 2;
    var index = Object.create(null);
    var bars = b.map(function (h, i) {
      var x = obj(h);
      index[str(x.hour)] = i;
      var hh = Math.round(pos(x.hubEdges) / maxY * plotH * 100) / 100;
      return {
        i: i, hour: str(x.hour), x: Math.round(i * bw * 100) / 100, w: Math.max(0.5, Math.round((bw - (bw > 3 ? 1 : 0)) * 100) / 100),
        h: hh, y: Math.round((TL_H - hh) * 100) / 100, lifted: x.lifted === true,
        hubEdges: pos(x.hubEdges), packets: pos(x.uniquePackets), maxKm: pos(x.maxKm),
      };
    });
    var bands = [];
    list(r.openings).forEach(function (o) {
      var s = index[str(obj(o).start)], e = index[str(obj(o).end)];
      var key = openingKey(o);
      if (s == null || e == null || e < s || !key) return;
      bands.push({ key: key, i0: s, i1: e, x: Math.round(s * bw * 100) / 100, w: Math.round((e - s + 1) * bw * 100) / 100 });
    });
    return {
      n: n, width: TL_W, height: TL_H, barWidth: bw, maxY: maxY, bars: bars, bands: bands,
      threshold: { value: thr, y: Math.round((TL_H - thr / maxY * plotH) * 100) / 100 },
    };
  }

  // nearestOpening: a tap at `frac` (0..1) of the timeline's width selects
  // the opening under it, else the nearest one by bar distance; null with
  // no openings.
  function nearestOpening(model, frac) {
    var m = obj(model);
    if (!m.n || !list(m.bands).length) return null;
    var i = Math.min(m.n - 1, Math.max(0, Math.floor(num(frac) * m.n)));
    var best = null, bestD = Infinity;
    m.bands.forEach(function (b) {
      var d = i < b.i0 ? b.i0 - i : (i > b.i1 ? i - b.i1 : 0);
      if (d < bestD) { bestD = d; best = b; }
    });
    return best ? best.key : null;
  }

  // filterNotes is the "How we filter" text, every number from rules.
  function filterNotes(rules) {
    var r = obj(rules);
    var lh = pos(r.longHopKm) || 150, mx = pos(r.maxKm) || 700, pb = pos(r.minPrefixBytes) || 2;
    var pmin = pos(r.persistentMinDays) || 7, pwin = pos(r.persistentWindowDays) || 14;
    var snk = pos(r.suspectNeighbourKm) || 100, smh = pos(r.suspectMinHours) || 4, ssh = pos(r.suspectShare) || 0.8;
    var lp = pos(r.liftedMinPackets) || 10, lhe = pos(r.liftedMinHubEdges) || 5, hd = pos(r.hubDrop) || 2, gap = pos(r.openingGapHours) || 2;
    return {
      intro: [
        'Radio waves at 869 MHz normally reach a few tens of kilometres. In lifted conditions (temperature inversions, tropospheric ducting) they can travel hundreds of kilometres, so a ' + lh + '+ km hop between two repeaters can be real.',
        'This tab shows when that happened, which links opened, and how sure we are of each link.',
      ],
      rules: [
        'Flood packets only, and only hops that are next to each other in a path (no gaps bridged).',
        'Each hop prefix must be at least ' + pb + ' bytes and match exactly one known key (including hidden ones), and that node must be a positioned repeater or room server.',
        'A link counts from ' + lh + ' km. Links over ' + mx + ' km are dropped as implausible positions.',
        'A lifted hour has at least ' + lp + ' packets with a long hop and at least ' + lhe + ' distinct links after the ' + hd + ' nodes with the most links in that hour are left out, so one mobile or misplaced node cannot lift an hour. Bars show that link count.',
        'Lifted hours with gaps of up to ' + gap + ' hours between them form one opening period. Hours are UTC; times are shown in your own time zone.',
      ],
      labels: [
        'Persistent: heard on at least ' + pmin + ' of the last ' + pwin + ' days. Most likely a mobile node or a node with a stale position, not an opening. Shown dashed, and left out of the bars and openings.',
        'Suspect: in at least ' + Math.round(ssh * 100) + '% of at least ' + smh + ' hours, one end had no neighbour under ' + snk + ' km. Often a moved or ship-borne node, sometimes a real far node. Shown dotted and kept in the list; "Hide suspect" hides them.',
        'Packets, first and last heard are totals since the link was first tracked, not counts inside the window.',
      ],
    };
  }

  // ── DOM helpers (textContent only) ────────────────────────────────────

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

  function nodeHref(key) { return HEX64.test(key) ? '#/nodes/' + key : ''; }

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

  // watchMedia calls cb(matches) when the query's answer changes; returns
  // the unsubscribe.
  function watchMedia(q, cb) {
    var mq = null;
    try { mq = root.matchMedia ? root.matchMedia(q) : null; } catch (e) { mq = null; }
    if (!mq) return function () {};
    var fn = function (ev) { cb(!!(ev ? ev.matches : mq.matches)); };
    if (mq.addEventListener) mq.addEventListener('change', fn);
    else if (mq.addListener) mq.addListener(fn);
    return function () {
      if (mq.removeEventListener) mq.removeEventListener('change', fn);
      else if (mq.removeListener) mq.removeListener(fn);
    };
  }

  function reducedMotion() { return media('(prefers-reduced-motion: reduce)'); }

  // Each render() is one mount; a timer or answer of an older mount (the
  // tab left and opened again) sees a newer mountGen and stops.
  var mountGen = 0;

  // ── render ────────────────────────────────────────────────────────────

  // render draws the tab into el from fetchJSON(path, opts), the app's
  // api() in the page. Answers after the user left the tab (current()
  // false) or after a newer request are dropped. deps (tests): getHash,
  // setHash, urlState, narrow, coarse, now, fmt, tz, makeMap, doc.
  function render(el, fetchJSON, current, deps) {
    deps = deps || {};
    var doc = deps.doc || root.document;
    var h = mk(doc);
    var getHash = deps.getHash || function () { return root.location ? root.location.hash : ''; };
    var setHash = deps.setHash || defaultSetHash;
    var urlState = deps.urlState || root.URLState;
    var now = deps.now || function () { return Date.now(); };
    var fmt = deps.fmt !== undefined ? deps.fmt : (typeof root.formatChartAxisLabel === 'function' ? root.formatChartAxisLabel : null);
    var tz = deps.tz !== undefined ? deps.tz : function () {
      return typeof root.getTimestampTimezone === 'function' ? root.getTimestampTimezone() : 'local';
    };
    var narrow = deps.narrow != null ? deps.narrow : media(NARROW_QUERY);
    var coarse = deps.coarse != null ? deps.coarse : media(COARSE_QUERY);
    var watch = deps.watchMedia || watchMedia;
    var makeMap = deps.makeMap || defaultMakeMap;
    var setT = deps.setTimeout || function (fn, ms) { return setTimeout(fn, ms); };
    var clearT = deps.clearTimeout || function (id) { clearTimeout(id); };
    var unwatch = [];
    var mine = ++mountGen;
    var live = function () { return mine === mountGen && el.isConnected !== false && (!current || current()); };

    var st = {
      view: parseView(hashParams(getHash)),
      data: null,        // the window's answer (timeline, openings)
      range: null,       // the selected opening's answer (lists, map)
      shown: null,       // the answer the lists and map were last drawn from
      gen: 0, rangeGen: 0, windowPath: '', windowWin: '',
      summaryGen: 0, linkSummary: null,
      directory: null, truncated: false, names: new Map(), pickerGen: 0,
      map: null, layerByKey: Object.create(null), rowByKey: Object.create(null),
      cardByKey: Object.create(null), edgeByKey: Object.create(null), bands: [], timer: null, ui: null,
    };

    function writeUrl() {
      if (!urlState || !live()) return;
      try {
        var nh = urlState.updateHashParams(viewParams(st.view), getHash());
        if (nh !== getHash()) setHash(nh);
      } catch (e) { /* URL sync is best effort */ }
    }
    function setView(patch) {
      Object.keys(patch).forEach(function (k) { st.view[k] = patch[k]; });
      writeUrl();
    }

    // busy: a user action waits for its answer.
    function busy() { return !!st.ui && !!(st.ui.wrap.getAttribute('aria-busy') || st.ui.rows.getAttribute('aria-busy')); }

    // The answer the lists and map show: the opening's own while one is
    // selected and loaded, else the window's. While a new one loads they keep
    // the last one. null: not loaded, which is not the same as no links.
    function listData() {
      if (busy()) return st.shown;
      if (st.view.open && st.range) return st.range;
      return st.windowPath === requestPath(st.view) ? st.data : null;
    }

    // The whole-window maximum has its own identity: sort and the selected
    // opening do not change it. Do not let a range response supply it, or a
    // sort-only range request cancel a still useful whole-window summary.
    function summaryKey() { return st.view.win + ':' + st.view.nodes.join(','); }

    function acceptLinkSummary(d, key) {
      st.linkSummary = { key: key, link: d.longestLink, loading: historyLoading(d) };
    }

    // While an opening is selected, the existing from/to request owns its
    // lists and map. A node-filter action also needs the whole-window max;
    // read it separately without replacing the timeline or opening's data.
    function fetchLinkSummary() {
      var my = ++st.summaryGen, key = summaryKey(), path = requestPath(st.view);
      st.linkSummary = { key: key, pending: true };
      drawStatus();
      return Promise.resolve().then(function () {
        return fetchJSON(path, { ttl: CACHE_TTL_MS });
      }).then(function (d) {
        if (my !== st.summaryGen || !live() || key !== summaryKey()) return;
        acceptLinkSummary(d, key);
        drawStatus();
      }, function () {
        if (my !== st.summaryGen || !live() || key !== summaryKey()) return;
        st.linkSummary = { key: key, error: true };
        drawStatus();
      });
    }

    // fetchWindow: bust skips the cached answer (a refresh while the
    // server is still loading its history).
    function fetchWindow(bust) {
      var my = ++st.gen;
      var path = requestPath(st.view);
      return Promise.resolve().then(function () {
        return fetchJSON(path, bust ? { ttl: CACHE_TTL_MS, bust: true } : { ttl: CACHE_TTL_MS });
      }).then(function (d) {
        if (my !== st.gen || !live()) return null;
        st.windowPath = path;
        st.windowWin = st.view.win;
        // A current complete window answer supersedes any summary-only read.
        ++st.summaryGen;
        acceptLinkSummary(d, summaryKey());
        return d;
      }, function (err) {
        if (my === st.gen && live()) throw err;
        return null;
      });
    }

    function fetchRange(opening) {
      var p = rangePath(opening, st.view);
      var my = ++st.rangeGen;
      if (!p) return Promise.resolve(null);
      return Promise.resolve().then(function () {
        return fetchJSON(p, { ttl: CACHE_TTL_MS });
      }).then(function (d) { return my === st.rangeGen && live() ? d : null; }, function (err) {
        if (my === st.rangeGen && live()) throw err;
        return null;
      });
    }

    // ── shell ──
    el.textContent = '';
    el.appendChild(h('div', 'text-center text-muted prop-an-loading', 'Loading…'));

    function buildShell() {
      var ui = {};
      var wrap = h('div', 'prop-an');
      wrap.setAttribute('data-prop-tab', '1');
      wrap.appendChild(h('p', 'prop-an-intro', 'Long links heard in lifted conditions (tropospheric ducting): when they opened, and which links they were.'));
      var notice = h('p', 'prop-an-scope-notice', 'This tab is network-wide: the Region, Area and Danish area filters and the time window above do not apply here. Pick the window below.');
      notice.setAttribute('role', 'note');
      wrap.appendChild(notice);

      var wins = h('div', 'prop-an-win');
      wins.setAttribute('role', 'group');
      wins.setAttribute('aria-label', 'Propagation window');
      ui.winBtns = WINDOWS.map(function (w) {
        var b = h('button', 'prop-an-win-btn', w.label);
        b.type = 'button';
        b.setAttribute('data-win', w.key);
        b.addEventListener('click', function () { selectWindow(w.key); });
        wins.appendChild(b);
        return b;
      });
      wrap.appendChild(wins);

      ui.status = h('p', 'prop-an-status');
      ui.status.setAttribute('role', 'status');
      ui.caveat = h('p', 'prop-an-caveat');
      ui.caveat.hidden = true;
      wrap.appendChild(ui.status);
      wrap.appendChild(ui.caveat);

      var tl = h('section', 'prop-an-section prop-an-timeline-sec');
      tl.appendChild(h('h3', 'prop-an-h', 'Hours'));
      ui.timeline = h('div', 'prop-an-timeline');
      tl.appendChild(ui.timeline);
      ui.axis = h('div', 'prop-an-axis');
      tl.appendChild(ui.axis);
      ui.legend = h('p', 'prop-an-legend');
      tl.appendChild(ui.legend);
      wrap.appendChild(tl);

      var op = h('section', 'prop-an-section prop-an-openings-sec');
      op.appendChild(h('h3', 'prop-an-h', 'Opening periods'));
      ui.cards = h('div', 'prop-an-cards');
      op.appendChild(ui.cards);
      ui.selected = h('div', 'prop-an-selected');
      ui.selected.hidden = true;
      op.appendChild(ui.selected);
      wrap.appendChild(op);

      var mp = h('section', 'prop-an-section prop-an-map-sec');
      mp.appendChild(h('h3', 'prop-an-h', 'Map'));
      ui.mapToggle = h('button', 'prop-an-map-toggle');
      ui.mapToggle.type = 'button';
      ui.mapToggle.addEventListener('click', function () { setMapOpen(!st.view.map); });
      ui.mapToggle.hidden = !narrow;
      mp.appendChild(ui.mapToggle);
      ui.mapBox = h('div', 'prop-an-map');
      ui.mapBox.id = 'propAnMap';
      ui.mapToggle.setAttribute('aria-controls', 'propAnMap');
      mp.appendChild(ui.mapBox);
      wrap.appendChild(mp);

      var ls = h('section', 'prop-an-section prop-an-links-sec');
      ls.appendChild(h('h3', 'prop-an-h', 'Long links'));
      buildLinkControls(ui, ls);
      var sw = h('div', 'prop-an-list-switch');
      sw.setAttribute('role', 'group');
      sw.setAttribute('aria-label', 'Which links');
      ui.listBtns = LISTS.map(function (l) {
        var b = h('button', 'prop-an-list-btn');
        b.type = 'button';
        b.setAttribute('data-list', l.key);
        b.addEventListener('click', function () { selectList(l.key); });
        sw.appendChild(b);
        return b;
      });
      ls.appendChild(sw);
      var noiseLbl = h('label', 'prop-an-noise');
      ui.noise = h('input');
      ui.noise.type = 'checkbox';
      ui.noise.className = 'prop-an-noise-input';
      ui.noise.addEventListener('change', function () { setNoise(ui.noise.checked ? 'hide' : 'show'); });
      noiseLbl.appendChild(ui.noise);
      noiseLbl.appendChild(h('span', '', 'Hide suspect links'));
      ls.appendChild(noiseLbl);
      ls.appendChild(h('p', 'prop-an-note prop-an-totals-note', 'Packets, first and last heard are totals since the link was first tracked, not counts in the window.'));
      ui.rows = h('ul', 'prop-an-rows');
      ls.appendChild(ui.rows);
      wrap.appendChild(ls);

      var det = h('details', 'prop-an-how');
      det.appendChild(h('summary', 'prop-an-how-sum', 'How we filter'));
      ui.how = h('div', 'prop-an-how-body');
      det.appendChild(ui.how);
      wrap.appendChild(det);

      el.textContent = '';
      el.appendChild(wrap);
      ui.wrap = wrap;
      st.ui = ui;
    }

    function buildLinkControls(ui, section) {
      var controls = h('div', 'prop-an-controls');
      var label = h('label', '', 'Sort links ');
      ui.sort = h('select', 'prop-an-sort');
      [['packets', 'Most packets'], ['km', 'Longest first']].forEach(function (item) {
        var option = h('option', '', item[1]);
        option.value = item[0];
        ui.sort.appendChild(option);
      });
      ui.sort.value = st.view.sort;
      ui.sort.addEventListener('change', function () { changeLinks({ sort: ui.sort.value }); });
      label.appendChild(ui.sort);
      controls.appendChild(label);

      ui.mine = h('button', 'prop-an-mine', 'My nodes');
      ui.mine.type = 'button';
      ui.mine.addEventListener('click', pickMine);
      controls.appendChild(ui.mine);
      var searchLabel = h('label', '', 'Find a repeater or room server ');
      ui.search = h('input', 'prop-an-search');
      ui.search.type = 'search';
      ui.search.placeholder = 'Name or key prefix';
      ui.search.addEventListener('input', searchNodes);
      searchLabel.appendChild(ui.search);
      controls.appendChild(searchLabel);
      section.appendChild(controls);
      ui.results = h('div', 'prop-an-results');
      ui.chips = h('div', 'prop-an-chips');
      ui.message = h('p', 'prop-an-note');
      ui.message.setAttribute('role', 'status');
      section.appendChild(ui.results);
      section.appendChild(ui.chips);
      section.appendChild(ui.message);
      ui.directoryNote = h('p', 'prop-an-note');
      section.appendChild(ui.directoryNote);
    }

    // Load the network-wide relay rosters only on demand. Search and My
    // nodes share them, including pages after the first node-list response.
    // /nodes takes one exact role; bulk paginated requests for each of the
    // supported relay roles (including the legacy room_server spelling)
    // avoid loading unrelated companions and sensors into the directory.
    function directory() {
      if (!st.directory) {
        var fetchNodes = deps.fetchAllNodes || root.fetchAllNodes;
        var roles = ['repeater', 'room', 'room_server'];
        st.directory = Promise.all(roles.map(function (role) {
          return fetchNodes('&role=' + role + '&geoFilter=0', { ttl: CACHE_TTL_MS });
        })).then(function (responses) {
          st.truncated = responses.some(function (data) { return !!data.truncated; });
          responses.forEach(function (data, i) {
            list(data.nodes).forEach(function (node) {
              var key = str(node.public_key).toLowerCase();
              if (node.role === roles[i] && HEX64.test(key)) st.names.set(key, str(node.name));
            });
          });
          return st.names;
        }).catch(function (err) { st.directory = null; throw err; });
      }
      return st.directory;
    }

    function withDirectory(fn) {
      var gen = ++st.pickerGen;
      st.ui.message.textContent = 'Loading repeaters and room servers…';
      directory().then(function (names) {
        if (!live() || gen !== st.pickerGen) return;
        st.ui.message.textContent = '';
        if (st.truncated) st.ui.directoryNote.textContent = 'Only part of the repeater and room server directory is loaded. Search and My nodes use the loaded nodes.';
        fn(names);
      }, function () {
        if (live() && gen === st.pickerGen) st.ui.message.textContent = 'Could not load repeaters and room servers. Try again.';
      });
    }

    function pickMine() {
      st.ui.search.value = '';
      st.ui.results.textContent = '';
      var myNodes = deps.myNodes || root.MyNodes;
      if (!myNodes.list().length) {
        ++st.pickerGen;
        st.ui.message.textContent = 'No saved repeaters or room servers in My Mesh.';
        return;
      }
      withDirectory(function (names) {
        var saved = myNodes.list().map(function (n) { return str(n.pubkey).trim().toLowerCase(); }).filter(function (k) { return names.has(k); });
        if (!saved.length) {
          st.ui.message.textContent = st.truncated ? 'No saved repeaters or room servers found in the loaded directory.' : 'No saved repeaters or room servers in My Mesh.';
          return;
        }
        changeLinks({ nodes: nodeKeys(saved) });
        if (saved.length > MAX_NODES) st.ui.message.textContent = 'Showing the first ' + MAX_NODES + ' saved relay nodes.';
      });
    }

    function searchNodes() {
      var ui = st.ui;
      var query = str(ui.search.value).trim().toLowerCase();
      ++st.pickerGen;
      ui.results.textContent = '';
      ui.message.textContent = '';
      if (!query) return;
      withDirectory(function (names) {
        var count = 0;
        for (var entry of names) {
          const key = entry[0], name = entry[1];
          if (st.view.nodes.includes(key) || (!key.startsWith(query) && !name.toLowerCase().includes(query))) continue;
          var result = h('button', 'prop-an-result', (name || 'Relay node') + ' · ' + key.slice(0, 12));
          result.type = 'button';
          result.setAttribute('data-key', key);
          result.addEventListener('click', function () {
            ui.search.value = '';
            ui.results.textContent = '';
            changeLinks({ nodes: nodeKeys(st.view.nodes.concat(key)) });
            ui.search.focus();
          });
          ui.results.appendChild(result);
          if (++count === 10) break;
        }
        if (!count) ui.message.textContent = st.truncated ? 'No matches in the loaded directory.' : 'No matching repeaters or room servers.';
      });
    }

    function drawChips() {
      var ui = st.ui;
      ui.chips.textContent = '';
      ui.search.disabled = st.view.nodes.length >= MAX_NODES;
      if (ui.search.disabled && !ui.message.textContent) ui.message.textContent = 'Up to ' + MAX_NODES + ' relay nodes can be selected.';
      if (!st.view.nodes.length) return;
      var names = new Map();
      mergeEdges(listData() || st.shown).forEach(function (e) {
        [e.from, e.to].forEach(function (end) { if (end.name) names.set(endKey(end), end.name); });
      });
      st.view.nodes.forEach(function (key) {
        var name = st.names.get(key) || names.get(key) || key.slice(0, 12);
        var chip = h('button', 'prop-an-chip', name + ' ×');
        chip.type = 'button';
        chip.title = key;
        chip.setAttribute('aria-label', 'Remove ' + name);
        chip.setAttribute('data-key', key);
        chip.addEventListener('click', function () {
          changeLinks({ nodes: st.view.nodes.filter(function (k) { return k !== key; }) });
          ui.search.focus();
        });
        ui.chips.appendChild(chip);
      });
    }

    function changeLinks(patch) {
      ++st.pickerGen;
      st.ui.results.textContent = '';
      st.ui.search.value = '';
      st.ui.message.textContent = '';
      if (patch.nodes && patch.nodes.join(',') === st.view.nodes.join(',')) {
        st.ui.message.textContent = 'These nodes are already selected.';
        return;
      }
      patch.edge = '';
      setView(patch);
      drawChips();
      if (st.view.open) {
        drawStatus();
        var range = selectOpening(st.view.open);
        return patch.nodes ? Promise.all([range, fetchLinkSummary()]) : range;
      }
      return loadWindow();
    }

    // ── drawing ──

    // drawWindowButtons: only the windows the server serves whole, and
    // the selected one in any case (a deep link to a longer one).
    function drawWindowButtons() {
      var offered = offeredWindows(st.data).map(function (w) { return w.key; });
      st.ui.winBtns.forEach(function (b) {
        var key = b.getAttribute('data-win'), on = key === st.view.win;
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
        b.classList.toggle('active', on);
        b.hidden = !on && offered.indexOf(key) < 0;
      });
    }

    function drawStatus() {
      // The timeline and openings describe the whole network; the server's
      // longestLink is specific to the node selection. Sorting cannot change
      // it. Never show a previous selection's maximum as the new one, nor
      // substitute an opening's answer for the whole window's answer.
      var summary = st.linkSummary, matches = summary && summary.key === summaryKey();
      var omitLinkSummary = !matches || summary.pending || summary.error || summary.loading;
      var data = matches ? Object.assign({}, st.data, { longestLink: summary.link }) : st.data;
      var status = statusText(data, st.windowWin || st.view.win, omitLinkSummary, st.view.nodes.length > 0);
      if (matches && summary.error) status += ' · longest link unavailable (retrying on refresh)';
      st.ui.status.textContent = status;
      var c = indexCaveat(st.data, now(), fmt);
      st.ui.caveat.textContent = c;
      st.ui.caveat.hidden = !c;
    }

    function drawTimeline() {
      var m = timelineModel(st.data);
      var f = fmtTimeWith(fmt);
      st.model = m;
      var box = st.ui.timeline;
      box.textContent = '';
      var svg = svgEl(doc, 'svg', { viewBox: '0 0 ' + m.width + ' ' + m.height, preserveAspectRatio: 'none', 'class': 'prop-an-svg', role: 'img' });
      var lifted = m.bars.filter(function (b) { return b.lifted; }).length;
      svg.setAttribute('aria-label', 'Long links per hour, ' + m.n + ' hours, ' + plural(lifted, 'lifted hour', 'lifted hours'));
      st.bands = [];
      m.bands.forEach(function (b) {
        var r = svgEl(doc, 'rect', { x: b.x, y: 0, width: b.w, height: m.height, 'class': 'prop-an-band' + (b.key === st.view.open ? ' prop-an-band-selected' : '') });
        r.setAttribute('data-open', b.key);
        var t = svgEl(doc, 'title');
        t.textContent = 'Opening period ' + rangeText(m.bars[b.i0].hour, hourEnd(m.bars[b.i1].hour), fmt, tz);
        r.appendChild(t);
        svg.appendChild(r);
        st.bands.push(r);
      });
      m.bars.forEach(function (b) {
        if (!b.h) return;
        var r = svgEl(doc, 'rect', { x: b.x, y: b.y, width: b.w, height: b.h, 'class': 'prop-an-bar' + (b.lifted ? ' prop-an-bar-lifted' : '') });
        var t = svgEl(doc, 'title');
        t.textContent = f(b.hour) + ': ' + plural(b.hubEdges, 'link', 'links') + ', ' + plural(b.packets, 'packet', 'packets') + ' with a long hop' +
          (b.maxKm ? ', longest ' + kmText(b.maxKm) : '') + (b.lifted ? ' (lifted)' : '');
        r.appendChild(t);
        svg.appendChild(r);
      });
      svg.appendChild(svgEl(doc, 'line', { x1: 0, x2: m.width, y1: m.threshold.y, y2: m.threshold.y, 'class': 'prop-an-threshold' }));
      svg.addEventListener('click', function (ev) {
        var t = ev.target;
        var key = t && t.getAttribute && t.getAttribute('data-open');
        if (!key) {
          var rect = svg.getBoundingClientRect ? svg.getBoundingClientRect() : null;
          if (!rect || !rect.width) return;
          key = nearestOpening(m, (ev.clientX - rect.left) / rect.width);
        }
        if (key) selectOpening(key);
      });
      box.appendChild(svg);
      st.ui.svg = svg;
      st.ui.axis.textContent = '';
      if (m.n) {
        st.ui.axis.appendChild(h('span', 'prop-an-axis-start', f(m.bars[0].hour)));
        st.ui.axis.appendChild(h('span', 'prop-an-axis-end', f(m.bars[m.n - 1].hour)));
      }
      var rules = obj(obj(st.data).rules);
      st.ui.legend.textContent = 'Bar height: distinct long links in the hour, without the ' + (pos(rules.hubDrop) || 2) +
        ' busiest nodes. Coloured bars: lifted hours (at least ' + (pos(rules.liftedMinPackets) || 10) + ' packets and ' +
        (pos(rules.liftedMinHubEdges) || 5) + ' links, the dashed line). Shaded: opening periods; click or tap one to select it.';
    }

    function drawCards() {
      var box = st.ui.cards;
      box.textContent = '';
      st.cardByKey = Object.create(null);
      var ops = list(obj(st.data).openings);
      if (!ops.length) {
        box.appendChild(h('p', 'prop-an-empty prop-an-no-openings', 'No opening periods in this window.'));
        return;
      }
      // Newest first: the server lists them oldest first.
      ops.slice().reverse().forEach(function (o) {
        var c = openingCard(o, fmt, tz);
        if (!c.key) return;
        var b = h('button', 'prop-an-card');
        b.type = 'button';
        b.setAttribute('data-open', c.key);
        b.setAttribute('aria-pressed', c.key === st.view.open ? 'true' : 'false');
        if (c.key === st.view.open) b.classList.add('selected');
        b.appendChild(h('span', 'prop-an-card-when', c.when));
        b.appendChild(h('span', 'prop-an-card-dur', c.duration));
        b.appendChild(h('span', 'prop-an-card-peak', c.peak));
        b.appendChild(h('span', 'prop-an-card-links', c.links));
        b.addEventListener('click', function () { selectOpening(c.key === st.view.open ? '' : c.key); });
        box.appendChild(b);
        st.cardByKey[c.key] = b;
      });
    }

    function drawSelected() {
      var s = st.ui.selected;
      s.textContent = '';
      var o = findOpening(obj(st.data).openings, st.view.open);
      if (!o) { s.hidden = true; return; }
      var c = openingCard(o, fmt, tz);
      s.hidden = false;
      // The range is one unbreakable unit (#1296 review N2): at 360 px the
      // line wraps before it, never inside it.
      var txt = h('span', 'prop-an-selected-text', st.range ? 'Showing the links heard in the opening ' : 'Loading the opening ');
      txt.appendChild(h('span', 'prop-an-range', c.when));
      s.appendChild(txt);
      var clr = h('button', 'prop-an-clear', 'Show the whole window');
      clr.type = 'button';
      clr.addEventListener('click', function () { selectOpening(''); });
      s.appendChild(clr);
    }

    function drawListButtons() {
      var d = listData();
      st.ui.listBtns.forEach(function (b) {
        var key = b.getAttribute('data-list');
        var on = key === st.view.list;
        var n = listEdges(d, key, st.view.noise).length;
        // 0 only from an answer to the current selection.
        b.textContent = listOf(key).label + (n || (d && !busy()) ? ' (' + n + ')' : '');
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
        b.classList.toggle('active', on);
      });
      st.ui.noise.checked = st.view.noise === 'hide';
    }

    function endLink(end) {
      var href = nodeHref(end.key);
      var a = h(href ? 'a' : 'span', 'prop-an-end', end.name);
      if (href) { a.href = href; a.title = 'Open the node page to check its position'; }
      return a;
    }

    function drawRows() {
      var box = st.ui.rows;
      box.textContent = '';
      st.rowByKey = Object.create(null);
      var d = listData();
      st.shown = d;
      var rows = listEdges(d, st.view.list, st.view.noise);
      if (!rows.length && (!d || busy())) {
        box.appendChild(h('li', 'prop-an-empty prop-an-links-pending', busy() ? 'Loading links…' : 'The links are not loaded.'));
        return;
      }
      if (!rows.length) {
        var none = st.view.list === 'top' ? 'No long links in this window.' :
          (st.view.list === 'suspect' ? 'No suspect links in this window.' : 'No persistent links in this window.');
        if (st.view.nodes.length) none = 'No ' + (st.view.list === 'top' ? 'long' : st.view.list) + ' links for the selected nodes.';
        box.appendChild(h('li', 'prop-an-empty prop-an-no-links', none));
        return;
      }
      rows.forEach(function (e) {
        var r = edgeRow(e, fmt);
        var li = h('li', 'prop-an-row');
        li.setAttribute('data-edge', r.key);
        var l1 = h('div', 'prop-an-row-names');
        l1.appendChild(endLink(r.a));
        l1.appendChild(h('span', 'prop-an-sep', ' ↔ '));
        l1.appendChild(endLink(r.b));
        if (r.suspect) l1.appendChild(h('span', 'prop-an-badge prop-an-badge-suspect', 'Suspect'));
        if (r.persistent) l1.appendChild(h('span', 'prop-an-badge prop-an-badge-persistent', 'Persistent'));
        li.appendChild(l1);
        var l2 = h('div', 'prop-an-row-meta');
        [r.km, r.packets, r.lastSeen, r.days, r.snr].forEach(function (t, i) {
          if (i) l2.appendChild(h('span', 'prop-an-dot', ' · '));
          l2.appendChild(h('span', 'prop-an-meta', t));
        });
        li.appendChild(l2);
        var show = h('button', 'prop-an-show', 'Show on map');
        show.type = 'button';
        show.addEventListener('click', function () { selectEdge(r.key === st.view.edge ? '' : r.key, true); });
        li.appendChild(show);
        box.appendChild(li);
        st.rowByKey[r.key] = { li: li, show: show };
      });
      markSelectedRow();
    }

    function markSelectedRow() {
      Object.keys(st.rowByKey).forEach(function (k) {
        var on = k === st.view.edge, row = st.rowByKey[k];
        row.li.classList.toggle('selected', on);
        row.show.setAttribute('aria-pressed', on ? 'true' : 'false');
        row.show.textContent = on ? 'Shown on map' : 'Show on map';
      });
    }

    function drawHow() {
      var box = st.ui.how;
      box.textContent = '';
      var n = filterNotes(obj(st.data).rules);
      n.intro.forEach(function (t) { box.appendChild(h('p', '', t)); });
      var ul = h('ul', 'prop-an-how-rules');
      n.rules.forEach(function (t) { ul.appendChild(h('li', '', t)); });
      box.appendChild(ul);
      n.labels.forEach(function (t) { box.appendChild(h('p', '', t)); });
    }

    // ── map ──

    function mapVisible() { return !narrow || st.view.map; }

    function drawMapToggle() {
      st.ui.mapToggle.hidden = !narrow;
      st.ui.mapToggle.textContent = st.view.map ? 'Hide map' : 'Show map';
      st.ui.mapToggle.setAttribute('aria-expanded', mapVisible() ? 'true' : 'false');
      st.ui.mapBox.hidden = !mapVisible();
    }

    // A rotation or resize across the breakpoint updates the toggle and the
    // map without opening the tab again.
    function onLayout() {
      if (!live()) { unwatchAll(); return; }
      if (!st.ui) return;
      drawMapToggle();
      if (!mapVisible()) return;
      var fresh = !st.map;
      drawMap(true);
      if (!fresh && st.map) st.map.resize();
    }

    function unwatchAll() { unwatch.splice(0).forEach(function (f) { f(); }); }

    function watchLayout() {
      unwatch.push(watch(NARROW_QUERY, function (v) { narrow = v; onLayout(); }));
      unwatch.push(watch(COARSE_QUERY, function (v) { coarse = v; }));
    }

    function ensureMap() {
      if (st.map || !mapVisible()) return st.map;
      try {
        st.map = makeMap({ el: st.ui.mapBox, coarse: coarse, live: live });
      } catch (e) {
        st.map = null;
      }
      return st.map;
    }

    function drawMap(fit) {
      if (!mapVisible()) return;
      var m = ensureMap();
      if (!m) return;
      m.clear();
      st.layerByKey = Object.create(null);
      st.edgeByKey = edgeIndex(listData());
      var edges = mapEdges(listData(), st.view.noise);
      var pts = [];
      edges.forEach(function (e) {
        var k = edgeKey(e);
        var a = obj(e.from), b = obj(e.to);
        if (typeof a.lat !== 'number' || typeof a.lon !== 'number' || typeof b.lat !== 'number' || typeof b.lon !== 'number') return;
        var tip = h('div', 'prop-an-tip');
        tip.appendChild(h('div', 'prop-an-tip-names', endName(a) + ' ↔ ' + endName(b)));
        tip.appendChild(h('div', 'prop-an-tip-meta', kmText(e.km) + ' · ' + plural(pos(e.packets), 'packet', 'packets') + ' in total'));
        st.layerByKey[k] = m.addEdge({
          key: k, a: [num(a.lat), num(a.lon)], b: [num(b.lat), num(b.lon)],
          weight: strokeWidth(e.packets), className: edgeClass(e, k === st.view.edge), tooltip: tip,
          onClick: function () { selectEdge(k === st.view.edge ? '' : k, false); },
        });
        pts.push([num(a.lat), num(a.lon)], [num(b.lat), num(b.lon)]);
      });
      // Only an explicit selection moves the view; a refresh or a list
      // change keeps the user's pan and zoom.
      if (!fit) return;
      if (st.view.edge && st.layerByKey[st.view.edge]) m.focus(st.layerByKey[st.view.edge]);
      else if (pts.length) m.fit(pts);
      else m.home();
    }

    function markSelectedEdge() {
      var m = st.map;
      if (!m) return;
      Object.keys(st.layerByKey).forEach(function (k) {
        var e = st.edgeByKey[k];
        m.setClass(st.layerByKey[k], edgeClass(e, k === st.view.edge));
      });
      if (st.view.edge && st.layerByKey[st.view.edge]) m.focus(st.layerByKey[st.view.edge]);
    }

    // ── actions ──

    function drawLists(fit) {
      drawSelected();
      drawListButtons();
      drawRows();
      drawMap(fit);
    }

    function drawAll() {
      drawChips();
      drawWindowButtons();
      drawStatus();
      drawTimeline();
      drawCards();
      drawMapToggle();
      drawHow();
      drawLists(true);
    }

    function selectWindow(key) {
      if (key === st.view.win || !windowOf(key)) return;
      setView({ win: key, open: '', edge: '' });
      st.range = null;
      return loadWindow();
    }

    // A user action owns both data requests and both busy indicators. In
    // particular, choosing an opening supersedes an in-flight window
    // refresh before that refresh can start a competing opening request.
    function beginDataAction() {
      ++st.gen;
      ++st.rangeGen;
      st.ui.wrap.removeAttribute('aria-busy');
      st.ui.rows.removeAttribute('aria-busy');
    }

    // showBusy marks a data request on box. The shown links stay until the
    // answer draws; an empty list says that links are loading.
    function showBusy(box) {
      box.setAttribute('aria-busy', 'true');
      drawSelected();
      drawListButtons();
      if (!Object.keys(st.rowByKey).length) drawRows();
    }

    // A link picked from the previous answer may be missing in the new one.
    function dropMissingEdge() {
      if (st.view.edge && !findEdge(listData(), st.view.edge)) setView({ edge: '' });
    }

    function loadWindow() {
      beginDataAction();
      ++st.summaryGen;
      drawWindowButtons();
      drawStatus();
      Object.keys(st.cardByKey).forEach(function (k) {
        st.cardByKey[k].disabled = st.windowWin !== st.view.win;
      });
      showBusy(st.ui.wrap);
      return fetchWindow().then(function (d) {
        if (!d) return;
        st.ui.wrap.removeAttribute('aria-busy');
        st.data = d;
        dropMissingEdge();
        drawAll();
      }, loadFailed);
    }

    // selectOpening: one from/to request for the opening's own lists
    // (a small opening's links can miss a window's top 50); '' clears.
    function selectOpening(key) {
      var o = key ? findOpening(obj(st.data).openings, key) : null;
      if (key && (!o || st.windowWin !== st.view.win)) return Promise.resolve();
      beginDataAction();
      setView({ open: o ? key : '', edge: '' });
      st.range = null;
      Object.keys(st.cardByKey).forEach(function (k) {
        var on = k === st.view.open, b = st.cardByKey[k];
        b.classList.toggle('selected', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      // SVG elements: className is an SVGAnimatedString, so the class
      // attribute is set whole.
      st.bands.forEach(function (r) {
        var on = r.getAttribute('data-open') === st.view.open;
        r.setAttribute('class', 'prop-an-band' + (on ? ' prop-an-band-selected' : ''));
      });
      if (!o) {
        if (st.windowPath !== requestPath(st.view)) return loadWindow();
        drawLists(true);
        return Promise.resolve();
      }
      showBusy(st.ui.rows);
      return fetchRange(o).then(function (d) {
        if (!d) return;
        st.ui.rows.removeAttribute('aria-busy');
        st.range = d;
        dropMissingEdge();
        drawChips();
        drawLists(true);
      }, function () {
        if (!live()) return;
        st.ui.rows.removeAttribute('aria-busy');
        // The window's lists show if they are loaded for this selection;
        // the line says the opening failed.
        drawListButtons();
        drawRows();
        drawMap(true);
        st.ui.selected.textContent = '';
        st.ui.selected.hidden = false;
        st.ui.selected.appendChild(h('span', 'prop-an-error', listData() ?
          'Could not load that opening; showing the whole window.' : 'Could not load that opening.'));
        var clear = h('button', 'prop-an-clear', 'Show the whole window');
        clear.type = 'button';
        clear.addEventListener('click', function () { selectOpening(''); });
        st.ui.selected.appendChild(clear);
      });
    }

    function selectList(key) {
      if (!listOf(key) || key === st.view.list) return;
      setView({ list: key });
      drawListButtons();
      drawRows();
    }

    function setNoise(noise) {
      setView({ noise: noise });
      if (st.view.edge) {
        var e = findEdge(listData(), st.view.edge);
        if (noise === 'hide' && e && e.suspect && !e.persistent) setView({ edge: '' });
      }
      drawListButtons();
      drawRows();
      drawMap(false);
    }

    function setMapOpen(open) {
      setView({ map: !!open });
      drawMapToggle();
      if (mapVisible()) {
        var fresh = !st.map;
        drawMap(true);
        if (!fresh && st.map) st.map.resize();
      }
    }

    // selectEdge highlights one link on the map ('' clears). From a row on
    // a phone the map opens and is brought into view.
    function selectEdge(key, fromRow) {
      setView({ edge: key });
      markSelectedRow();
      if (key && fromRow && narrow && !st.view.map) { setMapOpen(true); }
      else markSelectedEdge();
      if (key && fromRow) revealMap();
    }

    // revealMap scrolls the map into view when it is off screen (a row far
    // below it was picked).
    function revealMap() {
      var box = st.ui.mapBox;
      if (!box.scrollIntoView || !box.getBoundingClientRect) return;
      var r = box.getBoundingClientRect(), vh = root.innerHeight || 0;
      if (vh && r.top >= 0 && r.bottom <= vh) return;
      box.scrollIntoView({ block: 'center', behavior: reducedMotion() ? 'auto' : 'smooth' });
    }

    function loadFailed() {
      if (!live()) return;
      if (st.timer) { clearT(st.timer); st.timer = null; }
      unwatchAll();
      if (st.map) { st.map.destroy(); st.map = null; }
      el.textContent = '';
      var box = h('div', 'text-center text-muted prop-an-error');
      box.setAttribute('role', 'alert');
      box.appendChild(h('p', '', 'Could not load the propagation data.'));
      var retry = h('button', 'prop-an-retry', 'Try again');
      retry.type = 'button';
      retry.addEventListener('click', function () { render(el, fetchJSON, current, deps); });
      box.appendChild(retry);
      el.appendChild(box);
    }

    // ── refresh ──

    function schedule() {
      if (st.timer) clearT(st.timer);
      st.timer = setT(refresh, historyLoading(st.data) ? LOADING_REFRESH_MS : REFRESH_MS);
    }

    function refresh() {
      st.timer = null;
      if (!live()) { unwatchAll(); if (st.map) st.map.destroy(); return; }
      var hidden = doc && doc.visibilityState === 'hidden';
      // An interaction already owns the next draw. A timer must not take its
      // request generation and strand the controls in a loading state.
      if (hidden || busy()) { schedule(); return; }
      fetchWindow(historyLoading(st.data)).then(function (d) {
        if (!d) return;
        st.data = d;
        if (st.view.open && !findOpening(d.openings, st.view.open)) { st.view.open = ''; st.range = null; writeUrl(); }
        drawWindowButtons();
        drawStatus();
        drawTimeline();
        drawCards();
        if (st.view.open) {
          var o = findOpening(d.openings, st.view.open);
          return fetchRange(o).then(function (r) { if (r) { st.range = r; drawLists(false); } });
        }
        drawLists(false);
      }).then(function () { if (live()) schedule(); }, function () { if (live()) schedule(); });
    }

    return fetchWindow().then(function (d) {
      if (!d) return;
      st.data = d;
      buildShell();
      watchLayout();
      // A deep-linked opening or link that is not in the data is dropped.
      var o = findOpening(d.openings, st.view.open);
      if (st.view.open && !o) st.view.open = '';
      writeUrl();
      drawChips();
      drawWindowButtons();
      drawStatus();
      drawTimeline();
      drawCards();
      drawMapToggle();
      drawHow();
      schedule();
      if (o) {
        var wantEdge = st.view.edge;
        st.view.edge = '';
        var pending = selectOpening(st.view.open);
        var openingGen = st.rangeGen;
        return pending.then(function () {
          if (!live() || openingGen !== st.rangeGen) return;
          if (wantEdge && findEdge(listData(), wantEdge)) selectEdge(wantEdge, false);
          else writeUrl();
        });
      }
      dropMissingEdge();
      drawLists(true);
    }, loadFailed);
  }

  // ── the browser's map (Leaflet) ───────────────────────────────────────

  // defaultMakeMap: Leaflet in o.el with the node maps' tiles. On a coarse
  // pointer one finger does not drag the map, so the page scrolls past it;
  // zoom is on the +/− buttons. Edge colours come from CSS classes
  // (style.css, --prop-*), so a theme change repaints without a redraw.
  function defaultMakeMap(o) {
    var L = root.L;
    if (!L || !o.el) throw new Error('no Leaflet');
    var map = L.map(o.el, { zoomControl: true, scrollWheelZoom: false, dragging: !o.coarse, tap: false, zoomSnap: 0.25, attributionControl: false });
    var tiles = null;
    function applyTiles() {
      if (tiles) { try { map.removeLayer(tiles); } catch (e) { /* gone */ } }
      tiles = root._applyTilesToNodeMap ? root._applyTilesToNodeMap(map) : null;
    }
    applyTiles();
    var unwatch = null;
    if (root.ThemeWatch && root.ThemeWatch.watch && root.document) {
      unwatch = root.ThemeWatch.watch(function () { return root.document.documentElement.getAttribute('data-theme') || ''; }, function () {
        if (o.live && !o.live()) { if (unwatch) unwatch(); return; }
        applyTiles();
      });
    }
    var group = L.featureGroup().addTo(map);
    map.setView([56, 11], 5);
    return {
      leaflet: map,
      clear: function () { group.clearLayers(); },
      addEdge: function (e) {
        var line = L.polyline([e.a, e.b], { weight: e.weight, className: e.className, interactive: true });
        line.bindTooltip(e.tooltip, { sticky: true });
        line.on('click', e.onClick);
        line.addTo(group);
        [e.a, e.b].forEach(function (p) {
          L.circleMarker(p, { radius: 4, className: 'prop-an-end-dot', interactive: false }).addTo(group);
        });
        return line;
      },
      setClass: function (line, cls) {
        var p = line && line.getElement ? line.getElement() : null;
        if (p) p.setAttribute('class', cls + ' leaflet-interactive');
        if (line && line.options) line.options.className = cls;
      },
      focus: function (line) {
        if (!line) return;
        if (line.bringToFront) line.bringToFront();
        try { map.fitBounds(line.getBounds(), { padding: [30, 30], maxZoom: 9 }); } catch (e) { /* no layout */ }
      },
      fit: function (pts) { try { map.fitBounds(pts, { padding: [20, 20], maxZoom: 8 }); } catch (e) { /* no layout */ } },
      home: function () { map.setView([56, 11], 5); },
      resize: function () { map.invalidateSize(); },
      destroy: function () { if (unwatch) unwatch(); try { map.remove(); } catch (e) { /* gone */ } },
    };
  }

  root.AnalyticsPropagation = {
    WINDOWS: WINDOWS, LISTS: LISTS, URL_PARAMS: URL_PARAMS, DEFAULT_WINDOW: DEFAULT_WINDOW,
    REFRESH_MS: REFRESH_MS, LOADING_REFRESH_MS: LOADING_REFRESH_MS, STROKE_MIN: STROKE_MIN, STROKE_MAX: STROKE_MAX,
    offeredWindows: offeredWindows, historyLoading: historyLoading,
    parseView: parseView, viewParams: viewParams, requestPath: requestPath, rangePath: rangePath,
    openingKey: openingKey, findOpening: findOpening,
    edgeKey: edgeKey, mergeEdges: mergeEdges, edgeIndex: edgeIndex, listEdges: listEdges, mapEdges: mapEdges, findEdge: findEdge,
    strokeWidth: strokeWidth, edgeClass: edgeClass,
    kmText: kmText, snrText: snrText, edgeRow: edgeRow, openingCard: openingCard, rangeText: rangeText,
    statusText: statusText, indexCaveat: indexCaveat,
    timelineModel: timelineModel, nearestOpening: nearestOpening, filterNotes: filterNotes,
    render: render,
  };
})(typeof window !== 'undefined' ? window : this);
