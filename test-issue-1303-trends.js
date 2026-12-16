/* Unit tests for #1303 M3: public/my-mesh-trends.js, the sparkline
 * geometry and the shared SVG builder that the My Mesh cards and the List
 * view's rows both draw with.
 *
 * The real my-mesh-activity.js is loaded beside it (the 24 h window's
 * shape check is its buckets()), plus a tiny fake document for the builder.
 *
 * Run: node test-issue-1303-trends.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// Intl counts its DateTimeFormat constructions (PR #1336 review 2).
let dtfMade = 0;
const CountingIntl = Object.assign(Object.create(Intl), {
  DateTimeFormat: function (...a) { dtfMade++; return new Intl.DateTimeFormat(...a); },
});
// Date counts its locale formatting calls (PR #1336 re-review finding 4):
// toLocaleDateString with options builds its formatter inside V8, out of
// reach of the counting Intl, so the uncached form is caught here.
let localeCalls = 0;
class CountingDate extends Date {
  toLocaleDateString(...a) { localeCalls++; return super.toLocaleDateString(...a); }
  toLocaleString(...a) { localeCalls++; return super.toLocaleString(...a); }
  toLocaleTimeString(...a) { localeCalls++; return super.toLocaleTimeString(...a); }
}
const ctx = { console, Date: CountingDate, Math, Number, JSON, Intl: CountingIntl };
ctx.window = ctx;
vm.createContext(ctx);
for (const f of ['my-mesh-activity.js', 'my-mesh-trends.js']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), ctx, { filename: f });
}
const T = ctx.MyMeshTrends;
const A = ctx.MyMeshActivity;
const eq = (a, b, m) => assert.deepStrictEqual(JSON.parse(JSON.stringify(a)), b, m);

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

// A fake document: enough of createElementNS/appendChild/setAttribute to
// read back what the builder made. innerHTML throws, so a string sink fails.
function fakeDoc() {
  function node(ns, tag) {
    const n = {
      ns, tagName: tag, attrs: {}, children: [], _text: '',
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
      appendChild(c) { this.children.push(c); return c; },
      set textContent(v) { this._text = String(v); this.children = []; },
      get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); },
      set innerHTML(_) { throw new Error('innerHTML used'); },
      set className(v) { this.attrs.class = String(v); },
      get className() { return this.attrs.class || ''; },
    };
    return n;
  }
  return {
    createElementNS: (ns, tag) => node(ns, tag),
    createElement: (tag) => node(null, tag),
    createTextNode: (t) => ({ textContent: String(t), children: [] }),
  };
}
const all = (n, tag, out = []) => { (n.children || []).forEach((c) => { if (c.tagName === tag) out.push(c); all(c, tag, out); }); return out; };

const H0 = Date.parse('2026-12-14T12:00:00Z');
function activity(counts, complete) {
  return {
    windowStart: new Date(H0).toISOString(), windowEnd: new Date(H0 + 24 * 3600e3).toISOString(),
    complete: complete !== false,
    buckets: counts.map((c, i) => ({ start: new Date(H0 + i * 3600e3).toISOString(), end: new Date(H0 + (i + 1) * 3600e3).toISOString(), count: c })),
    previous: { count: 0, complete: false },
  };
}
const D0 = Date.parse('2026-12-08T12:00:00Z');
function days7(spec) {
  return {
    coverageStart: null,
    days: spec.map((d, i) => Object.assign({
      start: new Date(D0 + i * 86400e3).toISOString(), end: new Date(D0 + (i + 1) * 86400e3).toISOString(),
      count: 0, snrMean: null, snrN: 0, complete: true,
    }, d)),
  };
}

console.log('\n=== #1303 M3: my-mesh-trends.js ===');

/* ── bar geometry ─────────────────────────────────────────────────── */

test('bars: heights scale to the largest count; zero is a 1 px baseline, not a gap', () => {
  const g = T.bars([{ count: 0 }, { count: 5 }, { count: 10 }]);
  eq(g.max, 10);
  eq(g.bars.map((b) => b.kind), ['zero', 'bar', 'bar']);
  eq(g.bars.map((b) => b.h), [1, 12, 24]);
  // Bars stand on the baseline.
  g.bars.forEach((b) => assert.strictEqual(b.y + b.h, T.H, 'bar ' + JSON.stringify(b) + ' ends on the baseline'));
  // Equal slots across the width, in order.
  assert.ok(g.bars[0].x < g.bars[1].x && g.bars[1].x < g.bars[2].x);
  assert.ok(g.bars[2].x + g.bars[2].w <= T.W + 1e-9, 'inside the width');
});

test('bars: max = 0 (a node with no traffic) draws every slot as a baseline, divides by nothing', () => {
  const g = T.bars([{ count: 0 }, { count: 0 }, { count: 0 }]);
  eq(g.max, 0);
  eq(g.bars.map((b) => [b.kind, b.h]), [['zero', 1], ['zero', 1], ['zero', 1]]);
  g.bars.forEach((b) => assert.ok(Number.isFinite(b.y) && Number.isFinite(b.h), 'finite geometry'));
});

test('bars: one bucket fills the width with one bar', () => {
  const g = T.bars([{ count: 3 }]);
  eq(g.bars.length, 1);
  eq([g.bars[0].kind, g.bars[0].h, g.bars[0].y], ['bar', 24, 0]);
  assert.ok(g.bars[0].w > T.W * 0.8, 'one bar is nearly the whole width: ' + g.bars[0].w);
});

test('bars: a small count is at least 2 px tall, so it never reads as zero', () => {
  const g = T.bars([{ count: 1 }, { count: 1000 }]);
  eq(g.bars[0].h, 2);
});

test('bars: an unknown count (null, incomplete) is a gap, never a zero bar', () => {
  const g = T.bars([{ count: null }, { count: 4, incomplete: true }, { count: 2 }]);
  eq(g.bars.map((b) => b.kind), ['gap', 'gap', 'bar']);
  eq(g.max, 2, 'a gap does not set the scale');
  eq(g.bars[0].h, T.H, 'a gap is a full-height outline');
});

test('bars: string counts from the payload are cast at the boundary', () => {
  const g = T.bars([{ count: '4' }, { count: '8' }]);
  eq(g.bars.map((b) => b.count), [4, 8]);
  eq(g.max, 8);
  eq(T.bars([{ count: 'x' }, { count: -1 }]).bars.map((b) => b.kind), ['gap', 'gap'], 'garbage and negatives are unknown');
});

/* ── the 24 h window ──────────────────────────────────────────────── */

test('hours: a complete window gives 24 bars with their counts and hour ranges', () => {
  const counts = Array.from({ length: 24 }, (_, i) => (i === 3 ? 35 : i % 2));
  const h = T.hours(activity(counts), A.buckets);
  eq(h.available, true);
  eq(h.bars.length, 24);
  eq(h.total, counts.reduce((a, b) => a + b, 0));
  eq(h.bars[3].count, 35);
  assert.match(h.bars[3].label, /35 node-associated transmissions/);
  assert.match(h.label, /last 24 h/i);
});

test('hours: an incomplete window is "history incomplete", never 24 zeros (#304 rule)', () => {
  const h = T.hours(activity(Array(24).fill(0), false), A.buckets);
  eq(h.available, false);
  assert.match(h.text, /history incomplete/i);
  eq(T.hours(null, A.buckets).available, false, 'no window at all');
  eq(T.hours({ buckets: [{ count: 1 }] }, A.buckets).available, false, 'a malformed window');
});

/* ── the 7 days ───────────────────────────────────────────────────── */

test('days: 7 bars from days7; an incomplete day is a gap, not a zero', () => {
  const d = T.days(days7([{ complete: false, count: 3 }, { count: 0 }, { count: 4 }, { count: 8 }, { count: 2 }, { count: 0 }, { count: 6 }]));
  eq(d.available, true);
  eq(d.bars.map((b) => b.kind), ['gap', 'zero', 'bar', 'bar', 'bar', 'zero', 'bar']);
  eq(d.max, 8, 'the incomplete day does not set the scale');
  assert.match(d.bars[0].label, /history incomplete/i);
  eq(d.incomplete, 1);
});

test('days: no complete day at all is "history incomplete"; a malformed payload is unavailable', () => {
  const none = T.days(days7(Array(7).fill({ complete: false, count: 1 })));
  eq(none.available, false);
  assert.match(none.text, /history incomplete/i);
  eq(T.days(null).available, false);
  eq(T.days({ days: [{ count: 1 }] }).available, false, 'not seven days');
  eq(T.days(days7(Array(7).fill({ count: 1, start: 'nope' }))).available, false, 'bad start');
});

/* ── the SNR trend ────────────────────────────────────────────────── */

test('snr: seven daily means; a day with no samples leaves a gap that splits the line', () => {
  const s = T.snr(days7([
    { snrMean: 2, snrN: 3 }, { snrMean: 4, snrN: 1 }, { snrMean: null, snrN: 0 },
    { snrMean: 6, snrN: 2 }, { snrMean: 8, snrN: 5 }, { snrMean: 3, snrN: 0 }, { snrMean: 5, snrN: 4 },
  ]));
  eq(s.available, true);
  eq(s.points.map((p) => p.snr), [2, 4, null, 6, 8, null, 5], 'snrN = 0 is no sample whatever the mean says');
  eq(s.segments.map((seg) => seg.map((p) => p.i)), [[0, 1], [3, 4], [6]]);
  eq([s.min, s.max], [2, 8]);
  // The highest mean is at the top, the lowest at the bottom, inside a pad.
  const y = (i) => s.points[i].y;
  assert.ok(y(4) < y(3) && y(3) < y(1) && y(1) < y(0), 'higher SNR is higher up');
  assert.ok(y(4) >= 0 && y(0) <= T.H, 'inside the box');
  // Each point at the centre of its day's slot.
  assert.ok(Math.abs(s.points[0].x - T.W / 14) < 1e-9, 'x of day 0: ' + s.points[0].x);
  assert.match(s.points[2].label, /no samples/);
  assert.match(s.points[0].label, /2\.0 dB/);
});

test('snr: one flat value is drawn mid-height; no samples at all is unavailable', () => {
  const s = T.snr(days7([{ snrMean: -3, snrN: 2 }, {}, {}, {}, {}, {}, { snrMean: -3, snrN: 1 }]));
  eq(s.available, true);
  eq(s.points[0].y, T.H / 2);
  eq(s.segments.length, 2);
  const none = T.snr(days7(Array(7).fill({})));
  eq(none.available, false);
  assert.match(none.text, /no SNR samples/i);
  eq(T.snr(null).available, false);
});

test('snr: a string mean is cast; a non-finite mean is a gap', () => {
  const s = T.snr(days7([{ snrMean: '4.5', snrN: '2' }, { snrMean: 'NaN', snrN: 2 }, {}, {}, {}, {}, {}]));
  eq(s.points.map((p) => p.snr).slice(0, 2), [4.5, null]);
});

/* ── the SVG builder (DOM, no HTML string) ─────────────────────────── */

test('barsSvg: one rect per slot with its class and a <title> per bar; no innerHTML', () => {
  const doc = fakeDoc();
  const g = T.bars([{ count: 0, label: 'a: 0' }, { count: 2, label: '<b>x</b>' }, { count: null, label: 'gap' }]);
  const svg = T.barsSvg(doc, g, { cls: 'home-spark', barClass: 'home-spark-bar', label: 'Last 24 h', titles: true });
  eq(svg.tagName, 'svg');
  eq(svg.ns, 'http://www.w3.org/2000/svg');
  eq(svg.getAttribute('role'), 'group', 'the card\'s chart is a group of per-bar images (review 6)');
  eq(svg.getAttribute('aria-label'), 'Last 24 h');
  eq(svg.getAttribute('viewBox'), '0 0 ' + T.W + ' ' + T.H);
  const rects = all(svg, 'rect');
  eq(rects.map((r) => r.getAttribute('class')), ['home-spark-bar is-zero', 'home-spark-bar', 'home-spark-bar is-gap']);
  eq(rects.map((r) => all(r, 'title')[0].textContent), ['a: 0', '<b>x</b>', 'gap'], 'labels are text');
  eq(rects.map((r) => [r.getAttribute('role'), r.getAttribute('aria-label')]), [['img', 'a: 0'], ['img', '<b>x</b>'], ['img', 'gap']],
    'each hour is read by a screen reader');
});

test('barsSvg: titles off (the dense List rows) draws no per-bar title', () => {
  const doc = fakeDoc();
  const svg = T.barsSvg(doc, T.bars([{ count: 1, label: 'x' }]), { label: 'L', titles: false });
  eq(all(svg, 'title').length, 1, 'only the whole chart\'s title');
  eq(svg.getAttribute('role'), 'img', 'one image');
  eq(all(svg, 'rect').map((r) => [r.getAttribute('role'), r.getAttribute('aria-label')]), [[null, null]]);
});

test('day labels: one cached Intl.DateTimeFormat for every call, same text as toLocaleDateString (review 2)', () => {
  const d = days7([{}, {}, {}, {}, {}, {}, {}].map((x, i) => ({ count: i, complete: true, snrMean: i, snrN: 1 })));
  const before = dtfMade, calls = localeCalls;
  for (let i = 0; i < 50; i++) { T.days(d); T.snr(d); }
  assert.ok(dtfMade - before <= 1, 'formatters built: ' + (dtfMade - before));
  assert.strictEqual(localeCalls - calls, 0, 'per-call toLocale*String (a formatter each): ' + (localeCalls - calls));
  const want = new Date(d.days[2].start).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  assert.ok(T.days(d).bars[2].label.startsWith(want + ': '), T.days(d).bars[2].label + ' vs ' + want);
});

test('lineSvg: a polyline per segment of 2+ points and a dot per point', () => {
  const doc = fakeDoc();
  const s = T.snr(days7([{ snrMean: 1, snrN: 1 }, { snrMean: 2, snrN: 1 }, {}, { snrMean: 3, snrN: 1 }, {}, {}, {}]));
  const svg = T.lineSvg(doc, s, { cls: 'mm-snr', label: 'SNR' });
  eq(all(svg, 'polyline').length, 1, 'the lone day has no line');
  eq(all(svg, 'circle').length, 3);
  const pts = all(svg, 'polyline')[0].getAttribute('points').split(' ');
  eq(pts.length, 2);
});

test('the module makes no request and writes no HTML string', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public', 'my-mesh-trends.js'), 'utf8');
  assert.ok(!/\bapi\(|fetch\(|XMLHttpRequest/.test(src), 'no request');
  assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML/.test(src), 'no HTML sink');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
