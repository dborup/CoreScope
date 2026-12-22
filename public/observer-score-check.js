/* observer-score-check.js — does an observer's score data look right?
 * (#1397 M2)
 *
 * classify(days, opts) reads the observer's daily summary
 * (GET /api/observers/{id}/daily, #1397 M5: one row per closed UTC day) over
 * a recent window and says which one of these holds:
 *
 *   fits-network  the threshold inferred from the score is the network SF's
 *   fits-sf10     it is SF10's while the network runs another SF: probably an
 *                 LR11x0 radio, whose firmware scores as if at SF10
 *                 (RadioLibWrapper::packetScore; meshcore-dev/MeshCore#4125)
 *   constant      the score is not the radio's: the observer runs software
 *                 that fills in 1000 (meshcore-ha), or, on SF7-SF9, nearly
 *                 every scored packet below 0 dB scored 1000 while too few
 *                 scores could be inverted to fit an SF
 *   changed       the inferred threshold moved during the window (two runs
 *                 of days that each agree, more than CHANGE_MIN_DB apart):
 *                 probably a new radio or firmware; no side is picked
 *   no-score      (almost) no observation carries a score
 *   insufficient  too few days, observations or invertible scores to tell
 *   no-fit        none of the above clearly; the measured value is kept
 *
 * Days combine by their counts: totals are sums, and the threshold is the
 * median of the daily medians weighted by each day's threshold count (one
 * busy day outweighs six quiet ones), not a plain mean of medians.
 *
 * The data test for constant is a fallback: a radio scoring at SF10 or above
 * (an SF10+ network, or an LR11x0 on any SF) reaches 1000 below 0 dB on
 * short frames, but it still scores 0 < score < 1000 on weaker or longer
 * ones, and those invert to its SF. A source that fills in 1000 never does.
 * So the fit decides whenever MIN_THRESHOLD_SAMPLES scores invert, and the
 * data test never decides at SF10 or above, or with no known threshold.
 *
 * The network SF and its threshold come from /api/config/client linkMargin
 * (public/link-margin.js; never a hardcoded SF). The firmware threshold
 * table stays in Go (internal/lora); the browser holds only the one entry
 * this check needs on its own, SF10's, as LR11X0_THRESHOLD_DB
 * (test-observer-score-check.js compares it with internal/lora).
 *
 * Pure: no DOM, no network, no app globals. window.ObserverScoreCheck in
 * the browser, module.exports in Node. describe(result) is the wording.
 *
 * The limits below could go into the customizer later (AGENTS.md rule 8).
 */
(function () {
  'use strict';

  var LIMITS = {
    WINDOW_DAYS: 7,             // the last 7 closed UTC days
    MIN_DAYS: 3,                // days with data in the window
    MIN_OBSERVATIONS: 200,      // observations in the window
    NO_SCORE_MAX_SHARE: 0.05,   // below this share with a score: none sent
    MIN_LOW_SNR: 30,            // scored packets below 0 dB for a data verdict
    CONSTANT_MIN_SHARE: 0.9,    // of them, the share at 1000 that is constant
    MIN_THRESHOLD_SAMPLES: 50,  // scores the threshold could be inferred from
    FIT_TOLERANCE_DB: 1,        // |inferred - SF threshold|; SFs are 2.5 dB apart
    CHANGE_MIN_DAYS: 2,         // days on each side of a threshold change
    CHANGE_MIN_DAY_SAMPLES: 10, // a day's thresholds for it to count there
    CHANGE_MIN_DB: 2,           // gap between the two runs; a real change of
                                // radio or firmware is one SF step (2.5 dB) or
                                // more, less is day noise or a slow drift
    LR11X0_SF: 10,
    LR11X0_THRESHOLD_DB: -15,   // firmware snr_threshold[SF10]
    // client_version of software that sends a constant score of 1000; the
    // server's constantScoreClientPrefix (cmd/server/observation_score_filter.go)
    CONSTANT_SCORE_CLIENT: 'meshcore-dev/meshcore-ha',
  };
  var EPS = 1e-9;
  var DAY_MS = 86400000;
  var DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

  // Cast at the boundary: a finite number or a numeric string, else null.
  function num(v) {
    if (typeof v === 'number') return isFinite(v) ? v : null;
    if (typeof v === 'string' && v.trim() !== '') {
      var n = Number(v);
      return isFinite(n) ? n : null;
    }
    return null;
  }
  function count(v) {
    var n = num(v);
    return n == null || n < 0 ? 0 : Math.floor(n);
  }

  function dayKey(ms) { return new Date(ms).toISOString().slice(0, 10); }

  // The last WINDOW_DAYS closed UTC days before nowMs: { from, to }.
  function windowRange(nowMs) {
    var today = Math.floor(nowMs / DAY_MS) * DAY_MS;
    return { from: dayKey(today - LIMITS.WINDOW_DAYS * DAY_MS), to: dayKey(today - DAY_MS) };
  }

  function constantScoreClient(clientVersion) {
    var f = String(clientVersion == null ? '' : clientVersion).trim().toLowerCase();
    if (f.indexOf('meshcore/') === 0) f = f.slice('meshcore/'.length);
    return f !== '' && f.indexOf(LIMITS.CONSTANT_SCORE_CLIENT) === 0;
  }

  // The median of values weighted by their counts: the smallest value
  // whose cumulative weight reaches half the total. null without a sample.
  function weightedMedian(pairs) {
    var list = pairs.filter(function (p) { return p.w > 0 && p.v != null; })
      .sort(function (a, b) { return a.v - b.v; });
    var total = 0, i;
    for (i = 0; i < list.length; i++) total += list[i].w;
    if (!total) return null;
    var cum = 0;
    for (i = 0; i < list.length; i++) {
      cum += list[i].w;
      if (cum * 2 >= total) return list[i].v;
    }
    return list[list.length - 1].v;
  }
  function round2(v) { return v == null ? null : Math.round(v * 100) / 100; }

  // The threshold changed during the window: the days (by date, those with
  // CHANGE_MIN_DAY_SAMPLES thresholds or more) split into an earlier and a
  // later run, each of CHANGE_MIN_DAYS days and MIN_THRESHOLD_SAMPLES
  // thresholds or more, every day within FIT_TOLERANCE_DB of its own run's
  // weighted median, and the two medians more than CHANGE_MIN_DB apart. One
  // odd day cannot make a run on its own, nor sit in a run it disagrees with.
  // null when no such split exists.
  function thresholdChange(byDay) {
    var L = LIMITS;
    var list = byDay.filter(function (p) { return p.w >= L.CHANGE_MIN_DAY_SAMPLES; })
      .sort(function (a, b) { return a.day < b.day ? -1 : a.day > b.day ? 1 : 0; });
    function run(part) {
      var w = 0, i;
      for (i = 0; i < part.length; i++) w += part[i].w;
      if (w < L.MIN_THRESHOLD_SAMPLES) return null;
      var m = weightedMedian(part);
      for (i = 0; i < part.length; i++) if (Math.abs(part[i].v - m) > L.FIT_TOLERANCE_DB + EPS) return null;
      return m;
    }
    for (var k = L.CHANGE_MIN_DAYS; k <= list.length - L.CHANGE_MIN_DAYS; k++) {
      var before = run(list.slice(0, k)), after = run(list.slice(k));
      if (before == null || after == null || Math.abs(before - after) <= L.CHANGE_MIN_DB + EPS) continue;
      return { beforeDb: round2(before), afterDb: round2(after), lastDayBefore: list[k - 1].day, firstDayAfter: list[k].day };
    }
    return null;
  }

  // The data test for constant can decide only where a radio's own score
  // cannot be 1000 below 0 dB: a known threshold, below SF10.
  function dataTestApplies(r) {
    return r.networkThresholdDb != null && r.networkSf != null && r.networkSf < LIMITS.LR11X0_SF;
  }

  // days: the daily rows; opts: { networkSf, networkThresholdDb, from, to,
  // clientVersion }. Rows outside [from, to] are left out.
  function classify(days, opts) {
    var o = opts || {};
    var from = typeof o.from === 'string' ? o.from : null;
    var to = typeof o.to === 'string' ? o.to : null;
    var r = {
      state: 'insufficient', reason: null, from: from, to: to,
      networkSf: num(o.networkSf), networkThresholdDb: num(o.networkThresholdDb),
      daysWithData: 0, observations: 0, scored: 0, scoredShare: null,
      lowSnrCount: 0, lowSnrScore1000: 0, lowShare: null,
      thresholdCount: 0, thresholdDb: null, spreadDb: null,
      byClient: constantScoreClient(o.clientVersion), byData: false, change: null,
    };
    var thr = [], spread = [];
    (Array.isArray(days) ? days : []).forEach(function (d) {
      if (!d || typeof d !== 'object' || typeof d.day !== 'string' || !DAY_RE.test(d.day)) return;
      if ((from && d.day < from) || (to && d.day > to)) return;
      var n = count(d.observations);
      if (!n) return;
      r.daysWithData++;
      r.observations += n;
      r.scored += Math.min(count(d.scored), n);
      var low = count(d.lowSnrCount);
      r.lowSnrCount += low;
      r.lowSnrScore1000 += Math.min(count(d.lowSnrScore1000), low);
      var tc = count(d.thresholdCount), tm = num(d.thresholdMedian);
      if (tc && tm != null) {
        r.thresholdCount += tc;
        thr.push({ v: tm, w: tc, day: d.day });
        spread.push({ v: num(d.thresholdSpread), w: tc });
      }
    });
    r.scoredShare = r.observations ? r.scored / r.observations : null;
    r.lowShare = r.lowSnrCount ? r.lowSnrScore1000 / r.lowSnrCount : null;
    var lowLooksConstant = r.lowSnrCount >= LIMITS.MIN_LOW_SNR && r.lowShare >= LIMITS.CONSTANT_MIN_SHARE - EPS;
    var fewThresholds = r.thresholdCount < LIMITS.MIN_THRESHOLD_SAMPLES;
    r.byData = lowLooksConstant && fewThresholds && dataTestApplies(r);
    r.thresholdDb = round2(weightedMedian(thr));
    r.spreadDb = round2(weightedMedian(spread));

    if (r.daysWithData < LIMITS.MIN_DAYS) { r.reason = 'few-days'; return r; }
    if (r.observations < LIMITS.MIN_OBSERVATIONS) { r.reason = 'few-observations'; return r; }
    if (r.scoredShare < LIMITS.NO_SCORE_MAX_SHARE) { r.state = 'no-score'; return r; }
    if (r.byClient || r.byData) { r.state = 'constant'; return r; }
    if (fewThresholds || r.thresholdDb == null) { r.reason = lowLooksConstant ? 'constant-unchecked' : 'few-thresholds'; return r; }
    r.change = thresholdChange(thr);
    if (r.change) { r.state = 'changed'; return r; }
    var t = r.thresholdDb, net = r.networkThresholdDb;
    if (net == null) { r.state = 'no-fit'; return r; }
    if (Math.abs(t - net) <= LIMITS.FIT_TOLERANCE_DB + EPS) r.state = 'fits-network';
    else if (r.networkSf !== LIMITS.LR11X0_SF && Math.abs(t - LIMITS.LR11X0_THRESHOLD_DB) <= LIMITS.FIT_TOLERANCE_DB + EPS) r.state = 'fits-sf10';
    else r.state = 'no-fit';
    return r;
  }

  // ---- wording ----------------------------------------------------------

  function int(n) { return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
  function pct(share) { return Math.round(share * 100) + ' %'; }
  function db(v) { return v.toFixed(1) + ' dB'; }
  function plural(n, one, many) { return int(n) + ' ' + (n === 1 ? one : many); }

  var SUMMARY = {
    'fits-network': function (r) { return 'Score fits SF' + r.networkSf; },
    'fits-sf10': function (r) { return 'Score fits SF10, not SF' + r.networkSf; },
    constant: function () { return 'Score looks constant'; },
    'no-score': function () { return 'No score sent'; },
    insufficient: function () { return 'Not enough data to tell'; },
    'no-fit': function () { return 'Score fits no SF clearly'; },
    changed: function () { return 'Score threshold changed'; },
  };

  function inferred(r) {
    return 'Threshold inferred from the score: ' + db(r.thresholdDb) +
      (r.spreadDb != null ? ' (spread ' + db(r.spreadDb) + ')' : '') +
      ', from ' + plural(r.thresholdCount, 'packet', 'packets') + '.';
  }

  function lowShareLine(r) {
    return pct(r.lowShare) + ' of the ' + plural(r.lowSnrCount, 'scored packet', 'scored packets') +
      ' below 0 dB had a score of 1000.';
  }

  // Why the network's SF does not let the data tell (no-fit, and the
  // constant-unchecked reason).
  function sfUnknown(r) {
    return r.networkSf == null ? 'The network\'s SF is not known here'
      : 'The firmware has no score threshold for SF' + r.networkSf;
  }

  function fewThresholdsLine(r) {
    return (r.thresholdCount ? 'Only ' + plural(r.thresholdCount, 'packet', 'packets') + ' had' : 'No packet had') +
      ' a score between 0 and 1000 that can be checked against an SF; the check needs ' + LIMITS.MIN_THRESHOLD_SAMPLES + '.';
  }

  function stateLines(r) {
    var L = LIMITS;
    switch (r.state) {
      case 'fits-network':
        return ['The score fits SF' + r.networkSf + ', the network\'s setting (' + db(r.networkThresholdDb) + ').', inferred(r)];
      case 'fits-sf10':
        return ['The score fits SF10 (' + db(L.LR11X0_THRESHOLD_DB) + '), while the network uses SF' + r.networkSf +
          '. This is probably an LR11x0 radio, whose firmware scores as if at SF10 (firmware fix pending).', inferred(r)];
      case 'constant': {
        var out = [];
        if (r.byClient) {
          out.push('The observer runs meshcore-ha, which sends a score of 1000 on every packet: the score does not come from the radio.');
          if (r.lowSnrCount === 0) out.push('No packets below 0 dB to check this in the data.');
          else if (r.lowSnrCount < L.MIN_LOW_SNR) out.push('Too few packets below 0 dB (' + int(r.lowSnrCount) + ') to check this in the data.');
          else out.push(lowShareLine(r));
        } else {
          out.push('The score looks constant, not measured by the radio. ' + lowShareLine(r));
          out.push('A radio scoring at SF' + r.networkSf + ' reaches 1000 only from ' + db(r.networkThresholdDb + 10) + ' SNR up, and ' +
            (r.thresholdCount ? 'only ' + plural(r.thresholdCount, 'packet', 'packets') + ' had' : 'no packet had') +
            ' a score between 0 and 1000, so the observer\'s software probably fills it in.');
          out.push('An LR11x0 radio, which scores as if at SF10, can look the same when it hears only short packets.');
        }
        return out;
      }
      case 'no-score':
        return [int(r.scored) + ' of ' + plural(r.observations, 'observation', 'observations') +
          ' carry a score: the observer\'s software does not send one.'];
      case 'no-fit': {
        var known = r.networkThresholdDb == null
          ? sfUnknown(r) + '.'
          : 'It is not within ' + db(L.FIT_TOLERANCE_DB) + ' of the network\'s SF' + r.networkSf + ' (' + db(r.networkThresholdDb) + ')' +
            (r.networkSf !== L.LR11X0_SF ? ' or of SF10 (' + db(L.LR11X0_THRESHOLD_DB) + ')' : '') + '.';
        return [inferred(r), known];
      }
      case 'changed': {
        var c = r.change;
        return ['The threshold inferred from the score changed during the window: ' + db(c.beforeDb) + ' up to ' + c.lastDayBefore +
          ', ' + db(c.afterDb) + ' from ' + c.firstDayAfter + '. Probably a new radio or new firmware.',
          'The check gives a verdict again once fewer than ' + L.CHANGE_MIN_DAYS + ' days from before the change are left in the window.'];
      }
      default:
        if (r.reason === 'few-thresholds') return [fewThresholdsLine(r)];
        if (r.reason === 'constant-unchecked') {
          var why = r.networkThresholdDb == null ? sfUnknown(r)
            : 'At SF' + r.networkSf + ' a radio\'s own score can reach 1000 below 0 dB';
          return [lowShareLine(r) + ' ' + why + ', so that does not show a constant score.', fewThresholdsLine(r)];
        }
        return ['Data on ' + plural(r.daysWithData, 'day', 'days') + ', ' + plural(r.observations, 'observation', 'observations') +
          '; the check needs at least ' + int(L.MIN_OBSERVATIONS) + ' observations on ' + L.MIN_DAYS + ' days.'];
    }
  }

  // describe(result) → { summary, lines }: plain text, no markup.
  function describe(r) {
    var lines = stateLines(r);
    if (r.observations && r.state !== 'no-score') {
      lines.push('A score on ' + pct(r.scoredShare) + ' of ' + plural(r.observations, 'observation', 'observations') + '.');
    }
    lines.push('Last ' + LIMITS.WINDOW_DAYS + ' closed days (UTC), ' + r.from + ' to ' + r.to +
      ': data on ' + r.daysWithData + ' of them.');
    lines.push('A hint about the score data only, not about the observer\'s reception.');
    return { summary: SUMMARY[r.state](r), lines: lines };
  }

  var api = {
    LIMITS: LIMITS,
    windowRange: windowRange,
    constantScoreClient: constantScoreClient,
    classify: classify,
    describe: describe,
  };
  if (typeof window !== 'undefined') window.ObserverScoreCheck = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
