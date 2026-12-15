/**
 * #1319 — the SNR Trend legend on a node's analytics page.
 *
 * Chart.js caps a bottom legend at half the chart's height and clips the rest,
 * so with ~25 observers most names were lost. buildSnrChart now turns the
 * Chart.js legend off and renders an HTML legend (#snrLegend) below the
 * canvas. This loads the real public/node-analytics.js in a vm context with
 * a minimal DOM and Chart.js stand-in and, with 30 observers, checks that
 * every name is reachable, the top 10 by packet count are listed and drawn
 * first, and click-to-hide and Show all / Show top 10 work.
 */
'use strict';

const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ✅ ${name}`); }
  catch (e) { failed++; console.log(`  ❌ ${name}: ${e.message}`); }
}

// Just enough DOM for renderSeriesLegend: tree, textContent, attributes,
// hidden, listeners. innerHTML is a sink the legend must not use, so it throws.
function makeEl(tag) {
  const el = {
    tagName: String(tag).toUpperCase(), children: [], parentNode: null, hidden: false,
    className: '', type: '', title: '', style: {}, attrs: {}, listeners: {}, _text: '',
    get textContent() { return this.children.length ? this.children.map(c => c.textContent).join('') : this._text; },
    set textContent(v) { this.children = []; this._text = String(v); },
    set innerHTML(v) { throw new Error('legend must not use innerHTML'); },
    append(...kids) { kids.forEach(k => { k.parentNode = this; this.children.push(k); }); },
    replaceChildren(...kids) { this.children = []; this.append(...kids); },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); },
    click() { (this.listeners.click || []).forEach(fn => fn()); },
    all(cls) {
      const out = [];
      (function walk(n) { n.children.forEach(c => { if (c.className === cls) out.push(c); walk(c); }); })(this);
      return out;
    },
  };
  return el;
}

// Chart.js 4 visibility semantics: dataset.hidden is the initial state,
// setDatasetVisibility overrides it per dataset.
function FakeChart(canvas, cfg) {
  this.canvas = canvas; this.config = cfg; this.data = cfg.data; this.options = cfg.options;
  this._meta = {}; this.updates = 0;
  FakeChart.last = this;
}
FakeChart.prototype.isDatasetVisible = function (i) { return i in this._meta ? this._meta[i] : !this.data.datasets[i].hidden; };
FakeChart.prototype.setDatasetVisibility = function (i, v) { this._meta[i] = !!v; };
FakeChart.prototype.update = function () { this.updates++; };
FakeChart.prototype.destroy = function () {};
FakeChart.defaults = {};

function load() {
  const elements = { snrChart: makeEl('canvas'), snrLegend: Object.assign(makeEl('div'), { id: 'snrLegend' }) };
  const ctx = {
    window: {}, console, Date, Math, Array, Object, String, Number, JSON, Map, Set, Promise, Error,
    document: { getElementById: id => elements[id] || null, createElement: makeEl, documentElement: {} },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    registerPage: () => {}, escapeHtml: s => String(s), formatChartAxisLabel: null, Chart: FakeChart,
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(__dirname + '/public/node-analytics.js', 'utf8'), ctx);
  return { build: ctx.window._nodeAnalyticsBuildSnrChart, legend: elements.snrLegend };
}

// 30 observers; observer k has 31-k packets (k=1 busiest), inserted in a
// shuffled order. One hostile and one long name.
const N = 30, TOP = 10;
const name = k => k === 7 ? '<img src=x onerror=alert(1)>' : k === 12 ? 'Obs 12 with a rather long station name' : 'Obs ' + String(k).padStart(2, '0');
function snrData() {
  const order = Array.from({ length: N }, (_, i) => i + 1).sort((a, b) => ((a * 7) % 31) - ((b * 7) % 31));
  const snrTrend = [];
  order.forEach(k => { for (let j = 0; j < N + 1 - k; j++) snrTrend.push({ timestamp: new Date(Date.UTC(2026, 11, 10, 0, j * 7 + k)).toISOString(), snr: j % 9 - 4, observer_id: 'OBS' + k, observer_name: name(k) }); });
  return { snrTrend };
}
const expected = Array.from({ length: N }, (_, i) => name(i + 1));

function render() {
  const { build, legend } = load();
  assert.strictEqual(typeof build, 'function', 'window._nodeAnalyticsBuildSnrChart is exposed');
  build(snrData());
  const chart = FakeChart.last;
  const items = legend.all('chart-series-legend-item');
  const more = legend.all('chart-series-legend-more')[0];
  const listed = () => items.filter(b => !b.parentNode.hidden).map(b => b.all('chart-series-legend-name')[0].textContent);
  const drawn = () => chart.data.datasets.map((d, i) => chart.isDatasetVisible(i) ? d.label : null).filter(Boolean);
  return { chart, legend, items, more, listed, drawn };
}

console.log('\n=== #1319 SNR Trend legend ===');

test('the Chart.js legend is off, so its half-height cap cannot clip names', () => {
  const { chart } = render();
  assert.strictEqual(chart.options.plugins.legend.display, false);
});

test('every one of 30 observer names is in the legend, busiest first', () => {
  const { items, chart } = render();
  assert.deepStrictEqual(items.map(b => b.all('chart-series-legend-name')[0].textContent), expected);
  assert.deepStrictEqual(chart.data.datasets.map(d => d.label), expected, 'datasets sorted by packet count');
  assert.ok(items.every(b => b.tagName === 'BUTTON' && b.type === 'button'), 'names are buttons');
  assert.strictEqual(items[0].title, 'Obs 01 — 30 packets');
  assert.strictEqual(items[N - 1].title, 'Obs 30 — 1 packet');
});

test('top 10 listed and drawn until Show all (30)', () => {
  const { listed, drawn, more, items, legend } = render();
  assert.deepStrictEqual(listed(), expected.slice(0, TOP));
  assert.deepStrictEqual(drawn(), expected.slice(0, TOP));
  assert.strictEqual(more.textContent, 'Show all (30)');
  assert.strictEqual(more.getAttribute('aria-expanded'), 'false');
  assert.strictEqual(more.getAttribute('aria-controls'), 'snrLegendList');
  assert.strictEqual(legend.children[0].id, 'snrLegendList');
  assert.deepStrictEqual(items.map(b => b.getAttribute('aria-pressed')), expected.map((_, i) => String(i < TOP)));
});

test('Show all reaches all 30 names and lines; Show top 10 goes back', () => {
  const { listed, drawn, more, chart } = render();
  const before = chart.updates;
  more.click();
  assert.deepStrictEqual(listed(), expected);
  assert.deepStrictEqual(drawn(), expected);
  assert.strictEqual(more.textContent, 'Show top 10');
  assert.strictEqual(more.getAttribute('aria-expanded'), 'true');
  assert.strictEqual(chart.updates, before + 1, 'one redraw per toggle');
  more.click();
  assert.deepStrictEqual(listed(), expected.slice(0, TOP));
  assert.deepStrictEqual(drawn(), expected.slice(0, TOP));
});

test('click hides a line (aria-pressed=false), second click shows it again', () => {
  const { items, drawn, chart, more } = render();
  items[2].click();
  assert.strictEqual(items[2].getAttribute('aria-pressed'), 'false');
  assert.ok(!drawn().includes(expected[2]));
  items[2].click();
  assert.strictEqual(items[2].getAttribute('aria-pressed'), 'true');
  assert.ok(drawn().includes(expected[2]));
  // A hidden top-10 line stays hidden across Show all / Show top 10.
  items[2].click();
  more.click(); more.click();
  assert.strictEqual(chart.isDatasetVisible(2), false);
  assert.strictEqual(items[2].getAttribute('aria-pressed'), 'false');
  // A line past the top 10 hidden by a click is drawn again by the next Show all.
  more.click();
  items[14].click();
  assert.strictEqual(chart.isDatasetVisible(14), false);
  more.click(); more.click();
  assert.strictEqual(chart.isDatasetVisible(14), true);
  assert.strictEqual(items[14].getAttribute('aria-pressed'), 'true');
});

test('#1322: Show all and hidden lines survive a data refresh in the same view', () => {
  const { build, legend } = load();
  build(snrData());
  const items0 = legend.all('chart-series-legend-item');
  legend.all('chart-series-legend-more')[0].click(); // Show all
  items0[2].click(); // hide Obs 03 (top 10)
  items0[20].click(); // hide Obs 21 (past the top 10)
  // Refresh (e.g. 7d -> 30d): same observers, Obs 03 now quietest.
  const data = snrData();
  data.snrTrend = data.snrTrend.filter(p => p.observer_id !== 'OBS3').concat([{ timestamp: '2026-12-11T00:00:00Z', snr: 0, observer_id: 'OBS3', observer_name: name(3) }]);
  build(data);
  const chart = FakeChart.last;
  const items = legend.all('chart-series-legend-item');
  const more = legend.all('chart-series-legend-more')[0];
  const idx = n => chart.data.datasets.findIndex(d => d.label === n);
  assert.strictEqual(idx(name(3)), N - 1, 'Obs 03 re-ranked last');
  assert.strictEqual(more.textContent, 'Show top 10');
  assert.strictEqual(more.getAttribute('aria-expanded'), 'true');
  assert.ok(items.every(b => !b.parentNode.hidden), 'all 30 still listed');
  chart.data.datasets.forEach((d, i) => {
    const hid = d.label === name(3) || d.label === name(21);
    assert.strictEqual(chart.isDatasetVisible(i), !hid, d.label + ' drawn state kept');
    assert.strictEqual(items[i].getAttribute('aria-pressed'), String(!hid));
  });
  // Show top 10 (Obs 03 is past the top 10 now, so its click is cleared),
  // then refresh again: collapsed stays collapsed.
  more.click();
  build(snrData());
  const c2 = FakeChart.last;
  assert.strictEqual(legend.all('chart-series-legend-more')[0].textContent, 'Show all (30)');
  assert.deepStrictEqual(c2.data.datasets.map((d, i) => c2.isDatasetVisible(i) ? d.label : null).filter(Boolean),
    expected.slice(0, TOP), 'top 10 (Show top 10 cleared the clicks past the top 10, as before)');
});

test('swatch takes the line colour; names are text, not HTML', () => {
  const { items, chart } = render();
  items.forEach((b, i) => assert.strictEqual(b.all('chart-series-legend-swatch')[0].style.borderColor, chart.data.datasets[i].borderColor));
  assert.strictEqual(items[6].all('chart-series-legend-name')[0].textContent, '<img src=x onerror=alert(1)>');
});

test('10 or fewer observers: all drawn, no Show all button', () => {
  const { build, legend } = load();
  build({ snrTrend: [1, 2, 3].map(k => ({ timestamp: '2026-12-10T00:00:00Z', snr: 1, observer_id: 'O' + k, observer_name: 'O' + k })) });
  assert.strictEqual(legend.all('chart-series-legend-item').length, 3);
  assert.strictEqual(legend.all('chart-series-legend-more').length, 0);
  assert.ok(FakeChart.last.data.datasets.every((d, i) => FakeChart.last.isDatasetVisible(i)));
});

test('no SNR data: empty legend, no button', () => {
  const { build, legend } = load();
  build({ snrTrend: [] });
  assert.strictEqual(legend.all('chart-series-legend-item').length, 0);
  assert.strictEqual(legend.all('chart-series-legend-more').length, 0);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
