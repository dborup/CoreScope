#!/usr/bin/env node
/* #1038 M2 — the Analytics Growth tab (public/analytics-growth.js): unit
 * tests against the real production files in vm contexts (no copies).
 *
 * Covers:
 *   1. the deep-link view (role, range, scope, foreign): known values only,
 *      a crafted value falls back, defaults left out of the URL;
 *   2. the one bulk request: the server's longest range (731 days, from/to
 *      as UTC days), the scope passed on, never a role or range;
 *   3. active nodes per day: the range trimmed to the snapshotted days, a
 *      short history starts at its first day (no padded zeros), a day
 *      without a snapshot is a gap (not a zero), foreign lines only with
 *      foreign=1, the role set, the unavailable and empty states;
 *   4. new nodes per month: the range in months, the current month marked
 *      "so far", foreign stacked only when shown, observers left out (they
 *      have no first-heard count);
 *   5. formatting: days, months, the "history starts" text, readouts,
 *      axis ticks;
 *   6. render() with a fake DOM: one request; switching role, range or
 *      foreign makes no request and writes the hash; a scope change is one
 *      request; the error and retry states; the notes; a resize redraw
 *      stops once the tab is left;
 *   7. wiring: analytics.js, index.html, .eslintrc.json, test-all.sh;
 *      colours on the --role-* tokens only; no HTML strings, no literal
 *      colours, one fetch call site;
 *   8. perf: the two models for 731 days x 5 roles in well under a frame.
 *
 * Usage: node test-1038-growth-tab.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { Target, El, makeDoc, loadPublic, flush } = require('./tests/fake-dom');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }
const plain = (v) => v === undefined ? v : JSON.parse(JSON.stringify(v));
const eq = (a, b, m) => assert.deepStrictEqual(plain(a), plain(b), m);

const W = loadPublic('analytics-growth.js', { URL });
const G = W.AnalyticsGrowth;
const SRC = fs.readFileSync(path.join(__dirname, 'public/analytics-growth.js'), 'utf8');
const CSS = fs.readFileSync(path.join(__dirname, 'public/style.css'), 'utf8');

const DAY = 86400000;
const NOW = Date.UTC(2026, 11, 16, 10, 0, 0); // 16 Dec 2026, 10:00 UTC
const key = (ms) => new Date(ms).toISOString().slice(0, 10);
const ROLES = ['repeater', 'companion', 'room', 'sensor', 'observer'];

// days(n, lastKey, f): n snapshotted days ending on lastKey; f(role, i)
// gives [active, activeForeign].
function days(n, lastKey, f, skip) {
  const last = Date.parse(lastKey + 'T00:00:00Z');
  const out = [];
  for (let i = 0; i < n; i++) {
    const d = key(last - (n - 1 - i) * DAY);
    if (skip && skip.indexOf(d) >= 0) continue;
    out.push({ day: d, backfilled: i < 2, roles: ROLES.map((r) => {
      const [a, af] = f ? f(r, i) : [10 + i, 1];
      return { role: r, active: a, activeForeign: af, newHeard: 0, newHeardForeign: 0 };
    }) });
  }
  return out;
}
function months(keys, f) {
  return keys.map((m, i) => ({ month: m, roles: ['repeater', 'companion', 'room', 'sensor'].map((r) => {
    const [d, fo] = f ? f(r, i) : [5 + i, 2];
    return { role: r, domestic: d, foreign: fo };
  }) }));
}
function resp(o) {
  return Object.assign({ scope: 'all', from: '2024-12-15', to: '2026-12-15', available: true, lastSnapshot: '2026-12-15',
    days: days(120, '2026-12-15'), firstHeardByMonth: months(['2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12']) }, o || {});
}
const view = (o) => Object.assign(G.parseView({}), o || {});

// ── 1. the view in the URL ──
test('parseView: defaults; every role, 90 days, the whole network, foreign hidden', () => {
  eq(G.parseView({}), { roles: ROLES, range: '90d', scope: 'all', foreign: false, areas: 'region' });
  eq(G.DEFAULT_RANGE, '90d');
  eq(G.RANGES.map((r) => r.key), ['30d', '90d', '1y', 'all']);
});

test('parseView: a role list keeps known roles in the canonical order; nothing known is the default', () => {
  eq(G.parseView({ role: 'companion,repeater' }).roles, ['repeater', 'companion']);
  eq(G.parseView({ role: 'observer,bogus,observer' }).roles, ['observer']);
  eq(G.parseView({ role: 'bogus' }).roles, ROLES);
  eq(G.parseView({ role: '' }).roles, ROLES);
  eq(G.parseView({ role: '"><img src=x>' }).roles, ROLES);
});

test('parseView: range, scope and foreign take known values only', () => {
  eq(G.parseView({ range: '1y' }).range, '1y');
  eq(G.parseView({ range: '24h' }).range, '90d', 'the RF Health range leaks into Growth');
  eq(G.parseView({ scope: 'region:1084' }).scope, 'region:1084');
  eq(G.parseView({ scope: 'area:0101' }).scope, 'area:0101');
  ['area:', 'kommune:0101', 'region:1084&x=1', 'area:12345678901', 'all ', "area:'1"].forEach((s) => eq(G.parseView({ scope: s }).scope, 'all', s));
  eq(G.parseView({ foreign: '1' }).foreign, true);
  eq(G.parseView({ foreign: 'true' }).foreign, false);
});

test('viewParams: defaults are left out; a role subset is written in the canonical order', () => {
  eq(G.viewParams(view()), { role: '', range: '', scope: '', foreign: '', areas: '' });
  eq(G.viewParams(view({ roles: ['companion', 'repeater'], range: 'all', scope: 'area:0101', foreign: true })),
    { role: 'repeater,companion', range: 'all', scope: 'area:0101', foreign: '1', areas: '' });
  // #1038 M3 adds areas (test-1038-growth-area.js).
  eq(G.URL_PARAMS, ['role', 'range', 'scope', 'foreign', 'areas']);
});

// ── 2. the one request ──
test('requestPath: the longest range the server serves, as UTC days, ending yesterday', () => {
  eq(G.FETCH_DAYS, 731);
  eq(G.requestPath('all', NOW), '/analytics/growth?from=2024-12-15&to=2026-12-15');
  // Just after midnight UTC the newest day is still yesterday's.
  eq(G.requestPath('all', Date.UTC(2026, 11, 16, 0, 0, 1)), '/analytics/growth?from=2024-12-15&to=2026-12-15');
  eq(G.requestPath('area:0101', NOW), '/analytics/growth?from=2024-12-15&to=2026-12-15&scope=area%3A0101');
  assert.ok(!/role|range/.test(G.requestPath('region:1084', NOW)));
  const from = Date.parse('2024-12-15T00:00:00Z'), to = Date.parse('2026-12-15T00:00:00Z');
  eq((to - from) / DAY + 1, 731);
});

// ── 3. active nodes per day ──
test('dailyModel: 90 days of a 120-day history; foreign hidden; values per role', () => {
  const m = G.dailyModel(resp(), view());
  eq(m.state, 'ok');
  eq(m.from, '2026-09-17');
  eq(m.last, '2026-12-15');
  eq(m.span, 90);
  eq(m.short, false);
  eq(m.series.map((s) => s.role + (s.foreign ? '-f' : '')), ROLES);
  const rep = m.series[0].points;
  eq(rep.length, 90);
  eq(rep[0], { x: 0, v: 40, day: '2026-09-17' });
  eq(rep[89], { x: 89, v: 129, day: '2026-12-15' });
  eq(m.max, 129);
});

test('dailyModel: foreign=1 adds a dashed foreign line per role, after the domestic ones', () => {
  const m = G.dailyModel(resp(), view({ roles: ['companion', 'repeater'], foreign: true }));
  eq(m.series.map((s) => s.role + (s.foreign ? '-f' : '')), ['repeater', 'companion', 'repeater-f', 'companion-f']);
  eq(m.series[2].points[0].v, 1);
});

test('dailyModel: a short history starts at its first day, never padded with zeros', () => {
  const r = resp({ days: days(5, '2026-12-15') });
  const m = G.dailyModel(r, view({ range: '1y' }));
  eq(m.short, true);
  eq(m.first, '2026-12-11');
  eq(m.from, '2026-12-11');
  eq(m.span, 5);
  m.series.forEach((s) => eq(s.points.length, 5));
  assert.ok(m.series[0].points.every((p) => p.v >= 10), 'a padded zero');
  eq(G.dailyModel(r, view({ range: 'all' })).short, false, '"All" is the whole history');
});

test('dailyModel: a day without a snapshot is a gap, not a zero', () => {
  const r = resp({ days: days(10, '2026-12-15', null, ['2026-12-10']) });
  const m = G.dailyModel(r, view({ range: '30d' }));
  eq(m.span, 10);
  eq(m.missing, 1);
  const pts = m.series[0].points;
  eq(pts.length, 9);
  eq(G.segments(pts).map((s) => s.map((p) => p.x)), [[0, 1, 2, 3], [5, 6, 7, 8, 9]]);
});

test('dailyModel: a role missing on a day counts zero (the server lists every role)', () => {
  const r = resp({ days: [{ day: '2026-12-15', backfilled: false, roles: [{ role: 'repeater', active: 3, activeForeign: 0 }] }] });
  const m = G.dailyModel(r, view());
  eq(m.series[1].points, [{ x: 0, v: 0, day: '2026-12-15' }]);
});

test('dailyModel: unavailable, empty, garbage', () => {
  eq(G.dailyModel(resp({ available: false, days: [] }), view()).state, 'unavailable');
  eq(G.dailyModel(resp({ days: [] }), view()).state, 'empty');
  eq(G.dailyModel(null, view()).state, 'empty');
  eq(G.dailyModel(resp({ days: [{ day: 'x' }, { day: '2026-13-45' }] }), view()).state, 'empty');
});

test('dailyModel: a day listed twice counts once', () => {
  const r = resp({ days: days(3, '2026-12-15') });
  r.days.splice(1, 0, JSON.parse(JSON.stringify(r.days[1])));
  const m = G.dailyModel(r, view());
  eq([m.span, m.shown, m.missing], [3, 3, 0]);
  eq(G.segments(m.series[0].points).length, 1);
});

test('staleText: only when the newest snapshot is older than yesterday', () => {
  eq(G.staleText(G.dailyModel(resp(), view()), NOW), '');
  eq(G.staleText(G.dailyModel(resp({ days: days(10, '2026-12-01') }), view()), NOW),
    'The newest snapshot is from 1 Dec 2026; the daily chart ends there.');
  eq(G.staleText(G.dailyModel(resp({ days: [] }), view()), NOW), '');
});

test('dailyModel: the backfilled days are counted', () => {
  eq(G.dailyModel(resp({ days: days(5, '2026-12-15') }), view()).backfilled, 2);
  eq(G.dailyModel(resp(), view({ range: '30d' })).backfilled, 0);
});

// ── 4. new nodes per month ──
test('monthlyModel: the range in months, the current month marked so far, foreign hidden', () => {
  const m = G.monthlyModel(resp(), view(), NOW);
  eq(m.state, 'ok');
  eq(m.bars.map((b) => b.month), ['2026-09', '2026-10', '2026-11', '2026-12']);
  eq(m.bars.map((b) => b.partial), [false, false, false, true]);
  eq(m.bars[0].roles.map((r) => r.role), ['repeater', 'companion', 'room', 'sensor']);
  eq(m.bars[0].roles[0], { role: 'repeater', domestic: 9, foreign: 0 });
  eq(m.hiddenForeign, 4 * 4 * 2);
  eq(m.max, 12);
  eq(m.first, '2026-05');
  eq(m.short, false);
});

test('monthlyModel: foreign=1 stacks the foreign count; "All" is every month', () => {
  const m = G.monthlyModel(resp(), view({ range: 'all', foreign: true }), NOW);
  eq(m.bars.length, 8);
  eq(m.bars[7].roles[0], { role: 'repeater', domestic: 12, foreign: 2 });
  eq(m.max, 14);
  eq(m.hiddenForeign, 0);
});

test('monthlyModel: a history younger than the range says where it starts', () => {
  const m = G.monthlyModel(resp({ firstHeardByMonth: months(['2026-12']) }), view({ range: '1y' }), NOW);
  eq(m.short, true);
  eq(m.first, '2026-12');
  eq(m.bars.length, 1);
});

test('monthlyModel: observers have no first-heard count; observer-only is its own state', () => {
  eq(G.monthlyModel(resp(), view({ roles: ['observer'] }), NOW).state, 'noroles');
  eq(G.monthlyModel(resp(), view({ roles: ['observer', 'room'] }), NOW).bars[0].roles.map((r) => r.role), ['room']);
  eq(G.monthlyModel(resp({ firstHeardByMonth: [] }), view(), NOW).state, 'empty');
});

// ── 5. formatting ──
test('formatting: days, months, numbers', () => {
  eq(G.fmtDay('2026-12-05'), '5 Dec 2026');
  eq(G.fmtDayShort('2026-01-31'), '31 Jan');
  eq(G.fmtMonth('2026-12'), 'Dec 2026');
  eq(G.fmtMonthShort('2026-01'), 'Jan 26');
  eq(G.fmtDay('nope'), '');
});

test('historyText: the start of a short history, or the span shown', () => {
  eq(G.historyText(G.dailyModel(resp({ days: days(5, '2026-12-15') }), view())),
    'History starts 11 Dec 2026: 5 days so far. Earlier days have no snapshot, so they are left out, not drawn as zero.');
  eq(G.historyText(G.dailyModel(resp({ days: days(1, '2026-12-15') }), view())),
    'History starts 15 Dec 2026: 1 day so far. Earlier days have no snapshot, so they are left out, not drawn as zero.');
  eq(G.historyText(G.dailyModel(resp(), view())), '17 Sep 2026 to 15 Dec 2026 (90 days).');
  eq(G.historyText(G.dailyModel(resp({ days: days(10, '2026-12-15', null, ['2026-12-10']) }), view({ range: '30d' }))),
    'History starts 6 Dec 2026: 9 days so far, 1 day without a snapshot. Earlier days have no snapshot, so they are left out, not drawn as zero.');
});

test('dayReadout and monthReadout name every shown role, foreign apart', () => {
  const m = G.dailyModel(resp(), view({ roles: ['repeater', 'companion'] }));
  eq(G.dayReadout(m, 89), '15 Dec 2026: 129 repeaters, 129 companions');
  const mf = G.dailyModel(resp(), view({ roles: ['room'], foreign: true }));
  eq(G.dayReadout(mf, 0), '17 Sep 2026: 40 rooms; foreign: 1 room');
  eq(G.dayReadout(G.dailyModel(resp({ days: days(10, '2026-12-15', null, ['2026-12-10']) }), view({ roles: ['sensor'], range: '30d' })), 4), '10 Dec 2026: no snapshot');
  const mm = G.monthlyModel(resp(), view({ roles: ['repeater'], foreign: true }), NOW);
  eq(G.monthReadout(mm, 3), 'Dec 2026 (so far): 12 repeaters first heard; foreign: 2 repeaters');
  eq(G.monthReadout(G.monthlyModel(resp(), view({ roles: ['sensor'] }), NOW), 0), 'Sep 2026: 9 sensors first heard');
});

test('niceTicks: a round top at or above the max', () => {
  eq(G.niceTicks(0), [0, 1]);
  eq(G.niceTicks(4), [0, 1, 2, 3, 4]);
  eq(G.niceTicks(129), [0, 50, 100, 150]);
  eq(G.niceTicks(1000), [0, 250, 500, 750, 1000]);
  eq(G.niceTicks(7), [0, 2, 4, 6, 8]);
});

test('xTicks: at most n labels, first and last always among them', () => {
  eq(G.xTicks(1, 6), [0]);
  eq(G.xTicks(5, 6), [0, 1, 2, 3, 4]);
  const t = G.xTicks(90, 6);
  assert.ok(t.length <= 6 && t[0] === 0 && t[t.length - 1] === 89, JSON.stringify(t));
});

// The day axis (review #1351 N2): every day while the labels fit; else
// every k-th day, the smallest k whose labels fit, counted back from the
// newest day, so 8 to 31 days never skip days unevenly.
const txt = (a) => a.map((t) => t.text);
const idx = (a) => a.map((t) => t.i);
// overlaps: label boxes from the module's width bound and each label's
// anchor. The plot runs from 0 to plotW; a label may reach into the pads
// (40 px left, under the y labels' rows; 10 px right), not past the SVG.
function overlaps(labels, span, plotW) {
  const x = (i) => (span > 1 ? i / (span - 1) * plotW : plotW / 2);
  const box = labels.map((t) => {
    const w = G.tickTextWidth(t.text), c = x(t.i);
    const l = t.anchor === 'start' ? c : t.anchor === 'end' ? c - w : c - w / 2;
    return [l, l + w];
  });
  const bad = [];
  box.forEach((b, k) => {
    if (b[0] < -40.01 || b[1] > plotW + 10.01) bad.push('out ' + labels[k].text);
    if (k && b[0] < box[k - 1][1] + G.TICK_GAP_PX) bad.push(labels[k - 1].text + '|' + labels[k].text);
  });
  return bad;
}

test('dayTickLabels: every day while the labels fit; the month on the first label and the 1st', () => {
  eq(txt(G.dayTickLabels('2026-12-11', 5, 300)), ['11 Dec', '12', '13', '14', '15']);
  eq(txt(G.dayTickLabels('2026-11-26', 10, 1150)), ['26 Nov', '27', '28', '29', '30', '1 Dec', '2', '3', '4', '5']);
  eq(txt(G.dayTickLabels('2026-11-28', 7, 240)), ['28 Nov', '30', '2 Dec', '4']);
  eq(txt(G.dayTickLabels('2026-12-15', 1, 300)), ['15 Dec']);
  eq(G.dayTickLabels('2026-12-11', 5, 300).map((t) => t.anchor), ['start', 'middle', 'middle', 'middle', 'end']);
});

test('dayTickLabels: too little room steps evenly from the newest day, the month named where it changes', () => {
  const l = G.dayTickLabels('2026-11-26', 10, 240);
  eq(idx(l), [1, 3, 5, 7, 9]);
  eq(txt(l), ['27 Nov', '29', '1 Dec', '3', '5']);
  eq(l.map((t) => t.anchor), ['middle', 'middle', 'middle', 'middle', 'end']);
  eq(txt(G.dayTickLabels('2026-11-20', 14, 240)), ['21 Nov', '23', '25', '27', '29', '1 Dec', '3']);
  // A step that skips the 1st still names the new month.
  const l3 = G.dayTickLabels('2026-11-20', 20, 240);
  eq(idx(l3), [1, 4, 7, 10, 13, 16, 19]);
  eq(txt(l3), ['21 Nov', '24', '27', '30', '3 Dec', '6', '9']);
});

test('dayTickLabels: 2 to 31 days at 210 to 1200 px, one even step, the newest day labelled, no overlap', () => {
  const bad = [];
  for (let span = 2; span <= 31; span++) {
    for (let plotW = 210; plotW <= 1200; plotW += 10) {
      const l = G.dayTickLabels('2026-11-20', span, plotW);
      const i = idx(l), steps = new Set(i.slice(1).map((v, k) => v - i[k]));
      const why = [];
      if (steps.size > 1) why.push('steps ' + [...steps]);
      if (i[i.length - 1] !== span - 1) why.push('newest day unlabelled');
      if (l.length < 2) why.push(l.length + ' labels');
      why.push(...overlaps(l, span, plotW));
      if (why.length) bad.push(span + 'd@' + plotW + ': ' + why.join(', ') + ' ' + JSON.stringify(txt(l)));
    }
  }
  eq(bad.slice(0, 5), []);
});

test('dayTickLabels: more than 31 days keeps 2 to 6 dates spread over the span, ends included', () => {
  eq(txt(G.dayTickLabels('2026-09-17', 90, 300)), ['17 Sep', '17 Oct', '15 Nov', '15 Dec']);
  eq(idx(G.dayTickLabels('2026-09-17', 90, 100)), [0, 89]);
  eq(G.dayTickLabels('2026-09-17', 90, 1200).length, 6);
  eq(idx(G.dayTickLabels('2026-11-01', 32, 1150)), [0, 6, 12, 19, 25, 31]);
});

test('tickTextWidth: a bound on the 11 px tick text, digits narrower than letters', () => {
  assert.ok(G.tickTextWidth('28') < G.tickTextWidth('Nov'));
  assert.ok(G.tickTextWidth('28 Nov') >= 36 && G.tickTextWidth('28 Nov') <= 46, String(G.tickTextWidth('28 Nov')));
});

test('render: a 5-day history labels each of its 5 days on the day axis', async () => {
  const h = harness({ answer: () => Promise.resolve(resp({ days: days(5, '2026-12-15') })) });
  await h.run();
  const svg = h.find('growth-an-svg-days')[0];
  assert.ok(svg, 'no day chart');
  // The y-axis ticks share the class; the day labels are the last five.
  eq(svg.find('growth-an-tick').slice(-5).map((t) => t.textContent), ['11 Dec', '12', '13', '14', '15']);
});

// ── 6. render ──
function harness(o) {
  o = o || {};
  const doc = makeDoc();
  // SVG elements take their class through setAttribute, as in the browser.
  doc.createElementNS = (_ns, t) => {
    const e = new El(t);
    const set = e.setAttribute.bind(e);
    e.setAttribute = (k, v) => { set(k, v); if (k === 'class') e.className = String(v); };
    return e;
  };
  const el = new El('div');
  const win = new Target();
  const h = { doc, el, win, requests: [], hash: o.hash || '#/analytics?tab=growth', current: true };
  h.answer = o.answer || (() => Promise.resolve(resp()));
  h.deps = {
    doc, win,
    now: () => NOW,
    getHash: () => h.hash,
    setHash: (x) => { h.hash = x; },
    urlState: { updateHashParams: (u, hs) => {
      const [p, q] = hs.split('?');
      const sp = new URLSearchParams(q || '');
      Object.keys(u).forEach((k) => { if (u[k]) sp.set(k, u[k]); else sp.delete(k); });
      const s = sp.toString();
      return p + (s ? '?' + s : '');
    } },
    raf: (fn) => { fn(); return 1; },
  };
  // #1038 M3's one areas request per visit is test-1038-growth-area.js's:
  // here requests are the charts' (/analytics/growth?…) only.
  h.areaRequests = [];
  h.fetch = (p, opts) => {
    if (p.indexOf('/analytics/growth/areas') === 0) { h.areaRequests.push([p, opts]); return Promise.resolve({ available: false }); }
    h.requests.push([p, opts]);
    return h.answer(p);
  };
  h.run = () => G.render(el, h.fetch, () => h.current, h.deps).then(flush);
  h.find = (cls) => el.find(cls);
  h.params = () => Object.fromEntries(new URLSearchParams(h.hash.split('?')[1] || ''));
  h.text = () => el.textContent;
  return h;
}

test('milestones use calendar coordinates, filter the range and render plain text and HTTPS links', async () => {
  const h = harness({ answer: () => Promise.resolve(resp({ days: days(5, '2026-12-15') })) });
  h.win.MC_GROWTH_EVENTS = [
    { date: '2026-12-13', label: '<b>Article</b>', url: 'https://example.org/article' },
    { date: '2026-12-13', label: 'Second', url: 'javascript:alert(1)' },
    { date: '2027-01-01', label: 'Outside' },
  ];
  await h.run();
  const day = h.find('growth-an-chart')[0];
  const mark = day.find('growth-an-event-line');
  eq(mark.length, 1);
  eq(Number(mark[0].getAttribute('x1')), 495);
  day.find('growth-an-event-button')[0].fire('focus');
  const list = day.find('growth-an-events')[0];
  assert.ok(list.textContent.includes('<b>Article</b>'));
  assert.ok(list.textContent.includes('Second'));
  assert.ok(!list.textContent.includes('Outside'));
  const links = list.all().filter((el) => el.tagName === 'A');
  eq(links.map((el) => el.getAttribute('href')), ['https://example.org/article']);
  eq(h.find('growth-an-chart')[1].find('growth-an-event-line').length, 1);
});

// #1417 point 6: a 44 px marker over the plot swallowed the tap meant for
// the day or month under it. With markers, the chart gets a lane above the
// SVG for them: 44 px less the SVG's own top padding, which holds no plot.
test('milestone markers sit in a lane above the plot, only while there are markers (#1417)', async () => {
  const h = harness({ answer: () => Promise.resolve(resp({ days: days(5, '2026-12-15') })) });
  h.win.MC_GROWTH_EVENTS = [{ date: '2026-12-13', label: 'Article' }];
  await h.run();
  const charts = h.find('growth-an-chart');
  eq(charts.map((c) => c.classList.contains('growth-an-chart-events')), [true, true]);
  h.win.MC_GROWTH_EVENTS = [{ date: '2020-01-01', label: 'Before the range' }];
  h.find('growth-an-range-btn').find((x) => x.getAttribute('data-range') === '30d').click();
  eq(charts.map((c) => c.classList.contains('growth-an-chart-events')), [false, false]);
  const lane = /\.growth-an-chart-events\s*\{[^}]*padding-top:\s*(\d+)px/.exec(CSS);
  assert.ok(lane, 'no lane rule in style.css');
  eq(Number(lane[1]) + G.PAD.t, 44);
  // Both charts pick on click too: Chrome's touch adjustment moves a tap
  // near the marker onto it unless the chart is a tap target of its own.
  const svgs = [h.find('growth-an-svg-days')[0], h.find('growth-an-svg-months')[0]];
  svgs.forEach((svg) => { svg.getBoundingClientRect = () => ({ left: 0, width: 960 }); });
  const ro = h.find('growth-an-readout');
  svgs[0].fire('click', { clientX: 0 });
  assert.ok(/^11 Dec 2026:/.test(ro[0].textContent), ro[0].textContent);
  const lastMonth = ro[1].textContent;
  svgs[1].fire('click', { clientX: 0 });
  assert.ok(ro[1].textContent && ro[1].textContent !== lastMonth, ro[1].textContent);
  assert.ok(/\.growth-an-event-button\s*\{[^}]*width:\s*44px;\s*height:\s*44px/.test(CSS), 'the marker keeps its 44 px target');
});

test('a failed reload leaves no empty marker lane above the error (#1417)', async () => {
  let fail = false;
  const h = harness({ hash: '#/analytics?tab=growth&scope=region:1084',
    answer: () => fail ? Promise.reject(new Error('boom')) : Promise.resolve(resp({ days: days(5, '2026-12-15') })) });
  h.win.MC_GROWTH_EVENTS = [{ date: '2026-12-13', label: 'Article' }];
  await h.run();
  const charts = h.find('growth-an-chart');
  eq(charts.map((c) => c.classList.contains('growth-an-chart-events')), [true, true]);
  fail = true;
  h.find('growth-an-scope-clear')[0].click();
  await flush(); await flush();
  assert.ok(/Could not load the growth data/.test(h.text()));
  eq(charts.map((c) => c.classList.contains('growth-an-chart-events')), [false, false]);
});

test('render: one request, both charts, the notes, the "first heard by MeshView" label', async () => {
  const h = harness();
  await h.run();
  eq(h.requests.length, 1);
  eq(h.requests[0][0], '/analytics/growth?from=2024-12-15&to=2026-12-15');
  assert.ok(h.requests[0][1] && h.requests[0][1].ttl > 0, 'not cached');
  eq(h.find('growth-an-line').length, 5);
  eq(h.find('growth-an-line-foreign').length, 0);
  assert.ok(h.find('growth-an-bar').length > 0);
  const t = h.text();
  assert.ok(t.indexOf('Active nodes per day') >= 0);
  assert.ok(t.indexOf('New nodes per month') >= 0);
  assert.ok(t.indexOf('first heard by MeshView') >= 0);
  assert.ok(/More observers also mean more nodes heard/.test(t), 'observer note');
  assert.ok(/Companions are only heard near an observer/.test(t), 'companion note');
  assert.ok(/network-wide/.test(t), 'scope notice');
  eq(h.find('growth-an')[0].getAttribute('aria-busy'), null);
});

test('render: switching role, range and foreign makes no request and writes the hash', async () => {
  const h = harness();
  await h.run();
  const btn = (cls, attr, v) => h.find(cls).find((b) => b.getAttribute(attr) === v);
  btn('growth-an-range-btn', 'data-range', '1y').click();
  eq(h.params().range, '1y');
  eq(btn('growth-an-range-btn', 'data-range', '1y').getAttribute('aria-pressed'), 'true');
  btn('growth-an-role-btn', 'data-role', 'companion').click();
  eq(h.params().role, 'repeater,room,sensor,observer');
  eq(h.find('growth-an-line').length, 4);
  eq(btn('growth-an-role-btn', 'data-role', 'companion').getAttribute('aria-pressed'), 'false');
  h.find('growth-an-foreign')[0].click();
  eq(h.params().foreign, '1');
  eq(h.find('growth-an-line-foreign').length, 4);
  assert.ok(h.find('growth-an-bar-foreign').length > 0);
  h.find('growth-an-foreign')[0].click();
  eq(h.params().foreign, undefined);
  btn('growth-an-range-btn', 'data-range', '90d').click();
  eq(h.params().range, undefined);
  // load() asks fetchJSON a microtask later: let every queued task run
  // before counting, or a switch that refetched would still read 1.
  await flush(); await flush();
  eq(h.requests.length, 1, 'a switch made a request');
});

test('render: the last shown role cannot be switched off', async () => {
  const h = harness({ hash: '#/analytics?tab=growth&role=room' });
  await h.run();
  const room = h.find('growth-an-role-btn').find((b) => b.getAttribute('data-role') === 'room');
  room.click();
  eq(room.getAttribute('aria-pressed'), 'true');
  eq(h.params().role, 'room');
});

test('render: a deep link is restored; a crafted value is dropped from the URL', async () => {
  const h = harness({ hash: '#/analytics?tab=growth&role=sensor,companion&range=all&foreign=1&scope=bogus' });
  await h.run();
  eq(h.params(), { tab: 'growth', role: 'companion,sensor', range: 'all', foreign: '1' });
  eq(h.find('growth-an-line').length, 4);
  eq(h.requests[0][0], '/analytics/growth?from=2024-12-15&to=2026-12-15');
});

test('render: a scope deep link is one request with the scope; "Whole network" is one more', async () => {
  const h = harness({ hash: '#/analytics?tab=growth&scope=region:1084' });
  await h.run();
  eq(h.requests.map((r) => r[0]), ['/analytics/growth?from=2024-12-15&to=2026-12-15&scope=region%3A1084']);
  assert.ok(/Region 1084/.test(h.text()));
  h.find('growth-an-scope-clear')[0].click();
  await flush();
  eq(h.requests.length, 2);
  eq(h.requests[1][0], '/analytics/growth?from=2024-12-15&to=2026-12-15');
  eq(h.params().scope, undefined);
});

test('render: a short history says where it starts and draws only its days', async () => {
  const h = harness({ answer: () => Promise.resolve(resp({ days: days(5, '2026-12-15'), firstHeardByMonth: months(['2026-12']) })) });
  await h.run();
  assert.ok(/History starts 11 Dec 2026: 5 days so far/.test(h.text()));
  eq(h.find('growth-an-line').length, 5);
});

test('render: no snapshot yet and an unavailable snapshot are said, with no chart', async () => {
  const h = harness({ answer: () => Promise.resolve(resp({ days: [] })) });
  await h.run();
  assert.ok(/No daily snapshot yet/.test(h.text()));
  eq(h.find('growth-an-line').length, 0);
  assert.ok(h.find('growth-an-bar').length > 0, 'the monthly bars need no snapshot');
  const u = harness({ answer: () => Promise.resolve(resp({ available: false, days: [] })) });
  await u.run();
  assert.ok(/does not record the daily snapshot yet/.test(u.text()));
});

test('render: a failed request offers Retry, which asks once more', async () => {
  let fail = true;
  const h = harness({ answer: () => fail ? Promise.reject(new Error('boom')) : Promise.resolve(resp()) });
  await h.run();
  assert.ok(/Could not load the growth data/.test(h.text()));
  fail = false;
  h.find('growth-an-retry')[0].click();
  await flush(); await flush();
  eq(h.requests.length, 2);
  eq(h.find('growth-an-line').length, 5);
});

test('render: an answer after the tab was left is dropped; resize redraws only while shown', async () => {
  const h = harness();
  let resolve;
  h.answer = () => new Promise((r) => { resolve = r; });
  const p = G.render(h.el, h.fetch, () => h.current, h.deps);
  await flush();
  h.current = false;
  resolve(resp());
  await p; await flush();
  eq(h.find('growth-an-line').length, 0);
  const g = harness();
  await g.run();
  eq(g.win.count('resize'), 1);
  const before = g.find('growth-an-line')[0];
  g.win.fire('resize');
  assert.notStrictEqual(g.find('growth-an-line')[0], before, 'resize did not redraw');
  g.current = false;
  g.win.fire('resize');
  eq(g.win.count('resize'), 0, 'a left tab keeps its resize listener');
});

test('render: a pointer on the daily chart moves the readout to that day', async () => {
  const h = harness();
  await h.run();
  const svg = h.find('growth-an-svg-days')[0];
  svg.getBoundingClientRect = () => ({ left: 0, width: 960 });
  const ro = h.find('growth-an-readout')[0];
  assert.ok(/^15 Dec 2026:/.test(ro.textContent), ro.textContent);
  svg.fire('pointerdown', { clientX: 0 });
  assert.ok(/^17 Sep 2026:/.test(ro.textContent), ro.textContent);
  // Mid-plot: the day under the pointer (x = 45 of 0..89 over 40..950).
  svg.fire('pointermove', { clientX: 40 + 44.6 / 89 * 910 }); // nearest day, not the one left of it
  assert.ok(/^1 Nov 2026:/.test(ro.textContent), ro.textContent);
  // The month chart: each month is one band of the plot.
  const msvg = h.find('growth-an-svg-months')[0];
  msvg.getBoundingClientRect = () => ({ left: 0, width: 960 });
  const mro = h.find('growth-an-readout')[1];
  assert.ok(/^Dec 2026 \(so far\)/.test(mro.textContent), mro.textContent);
  msvg.fire('pointerdown', { clientX: 40 + 1.5 / 4 * 910 });
  assert.ok(/^Oct 2026:/.test(mro.textContent), mro.textContent);
});

test('render: a new mount removes the old mount\'s resize listener', async () => {
  const h = harness();
  await h.run();
  await G.render(h.el, h.fetch, () => true, h.deps).then(flush);
  eq(h.win.count('resize'), 1);
});

// ── 7. wiring, colours, hygiene ──
// Which keys a tab switch, a re-click of the shown tab and a time-window
// change keep is pinned by behaviour in test-analytics-subtab-deeplinks-205.js
// (review #1351 F1, N4), on the real analytics.js and url-state.js.
test('analytics.js: tab button, render case, URL keys', () => {
  const a = fs.readFileSync(path.join(__dirname, 'public/analytics.js'), 'utf8');
  assert.ok(/<button class="tab-btn" data-tab="growth">Growth<\/button>/.test(a));
  assert.ok(/case 'growth': if \(window\.AnalyticsGrowth\) await AnalyticsGrowth\.render\(el, api, function \(\) \{ return _currentTab === 'growth'; \}\); break;/.test(a));
  const m = a.match(/'growth': \[([^\]]*)\]/);
  assert.ok(m, 'no TAB_URL_PARAMS entry');
  eq(m[1].split(',').map((s) => s.trim().replace(/'/g, '')), G.URL_PARAMS.slice());
  assert.ok(/_currentTab !== 'growth' && _currentTab !== 'dagi-areas' && _currentTab !== 'propagation'\) renderTab/.test(a), 'filter change re-renders the tab');
  assert.ok(/if \(_currentTab === 'growth'\) return;/.test(a), 'theme-refresh redraws the tab');
  const html = fs.readFileSync(path.join(__dirname, 'public/index.html'), 'utf8');
  const i = html.indexOf('<script src="analytics-growth.js?v=__BUST__"');
  assert.ok(i > 0 && i < html.indexOf('<script src="analytics.js?v=__BUST__"'), 'script tag missing or after analytics.js');
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(__dirname, '.eslintrc.json'), 'utf8')).globals.AnalyticsGrowth, 'readonly');
  assert.ok(/^run test-1038-growth-tab\.js$/m.test(fs.readFileSync(path.join(__dirname, 'test-all.sh'), 'utf8')));
});

test('module: no HTML strings, no literal colours, one fetch call site', () => {
  const code = SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(code), 'an HTML sink');
  assert.ok(!/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/.test(code), 'a literal colour');
  eq((code.match(/fetchJSON\(/g) || []).length, 1, 'fetch call sites');
});

test('style.css: the growth rules colour by the --role-* tokens only, with 44 px controls', () => {
  const rules = CSS.slice(CSS.indexOf('/* #1038 M2 growth */'), CSS.indexOf('/* /#1038 M2 growth */')).replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(rules.length > 100, 'no growth block');
  assert.ok(!/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/.test(rules), 'a literal colour');
  ROLES.forEach((r) => {
    assert.ok(rules.indexOf('.growth-an-line--' + r + ' { stroke: var(--role-' + r + '); }') >= 0, r + ' line');
    assert.ok(rules.indexOf('.growth-an-bar--' + r + ' { fill: var(--role-' + r + '); }') >= 0 || r === 'observer', r + ' bar');
    assert.ok(rules.indexOf('.growth-an-swatch--' + r + ' { background: var(--role-' + r + '); }') >= 0, r + ' swatch');
  });
  assert.ok(/min-height: 44px/.test(rules));
});

// ── 7b. Share (#1038 M4) ──
function shareHarness(o) {
  const h = harness(o);
  h.shared = [];
  h.deps.shareURL = (month, scope) => 'LINK ' + month + ' ' + scope;
  h.deps.shareOrCopy = (link, title, done) => { h.shared.push([link, title]); h.done = done; };
  return h;
}

test('Share: shares the readout\'s month, the newest by default, as GrowthShare\'s link', async () => {
  const h = shareHarness();
  await h.run();
  const b = h.find('growth-an-share')[0];
  assert.ok(b && !b.hidden, 'no Share button');
  eq(b.textContent, 'Share Dec 2026');
  eq(b.title, 'Share a card of Dec 2026, the whole network');
  eq(b.getAttribute('aria-label'), null, 'an aria-label would hide "Link copied"');
  eq(b.getAttribute('aria-live'), 'polite');
  b.click();
  eq(h.shared, [['LINK 2026-12 all', 'Network growth, Dec 2026']]);
  // A tap on another month moves the readout and the button with it.
  const msvg = h.find('growth-an-svg-months')[0];
  msvg.getBoundingClientRect = () => ({ left: 0, width: 960 });
  msvg.fire('pointerdown', { clientX: 40 + 1.5 / 4 * 910 });
  eq(b.textContent, 'Share Oct 2026');
  b.click();
  eq(h.shared[1][0], 'LINK 2026-10 all');
  await flush();
  eq(h.requests.length, 1, 'Share made a request');
});

test('Share: "Link copied" once the copy succeeded, then the label again', async () => {
  const h = shareHarness();
  const timers = [];
  h.deps.setTimeout = (fn, ms) => { timers.push([fn, ms]); return timers.length; };
  h.deps.clearTimeout = () => {};
  await h.run();
  const b = h.find('growth-an-share')[0];
  b.click();
  eq(b.textContent, 'Share Dec 2026', 'feedback before the copy succeeded');
  h.done();
  eq(b.textContent, 'Link copied');
  eq(timers.length, 1);
  eq(timers[0][1], G.SHARE_FEEDBACK_MS);
  // A redraw (a range switch) keeps the feedback.
  h.find('growth-an-range-btn').find((x) => x.getAttribute('data-range') === '1y').click();
  eq(b.textContent, 'Link copied');
  timers[0][0]();
  eq(b.textContent, 'Share Dec 2026');
  // A copy that lands after the user left the tab changes nothing.
  b.click();
  h.current = false;
  h.done();
  eq(b.textContent, 'Share Dec 2026');
});

test('Share: hidden for a scope (until M3), without months, on observers only and on an error', async () => {
  let h = shareHarness({ hash: '#/analytics?tab=growth&scope=region:1084' });
  await h.run();
  assert.ok(h.find('growth-an-share')[0].hidden, 'shown for a scope');
  h.find('growth-an-scope-clear')[0].click();
  await flush(); await flush();
  assert.ok(!h.find('growth-an-share')[0].hidden, 'hidden for the whole network');
  h = shareHarness({ answer: () => Promise.resolve(resp({ firstHeardByMonth: [] })) });
  await h.run();
  assert.ok(h.find('growth-an-share')[0].hidden, 'shown without months');
  h = shareHarness({ hash: '#/analytics?tab=growth&role=observer' });
  await h.run();
  assert.ok(h.find('growth-an-share')[0].hidden, 'shown for observers only');
  h = shareHarness({ answer: () => Promise.reject(Object.assign(new Error('x'), { status: 500 })) });
  await h.run();
  assert.ok(h.find('growth-an-share')[0].hidden, 'shown after an error');
});

// ── #1038 M6 and #1460: Download timelapse ──
// The real link builder (public/node-share.js), on its own window.
const SHARE_SRC = fs.readFileSync(path.join(__dirname, 'public', 'node-share.js'), 'utf8');
function realShare(cfg) {
  const window = { location: { origin: 'https://mesh.example', pathname: '/' }, MC_SHARE_CFG: cfg === undefined ? { growth: true } : cfg };
  vm.runInContext(SHARE_SRC, vm.createContext({ window, URLSearchParams, encodeURIComponent, console }), { filename: 'node-share.js' });
  return window;
}
const GIF = 'https://mesh.example/api/analytics/growth/timelapse.gif';
function gifHarness(o, cfg) {
  const h = harness(o);
  h.share = realShare(cfg);
  h.asked = [];
  const gs = h.share.GrowthShare;
  h.deps.growthShare = Object.assign({}, gs, { timelapseLink: (sel) => { h.asked.push(sel); return gs.timelapseLink(sel); } });
  return h;
}
const press = async (h, cls, attr, v) => {
  h.find(cls).filter((b) => attr == null || b.getAttribute(attr) === v)[0].click();
  await flush();
};

test('Download timelapse: beside Share, the GIF of the range, the node types, the scope and the foreign toggle (#1460)', async () => {
  const h = gifHarness();
  await h.run();
  const a = h.find('growth-an-timelapse')[0];
  assert.ok(a && !a.hidden, 'no Download timelapse link');
  eq(a.tagName, 'A');
  assert.ok(a.classList.contains('growth-an-btn'), 'not a 44 px growth button');
  eq(a.textContent, 'Download timelapse');
  eq(a.getAttribute('download'), '');
  assert.ok(a.parentNode === h.find('growth-an-share')[0].parentNode, 'not next to Share');
  // The default range, 90 days: by day. Observers are shown by default,
  // and the tooltip says they are not in the GIF.
  const obs = ' (observers are not in the GIF)';
  eq(a.getAttribute('href'), GIF + '?range=90d&step=day');
  eq(a.getAttribute('title'), 'A GIF of the network, day by day, the last 90 days' + obs);
  for (const [range, href, title] of [
    ['30d', '?range=30d&step=day', 'A GIF of the network, day by day, the last 30 days'],
    ['1y', '?range=1y&step=week', 'A GIF of the network, week by week, the last year'],
    ['all', '?step=week', 'A GIF of the network, week by week'],
    ['90d', '?range=90d&step=day', 'A GIF of the network, day by day, the last 90 days'],
  ]) {
    await press(h, 'growth-an-range-btn', 'data-range', range);
    eq(a.getAttribute('href'), GIF + href, range);
    eq(a.getAttribute('title'), title + obs, range);
  }
  // Node types: observers are none; the tooltip says so while they are on.
  await press(h, 'growth-an-role-btn', 'data-role', 'companion');
  eq(a.getAttribute('href'), GIF + '?role=repeater,room,sensor&range=90d&step=day');
  eq(a.getAttribute('title'), 'A GIF of the repeaters, rooms and sensors, day by day, the last 90 days (observers are not in the GIF)');
  await press(h, 'growth-an-role-btn', 'data-role', 'observer');
  eq(a.getAttribute('href'), GIF + '?role=repeater,room,sensor&range=90d&step=day', 'observers changed the link');
  eq(a.getAttribute('title'), 'A GIF of the repeaters, rooms and sensors, day by day, the last 90 days');
  await press(h, 'growth-an-foreign');
  eq(a.getAttribute('href'), GIF + '?role=repeater,room,sensor&range=90d&step=day&foreign=1');
  eq(a.getAttribute('title'), 'A GIF of the repeaters, rooms and sensors, day by day, the last 90 days, foreign nodes included');
  eq(h.requests.length, 1, 'the link made a request');
  // A scope: the GIF follows it, named in the tooltip; foreign is the
  // whole network's only.
  const s = gifHarness({ hash: '#/analytics?tab=growth&scope=area:0101&range=1y&role=repeater&foreign=1' });
  await s.run();
  const b = s.find('growth-an-timelapse')[0];
  assert.ok(!b.hidden, 'hidden for a scope');
  eq(b.getAttribute('href'), GIF + '?scope=area%3A0101&role=repeater&range=1y&step=week');
  assert.ok(/^A GIF of the repeaters, week by week, the last year, \S/.test(b.getAttribute('title')), b.getAttribute('title'));
  eq(s.asked[s.asked.length - 1].scopeName, G.scopeLabel('area:0101', null));
  await press(s, 'growth-an-scope-clear');
  await flush();
  eq(b.getAttribute('href'), GIF + '?role=repeater&range=1y&step=week&foreign=1');
});

test('Download timelapse: with only Observers chosen it is off, says why, and stays in the tab order (#1460)', async () => {
  const h = gifHarness();
  await h.run();
  const a = h.find('growth-an-timelapse')[0];
  const note = h.find('growth-an-timelapse-note')[0];
  assert.ok(note.hidden, 'a note while the GIF is on');
  for (const r of ['repeater', 'companion', 'room', 'sensor']) await press(h, 'growth-an-role-btn', 'data-role', r);
  eq(h.params().role, 'observer');
  assert.ok(!a.hidden, 'hidden instead of off');
  eq(a.getAttribute('href'), null);
  eq(a.getAttribute('aria-disabled'), 'true');
  eq(a.getAttribute('role'), 'link');
  eq(a.getAttribute('tabindex'), '0');
  assert.ok(!note.hidden, 'the reason is not shown');
  eq(note.textContent, 'Choose a node type: observers are not in the GIF.');
  eq(a.getAttribute('aria-describedby'), note.getAttribute('id'));
  eq(a.getAttribute('title'), note.textContent);
  // A node type again: on, the note gone.
  await press(h, 'growth-an-role-btn', 'data-role', 'sensor');
  eq(a.getAttribute('href'), GIF + '?role=sensor&range=90d&step=day');
  for (const k of ['aria-disabled', 'role', 'tabindex', 'aria-describedby']) eq(a.getAttribute(k), null, k);
  assert.ok(note.hidden, 'the note stays');
});

test('Download timelapse: hidden while the server does not offer it', async () => {
  const h = gifHarness({}, null);
  await h.run();
  const a = h.find('growth-an-timelapse')[0];
  assert.ok(a.hidden, 'shown without a link');
  eq(a.getAttribute('href'), null);
  for (const r of ['repeater', 'companion', 'room', 'sensor']) await press(h, 'growth-an-role-btn', 'data-role', r);
  assert.ok(a.hidden && h.find('growth-an-timelapse-note')[0].hidden, 'off and its note shown though the GIF is not offered');
});

test('timelapseSel: 30 and 90 days by day, 1 year and All by week; the roles and the scope as shown (#1460)', () => {
  const v = G.parseView({ role: 'room,observer', scope: 'region:1081', foreign: '1' });
  for (const [range, step] of [['30d', 'day'], ['90d', 'day'], ['1y', 'week'], ['all', 'week']]) {
    const sel = G.timelapseSel(Object.assign({}, v, { range }), null);
    eq([sel.range, sel.step], [range, step]);
    eq(sel.roles, ['room', 'observer']);
    eq([sel.scope, sel.foreign, sel.scopeName], ['region:1081', true, G.scopeLabel('region:1081', null)]);
  }
  eq(G.timelapseSel(G.parseView({}), null).scopeName, '');
});

test('Download timelapse: the default is window.GrowthShare, link and button state alike (one builder)', async () => {
  assert.ok(/deps\.growthShare \|\| root\.GrowthShare/.test(SRC));
  assert.ok(!/aria-disabled/.test(SRC), 'the off state is set here, not in GrowthShare.showTimelapse');
  // Without GrowthShare (node-share.js not loaded) the button is hidden.
  const h = harness();
  await h.run();
  assert.ok(h.find('growth-an-timelapse')[0].hidden && h.find('growth-an-timelapse-note')[0].hidden);
});

test('Share: the default shareOrCopy is DagiFilter.shareOrCopy, the link GrowthShare.copyURL', () => {
  assert.ok(/root\.DagiFilter\.shareOrCopy\(link, title, done\)/.test(SRC));
  assert.ok(/root\.GrowthShare\.copyURL\(month, scope\)/.test(SRC));
});

// ── 8. perf ──
test('perf: both models for 731 days x 5 roles, foreign shown, in under 10 ms each (median of 20)', () => {
  const r = resp({ days: days(731, '2026-12-15', (role, i) => [i, i % 7]), firstHeardByMonth: months(Array.from({ length: 24 }, (_, i) => key(Date.UTC(2025, i, 1)).slice(0, 7))) });
  const v = view({ range: 'all', foreign: true });
  const times = (fn) => { const t = []; for (let i = 0; i < 20; i++) { const s = process.hrtime.bigint(); fn(); t.push(Number(process.hrtime.bigint() - s) / 1e6); } return t.sort((a, b) => a - b)[10]; };
  const d = times(() => G.dailyModel(r, v));
  const mo = times(() => G.monthlyModel(r, v, NOW));
  console.log('    dailyModel 731x5: ' + d.toFixed(2) + ' ms, monthlyModel: ' + mo.toFixed(2) + ' ms (median)');
  assert.ok(d < 10 && mo < 10);
  eq(G.dailyModel(r, v).series.length, 10);
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✅ ' + name); }
    catch (e) { failed++; console.log('  ❌ ' + name + '\n     ' + (e && e.stack || e).split('\n').slice(0, 4).join('\n     ')); }
  }
  console.log('\n#1038 M2 growth tab: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
