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
    'CONSTANT_SCORE_CLIENT']) assert.ok(k in C.LIMITS, k + ' missing');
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
  // the share boundary
  const at = classify(week({ lowSnrCount: 100, lowSnrScore1000: 90 }));
  assert.strictEqual(at.state, 'constant', '90 % is constant');
  const below = classify(week({ lowSnrCount: 100, lowSnrScore1000: 89 }));
  assert.strictEqual(below.state, 'fits-network', '89 % is not');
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
  // an SF without a firmware threshold (SF6)
  assert.strictEqual(classify(week(), { networkSf: 6, networkThresholdDb: null }).state, 'no-fit');
});

t('values are cast at the boundary', () => {
  const days = week({ observations: '300', scored: '280', thresholdCount: '150', thresholdMedian: '-10.1', lowSnrCount: '90', lowSnrScore1000: '0' });
  const r = classify(days, { networkSf: '8', networkThresholdDb: '-10' });
  assert.strictEqual(r.state, 'fits-network');
  assert.strictEqual(r.observations, 2100);
  // junk rows count as nothing
  assert.strictEqual(classify([null, 5, { day: 7 }, { day: '2026-12-21', observations: 'x' }]).state, 'insufficient');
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
