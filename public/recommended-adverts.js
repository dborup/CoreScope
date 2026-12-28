/* === CoreScope — recommended-adverts.js ===
 *
 * #1076 M1: does a repeater or room server follow the recommended advert
 * settings? The recommendation is the admin's config.json
 * nodes.recommendedAdverts; its defaults (#1076 M2) are advert.interval
 * 240 min and flood.advert.interval 47 h.
 * Both roles run the same CommonCLI advert timers
 * (examples/simple_repeater and examples/simple_room_server, MyMesh.cpp
 * updateAdvertTimer / updateFloodAdvertTimer). The recommendation is the
 * operator's config.json nodes.recommendedAdverts, which /api/config/client
 * ships resolved (absent when off). The verdict is a pure function of the
 * advertIntervals estimate and advertRouteBackfill status the My Mesh card
 * and the health panel already have (docs/api-spec.md, #245): no request,
 * no pass over packets.
 *
 * What can be said with certainty (MeshCore src/helpers/CommonCLI.cpp,
 * examples/simple_repeater): a missed reception makes an observed interval
 * longer, never shorter. So
 *   - an interval clearly shorter than recommended (a range's minimum,
 *     #1130) is a deviation, and the fix sets that minimum;
 *   - an interval as long or longer is only "not in conflict";
 *   - a class recommended off is on when a regular, timer-shaped interval
 *     is seen. A lone advert is not proof: a boot sends a zero-hop advert
 *     and the advert / advert.zerohop CLI commands send one without arming
 *     a timer, so adverts with no regular interval are "unknown";
 *   - with zeroHopAllowOff (#1773) zero-hop off is fine too: no adverts
 *     heard is "not in conflict", and the interval rule still applies;
 *   - below minObservations adverts nothing is claimed;
 *   - while the route-mask backfill is not complete, the flood / zero-hop
 *     split itself may still change (the card's "Route classes
 *     provisional"), so a deviation is only "possible" (level "maybe").
 * The interval_s estimate is already snapped to the firmware's values.
 *
 * html() builds a closed <details>: one summary line on the card, the
 * per-class lines on tap. Every value is escaped.
 */
(function (root) {
  'use strict';

  var ROLES = { repeater: true, room: true };
  var CLASSES = [
    { key: 'zero_hop', label: 'Zero-hop', setting: 'advert.interval', minKey: 'zeroHopIntervalMinutes', maxKey: 'zeroHopIntervalMinutes', unitS: 60, unit: 'min',
      allowOffKey: 'zeroHopAllowOff', sourceKey: 'zeroHopSource',
      extra: 'a boot or a manual advert.zerohop also sends one',
      // Mesh::sendZeroHop sends path_len 0 and Mesh.cpp never relays it, so
      // silence proves nothing beyond the observers' radio range.
      noneHeard: 'no adverts heard; zero-hop adverts are not relayed, so only observers in direct radio range hear them' },
    // #1130: the flood recommendation may be a range (min = max for one value).
    { key: 'flood', label: 'Flood', setting: 'flood.advert.interval', minKey: 'floodIntervalMinHours', maxKey: 'floodIntervalMaxHours', unitS: 3600, unit: 'h', sourceKey: 'source',
      extra: 'a manual advert also sends one' }
  ];
  var LEVELS = {
    warn: { cls: 'status-warn', icon: 'ph-warning', sr: 'Deviation: ' },
    maybe: { cls: 'status-muted', icon: 'ph-warning', sr: 'Possible deviation: ' },
    ok: { cls: 'status-ok', icon: 'ph-check-circle', sr: 'Not in conflict: ' },
    unknown: { cls: 'status-muted', icon: 'ph-question', sr: 'Unknown: ' }
  };
  // The summary's own level, per verdict status.
  var STATUS_LEVEL = { deviation: 'warn', provisional: 'maybe', insufficient: 'unknown', ok: 'ok' };
  var PROVISIONAL = ' — not certain: route classes are provisional';

  // #1751: the shared escapeHtml of app.js, which also drops a name's
  // direction marks; exact=true keeps them for a value that is read back.
  // The body below only runs without app.js, as in unit tests.
  function esc(s, exact) {
    if (typeof window !== 'undefined' && typeof window.escapeHtml === 'function') return window.escapeHtml(s, exact === true);
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function num(v) {
    var n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
    return typeof n === 'number' && isFinite(n) ? n : NaN;
  }

  // The /api/config/client block, cast at the boundary; null means no check.
  // The server resolves every value (sourceName is never empty there), so a
  // missing one is a broken block, not a reason to guess. #1130: a block
  // without floodIntervalMinHours / floodIntervalMaxHours (an older server)
  // is the single value, min = max = floodIntervalHours. #1773: without
  // zeroHopAllowOff zero-hop off is not allowed, and without a usable
  // zeroHopSourceName the zero-hop line credits the shared source; a name
  // alone has no link (never the shared one).
  function config(raw) {
    if (!raw || typeof raw !== 'object' || raw.enabled !== true) return null;
    var single = num(raw.floodIntervalHours);
    var zhName = typeof raw.zeroHopSourceName === 'string' ? raw.zeroHopSourceName.trim() : '';
    var c = {
      zeroHopIntervalMinutes: num(raw.zeroHopIntervalMinutes),
      floodIntervalHours: single,
      floodIntervalMinHours: raw.floodIntervalMinHours == null ? single : num(raw.floodIntervalMinHours),
      floodIntervalMaxHours: raw.floodIntervalMaxHours == null ? single : num(raw.floodIntervalMaxHours),
      minObservations: num(raw.minObservations),
      tolerancePercent: num(raw.tolerancePercent),
      sourceName: typeof raw.sourceName === 'string' ? raw.sourceName.trim() : '',
      sourceUrl: sourceUrl(raw.sourceUrl)
    };
    c.zeroHopAllowOff = raw.zeroHopAllowOff === true && c.zeroHopIntervalMinutes > 0;
    c.zeroHopSourceName = zhName || c.sourceName;
    c.zeroHopSourceUrl = zhName ? sourceUrl(raw.zeroHopSourceUrl) : c.sourceUrl;
    if (!(c.zeroHopIntervalMinutes >= 0) || !(c.floodIntervalHours >= 0) || !(c.minObservations >= 1) || !(c.tolerancePercent >= 0) || !c.sourceName) return null;
    // A range is min <= max; 0 (off) only as both bounds (the single form).
    if (!(c.floodIntervalMinHours >= 0) || !(c.floodIntervalMaxHours >= c.floodIntervalMinHours) || (c.floodIntervalMinHours === 0) !== (c.floodIntervalMaxHours === 0)) return null;
    return c;
  }

  // An absolute http(s) URL, or '' for no link.
  function sourceUrl(u) {
    return typeof u === 'string' && /^https?:\/\/[^\s]+$/i.test(u) ? u : '';
  }

  // Whether a node of this role gets the check at all (and so whether the
  // health request needs include=advertIntervals for it).
  function appliesTo(role) {
    return !!ROLES[String(role || '').toLowerCase()];
  }

  function fmtInterval(seconds) {
    var hours = seconds / 3600;
    return hours >= 1 ? Number(hours.toFixed(1)) + ' h' : Math.round(seconds / 60) + ' min';
  }

  function adverts(n, kind) { return n + ' ' + (kind ? kind + ' ' : '') + (n === 1 ? 'advert' : 'adverts'); }

  // rec is the lower bound: only an interval clearly shorter than it can be
  // proven (#1130), and setting it is the smallest change into the range.
  // Above the upper bound is only "not in conflict", like any longer interval.
  // #1773: with allowOff, off is fine too, so no advert heard is "not in
  // conflict" (the off wording); any advert heard takes the interval rule.
  function checkClass(c, e, cfg) {
    var rec = cfg[c.minKey];
    var hi = cfg[c.maxKey];
    var allowOff = rec > 0 && c.allowOffKey && cfg[c.allowOffKey] === true;
    var samples = Math.max(0, num(e && e.samples) || 0);
    var interval = num(e && e.interval_s);
    var regular = !!e && e.status === 'estimated' && interval > 0;
    var enough = regular && samples >= cfg.minObservations;
    var out = {
      key: c.key, recommended: rec === 0 ? 'off' : (allowOff ? 'off or every ' : 'every ') + rec + (hi > rec ? '–' + hi : '') + ' ' + c.unit,
      command: 'set ' + c.setting + ' ' + rec, source: { name: cfg[c.sourceKey + 'Name'], url: cfg[c.sourceKey + 'Url'] }
    };
    var lower = c.label.toLowerCase();
    if (rec === 0 || (allowOff && samples === 0)) {
      if (enough) {
        out.level = 'warn';
        out.text = c.label + ' adverts are on — heard about every ' + fmtInterval(interval) + ' (' + samples + ' heard)';
      } else if (samples > 0) {
        out.level = 'unknown';
        out.text = adverts(samples, lower) + ' heard, no regular interval — ' + c.extra;
      } else {
        out.level = 'ok';
        out.text = 'No ' + lower + ' adverts heard — not in conflict with the recommendation';
      }
      return out;
    }
    if (enough) {
      var shorter = interval < rec * c.unitS * (1 - cfg.tolerancePercent / 100);
      out.level = shorter ? 'warn' : 'ok';
      out.text = c.label + ' advert about every ' + fmtInterval(interval) + ' (observed) — ' +
        (shorter ? 'more often than recommended' : 'not in conflict with the recommendation');
      return out;
    }
    out.level = 'unknown';
    out.text = c.label + ': not enough data (' +
      (samples === 0 ? (c.noneHeard || 'no adverts heard') : regular ? adverts(samples) + ' heard, ' + cfg.minObservations + ' needed' : 'no regular interval in ' + adverts(samples)) + ')';
    return out;
  }

  function summary(status, n) {
    if (status === 'deviation') return 'Advert settings: ' + n + (n === 1 ? ' differs' : ' differ') + ' from recommended';
    if (status === 'provisional') return 'Advert settings: ' + n + ' may differ (provisional)';
    if (status === 'insufficient') return 'Advert settings: not enough data';
    return 'Advert settings: no deviation observed';
  }

  // The check for one node, or null when there is none to show: the config
  // is off, the role does not advert on these timers, or the response has
  // no advertIntervals (the health request was made without the opt-in).
  // backfill is the response's advertRouteBackfill; anything but status
  // "complete" (missing included) makes a deviation only possible, the same
  // rule as the card's "Route classes provisional".
  function verdict(intervals, cfg, role, backfill) {
    if (!cfg || !intervals || typeof intervals !== 'object' || !appliesTo(role)) return null;
    var provisional = !backfill || backfill.status !== 'complete';
    var lines = CLASSES.map(function (c) {
      var l = checkClass(c, intervals[c.key], cfg);
      if (provisional && l.level === 'warn') { l.level = 'maybe'; l.text += PROVISIONAL; }
      return l;
    });
    var count = function (level) { return lines.filter(function (l) { return l.level === level; }).length; };
    var status = count('warn') ? 'deviation' : count('maybe') ? 'provisional' : count('unknown') ? 'insufficient' : 'ok';
    return {
      status: status, summary: summary(status, count('warn') || count('maybe')),
      lines: lines, source: { name: cfg.sourceName, url: cfg.sourceUrl }
    };
  }

  // The icon is decorative; the line's sr-only label says what it means.
  // The summary needs none: its text says it.
  function icon(level, label) {
    var l = LEVELS[level];
    return '<span class="' + l.cls + '"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#' + l.icon + '"/></svg></span>' +
      (label ? '<span class="sr-only">' + l.sr + '</span>' : '');
  }

  function sourceHtml(src) {
    var name = esc(src.name);
    return 'Recommended by ' + (src.url ? '<a href="' + esc(src.url) + '" target="_blank" rel="noopener noreferrer">' + name + '</a>' : name);
  }

  function html(v) {
    if (!v) return '';
    return '<details class="rec-adverts" data-status="' + v.status + '">' +
      '<summary class="rec-adverts-summary">' + icon(STATUS_LEVEL[v.status], false) + '<span>' + esc(v.summary) + '</span>' +
      '<svg class="ph-icon rec-adverts-caret" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#ph-caret-right"/></svg></summary>' +
      v.lines.map(function (l) {
        return '<div class="rec-adverts-line rec-adverts-' + l.level + '" data-class="' + l.key + '" data-level="' + l.level + '">' +
          icon(l.level, true) + '<span class="rec-adverts-text">' + esc(l.text) + '</span> ' +
          '<span class="rec-adverts-fix">' + sourceHtml(l.source) + ': ' + esc(l.recommended) + ' · <code>' + esc(l.command) + '</code></span></div>';
      }).join('') +
      '</details>';
  }

  root.RecommendedAdverts = { config: config, appliesTo: appliesTo, verdict: verdict, html: html, fmtInterval: fmtInterval };
})(typeof window !== 'undefined' ? window : this);
