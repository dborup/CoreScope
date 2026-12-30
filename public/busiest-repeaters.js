/* === CoreScope — busiest-repeaters.js ===
 * Busiest Repeaters' rows and seen-airtime cells, shared by Analytics ›
 * Repeater Metrics (analytics.js, the full table) and Analytics › Airtime
 * (analytics-airtime.js, its ten busiest, #1805). One rule for both: which
 * nodes are listed, their order, the "≥" lower bound and the flag at the
 * duty-cycle limit.
 *
 * relay_count_1h/24h come with every repeater/room row of /api/nodes
 * (cmd/server/repeater_liveness.go): distinct non-advert packets in which
 * the node was resolved as a path hop. est_airtime_pct_24h and
 * est_airtime_peak_pct (#697 M2) are absent on an older server; such a row
 * sorts last by airtime and shows a dash. A repeater that is also an
 * observer reports its real TX airtime (RF Health), so callers leave it
 * out by default.
 */
(function (root) {
  'use strict';

  // Sort key → [primary, secondary] row fields; the name breaks the last tie.
  var ORDER = { '24h': ['relay24h', 'relay1h'], '1h': ['relay1h', 'relay24h'], peak: ['estPeak', 'relay24h'] };

  var AIRTIME_TITLE = 'Seen airtime: LoRa time-on-air of the relayed packets the observers saw. A lower bound: on staging data the real airtime was about 1.5 to 2 times higher for well-observed repeaters and up to 50 times for others. Flagged when even the seen part is at or above the 10% duty-cycle limit.';

  // #1916: a seen airtime (est_airtime_pct_24h, the DAGI card's
  // seenAirtimePct) is a share of a full 24 h. While the server holds fewer
  // hours (after a restart) it is too low; it is not scaled up, as part of a
  // day is not the day's share. The one sentence for wherever that is shown.
  var PARTIAL_AIRTIME_TEXT = 'Seen airtime is a share of a full 24 h, so it is too low until the server holds 24 h.';

  // observerIds: a Set of lower-case observer ids, which are node public keys.
  function rows(nodes, observerIds, sortKey, includeObservers) {
    var order = ORDER[sortKey] || ORDER['24h'];
    var primary = order[0], secondary = order[1];
    var pct = function (v) { return v == null || isNaN(Number(v)) ? null : Number(v); };
    var rank = function (v) { return v == null ? -1 : v; };
    return (Array.isArray(nodes) ? nodes : [])
      .filter(function (n) { return n && (n.role === 'repeater' || n.role === 'room') && Number(n.relay_count_24h) > 0; })
      .map(function (n) {
        return {
          pk: n.public_key,
          name: n.name || (n.public_key ? n.public_key.slice(0, 12) : '?'),
          role: n.role,
          relay1h: Number(n.relay_count_1h) || 0,
          relay24h: Number(n.relay_count_24h) || 0,
          estAvg: pct(n.est_airtime_pct_24h),
          estPeak: pct(n.est_airtime_peak_pct),
          observer: !!n.public_key && !!observerIds && observerIds.has(String(n.public_key).toLowerCase()),
        };
      })
      .filter(function (r) { return includeObservers || !r.observer; })
      .sort(function (a, b) {
        return (rank(b[primary]) - rank(a[primary])) || (rank(b[secondary]) - rank(a[secondary])) || a.name.localeCompare(b.name);
      });
  }

  // A seen-airtime value: a lower bound, so it reads "≥". Formatted and
  // flagged like the observers' real TX airtime (ObserverAirtime, default
  // 10% limit); the flag holds because a lower bound at the limit means the
  // repeater is over it. null: no estimate, shown as a dash. text is plain
  // text ("<0.1%" included); the caller escapes or uses textContent.
  function airtime(pct) {
    var oa = root.ObserverAirtime;
    if (pct == null || !oa) return null;
    var shown = oa.format(pct);
    return { text: pct > 0 && shown.charAt(0) !== '<' ? '≥' + shown : shown, over: oa.isOver(pct) };
  }

  // The lower-case observer ids of a /api/observers answer; none without one.
  function observerIds(resp) {
    return new Set(((resp && resp.observers) || [])
      .map(function (o) { return String((o && o.id) || '').toLowerCase(); }).filter(Boolean));
  }

  root.BusiestRepeaters = { ORDER: ORDER, AIRTIME_TITLE: AIRTIME_TITLE, PARTIAL_AIRTIME_TEXT: PARTIAL_AIRTIME_TEXT, rows: rows, airtime: airtime, observerIds: observerIds };
})(typeof window !== 'undefined' ? window : this);
