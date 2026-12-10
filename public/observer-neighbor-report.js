/* #633 M2 — what an observer's latest /neighbors report holds, as text.
 * Shared by the observer list and its slide-over (observers.js) and the
 * observer page's Direct Neighbors table (observer-detail.js).
 *
 * Pure helpers: no DOM, no app globals. The caller passes its own
 * time-ago formatter where text needs one. Guarded by
 * test-issue-633-observer-neighbors-ui.js.
 *
 * Counts come from the server, which never counts a hidden neighbour
 * (#633 M1): neighbors_count is the visible rows of the latest snapshot,
 * neighbors_total the firmware's total_neighbors minus hidden stored rows,
 * sent only when it is above the count. Nothing here adds a row or a
 * number of its own.
 */
window.ObserverNeighborReport = (function () {
  'use strict';

  var HEARD_UNKNOWN_TITLE = 'The firmware did not know when it last heard this neighbor (heard_secs_ago is null)';
  var SEND_FAILED_TITLE = 'The observer could not send the scope query to this neighbor, so no reply was possible';
  var TIMEOUT_TITLE = 'Scope query timed out';

  function finiteInt(v) {
    if (v == null || v === '') return null;
    var n = Number(v);
    return isFinite(n) && n >= 0 ? Math.floor(n) : null;
  }

  // "12", "12 of 34", or "" when the count is unknown. The total shows only
  // when it is above the count (the server sends it only then too).
  function countText(count, total) {
    var c = finiteInt(count);
    if (c == null) return '';
    var t = finiteInt(total);
    return t != null && t > c ? c + ' of ' + t : String(c);
  }

  // The latest report of a /api/observers row: { reported, at, count, total,
  // countText }. reported is false for an observer that never sent one.
  function neighborsSummary(o) {
    var at = o && o.last_neighbors_report_at ? String(o.last_neighbors_report_at) : '';
    var count = at ? finiteInt(o.neighbors_count) : null;
    var total = at ? finiteInt(o.neighbors_total) : null;
    return {
      reported: !!at,
      at: at,
      count: count,
      total: total != null && count != null && total > count ? total : null,
      countText: at ? countText(count, total) : '',
    };
  }

  // The observer page's summary of the latest report, from its /neighbors
  // answer: the rows it lists and its totalNeighbors. A report with no
  // visible neighbour leaves /neighbors no row to date it by (reportedAt
  // ""), so the observer row's report time dates it, and the page says
  // "0 of 5 listed" as the list and the slide-over do (#1212 review F4).
  // No answer (the request failed) is no report.
  function pageSummary(neighborsData, observer) {
    if (!neighborsData) return neighborsSummary(null);
    var listed = Array.isArray(neighborsData.neighbors) ? neighborsData.neighbors.length : 0;
    return neighborsSummary({
      last_neighbors_report_at: neighborsData.reportedAt || (observer && observer.last_neighbors_report_at),
      neighbors_count: listed,
      neighbors_total: neighborsData.totalNeighbors,
    });
  }

  // The list cell's text "3h ago · 12" (the total is in its title), the
  // slide-over's long form "3h ago · 12 of 34 listed", or "3h ago" when the
  // server sent no count.
  function reportText(s, ago, long) {
    if (!s || !s.reported) return '';
    var when = ago(s.at);
    if (s.count == null) return when;
    if (!long || s.total == null) return when + ' \u00b7 ' + s.count;
    return when + ' \u00b7 ' + s.countText + ' listed';
  }

  // The list cell's title: "Last /neighbors report 3h ago; 12 neighbors
  // listed of 34 reported".
  function reportTitle(s, ago) {
    if (!s || !s.reported) return '';
    var t = 'Last /neighbors report ' + ago(s.at);
    if (s.count == null) return t;
    t += '; ' + s.count + ' neighbor' + (s.count === 1 ? '' : 's') + ' listed';
    if (s.total != null) t += ' of ' + s.total + ' reported';
    return t;
  }

  // The observer page heading: "12 neighbors · report 3h ago" or
  // "12 of 34 listed · report 3h ago".
  function headingText(s, ago) {
    if (!s || !s.reported || s.count == null) return '';
    var n = s.total != null
      ? s.count + ' of ' + s.total + ' listed'
      : s.count + ' neighbor' + (s.count === 1 ? '' : 's');
    return n + ' · report ' + ago(s.at);
  }

  // When the observer last heard a neighbour, in ms: the report's own time
  // minus heard_secs_ago. null when either is unknown: the firmware sends
  // null for "unknown" and never 0, so null must never become "0 s ago".
  function neighborHeardAt(reportedAt, heardSecsAgo) {
    if (heardSecsAgo == null || heardSecsAgo === '') return null;
    var secs = Number(heardSecsAgo);
    if (!isFinite(secs) || secs < 0) return null;
    var base = reportedAt ? Date.parse(reportedAt) : NaN;
    if (!isFinite(base)) return null;
    return base - secs * 1000;
  }

  // The scope cell's text for a neighbour that has no scopes:
  // { text, title } or null for a plain dash.
  function statusNote(status) {
    if (status === 'send_failed') return { text: 'query not sent', title: SEND_FAILED_TITLE };
    if (status === 'timeout') return { text: 'no reply', title: TIMEOUT_TITLE };
    return null;
  }

  function snrOf(n) {
    if (!n || n.snr == null || n.snr === '') return null;
    var v = Number(n.snr);
    return isFinite(v) ? v : null;
  }

  // A copy, strongest SNR first, unknown SNR last; ties keep the server order.
  function sortBySnr(list) {
    var rows = (Array.isArray(list) ? list : []).map(function (n, i) { return { n: n, i: i, s: snrOf(n) }; });
    rows.sort(function (a, b) {
      if (a.s == null && b.s == null) return a.i - b.i;
      if (a.s == null) return 1;
      if (b.s == null) return -1;
      return b.s - a.s || a.i - b.i;
    });
    return rows.map(function (r) { return r.n; });
  }

  // The list column's sort value: "<report ms>:<count>", or "" for never.
  function sortValue(s) {
    if (!s || !s.reported) return '';
    var ms = Date.parse(s.at);
    if (!isFinite(ms)) return '';
    return ms + ':' + (s.count != null ? s.count : '');
  }

  // By time, ties by count. TableSort multiplies the result by the
  // direction, so an unknown part must be a plain lowest value, not "always
  // last": a never-reporting observer is 0, as the numeric column sorted it
  // before (Number('') = 0), and an unknown count is below 0.
  function parseSortValue(v) {
    var parts = String(v == null ? '' : v).split(':');
    var ms = Number(parts[0]);
    var c = parts.length > 1 && parts[1] !== '' ? Number(parts[1]) : NaN;
    return { ms: isFinite(ms) ? ms : 0, c: isFinite(c) ? c : -1 };
  }

  function compareReport(a, b) {
    var pa = parseSortValue(a), pb = parseSortValue(b);
    return pa.ms - pb.ms || pa.c - pb.c;
  }

  return {
    HEARD_UNKNOWN_TITLE: HEARD_UNKNOWN_TITLE,
    countText: countText,
    neighborsSummary: neighborsSummary,
    pageSummary: pageSummary,
    reportText: reportText,
    reportTitle: reportTitle,
    headingText: headingText,
    neighborHeardAt: neighborHeardAt,
    statusNote: statusNote,
    snrOf: snrOf,
    sortBySnr: sortBySnr,
    sortValue: sortValue,
    compareReport: compareReport,
  };
})();
