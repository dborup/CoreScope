#!/usr/bin/env node
/* #1805 — Analytics › Airtime: unit tests for the pure model of
 * public/analytics-airtime.js, with the real observer-airtime.js,
 * busiest-repeaters.js, url-state.js, node-requests.js and
 * analytics-requests.js loaded into the same vm context (no copies).
 *
 * Covers:
 *   1. What: the groups of /api/analytics/relay-airtime-share rows; the
 *      groups' sums equal the rows' sums; unknown types, zero-hop and
 *      legacy adverts land in Other; airtime per packet is
 *      score / count / 1e9 seconds, a dash for a zero or missing count or
 *      score, never NaN; the channel message sentence; empty answers;
 *   2. Who: the ten busiest of each Requests table through the Requests
 *      tab's own buildModel, names only where the answer names them, a
 *      node hidden by its name as text, no names for a partly counted
 *      period; the 404/503 lines;
 *   3. Where: the ten repeaters with the most seen airtime by busiest hour
 *      through busiest-repeaters.js, observer repeaters left out and
 *      counted, "≥" and the flag at the limit, rows without an estimate
 *      left out;
 *   4. the source: DOM by createElement/textContent, no innerHTML, no
 *      hardcoded colour, no second airtime formula, the shared helpers
 *      called rather than copied, neutral wording;
 *   5. render(): one request per source, a failing part leaves the other
 *      two standing, a retry asks again, request statistics switched off
 *      make no request, and a superseded render drops its answers.
 *
 * Usage: node test-1805-airtime-tab.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }
function eq(a, b, m) { const x = JSON.stringify(a), y = JSON.stringify(b); assert.ok(x === y, (m ? m + ': ' : '') + x + ' !== ' + y); }

// ---- a minimal DOM, enough for render() ----
class Node {
  constructor(tag) { this.tagName = tag ? tag.toUpperCase() : null; this.children = []; this.parentNode = null; this.attrs = {}; this.dataset = {}; this._text = ''; this.className = ''; this.listeners = {}; this.style = {}; this.hidden = false; }
  appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; }
  removeChild(c) { this.children = this.children.filter(x => x !== c); c.parentNode = null; return c; }
  set textContent(v) { this.children.forEach(c => { c.parentNode = null; }); this.children = []; this._text = String(v); }
  get textContent() { return this.tagName ? this._text + this.children.map(c => c.textContent).join('') : this._text; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  addEventListener(t, f) { (this.listeners[t] = this.listeners[t] || []).push(f); }
  click() { (this.listeners.click || []).forEach(f => f({ preventDefault() {} })); }
  get isConnected() { let n = this; while (n.parentNode) n = n.parentNode; return n === doc.body; }
  all() { return this.children.reduce((a, c) => a.concat([c], c.tagName ? c.all() : []), []); }
  byClass(cls) { return this.all().filter(n => n.tagName && (' ' + n.className + ' ').includes(' ' + cls + ' ')); }
  get classList() { const self = this; return { add(c) { self.className = (self.className + ' ' + c).trim(); }, contains(c) { return (' ' + self.className + ' ').includes(' ' + c + ' '); } }; }
}
const doc = {
  body: new Node('body'),
  createElement: t => new Node(t),
  createTextNode: t => { const n = new Node(null); n._text = String(t); return n; },
};

const ctx = { console, Math, JSON, Object, Array, String, Number, Set, Map, Promise, isFinite, isNaN, Intl, URLSearchParams, location: { hash: '' }, document: doc };
ctx.window = ctx;
vm.createContext(ctx);
for (const f of ['share-words.js', 'observer-airtime.js', 'busiest-repeaters.js', 'url-state.js', 'node-requests.js', 'analytics-requests.js', 'analytics-airtime.js']) {
  const p = path.join(__dirname, 'public', f);
  vm.runInContext(fs.readFileSync(p, 'utf8'), ctx, { filename: p });
}
const AA = ctx.AnalyticsAirtime;
const SRC = fs.readFileSync(path.join(__dirname, 'public', 'analytics-airtime.js'), 'utf8');

// A real-shaped /api/analytics/relay-airtime-share answer: every field the
// server sends (relay_airtime_share.go), all four ADVERT route classes, a
// payload type the client does not know, and a type seen but never relayed.
const SHARE = {
  rows: [
    { payload_type: 'GRP_TXT', type: 5, route_class: null, count: 16400, count_pct: 5.8, score: 803600000000000, airtime_pct: 27.7 },
    { payload_type: 'REQ', type: 0, route_class: null, count: 120000, count_pct: 42.44, score: 450000000000000, airtime_pct: 15.5 },
    { payload_type: 'ADVERT (flood)', type: 4, route_class: 'flood', count: 9500, count_pct: 3.36, score: 560000000000000, airtime_pct: 19.3 },
    { payload_type: 'TXT_MSG', type: 2, route_class: null, count: 27700, count_pct: 9.8, score: 432000000000000, airtime_pct: 14.9 },
    { payload_type: 'PATH', type: 8, route_class: null, count: 14100, count_pct: 5.0, score: 342000000000000, airtime_pct: 11.8 },
    { payload_type: 'RESPONSE', type: 1, route_class: null, count: 50000, count_pct: 17.68, score: 260000000000000, airtime_pct: 8.97 },
    { payload_type: 'ADVERT (mixed)', type: 4, route_class: 'mixed', count: 400, count_pct: 0.14, score: 17000000000000, airtime_pct: 0.59 },
    { payload_type: 'ANON_REQ', type: 7, route_class: null, count: 1100, count_pct: 0.39, score: 20000000000000, airtime_pct: 0.69 },
    { payload_type: 'GRP_DATA', type: 6, route_class: null, count: 30, count_pct: 0.01, score: 600000000000, airtime_pct: 0.02 },
    { payload_type: 'ADVERT (zero-hop)', type: 4, route_class: 'zero_hop', count: 3000, count_pct: 1.06, score: 9000000000000, airtime_pct: 0.31 },
    { payload_type: 'ADVERT', type: 4, route_class: 'legacy', count: 10, count_pct: 0.0035, score: 100000000000, airtime_pct: 0.0035 },
    { payload_type: 'TRACE', type: 9, route_class: null, count: 500, count_pct: 0.18, score: 4000000000000, airtime_pct: 0.14 },
    { payload_type: 'UNK', type: 13, route_class: null, count: 4, count_pct: 0.0014, score: 0, airtime_pct: 0 },
    { payload_type: 'ACK', type: 3, route_class: null, count: 40000, count_pct: 14.14, score: 0, airtime_pct: 0 },
  ],
  total_count: 282744,
  total_score: 2898300000000000,
  preset: { freq_hz: 869617981, bw_khz: 62.5, sf: 8, cr: 5, preamble: 16 },
  window: '7d',
  cached: false,
};

const K = (b, fill) => b + fill.repeat(31);
const REQ = {
  windowDays: 7, coverageHours: 168, incomplete: false, rowLimit: 50,
  senders: { total: 60, rows: [
    { prefix: 'ab', requests: 1400, requestsPerDay: 200, floodShare: 0.25, airtimeMsPerDay: 42000, receivers: 2, ambiguous: true, topReceivers: [] },
    { prefix: 'ef', requests: 1050, requestsPerDay: 150, floodShare: 1, airtimeMsPerDay: 9000, receivers: 3, topReceivers: [],
      name: { pubkey: K('ef', '05'), name: 'Hidden one', knownExit: false, matchedBy: 'login-prefix', receivers: 3, requests: 1050, nameHidden: true } },
    { prefix: 'cd', requests: 2000, requestsPerDay: 285.7, floodShare: 0, receivers: 1, topReceivers: [],
      name: { pubkey: K('cd', '06'), name: 'Named', knownExit: false, matchedBy: 'login-prefix', receivers: 1, requests: 2000 } },
  ].concat(Array.from({ length: 12 }, (_, i) => ({ prefix: (0x30 + i).toString(16), requests: 100 - i, requestsPerDay: (100 - i) / 7, floodShare: 0, airtimeMsPerDay: 10, receivers: 1, topReceivers: [] }))) },
  receivers: { total: 3, rows: [
    { prefix: '11', requests: 1540, requestsPerDay: 220, floodShare: 0.5, airtimeMsPerDay: 90000, senders: 2,
      topSender: { prefix: 'ef', requests: 840 }, nodes: [{ pubkey: K('11', '20'), name: 'Hill', role: 'repeater' }], nodeCount: 1, ambiguous: false },
    { prefix: '13', requests: 350, requestsPerDay: 50, floodShare: 1, senders: 1, nodes: [], nodeCount: 0, ambiguous: false },
  ] },
};

const NODES = [
  { public_key: 'a1'.repeat(32), name: 'Quiet', role: 'repeater', relay_count_1h: 50, relay_count_24h: 900, est_airtime_pct_24h: 0.4, est_airtime_peak_pct: 1.2 },
  { public_key: 'b2'.repeat(32), name: 'Busy', role: 'repeater', relay_count_1h: 5, relay_count_24h: 100, est_airtime_pct_24h: 3.1, est_airtime_peak_pct: 10.04 },
  { public_key: 'c3'.repeat(32), name: 'OldServer', role: 'repeater', relay_count_1h: 99, relay_count_24h: 999 },
  { public_key: 'd4'.repeat(32), name: 'ObsRep', role: 'repeater', relay_count_1h: 9, relay_count_24h: 99, est_airtime_pct_24h: 5, est_airtime_peak_pct: 20 },
  { public_key: 'e5'.repeat(32), name: 'Room', role: 'room', relay_count_1h: 1, relay_count_24h: 10, est_airtime_pct_24h: 0.01, est_airtime_peak_pct: '0.05' },
  { public_key: 'f6'.repeat(32), name: 'Companion', role: 'companion', relay_count_1h: 9, relay_count_24h: 99, est_airtime_pct_24h: 9, est_airtime_peak_pct: 30 },
].concat(Array.from({ length: 12 }, (_, i) => ({ public_key: (10 + i).toString(16).padStart(2, '0').repeat(32), name: 'R' + i, role: 'repeater', relay_count_1h: 1, relay_count_24h: 5, est_airtime_pct_24h: 0.2, est_airtime_peak_pct: 0.5 + i / 100 })));
const OBSERVERS = { observers: [{ id: ('d4'.repeat(32)).toUpperCase(), name: 'ObsRep' }] };

// ---- 1. What ----
test('What: every row lands in exactly one group, and the groups add up to the rows', () => {
  const m = AA.whatModel(SHARE);
  eq(m.state, 'ok');
  const sum = (xs, f) => xs.reduce((a, x) => a + f(x), 0);
  assert.strictEqual(sum(m.groups, g => g.count), sum(SHARE.rows, r => r.count), 'count');
  assert.strictEqual(sum(m.groups, g => g.score), sum(SHARE.rows, r => r.score), 'score');
  assert.ok(Math.abs(sum(m.groups, g => g.airtimePct) - sum(SHARE.rows, r => r.airtime_pct)) < 1e-9, 'airtime %');
  assert.ok(Math.abs(sum(m.groups, g => g.countPct) - sum(SHARE.rows, r => r.count_pct)) < 1e-9, 'packet %');
});

test('What: the groups for people, with their members', () => {
  const m = AA.whatModel(SHARE);
  const by = Object.fromEntries(m.groups.map(g => [g.key, g]));
  eq(by.channel.count, 16430, 'GRP_TXT + GRP_DATA');
  eq(by.requests.count, 171100, 'REQ + RESPONSE + ANON_REQ');
  eq(by.adverts.count, 9900, 'flood + mixed adverts only');
  eq(by.private.count, 27700, 'TXT_MSG');
  eq(by.paths.count, 14100, 'PATH');
  eq(by.other.count, 3000 + 10 + 500 + 4 + 40000, 'zero-hop and legacy adverts, TRACE, an unknown type and ACK');
  eq(by.channel.label, 'Channel messages');
  eq(by.requests.label, 'Requests and answers');
  eq(by.adverts.label, 'Adverts that spread');
  eq(by.private.label, 'Private messages');
  eq(by.paths.label, 'Paths');
  eq(by.other.label, 'Other');
  assert.ok(/GRP_TXT/.test(by.channel.members) && /GRP_DATA/.test(by.channel.members));
  assert.ok(/REQ/.test(by.requests.members) && /ANON_REQ/.test(by.requests.members) && /RESPONSE/.test(by.requests.members));
  assert.ok(/flood/.test(by.adverts.members) && /mixed/.test(by.adverts.members));
  // Other names what landed there in this answer.
  for (const t of ['ADVERT (zero-hop)', 'ADVERT', 'TRACE', 'UNK', 'ACK']) assert.ok(by.other.members.includes(t), 'Other lists ' + t + ': ' + by.other.members);
});

test('What: groups by airtime, most first, Other last', () => {
  const keys = AA.whatModel(SHARE).groups.map(g => g.key);
  eq(keys, ['channel', 'requests', 'adverts', 'private', 'paths', 'other']);
});

test('What: airtime per packet is score / count / 1e9 seconds', () => {
  const by = Object.fromEntries(AA.whatModel(SHARE).groups.map(g => [g.key, g]));
  const expect = (803600000000000 + 600000000000) / 16430 / 1e9;
  assert.ok(Math.abs(by.channel.perPacket - expect) < 1e-9, by.channel.perPacket + ' vs ' + expect);
  eq(by.channel.perPacketText, '49 s');
  eq(AA.perPacketSeconds(2e9, 4), 0.5);
  eq(AA.perPacketSeconds(0, 4), null, 'zero score');
  eq(AA.perPacketSeconds(5, 0), null, 'zero count');
  eq(AA.perPacketSeconds(undefined, 3), null, 'missing score');
  eq(AA.perPacketSeconds('x', 'y'), null, 'not numbers');
  eq(AA.secondsText(null), '—');
  eq(AA.secondsText(0.456), '0.46 s');
  eq(AA.secondsText(3.21), '3.2 s');
  eq(AA.secondsText(49.2), '49 s');
  eq(AA.secondsText(1234.5), '1,235 s');
});

test('What: the channel message sentence carries the measured value', () => {
  const m = AA.whatModel(SHARE);
  eq(m.sentence, 'One channel message costs about 49 s of airtime in all, over every repeater counted for it.');
  const noChannel = AA.whatModel({ rows: SHARE.rows.filter(r => r.type !== 5 && r.type !== 6), total_count: 1, total_score: 1 });
  eq(noChannel.sentence, '', 'no sentence without channel messages');
});

test('What: zero and missing values give a dash, never NaN', () => {
  const m = AA.whatModel({ rows: [
    { payload_type: 'ACK', type: 3, count: 0, score: 0 },
    { payload_type: 'TXT_MSG', type: 2, count: 10, score: 0, airtime_pct: 0, count_pct: 50 },
    { payload_type: 'PATH', type: 8, count: '7', score: '14000000000', airtime_pct: '100', count_pct: null },
    { type: 'nope', count: 2 },
    null,
  ], total_count: 17, total_score: 14000000000 });
  const json = JSON.stringify(m);
  assert.ok(!/NaN|Infinity|undefined/.test(json), json);
  const by = Object.fromEntries(m.groups.map(g => [g.key, g]));
  eq(by.private.perPacketText, '—', 'zero score');
  eq(by.paths.perPacketText, '2.0 s', 'strings from the API are cast');
  eq(by.paths.countText, '0.0%', 'a missing share reads 0');
  assert.ok(by.other, 'a row without a known type lands in Other');
  assert.ok(!m.groups.some(g => g.count === 0 && g.score === 0), 'an empty group is left out');
});

test('What: empty answers', () => {
  eq(AA.whatModel({ rows: [] }).state, 'empty');
  eq(AA.whatModel(null).state, 'empty');
  eq(AA.whatModel({}).state, 'empty');
  eq(AA.whatModel({ rows: [{ type: 5, count: 3, score: 0 }], total_count: 3, total_score: 0 }).state, 'norelay');
});

test('What: the preset and the time span it says', () => {
  const m = AA.whatModel(SHARE);
  eq(m.preset, '869.618 MHz, BW 62.5 kHz, SF 8, CR 4/5');
  eq(AA.whatModel({ rows: [], preset: null }).preset, '');
  eq(AA.whatSpan('Last 7 days'), 'Time span: the time window above, last 7 days.');
  eq(AA.whatSpan(''), 'Time span: every packet the server holds in memory (the time window above is set to All data).');
});

// ---- 2. Who ----
// #1977 fault 1: by airtime, the number of requests still shown. An answer
// without the walk's rows (this one) shows the Requests tab's rows.
test('Who: the ten with the most airtime of each table, through the Requests tab\'s buildModel', () => {
  const m = AA.whoModel(REQ);
  eq(m.senders.rows.length, 10);
  eq(m.senders.rows.map(r => r.prefix).slice(0, 3), ['ab', 'ef', '30'], 'most airtime first');
  eq(m.senders.rows[0].total, '1,400 requests', 'the number still shown');
  eq(m.receivers.rows.length, 2);
  // The same row objects the Requests tab builds.
  const full = ctx.AnalyticsRequests.buildModel(REQ, { table: 'senders', sort: { column: 'airtime', direction: 'desc' } });
  eq(m.senders.rows, full.rows.slice(0, 10));
  eq(m.period, 'the last 7 days');
  eq(m.senders.count, 'The 10 senders with the most airtime, of 60 sender prefixes.');
  eq(m.receivers.count, 'The 2 receivers asked with the most airtime, of 3 receiver prefixes.');
  const all = JSON.parse(JSON.stringify(REQ)); all.receivers.total = 2;
  eq(AA.whoModel(all).receivers.count, '2 receiver prefixes.', 'no "2 of 2"');
});

test('Who: names only where the answer names them; hidden as text; airtime where the answer has it', () => {
  const three = JSON.parse(JSON.stringify(REQ));
  three.senders.rows = three.senders.rows.slice(0, 3);
  three.senders.total = 3;
  const m = AA.whoModel(three);
  const by = Object.fromEntries(m.senders.rows.map(r => [r.prefix, r]));
  eq(by.ab.name, null, 'no name in the answer, none shown');
  eq(by.cd.name.link.name, 'Named');
  eq(by.cd.name.link.href, '#/nodes/' + K('cd', '06'));
  eq(by.ef.name.link.name, 'Hidden one');
  eq(by.ef.name.link.href, null, 'a node hidden by its name has no link');
  eq(by.cd.airtime, '—', 'no airtime in the answer: a dash');
  eq(m.receivers.rows[1].airtime, '—');
  assert.ok(by.ab.shared, 'a shared prefix says so');
});

test('Who: a partly counted period names nobody', () => {
  const m = AA.whoModel(Object.assign({}, REQ, { coverageHours: 20 }));
  assert.ok(m.senders.rows.every(r => r.name === null));
  assert.ok(/names are left out/.test(m.coverage), m.coverage);
});

test('Who: switched off or not ready is one plain line', () => {
  eq(AA.whoError({ status: 404 }), { text: 'Request statistics are switched off on this server.', retry: false });
  eq(AA.whoError({ status: 503 }), { text: 'The request statistics are not ready yet. Try again in a minute.', retry: true });
  eq(AA.whoError(new Error('x')).retry, true);
});

// ---- 3. Where ----
test('Where: ten repeaters by seen airtime in the busiest hour, the Busiest Repeaters rule', () => {
  const m = AA.whereModel({ nodes: NODES }, OBSERVERS);
  eq(m.rows.length, 10);
  eq(m.rows.slice(0, 3).map(r => r.name), ['Busy', 'Quiet', 'R11']);
  assert.ok(!m.rows.some(r => r.name === 'ObsRep'), 'an observer repeater is left out');
  assert.ok(!m.rows.some(r => r.name === 'Companion'), 'only repeaters and rooms');
  assert.ok(!m.rows.some(r => r.name === 'OldServer'), 'a row without an estimate is left out');
  eq(m.observers, 1, 'how many observer repeaters are left out');
  eq(m.total, 15, 'repeaters with an estimate');
  const busy = m.rows[0];
  eq(busy.peak, { text: '≥10.0%', over: true });
  eq(busy.avg, { text: '≥3.1%', over: false });
  eq(m.rows[1].peak, { text: '≥1.2%', over: false });
  // The same rows busiest-repeaters.js gives the full table.
  const shared = ctx.BusiestRepeaters.rows(NODES, ctx.BusiestRepeaters.observerIds(OBSERVERS), 'peak', false);
  eq(m.rows.map(r => r.pk), shared.filter(r => r.estPeak != null).slice(0, 10).map(r => r.pk));
  eq(busy.href, '#/nodes/' + 'b2'.repeat(32) + '/analytics');
});

test('Where: a room and very small values; no observer list hides nobody', () => {
  const m = AA.whereModel([NODES[4]], null);
  eq(m.rows[0].room, true);
  eq(m.rows[0].avg.text, '<0.1%', 'a very small value reads <0.1% without ≥');
  eq(m.rows[0].peak.text, '<0.1%');
  eq(AA.whereModel({ nodes: [NODES[3]] }, null).rows.length, 1);
  eq(AA.whereModel({ nodes: [] }, null).rows.length, 0);
  eq(AA.whereModel(null, null).rows.length, 0);
});

// ---- 4. the source ----
test('the source builds the DOM with createElement and textContent', () => {
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(SRC), 'no HTML sinks');
  assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(/i.test(SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')), 'no hardcoded colour');
});

test('the source has no second airtime formula and reuses the shared helpers', () => {
  assert.ok(!/TimeOnAir|preamble\s*[*+]|symbol/i.test(SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')), 'no time-on-air formula');
  assert.ok(/var AR = root\.AnalyticsRequests/.test(SRC) && /AR\.buildModel/.test(SRC) && /AR\.senderCell/.test(SRC) && /AR\.receiverCell/.test(SRC), 'Requests helpers called');
  assert.ok(/var BR = root\.BusiestRepeaters/.test(SRC) && /BR\.rows/.test(SRC) && /BR\.airtime/.test(SRC), 'Busiest Repeaters helpers called');
  const an = fs.readFileSync(path.join(__dirname, 'public', 'analytics.js'), 'utf8');
  assert.ok(/BusiestRepeaters\.rows/.test(an) && /BusiestRepeaters\.airtime/.test(an), 'analytics.js uses the same module');
  assert.ok(!/BUSIEST_ORDER\s*=/.test(an), 'the order is not copied in analytics.js');
});

test('neutral wording and the lower bound', () => {
  assert.ok(!/abuse|worst|offender|hog|spam|culprit|blame/i.test(SRC), 'neutral wording');
  assert.ok(/lower bound/i.test(SRC) && /own transmission/.test(SRC), 'says which figures are lower bounds');
  assert.ok(!/every figure[^.]*lower bound/i.test(SRC) && /under Who and Where is a lower bound/.test(SRC), 'shares are not called a lower bound');
  assert.ok(/still ahead in its path count too, seen or not/.test(SRC), 'says how direct packets count');
  // #1977: the reason the two differ is one path per request, not the
  // sender's own transmission alone.
  assert.ok(/one path per request and the sender\\'s own transmission, not every repeater/.test(SRC), 'says why the Requests figure differs');
  assert.ok(/not a fault/.test(SRC) && /serves others/.test(SRC), 'a high number is not a fault');
});

// ---- 5. render() ----
function harness(opts) {
  opts = opts || {};
  const calls = { what: 0, who: 0, where: 0 };
  const fail = Object.assign({ what: 0, who: 0, where: 0 }, opts.fail || {});
  const reject = (status) => Promise.reject(Object.assign(new Error('HTTP ' + status), { status }));
  // loadWhat shares one request between callers that ask at the same time,
  // as the app's api() does (#1977: What and Who both read this answer).
  let inflight = null;
  const deps = {
    loadWhat: () => inflight || (inflight = Promise.resolve().then(() => {
      calls.what++;
      return fail.what-- > 0 ? reject(500) : SHARE;
    }).finally(() => { inflight = null; })),
    loadWhere: () => { calls.where++; return fail.where-- > 0 ? reject(500) : Promise.resolve([{ nodes: NODES }, OBSERVERS]); },
    windowLabel: 'Last 7 days',
    requestStatsOff: () => !!opts.off,
  };
  const fetchJSON = (p, o) => {
    assert.strictEqual(p, '/analytics/requests');
    assert.strictEqual(o.retry503, false, 'no warm-up retry loop, as on the Requests tab');
    calls.who++;
    if (opts.whoStatus && fail.who-- > 0) return reject(opts.whoStatus);
    return Promise.resolve(REQ);
  };
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  return { el, calls, deps, fetchJSON };
}
const part = (el, key) => el.all().find(n => n.dataset && n.dataset.part === key);

test('render: one request per source, all three parts drawn, a table behind the bars', async () => {
  const h = harness();
  await AA.render(h.el, h.fetchJSON, () => true, h.deps);
  eq(h.calls, { what: 1, who: 1, where: 1 });
  const text = h.el.textContent;
  for (const t of ['Channel messages', '49 s', 'One channel message costs about 49 s', 'AB', 'Busy', '≥10.0%', 'lower bound']) assert.ok(text.includes(t), 'missing ' + t);
  const whatTable = part(h.el, 'what').all().find(n => n.tagName === 'TABLE');
  assert.ok(whatTable, 'the bars are a table');
  assert.ok(whatTable.all().some(n => n.tagName === 'CAPTION'), 'with a caption');
  assert.ok(part(h.el, 'where').byClass('airtime-over').length === 1, 'the busy hour is flagged');
  const links = h.el.all().filter(n => n.tagName === 'A').map(n => n.href);
  assert.ok(links.includes('#/analytics?tab=requests'), 'link to the Requests tab');
  assert.ok(links.includes('#/analytics?tab=requests&rtable=receivers'), 'link to Asked the most');
  assert.ok(links.includes('#/analytics?tab=repeater-metrics&bsort=peak'), 'link to Busiest Repeaters');
});

test('render: a failing part leaves the other two standing, and Retry asks again', async () => {
  const h = harness({ fail: { what: 1 } });
  await AA.render(h.el, h.fetchJSON, () => true, h.deps);
  const what = part(h.el, 'what');
  assert.ok(what.byClass('air-an-error').length === 1, 'what shows an error');
  assert.ok(part(h.el, 'who').textContent.includes('AB') && part(h.el, 'where').textContent.includes('Busy'), 'the others stand');
  const retry = what.all().find(n => n.tagName === 'BUTTON');
  assert.ok(retry && retry.textContent === 'Retry');
  retry.click();
  await new Promise(r => setTimeout(r, 0));
  await new Promise(r => setTimeout(r, 0));
  eq(h.calls.what, 2);
  assert.ok(part(h.el, 'what').textContent.includes('Channel messages'), 'drawn after the retry');
  eq(h.calls.who + h.calls.where, 2, 'Retry asks only its own source');
});

test('render: request statistics off make no request; 404 says so once, without Retry', async () => {
  const off = harness({ off: true });
  await AA.render(off.el, off.fetchJSON, () => true, off.deps);
  eq(off.calls.who, 0);
  eq(part(off.el, 'who').byClass('air-an-error')[0].textContent, 'Request statistics are switched off on this server.');
  const h = harness({ whoStatus: 404, fail: { who: 1 } });
  await AA.render(h.el, h.fetchJSON, () => true, h.deps);
  const who = part(h.el, 'who');
  eq(who.byClass('air-an-error')[0].textContent, 'Request statistics are switched off on this server.');
  assert.ok(!who.all().some(n => n.tagName === 'BUTTON'), 'no Retry for switched off');
  assert.ok(part(h.el, 'what').textContent.includes('Channel messages'));
});

test('render: answers after the tab was left, or after a newer render, are dropped', async () => {
  const h = harness();
  let current = true;
  const p = AA.render(h.el, h.fetchJSON, () => current, h.deps);
  current = false;
  await p;
  assert.ok(h.el.byClass('air-an-loading').length === 3, 'still loading, nothing drawn');
  const h2 = harness();
  const first = AA.render(h2.el, h2.fetchJSON, () => true, h2.deps);
  const second = AA.render(h2.el, h2.fetchJSON, () => true, Object.assign({}, h2.deps, { windowLabel: '' }));
  await Promise.all([first, second]);
  eq(h2.el.byClass('air-an').length, 1, 'one tab drawn');
  assert.ok(h2.el.textContent.includes('All data'), 'the newer render wins');
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
