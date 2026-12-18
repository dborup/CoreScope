/* #1397 M1 — public/link-margin.js: the link margin, SNR − threshold[SF],
 * and the score/margin formatting of the packet view. Runs the real file in
 * vm.createContext, as the browser loads it (window.LinkMargin).
 *   node test-link-margin.js
 */
'use strict';
const vm = require('vm');
const fs = require('fs');

function load() {
  const ctx = { window: {}, console };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/link-margin.js', 'utf8'), ctx);
  return ctx.window.LinkMargin;
}

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; }
  catch (e) { console.log('FAIL: ' + name + ' — ' + e.message); fail++; }
}
function eq(a, b, msg) { if (a !== b) throw new Error((msg || '') + ' got ' + JSON.stringify(a) + ', want ' + JSON.stringify(b)); }

test('marginDb is SNR minus the threshold', () => {
  const LM = load();
  eq(LM.marginDb(5.25, -10), 15.25);
  eq(LM.marginDb(-12, -10), -2);
  eq(LM.marginDb(-10, -10), 0);
});
test('marginDb casts numeric strings at the boundary', () => {
  const LM = load();
  eq(LM.marginDb('-8', '-10'), 2);
});
test('marginDb is null without an SNR or a threshold', () => {
  const LM = load();
  [null, undefined, '', 'x', NaN, Infinity, true, {}].forEach(v => {
    eq(LM.marginDb(v, -10), null, 'snr ' + String(v));
    eq(LM.marginDb(3, v), null, 'threshold ' + String(v));
  });
});
test('unconfigured: no threshold, so no margin', () => {
  const LM = load();
  eq(LM.thresholdDb(), null);
  eq(LM.sf(), null);
  eq(LM.marginForSnr(5), null);
});
test('configure takes /api/config/client linkMargin', () => {
  const LM = load();
  LM.configure({ sf: 8, snrThresholdDb: -10 });
  eq(LM.sf(), 8);
  eq(LM.thresholdDb(), -10);
  eq(LM.marginForSnr(-7.5), 2.5);
  eq(LM.marginForSnr(null), null);
});
test('configure with SF6 (no firmware threshold) gives no margin', () => {
  const LM = load();
  LM.configure({ sf: 6, snrThresholdDb: null });
  eq(LM.sf(), 6);
  eq(LM.marginForSnr(5), null);
});
test('configure with nothing clears a previous value', () => {
  const LM = load();
  LM.configure({ sf: 10, snrThresholdDb: -15 });
  LM.configure(undefined);
  eq(LM.sf(), null);
  eq(LM.marginForSnr(5), null);
});
test('scoreOf: the 0–1000 score or null', () => {
  const LM = load();
  eq(LM.scoreOf(571), 571);
  eq(LM.scoreOf(0), 0);
  eq(LM.scoreOf('300'), 300);
  [null, undefined, '', 'abc', false].forEach(v => eq(LM.scoreOf(v), null, String(v)));
});
test('formatMargin: signed, one decimal, dB; a dash when unknown', () => {
  const LM = load();
  eq(LM.formatMargin(15.25), '+15.3 dB');
  eq(LM.formatMargin(-2), '-2.0 dB');
  eq(LM.formatMargin(0), '0.0 dB');
  eq(LM.formatMargin(null), '—');
});
test('formatScore: the integer; a dash when unknown', () => {
  const LM = load();
  eq(LM.formatScore(571), '571');
  eq(LM.formatScore('42'), '42');
  eq(LM.formatScore(null), '—');
  eq(LM.formatScore(undefined), '—');
});
test('explain names the SF and its threshold', () => {
  const LM = load();
  eq(LM.explain(), 'Margin: SNR minus the SF threshold; the radio settings are not known');
  LM.configure({ sf: 8, snrThresholdDb: -10 });
  eq(LM.explain(), 'Margin: SNR minus the SF8 threshold (-10 dB)');
  LM.configure({ sf: 6, snrThresholdDb: null });
  eq(LM.explain(), 'Margin: the firmware has no SNR threshold for SF6');
});
test('the module has no threshold table: the server owns it (#1397)', () => {
  const src = fs.readFileSync('public/link-margin.js', 'utf8');
  if (/-7\.5|-12\.5|-17\.5/.test(src)) throw new Error('public/link-margin.js holds a copy of the firmware snr_threshold table');
});
test('node require gives the same API', () => {
  const LM = require('./public/link-margin.js');
  eq(typeof LM.marginDb, 'function');
  eq(LM.marginDb(1, -10), 11);
});

console.log('\n=== link-margin: ' + pass + ' passed, ' + fail + ' failed ===');
process.exit(fail > 0 ? 1 : 0);
