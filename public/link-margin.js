/* link-margin.js — the link margin of an observation (#1397 M1).
 *
 * margin = SNR − threshold[SF], in dB: the first factor of the firmware's
 * packet score (packetScoreInt in RadioLibWrappers.cpp) without its length
 * penalty. The threshold table lives in the server (cmd/server/link_margin.go);
 * /api/config/client linkMargin sends the configured SF and its threshold,
 * which roles.js passes to configure(). Until then, and for an SF the firmware
 * has no threshold for, every margin is null.
 *
 * Standalone, no app globals: window.LinkMargin in the browser,
 * module.exports in Node. Loaded before roles.js and packet-filter.js.
 */
(function () {
  'use strict';

  var cfgSf = null;
  var cfgThreshold = null;

  // Cast at the boundary: a finite number or a numeric string, else null.
  function num(v) {
    if (typeof v === 'number') return isFinite(v) ? v : null;
    if (typeof v === 'string' && v.trim() !== '') {
      var n = Number(v);
      return isFinite(n) ? n : null;
    }
    return null;
  }

  function marginDb(snr, thresholdDb) {
    var s = num(snr), t = num(thresholdDb);
    return s == null || t == null ? null : s - t;
  }

  // cfg is /api/config/client linkMargin: { sf, snrThresholdDb }.
  function configure(cfg) {
    cfgSf = cfg ? num(cfg.sf) : null;
    cfgThreshold = cfg ? num(cfg.snrThresholdDb) : null;
  }

  function sf() { return cfgSf; }
  function thresholdDb() { return cfgThreshold; }
  function marginForSnr(snr) { return marginDb(snr, cfgThreshold); }

  // The firmware's packet score, 0–1000, or null when none was sent.
  function scoreOf(v) { return num(v); }

  function formatMargin(m) {
    if (m == null) return '—';
    return (m > 0 ? '+' : '') + m.toFixed(1) + ' dB';
  }

  function formatScore(v) {
    var s = num(v);
    return s == null ? '—' : String(Math.round(s));
  }

  // One line for a tooltip or a caption: what the margin is measured against.
  function explain() {
    if (cfgSf == null) return 'Margin: SNR minus the SF threshold; the radio settings are not known';
    if (cfgThreshold == null) return 'Margin: the firmware has no SNR threshold for SF' + cfgSf;
    return 'Margin: SNR minus the SF' + cfgSf + ' threshold (' + cfgThreshold + ' dB)';
  }

  var api = {
    marginDb: marginDb,
    configure: configure,
    sf: sf,
    thresholdDb: thresholdDb,
    marginForSnr: marginForSnr,
    scoreOf: scoreOf,
    formatMargin: formatMargin,
    formatScore: formatScore,
    explain: explain,
  };
  if (typeof window !== 'undefined') window.LinkMargin = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
