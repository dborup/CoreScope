/* === CoreScope — recommended-adverts.js ===
 *
 * #1076 M1: does a repeater (or room server) follow the recommended advert
 * settings, e.g. meshguide.dk's advert.interval 0 / flood.advert.interval 66?
 * The recommendation is the operator's config.json nodes.recommendedAdverts,
 * which /api/config/client ships resolved (absent when off). The verdict is a
 * pure function of the advertIntervals estimate the My Mesh card and the
 * health panel already have (docs/api-spec.md, #245): no request, no pass
 * over packets.
 *
 * What can be said with certainty (MeshCore src/helpers/CommonCLI.cpp,
 * examples/simple_repeater): a missed reception makes an observed interval
 * longer, never shorter. So
 *   - an interval clearly shorter than recommended is a certain deviation;
 *   - an interval as long or longer is only "not in conflict";
 *   - a class recommended off is certainly on when a regular, timer-shaped
 *     interval is seen. A lone advert is not proof: a boot sends a zero-hop
 *     advert and the advert / advert.zerohop CLI commands send one without
 *     arming a timer, so adverts with no regular interval are "unknown";
 *   - below minObservations adverts nothing is claimed.
 * The interval_s estimate is already snapped to the firmware's values.
 *
 * html() builds the block from escaped values only.
 */
(function (root) {
  'use strict';

  var ROLES = { repeater: true, room: true };
  var CLASSES = [
    { key: 'zero_hop', label: 'Zero-hop', setting: 'advert.interval', cfgKey: 'zeroHopIntervalMinutes', unitS: 60, unit: 'min',
      extra: 'a boot or a manual advert.zerohop also sends one' },
    { key: 'flood', label: 'Flood', setting: 'flood.advert.interval', cfgKey: 'floodIntervalHours', unitS: 3600, unit: 'h',
      extra: 'a manual advert also sends one' }
  ];
  var LEVELS = {
    warn: { cls: 'status-warn', icon: 'ph-warning', sr: 'Deviation: ' },
    ok: { cls: 'status-ok', icon: 'ph-check-circle', sr: 'Not in conflict: ' },
    unknown: { cls: 'status-muted', icon: 'ph-question', sr: 'Unknown: ' }
  };
  var SUMMARY = {
    deviation: 'Differs from the recommended advert settings',
    insufficient: 'Not enough data to compare with the recommended advert settings',
    ok: 'No deviation from the recommended advert settings observed'
  };

  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function num(v) {
    var n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
    return typeof n === 'number' && isFinite(n) ? n : NaN;
  }

  // The /api/config/client block, cast at the boundary; null means no check.
  // The server resolves every value, so a missing one is a broken block, not
  // a reason to guess.
  function config(raw) {
    if (!raw || typeof raw !== 'object' || raw.enabled !== true) return null;
    var c = {
      zeroHopIntervalMinutes: num(raw.zeroHopIntervalMinutes),
      floodIntervalHours: num(raw.floodIntervalHours),
      minObservations: num(raw.minObservations),
      tolerancePercent: num(raw.tolerancePercent),
      sourceName: typeof raw.sourceName === 'string' ? raw.sourceName.trim() : '',
      sourceUrl: typeof raw.sourceUrl === 'string' && /^https?:\/\/[^\s]+$/i.test(raw.sourceUrl) ? raw.sourceUrl : ''
    };
    if (!(c.zeroHopIntervalMinutes >= 0) || !(c.floodIntervalHours >= 0) || !(c.minObservations >= 1) || !(c.tolerancePercent >= 0)) return null;
    return c;
  }

  function fmtInterval(seconds) {
    var hours = seconds / 3600;
    return hours >= 1 ? Number(hours.toFixed(1)) + ' h' : Math.round(seconds / 60) + ' min';
  }

  function adverts(n, kind) { return n + ' ' + (kind ? kind + ' ' : '') + (n === 1 ? 'advert' : 'adverts'); }

  function checkClass(c, e, cfg) {
    var rec = cfg[c.cfgKey];
    var samples = Math.max(0, num(e && e.samples) || 0);
    var interval = num(e && e.interval_s);
    var regular = !!e && e.status === 'estimated' && interval > 0;
    var enough = regular && samples >= cfg.minObservations;
    var out = { key: c.key, recommended: rec === 0 ? 'off' : 'every ' + rec + ' ' + c.unit, command: 'set ' + c.setting + ' ' + rec };
    var lower = c.label.toLowerCase();
    if (rec === 0) {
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
      (samples === 0 ? 'no adverts heard' : regular ? adverts(samples) + ' heard, ' + cfg.minObservations + ' needed' : 'no regular interval in ' + adverts(samples)) + ')';
    return out;
  }

  // The check for one node, or null when there is none to show: the config
  // is off, the role does not advert on these timers, or the response has
  // no advertIntervals (the health request was made without the opt-in).
  function verdict(intervals, cfg, role) {
    if (!cfg || !intervals || typeof intervals !== 'object' || !ROLES[String(role || '').toLowerCase()]) return null;
    var lines = CLASSES.map(function (c) { return checkClass(c, intervals[c.key], cfg); });
    var levels = lines.map(function (l) { return l.level; });
    var status = levels.indexOf('warn') >= 0 ? 'deviation' : levels.indexOf('unknown') >= 0 ? 'insufficient' : 'ok';
    return { status: status, summary: SUMMARY[status], lines: lines, source: { name: cfg.sourceName, url: cfg.sourceUrl } };
  }

  // The icon is decorative; the line's sr-only label says what it means.
  // The summary needs none: its text says it.
  function icon(level, label) {
    var l = LEVELS[level];
    return '<span class="' + l.cls + '"><svg class="ph-icon" aria-hidden="true"><use href="/icons/phosphor-sprite.svg#' + l.icon + '"/></svg></span>' +
      (label ? '<span class="sr-only">' + l.sr + '</span>' : '');
  }

  function sourceHtml(src) {
    if (!src.name && !src.url) return 'Recommended';
    var name = esc(src.name || src.url);
    return 'Recommended by ' + (src.url ? '<a href="' + esc(src.url) + '" target="_blank" rel="noopener noreferrer">' + name + '</a>' : name);
  }

  function html(v) {
    if (!v) return '';
    var level = v.status === 'deviation' ? 'warn' : v.status === 'ok' ? 'ok' : 'unknown';
    return '<div class="rec-adverts" data-status="' + v.status + '" role="group" aria-label="Recommended advert settings check">' +
      '<div class="rec-adverts-summary">' + icon(level, false) + '<span>' + esc(v.summary) + '</span></div>' +
      v.lines.map(function (l) {
        return '<div class="rec-adverts-line rec-adverts-' + l.level + '" data-class="' + l.key + '" data-level="' + l.level + '">' +
          icon(l.level, true) + '<span class="rec-adverts-text">' + esc(l.text) + '</span> ' +
          '<span class="rec-adverts-fix">' + sourceHtml(v.source) + ': ' + esc(l.recommended) + ' · <code>' + esc(l.command) + '</code></span></div>';
      }).join('') +
      '</div>';
  }

  root.RecommendedAdverts = { config: config, verdict: verdict, html: html, fmtInterval: fmtInterval };
})(typeof window !== 'undefined' ? window : this);
