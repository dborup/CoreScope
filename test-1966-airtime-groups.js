#!/usr/bin/env node
/* #1966 M1 — Analytics › Airtime, "Where the airtime goes": unit tests for
 * public/analytics-airtime-groups.js, run in a vm context with the real
 * analytics-airtime.js and the files its render() needs (no copies).
 *
 * Covers:
 *   1. largestRemainder: whole figures that add up to their total;
 *   2. model(): the states (off, empty, no relay, short, counting), the
 *      three figures, "Cannot be told", the pairs and adverts lines with
 *      points that add up to their figure, the thresholds' words from the
 *      answer, the days (labels, hours, shares that add up to 100.0);
 *   3. draw(): the order on the page, the graph hidden from screen readers
 *      and the sr-only table with every figure, the legend, the Requests
 *      link only while the Requests tab exists, the short and counting
 *      notes; nothing drawn when the answer has no groups;
 *   4. render(): the section first in the tab, one request shared with
 *      What uses the airtime, gone when switched off, one Retry for both;
 *   5. the source: no HTML sinks, no hardcoded colour, no second airtime
 *      formula, neutral words; analytics.js and index.html wire it in;
 *      style.css has the colours in all three theme blocks and the
 *      customizer maps them.
 *
 * Usage: node test-1966-airtime-groups.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { El, makeDoc } = require('./tests/fake-dom');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }
function eq(a, b, m) { const x = JSON.stringify(a), y = JSON.stringify(b); assert.ok(x === y, (m ? m + ': ' : '') + x + ' !== ' + y); }

// render() drops an answer for a body no longer in the page.
class Conn extends El {
  get isConnected() { let n = this; while (n.parentNode) n = n.parentNode; return n.tagName === 'BODY'; }
}
const doc = makeDoc();
doc.body = new Conn('body');
doc.createElement = (t) => new Conn(t);
const texts = doc.createTextNode;
doc.createTextNode = (t) => { const n = texts(t); Object.setPrototypeOf(n, Conn.prototype); return n; };

const ctx = { console, Math, JSON, Object, Array, String, Number, Set, Map, Promise, Date, isFinite, isNaN, Intl, URLSearchParams, location: { hash: '' }, document: doc };
ctx.window = ctx;
vm.createContext(ctx);
for (const f of ['observer-airtime.js', 'busiest-repeaters.js', 'url-state.js', 'node-requests.js', 'analytics-requests.js', 'analytics-airtime.js', 'analytics-airtime-groups.js']) {
  const p = path.join(__dirname, 'public', f);
  vm.runInContext(fs.readFileSync(p, 'utf8'), ctx, { filename: p });
}
const AA = ctx.AnalyticsAirtime;
const AG = ctx.AnalyticsAirtimeGroups;
const SRC = fs.readFileSync(path.join(__dirname, 'public', 'analytics-airtime-groups.js'), 'utf8');
const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

const KEYS = ['fetch_often', 'fetch', 'adverts_beyond', 'adverts', 'readable', 'unknown', 'paths', 'other'];
const T = 1e12; // a share of 1000 units: the plan's seven-day shares
// The answer's real shape (cmd/server/airtime_groups.go AirtimeGroups).
function answer(over) {
  const g = Object.assign({
    state: 'ok', totalScore: 1000 * T, spanDays: 7, keys: KEYS,
    totals: [104, 154, 45, 114, 129, 324, 111, 19].map(v => v * T),
    days: [
      { date: '2026-12-23', partial: true, total: 100 * T, scores: [10, 15, 5, 10, 13, 32, 11, 4].map(v => v * T) },
      { date: '2026-12-24', partial: false, total: 7.56e12 * 1000, scores: [0, 0, 0, 0, 0, 0, 0, 0] },
      { date: '2026-12-29', partial: false, total: 0, scores: [0, 0, 0, 0, 0, 0, 0, 0] },
      { date: '2026-12-30', partial: true, total: 3 * T, scores: [1, 0, 0, 2, 0, 0, 0, 0].map(v => v * T) },
    ],
    fetch: { pairs: 911, oftenPairs: 61, perDay: 48 },
    adverts: { nodes: 1614, nodesBeyond: 351, perDay: 2 },
  }, over || {});
  // keep the second day's scores in step with its total
  if (!(over && over.days)) g.days[1].scores = [1, 2, 1, 1, 0.5, 0.2, 0.04, 0.02].map(v => v * T);
  if (!(over && over.days)) g.days[1].total = g.days[1].scores.reduce((a, b) => a + b, 0);
  return { rows: [{ payload_type: 'REQ', type: 0, count: 10, score: 1, airtime_pct: 100 }], total_count: 300000, total_score: g.totalScore, groups: g };
}

// ---- 1. largestRemainder ----
test('largestRemainder: whole figures that add up to the total', () => {
  eq(AG.largestRemainder([25.8, 15.9, 12.9, 32.4, 13.0], 100), [26, 16, 13, 32, 13]);
  eq(AG.largestRemainder([104, 154], 26), [10, 16]);
  eq(AG.largestRemainder([45, 114], 160), [45, 115]);
  eq(AG.largestRemainder([1, 1, 1], 100), [34, 33, 33], 'ties go to the first');
  eq(AG.largestRemainder([0, 0], 100), [0, 0], 'nothing to share');
  eq(AG.largestRemainder([5, 0, 0], 7), [7, 0, 0]);
  for (let i = 0; i < 200; i++) {
    const v = [Math.random() * 9, Math.random(), Math.random() * 1e6, 0, Math.random() * 3];
    assert.strictEqual(AG.largestRemainder(v, 1000).reduce((a, b) => a + b, 0), 1000);
  }
});

// ---- 2. model() ----
test('model: off, empty and no relay', () => {
  eq(AG.model({ rows: [], total_count: 0 }).state, 'off', 'no groups field: switched off');
  eq(AG.model({ groups: { keys: KEYS } }).state, 'off', 'no totals: off');
  eq(AG.model({ rows: [], total_count: 0, total_score: 0, groups: answer().groups }).state, 'empty');
  eq(AG.model({ rows: [{}], total_count: 3, total_score: 0, groups: answer().groups }).state, 'norelay');
  eq(AG.model(null).state, 'off');
});

test('model: the three figures and Cannot be told add up with the rest to 100', () => {
  const m = AG.model(answer());
  eq(m.state, 'ok');
  eq(m.tiles.map(t => [t.key, t.label, t.text]), [
    ['fetch', 'Fetching data and logging in', '26%'],
    ['adverts', 'Adverts that spread', '16%'],
    ['readable', 'Written in readable channels', '13%'],
  ]);
  eq(m.tiles[0].desc, 'requests to nodes for status, telemetry and the like, their answers, and logins');
  eq(m.tiles[2].desc, 'messages in channels the server can read; bot answers are still in this figure');
  eq(m.unknown.text, '32% is private messages and channels the server cannot read. People and programs both send them.');
  eq(m.tiles.reduce((a, t) => a + t.pct, 0) + m.unknown.pct + m.restPct, 100);
});

test('model: the pairs line, points that add up to the fetching figure', () => {
  const m = AG.model(answer());
  eq(m.pairs.heading, 'A few pairs do much of the fetching');
  eq(m.pairs.text, 'Pairs that ask at least every half hour on average (48 times a day or more): 61 of 911 pairs, about 10 of these 26 points. ' +
    'A pair is one node that asks and one that is asked. The server sees only the first byte of each node\'s key, so one pair can stand for several nodes. Asking often does not mean a program asks.');
  const none = AG.model(answer({ fetch: { pairs: 30, oftenPairs: 0, perDay: 48 }, totals: [0, 258, 45, 114, 129, 324, 111, 19].map(v => v * T) }));
  eq(none.pairs.heading, 'Pairs that ask often');
  assert.ok(none.pairs.text.startsWith('No pair asked at least every half hour on average (48 times a day or more), of 30 pairs. A pair is one node'), none.pairs.text);
  eq(AG.model(answer({ fetch: { pairs: 0, oftenPairs: 0, perDay: 48 } })).pairs.text, 'No pair of nodes fetched data in this time window.');
  // a tiny often part reads "less than 1", not 0
  const tiny = AG.model(answer({ totals: [0.1, 257.9, 45, 114, 129, 324, 111, 19].map(v => v * T) }));
  assert.ok(/pairs, less than 1 of these 26 points\./.test(tiny.pairs.text), tiny.pairs.text);
});

test('model: the thresholds\' words come from the answer', () => {
  const m = AG.model(answer({ fetch: { pairs: 9, oftenPairs: 2, perDay: 24 }, adverts: { nodes: 5, nodesBeyond: 1, perDay: 3 } }));
  assert.ok(m.pairs.text.startsWith('Pairs that ask at least every hour on average (24 times a day or more): 2 of 9 pairs'), m.pairs.text);
  eq(m.adverts.heading, 'Adverts beyond three a day');
  eq(AG.everyText(96), '15 minutes');
  eq(AG.everyText(1440), 'minute');
  eq(AG.everyText(12), '2 hours');
  eq(AG.everyText(7), '3.4 hours');
  eq(AG.model(answer({ adverts: { nodes: 5, nodesBeyond: 1, perDay: 12 } })).adverts.heading, 'Adverts beyond 12 a day');
});

test('model: the adverts line, one decimal that adds up to the adverts figure', () => {
  const m = AG.model(answer());
  eq(m.adverts.heading, 'Adverts beyond two a day');
  eq(m.adverts.text, 'Adverts beyond two a day per node: 4.5 of the 16 points, from 351 of 1,614 nodes that sent adverts that spread. A repeater sends one every 47 hours unless it is set otherwise.');
  const none = AG.model(answer({ adverts: { nodes: 40, nodesBeyond: 0, perDay: 2 }, totals: [104, 154, 0, 159, 129, 324, 111, 19].map(v => v * T) }));
  eq(none.adverts.text, 'No node sent more than two adverts that spread in one UTC day, of 40 nodes that sent them. A repeater sends one every 47 hours unless it is set otherwise.');
});

test('model: the days, their labels, hours and shares', () => {
  const m = AG.model(answer());
  eq(m.days.map(d => d.label), ['Wed 23 Dec (part of the day)', 'Thu 24 Dec', 'Tue 29 Dec', 'Wed 30 Dec (so far)']);
  eq(m.days.map(d => d.hoursText), ['28 h', '1.6 h', '0 h', '0.8 h']);
  eq(m.parts.map(p => p.label), ['Pairs that ask often', 'Other fetching', 'Adverts beyond two a day', 'Other adverts', 'Readable channels', 'Cannot be told', 'Paths and the rest']);
  const d0 = m.days[0];
  eq(d0.pcts, ['10.0', '15.0', '5.0', '10.0', '13.0', '32.0', '15.0'], 'paths and the rest together');
  m.days.filter(d => d.total > 0).forEach(d => {
    const sum = d.pcts.reduce((a, p) => a + Math.round(Number(p) * 10), 0);
    eq(sum, 1000, d.label + ' adds up to 100.0');
    const f = d.fracs.reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(f - 1) < 1e-9, d.label + ' bar is whole');
  });
  eq(m.days[2].pcts, ['—', '—', '—', '—', '—', '—', '—'], 'a day without airtime');
  eq(AG.hoursText(0), '0 h');
  eq(AG.hoursText(1e9), '<1 min');
  eq(AG.hoursText(180e9), '3 min');
  eq(AG.hoursText(0.25 * 3.6e12), '0.3 h');
  eq(AG.hoursText(12.4 * 3.6e12), '12 h');
});

test('model: short and counting', () => {
  const s = AG.model(answer({ state: 'short', spanDays: 0.5, days: [{ date: '2026-12-30', partial: true, total: 0, scores: [0, 0, 0, 0, 0, 0, 0, 0] }] }));
  eq(s.short, true);
  eq(s.pairs, null);
  eq(s.adverts, null);
  eq(s.days, []);
  eq(s.notes.short, 'Pick a time window of 24 hours or more to see how often pairs ask, adverts beyond two a day, and the days.');
  const c = AG.model(answer({ state: 'counting' }));
  eq(c.notes.counting, 'Still counting after a restart: the oldest days are not all read yet, so their shares can change.');
  eq(c.short, false);
  assert.ok(c.days.length === 4 && c.pairs && c.adverts, 'counting still draws');
  const cs = AG.model(answer({ state: 'counting', spanDays: 0.2 }));
  assert.ok(cs.notes.counting && cs.notes.short, 'counting and short together');
  eq(AG.model(answer()).notes, {});
  // Exactly one day is a full day: not short.
  const one = AG.model(answer({ spanDays: 1 }));
  eq(one.short, false);
  assert.ok(one.pairs && one.days.length === 4, 'a 24-hour span draws pairs and days');
});

test('model: a part that is there but rounds to nothing reads <1%', () => {
  const m = AG.model(answer({ totals: [500, 300, 0, 100, 1, 99, 0, 0].map(v => v * T), totalScore: 1000 * T }));
  eq(m.tiles.map(t => t.text), ['80%', '10%', '<1%'], 'readable channels: 0.1 % of airtime');
  eq(m.tiles[2].pct, 0);
  const none = AG.model(answer({ totals: [500, 300, 0, 100, 0, 100, 0, 0].map(v => v * T) }));
  eq(none.tiles[2].text, '0%', 'nothing at all reads 0%');
  const tiny = AG.model(answer({ totals: [600, 300, 0, 99, 0, 1, 0, 0].map(v => v * T) }));
  assert.ok(tiny.unknown.text.startsWith('<1% is private messages'), tiny.unknown.text);
});

test('model: keys and totals that do not match are read as no groups', () => {
  eq(AG.model(answer({ totals: [1, 2, 3, 4, 5, 6, 7].map(v => v * T) })).state, 'off');
  eq(AG.model(answer({ keys: KEYS.slice(0, 7) })).state, 'off');
});

// ---- 3. draw() ----
function drawn(d, opts) {
  const body = doc.createElement('div');
  doc.body.appendChild(body);
  const kept = AG.draw(body, d, Object.assign({ span: 'Time span: the time window above, last 7 days.', requestsLink: true, ui: AA.ui }, opts || {}));
  return { body, kept };
}
const blocks = (body) => body.children.map(c => {
  const head = c.all().find(n => /^H[45]$/.test(n.tagName) || n.tagName === 'SUMMARY');
  return (head ? head.textContent : c.className.split(' ')[0]);
});

test('draw: the order of the sketch', () => {
  const { body, kept } = drawn(answer());
  eq(kept, true);
  eq(blocks(body), ['air-an-span', 'air-g-tiles', 'A few pairs do much of the fetching', 'Adverts beyond two a day', 'Cannot be told',
    'Share of airtime per day', 'What you can do', 'How it is counted']);
  eq(body.children[0].textContent, 'Time span: the time window above, last 7 days. Days are UTC days. The Region, Area and Danish area filters do not apply to this part.');
  const tiles = body.find('air-g-tile');
  eq(tiles.map(t => t.dataset.group), ['fetch', 'adverts', 'readable']);
  eq(tiles[0].textContent, 'Fetching data and logging in26% of airtimerequests to nodes for status, telemetry and the like, their answers, and logins');
  const code = body.all().find(n => n.tagName === 'CODE');
  eq(code.textContent, 'set flood.advert.interval');
  assert.ok(body.find('air-g-advice')[0].textContent.includes('the default is 47 hours'));
});

test('draw: the graph is hidden from screen readers; the table carries every figure', () => {
  const { body } = drawn(answer());
  const chart = body.find('air-g-chart')[0];
  eq(chart.getAttribute('aria-hidden'), 'true');
  const rows = chart.find('air-g-day');
  eq(rows.length, 4);
  eq(rows[0].find('air-g-day-label')[0].textContent, 'Wed 23 Dec (part of the day)');
  eq(rows[0].find('air-g-day-hours')[0].textContent, '28 h');
  const segs = rows[0].find('air-g-seg');
  eq(segs.map(s => s.dataset.key), ['fetch_often', 'fetch', 'adverts_beyond', 'adverts', 'readable', 'unknown', 'rest']);
  eq(segs.map(s => s.style.flexGrow), ['0.1', '0.15', '0.05', '0.1', '0.13', '0.32', '0.15']);
  eq(rows[2].find('air-g-seg').length, 0, 'an empty day has no parts');
  const legend = body.find('air-an-legend')[0];
  eq(legend.getAttribute('aria-hidden'), 'true');
  eq(legend.find('air-an-legend-item').map(i => i.textContent), ['Pairs that ask often', 'Other fetching', 'Adverts beyond two a day', 'Other adverts', 'Readable channels', 'Cannot be told', 'Paths and the rest']);
  const srBox = body.find('air-g-sr')[0];
  assert.ok(srBox && srBox.className.split(' ').includes('sr-only'), 'the table is for screen readers, in an sr-only box');
  const table = srBox.all().find(n => n.tagName === 'TABLE');
  assert.ok(table, 'a table in the sr-only box');
  eq(table.all().find(n => n.tagName === 'CAPTION').textContent, 'Share of airtime per day and group, in percent');
  eq(table.all().filter(n => n.tagName === 'TH' && n.getAttribute('scope') === 'col').map(n => n.textContent),
    ['Day', 'Airtime in all', 'Pairs that ask often', 'Other fetching', 'Adverts beyond two a day', 'Other adverts', 'Readable channels', 'Cannot be told', 'Paths and the rest']);
  const trs = table.all().filter(n => n.tagName === 'TR').slice(1);
  eq(trs.length, 4);
  eq(trs[0].children.map(c => c.textContent), ['Wed 23 Dec (part of the day)', '28 h', '10.0', '15.0', '5.0', '10.0', '13.0', '32.0', '15.0']);
  eq(trs[0].children[0].tagName, 'TH');
  eq(trs[0].children[0].getAttribute('scope'), 'row');
});

test('draw: the Requests link only while the Requests tab exists', () => {
  const links = (b) => b.all().filter(n => n.tagName === 'A').map(n => [n.textContent, n.href]);
  eq(links(drawn(answer()).body), [['Requests', '#/analytics?tab=requests']]);
  eq(links(drawn(answer(), { requestsLink: false }).body), []);
});

test('draw: short, counting, empty, no relay and off', () => {
  const s = drawn(answer({ spanDays: 0.4, state: 'short' })).body;
  eq(blocks(s), ['air-an-span', 'air-g-tiles', 'air-an-note', 'Cannot be told', 'What you can do', 'How it is counted']);
  eq(s.find('air-g-short')[0].textContent, 'Pick a time window of 24 hours or more to see how often pairs ask, adverts beyond two a day, and the days.');
  const c = drawn(answer({ state: 'counting' })).body;
  const note = c.find('air-g-counting')[0];
  eq(note.getAttribute('role'), 'status');
  eq(c.children.indexOf(note), 1, 'right under the time span');
  const e = drawn({ rows: [], total_count: 0, total_score: 0, groups: answer().groups }).body;
  eq(e.find('air-an-empty')[0].textContent, 'No packets in this time window.');
  const n = drawn({ rows: [{}], total_count: 4, total_score: 0, groups: answer().groups }).body;
  eq(n.find('air-an-empty')[0].textContent, 'No packet in this time window was seen passing a repeater, so there is no airtime to share out.');
  const off = drawn({ rows: [], total_count: 9, total_score: 9 });
  eq(off.kept, false);
  eq(off.body.children.length, 0);
});

test('draw: How it is counted says what is measured, estimated and cannot be told', () => {
  const how = drawn(answer()).body.find('air-an-how')[0];
  const t = how.textContent;
  for (const w of ['Each packet counts once, in one group, with the same airtime as in What uses the airtime below',
    'The groups add up to 100% of that total.', 'some figures are estimates and some cannot be told',
    'REQ, RESPONSE and ANON_REQ. What is asked is encrypted. A pair\'s answers and logins count with it.',
    'A node\'s first two in a UTC day are within two a day.', 'GRP_TXT the server decrypted, except #wardriving. Bot answers are still in it.',
    'TXT_MSG, GRP_DATA, and GRP_TXT it could not decrypt.', 'PATH, which follows requests or messages',
    'Hidden nodes are in no count of pairs or nodes; their airtime is counted.', 'packets no observer heard']) {
    assert.ok(t.includes(w), 'missing: ' + w + '\n' + t);
  }
  eq(how.tagName, 'DETAILS');
  eq(how.getAttribute('open'), null, 'folded');
});

// ---- 4. render() ----
function harness(opts) {
  opts = opts || {};
  const calls = { what: 0 };
  let fail = opts.fail || 0;
  let inflight = null;
  const deps = {
    // as the app's api(): one request for callers that ask at the same time
    loadWhat: () => inflight || (inflight = Promise.resolve().then(() => {
      calls.what++;
      if (fail-- > 0) throw Object.assign(new Error('HTTP 500'), { status: 500 });
      return opts.share || answer();
    }).finally(() => { setTimeout(() => { inflight = null; }, 0); })),
    loadWhere: () => Promise.resolve([{ nodes: [] }, []]),
    windowLabel: 'Last 7 days',
    requestStatsOff: () => !!opts.off,
    groups: opts.noGroups ? undefined : AG,
  };
  const fetchJSON = () => Promise.resolve({ senders: { rows: [], total: 0 }, receivers: { rows: [], total: 0 } });
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  return { el, calls, deps, fetchJSON };
}
const part = (el, key) => el.all().find(n => n.dataset && n.dataset.part === key);
const tick = () => new Promise(r => setTimeout(r, 0));

test('render: the section comes first and shares one request with What uses the airtime', async () => {
  const h = harness();
  await AA.render(h.el, h.fetchJSON, () => true, h.deps);
  const parts = h.el.all().filter(n => n.dataset && n.dataset.part).map(n => n.dataset.part);
  eq(parts, ['groups', 'what', 'who', 'where']);
  eq(part(h.el, 'groups').all().find(n => n.tagName === 'H4').textContent, 'Where the airtime goes');
  eq(part(h.el, 'groups').getAttribute('aria-labelledby'), 'air-an-groups');
  eq(h.calls.what, 1, 'one request');
  assert.ok(part(h.el, 'groups').textContent.includes('A few pairs do much of the fetching'));
  assert.ok(h.el.textContent.includes('The first two parts show shares and averages'), 'the intro names both share parts');
});

test('render: switched off on the server, or no module, draws no section', async () => {
  const share = answer();
  delete share.groups;
  const h = harness({ share });
  await AA.render(h.el, h.fetchJSON, () => true, h.deps);
  eq(part(h.el, 'groups'), undefined, 'the section is gone');
  assert.ok(part(h.el, 'what'), 'What uses the airtime stands');
  const n = harness({ noGroups: true });
  await AA.render(n.el, n.fetchJSON, () => true, n.deps);
  eq(part(n.el, 'groups'), undefined);
});

test('render: a failed request shows Retry in both parts, and one Retry asks once for both', async () => {
  const h = harness({ fail: 1 });
  await AA.render(h.el, h.fetchJSON, () => true, h.deps);
  for (const k of ['groups', 'what']) eq(part(h.el, k).find('air-an-error')[0].textContent, 'Could not load the airtime share.');
  eq(h.calls.what, 1);
  await tick();
  part(h.el, 'groups').all().find(n => n.tagName === 'BUTTON').click();
  for (let i = 0; i < 5; i++) await tick();
  eq(h.calls.what, 2, 'one more request for both');
  assert.ok(part(h.el, 'groups').textContent.includes('Cannot be told'), 'groups drawn');
  assert.ok(part(h.el, 'what').find('air-an-error').length === 0, 'what drawn too');
});

test('render: request statistics off leave the Requests link out', async () => {
  const h = harness({ off: true });
  await AA.render(h.el, h.fetchJSON, () => true, h.deps);
  assert.ok(!part(h.el, 'groups').all().some(n => n.tagName === 'A'), 'no link to a tab that is not there');
});

// ---- 5. the source and the wiring ----
test('the source: no HTML sinks, no hardcoded colour, no airtime formula, neutral words', () => {
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(SRC), 'no HTML sinks');
  assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i.test(code(SRC)), 'no hardcoded colour');
  assert.ok(!/TimeOnAir|preamble|symbol/i.test(code(SRC)), 'no time-on-air formula');
  assert.ok(!/\bbots?\b(?! answers)|automat|abuse|spam|offender|culprit|blame/i.test(code(SRC).replace(/bot answers are still in this figure|Bot answers are still in it/g, '')), 'neutral words; nothing called automation');
  assert.ok(/Asking often does not mean a program asks/.test(SRC));
});

test('wiring: analytics.js passes the module; index.html loads it after analytics-airtime.js', () => {
  const an = fs.readFileSync(path.join(__dirname, 'public', 'analytics.js'), 'utf8');
  const deps = an.slice(an.indexOf('function _airtimeDeps'), an.indexOf('function _airtimeDeps') + 900);
  assert.ok(/groups: window\.AnalyticsAirtimeGroups/.test(deps), 'deps.groups');
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  const a = html.indexOf('src="analytics-airtime.js?v=__BUST__"'), g = html.indexOf('src="analytics-airtime-groups.js?v=__BUST__"');
  assert.ok(a > 0 && g > a, 'loaded after analytics-airtime.js');
});

test('colours: CSS variables in :root and both dark blocks, mapped in the customizer', () => {
  const css = fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8');
  const vars = ['--air-fetch', '--air-adverts', '--air-readable', '--air-unknown', '--air-rest'];
  for (const v of vars) {
    const n = (css.match(new RegExp('\\s' + v + ':\\s*#', 'g')) || []).length;
    eq(n, 3, v + ' in :root, the dark media block and [data-theme="dark"]');
  }
  const cust = fs.readFileSync(path.join(__dirname, 'public', 'customize-v2.js'), 'utf8');
  for (const [k, v] of [['airFetch', '--air-fetch'], ['airAdverts', '--air-adverts'], ['airReadable', '--air-readable'], ['airUnknown', '--air-unknown'], ['airRest', '--air-rest']]) {
    assert.ok(cust.includes(k + ": '" + v + "'"), 'THEME_CSS_MAP ' + k);
  }
  assert.ok(/var AIRTIME_COLOR_KEYS = \['airFetch', 'airAdverts', 'airReadable', 'airUnknown', 'airRest'\]/.test(cust));
  // the parts draw with those variables only
  for (const cls of ['air-g-fetch-often', 'air-g-fetch', 'air-g-adverts-beyond', 'air-g-adverts', 'air-g-readable', 'air-g-unknown', 'air-g-rest']) {
    const rule = css.match(new RegExp('\\.' + cls + '\\s*\\{[^}]*\\}'));
    assert.ok(rule && /var\(--air-/.test(rule[0]) && !/#[0-9a-f]{3,8}/i.test(rule[0]), cls + ' uses an --air- variable');
  }
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e && e.stack || e)); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
