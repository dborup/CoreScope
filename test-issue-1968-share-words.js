/* #1968: the two shares are called "of packets" and "of airtime" wherever they
 * appear. Drives the real public/share-words.js, analytics.js and
 * analytics-airtime.js. */
'use strict';
const vm = require('vm');
const fs = require('fs');
const assert = require('assert');
let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); } catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}
function makeCtx(withAirtimeTab) {
  const ctx = {
    window: { addEventListener() {}, dispatchEvent() {} },
    document: { readyState: 'complete', createElement: () => ({ id: '', textContent: '', innerHTML: '' }), head: { appendChild() {} }, getElementById: () => null, addEventListener() {}, querySelectorAll: () => [], querySelector: () => null },
    console, Date, Infinity, Math, Array, Object, String, Number, JSON, RegExp, Error, TypeError, parseInt, parseFloat, isNaN, isFinite,
    encodeURIComponent, decodeURIComponent, setTimeout() {}, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }), performance: { now: () => Date.now() },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, location: { hash: '' }, CustomEvent: class {},
    Map, Set, Promise, URLSearchParams, addEventListener() {}, dispatchEvent() {}, requestAnimationFrame: () => 0,
    getComputedStyle: () => ({ getPropertyValue: () => '' }), registerPage() {},
    RegionFilter: { init() {}, onChange() {}, regionQueryString: () => '' }, onWS() {}, offWS() {}, connectWS() {},
    invalidateApiCache() {}, initTabBar() {}, IATA_COORDS_GEO: {},
  };
  vm.createContext(ctx);
  const load = (f) => { vm.runInContext(fs.readFileSync(f, 'utf8'), ctx); for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k]; };
  load('public/share-words.js');
  load('public/payload-labels.js'); load('public/roles.js'); load('public/app.js');
  try { load('public/analytics.js'); } catch (_) { for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k]; }
  if (withAirtimeTab) ctx.window.AnalyticsAirtime = {};
  return ctx;
}
const rows = { rows: [{ payload_type: 'ADVERT (flood)', type: 4, route_class: 'flood', count: 30, count_pct: 3.4, score: 6e9, airtime_pct: 15.9 }], total_count: 100, total_score: 1e10, preset: { freq_hz: 869.6e6, bw_khz: 62.5, sf: 8, cr: 5, preamble: 16 } };
const ctx = makeCtx(true);
const W = ctx.window.ShareWords;

test('the words are "of packets" and "of airtime"', () => {
  assert.strictEqual(W.packets('3.4%'), '3.4% of packets');
  assert.strictEqual(W.airtime('15.9%'), '15.9% of airtime');
});
test('dumbbell values say what each figure is a share of, numbers unchanged', () => {
  const html = ctx.window._analyticsRenderRelayAirtimeDumbbell(rows);
  assert.ok(html.includes('3.4% of packets'), html);
  assert.ok(html.includes('15.9% of airtime'));
  assert.ok(!/>cnt |>air |cnt \d|air \d/.test(html), 'no cnt/air');
});
test('dumbbell legend and dot labels use the same words', () => {
  const html = ctx.window._analyticsRenderRelayAirtimeDumbbell(rows);
  // Each word stands at its own dot: grey = packets, coloured = airtime.
  assert.ok(/background:var\(--text-muted,#888\)[^>]*><\/span> of packets<\/span>/.test(html) && /background:var\(--accent,#3b82f6\)[^>]*><\/span> of airtime<\/span>/.test(html), html);
  assert.ok(/dumbbell-dot-count"[^>]*aria-label="Share of packets"/.test(html) && /dumbbell-dot-airtime"[^>]*aria-label="Share of airtime"/.test(html), html);
  assert.ok(!/count %|airtime %|count share|airtime share/.test(html.replace(/title="[^"]*"/g, '')));
});
test('dumbbell tooltip uses the same words', () => {
  const html = ctx.window._analyticsRenderRelayAirtimeDumbbell(rows);
  assert.ok(/title="[^"]*3\.40% of packets/.test(html) && /title="[^"]*Share of airtime: 15\.90%/.test(html));
});
test('payload type bars: say they count packets, with the airtime line and a link', () => {
  const html = ctx.window._analyticsRenderPayloadPie([{ name: 'ADVERT', count: 20519 }, { name: 'ACK', count: 100 }]);
  assert.ok(html.includes(W.MIX_NOTE));
  assert.ok(html.includes('href="#/analytics?tab=airtime"'));
  assert.ok(html.includes('20519'));
  assert.ok(/\(\d+\.\d% of packets\)/.test(html), 'bar value names its share');
});
test('no Airtime link when that tab is not there', () => {
  const c = makeCtx(false);
  const html = c.window._analyticsRenderPayloadPie([{ name: 'ADVERT', count: 5 }]);
  assert.ok(html.includes(W.MIX_NOTE));
  assert.ok(!html.includes('tab=airtime'));
});
test('Airtime tab headings and legend use the shared words', () => {
  const src = fs.readFileSync('public/analytics-airtime.js', 'utf8');
  assert.ok(src.includes('ShareWords'), 'reads ShareWords');
  assert.ok(!src.includes("'share of airtime'") && !src.includes("'Share of airtime'"));
});
test('index.html loads share-words.js before analytics.js and analytics-airtime.js', () => {
  const h = fs.readFileSync('public/index.html', 'utf8');
  const i = h.indexOf('share-words.js');
  assert.ok(i > 0 && i < h.indexOf('analytics-airtime.js') && i < h.indexOf('"analytics.js?'));
});
test('user guide uses the same words', () => {
  const g = fs.readFileSync('docs/user-guide/analytics.md', 'utf8');
  assert.ok(!/\*\*cnt %\*\*|\*\*air %\*\*/.test(g));
  assert.ok(g.includes('**of packets**') && g.includes('**of airtime**'));
});
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
