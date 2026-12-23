/* === CoreScope — node-telemetry-view.js ===
 *
 * The Telemetry view, #/nodes/{pk}/telemetry: a repeater's readings over a
 * period. Registered as page
 * 'node-telemetry' (app.js routes .../telemetry here, as it does /reach).
 *
 *   - Two requests in parallel when it opens: today's GET (the first line
 *     with the Scout, the five tiles) and the period GET; then one period
 *     GET per range, arrow or Now. A late answer is dropped (a load
 *     counter). Both through node-telemetry.js's own request, which keeps
 *     nothing, so an admin's hide shows on the next request.
 *   - Seven ranges (24 h, 7 d, 30 d, 90 d, 180 d, 365 d, All), the arrows
 *     and Now; a range that would show no more than the one before it is
 *     greyed out (from the answer's firstAt). A note says how the values
 *     were averaged (every reading, six-hour or daily averages; UTC edges,
 *     local labels).
 *   - Five topics, 12 graphs and 18 lines in the order drawn; from
 *     1100 px four to a row, from 700 px two, below that a card a topic.
 *     Every graph is the same box: its name, a one-line explanation, the
 *     latest value (a legend where it has more lines), when it came, and a
 *     plot 140 px high. Fixed axes, the transmit airtime's 10 % line
 *     and its restart marks, the footnotes (restarts, the flood
 *     share, the radio error flags as text).
 *   - Received and sent an hour: received
 *     and sent by flood and direct, with the receive errors, in one graph.
 *     Colour is the route, a dash the sent lines (legend keys too); no
 *     bands, five would hide the lines. Receive errors is also its own
 *     graph, so 18 lines draw 17 readings.
 *   - The readings table (17 columns, each reading once, in the grid's
 *     order), built only when its fold opens.
 *   - The range, the period's end and a topic in the address:
 *     ?range=&end=&topic=, through URLState and history.replaceState.
 *
 * Drawing is node-telemetry.js's (one copy): layout draws at most two
 * vertices a pixel column per line and per band, and a plot's readout
 * finds real readings by their times (nearest). Names and labels reach the
 * page through textContent, links through the href property.
 *
 * Server contract (cmd/server/gateway_telemetry_history.go):
 *   GET /api/gateway/telemetry/{pubkey}/series?range=<id>[&end=<unix s>]
 *     → { name, range, from, to, bucketSecs, firstAt, retentionDays,
 *         truncated, restarts: [t], series: [{ name, channel, latest: [t, v],
 *         points: [[t, v]] | buckets: [[start, mean, min, max, n]] }] }
 *     404 while telemetry is off, and for a repeater never collected or
 *     not public. end is the last second the period covers.
 *
 * The Telemetry button that opens it is node-telemetry.js's
 * viewButton, which nodes.js puts on the node's pages.
 *
 * One marker across the graphs and the closer look:
 *   - hovering, touching or the arrow keys on one graph move one marker
 *     through every graph at the same moment: a hairline and each line's
 *     dot, and in each graph's values each line's reading nearest that
 *     moment (found with nearest, a binary search, per line: lines read at
 *     different rates each show their own nearest). Pointer moves are
 *     coalesced to one update a frame (node-telemetry.js's interact), and
 *     an update only sets the marker's attributes and the values' text.
 *     Leaving the graph, blur and Escape clear it;
 *   - Enter or a click (a tap) looks closer around that moment: a long
 *     range opens the week around it, a week the day around it with every
 *     reading, 24 h stays (closerLook). One period GET, and a new history
 *     entry (pushState), so Back returns to the range before; the range
 *     buttons and the arrows keep replacing theirs. Back and Forward are
 *     followed in place (update, which app.js asks before it would mount
 *     the page again): one period GET, no second mount. The graph looked
 *     at keeps the focus.
 *
 * This viewer's settings, from the
 * customizer's nodeTelemetry section (Customize > Display > Telemetry view),
 * by the rule SETTINGS below:
 *   - graphs a row on a wide screen, 1, 2 or 4 (data-per-row on the grid):
 *     2 is the layout drawn between 700 and 1099 px, 1 the narrow one, at
 *     full width. A narrower screen still wins: below 1100 px no more than
 *     two a row, below 700 px a card a topic, whatever the setting says;
 *   - which graphs are shown: a hidden graph leaves the page (its box, its
 *     lines, its footnote and its table columns), a topic with none shown
 *     disappears; the marker, the keys and the focus pass over it;
 *   - the range the view opens with when its link names none; one greyed
 *     out for this repeater opens the longest range it has instead.
 *   A change to the first two is applied at once on theme-changed, from
 *   what the view holds: no request, and only the graphs whose width
 *   changed or that were not drawn are drawn. The node page's tiles do not
 *   follow "which graphs", nor do the view's own.
 */
(function (root) {
  'use strict';

  var NT = root.NodeTelemetry;
  var DAY = 86400;

  // The period GET's ranges, as the server's table has them
  // (gwHistoryRanges): span back from the end (0: All, from the first
  // reading) and bucket (0: every reading).
  var RANGES = [
    { id: '24h', label: '24 h', span: DAY, bucket: 0 },
    { id: '7d', label: '7 d', span: 7 * DAY, bucket: 0 },
    { id: '30d', label: '30 d', span: 30 * DAY, bucket: 6 * 3600 },
    { id: '90d', label: '90 d', span: 90 * DAY, bucket: DAY },
    { id: '180d', label: '180 d', span: 180 * DAY, bucket: DAY },
    { id: '365d', label: '365 d', span: 365 * DAY, bucket: DAY },
    { id: 'all', label: 'All', span: 0, bucket: DAY },
  ];
  // The range the view opens with unless the viewer chose another in
  // Customize (SETTINGS). A link's range= wins.
  var DEFAULT_RANGE = '7d';
  var GRAPH_H = 140;
  var PAD = { l: 44, r: 14, t: 10, b: 24 };
  var RESIZE_MS = 200;
  // A sensor reading shares a row of the table with the status answer
  // within this many seconds of it.
  var TABLE_JOIN_SECS = 1800;

  // ── The grid ──────────────────────────────────────

  // A line: its series (name, channel), its name in a legend, its column
  // in the table, its colour (c1, c2: line 1 and 2; flood, direct) and
  // whether it is drawn dashed (the sent lines where
  // received and sent share a graph).
  function line(name, channel, key, col, colour, dash) {
    return { name: name, channel: channel, key: key, col: col, colour: colour, dash: !!dash };
  }
  var TOPICS = [
    { id: 'power', title: 'Power', graphs: [
      { id: 'battery', title: 'Battery', hint: '', axis: { fixed: [3, 4.5], step: 0.5 }, lines: [line('voltage', 1, 'Battery', 'Battery', 'c1')] },
      { id: 'temperature', title: 'Temperature', hint: '', axis: { pad: 5 }, lines: [line('temperature', 1, 'Temperature', 'Temperature', 'c1')] },
    ] },
    { id: 'load', title: 'Load', graphs: [
      { id: 'airtime', title: 'Transmit airtime', hint: 'share of the time it was sending', axis: { fixed: [0, 12], step: 4 },
        limit: true, restarts: true, foot: 'restarts', lines: [line('tx_air_pct', 0, 'Transmit airtime', 'Transmit airtime', 'c1')] },
      { id: 'queue', title: 'Packets waiting to send', hint: '', axis: { whole: true }, lines: [line('tx_queue', 0, 'Waiting', 'Packets waiting to send', 'c1')] },
    ] },
    { id: 'radio', title: 'Radio environment', graphs: [
      { id: 'noise', title: 'Noise floor', hint: '', axis: { fixed: [-130, -90], step: 10 }, lines: [line('noise_floor_dbm', 0, 'Noise floor', 'Noise floor', 'c1')] },
      { id: 'activity', title: 'Channel activity', hint: 'share of the time it was receiving', axis: {}, lines: [line('rx_air_pct', 0, 'Channel activity', 'Channel activity', 'c1')] },
      { id: 'rssi', title: 'Last packet’s RSSI', hint: 'strength of the packet heard last', axis: { pad: 10 }, lines: [line('last_rssi_dbm', 0, 'RSSI', 'Last packet’s RSSI', 'c1')] },
      { id: 'snr', title: 'Last packet’s SNR', hint: 'how far it was above the noise', axis: { pad: 5 }, lines: [line('last_snr_db', 0, 'SNR', 'Last packet’s SNR', 'c1')] },
    ] },
    { id: 'traffic', title: 'Traffic', graphs: [
      // In place of Received an hour and Sent an hour.
      { id: 'recvsent', title: 'Received and sent an hour', hint: 'by flood and direct, with receive errors', axis: {}, foot: 'flood', bands: false,
        lines: [line('recv_flood_per_hour', 0, 'Received flood', 'Received by flood', 'flood'), line('recv_direct_per_hour', 0, 'Received direct', 'Received direct', 'direct'),
          line('sent_flood_per_hour', 0, 'Sent flood', 'Sent by flood', 'flood', true), line('sent_direct_per_hour', 0, 'Sent direct', 'Sent direct', 'direct', true),
          line('recv_errors_per_hour', 0, 'Receive errors', 'Receive errors', 'c1')] },
      { id: 'packets', title: 'Packets an hour', hint: '', axis: {}, lines: [line('recv_per_hour', 0, 'Received', 'Received', 'c1'), line('sent_per_hour', 0, 'Sent', 'Sent', 'c2')] },
      { id: 'dups', title: 'Duplicates an hour', hint: 'packets it had heard before', axis: {},
        lines: [line('flood_dups_per_hour', 0, 'Flood', 'Flood duplicates', 'flood'), line('direct_dups_per_hour', 0, 'Direct', 'Direct duplicates', 'direct')] },
    ] },
    { id: 'errors', title: 'Errors', graphs: [
      { id: 'errors', title: 'Receive errors', hint: 'packets it could not decode', axis: {}, foot: 'flags',
        lines: [line('recv_errors_per_hour', 0, 'Receive errors', 'Receive errors', 'c1')] },
    ] },
  ];
  var FLAGS = 'radio_error_flags';

  // The lines in the grid's order: all 18, or those of the graphs not in
  // hidden (graph ids).
  function gridLines(hidden) {
    var out = [];
    TOPICS.forEach(function (tp) {
      tp.graphs.forEach(function (g) {
        if (hidden && hidden.indexOf(g.id) >= 0) return;
        g.lines.forEach(function (l) { out.push(l); });
      });
    });
    return out;
  }

  // The table's columns: gridLines with each reading (name, channel) at
  // its first place only, 17 with every graph shown (Receive
  // errors is drawn in two graphs). Either graph shown keeps it.
  function tableLines(hidden) {
    var seen = {};
    return gridLines(hidden).filter(function (l) {
      var k = l.name + '/' + l.channel;
      if (seen[k]) return false;
      seen[k] = true;
      return true;
    });
  }

  // The topics shown, in the order drawn, each with its graphs shown (ids):
  // a topic with none is left out.
  function shownGrid(hidden) {
    var out = [];
    TOPICS.forEach(function (tp) {
      var ids = tp.graphs.map(function (g) { return g.id; }).filter(function (id) { return !hidden || hidden.indexOf(id) < 0; });
      if (ids.length) out.push({ id: tp.id, graphs: ids });
    });
    return out;
  }

  function rangeOf(id) {
    for (var i = 0; i < RANGES.length; i++) if (RANGES[i].id === id) return RANGES[i];
    return null;
  }

  function topicOf(id) {
    for (var i = 0; i < TOPICS.length; i++) if (TOPICS[i].id === id) return TOPICS[i];
    return null;
  }

  // ── This viewer's settings ──────────────────────
  // The rule of the customizer's nodeTelemetry section, kept per browser
  // over these defaults (no site defaults; 4 a row, all
  // 12 graphs, 7 d). customize-v2.js loads first and reads it lazily, as
  // it does Live scope's (LiveScopeColor.SETTINGS).
  //   perRow        graphs a row on a wide screen: 1, 2 or 4;
  //   hiddenGraphs  the graphs not shown, by id among the 12; received and
  //                 sent from an older version read as
  //                 recvsent (OLD_GRAPHS); each once, at least one left; flood and direct are one graph;
  //   openRange     the range the view opens with when its link names none.
  var GRAPH_IDS = [];
  TOPICS.forEach(function (tp) { tp.graphs.forEach(function (g) { GRAPH_IDS.push(g.id); }); });
  // Graph ids a stored or imported list may hold from an older
  // version, and the graph that took their lines: hidden together, it is hidden.
  var OLD_GRAPHS = { received: 'recvsent', sent: 'recvsent' };
  var PER_ROW = [1, 2, 4];
  var SETTINGS_DEFAULTS = { perRow: 4, hiddenGraphs: [], openRange: DEFAULT_RANGE };
  var SETTINGS_KEYS = ['perRow', 'hiddenGraphs', 'openRange'];

  // The graph an old id became, or null (own keys only: never 'toString').
  function oldGraph(id) {
    return Object.prototype.hasOwnProperty.call(OLD_GRAPHS, id) ? OLD_GRAPHS[id] : null;
  }

  // A hidden list in today's ids, in its order: an old id is dropped, and
  // the graph it became is hidden (once, where the first of them was) only
  // when every old id that became it is in the list.
  function upgradeHidden(list) {
    var out = [];
    list.forEach(function (id) {
      var to = oldGraph(id);
      if (to) {
        var all = Object.keys(OLD_GRAPHS).every(function (o) { return OLD_GRAPHS[o] !== to || list.indexOf(o) >= 0; });
        if (!all) return;
        id = to;
      }
      if (out.indexOf(id) < 0) out.push(id);
    });
    return out;
  }

  function settingValid(key, val) {
    if (key === 'perRow') return typeof val === 'number' && PER_ROW.indexOf(val) >= 0;
    if (key === 'openRange') return typeof val === 'string' && !!rangeOf(val);
    if (key !== 'hiddenGraphs' || !Array.isArray(val)) return false;
    for (var i = 0; i < val.length; i++) {
      if (typeof val[i] !== 'string' || (GRAPH_IDS.indexOf(val[i]) < 0 && !oldGraph(val[i])) || val.indexOf(val[i]) !== i) return false;
    }
    return upgradeHidden(val).length < GRAPH_IDS.length;
  }

  // A section (anything) → { perRow, hiddenGraphs, openRange }, each key
  // valid or its default, hiddenGraphs in today's ids; a new array, never
  // the section's or the default's.
  function resolveSettings(sec) {
    var ok = sec && typeof sec === 'object' && !Array.isArray(sec);
    var out = {};
    SETTINGS_KEYS.forEach(function (k) {
      var val = ok && settingValid(k, sec[k]) ? sec[k] : SETTINGS_DEFAULTS[k];
      out[k] = k === 'hiddenGraphs' ? upgradeHidden(val) : val;
    });
    return out;
  }

  var SETTINGS = {
    KEYS: SETTINGS_KEYS, DEFAULTS: SETTINGS_DEFAULTS, PER_ROW: PER_ROW, GRAPH_IDS: GRAPH_IDS, OLD_GRAPHS: OLD_GRAPHS,
    RANGE_IDS: RANGES.map(function (r) { return r.id; }), TOPICS: TOPICS, RANGES: RANGES,
    valid: settingValid, resolve: resolveSettings,
  };

  // This browser's settings now: through the customizer, which knows the
  // stored section before its pipeline has filled SITE_CONFIG (a cold
  // start), else SITE_CONFIG's (app.js's fallback without the customizer).
  function viewerSettings() {
    var C = root._customizerV2;
    var s = C && typeof C.nodeTelemetrySettings === 'function' ? C.nodeTelemetrySettings() : null;
    return resolveSettings(s || (root.SITE_CONFIG && root.SITE_CONFIG.nodeTelemetry));
  }

  // ── The address ─────────────────────────────────────────────────

  // The view's state from the address's query: the range (opening, the
  // viewer's setting, when missing or unknown; the default without one),
  // the period's last second (end, Unix seconds; null is now, and All has
  // none) and a topic to scroll to ('' for none).
  function parseState(params, opening) {
    params = params || {};
    var range = rangeOf(params.range) ? params.range : rangeOf(opening) ? opening : DEFAULT_RANGE;
    var end = /^\d{1,12}$/.test(String(params.end == null ? '' : params.end)) ? Number(params.end) : null;
    return { range: range, end: range === 'all' ? null : end, topic: topicOf(params.topic) ? params.topic : '' };
  }

  // The state as the address's keys; '' drops a key (URLState).
  function stateParams(st) {
    return { range: st.range, end: st.end == null || st.range === 'all' ? '' : String(st.end), topic: st.topic || '' };
  }

  function todayUrl(pk) {
    return '/api/gateway/telemetry/' + encodeURIComponent(pk.toLowerCase());
  }

  function seriesUrl(pk, st) {
    return todayUrl(pk) + '/series?range=' + encodeURIComponent(st.range) + (st.end != null && st.range !== 'all' ? '&end=' + st.end : '');
  }

  // ── The period (as the server works it out, gwHistoryWindow) ─────────

  function alignDown(x, b) { return x - (((x % b) + b) % b); }
  function alignUp(x, b) { return alignDown(x + b - 1, b); }

  // The period [from, to) a range covers up to end (null: now), in Unix
  // seconds: an averaged range widens to whole UTC buckets. Not for All.
  function periodOf(range, end, nowSecs) {
    var r = rangeOf(range);
    var stop = (end == null ? nowSecs : Math.min(end, nowSecs)) + 1;
    if (!r.bucket) return { from: stop - r.span, to: stop };
    return { from: alignDown(stop - r.span, r.bucket), to: alignUp(stop, r.bucket) };
  }

  // The end of the period just before this one (Earlier): it ends where this
  // one starts.
  function stepBack(range, end, nowSecs) {
    return periodOf(range, end, nowSecs).from - 1;
  }

  // The end of the period just after this one (Later): it starts where this one
  // ends; null (now) once it would come within a step's slack of now, so that
  // Earlier, then Later a while on, comes back to now. The slack: an averaged
  // period up to now also holds the bucket still filling, so one bucket; an
  // every-reading period 1 % of its range (24 h: under 15 minutes; 7 d: under
  // 2 hours), since now has moved on between the two clicks.
  function stepForward(range, end, nowSecs) {
    if (end == null) return null;
    var r = rangeOf(range);
    var next = periodOf(range, end, nowSecs).to + r.span - 1;
    var slack = r.bucket || Math.round(r.span / 100);
    return periodOf(range, next, nowSecs).to + slack >= periodOf(range, null, nowSecs).to ? null : next;
  }

  // The closer look: the range a click or Enter
  // opens from each range. A long range opens the week, a week the day (with
  // every reading); 24 h has none.
  var CLOSER = { '7d': '24h', '30d': '7d', '90d': '7d', '180d': '7d', '365d': '7d', all: '7d' };

  // The range and end the closer look opens around the moment t (Unix
  // seconds) of a graph in range: the period of the closer range centred on
  // t, ending no later than now (end null: up to now)
  // and starting no earlier than the first reading (firstAt; null: not
  // known), where the history is long enough. null: it stays (24 h).
  function closerLook(range, t, nowSecs, firstAt) {
    var id = CLOSER[range];
    if (!id) return null;
    var span = rangeOf(id).span;
    var end = Math.round(t + span / 2);
    if (firstAt != null && end + 1 - span < firstAt) end = firstAt + span - 1;
    return { range: id, end: end >= nowSecs ? null : end };
  }

  // Which ranges show more than the one before them, from the oldest
  // reading (firstAt; null: none): 24 h and All always; any other while the
  // history is longer than the range before it.
  function rangesAvailable(firstAt, nowSecs) {
    var history = firstAt == null ? 0 : nowSecs - firstAt;
    var out = {};
    RANGES.forEach(function (r, i) { out[r.id] = i === 0 || !r.span || RANGES[i - 1].span < history; });
    return out;
  }

  // The range to show when the view opened with the viewer's setting (its
  // link named none) and the history from firstAt
  // (null: none) greys it out: the longest range before it that is not;
  // 24 h at least. Any other range is kept.
  function openingFallback(range, firstAt, nowSecs) {
    var avail = rangesAvailable(firstAt, nowSecs);
    if (avail[range]) return range;
    for (var i = RANGES.indexOf(rangeOf(range)) - 1; i > 0; i--) if (avail[RANGES[i].id]) return RANGES[i].id;
    return RANGES[0].id;
  }

  // ── The answer ────────────────────────────────────────────────────────

  function finite(p, n) {
    if (!Array.isArray(p) || p.length < n) return false;
    for (var i = 0; i < n; i++) if (typeof p[i] !== 'number' || !isFinite(p[i])) return false;
    return true;
  }

  // A line's readings in the answer: pts (points [t, v], or buckets
  // [start, mean, min, max, n] when averaged), oldest first, and latest
  // ([t, v], the newest reading before the period's end, or null).
  function lineData(answer, l) {
    var banded = Number(answer.bucketSecs) > 0;
    var s = (Array.isArray(answer.series) ? answer.series : []).filter(function (x) {
      return x && x.name === l.name && Number(x.channel) === l.channel;
    })[0];
    if (!s) return { pts: [], latest: null };
    var raw = banded ? s.buckets : s.points;
    var pts = (Array.isArray(raw) ? raw : []).filter(function (p) { return finite(p, banded ? 4 : 2); })
      .sort(function (a, b) { return a[0] - b[0]; });
    return { pts: pts, latest: finite(s.latest, 2) ? s.latest : null };
  }

  // The usual step between a line's readings: the median, in seconds
  // (null with fewer than two).
  function medianStep(pts) {
    if (pts.length < 2) return null;
    var d = [];
    for (var i = 1; i < pts.length; i++) d.push(pts[i][0] - pts[i - 1][0]);
    d.sort(function (a, b) { return a - b; });
    return d[Math.floor(d.length / 2)];
  }

  // Where a graph's lines break: a missing bucket, or (every reading) more
  // than 2.6 times the usual step between two readings.
  function gapOf(pts, bucket) {
    if (bucket) return bucket * 1.5;
    if (pts.length < 3) return Infinity;
    return Math.max(medianStep(pts) * 2.6, 60);
  }

  // How far from the marker's moment a line's reading may lie and still be
  // shown at it: averaged, its own
  // bucket; every reading, three quarters of the line's usual step and at
  // least 40 minutes. So a sensor read every 3 hours shows its nearest
  // reading at any hour, an hourly status its own hour, and a line that was
  // silent then shows none.
  function tolOf(pts, bucket) {
    if (bucket) return bucket / 2;
    var step = medianStep(pts);
    return Math.max(2400, (step == null ? 3600 : step) * 0.75);
  }

  // The index of a line's reading at the moment t (ts: its times, oldest
  // first), or -1 when its nearest lies further than tol away.
  function readingAt(ts, t, tol) {
    var j = NT.nearest(ts, t);
    return j >= 0 && Math.abs(ts[j] - t) <= tol ? j : -1;
  }

  var MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  // A date in local time: "7 Dec 2026".
  function dateText(secs) {
    var d = new Date(secs * 1000);
    return d.getDate() + ' ' + MON[d.getMonth()] + ' ' + d.getFullYear();
  }

  // A bucket's label in local time: a day by the local date of its
  // middle, six hours as "2026-12-07 01:00–07:00".
  function bucketLabel(start, bucket) {
    if (bucket >= DAY) return NT.when(start + bucket / 2).slice(0, 10);
    return NT.when(start) + '–' + NT.when(start + bucket).slice(11);
  }

  // How the period's values were made, for the note above the graphs.
  function periodNote(answer) {
    var b = Number(answer.bucketSecs) || 0;
    var how = b >= DAY ? 'each point is a day’s average, the band that day’s lowest and highest reading'
      : b ? 'each point is a 6-hour average, the band the lowest and highest reading in those hours' : 'every reading';
    var parts = [dateText(answer.from) + ' – ' + dateText(Math.max(answer.from, answer.to - 1))];
    // Every range but 24 h can look closer.
    if (CLOSER[answer.range]) parts.push('click a graph to look closer');
    parts.push(how);
    if (answer.truncated) parts.push('only the newest readings: the oldest of this period are left out');
    if (Number(answer.firstAt) > 0) parts.push('history since ' + dateText(answer.firstAt));
    return parts.join(' · ');
  }

  // The footnote under Transmit airtime: the restarts in the period, or how
  // long it has run (its latest uptime, from today's answer; null: unknown).
  function restartsFoot(restarts, uptime) {
    var n = Array.isArray(restarts) ? restarts.length : 0;
    if (n) return n + (n === 1 ? ' restart' : ' restarts') + ' in this period (▾), the latest ' + NT.when(restarts[n - 1]) + '.';
    return 'No restart in this period' + (uptime != null && uptime >= 0 ? '; it has run for ' + NT.clockSpan(uptime) : '') + '.';
  }

  // Whether a time lies in the answer's period. A series' latest is the
  // newest reading before the period's end, however old, so a value or a
  // sentence about the period only takes one that passes this.
  function inPeriod(answer, t) {
    return t >= answer.from && t < answer.to;
  }

  // The footnote under Received and sent an hour: the share by flood at the
  // period's end ('' when it cannot be said, or the reading lies before the
  // period).
  function floodFoot(answer, live) {
    var all = lineData(answer, { name: 'recv_per_hour', channel: 0 }).latest;
    var flood = lineData(answer, { name: 'recv_flood_per_hour', channel: 0 }).latest;
    if (!all || !flood || !(all[1] > 0) || Math.abs(all[0] - flood[0]) > TABLE_JOIN_SECS || !inPeriod(answer, all[0])) return '';
    var pct = Math.round(Math.min(1, Math.max(0, flood[1] / all[1])) * 100);
    return pct + ' % of what it received in the ' + (live ? 'latest hour' : 'last hour of this period') + ' came by flood.';
  }

  // The footnote under Receive errors: the radio's error flags, their
  // latest value as text, '' without one.
  function flagsFoot(answer) {
    var f = lineData(answer, { name: FLAGS, channel: 0 }).latest;
    var text = f ? NT.errFlagsText(f[1]) : '';
    return text ? 'Radio errors since it started or its stats were cleared: ' + text + ' (as of ' + NT.when(f[0]) + ').' : '';
  }

  // The readings table: one column per reading in the grid's order
  // (tableLines: 17, less those only in the graphs in hidden),
  // and a row per time, newest first. Every reading: a
  // status answer's time (its readings share it), a sensor reading on the
  // status row within TABLE_JOIN_SECS of it, else a row of its own.
  // Averaged: a row a bucket.
  // → { head: [the time's column, the names], rows: [[label, the cells]] }
  function tableModel(answer, hidden) {
    var lines = tableLines(hidden);
    var bucket = Number(answer.bucketSecs) || 0;
    var data = lines.map(function (l) { return lineData(answer, l).pts; });
    var cells = {};
    var times = [];
    function row(t) {
      if (!cells[t]) {
        cells[t] = [];
        times.push(t);
      }
      return cells[t];
    }
    lines.forEach(function (l, i) {
      if (bucket || l.channel === 0) data[i].forEach(function (p) { row(p[0])[i] = p[1]; });
    });
    var ref = times.slice().sort(function (a, b) { return a - b; });
    lines.forEach(function (l, i) {
      if (bucket || l.channel === 0) return;
      data[i].forEach(function (p) {
        var j = NT.nearest(ref, p[0]);
        row(j >= 0 && Math.abs(ref[j] - p[0]) <= TABLE_JOIN_SECS ? ref[j] : p[0])[i] = p[1];
      });
    });
    times.sort(function (a, b) { return b - a; });
    return {
      head: [bucket >= DAY ? 'Day' : bucket ? 'Six hours' : 'Time'].concat(lines.map(function (l) { return l.col; })),
      rows: times.map(function (t) {
        return [bucket ? bucketLabel(t, bucket) : NT.when(t)].concat(lines.map(function (l, i) {
          var v = cells[t][i];
          return v == null ? '' : NT.fmt(v) + NT.unit(l);
        }));
      }),
    };
  }

  // ── The page ──────────────────────────────────────────────────────────

  var el = function (tag, cls, text) { return NT.el(tag, cls, text); };
  var current = null;
  var resizeTimer = null;
  var titleVisit = -1; // PageTitle's token for this visit

  function nowSecs() { return Math.floor(Date.now() / 1000); }

  // The gate the node page and the observer page share (NodeTelemetry.enabled).
  function enabled() { return NT.enabled(); }

  function viewHash(pk, params) {
    return root.URLState.buildHash('nodes/' + pk + '/telemetry', params);
  }

  // The state into the address, without a navigation (analytics.js does
  // the same): in place of the current entry, or (push, the closer look)
  // as a new one that Back leaves.
  function writeUrl(v, push) {
    // The address now names the range: no longer the viewer's opening one.
    v.opening = false;
    if (!root.URLState) return;
    var h = root.URLState.updateHashParams(stateParams(v.st), root.location.hash);
    if (h === root.location.hash) return;
    if (push) root.history.pushState(null, '', h);
    else root.history.replaceState(null, '', h);
  }

  function say(v, text) {
    v.msg.textContent = text || '';
    v.msg.hidden = !text;
  }

  // A Phosphor icon from the sprite (node-telemetry.js's, one copy).
  var icon = function (name) { return NT.icon(name); };

  function button(cls, text, label) {
    var b = el('button', cls, text);
    b.type = 'button';
    if (label) {
      b.setAttribute('aria-label', label);
      b.title = label;
    }
    return b;
  }

  // The view's frame: the header, the controls, the tiles' place, the grid
  // of empty graphs and the folded table. Data fills it in as it comes.
  function build(v, container) {
    var box = el('div', 'ntv');
    box.setAttribute('data-testid', 'node-telemetry-view');
    var head = el('div', 'ntv-head');
    var back = el('a', 'ntv-back', '←');
    back.href = '#/nodes/' + encodeURIComponent(v.pk) + '?section=node-telemetry';
    back.setAttribute('aria-label', 'Back to the node');
    back.setAttribute('data-testid', 'node-telemetry-back');
    head.appendChild(back);
    var h = el('h2', 'ntv-title');
    v.name = el('span', null, v.pk.slice(0, 12));
    h.appendChild(v.name);
    h.appendChild(el('span', 'ntv-crumb', ' · Telemetry'));
    head.appendChild(h);
    box.appendChild(head);

    v.msg = el('p', 'nr-hint ntv-msg');
    v.msg.setAttribute('role', 'status');
    v.msg.setAttribute('data-testid', 'node-telemetry-view-msg');
    v.msg.hidden = true;
    box.appendChild(v.msg);
    v.intro = el('div', 'ntv-intro');
    box.appendChild(v.intro);

    var filters = el('div', 'ntv-filters');
    var ranges = el('div', 'ntv-seg');
    ranges.setAttribute('role', 'group');
    ranges.setAttribute('aria-label', 'Time range');
    v.rangeBtns = {};
    RANGES.forEach(function (r) {
      var b = button('ntv-range', r.label);
      b.setAttribute('data-range', r.id);
      b.setAttribute('data-testid', 'node-telemetry-range');
      b.addEventListener('click', function () { pickRange(v, r.id); });
      v.rangeBtns[r.id] = b;
      ranges.appendChild(b);
    });
    filters.appendChild(ranges);
    var moves = el('div', 'ntv-seg');
    moves.setAttribute('role', 'group');
    moves.setAttribute('aria-label', 'Move the period');
    v.backBtn = button('ntv-step', '', 'Earlier');
    v.backBtn.appendChild(icon('ph-caret-left'));
    v.backBtn.setAttribute('data-testid', 'node-telemetry-earlier');
    v.fwdBtn = button('ntv-step', '', 'Later');
    v.fwdBtn.appendChild(icon('ph-caret-right'));
    v.fwdBtn.setAttribute('data-testid', 'node-telemetry-later');
    v.nowBtn = button('ntv-step', 'Now');
    v.nowBtn.setAttribute('data-testid', 'node-telemetry-now');
    v.backBtn.addEventListener('click', function () { move(v, stepBack(v.st.range, v.st.end, nowSecs())); });
    v.fwdBtn.addEventListener('click', function () { move(v, stepForward(v.st.range, v.st.end, nowSecs())); });
    v.nowBtn.addEventListener('click', function () { move(v, null); });
    [v.backBtn, v.fwdBtn, v.nowBtn].forEach(function (b) { moves.appendChild(b); });
    filters.appendChild(moves);
    box.appendChild(filters);
    v.note = el('p', 'ntv-note');
    v.note.setAttribute('data-testid', 'node-telemetry-period');
    box.appendChild(v.note);
    v.tiles = el('div', 'ntv-tiles');
    box.appendChild(v.tiles);

    var grid = el('div', 'ntv-topics');
    grid.setAttribute('data-testid', 'node-telemetry-topics');
    v.grid = grid;
    v.topics = {};
    v.panels = [];
    TOPICS.forEach(function (tp) {
      var sec = el('section', 'ntv-topic');
      sec.id = 'ntv-topic-' + tp.id;
      sec.setAttribute('data-topic', tp.id);
      sec.setAttribute('data-testid', 'node-telemetry-topic');
      sec.appendChild(el('h3', 'ntv-topic-title', tp.title));
      var cells = el('div', 'ntv-cells');
      tp.graphs.forEach(function (g) {
        var p = panel(v, g);
        cells.appendChild(p.box);
        if (g.foot) {
          var f = el('p', 'ntv-foot');
          f.setAttribute('data-testid', 'node-telemetry-foot-' + g.foot);
          f.hidden = true;
          p.foot = f;
          cells.appendChild(f);
        }
      });
      sec.appendChild(cells);
      v.topics[tp.id] = sec;
      grid.appendChild(sec);
    });
    box.appendChild(grid);
    // The marker's readout from the keys, said by a screen reader;
    // pointer moves do not speak.
    v.live = el('p', 'sr-only');
    v.live.setAttribute('role', 'status');
    v.live.setAttribute('aria-live', 'polite');
    v.live.setAttribute('data-testid', 'node-telemetry-marker-said');
    box.appendChild(v.live);

    var fold = el('section', 'ntv-fold');
    var d = el('details', 'nt-table-box');
    d.setAttribute('data-testid', 'node-telemetry-fold');
    v.foldTitle = el('summary', null, 'The readings as a table');
    d.appendChild(v.foldTitle);
    v.tableBox = el('div', 'nt-table-scroll');
    v.tableBox.setAttribute('tabindex', '0');
    v.tableBox.setAttribute('role', 'region');
    v.tableBox.setAttribute('aria-label', 'The readings');
    d.appendChild(v.tableBox);
    d.addEventListener('toggle', function () { if (d.open) fillTable(v); });
    v.fold = d;
    fold.appendChild(d);
    box.appendChild(fold);
    container.appendChild(box);
    v.box = box;
    // This viewer's per row and which graphs, before anything is drawn.
    applySettings(v, v.set);
    showState(v);
  }

  // One graph's box: name, explanation, values (the legend), when, plot.
  // → the graph's record in v.panels (p.box is the box).
  function panel(v, g) {
    var box = el('div', 'ntv-panel' + (g.lines.length > 1 ? ' ntv-multi' : ''));
    box.setAttribute('data-graph', g.id);
    box.setAttribute('data-testid', 'node-telemetry-graph');
    var head = el('div', 'ntv-panel-head');
    var title = el('div', 'ntv-panel-title', g.title);
    title.appendChild(document.createTextNode(' '));
    title.appendChild(el('span', 'ntv-hint', g.hint || ''));
    head.appendChild(title);
    var vals = el('div', 'ntv-vals');
    var p = { graph: g, box: box, vals: [], w: 0, data: null, off: false, foot: null };
    g.lines.forEach(function (l) {
      var it = el('span', 'ntv-val');
      if (g.lines.length > 1) {
        // A dashed line's key is dashed too: no line told apart by colour alone.
        var key = el('span', 'ntv-key ntv-s-' + l.colour + (l.dash ? ' ntv-key-dashed' : ''));
        key.setAttribute('data-testid', 'node-telemetry-legend');
        it.appendChild(key);
        it.appendChild(el('span', 'ntv-val-name', l.key + ' '));
      }
      var strong = el('strong', null, '—');
      var range = el('span', 'ntv-val-range');
      it.appendChild(strong);
      it.appendChild(range);
      vals.appendChild(it);
      p.vals.push({ strong: strong, range: range });
    });
    head.appendChild(vals);
    box.appendChild(head);
    p.when = el('div', 'ntv-when', '');
    box.appendChild(p.when);
    p.plot = el('div', 'ntv-plot');
    box.appendChild(p.plot);
    v.panels.push(p);
    return p;
  }

  // This viewer's settings on the view: graphs a row
  // and which graphs are shown, applied from what the view holds, with no
  // request. A hidden graph's box and footnote hide and its plot leaves the
  // page, lines and all (it is drawn again when shown); a topic with none
  // shown hides; an open table is built again without its columns. Once an
  // answer is in, the graphs shown that are not drawn, or whose width the
  // change moved, are drawn (relayout). Nothing happens when neither
  // setting moved (theme-changed comes with every customizer change).
  function applySettings(v, s) {
    var hidden = s.hiddenGraphs;
    var key = hidden.join(',');
    var perRow = String(s.perRow);
    var rows = v.grid.getAttribute('data-per-row') !== perRow;
    var shown = v.hiddenKey !== key;
    v.set = s;
    if (!rows && !shown) return;
    if (rows) v.grid.setAttribute('data-per-row', perRow);
    if (shown) {
      v.hiddenKey = key;
      v.panels.forEach(function (p) {
        var off = hidden.indexOf(p.graph.id) >= 0;
        if (off === p.off) return;
        p.off = off;
        p.box.hidden = off;
        if (!off) return;
        p.plot.textContent = '';
        p.m = null;
        p.svg = null;
        p.w = 0;
      });
      var on = {};
      shownGrid(hidden).forEach(function (t) { on[t.id] = true; });
      Object.keys(v.topics).forEach(function (id) { v.topics[id].hidden = !on[id]; });
      if (v.answer) {
        drawFeet(v);
        // As drawPeriod does: a table built before, folded away or not,
        // goes, so the fold's next opening builds it with the graphs shown.
        v.tableBox.textContent = '';
        if (v.fold.open) fillTable(v);
      }
    }
    if (v.answer) relayout(v);
  }

  // A customizer change (theme-changed, after every change it stores):
  // per row and which graphs on the open view. The opening range is read
  // when a view opens.
  function onSettings() {
    var v = current;
    if (v && v.box && v.box.isConnected) applySettings(v, viewerSettings());
  }

  // The controls as the state and the answer allow.
  function showState(v) {
    var a = v.answer;
    var now = nowSecs();
    var avail = rangesAvailable(a ? (a.firstAt == null ? null : Number(a.firstAt)) : null, now);
    RANGES.forEach(function (r) {
      var b = v.rangeBtns[r.id];
      var on = r.id === v.st.range;
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      // Before the first answer nothing is known, so nothing is greyed out;
      // the range shown never is.
      b.disabled = !!a && !on && !avail[r.id];
      b.title = b.disabled ? 'No readings that far back yet' : '';
    });
    var all = v.st.range === 'all';
    v.backBtn.disabled = all || !a || a.firstAt == null || Number(a.from) <= Number(a.firstAt);
    v.fwdBtn.disabled = v.nowBtn.disabled = all || v.st.end == null;
  }

  function pickRange(v, id) {
    if (id === v.st.range) return;
    v.st.range = id;
    if (id === 'all') v.st.end = null;
    v.refocus = null;
    changed(v);
  }

  function move(v, end) {
    if (v.st.range === 'all' || end === v.st.end) return;
    v.st.end = end;
    v.refocus = null;
    changed(v);
  }

  // push: a new history entry (the closer look); else this one replaced.
  function changed(v, push) {
    writeUrl(v, push);
    showState(v);
    loadPeriod(v);
  }

  // The closer look around the moment t of graph p: one period GET,
  // a new history entry; once drawn, p keeps the focus and the marker
  // stands at t. 24 h stays.
  function lookCloser(v, p, t) {
    var a = v.answer;
    var next = closerLook(v.st.range, t, nowSecs(), a && a.firstAt != null ? Number(a.firstAt) : null);
    if (!next) return;
    v.st.range = next.range;
    v.st.end = next.end;
    v.refocus = { graph: p.graph.id, t: t };
    changed(v, true);
  }

  // The browser's Back or Forward, or a link, to another state of the view
  // shown: followed in place, one period GET at most, nothing mounted
  // again. app.js asks this before it would mount the page again; false
  // (another repeater, or the view not shown yet or off) lets it.
  function update(routeParam) {
    var v = current;
    var m = /^([0-9a-fA-F]{64})\/telemetry$/.exec(routeParam || '');
    if (!v || !m || m[1].toLowerCase() !== v.pk.toLowerCase() || !v.on || !v.box.isConnected || !root.URLState) return false;
    var params = root.URLState.parseHash(root.location.hash).params;
    // An entry without range= shows the range the view opened with,
    // or the one shown instead for a history too short for it.
    var st = parseState(params, v.openRange);
    v.opening = !rangeOf(params.range);
    if (v.opening && v.answer) st.range = openingFallback(st.range, v.answer.firstAt == null ? null : Number(v.answer.firstAt), nowSecs());
    var moved = st.range !== v.st.range || st.end !== v.st.end;
    var topic = st.topic !== v.st.topic;
    v.st = st;
    v.refocus = null;
    if (moved) {
      showState(v);
      loadPeriod(v);
    } else if (topic) {
      scrollToTopic(v);
    }
    return true;
  }

  function loadToday(v) {
    NT.api('GET', todayUrl(v.pk)).then(function (r) {
      if (v !== current) return;
      if (r.status === 404) {
        say(v, NT.refusalText(404));
      } else if (r.status === 200 && r.body && typeof r.body === 'object') {
        v.today = r.body;
        drawToday(v);
      }
      opened(v, 'today');
    }).catch(function () { if (v === current) opened(v, 'today'); });
  }

  function loadPeriod(v) {
    var my = ++v.periodGen;
    v.grid.setAttribute('aria-busy', 'true');
    NT.api('GET', seriesUrl(v.pk, v.st), null, 'node-telemetry-answer').then(function (r) {
      // A later range, arrow or Now won, or the view closed: drop it.
      if (v !== current || my !== v.periodGen) return;
      v.grid.removeAttribute('aria-busy');
      if (r.status === 200 && r.body && typeof r.body === 'object' && Array.isArray(r.body.series)) {
        // Opened with the viewer's range, which this repeater's
        // history greys out: the longest range it has instead, one more
        // period GET (only for a repeater that new).
        var fit = v.opening ? openingFallback(v.st.range, r.body.firstAt == null ? null : Number(r.body.firstAt), nowSecs()) : v.st.range;
        if (fit !== v.st.range) {
          v.st.range = fit;
          showState(v);
          loadPeriod(v);
          return;
        }
        v.answer = r.body;
        drawPeriod(v);
      } else if (r.status === 404) {
        if (!v.msg.textContent) say(v, 'This repeater has no readings to show here.');
        v.box.classList.add('ntv-empty');
      } else {
        say(v, 'Could not load the readings (HTTP ' + r.status + ').');
      }
      opened(v, 'period');
    }).catch(function () {
      if (v !== current || my !== v.periodGen) return;
      v.grid.removeAttribute('aria-busy');
      say(v, 'Could not reach CoreScope.');
      opened(v, 'period');
    });
  }

  // Once both first answers are in, a link's topic= scrolls to its topic
  // (so nothing drawn above it later moves it away).
  function opened(v, which) {
    v.ready[which] = true;
    if (v.ready.today && v.ready.period && !v.scrolled) {
      v.scrolled = true;
      scrollToTopic(v);
    }
  }

  // A topic this viewer hid is not there to scroll to: the view stays.
  function scrollToTopic(v) {
    var sec = v.st.topic && v.topics[v.st.topic];
    if (sec && !sec.hidden) sec.scrollIntoView({ block: 'start' });
  }

  // The first line's parts (publicIntro). Once collecting is off, the node page's
  // "These are the readings of the last 7 days" does not hold here, where the range
  // can reach back years: the view says only that MeshView no longer asks.
  function introParts(t) {
    var parts = NT.publicIntro(t, NT.agoText);
    if (t && t.enabled !== true) parts.before = 'MeshView no longer asks this repeater for its readings, at its owner\u2019s request.';
    return parts;
  }

  // Today's answer: the first line with the Scout, and the tiles.
  function drawToday(v) {
    var t = v.today;
    v.intro.textContent = '';
    v.intro.appendChild(NT.introLine(introParts(t)));
    if (t.public === false) {
      var own = el('p', 'nr-hint text-muted', 'This site does not show these readings to the public: only you, a verified owner, see them.');
      own.setAttribute('data-testid', 'node-telemetry-owner-only');
      v.intro.appendChild(own);
    }
    v.tiles.textContent = '';
    var model = NT.tileModel(t.series, nowSecs());
    if (model.length) {
      v.tiles.appendChild(NT.tiles(model, function (topic) {
        return viewHash(v.pk, { topic: topic });
      }, function (topic, e) {
        // In the view a tile only scrolls: no new request.
        e.preventDefault();
        v.st.topic = topic;
        writeUrl(v);
        scrollToTopic(v);
      }));
    }
    if (v.answer) drawFeet(v);
  }

  // The latest uptime in today's answer, null without one.
  function uptimeNow(v) {
    var up = v.today ? NT.pointsOf(v.today.series, 'uptime_secs', 0) : [];
    return up.length ? up[up.length - 1][1] : null;
  }

  function drawFeet(v) {
    var a = v.answer;
    var texts = {
      restarts: restartsFoot(a.restarts, v.st.end == null ? uptimeNow(v) : null),
      flood: floodFoot(a, v.st.end == null),
      flags: flagsFoot(a),
    };
    // A footnote goes with its graph: none for a hidden one.
    v.panels.forEach(function (p) {
      if (!p.foot) return;
      var t = texts[p.graph.foot];
      p.foot.textContent = t;
      p.foot.hidden = !t || p.off;
    });
  }

  // The period's answer: the controls, the note, every graph, the feet and
  // (only while its fold is open) the table.
  function drawPeriod(v) {
    var a = v.answer;
    say(v, '');
    v.box.classList.remove('ntv-empty');
    if (typeof a.name === 'string' && a.name) {
      v.name.textContent = a.name;
      if (root.PageTitle) root.PageTitle.setEntity(a.name, titleVisit);
    }
    showState(v);
    v.note.textContent = periodNote(a);
    var bucket = Number(a.bucketSecs) || 0;
    v.foldTitle.textContent = bucket >= DAY ? 'The daily averages as a table' : bucket ? 'The 6-hour averages as a table' : 'The readings as a table';
    v.grid.classList.toggle('ntv-zoomable', !!CLOSER[v.st.range]);
    // The graph with the focus and the marker's moment outlive the redraw:
    // the closer look's graph and moment, else whatever had them.
    var keepGraph = v.refocus ? v.refocus.graph : focusedGraph(v);
    var keepT = v.refocus ? v.refocus.t : v.mark.t;
    v.refocus = null;
    v.panels.forEach(function (p) {
      p.data = p.graph.lines.map(function (l) { return lineData(a, l); });
      restValues(v, p);
    });
    // Read every width first, then draw: one layout for the graphs shown.
    // A hidden one is drawn when it is shown again (relayout).
    var shown = v.panels.filter(function (p) { return !p.off; });
    var widths = shown.map(function (p) { return p.plot.clientWidth; });
    shown.forEach(function (p, i) { drawPlot(v, p, widths[i]); });
    v.mark.t = null;
    v.mark.src = null;
    if (keepT != null && inPeriod(a, keepT)) setMarker(v, keepT, null);
    var kept = keepGraph && v.panels.filter(function (p) { return p.graph.id === keepGraph; })[0];
    if (kept && kept.svg) kept.svg.focus({ preventScroll: true });
    drawFeet(v);
    v.tableBox.textContent = '';
    if (v.fold.open) fillTable(v);
    if (root.performance && typeof root.performance.mark === 'function') root.performance.mark('node-telemetry-drawn');
  }

  // A graph's values at rest: each line's latest reading in the period,
  // and when it came.
  function restValues(v, p) {
    var a = v.answer;
    var shown = [];
    p.rest = p.data.map(function (d, k) {
      var l = d.latest && inPeriod(a, d.latest[0]) ? d.latest : null;
      shown.push(l);
      return { value: l ? NT.fmt(l[1]) + NT.unit(p.graph.lines[k]) : '—', range: '' };
    });
    p.restWhen = restWhen(shown, v.st.end == null);
    showRest(p);
  }

  // A graph's time line under its values, from the newest of its lines'
  // readings (each [t, value] or null): a line with none (a duplicate count
  // stopped at its ceiling, say) does not hide the others'.
  function restWhen(shown, live) {
    var t = null;
    shown.forEach(function (l) { if (l && (t == null || l[0] > t)) t = l[0]; });
    if (t == null) return 'No readings in this period';
    return live ? 'Latest · ' + NT.agoText(t) : 'At the end · ' + NT.when(t);
  }

  function showRest(p) {
    p.rest.forEach(function (r, k) {
      p.vals[k].strong.textContent = r.value;
      p.vals[k].range.textContent = r.range;
    });
    p.when.textContent = p.restWhen;
  }

  // A graph's drawing at w px, without the page (the marker's timing test
  // uses it too): its lines' readings (pts), the axis, the layout, the
  // reference line (the first with readings: the pointer and the keys stop
  // at its readings), and each line's unit and tolerance at the marker.
  // An averaged range draws each line's band, unless the graph turns them
  // off (Received and sent, whose five would hide the lines); its
  // points still sit mid-bucket and break at a missing one.
  function plotModel(g, pts, a, w) {
    var bucket = Number(a.bucketSecs) || 0;
    var banded = bucket > 0 && g.bands !== false;
    var ax = NT.axis(g.axis, pts, banded);
    var t0 = Number(a.from);
    var t1 = Number(a.to);
    var refIdx = 0;
    while (refIdx < pts.length - 1 && !pts[refIdx].length) refIdx++;
    var L = NT.layout(pts[0], t0, t1, w, GRAPH_H, PAD, {
      y: ax.y, more: pts.slice(1), band: banded, mid: bucket / 2, gap: gapOf(pts[refIdx], bucket),
    });
    return {
      L: L, ax: ax, t0: t0, t1: t1, bucket: bucket, banded: banded, pts: pts, refIdx: refIdx, ref: L.lines[refIdx],
      tols: pts.map(function (q) { return tolOf(q, bucket); }),
      units: g.lines.map(function (l) { return NT.unit(l); }),
    };
  }

  // Set an attribute or a text only when it changes: a marker update
  // touches nothing else.
  function attr(e, k, val) {
    val = String(val);
    if (e.getAttribute(k) !== val) e.setAttribute(k, val);
  }
  function text(e, s) {
    if (e.textContent !== s) e.textContent = s;
  }

  // A time as a graph's time line says it: a bucket by its label, a
  // reading by its minute.
  function timeLabel(t, bucket) {
    return bucket ? bucketLabel(t, bucket) : NT.when(t);
  }

  // The marker in one graph at the moment t (null: none, the values at
  // rest): the hairline at t; each line's dot and value at its own reading
  // nearest t, or none and '—' when that lies beyond its tolerance; the
  // time line says when the first line's reading came, or that none came.
  // Attributes and text only, never a new element.
  function markPanel(p, t) {
    var m = p.m;
    if (!m) return;
    var i;
    if (t == null) {
      attr(m.hair, 'visibility', 'hidden');
      for (i = 0; i < m.dots.length; i++) attr(m.dots[i], 'visibility', 'hidden');
      showRest(p);
      return;
    }
    var x = m.L.x(t);
    attr(m.hair, 'x1', x);
    attr(m.hair, 'x2', x);
    attr(m.hair, 'visibility', 'visible');
    var at = null;
    for (i = 0; i < m.L.lines.length; i++) {
      var ln = m.L.lines[i];
      var j = readingAt(ln.ts, t, m.tols[i]);
      var dot = m.dots[i];
      var val = p.vals[i];
      if (j < 0) {
        attr(dot, 'visibility', 'hidden');
        text(val.strong, '—');
        text(val.range, '');
        continue;
      }
      var q = m.pts[i][j];
      attr(dot, 'cx', ln.xs[j]);
      attr(dot, 'cy', ln.ys[j]);
      attr(dot, 'visibility', 'visible');
      text(val.strong, NT.fmt(q[1]) + m.units[i]);
      text(val.range, m.banded ? NT.fmt(q[2]) + ' to ' + NT.fmt(q[3]) : '');
      if (at == null) at = q[0];
    }
    text(p.when, at != null ? timeLabel(at, m.bucket) : 'No reading, ' + timeLabel(m.bucket ? t - m.bucket / 2 : t, m.bucket));
  }

  // One marker for every graph: the moment t (null: none) set by
  // graph src (null: the view), in all of them at once. A graph's leaving
  // (pointer, blur) clears only a marker it set, so moving from one graph
  // to the next, or a click that moves the focus, does not clear the new
  // one; Escape clears any (force).
  function setMarker(v, t, src, force) {
    if (t == null && !force && src && v.mark.src && v.mark.src !== src) return;
    v.mark.src = t == null ? null : src;
    if (t === v.mark.t) return;
    v.mark.t = t;
    v.mark.updates++;
    // The graphs shown: a hidden one has no plot to mark.
    for (var i = 0; i < v.panels.length; i++) if (!v.panels[i].off) markPanel(v.panels[i], t);
  }

  // The marker's readout in graph p, for the live region (the keys).
  function announce(v, p) {
    var many = p.graph.lines.length > 1;
    var parts = p.graph.lines.map(function (l, k) {
      var r = p.vals[k].range.textContent;
      return (many ? l.key + ' ' : '') + p.vals[k].strong.textContent + (r ? ' (' + r + ')' : '');
    });
    text(v.live, p.graph.title + ': ' + parts.join(', ') + ', ' + p.when.textContent);
  }

  // The id of the graph whose plot has the focus, or null.
  function focusedGraph(v) {
    var f = root.document.activeElement;
    var p = f ? v.panels.filter(function (q) { return q.plot.contains(f); })[0] : null;
    return p ? p.graph.id : null;
  }

  function nextFrame(fn) {
    if (typeof root.requestAnimationFrame === 'function') root.requestAnimationFrame(fn);
    else setTimeout(fn, 16);
  }

  // One graph's plot at w px: its axis, gridlines and ticks, the limit
  // line, the bands and lines, the restart marks, and the marker's
  // hairline and dots. The pointer, the keys and a click move the one
  // marker through every graph, and Enter or a click looks closer.
  function drawPlot(v, p, w) {
    var a = v.answer;
    var g = p.graph;
    w = Math.max(200, Math.floor(w || 0));
    p.w = w;
    var m = plotModel(g, p.data.map(function (d) { return d.pts; }), a, w);
    var L = m.L;
    var ref = m.ref;
    var t0 = m.t0;
    var t1 = m.t1;
    var bucket = m.bucket;
    var u = m.units[0];
    var count = ref.ts.length;
    var kind = bucket >= DAY ? ' daily averages' : bucket ? ' six-hour averages' : (count === 1 ? ' reading' : ' readings');
    var s = NT.svg('svg', {
      viewBox: '0 0 ' + w + ' ' + GRAPH_H, width: w, height: GRAPH_H, class: 'nt-svg ntv-svg', role: 'img', tabindex: '0',
      'data-cols': L.cols, 'data-testid': 'node-telemetry-plot',
      'aria-label': g.title + ': ' + count + kind + ' from ' + dateText(t0) +
        (L.lo != null ? ', lowest ' + NT.fmt(L.lo) + u + ', highest ' + NT.fmt(L.hi) + u : '') + '. Arrow keys step through them' +
        (CLOSER[v.st.range] ? ', Enter looks closer.' : '.'),
    });
    var base = GRAPH_H - PAD.b;
    m.ax.ticks.forEach(function (val) {
      var y = L.y(val);
      s.appendChild(NT.svg('line', { x1: PAD.l, x2: w - PAD.r, y1: y, y2: y, class: 'nt-grid' }));
      s.appendChild(NT.svg('text', { x: PAD.l - 6, y: y + 4, class: 'nt-tick', 'text-anchor': 'end' }, NT.fmt(val)));
    });
    NT.timeTicks(t0, t1, L.cols).forEach(function (k) {
      var x = L.x(k.t);
      var half = k.label.length * 3.1;
      s.appendChild(NT.svg('line', { x1: x, x2: x, y1: PAD.t, y2: base, class: 'nt-grid' }));
      s.appendChild(NT.svg('text', { x: x, y: GRAPH_H - 7, class: 'nt-tick', 'text-anchor': x + half > w - 2 ? 'end' : x - half < PAD.l - 4 ? 'start' : 'middle' }, k.label));
    });
    if (g.limit) {
      var ly = L.y(NT.TX_LIMIT);
      s.appendChild(NT.svg('line', { x1: PAD.l, x2: w - PAD.r, y1: ly, y2: ly, class: 'ntv-limit', 'data-testid': 'node-telemetry-limit' }));
      // At the left: the restart marks above the line are mostly recent.
      s.appendChild(NT.svg('text', { x: PAD.l + 4, y: ly - 5, class: 'ntv-limit-label', 'text-anchor': 'start' }, 'Limit ' + NT.TX_LIMIT + ' %'));
    }
    var dots = [];
    L.lines.forEach(function (ln, k) {
      var grp = NT.svg('g', { class: 'ntv-s-' + g.lines[k].colour });
      if (m.banded && ln.band) grp.appendChild(NT.svg('path', { d: ln.band, class: 'ntv-band', 'data-testid': 'node-telemetry-band' }));
      if (ln.d) grp.appendChild(NT.svg('path', { d: ln.d, class: g.lines[k].dash ? 'ntv-line ntv-dashed' : 'ntv-line', 'data-testid': 'node-telemetry-line' }));
      var n = ln.xs.length;
      if (n) grp.appendChild(NT.svg('circle', { cx: ln.xs[n - 1], cy: ln.ys[n - 1], r: 4, class: 'ntv-dot' }));
      var mark = NT.svg('circle', { r: 4, class: 'ntv-dot', visibility: 'hidden', 'data-testid': 'node-telemetry-marker-dot' });
      dots.push(mark);
      grp.appendChild(mark);
      s.appendChild(grp);
    });
    if (g.restarts) {
      (Array.isArray(a.restarts) ? a.restarts : []).forEach(function (t) {
        if (!(t >= t0 && t < t1)) return;
        var x = L.x(t);
        var mk = NT.svg('path', { d: 'M' + (x - 4) + ' ' + (PAD.t - 3) + 'h8l-4 7z', class: 'ntv-restart', 'data-testid': 'node-telemetry-restart-mark' });
        mk.appendChild(NT.svg('title', {}, 'Restart, ' + NT.when(t)));
        s.appendChild(mk);
      });
    }
    var hair = NT.svg('line', { y1: PAD.t, y2: base, class: 'nt-cross', visibility: 'hidden', 'data-testid': 'node-telemetry-marker' });
    s.appendChild(hair);
    m.hair = hair;
    m.dots = dots;
    p.m = m;
    p.svg = s;
    // The pointer and the keys stop at the reference line's real readings
    // (nearest on their times), never at drawn columns; the marker then
    // finds every line's own nearest reading (markPanel).
    var span = Math.max(1, t1 - t0);
    var iw = w - PAD.l - PAD.r;
    function show(i, how) {
      if (v !== current || p.m !== m) return;
      if (i < 0 || !count) {
        setMarker(v, null, p, how === 'escape');
        return;
      }
      setMarker(v, ref.ts[i], p);
      if (how === 'key') announce(v, p);
    }
    NT.interact(s, w, count, function (px) {
      return NT.nearest(ref.ts, t0 + (px - PAD.l) / iw * span);
    }, show, {
      frame: nextFrame,
      current: function () { return v.mark.t == null || !count ? -1 : NT.nearest(ref.ts, v.mark.t); },
      enter: function (i) {
        if (v !== current || p.m !== m) return;
        lookCloser(v, p, v.mark.t != null ? v.mark.t : ref.ts[i]);
      },
    });
    p.plot.textContent = '';
    p.plot.appendChild(s);
  }

  // The table, from the answer shown, without the hidden graphs' columns:
  // built when its fold opens.
  function fillTable(v) {
    if (!v.answer || v.tableBox.firstChild) return;
    var m = tableModel(v.answer, v.set.hiddenGraphs);
    var t = el('table', 'nr-table nt-table');
    t.setAttribute('data-testid', 'node-telemetry-view-table');
    var thead = el('thead');
    var hr = el('tr');
    m.head.forEach(function (h, i) {
      var th = el('th', null, h);
      th.setAttribute('scope', 'col');
      if (i) th.setAttribute('data-col', String(i - 1));
      hr.appendChild(th);
    });
    thead.appendChild(hr);
    t.appendChild(thead);
    var body = el('tbody');
    m.rows.forEach(function (r) {
      var tr = el('tr');
      r.forEach(function (c, i) {
        var cell = el(i ? 'td' : 'th', null, c);
        if (!i) cell.setAttribute('scope', 'row');
        tr.appendChild(cell);
      });
      body.appendChild(tr);
    });
    t.appendChild(body);
    v.tableBox.appendChild(t);
  }

  // The graphs shown whose plot is not drawn, or whose width moved by more
  // than 8 px (a resize, a per-row change, a graph shown again): every
  // width read first, then the drawing, one layout for all; no request. A
  // graph drawn again shows the marker where the others do, and keeps the
  // focus.
  function relayout(v) {
    var shown = v.panels.filter(function (p) { return !p.off; });
    var widths = shown.map(function (p) { return p.plot.clientWidth; });
    var focused = focusedGraph(v);
    shown.forEach(function (p, i) {
      if (p.m && Math.abs(Math.max(200, Math.floor(widths[i])) - p.w) <= 8) return;
      drawPlot(v, p, widths[i]);
      if (v.mark.t != null) markPanel(p, v.mark.t);
      if (p.graph.id === focused) p.svg.focus({ preventScroll: true });
    });
  }

  // The plots are drawn at the width they get, so a resize redraws those
  // whose width changed (at most once per RESIZE_MS).
  function onResize() {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () {
      var v = current;
      if (!v || !v.answer || !v.box.isConnected) return;
      relayout(v);
    }, RESIZE_MS);
  }

  function init(container, routeParam) {
    destroy();
    titleVisit = root.PageTitle ? root.PageTitle.visit() : -1;
    container.textContent = '';
    var m = /^([0-9a-fA-F]{64})\/telemetry$/.exec(routeParam || '');
    if (!m) {
      container.appendChild(el('div', 'ntv-msg', 'Invalid telemetry URL.'));
      return;
    }
    var params = root.URLState ? root.URLState.parseHash(root.location.hash).params : {};
    // This viewer's settings: the opening range when the link names
    // none (opening: the range is the setting's, not the link's).
    var set = viewerSettings();
    var v = {
      pk: m[1], st: parseState(params, set.openRange), periodGen: 0, today: null, answer: null, ready: { today: false, period: false }, scrolled: false,
      on: false, refocus: null, mark: { t: null, src: null, updates: 0 },
      set: set, openRange: set.openRange, opening: !rangeOf(params.range), hiddenKey: null,
    };
    current = v;
    build(v, container);
    root.addEventListener('resize', onResize);
    root.addEventListener('theme-changed', onSettings);
    enabled().then(function (on) {
      if (v !== current) return;
      if (!on) {
        say(v, NT.refusalText(404));
        v.box.classList.add('ntv-empty');
        return;
      }
      v.on = true;
      // Two requests, in parallel (§7).
      loadToday(v);
      loadPeriod(v);
    });
  }

  function destroy() {
    current = null;
    clearTimeout(resizeTimer);
    root.removeEventListener('resize', onResize);
    root.removeEventListener('theme-changed', onSettings);
  }

  root.NodeTelemetryView = {
    RANGES: RANGES,
    DEFAULT_RANGE: DEFAULT_RANGE,
    TOPICS: TOPICS,
    GRAPH_H: GRAPH_H,
    PAD: PAD,
    gridLines: gridLines,
    tableLines: tableLines,
    // This viewer's settings: the rule the customizer reads lazily.
    SETTINGS: SETTINGS,
    shownGrid: shownGrid,
    openingFallback: openingFallback,
    parseState: parseState,
    stateParams: stateParams,
    seriesUrl: seriesUrl,
    periodOf: periodOf,
    stepBack: stepBack,
    stepForward: stepForward,
    rangesAvailable: rangesAvailable,
    lineData: lineData,
    gapOf: gapOf,
    bucketLabel: bucketLabel,
    periodNote: periodNote,
    restartsFoot: restartsFoot,
    inPeriod: inPeriod,
    restWhen: restWhen,
    floodFoot: floodFoot,
    flagsFoot: flagsFoot,
    tableModel: tableModel,
    introParts: introParts,
    // One marker and the closer look.
    CLOSER: CLOSER,
    closerLook: closerLook,
    tolOf: tolOf,
    readingAt: readingAt,
    plotModel: plotModel,
    markPanel: markPanel,
    setMarker: setMarker,
  };
  if (typeof root.registerPage === 'function') root.registerPage('node-telemetry', { init: init, destroy: destroy, update: update });
})(typeof window !== 'undefined' ? window : this);
