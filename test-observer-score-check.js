/**
 * #1397 M2 — does an observer's score data look right? The classifier in the
 * real public/observer-score-check.js, loaded in a vm sandbox with no DOM.
 *
 * The input is GET /api/observers/{id}/daily's days (#1397 M5: one row per
 * observer and closed UTC day) plus the network SF and its threshold from
 * /api/config/client linkMargin (public/link-margin.js holds them).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

let passed = 0, failed = 0;
function t(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}

const SRC = path.join(__dirname, 'public/observer-score-check.js');
const ctx = { window: {}, Math, Number, String, Date, isFinite };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(SRC, 'utf8'), ctx);
const C = ctx.window.ObserverScoreCheck;
// vm objects come from another realm: compare through JSON.
const plain = v => JSON.parse(JSON.stringify(v));

const FROM = '2026-12-15', TO = '2026-12-21';
const SF8 = { networkSf: 8, networkThresholdDb: -10, from: FROM, to: TO };
function day(d, extra) {
  return Object.assign({
    day: d, observations: 300, scored: 280, snrCount: 300, lowSnrCount: 90, lowSnrScore1000: 0,
    sf: 8, thresholdCount: 150, thresholdMedian: -10.1, thresholdSpread: 0.6,
  }, extra || {});
}
function week(extra) {
  const out = [];
  for (let i = 15; i <= 21; i++) out.push(day('2026-12-' + i, typeof extra === 'function' ? extra(i) : extra));
  return out;
}
const classify = (days, opts) => plain(C.classify(days, Object.assign({}, SF8, opts || {})));

console.log('\n=== #1397 M2 observer score check ===');

t('the module is standalone and exports the classifier and its constants', () => {
  assert.strictEqual(typeof C.classify, 'function');
  assert.strictEqual(typeof C.windowRange, 'function');
  assert.strictEqual(typeof C.describe, 'function');
  for (const k of ['WINDOW_DAYS', 'MIN_DAYS', 'MIN_OBSERVATIONS', 'NO_SCORE_MAX_SHARE', 'MIN_LOW_SNR',
    'CONSTANT_MIN_SHARE', 'MIN_THRESHOLD_SAMPLES', 'FIT_TOLERANCE_DB', 'LR11X0_SF', 'LR11X0_THRESHOLD_DB',
    'CONSTANT_SCORE_CLIENT', 'CHANGE_MIN_DAYS', 'CHANGE_MIN_DAY_SAMPLES', 'CHANGE_MIN_DB']) assert.ok(k in C.LIMITS, k + ' missing');
  const src = fs.readFileSync(SRC, 'utf8');
  assert.ok(!/document\.|innerHTML|fetch\(|api\(/.test(src), 'no DOM or network in the classifier');
});

t('window: the last 7 closed UTC days, today excluded', () => {
  assert.deepStrictEqual(plain(C.windowRange(Date.UTC(2026, 11, 22, 0, 0, 1))), { from: FROM, to: TO });
  assert.deepStrictEqual(plain(C.windowRange(Date.UTC(2026, 11, 22, 23, 59, 59))), { from: FROM, to: TO });
  assert.deepStrictEqual(plain(C.windowRange(Date.UTC(2027, 0, 3, 12))), { from: '2026-12-27', to: '2027-01-02' }, 'across a year');
  assert.strictEqual(C.LIMITS.WINDOW_DAYS, 7);
});

t('fits the network SF: inferred threshold within the tolerance of SF8', () => {
  const r = classify(week());
  assert.strictEqual(r.state, 'fits-network');
  assert.strictEqual(r.thresholdDb, -10.1);
  assert.strictEqual(r.daysWithData, 7);
  assert.strictEqual(r.observations, 2100);
  assert.strictEqual(r.scored, 1960);
  assert.strictEqual(r.thresholdCount, 1050);
});

t('never a hardcoded SF8: the configured SF decides what fits', () => {
  const sf9 = { networkSf: 9, networkThresholdDb: -12.5 };
  assert.strictEqual(classify(week({ thresholdMedian: -12.4 }), sf9).state, 'fits-network');
  assert.strictEqual(classify(week(), sf9).state, 'no-fit', '-10 dB on an SF9 network fits no SF the check knows');
  const sf7 = { networkSf: 7, networkThresholdDb: -7.5 };
  assert.strictEqual(classify(week({ thresholdMedian: -7.6 }), sf7).state, 'fits-network');
});

t('fits SF10 on another network SF: probably LR11x0', () => {
  const r = classify(week({ thresholdMedian: -14.8, thresholdSpread: 0.9 }));
  assert.strictEqual(r.state, 'fits-sf10');
  assert.strictEqual(r.thresholdDb, -14.8);
  assert.strictEqual(r.networkSf, 8);
});

t('on an SF10 network, -15 dB is the network fit, not LR11x0', () => {
  const r = classify(week({ thresholdMedian: -15.1 }), { networkSf: 10, networkThresholdDb: -15 });
  assert.strictEqual(r.state, 'fits-network');
});

t('the tolerance boundary: 1.0 dB fits, 1.01 dB does not', () => {
  assert.strictEqual(C.LIMITS.FIT_TOLERANCE_DB, 1);
  assert.strictEqual(classify(week({ thresholdMedian: -11 })).state, 'fits-network');
  assert.strictEqual(classify(week({ thresholdMedian: -11.01 })).state, 'no-fit');
  assert.strictEqual(classify(week({ thresholdMedian: -16 })).state, 'fits-sf10');
  assert.strictEqual(classify(week({ thresholdMedian: -16.01 })).state, 'no-fit');
});

t('fits no SF clearly: the measured value and spread are kept', () => {
  const r = classify(week({ thresholdMedian: -7.7, thresholdSpread: 2.5 }));
  assert.strictEqual(r.state, 'no-fit');
  assert.strictEqual(r.thresholdDb, -7.7);
  assert.strictEqual(r.spreadDb, 2.5);
  // halfway between SF8 and SF10
  assert.strictEqual(classify(week({ thresholdMedian: -12.5 })).state, 'no-fit');
});

t('days combine by their counts, not as a mean of medians', () => {
  // six small days at -15 dB and one big day at -10 dB: the plain mean of the
  // medians is -14.3 (SF10-ish), the count-weighted median is -10 (SF8).
  const days = week(i => i === 21
    ? { thresholdCount: 5000, thresholdMedian: -10 }
    : { thresholdCount: 60, thresholdMedian: -15 });
  const r = classify(days);
  assert.strictEqual(r.thresholdDb, -10);
  assert.strictEqual(r.state, 'fits-network');
  // and the other way round
  const days2 = week(i => i === 21
    ? { thresholdCount: 10, thresholdMedian: -10 }
    : { thresholdCount: 200, thresholdMedian: -15 });
  assert.strictEqual(classify(days2).thresholdDb, -15);
});

t('days without a threshold do not count toward the median', () => {
  const days = week(i => i < 18 ? { thresholdCount: 0, thresholdMedian: null, thresholdSpread: null } : {});
  const r = classify(days);
  assert.strictEqual(r.thresholdCount, 600);
  assert.strictEqual(r.thresholdDb, -10.1);
});

t('days outside the window are ignored', () => {
  const days = week().concat([day('2026-12-14', { thresholdCount: 99999, thresholdMedian: -15 }), day('2026-12-22', { thresholdCount: 99999, thresholdMedian: -15 })]);
  const r = classify(days);
  assert.strictEqual(r.daysWithData, 7);
  assert.strictEqual(r.state, 'fits-network');
});

t('constant score from the data: the share at 1000 below 0 dB', () => {
  const r = classify(week({ scored: 220, lowSnrCount: 140, lowSnrScore1000: 140, thresholdCount: 0, thresholdMedian: null, thresholdSpread: null }));
  assert.strictEqual(r.state, 'constant');
  assert.strictEqual(r.lowSnrCount, 980);
  assert.strictEqual(r.lowSnrScore1000, 980);
  assert.strictEqual(r.lowShare, 1);
  assert.strictEqual(r.byClient, false);
  assert.strictEqual(r.byData, true);
});

t('constant needs the share over many packets, not single hits', () => {
  // a few 1000s below 0 dB (an SF10-scoring radio, short frames) is no flag
  const r = classify(week({ thresholdMedian: -14.8, lowSnrCount: 120, lowSnrScore1000: 6 }));
  assert.strictEqual(r.state, 'fits-sf10');
  // 4 low-SNR packets a day, all 1000: 28 < MIN_LOW_SNR (30), no data verdict
  const thin = classify(week({ lowSnrCount: 4, lowSnrScore1000: 4, thresholdCount: 0, thresholdMedian: null }));
  assert.notStrictEqual(thin.state, 'constant');
  assert.strictEqual(thin.state, 'insufficient');
  // the share boundary (with too few inverted thresholds, F1)
  const at = classify(week({ lowSnrCount: 100, lowSnrScore1000: 90, thresholdCount: 7 }));
  assert.strictEqual(at.state, 'constant', '90 % is constant');
  const below = classify(week({ lowSnrCount: 100, lowSnrScore1000: 89, thresholdCount: 7 }));
  assert.strictEqual(below.state, 'insufficient', '89 % is not');
  assert.strictEqual(below.reason, 'few-thresholds');
  // the threshold boundary: from 50 inverted thresholds the fit decides
  assert.strictEqual(classify(week({ lowSnrCount: 100, lowSnrScore1000: 100, thresholdCount: 7, thresholdMedian: -10 })).state, 'constant', '49');
  assert.strictEqual(classify(week(i => ({ lowSnrCount: 100, lowSnrScore1000: 100, thresholdCount: i === 21 ? 8 : 7, thresholdMedian: -10 }))).state, 'fits-network', '50');
});

t('meshcore-ha lands in constant, never in fits, whatever its data', () => {
  const ha = { clientVersion: 'meshcore-dev/meshcore-ha:2.4.0' };
  // its 1000s are never inverted (M5), and it has weak packets: confirmed
  const a = classify(week({ lowSnrCount: 110, lowSnrScore1000: 110, thresholdCount: 0, thresholdMedian: null }), ha);
  assert.strictEqual(a.state, 'constant');
  assert.strictEqual(a.byClient, true);
  assert.strictEqual(a.byData, true);
  // no packet below 0 dB: the data cannot confirm, the client still says so
  const b = classify(week({ lowSnrCount: 0, lowSnrScore1000: 0, thresholdCount: 0, thresholdMedian: null }), ha);
  assert.strictEqual(b.state, 'constant');
  assert.strictEqual(b.byData, false);
  assert.strictEqual(b.lowShare, null);
  // even with rows that would fit SF8
  assert.strictEqual(classify(week(), ha).state, 'constant');
  // case and the meshcore/ prefix, as the server's constantScoreClient
  assert.strictEqual(classify(week(), { clientVersion: 'MeshCore/meshcore-dev/MESHCORE-HA:9' }).state, 'constant');
  assert.strictEqual(classify(week(), { clientVersion: 'meshcoretomqtt/1.0' }).state, 'fits-network');
});

t('no score sent: (almost) no observation carries a score', () => {
  const r = classify(week({ scored: 0, lowSnrCount: 0, lowSnrScore1000: 0, thresholdCount: 0, thresholdMedian: null, thresholdSpread: null }));
  assert.strictEqual(r.state, 'no-score');
  assert.strictEqual(r.scoredShare, 0);
  // 14 of 2100 (0.7 %) still counts as none sent
  assert.strictEqual(classify(week({ scored: 2, lowSnrCount: 0, thresholdCount: 0, thresholdMedian: null })).state, 'no-score');
  // meshcore-ha always sends one (a constant), so a scoreless week is no-score
  assert.strictEqual(classify(week({ scored: 0, lowSnrCount: 0, thresholdCount: 0, thresholdMedian: null }), { clientVersion: 'meshcore-dev/meshcore-ha:2' }).state, 'no-score');
});

t('not enough data: few days or few packets never give a verdict', () => {
  const few = classify([day('2026-12-20', { observations: 20, scored: 20 }), day('2026-12-21', { observations: 20, scored: 20 })]);
  assert.strictEqual(few.state, 'insufficient');
  assert.strictEqual(few.reason, 'few-days');
  // three days, but only 150 observations
  const small = classify(week(i => i >= 19 ? { observations: 50, scored: 50, snrCount: 50, lowSnrCount: 10, thresholdCount: 40 } : null).filter(d => d.day >= '2026-12-19'));
  assert.strictEqual(small.state, 'insufficient');
  assert.strictEqual(small.reason, 'few-observations');
  // constant-looking and scoreless rows on two days are no verdict either
  assert.strictEqual(classify([day('2026-12-20', { observations: 900, lowSnrCount: 400, lowSnrScore1000: 400 }), day('2026-12-21', { observations: 900, lowSnrCount: 400, lowSnrScore1000: 400 })]).state, 'insufficient');
  assert.strictEqual(classify([day('2026-12-21', { observations: 5000, scored: 0 })]).state, 'insufficient');
  assert.strictEqual(classify([day('2026-12-21', { observations: 5000 })], { clientVersion: 'meshcore-dev/meshcore-ha:1' }).state, 'insufficient');
  // enough packets, too few that can be inverted
  const thr = classify(week({ thresholdCount: 5 }));
  assert.strictEqual(thr.state, 'insufficient');
  assert.strictEqual(thr.reason, 'few-thresholds');
  // nothing at all (an unknown observer, a new one)
  assert.strictEqual(classify([]).state, 'insufficient');
  assert.strictEqual(classify(null).state, 'insufficient');
  assert.strictEqual(classify(undefined).reason, 'few-days');
});

t('the network SF unknown: the measured value only, no fit claimed', () => {
  const r = classify(week({ thresholdMedian: -14.9 }), { networkSf: null, networkThresholdDb: null });
  assert.strictEqual(r.state, 'no-fit');
  assert.strictEqual(r.thresholdDb, -14.9);
  assert.ok(/The network's SF is not known here/.test(text(r)), text(r));
  // an SF without a firmware threshold (SF6): the SF is known, the firmware
  // has no threshold for it (as LinkMargin.explain() says) (F4)
  const sf6 = classify(week(), { networkSf: 6, networkThresholdDb: null });
  assert.strictEqual(sf6.state, 'no-fit');
  assert.ok(/The firmware has no score threshold for SF6\./.test(text(sf6)), text(sf6));
  assert.ok(!/not known/.test(text(sf6)), text(sf6));
});

t('values are cast at the boundary', () => {
  const days = week({ observations: '300', scored: '280', thresholdCount: '150', thresholdMedian: '-10.1', lowSnrCount: '90', lowSnrScore1000: '0' });
  const r = classify(days, { networkSf: '8', networkThresholdDb: '-10' });
  assert.strictEqual(r.state, 'fits-network');
  assert.strictEqual(r.observations, 2100);
  // junk rows count as nothing
  assert.strictEqual(classify([null, 5, { day: 7 }, { day: '2026-12-21', observations: 'x' }]).state, 'insufficient');
});


// ---- rows computed from the firmware formula ----------------------------
// lora.PacketScore (firmware packetScoreInt, reported as (int)(score*1000))
// and the ingestor's daily summary (cmd/ingestor/observer_daily.go:
// lowSnr = scored with SNR < 0 dB, lowSnr1000 = of them 1000, thresholds by
// lora.InferThreshold, median and IQR linear, rounded to 0.01).
const FW_THR = { 7: -7.5, 8: -10, 9: -12.5, 10: -15, 11: -17.5, 12: -20 };
function fwScore1000(snr, scoringSf, len) {
  const thr = FW_THR[scoringSf];
  if (thr == null || snr < thr) return 0;
  return Math.trunc(Math.max(0, Math.min(1, (snr - thr) / 10 * (1 - len / 256))) * 1000);
}
function quantiles(v) {
  v = v.slice().sort((a, b) => a - b);
  const q = p => { const pos = p * (v.length - 1), lo = Math.floor(pos); return lo + 1 >= v.length ? v[lo] : v[lo] + (pos - lo) * (v[lo + 1] - v[lo]); };
  return [q(0.5), q(0.25), q(0.75)];
}
const r2 = x => Math.round(x * 100) / 100;
// One day: every SNR from snrFrom to snrTo in 0.25 dB steps, once per frame
// length; scorer(snr, len) is what the observer reports (a score 0..1000).
function fwDay(d, snrFrom, snrTo, lens, scorer) {
  const row = { day: d, observations: 0, scored: 0, snrCount: 0, lowSnrCount: 0, lowSnrScore1000: 0, thresholdCount: 0, thresholdMedian: null, thresholdSpread: null };
  const thr = [];
  for (let q = Math.round(snrFrom * 4); q <= Math.round(snrTo * 4); q++) {
    const snr = q / 4;
    for (const len of lens) {
      const score = scorer(snr, len);
      row.observations++; row.scored++; row.snrCount++;
      if (snr < 0) { row.lowSnrCount++; if (score === 1000) row.lowSnrScore1000++; }
      const pen = 1 - len / 256;
      if (score > 0 && score < 1000 && pen > 0.05) thr.push(snr - 10 * (score / 1000) / pen);
    }
  }
  if (thr.length) { const [m, p25, p75] = quantiles(thr); row.thresholdCount = thr.length; row.thresholdMedian = r2(m); row.thresholdSpread = r2(p75 - p25); }
  return row;
}
function fwWeek(snrFrom, snrTo, lens, scorer) {
  const out = [];
  for (let i = 15; i <= 21; i++) out.push(fwDay('2026-12-' + i, snrFrom, snrTo, lens, scorer));
  return out;
}
// Mostly short frames, a few long ones.
const SHORT_MIX = [16, 18, 20, 22, 24, 26, 28, 30, 32, 34, 120];

console.log('\n=== constant: only when the score cannot be inverted (F1) ===');

t('an LR11x0 on SF8, short frames: fits SF10, not constant', () => {
  // scores as if at SF10: below 0 dB a short frame already scores 1000
  const days = fwWeek(-3, 8, SHORT_MIX, (snr, len) => fwScore1000(snr, 10, len));
  const r = classify(days);
  assert.ok(r.lowSnrCount >= C.LIMITS.MIN_LOW_SNR && r.lowShare >= C.LIMITS.CONSTANT_MIN_SHARE,
    'the share at 1000 below 0 dB looks constant: ' + r.lowSnrScore1000 + '/' + r.lowSnrCount);
  assert.ok(r.thresholdCount >= C.LIMITS.MIN_THRESHOLD_SAMPLES, 'enough inverted thresholds: ' + r.thresholdCount);
  assert.strictEqual(r.state, 'fits-sf10');
  assert.strictEqual(r.byData, false);
  assert.ok(Math.abs(r.thresholdDb + 15) < 0.1, String(r.thresholdDb));
});

t('an SF11 radio on an SF11 network, short frames: fits SF11, not constant', () => {
  const days = fwWeek(-5, 5, SHORT_MIX, (snr, len) => fwScore1000(snr, 11, len));
  const r = classify(days, { networkSf: 11, networkThresholdDb: -17.5 });
  assert.ok(r.lowShare >= C.LIMITS.CONSTANT_MIN_SHARE, 'looks constant below 0 dB: ' + r.lowShare);
  assert.strictEqual(r.state, 'fits-network');
  assert.strictEqual(r.byData, false);
});

t('a real constant source (1000 whatever the SNR) on SF8: constant from the data', () => {
  const days = fwWeek(-12, 8, SHORT_MIX, () => 1000);
  const r = classify(days);
  assert.strictEqual(r.thresholdCount, 0);
  assert.strictEqual(r.state, 'constant');
  assert.strictEqual(r.byData, true);
  assert.strictEqual(r.byClient, false);
});

t('the data test never decides at SF10 or above: too few thresholds is insufficient, with the reason', () => {
  const days = fwWeek(-12, 8, SHORT_MIX, () => 1000);
  for (const sf of [10, 11, 12]) {
    const r = classify(days, { networkSf: sf, networkThresholdDb: -15 - (sf - 10) * 2.5 });
    assert.strictEqual(r.state, 'insufficient', 'SF' + sf);
    assert.strictEqual(r.reason, 'constant-unchecked', 'SF' + sf);
    assert.strictEqual(r.byData, false);
    const all = text(r);
    assert.ok(new RegExp('At SF' + sf + ' a radio\'s own score can reach 1000 below 0 dB').test(all), all);
    assert.ok(!/fits|probably/i.test(all), all);
  }
  // with no known SF threshold (unknown, SF6) the data test does not decide either
  assert.strictEqual(classify(days, { networkSf: null, networkThresholdDb: null }).reason, 'constant-unchecked');
  assert.ok(/not known/.test(text(classify(days, { networkSf: null, networkThresholdDb: null }))));
  assert.ok(/no score threshold for SF6/.test(text(classify(days, { networkSf: 6, networkThresholdDb: null }))));
  // meshcore-ha by client_version still decides first, at any SF
  assert.strictEqual(classify(days, { networkSf: 11, networkThresholdDb: -17.5, clientVersion: 'meshcore-dev/meshcore-ha:2' }).state, 'constant');
});

t('the data-constant wording gives the firmware bound, not "rarely"', () => {
  const all = text(classify(fwWeek(-12, 8, SHORT_MIX, () => 1000)));
  assert.ok(!/rarely/.test(all), all);
  assert.ok(/A radio scoring at SF8 reaches 1000 only from 0\.0 dB SNR up/.test(all), all);
  assert.ok(/no packet had a score between 0 and 1000/.test(all), all);
  const sf9 = text(classify(week({ lowSnrCount: 100, lowSnrScore1000: 100, thresholdCount: 6 }), { networkSf: 9, networkThresholdDb: -12.5 }));
  assert.ok(/A radio scoring at SF9 reaches 1000 only from -2\.5 dB SNR up/.test(sf9) && /only 42 packets had a score between 0 and 1000/.test(sf9), sf9);
});

t('the data-constant wording does not claim more than the firmware: an LR11x0 with short packets can look the same (G2)', () => {
  // the bound is for a radio scoring at the network SF; firmware without its
  // own packetScore scores as if at SF10 (RadioLibWrapper::packetScore)
  for (const [sf, thr] of [[7, -7.5], [8, -10], [9, -12.5]]) {
    const all = text(classify(fwWeek(-12, 8, SHORT_MIX, () => 1000), { networkSf: sf, networkThresholdDb: thr }));
    assert.ok(!/the firmware scores 1000 only/.test(all), 'SF' + sf + ': ' + all);
    assert.ok(/An LR11x0 radio, which scores as if at SF10, can look the same when it hears only short packets\./.test(all), 'SF' + sf + ': ' + all);
  }
  // meshcore-ha is named by its client_version: no such hedge there
  const ha = text(classify(fwWeek(-12, 8, SHORT_MIX, () => 1000), { clientVersion: 'meshcore-dev/meshcore-ha:2' }));
  assert.ok(!/LR11x0/.test(ha), ha);
});

console.log('\n=== the threshold changed during the window (F3) ===');

t('four SF10-like days, then three SF8-like days: changed, no side picked', () => {
  const r = classify(week(i => i <= 18 ? { thresholdCount: 120, thresholdMedian: -15, thresholdSpread: 0.3 } : { thresholdCount: 160, thresholdMedian: -10, thresholdSpread: 0.4 }));
  assert.strictEqual(r.state, 'changed');
  assert.deepStrictEqual(r.change, { beforeDb: -15, afterDb: -10, lastDayBefore: '2026-12-18', firstDayAfter: '2026-12-19' });
  const all = text(r);
  assert.ok(/-15\.0 dB up to 2026-12-18/.test(all) && /-10\.0 dB from 2026-12-19/.test(all), all);
  assert.ok(/probably a new radio or new firmware/i.test(all), all);
  assert.ok(!/fits SF|LR11x0/.test(all), 'no side picked: ' + all);
});

t('the other way: SF8-like days, then SF10-like days (a swap to an LR11x0)', () => {
  const r = classify(week(i => i <= 17 ? { thresholdCount: 300, thresholdMedian: -10.1 } : { thresholdCount: 40, thresholdMedian: -14.9 }));
  assert.strictEqual(r.state, 'changed');
  assert.deepStrictEqual(r.change, { beforeDb: -10.1, afterDb: -14.9, lastDayBefore: '2026-12-17', firstDayAfter: '2026-12-18' });
});

t('a day with only a few thresholds does not hide a change', () => {
  const r = classify(week(i => i <= 17 ? { thresholdCount: 120, thresholdMedian: -15 }
    : i === 18 ? { thresholdCount: 5, thresholdMedian: -7 } : { thresholdCount: 160, thresholdMedian: -10 }));
  assert.strictEqual(r.state, 'changed');
  assert.strictEqual(r.change.lastDayBefore, '2026-12-17');
  assert.strictEqual(r.change.firstDayAfter, '2026-12-19');
});

t('a single odd day does not count as a change', () => {
  // one busy day off the others, in the middle: the weighted median as before
  const mid = classify(week(i => i === 18 ? { thresholdCount: 4000, thresholdMedian: -7.7 } : {}));
  assert.strictEqual(mid.state, 'no-fit');
  assert.strictEqual(mid.thresholdDb, -7.7);
  // a quiet odd day
  assert.strictEqual(classify(week(i => i === 19 ? { thresholdMedian: -15 } : {})).state, 'fits-network');
  // the odd day last, or first
  assert.strictEqual(classify(week(i => i === 21 ? { thresholdMedian: -15 } : {})).state, 'fits-network');
  assert.strictEqual(classify(week(i => i === 15 ? { thresholdCount: 2000, thresholdMedian: -15 } : {})).state, 'fits-sf10');
  // day-to-day noise within the tolerance is no change
  assert.strictEqual(classify(week(i => ({ thresholdMedian: i % 2 ? -9.6 : -10.4 }))).state, 'fits-network');
  // days with only a few thresholds carry no real weight
  assert.strictEqual(classify(week(i => i >= 20 ? { thresholdCount: 5, thresholdMedian: -15 } : {})).state, 'fits-network');
});

console.log('\n=== a change needs more than noise: CHANGE_MIN_DB (G1) ===');

// A real change of radio or firmware moves the threshold by one SF step at
// least: the firmware's snr_threshold[] entries are 2.5 dB apart, and an
// LR11x0 on SF8 is 5 dB off. CHANGE_MIN_DB sits below that and well above
// FIT_TOLERANCE_DB, so clustered day noise or a slow drift is no change.
const at = (vals, count) => week(i => ({ thresholdMedian: vals[i - 15], thresholdCount: count || 150 }));
// Day-median jitter of up to 0.2 dB, as on a clean observer (the median of
// 100+ thresholds a day moves far less than the per-packet spread).
const JITTER = [0.2, -0.2, 0.1, -0.1, 0.2, -0.2, 0];

t('CHANGE_MIN_DB is its own limit, between the tolerance and one SF step', () => {
  assert.strictEqual(C.LIMITS.CHANGE_MIN_DB, 2);
  assert.ok(C.LIMITS.CHANGE_MIN_DB > C.LIMITS.FIT_TOLERANCE_DB);
  assert.ok(C.LIMITS.CHANGE_MIN_DB < 2.5, 'below one SF step of snr_threshold[]');
});

t('clustered day noise is no change: fits the network SF', () => {
  // two days a little high, five a little low: a 1.1 dB split, and wider
  for (const [hi, lo] of [[-9.45, -10.55], [-9.4, -10.6], [-9.4, -10.5], [-9.1, -10.9]]) {
    for (const k of [2, 3, 4, 5]) {
      const r = classify(at([0, 1, 2, 3, 4, 5, 6].map(j => j < k ? hi : lo)));
      assert.strictEqual(r.state, 'fits-network', hi + '/' + lo + ' split ' + k + '/' + (7 - k) + ': ' + JSON.stringify(r.change));
      assert.strictEqual(r.change, null);
    }
  }
});

t('the CHANGE_MIN_DB boundary: a 2.0 dB gap is no change, 2.01 dB is', () => {
  assert.strictEqual(classify(at([-9, -9, -9, -11, -11, -11, -11])).state, 'fits-network');
  const r = classify(at([-8.99, -8.99, -8.99, -11, -11, -11, -11]));
  assert.strictEqual(r.state, 'changed');
  assert.deepStrictEqual(r.change, { beforeDb: -8.99, afterDb: -11, lastDayBefore: '2026-12-17', firstDayAfter: '2026-12-18' });
});

t('a slow drift is no change: fits the network SF', () => {
  for (const step of [0.2, 0.25, 0.3, 0.4]) {
    for (const dir of [1, -1]) {
      const vals = [0, 1, 2, 3, 4, 5, 6].map(j => Math.round((-10 + dir * (3 - j) * step) * 100) / 100);
      const r = classify(at(vals));
      assert.strictEqual(r.state, 'fits-network', 'drift ' + (dir * step) + ' dB/day ' + vals.join(',') + ': ' + JSON.stringify(r.change));
    }
  }
});

t('a real change still reads changed: one SF step (2.5 dB) and an LR11x0 (5 dB), both ways, with day noise', () => {
  const swaps = [
    ['SF9 to SF8', -12.5, -10], ['SF8 to SF9', -10, -12.5],
    ['LR11x0 to SF8', -15, -10], ['SF8 to LR11x0', -10, -15],
  ];
  for (const [name, a, b] of swaps) {
    for (const noisy of [false, true]) {
      for (const k of [2, 3, 4, 5]) {
        const vals = [0, 1, 2, 3, 4, 5, 6].map(j => Math.round(((j < k ? a : b) + (noisy ? JITTER[j] : 0)) * 100) / 100);
        const r = classify(at(vals));
        const tag = name + (noisy ? ' + noise' : '') + ', ' + k + ' days before: ' + vals.join(',');
        assert.strictEqual(r.state, 'changed', tag);
        assert.strictEqual(r.change.lastDayBefore, '2026-12-' + (14 + k), tag);
        assert.strictEqual(r.change.firstDayAfter, '2026-12-' + (15 + k), tag);
        assert.ok(Math.abs(r.change.beforeDb - a) <= 0.2 + 1e-9 && Math.abs(r.change.afterDb - b) <= 0.2 + 1e-9, tag + ': ' + JSON.stringify(r.change));
      }
    }
  }
});

t('a run needs MIN_THRESHOLD_SAMPLES thresholds in all: two days with 25-49 between them are no run (G4)', () => {
  assert.strictEqual(C.LIMITS.MIN_THRESHOLD_SAMPLES, 50);
  // the last two days each count (>= CHANGE_MIN_DAY_SAMPLES) but hold 25-49 in all
  for (const per of [13, 20, 24]) {
    const r = classify(week(i => i >= 20 ? { thresholdCount: per, thresholdMedian: -15 } : {}));
    assert.ok(per >= C.LIMITS.CHANGE_MIN_DAY_SAMPLES && 2 * per < C.LIMITS.MIN_THRESHOLD_SAMPLES);
    assert.strictEqual(r.state, 'fits-network', per + ' + ' + per + ' thresholds: ' + JSON.stringify(r.change));
  }
  // with 50 in all, the same two days are a run
  const r = classify(week(i => i >= 20 ? { thresholdCount: 25, thresholdMedian: -15 } : {}));
  assert.strictEqual(r.state, 'changed');
  assert.deepStrictEqual(r.change, { beforeDb: -10.1, afterDb: -15, lastDayBefore: '2026-12-19', firstDayAfter: '2026-12-20' });
  // the same floor for the earlier run
  assert.strictEqual(classify(week(i => i <= 16 ? { thresholdCount: 24, thresholdMedian: -15 } : {})).state, 'fits-network');
  assert.strictEqual(classify(week(i => i <= 16 ? { thresholdCount: 25, thresholdMedian: -15 } : {})).state, 'changed');
});

t('the changed wording says when the verdict comes back: checked with a sliding window (G3)', () => {
  // an LR11x0 until 2026-12-14, an SF8 radio from 2026-12-15; the 7-day
  // window slides one day at a time over the change
  const days = [];
  for (let d = 8; d <= 28; d++) {
    const key = '2026-12-' + String(d).padStart(2, '0');
    days.push(day(key, d < 15 ? { thresholdMedian: -15 } : { thresholdMedian: -10 }));
  }
  const seen = {};
  for (let end = 16; end <= 21; end++) {
    const from = '2026-12-' + String(end - 6).padStart(2, '0'), to = '2026-12-' + end;
    const before = Math.max(0, 15 - (end - 6)), after = end - 14;
    const r = plain(C.classify(days, Object.assign({}, SF8, { from, to })));
    const expect = before >= C.LIMITS.CHANGE_MIN_DAYS && after >= C.LIMITS.CHANGE_MIN_DAYS ? 'changed'
      : before > after ? 'fits-sf10' : 'fits-network';
    assert.strictEqual(r.state, expect, before + ' days before, ' + after + ' after');
    seen[before] = r.state;
    if (r.state === 'changed') {
      const all = text(r);
      // the line names the limit that the code uses
      assert.ok(/The check gives a verdict again once fewer than 2 days from before the change are left in the window\./.test(all), all);
      assert.ok(!/only days after the change/.test(all), all);
    }
  }
  // the verdict is back with one day from before the change still in the window
  assert.strictEqual(seen[2], 'changed');
  assert.strictEqual(seen[1], 'fits-network');
  assert.strictEqual(C.LIMITS.CHANGE_MIN_DAYS, 2, 'the wording above spells out CHANGE_MIN_DAYS');
});

console.log('\n=== the cap on scored (F5) ===');

t('scored above observations is capped at observations', () => {
  const r = classify(week({ observations: 300, scored: 450 }));
  assert.strictEqual(r.scored, 2100);
  assert.strictEqual(r.scoredShare, 1);
  assert.ok(/A score on 100 % of 2,100 observations/.test(text(r)), text(r));
});


console.log('\n=== describe: neutral wording ===');

function text(r) { const d = plain(C.describe(r)); return [d.summary].concat(d.lines).join(' | '); }

t('every state has a short summary and factual lines', () => {
  const cases = {
    'fits-network': classify(week()),
    'fits-sf10': classify(week({ thresholdMedian: -14.8 })),
    constant: classify(week({ lowSnrCount: 140, lowSnrScore1000: 140, thresholdCount: 0, thresholdMedian: null })),
    'no-score': classify(week({ scored: 0, lowSnrCount: 0, thresholdCount: 0, thresholdMedian: null })),
    insufficient: classify([]),
    'no-fit': classify(week({ thresholdMedian: -7.7, thresholdSpread: 2.5 })),
    changed: classify(week(i => i <= 18 ? { thresholdMedian: -15 } : {})),
  };
  for (const [state, r] of Object.entries(cases)) {
    assert.strictEqual(r.state, state);
    const d = plain(C.describe(r));
    assert.ok(d.summary && d.summary.length < 60, state + ' summary: ' + d.summary);
    assert.ok(Array.isArray(d.lines) && d.lines.length >= 1, state + ' lines');
    const all = text(r);
    assert.ok(!/\b(bad|poor|good|excellent|broken|wrong|faulty|grade|rating)\b/i.test(all), state + ' wording is neutral: ' + all);
    assert.ok(/2026-12-15 to 2026-12-21/.test(all), state + ' says which days: ' + all);
  }
});

t('fits-network names the configured SF and the measured threshold', () => {
  const all = text(classify(week()));
  assert.ok(/fits SF8/.test(all), all);
  assert.ok(/-10\.1 dB/.test(all), all);
  const sf9 = text(classify(week({ thresholdMedian: -12.4 }), { networkSf: 9, networkThresholdDb: -12.5 }));
  assert.ok(/fits SF9/.test(sf9) && !/SF8/.test(sf9), sf9);
});

t('fits-sf10 says "probably" LR11x0 and the firmware fix', () => {
  const all = text(classify(week({ thresholdMedian: -14.8 })));
  assert.ok(/SF10/.test(all) && /SF8/.test(all), all);
  assert.ok(/probably an LR11x0/i.test(all), all);
  assert.ok(/firmware fix/i.test(all), all);
});

t('constant gives the share at 1000 among packets below 0 dB', () => {
  const all = text(classify(week({ lowSnrCount: 140, lowSnrScore1000: 133, thresholdCount: 0, thresholdMedian: null })));
  assert.ok(/constant/i.test(all), all);
  assert.ok(/95 %/.test(all) && /980/.test(all) && /below 0 dB/.test(all), all);
  const ha = text(classify(week({ lowSnrCount: 0, lowSnrScore1000: 0, thresholdCount: 0, thresholdMedian: null }), { clientVersion: 'meshcore-dev/meshcore-ha:2.4.0' }));
  assert.ok(/meshcore-ha/.test(ha), ha);
  assert.ok(/no packets below 0 dB|too few packets below 0 dB/i.test(ha), ha);
});

t('no-fit gives only the measured value', () => {
  const all = text(classify(week({ thresholdMedian: -7.7, thresholdSpread: 2.5 })));
  assert.ok(/-7\.7 dB/.test(all) && /2\.5 dB/.test(all), all);
  assert.ok(!/probably/i.test(all), 'no guess: ' + all);
});

t('insufficient says what is missing, with no verdict', () => {
  const r = classify([day('2026-12-21', { observations: 40, scored: 40 })]);
  const all = text(r);
  assert.ok(/Not enough data/i.test(all), all);
  assert.ok(/1 day/.test(all) && /40 observations/.test(all), all);
  assert.ok(!/fits|constant|probably/i.test(all), all);
});

t('the share with a score is shown, never an average score', () => {
  const all = text(classify(week()));
  assert.ok(/93 %/.test(all) && /2,100/.test(all), all);
  assert.ok(!/average|mean/i.test(all), all);
});

console.log('\n=== the constants match the server and the firmware ===');

t('LR11X0_THRESHOLD_DB is the firmware SF10 entry in internal/lora', () => {
  const go = fs.readFileSync(path.join(__dirname, 'internal/lora/score.go'), 'utf8');
  const m = go.match(/snrThreshold = \[\.\.\.\]float64\{([^}]*)\}/);
  assert.ok(m, 'table found');
  const table = m[1].split(',').map(Number);
  assert.strictEqual(C.LIMITS.LR11X0_SF, 10);
  assert.strictEqual(C.LIMITS.LR11X0_THRESHOLD_DB, table[C.LIMITS.LR11X0_SF - 7]);
  assert.ok(/LR1110, LR1121|LR2021/.test(go) && /as if at SF10/.test(go), 'internal/lora still says LR11x0 scores at SF10');
});

t('only that one entry of the threshold table is in the browser', () => {
  const src = fs.readFileSync(SRC, 'utf8');
  assert.ok(!/-7\.5|-12\.5|-17\.5|-20\b/.test(src), 'no other table entry');
});

t('CONSTANT_SCORE_CLIENT is the server\'s constantScoreClientPrefix', () => {
  const go = fs.readFileSync(path.join(__dirname, 'cmd/server/observation_score_filter.go'), 'utf8');
  const m = go.match(/constantScoreClientPrefix = "([^"]+)"/);
  assert.ok(m);
  assert.strictEqual(C.LIMITS.CONSTANT_SCORE_CLIENT, m[1]);
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
