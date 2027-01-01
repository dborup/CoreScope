#!/usr/bin/env node
/* #1977 part 2 — Tools › What does a message cost? Unit tests for
 * public/message-cost.js in a vm context with the real files (no copies):
 * analytics-airtime.js and analytics-airtime-groups.js for their shared
 * words, then the page.
 *
 * Covers:
 *   1. which scopes: no scope always, the widest, a region and the local
 *      scope from the figures and the scope names (nothing about a
 *      country), the scope picked in ?scope=, a value that does not apply;
 *   2. the summary worked out from the figures and the advice;
 *   3. a server with too few messages, without scopes, with the groups
 *      off, or too old to send costs;
 *   4. Advert and Fetch data: the measured card beside a zero-hop advert
 *      and the known-route estimate, marked as one;
 *   5. Other things you send, with the picture sent as channel data,
 *      calculated for the chosen scope;
 *   6. the dots: one picture per card, at most 200, a label for screen
 *      readers; no server value in markup;
 *   7. the address (?send=, ?scope=), one request, clicks redraw;
 *   8. the Airtime tab's sentence with the link;
 *   9. the region: the scope nearest the geometric middle of the widest
 *      and the local scope, none when nothing lies clearly between;
 *  10. the period and the days chart without stray days (one rule,
 *      AnalyticsAirtimeGroups.daysShown);
 *  11. the plain words say #wardriving is left out.
 *
 * Usage: node test-1977-message-cost.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { El, makeDoc, flush } = require('./tests/fake-dom');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }
function eq(a, b, m) { const x = JSON.stringify(a), y = JSON.stringify(b); assert.ok(x === y, (m ? m + ': ' : '') + x + ' !== ' + y); }

const doc = makeDoc();
const replaced = [];
const ctx = {
  console, Math, JSON, Object, Array, String, Number, Set, Map, Promise, Date, isFinite, isNaN, Intl, URLSearchParams, encodeURIComponent,
  location: { hash: '' }, document: doc,
  history: { state: null, replaceState: (_s, _t, hs) => { replaced.push(hs); ctx.location.hash = hs; } },
};
ctx.window = ctx;
vm.createContext(ctx);
for (const f of ['analytics-airtime.js', 'analytics-airtime-groups.js', 'message-cost.js']) {
  const p = path.join(__dirname, 'public', f);
  vm.runInContext(fs.readFileSync(p, 'utf8'), ctx, { filename: p });
}
const MC = ctx.MessageCost;
const AG = ctx.AnalyticsAirtimeGroups;
const S = 1e9;

// The figures measured in the issue's comment, as the server's costs field
// gives them (cmd/server/airtime_costs.go).
const q = (low, median, high) => ({ low, median, high });
const cost = (messages, reps, secs) => ({ messages, repeaters: q(...reps), airtimeNs: q(secs * 0.6 * S, secs * S, secs * 1.3 * S) });
function answer(over) {
  const costs = Object.assign({
    minMessages: 50,
    scopes: [
      Object.assign({ kind: 'named', name: '#dk' }, cost(2923, [23, 123, 184], 93)),
      Object.assign({ kind: 'none' }, cost(1454, [14, 64, 95], 48)),
      Object.assign({ kind: 'named', name: '#dk-mj' }, cost(537, [61, 66, 70], 41)),
      Object.assign({ kind: 'named', name: '#dk-nj' }, cost(176, [14, 21, 28], 16)),
      Object.assign({ kind: 'named', name: '#dk-horsens' }, cost(483, [7, 9, 11], 9)),
      Object.assign({ kind: 'other' }, cost(90, [3, 5, 8], 3)),
    ],
    scopesUnder: 4,
    advert: cost(20000, [40, 70, 90], 50),
    private: cost(3000, [30, 55, 80], 37),
    fetchFlood: cost(11331, [30, 50, 70], 35),
    fetchDirect: { packets: 60137, score: 60137 * 0.1 * S, toaNs: 0.5 * S },
    channelData: { minBytes: 144, maxBytes: 161, minNs: 0.939 * S, maxNs: 1.021 * S },
  }, over || {});
  return { groups: { costs, days: [{ date: '2026-12-23' }, { date: '2026-12-29' }] } };
}
const view = (send, scope) => MC.parseView({ send, scope });
const cards = (m) => m.cards.map((c) => [c.key, c.role, c.secondsText, c.repeaters]);
const summary = (m) => m.summary.map((p) => p.text != null ? p.text : p.name).join('');

// ---- 1. which scopes ----
test('channel: no scope always, the widest, a region and the local scope, from the figures', () => {
  const m = MC.model(answer(), view());
  // The region: 21 repeaters lies nearer the geometric middle of 123 and 9
  // (33) than #dk-mj's 66, though #dk-mj has more messages.
  eq(cards(m), [
    ['#dk', 'the widest scope here', '93 s', 123],
    ['none', 'as far as repeaters allow', '48 s', 64],
    ['#dk-nj', 'a region', '16 s', 21],
    ['#dk-horsens', 'a local area', '9.0 s', 9],
  ]);
  assert.strictEqual(m.cards[0].cls, 'mc-wide');
  assert.strictEqual(m.cards[3].cls, 'mc-local');
  assert.strictEqual(m.chosen, '#dk-horsens');
  // Other scopes and the scopes under 50 are choices, not cards; the
  // widest is not one (PR#1991 review F7: comparing it with itself showed
  // nothing).
  eq(m.choices.map((c) => c.value), ['#dk-horsens', '#dk-mj', '#dk-nj', 'other']);
  assert.ok(m.choices[3].label.startsWith('Scopes this server does not list (90 messages)'));
});

test('channel: the source names no country', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public', 'message-cost.js'), 'utf8');
  assert.ok(!/denmark|danish|#dk|dansk/i.test(src), 'a country in the code');
  assert.ok(!/innerHTML|insertAdjacentHTML/.test(src), 'markup from strings');
});

test('channel: the region and the local scope come from the scopes named under the widest, else from all', () => {
  const p = MC.pickScopes([
    { name: '#land', messages: 900, repeaters: q(1, 80, 90) },
    { name: '#land-a', messages: 100, repeaters: q(1, 20, 30) },
    { name: '#land-b', messages: 300, repeaters: q(1, 30, 40) },
    { name: '#elsewhere', messages: 999, repeaters: q(1, 2, 3) },
  ]);
  eq([p.wide.name, p.region.name, p.local.name], ['#land', '#land-b', '#land-a']);
  const flat = MC.pickScopes([
    { name: '#north', messages: 900, repeaters: q(1, 80, 90) },
    { name: '#town', messages: 100, repeaters: q(1, 5, 9) },
    { name: '#coast', messages: 300, repeaters: q(1, 30, 40) },
  ]);
  eq([flat.wide.name, flat.region.name, flat.local.name], ['#north', '#coast', '#town']);
  const one = MC.pickScopes([{ name: '#only', messages: 60, repeaters: q(1, 5, 9) }]);
  eq([one.wide.name, one.region, one.local], ['#only', undefined, undefined]);
});

test('channel: ?scope= picks the last card; the region is not shown twice', () => {
  let m = MC.model(answer(), view('channel', '#dk-mj'));
  eq(m.cards.map((c) => [c.key, c.role]), [['#dk', 'the widest scope here'], ['none', 'as far as repeaters allow'], ['#dk-nj', 'a region'], ['#dk-mj', 'the scope you picked']]);
  eq(summary(m), 'One message to #dk costs as much airtime as about two to #dk-mj.');
  m = MC.model(answer(), view('channel', '#dk-nj'));
  eq(m.cards.map((c) => c.key), ['#dk', 'none', '#dk-nj']);
  eq(summary(m), 'One message to #dk costs as much airtime as about six to #dk-nj.');
  m = MC.model(answer(), view('channel', 'other'));
  eq(m.cards.map((c) => [c.key, c.title, c.role]).pop(), ['other', 'Other scopes', 'scopes this server does not list']);
  // A scope the answer does not hold: the local one, as by default.
  m = MC.model(answer(), view('channel', '#nowhere'));
  assert.strictEqual(m.chosen, '#dk-horsens');
  // The widest itself is not a choice: as by default (PR#1991 review F7),
  // so the address leaves it.
  m = MC.model(answer(), view('channel', '#dk'));
  eq(m.cards.map((c) => c.key), ['#dk', 'none', '#dk-nj', '#dk-horsens']);
  assert.strictEqual(m.chosen, '#dk-horsens');
  eq(summary(m), 'One message to #dk costs as much airtime as about ten to #dk-horsens.');
});

// ---- 2. the summary and the advice ----
test('channel: the summary is worked out from the figures, with the advice', () => {
  const m = MC.model(answer(), view());
  eq(summary(m), 'One message to #dk costs as much airtime as about ten to #dk-horsens.');
  assert.strictEqual(m.advice, 'Use the smallest scope that reaches the people you write to.');
  eq(['about one', 'about two', 'about ten', 'about 13', 'about 96', 'about 120'].join(), [0.6, 2.4, 10.4, 13, 96, 123].map(MC.timesText).join());
  const close = MC.model(answer({ scopes: [Object.assign({ kind: 'named', name: '#a' }, cost(60, [5, 9, 9], 10)), Object.assign({ kind: 'named', name: '#b' }, cost(60, [5, 8, 9], 8))] }), view());
  eq(summary(close), 'One message to #a costs about as much airtime as one to #b.');
});

test('channel: the figures say how they are counted; no cause for a scope reaching more', () => {
  const m = MC.model(answer(), view());
  const c = m.cards[0];
  eq([c.low, c.high, c.messages], [23, 184, 2923]);
  assert.ok(!/flood\.max|because/.test(JSON.stringify(m)), 'a cause stated');
});

// ---- 3. what the server can show ----
test('too few, no scope listed, groups off, an old server', () => {
  let m = MC.model(answer({ scopes: [] }), view());
  eq(m.cards, []);
  assert.strictEqual(m.missing, 'Too few readable channel messages to tell: a scope is shown from 50 messages in the period.');
  m = MC.model(answer({ scopes: [Object.assign({ kind: 'none' }, cost(70, [1, 4, 9], 2))] }), view());
  eq(m.cards.map((c) => c.key), ['none']);
  assert.strictEqual(m.missing, 'No scope listed by this server had 50 readable messages or more in the period, so there is nothing to compare with.');
  eq(m.summary, []);
  eq(MC.model({ rows: [] }, view()).state, 'off');
  eq(MC.model({ groups: { keys: [] } }, view()).state, 'old');
  m = MC.model(answer({ advert: null, fetchFlood: null, private: null, fetchDirect: { packets: 0, score: 0, toaNs: 0 } }), view('advert'));
  assert.ok(/Too few adverts that spread/.test(m.missing));
  m = MC.model(answer({ fetchFlood: null, fetchDirect: { packets: 0, score: 0, toaNs: 0 } }), view('fetch'));
  eq(m.cards, []);
  assert.ok(/Too few requests sent to the whole mesh/.test(m.missing));
});

// ---- 4. Advert and Fetch data ----
test('advert: the measured advert beside one to neighbours only', () => {
  const m = MC.model(answer(), view('advert'));
  eq(cards(m), [['advert', 'sent by flood, across the mesh', '50 s', 70], ['zero', 'zero-hop: no repeater passes it on', '0 s', 0]]);
  assert.ok(m.advice.includes('47 hours'));
});

test('fetch: to the whole mesh measured, along a known route an estimate', () => {
  const m = MC.model(answer(), view('fetch'));
  eq(cards(m), [['flood', 'every repeater that hears it passes it on', '35 s', 50], ['direct', 'only the repeaters on its path', 'about 2.0 s', 4]]);
  assert.strictEqual(m.cards[1].estimate, true);
  assert.strictEqual(m.advice, 'Let a program that fetches data use the known route, and ask less often.');
});

// ---- 5. Other things you send ----
test('other things: measured, and the estimate', () => {
  const m = MC.model(answer(), view());
  eq(m.others.map((r) => [r.label, r.text]), [
    ['Advert that spreads', '50 s'],
    ['Private message, route not known', '37 s'],
    ['Fetch data, sent to the whole mesh', '35 s'],
    ['Fetch data, known route', 'about 2.0 s (estimate)'],
  ]);
  eq(MC.rangeText(2, 2), '2.0 s');
});

// #2060: a picture is priced for the widest scope, no scope and the local
// scope under Compare with, each with its own repeaters.
test('#2060 picture: a row for the widest, no scope and the local scope, each with its own repeaters', () => {
  let m = MC.model(answer(), view());
  eq(m.picture.title, 'A picture (IM3 or IM4) as channel data');
  eq(m.picture.rows.map((r) => [r.scope, r.label, r.text]), [
    ['#dk', 'to #dk, 123 repeaters', 'about 115\u2013126 s'],
    ['No scope', 'without a scope, 64 repeaters', 'about 60\u201365 s'],
    ['#dk-horsens', 'to #dk-horsens, 9 repeaters', 'about 8.5\u20139.2 s'],
  ]);
  // The calculation: bytes' airtime range times that scope's repeaters.
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, a + ' vs ' + b);
  near(m.picture.rows[0].seconds, 1.021 * 123);
  near(m.picture.rows[1].seconds, 1.021 * 64);
  near(m.picture.rows[2].seconds, 1.021 * 9);
  // The text under the rows fits every row, with no repeaters of one scope.
  assert.strictEqual(m.picture.note, '144\u2013161 bytes, about 0.94\u20131.0 s for each repeater, times the number of repeaters a message to that scope typically passes. Calculated, not measured.');
  assert.ok(!/\b(9|123|64) repeaters/.test(m.picture.note));
  assert.strictEqual((m.picture.note.match(/Calculated, not measured/g) || []).length, 1);
  // One scale: the widest scope's picture is the longest bar, the others are
  // in proportion.
  const all = m.others.concat(m.picture.rows);
  assert.strictEqual(Math.max.apply(null, all.map((r) => r.frac)), 1);
  assert.strictEqual(m.picture.rows[0].frac, 1);
  near(m.picture.rows[2].frac, 9 / 123);
  assert.ok(m.others.every((r) => r.frac < 1));
  // Only the local row follows Compare with.
  m = MC.model(answer(), view('channel', '#dk-mj'));
  eq(m.picture.rows.map((r) => r.scope), ['#dk', 'No scope', '#dk-mj']);
  near(m.picture.rows[0].seconds, 1.021 * 123);
  near(m.picture.rows[1].seconds, 1.021 * 64);
  near(m.picture.rows[2].seconds, 1.021 * 66);
  eq(m.picture.rows[2].text, 'about 62\u201367 s');
  // Advert and Fetch data show the same rows.
  eq(MC.model(answer(), view('advert')).picture.rows.map((r) => r.scope), ['#dk', 'No scope', '#dk-horsens']);
  // Other scopes picked: its own repeaters.
  m = MC.model(answer(), view('channel', 'other'));
  eq(m.picture.rows.map((r) => [r.scope, r.repeaters]), [['#dk', 123], ['No scope', 64], ['Other scopes', 5]]);
});

test('#2060 picture: a scope left out as its card is; one scope alone is one row', () => {
  const only = answer({ scopes: [named('#w', 120, [100, 120, 140], 90)] });
  eq(MC.model(only, view()).picture.rows.map((r) => r.scope), ['#w']);
  const noNone = MC.model(answer({ scopes: [named('#w', 120, [100, 120, 140], 90), named('#w-a', 60, [5, 9, 9], 8)] }), view());
  eq(noNone.picture.rows.map((r) => r.scope), ['#w', '#w-a']);
  const noCosts = MC.model(answer({ channelData: undefined }), view());
  assert.strictEqual(noCosts.picture, null);
});

test('#2060 picture: in seconds at any size, as the message cards above it, so the two can be compared', () => {
  eq(MC.rangeText(232, 249), '232\u2013249 s');
  const m = MC.model(answer(), view());
  eq(m.picture.rows[0].text, 'about 115\u2013126 s');
  assert.ok(m.picture.rows.every((r) => / s$/.test(r.text)));
});

// ---- 6. the dots ----
function render(d, hash) {
  const app = new El('div');
  return MC.init(app, { fetchJSON: () => Promise.resolve(d), hash: hash || '' }).then(() => app);
}

test('#2060 picture: drawn once, a row and a bar per scope; Compare with changes the local row only', async () => {
  const app = await render(answer(), '');
  const group = app.find('mc-picture');
  eq(group.length, 1);
  eq(app.find('mc-picture-title').map((e) => e.textContent), ['A picture (IM3 or IM4) as channel data']);
  const rows = app.find('mc-picture-row');
  eq(rows.map((r) => r.find('mc-other-label')[0].textContent), ['to #dk, 123 repeaters', 'without a scope, 64 repeaters', 'to #dk-horsens, 9 repeaters']);
  eq(rows.map((r) => r.find('mc-bar').length), [1, 1, 1]);
  eq(app.find('mc-other-note').map((e) => e.textContent.indexOf('Calculated, not measured.') >= 0).length, 1);
  assert.ok(!app.find('mc-other-label').some((e) => /^A picture/.test(e.textContent)), 'the heading is not repeated per row');
  const d2 = await render(answer(), '#/tools/message-cost?scope=%23dk-mj');
  eq(d2.find('mc-picture-row').map((r) => r.find('mc-other-label')[0].textContent), ['to #dk, 123 repeaters', 'without a scope, 64 repeaters', 'to #dk-mj, 66 repeaters']);
});

test('dots: one picture per card with a label; at most 200 drawn', async () => {
  const big = answer();
  big.groups.costs.scopes[0].repeaters = q(150, 260, 300);
  const app = await render(big);
  const svgs = app.all().filter((e) => e.tagName === 'SVG');
  eq(svgs.map((s) => s.getAttribute('aria-label')), [
    '200 dots, one for each repeater, and 60 more not drawn',
    '64 dots, one for each repeater',
    '66 dots, one for each repeater', // the middle of 260 and 9 is 48: #dk-mj
    '9 dots, one for each repeater',
  ]);
  svgs.forEach((s) => assert.strictEqual(s.getAttribute('role'), 'img'));
  // 200 dots: 8 full rows of 25 in one rectangle; 9: one part row.
  const rects = (s) => s.all().filter((e) => e.tagName === 'RECT').map((r) => [r.getAttribute('width'), r.getAttribute('height')]);
  eq(rects(svgs[0]), [['300', '96']]);
  eq(rects(svgs[3]), [['108', '12']]);
  eq(rects(svgs[1]), [['300', '24'], ['168', '12']]);
  assert.strictEqual(svgs[0].getAttribute('viewBox'), '0 0 300 96');
});

test('render: names as text, the order of the sketch, the plain words under it', async () => {
  const d = answer();
  d.groups.costs.scopes[4].name = '#dk-<img src=x onerror=alert(1)>';
  const app = await render(d);
  const titles = app.find('mc-card-title').map((e) => e.textContent);
  eq(titles, ['#dk', 'No scope', '#dk-nj', '#dk-<img src=x onerror=alert(1)>']);
  assert.strictEqual(app.all().filter((e) => e.tagName === 'IMG').length, 0);
  const order = app.find('mc-body')[0].children.map((c) => c.className.split(' ')[0]);
  eq(order, ['mc-cards', 'mc-pick', 'mc-tip', 'mc-h3', 'mc-others', 'mc-foot']);
  const foot = app.find('mc-foot')[0].textContent;
  for (const t of ['One dot is one repeater we saw pass it on; there may be more.', 'Scopes far from our observers look smaller than they are.',
    'the mesh is not silent for that long in any one place', 'Measured 23–29 December.', 'Typically is the median',
    'Channel messages in #wardriving are left out of the message counts, so a scope used mostly by wardriving can be missing from the list.']) assert.ok(foot.includes(t), t);
  // The "how" paragraph holds it, after the threshold.
  const how = app.find('mc-foot')[0].children[1].textContent;
  assert.ok(how.indexOf('#wardriving') > how.indexOf('readable messages in the period'), how);
  assert.strictEqual(app.find('mc-more')[0].href, '#/analytics?tab=airtime');
  assert.strictEqual(app.find('mc-card-line')[0].textContent, 'typically 123 repeaters (middle half 23–184), from 2,923 messages');
  assert.strictEqual(app.find('mc-tip-main')[0].children.filter((c) => c.tagName === 'BDI').length, 2);
  const header = app.find('tools-header')[0];
  eq(header.children.map((c) => [c.tagName, c.className]), [['H2', ''], ['P', 'help-text']]);
  assert.ok(app.children[0].classList.contains('tools-landing'));
});

test('periodText: the days the answer holds', () => {
  eq(MC.periodText({ groups: { days: [{ date: '2026-12-23' }, { date: '2026-12-29' }] } }), 'Measured 23–29 December.');
  eq(MC.periodText({ groups: { days: [{ date: '2026-11-28' }, { date: '2026-12-02' }] } }), 'Measured 28 November–2 December.');
  eq(MC.periodText({ groups: { days: [{ date: '2026-12-29' }] } }), 'Measured on 29 December.');
  eq(MC.periodText({ groups: { days: [] } }), 'Measured over the packets the server holds now.');
});

// ---- 7. the address ----
test('address: send and scope, defaults left out', () => {
  eq(MC.parseView(MC.hashParams('#/tools/message-cost?send=advert&scope=%23dk-nj')), { send: 'advert', scope: '#dk-nj' });
  eq(MC.parseView(MC.hashParams('#/tools/message-cost?send=bogus')), { send: 'channel', scope: '' });
  eq(MC.viewHash({ send: 'channel', scope: '' }), '#/tools/message-cost');
  eq(MC.viewHash({ send: 'channel', scope: '#dk-nj' }), '#/tools/message-cost?scope=%23dk-nj');
  eq(MC.viewHash({ send: 'fetch', scope: '#dk-nj' }), '#/tools/message-cost?send=fetch');
});

test('init: one request; buttons and the scope picker redraw and keep the address', async () => {
  const calls = [];
  replaced.length = 0;
  ctx.location.hash = '#/tools/message-cost?scope=%23nowhere';
  const app = new El('div');
  await MC.init(app, { fetchJSON: (p, o) => { calls.push([p, o.ttl]); return Promise.resolve(answer()); } });
  eq(calls, [['/analytics/relay-airtime-share', 60000]]);
  // A scope the answer does not hold leaves the address.
  eq(replaced, ['#/tools/message-cost']);
  const btn = (k) => app.all().filter((e) => e.tagName === 'BUTTON' && e.dataset.send === k)[0];
  eq(['channel', 'advert', 'fetch'].map((k) => btn(k).getAttribute('aria-pressed')), ['true', 'false', 'false']);
  btn('fetch').click();
  eq(replaced.pop(), '#/tools/message-cost?send=fetch');
  eq(btn('fetch').getAttribute('aria-pressed'), 'true');
  eq(app.find('mc-card').map((c) => c.dataset.card), ['flood', 'direct']);
  eq(app.all().filter((e) => e.tagName === 'SVG').map((e) => e.getAttribute('class')), ['mc-dots', 'mc-dots mc-dots-estimate'], 'the estimate is drawn as one');
  btn('channel').click();
  const sel = app.all().filter((e) => e.tagName === 'SELECT')[0];
  sel.value = '#dk-nj';
  sel.fire('change');
  eq(replaced.pop(), '#/tools/message-cost?scope=%23dk-nj');
  eq(app.find('mc-card').map((c) => c.dataset.card).pop(), '#dk-nj');
  eq(calls.length, 1, 'no second request');
  MC.destroy();
});

test('init: a failed request says so; the groups off say why', async () => {
  const app = new El('div');
  await MC.init(app, { fetchJSON: () => Promise.reject(new Error('x')), hash: '' });
  eq(app.find('mc-error')[0].textContent, 'The figures could not be loaded.');
  const off = await render({ rows: [] });
  assert.ok(off.find('mc-message')[0].textContent.includes('analytics.airtimeGroups is switched off'));
  const old = await render({ groups: { keys: [] } });
  eq(old.find('mc-message')[0].textContent, 'This server does not count what a message costs yet.');
});

// ---- 8. the Airtime tab ----
test('the Airtime tab keeps one sentence with a link to the page', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public', 'analytics-airtime-groups.js'), 'utf8');
  assert.ok(src.includes("cl.href = '#/tools/message-cost'"));
  assert.strictEqual(typeof AG.words, 'function');
  const title = fs.readFileSync(path.join(__dirname, 'public', 'page-title.js'), 'utf8');
  assert.ok(title.includes("'message-cost-tool': 'What does a message cost?'"));
  const app = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');
  assert.ok(/routeParam === 'message-cost'\) \{\s*basePage = 'message-cost-tool';/.test(app));
  assert.ok(app.includes('href="#/tools/message-cost" class="tools-card"'));
});


// ---- 9. the region ----
const sc = (name, reps, messages) => ({ name, messages: messages || 100, repeaters: q(1, reps, reps + 1) });
const picked = (p) => [p.wide && p.wide.name, p.region ? p.region.name : null, p.local && p.local.name];

test('region: the scope nearest the geometric middle of the widest and the local one, not the busiest', () => {
  // The review's mesh: the busiest region (12 repeaters, most messages)
  // looks like the local scope (9); the middle of 138 and 9 is 35.
  eq(picked(MC.pickScopes([
    sc('#c', 138, 3000), sc('#c-busy', 12, 900), sc('#c-town', 9, 400), sc('#c-mid1', 21, 120), sc('#c-mid2', 31, 80), sc('#c-big', 80, 300),
  ])), ['#c', '#c-mid2', '#c-town']);
  // In ratios, not differences: 40 is as near 20 as 10 is; ties go to more
  // messages, then the name.
  eq(picked(MC.pickScopes([sc('#w', 100), sc('#w-l', 4), sc('#w-a', 10, 50), sc('#w-b', 40, 80)])), ['#w', '#w-b', '#w-l']);
  eq(picked(MC.pickScopes([sc('#w', 100), sc('#w-l', 4), sc('#w-a', 10, 80), sc('#w-b', 40, 50)])), ['#w', '#w-a', '#w-l']);
  eq(picked(MC.pickScopes([sc('#w', 100), sc('#w-l', 4), sc('#w-b', 40, 80), sc('#w-a', 10, 80)])), ['#w', '#w-a', '#w-l']);
});

test('region: none unless it lies clearly between (1.5 times the local one, two thirds of the widest)', () => {
  // 12 is under 1.5 x 9; 95 over two thirds of 138.
  eq(picked(MC.pickScopes([sc('#c', 138), sc('#c-busy', 12, 900), sc('#c-town', 9), sc('#c-wide2', 95, 900)])), ['#c', null, '#c-town']);
  // Limits included: 13.5 is not a median, 15 = 10 x 1.5 and 20 = 30 / 1.5 are.
  eq(picked(MC.pickScopes([sc('#c', 30), sc('#c-l', 10), sc('#c-r', 15)])), ['#c', '#c-r', '#c-l']);
  eq(picked(MC.pickScopes([sc('#c', 30), sc('#c-l', 10), sc('#c-r', 20)])), ['#c', '#c-r', '#c-l']);
  eq(picked(MC.pickScopes([sc('#c', 30), sc('#c-l', 10), sc('#c-r', 21)])), ['#c', null, '#c-l']);
  // Close together: nothing between 10 and 14.
  eq(picked(MC.pickScopes([sc('#c', 14), sc('#c-l', 10), sc('#c-r', 12)])), ['#c', null, '#c-l']);
  // A local scope whose messages typically pass no repeater counts as one.
  eq(picked(MC.pickScopes([sc('#c', 30), sc('#c-l', 0), sc('#c-r', 5)])), ['#c', '#c-r', '#c-l']);
  eq(picked(MC.pickScopes([sc('#c', 30), sc('#c-l', 0), sc('#c-r', 1)])), ['#c', null, '#c-l']);
  // No region: three cards, the summary still compares the widest and the local one.
  const m = MC.model(answer({ scopes: [
    Object.assign({ kind: 'named', name: '#c' }, cost(900, [100, 138, 160], 102)),
    Object.assign({ kind: 'none' }, cost(600, [40, 61, 70], 48)),
    Object.assign({ kind: 'named', name: '#c-busy' }, cost(800, [8, 12, 15], 9.9)),
    Object.assign({ kind: 'named', name: '#c-town' }, cost(300, [7, 9, 11], 8.4)),
  ] }), view());
  eq(m.cards.map((c) => [c.key, c.role]), [['#c', 'the widest scope here'], ['none', 'as far as repeaters allow'], ['#c-town', 'a local area']]);
  eq(summary(m), 'One message to #c costs as much airtime as about 12 to #c-town.');
});

// ---- 10. the period and the days chart without stray days ----
const H = 3600 * S;
const day = (date, hours, partial, apart) => ({ date, partial: !!partial, total: hours * H, scores: [0, 0, 0, 0, hours * H, 0, 0, 0, 0], apart: !!apart });
// Seven days the server holds, and a few packets with old times on three
// days before them, which the server marks apart (agApartDays; the rule's
// own cases are TestAirtimeHours1977_ApartRule in cmd/server).
const strayDays = () => [
  day('2026-11-30', 0.01, false, true), day('2026-12-01', 0.02, false, true), day('2026-12-12', 0.005, false, true),
  day('2026-12-24', 0.6, true), day('2026-12-25', 20), day('2026-12-26', 21), day('2026-12-27', 0), day('2026-12-28', 19), day('2026-12-29', 22), day('2026-12-30', 9, true),
];

test('days: the days the server marks apart are left out; the page has no rule of its own', () => {
  const r = AG.daysShown(strayDays());
  eq(r.days.map((d) => d.date), ['2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27', '2026-12-28', '2026-12-29', '2026-12-30'], 'a part day and a day without airtime the server keeps stay');
  eq(r.apart, 3);
  // An answer without the marks (before #1977 part 3) shows every day.
  const old = strayDays().map((d) => { const o = Object.assign({}, d); delete o.apart; return o; });
  eq([AG.daysShown(old).days.length, AG.daysShown(old).apart], [10, 0]);
  eq(AG.daysShown(null), { days: [], apart: 0, ahead: 0 });
  const src = fs.readFileSync(path.join(__dirname, 'public', 'analytics-airtime-groups.js'), 'utf8');
  const fn = src.slice(src.indexOf('function daysShown('), src.indexOf('\n  }\n', src.indexOf('function daysShown(')));
  assert.ok(!/Date\.parse|total|APART_PCT/.test(fn), 'daysShown reads the marks, it does not decide: ' + fn);
});

test('days: the period and the days chart use the same rule', () => {
  const d = { total_count: 10, total_score: 10, groups: Object.assign({}, answer().groups, { state: 'ok', totalScore: 1, coveredHours: 160, keys: ['fetch_often', 'fetch', 'adverts_beyond', 'adverts', 'readable', 'wardriving', 'unknown', 'paths', 'other'], totals: [0, 0, 0, 0, 1, 0, 0, 0, 0], days: strayDays(), daysLeftOut: 0, apartPct: 1 }) };
  eq(MC.periodText(d), 'Measured 24–30 December.');
  const m = AG.model(d, Date.UTC(2026, 11, 30, 12));
  eq(m.days.map((x) => x.date), AG.daysShown(d.groups.days).days.map((x) => x.date));
  eq(m.notes.apart, '3 days apart from the others, with under 1% of the busiest day\'s airtime, are not shown; their airtime is in the figures above.');
  d.groups.days = strayDays().slice(2);
  eq(AG.model(d, Date.UTC(2026, 11, 30, 12)).notes.apart, '1 day apart from the others, with under 1% of the busiest day\'s airtime, is not shown; its airtime is in the figures above.');
  d.groups.days = strayDays().slice(3);
  assert.strictEqual(AG.model(d, Date.UTC(2026, 11, 30, 12)).notes.apart, undefined);
  const src = fs.readFileSync(path.join(__dirname, 'public', 'message-cost.js'), 'utf8');
  assert.ok(/AnalyticsAirtimeGroups\.daysShown\(/.test(src), 'the period reads the shared rule');
});

// #1992 review F4: a day after today by the server's clock is apart and
// ahead: not in the chart or the period, and the note says why.
test('days: a day ahead of the server\'s clock is left out of the chart and the period, with its own words', () => {
  const ahead = (date) => Object.assign(day(date, 0.5), { apart: true, ahead: true });
  const days = strayDays().concat([ahead('2026-12-31'), ahead('2027-02-08')]);
  const r = AG.daysShown(days);
  eq([r.days.length, r.apart, r.ahead], [7, 3, 2]);
  const d = { total_count: 10, total_score: 10, groups: Object.assign({}, answer().groups, { state: 'ok', totalScore: 1, coveredHours: 160, keys: ['fetch_often', 'fetch', 'adverts_beyond', 'adverts', 'readable', 'wardriving', 'unknown', 'paths', 'other'], totals: [0, 0, 0, 0, 1, 0, 0, 0, 0], days, daysLeftOut: 0, apartPct: 1 }) };
  eq(MC.periodText(d), 'Measured 24–30 December.', 'the period ends at today');
  const m = AG.model(d, Date.UTC(2026, 11, 30, 12));
  eq(m.days.map((x) => x.date).slice(-1), ['2026-12-30']);
  eq(m.notes.apart, '3 days apart from the others, with under 1% of the busiest day\'s airtime, are not shown; their airtime is in the figures above. ' +
    '2 days after today by the server\'s clock, from observers whose clock is ahead, are not shown; their airtime is in the figures above.');
  d.groups.days = strayDays().slice(3).concat([ahead('2026-12-31')]);
  eq(AG.model(d, Date.UTC(2026, 11, 30, 12)).notes.apart, '1 day after today by the server\'s clock, from observers whose clock is ahead, is not shown; its airtime is in the figures above.');
  // ahead without apart is not a mark the server sends: the day shows.
  d.groups.days = strayDays().slice(3).concat([Object.assign(day('2026-12-31', 1), { ahead: true })]);
  eq(AG.daysShown(d.groups.days).days.length, 8);
});

test('days: the note on days apart sits under the legend, after the left-out note (#1975 P5)', () => {
  const d = { total_count: 10, total_score: 10, groups: Object.assign({}, answer().groups, { state: 'ok', totalScore: 1, coveredHours: 160, keys: ['fetch_often', 'fetch', 'adverts_beyond', 'adverts', 'readable', 'wardriving', 'unknown', 'paths', 'other'], totals: [0, 0, 0, 0, 1, 0, 0, 0, 0], days: strayDays(), daysLeftOut: 2, apartPct: 1 }) };
  const body = doc.createElement('div');
  doc.body.appendChild(body);
  assert.ok(AG.draw(body, d, { span: 'Time span: all data.', requestsLink: true, ui: ctx.AnalyticsAirtime.ui, now: Date.UTC(2026, 11, 30, 12) }));
  const box = body.find('air-g-days')[0];
  const order = box.children.map(c => c.className.split(' ').find(k => /^air-g-|^air-an-h5$/.test(k)));
  eq(order, ['air-an-h5', 'air-g-chart', 'air-g-legend', 'air-g-left-out', 'air-g-apart', 'air-g-sr']);
});

// ---- 11. the PR#1991 review ----
const named = (name, messages, reps, secs) => Object.assign({ kind: 'named', name }, cost(messages, reps, secs));
const exact = (messages, reps, ns) => ({ messages, repeaters: q(...reps), airtimeNs: q(ns, ns, ns) });

// F1: a median of no repeater is said as such, never a ratio against it.
test('F1: a scope whose messages pass no repeater we saw: said so, no ratio', async () => {
  const d = answer({ scopes: [named('#w', 120, [100, 120, 140], 90), Object.assign({ kind: 'named', name: '#w-far' }, exact(60, [0, 0, 0], 0))] });
  const m = MC.model(d, view());
  eq(m.cards.map((c) => c.key), ['#w', '#w-far']);
  const far = m.cards[1];
  eq([far.secondsText, far.repeaters, far.dots], ['0 s', 0, 0]);
  eq(summary(m), 'Our observers saw no repeater pass on a typical message to #w-far, so it is not compared with #w.');
  assert.ok(!/about|as much/.test(summary(m)), summary(m));
  const app = await render(d);
  eq(app.find('mc-card-line')[1].textContent, 'our observers saw no repeater pass it on, from 60 messages');
  eq(app.find('mc-card')[1].find('mc-dots').length, 0, 'no dots for no repeater');
  // The picture is not calculated for no repeater.
  eq(m.picture.rows.map((r) => r.scope), ['#w']);
  // Picked: Other scopes at no repeater, the same sentence.
  const o = MC.model(answer({ scopes: [named('#w', 120, [100, 120, 140], 90), named('#w-a', 60, [5, 9, 9], 8), Object.assign({ kind: 'other' }, exact(70, [0, 0, 0], 0))] }), view('channel', 'other'));
  eq(summary(o), 'Our observers saw no repeater pass on a typical message to Other scopes, so it is not compared with #w.');
});

// F2: the dearer scope is named first, whichever it is.
test('F2: the comparison is right both ways, with Other scopes too', () => {
  const both = (scopes, scope) => summary(MC.model(answer({ scopes }), view('channel', scope)));
  // Other scopes dearer than the widest.
  eq(both([named('#a', 100, [20, 30, 40], 30), named('#a-b', 80, [5, 9, 9], 9), Object.assign({ kind: 'other' }, cost(90, [40, 50, 60], 100))], 'other'),
    'One message to Other scopes costs as much airtime as about three to #a.');
  // A picked scope with fewer repeaters but more airtime than the widest.
  eq(both([named('#big', 100, [90, 100, 110], 10), named('#big-x', 80, [40, 50, 60], 40)], '#big-x'),
    'One message to #big-x costs as much airtime as about four to #big.');
  // Close either way: about as much (a ratio of 0.8 and of 1.25).
  eq(both([named('#a', 100, [20, 30, 40], 8), named('#a-b', 80, [5, 9, 9], 10)], '#a-b'), 'One message to #a costs about as much airtime as one to #a-b.');
  eq(both([named('#a', 100, [20, 30, 40], 10), named('#a-b', 80, [5, 9, 9], 8)], '#a-b'), 'One message to #a costs about as much airtime as one to #a-b.');
  // The limit: 1.5 either way is a ratio.
  eq(both([named('#a', 100, [20, 30, 40], 10), named('#a-b', 80, [5, 9, 9], 15)], '#a-b'), 'One message to #a-b costs about one and a half times the airtime of one to #a.');
  eq(both([named('#a', 100, [20, 30, 40], 15), named('#a-b', 80, [5, 9, 9], 10)], '#a-b'), 'One message to #a costs about one and a half times the airtime of one to #a-b.');
});

// F4: only scopes the server does not list.
test('F4: only Other scopes, or No scope and Other scopes: shown, and the words are true', () => {
  let m = MC.model(answer({ scopes: [Object.assign({ kind: 'other' }, cost(420, [3, 5, 8], 3))] }), view());
  eq(m.cards.map((c) => [c.key, c.role]), [['other', 'scopes this server does not list']]);
  eq(m.missing, 'No scope this server lists had 50 readable messages or more in the period; 420 went to scopes it does not list, shown as Other scopes.');
  m = MC.model(answer({ scopes: [Object.assign({ kind: 'none' }, cost(600, [40, 61, 70], 48)), Object.assign({ kind: 'other' }, cost(90, [3, 5, 8], 3))] }), view());
  eq(m.cards.map((c) => c.key), ['none', 'other'], 'Other scopes can be reached');
  eq(m.chosen, 'other');
  m = MC.model(answer({ scopes: [Object.assign({ kind: 'none' }, cost(600, [40, 61, 70], 48))] }), view());
  eq(m.missing, 'No scope listed by this server had 50 readable messages or more in the period, so there is nothing to compare with.');
  m = MC.model(answer({ scopes: [] }), view());
  eq(m.missing, 'Too few readable channel messages to tell: a scope is shown from 50 messages in the period.');
});

// F5: a median in a top bucket is "or more", and a ratio against it a
// lower bound.
test('F5: the top buckets are said with "or more"', async () => {
  const caps = { repeatersCap: 255, airtimeCapNs: 358 * S };
  const top = Object.assign({ kind: 'named', name: '#dk' }, { messages: 900, repeaters: q(200, 255, 255), airtimeNs: q(300 * S, 358 * S, 358 * S) });
  const d = answer(Object.assign({ scopes: [top, named('#dk-town', 300, [7, 9, 11], 9)] }, caps));
  const m = MC.model(d, view());
  eq(m.cards[0].secondsText, '358 s or more');
  eq(summary(m), 'One message to #dk costs at least as much airtime as 39 to #dk-town.');
  const app = await render(d);
  eq(app.find('mc-card-line')[0].textContent, 'typically 255 or more repeaters (middle half 200–255 or more), from 900 messages');
  // Both in the top bucket: not told apart.
  const two = MC.model(answer(Object.assign({ scopes: [top, Object.assign({}, top, { name: '#dk-x', messages: 100 })] }, caps)), view());
  eq(summary(two), 'Messages to #dk and to #dk-x both typically cost 358 s or more, so these figures cannot tell them apart.');
  // An older answer without caps: no "or more".
  eq(MC.model(answer({ scopes: [top, named('#dk-town', 300, [7, 9, 11], 9)] }), view()).cards[0].secondsText, '358 s');
});

// F8: the costs cover every packet the server holds; the days listed are
// its newest.
test('F8: the period says when older days are left out', () => {
  const days = [];
  for (let i = 1; i <= 31; i++) days.push(day('2026-12-' + String(i).padStart(2, '0'), 10));
  eq(MC.periodText({ groups: { days, daysLeftOut: 4 } }), 'Measured over every packet the server holds: 1–31 December, and 4 older days with packets.');
  eq(MC.periodText({ groups: { days, daysLeftOut: 1 } }), 'Measured over every packet the server holds: 1–31 December, and 1 older day with packets.');
  eq(MC.periodText({ groups: { days, daysLeftOut: 0 } }), 'Measured 1–31 December.');
});

// F9: a scope "under" the widest starts with its name and a hyphen.
test('F9: a name that shares the start without a hyphen is not under the widest', () => {
  // #dkx-a passes the fewest repeaters but is not under #dk: the local one
  // comes from #dk's own scopes.
  eq(picked(MC.pickScopes([sc('#dk', 120), sc('#dkx-a', 2), sc('#dk-b', 9), sc('#dk-c', 30)])), ['#dk', '#dk-c', '#dk-b']);
  // Without a scope under #dk every other scope is the pool.
  eq(picked(MC.pickScopes([sc('#dk', 120), sc('#dkx-a', 2), sc('#dkz', 30)])), ['#dk', '#dkz', '#dkx-a']);
});

// ---- 12. the PR#1991 re-review ----
const CAPS = { repeatersCap: 255, airtimeCapNs: 358 * S };
const topCost = (messages, ns) => ({ messages, repeaters: q(200, 255, 255), airtimeNs: q(ns, ns, ns) });
const sayCaps = (scopes, scope) => summary(MC.model(answer(Object.assign({ scopes }, CAPS)), view('channel', scope)));

// N2: one side at the airtime cap and the ratio under 1.5 is never "about
// as much": the capped side costs at least as much as the other.
test('N2: a side at the airtime cap with a ratio under 1.5 says "at least as much as"', () => {
  const dk = Object.assign({ kind: 'named', name: '#dk' }, topCost(900, 358 * S));
  eq(sayCaps([dk, named('#dk-x', 300, [7, 9, 11], 300)], '#dk-x'), 'One message to #dk costs at least as much airtime as one to #dk-x.');
  const small = Object.assign({ kind: 'named', name: '#dk' }, cost(900, [20, 30, 40], 300));
  const big = Object.assign({ kind: 'named', name: '#dk-x' }, topCost(300, 358 * S));
  eq(sayCaps([small, big], '#dk-x'), 'One message to #dk-x costs at least as much airtime as one to #dk.');
  // Neither capped: about as much, as before.
  eq(sayCaps([named('#a', 100, [20, 30, 40], 300), named('#a-b', 80, [5, 9, 9], 310)], '#a-b'), 'One message to #a costs about as much airtime as one to #a-b.');
});

// N4: 1.5 times is not "about two" beside "about as much" at 1.49, and a
// lower bound under two times is never "as much as 1 to".
test('N4: 1.5 times reads as one and a half; a lower bound under two is not "1 to"', () => {
  const at = (secs) => sayCaps([named('#a', 100, [20, 30, 40], 10), named('#a-b', 80, [5, 9, 9], secs)], '#a-b');
  eq(at(14.9), 'One message to #a costs about as much airtime as one to #a-b.');
  eq(at(15), 'One message to #a-b costs about one and a half times the airtime of one to #a.');
  eq(at(17), 'One message to #a-b costs about one and a half times the airtime of one to #a.');
  // Nearer two than one and a half: about two.
  eq(at(17.5), 'One message to #a-b costs as much airtime as about two to #a.');
  eq(at(19), 'One message to #a-b costs as much airtime as about two to #a.');
  eq(at(20), 'One message to #a-b costs as much airtime as about two to #a.');
  const dk = Object.assign({ kind: 'named', name: '#dk' }, topCost(900, 358 * S));
  eq(sayCaps([dk, named('#dk-x', 300, [7, 9, 11], 200)], '#dk-x'), 'One message to #dk costs at least one and a half times the airtime of one to #dk-x.');
  eq(sayCaps([dk, named('#dk-x', 300, [7, 9, 11], 100)], '#dk-x'), 'One message to #dk costs at least as much airtime as 3 to #dk-x.');
});

// N3: the upper quartile at the repeaters' cap is "or more" too, whatever
// the median.
test('N3: the upper quartile at the repeaters\' cap says "or more"', async () => {
  const sc = Object.assign({ kind: 'named', name: '#dk' }, { messages: 900, repeaters: q(100, 200, 255), airtimeNs: q(1 * S, 2 * S, 3 * S) });
  const d = answer(Object.assign({ scopes: [sc, named('#dk-x', 300, [7, 9, 11], 9)] }, CAPS));
  eq((await render(d)).find('mc-card-line')[0].textContent, 'typically 200 repeaters (middle half 100–255 or more), from 900 messages');
  // An older answer without caps: no "or more".
  const old = answer({ scopes: [sc, named('#dk-x', 300, [7, 9, 11], 9)] });
  eq((await render(old)).find('mc-card-line')[0].textContent, 'typically 200 repeaters (middle half 100–255), from 900 messages');
});

// The Fetch data card counts requests and answers, not messages.
test('Fetch data: the card counts requests and answers', async () => {
  const d = answer({ fetchFlood: cost(661, [30, 50, 70], 35) });
  eq((await render(d, '#/tools/message-cost?send=fetch')).find('mc-card-line')[0].textContent, 'typically 50 repeaters (middle half 30–70), from 661 requests and answers');
  const none = answer({ fetchFlood: Object.assign(cost(661, [0, 0, 0], 0), {}) });
  eq((await render(none, '#/tools/message-cost?send=fetch')).find('mc-card-line')[0].textContent, 'our observers saw no repeater pass it on, from 661 requests and answers');
  // A channel message card still says messages.
  eq((await render(d)).find('mc-card-line')[0].textContent.endsWith('messages'), true);
});

// #2081 point 3: the words agree with the two numbers above them. For every
// ratio from 1.0 to 60 the factor the summary says is within half a unit of
// the ratio of the medians, and within one of the ratio of the two seconds
// the cards show. The walk of v0.2.15 saw 102 s and 8.4 s (12.1 times)
// read as "about ten".
test('#2081: the summary\'s factor agrees with the cards for ratios 1.0 to 60', () => {
  const WORD = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
  const said = (text) => {
    if (/costs about as much airtime as one to/.test(text)) return 1;
    if (/costs about one and a half times the airtime of one to/.test(text)) return 1.5;
    const m = /costs as much airtime as about ([a-z]+|[\d,]+) to/.exec(text);
    assert.ok(m, 'no factor in: ' + text);
    return WORD[m[1]] != null ? WORD[m[1]] : Number(m[1].replace(/,/g, ''));
  };
  const shown = (card) => Number(/^([\d.,]+) s$/.exec(card.secondsText)[1].replace(/,/g, ''));
  const check = (wideSecs, localSecs) => {
    const m = MC.model(answer({ scopes: [named('#a', 100, [20, 30, 40], wideSecs), named('#a-b', 80, [5, 9, 9], localSecs)] }), view('channel', '#a-b'));
    const text = summary(m);
    const r = wideSecs / localSecs;
    const n = said(text);
    const cards = { wide: m.cards.find((c) => c.key === '#a'), local: m.cards.find((c) => c.key === '#a-b') };
    const onCards = shown(cards.wide) / shown(cards.local);
    assert.ok(Math.abs(n - r) <= 0.5 + 1e-9, `ratio ${r.toFixed(3)}: "${text}" says ${n}`);
    assert.ok(Math.abs(n - onCards) <= 1, `cards ${cards.wide.secondsText} and ${cards.local.secondsText} (${onCards.toFixed(2)} times): "${text}" says ${n}`);
  };
  for (let t = 100; t <= 6000; t += 5) check(t / 10, 10); // 1.0 to 60 times, in steps of 0.05
  check(101.5, 8.4); // the walk's #dk and #dk-horsens
  eq(summary(MC.model(answer({ scopes: [named('#dk', 4372, [29, 137, 186], 101.5), named('#dk-horsens', 548, [7, 9, 11], 8.4)] }), view('channel', '#dk-horsens'))),
    'One message to #dk costs as much airtime as about 12 to #dk-horsens.');
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); await flush(); passed++; console.log('  ✓ ' + name); } catch (e) { failed++; console.log('  ✗ ' + name + '\n    ' + (e && e.stack || e)); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
