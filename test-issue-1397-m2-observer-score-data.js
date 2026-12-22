/**
 * #1397 M2 — the "Score data" section on the observer page, without a
 * browser: the ?section=score-data deep link in the real
 * public/observer-detail.js (vm sandbox), the script order in index.html,
 * the owner guide's section against the real classifier, and that the
 * section leaves the observer score of #1183 alone.
 *
 * The classifier itself is test-observer-score-check.js; the page in a
 * browser is test-issue-1397-m2-score-data-e2e.js.
 *
 * Usage: node test-issue-1397-m2-observer-score-data.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { brokenLinks } = require('./test-docs-links');

let passed = 0, failed = 0;
function t(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
const read = f => fs.readFileSync(path.join(__dirname, f), 'utf8');

console.log('\n=== #1397 M2 ?section=score-data ===');
const ctx = {
  window: {}, document: { addEventListener() {} }, URLSearchParams, Object, String, console,
  registerPage() {}, setTimeout, clearTimeout,
};
vm.createContext(ctx);
vm.runInContext(read('public/observer-approx.js'), ctx); // ObserverPosition.withHashParams
vm.runInContext(read('public/observer-detail.js'), ctx);
const W = ctx.window;

t('?section=score-data maps to the section; the others still work', () => {
  assert.strictEqual(W.observerDetailSectionId('#/observers/abc?section=score-data'), 'obs-score-data');
  assert.strictEqual(W.observerDetailSectionId('#/observers/abc?section=score'), 'obsScoreHeading');
  assert.strictEqual(W.observerDetailSectionId('#/observers/abc?section=neighbors'), 'obsNeighborsHeading');
  assert.strictEqual(W.observerDetailSectionId('#/observers/abc?section=exit-hint'), 'obsExitHintHeading');
});

t('only ?section=score-data opens it', () => {
  assert.strictEqual(W.observerScoreDataOpen('#/observers/abc?section=score-data'), true);
  assert.strictEqual(W.observerScoreDataOpen('#/observers/abc?section=score'), false, 'not the #1183 score breakdown');
  assert.strictEqual(W.observerScoreDataOpen('#/observers/abc'), false);
});

t('opening writes ?section=score-data, closing drops it, other params stay', () => {
  const h = W.observerScoreDataSectionHash;
  assert.strictEqual(h('#/observers/abc', true), '#/observers/abc?section=score-data');
  assert.strictEqual(h('#/observers/abc?section=score-data', false), '#/observers/abc');
  assert.strictEqual(h('#/observers/abc?x=1&section=score-data', false), '#/observers/abc?x=1');
  assert.strictEqual(h('#/observers/abc?section=score', true), '#/observers/abc?section=score-data');
  assert.strictEqual(h('#/observers/abc?section=score-data', true), null, 'already so: no write');
  assert.strictEqual(h('#/observers/abc?section=score', false), null, 'closing leaves another section alone');
  assert.strictEqual(h('#/packets', true), null, 'not an observer page');
});

console.log('\n=== page wiring ===');

t('index.html loads link-margin.js and observer-score-check.js before observer-detail.js', () => {
  const html = read('public/index.html');
  const at = f => html.indexOf('src="' + f + '?v=__BUST__"');
  assert.ok(at('observer-score-check.js') > 0, 'script tag');
  assert.ok(at('link-margin.js') < at('observer-score-check.js'));
  assert.ok(at('observer-score-check.js') < at('observer-detail.js'));
});

t('one request per visit: the daily summary is fetched in loadScoreData only, kept across the days selector', () => {
  const src = read('public/observer-detail.js');
  assert.strictEqual((src.match(/\/daily\?from=/g) || []).length, 1);
  assert.ok(/if \(scoreDataFor !== loadId \|\| !scoreDataP\)/.test(src), 'cached per observer');
  assert.ok(/scoreDataP = null;\s*scoreDataFor = null;/.test(src), 'reset on a new visit');
  assert.ok(!/setInterval\([^)]*[Ss]coreData/.test(src), 'no polling');
});

t('the section is built with textContent, never markup', () => {
  const src = read('public/observer-detail.js');
  const body = src.slice(src.indexOf('function placeScoreDataSection'), src.indexOf('function revealScorePanel'));
  assert.ok(body.length > 200);
  assert.ok(!/innerHTML|insertAdjacentHTML/.test(body));
});

t('the #1183 observer score is untouched: neither module reads the other', () => {
  assert.ok(!/ObserverScoreCheck/.test(read('public/observer-score.js')));
  assert.ok(!/ObserverScoreCheck/.test(read('public/observer-score-ui.js')));
  assert.ok(!/ObserverScore\b(?!Check)/.test(read('public/observer-score-check.js')));
});

console.log('\n=== owner guide ===');

const C = require('./public/observer-score-check.js');
const GUIDE = 'docs/user-guide/owner-guide.md';
const guide = read(GUIDE);
const section = (guide.split(/^## Score data$/m)[1] || '').split(/^## /m)[0];

t('the guide has a Score data section with the deep link', () => {
  assert.ok(section.length > 200, 'section found');
  assert.ok(section.includes('#/observers/<id>?section=score-data'));
});

t('the guide quotes the classifier\'s window and limits', () => {
  const L = C.LIMITS;
  assert.ok(section.includes('last ' + L.WINDOW_DAYS + ' closed days (UTC)'));
  assert.ok(section.includes('fewer than ' + L.MIN_DAYS + ' days or ' + L.MIN_OBSERVATIONS + ' observations'));
});

t('every summary the page shows is in the guide', () => {
  const r = (state, extra) => Object.assign({ state, networkSf: 8, networkThresholdDb: -10, from: 'a', to: 'b',
    observations: 0, scored: 0, daysWithData: 0, lowSnrCount: 0, lowSnrScore1000: 0, thresholdCount: 0,
    thresholdDb: -10, spreadDb: null, byClient: false, lowShare: 1,
    change: { beforeDb: -15, afterDb: -10, lastDayBefore: 'a', firstDayAfter: 'b' } }, extra || {});
  for (const s of ['fits-network', 'fits-sf10', 'constant', 'changed', 'no-score', 'insufficient', 'no-fit']) {
    const summary = C.describe(r(s)).summary;
    assert.ok(section.includes('**' + summary + '**'), s + ': ' + summary);
  }
});

t('the guide says the data test for constant does not apply at SF10 and above', () => {
  assert.ok(/At SF10 and above a radio's own score can reach 1000 below 0 dB/.test(section));
  assert.ok(!/rarely/.test(section));
  const words = { 2: 'two', 3: 'three' };
  assert.ok(section.includes(words[C.LIMITS.CHANGE_MIN_DAYS] + ' or more days on each side'), 'CHANGE_MIN_DAYS');
});

t('the guide gives the change gap and when the verdict comes back (#1443 G1, G3)', () => {
  const words = { 2: 'two', 3: 'three' };
  assert.ok(section.includes('by more than ' + C.LIMITS.CHANGE_MIN_DB + ' dB'), 'CHANGE_MIN_DB');
  assert.ok(section.includes('once fewer than ' + words[C.LIMITS.CHANGE_MIN_DAYS] + ' days from before the change are left in the window'), 'CHANGE_MIN_DAYS');
});

t('the guide does not claim more than the firmware for a constant score (#1443 G2)', () => {
  assert.ok(section.includes('An LR11x0 radio, which scores as if at SF10, can look the same when it hears only short packets.'));
});

t('the guide\'s links resolve', () => {
  assert.deepStrictEqual(brokenLinks(GUIDE), []);
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
