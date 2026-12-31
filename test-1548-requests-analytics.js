#!/usr/bin/env node
/* #1548 — Analytics › Requests: unit tests for the pure helpers of
 * public/analytics-requests.js, with the real url-state.js and
 * node-requests.js loaded into the same vm context (no copies).
 *
 * Covers:
 *   1. the deep link (rtable, rsort): known values only, defaults left out;
 *   2. header clicks: same column turns round, another starts in its own
 *      direction, a column without sort does nothing;
 *   3. sorting with stable ties;
 *   4. the sender rows: per-day numbers, the row's name and for how much
 *      of the row it holds, pair names only where the row has none, links
 *      to the node pages' request section, never a link from a non-key;
 *   5. the receiver rows: top sender, nodes behind the prefix, shared;
 *   6. a period that is not fully counted, or incomplete: notes and no
 *      names;
 *   7. the cap note, and neutral wording (no ranking words);
 *   8. no HTML built from data and no hardcoded colour in the new code;
 *   9. PR #1554 review: a phone never sorts by a column it hides (N5), a
 *      shared sender prefix says so (N4), the name's scope counts
 *      receiver prefixes (N2), a clear text for a 404 or 503 (F3), and an
 *      intro that does not claim more than the node page does (F4);
 *  10. a node hidden by its name is named, as text without a link;
 *  11. #2064: Asks most reads its count as the prefix's ("11 · 120
 *      requests to the prefix of Hill"), not as one node's.
 *
 * Usage: node test-1548-requests-analytics.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function eq(a, b, m) { const x = JSON.stringify(a), y = JSON.stringify(b); assert.ok(x === y, (m ? m + ': ' : '') + x + ' !== ' + y); }

// A minimal DOM for the cells (#2064): elements with children and text.
function el(tag) {
  const e = {
    tagName: tag.toUpperCase(), className: '', children: [], dataset: {}, title: '', href: '',
    classList: { add(c) { e.className = (e.className ? e.className + ' ' : '') + c; } },
    appendChild(c) { e.children.push(c); return c; },
    setAttribute() {},
    get textContent() { return e.children.map(c => c.textContent).join(''); },
    set textContent(t) { e.children = t === '' ? [] : [{ textContent: String(t) }]; },
  };
  return e;
}
const document = { createElement: el, createTextNode: t => ({ textContent: String(t) }) };
const ctx = { console, Math, JSON, Object, Array, String, Number, isFinite, Intl, URLSearchParams, location: { hash: '' }, document };
ctx.window = ctx;
vm.createContext(ctx);
for (const f of ['url-state.js', 'node-requests.js', 'analytics-requests.js']) {
  const p = path.join(__dirname, 'public', f);
  vm.runInContext(fs.readFileSync(p, 'utf8'), ctx, { filename: p });
}
const AR = ctx.AnalyticsRequests;

const K = (b, fill) => b + fill.repeat(31);
const DATA = {
  windowDays: 7, coverageHours: 168, incomplete: false, rowLimit: 50,
  senders: { total: 60, rows: [
    { prefix: 'ab', requests: 1400, requestsPerDay: 200, floodShare: 0.25, airtimeMsPerDay: 42000, receivers: 2, ambiguous: true,
      topReceivers: [
        { prefix: '11', requests: 700, nodes: [{ pubkey: K('11', '20'), name: 'Hill', role: 'repeater' }], nodeCount: 1, ambiguous: false,
          sender: { pubkey: K('ab', '01'), name: 'Client', knownExit: false, matchedBy: 'login-prefix' } },
        { prefix: '12', requests: 700, nodes: [], nodeCount: 0, ambiguous: true,
          senderCandidates: [{ pubkey: K('ab', '02'), name: 'A', knownExit: true, matchedBy: 'login-prefix' }, { pubkey: K('ab', '03'), name: 'B', knownExit: false, matchedBy: 'login-prefix' }] },
      ] },
    { prefix: 'ef', requests: 1050, requestsPerDay: 150, floodShare: 1, airtimeMsPerDay: 0.04, receivers: 3,
      topReceivers: [
        { prefix: '11', requests: 840, nodes: [{ pubkey: 'not-a-key', name: 'x' }], nodeCount: 7, ambiguous: false,
          sender: { pubkey: K('ef', '05'), name: 'One sided', knownExit: false, matchedBy: 'login-prefix' } },
      ],
      name: { pubkey: K('ef', '05'), name: 'One sided', knownExit: false, matchedBy: 'login-prefix', receivers: 1, requests: 840 } },
    { prefix: '20', requests: 7, requestsPerDay: 1, floodShare: 0, airtimeMsPerDay: 0, receivers: 1, topReceivers: [] },
  ] },
  receivers: { total: 3, rows: [
    { prefix: '11', requests: 1540, requestsPerDay: 220, floodShare: 0.5, airtimeMsPerDay: 90000, senders: 2,
      topSender: { prefix: 'ef', requests: 840, sender: { pubkey: K('ef', '05'), name: 'One sided', knownExit: false, matchedBy: 'login-prefix' } },
      nodes: [{ pubkey: K('11', '20'), name: 'Hill', role: 'repeater' }], nodeCount: 1, ambiguous: false },
    { prefix: '14', requests: 546, requestsPerDay: 78, floodShare: 1, airtimeMsPerDay: 31000, senders: 12,
      topSender: { prefix: '2b', requests: 84 },
      nodes: [{ pubkey: K('14', '23'), name: 'Share a', role: 'repeater' }, { pubkey: K('14', '24'), name: 'Share b', role: 'room' }], nodeCount: 2, ambiguous: true },
    { prefix: '13', requests: 350, requestsPerDay: 50, floodShare: 1, airtimeMsPerDay: 1000, senders: 1, nodes: [], nodeCount: 0, ambiguous: false },
  ] },
};

test('deep link: defaults and known values only', () => {
  eq(AR.parseView({}), { table: 'senders', sort: { column: 'requests', direction: 'desc' } });
  eq(AR.parseView({ rtable: 'receivers', rsort: 'senders:asc' }), { table: 'receivers', sort: { column: 'senders', direction: 'asc' } });
  // A column of the other table, or an unknown one, falls back.
  eq(AR.parseView({ rtable: 'senders', rsort: 'senders' }).sort, { column: 'requests', direction: 'desc' });
  eq(AR.parseView({ rtable: 'x', rsort: '<img>' }), { table: 'senders', sort: { column: 'requests', direction: 'desc' } });
  eq(AR.viewParams(AR.parseView({})), { rtable: '', rsort: '', rprefix: '' });
  eq(AR.viewParams({ table: 'receivers', sort: { column: 'airtime', direction: 'desc' } }), { rtable: 'receivers', rsort: 'airtime', rprefix: '' });
  eq(AR.viewParams({ table: 'senders', sort: { column: 'prefix', direction: 'asc' } }), { rtable: '', rsort: 'prefix:asc', rprefix: '' });
  eq(AR.URL_PARAMS, ['rtable', 'rsort', 'rprefix']);
});

// #2063: the node page links here at its prefix's row (rprefix), as it no
// longer counts the requests itself.
test('deep link to a prefix row in Asked the most', () => {
  eq(AR.parseView({ rtable: 'receivers', rprefix: '14' }).prefix, '14');
  eq(AR.parseView({ rtable: 'receivers', rprefix: 'AB' }).prefix, 'ab');
  for (const rprefix of ['1', '123', '<i', 'zz', '', undefined]) eq(AR.parseView({ rtable: 'receivers', rprefix }).prefix || '', '', String(rprefix));
  eq(AR.parseView({ rtable: 'senders', rprefix: '14' }).prefix || '', '', 'only the receivers table has a receiver prefix');
  eq(AR.parseView({ rprefix: '14' }).prefix || '', '');
  eq(AR.viewParams(AR.parseView({ rtable: 'receivers', rprefix: '14' })), { rtable: 'receivers', rsort: '', rprefix: '14' });
  eq(AR.viewParams(AR.parseView({ rtable: 'receivers', rprefix: 'zz' })).rprefix, '', 'a bad value leaves the URL');
  let m = AR.buildModel(DATA, AR.parseView({ rtable: 'receivers', rprefix: '14' }));
  eq([m.hit, m.prefixNote], [true, '']);
  m = AR.buildModel(DATA, AR.parseView({ rtable: 'receivers', rsort: 'prefix:asc', rprefix: '14' }));
  eq([m.hit, m.rows.map(r => r.prefix)], [true, ['11', '13', '14']], 'a sort keeps the row marked');
  // Every receiver prefix is listed: the prefix had no request.
  m = AR.buildModel(DATA, AR.parseView({ rtable: 'receivers', rprefix: '88' }));
  eq([m.hit, m.prefixNote], [false, 'No requests to prefix 88 were counted in the last 7 days.']);
  // Only the busiest are listed.
  const capped = Object.assign({}, DATA, { receivers: Object.assign({}, DATA.receivers, { total: 812 }) });
  m = AR.buildModel(capped, AR.parseView({ rtable: 'receivers', rprefix: '88' }));
  eq(m.prefixNote, 'Prefix 88 is not among the 3 busiest receiver prefixes.');
  // No rows at all: the empty table already says so, once.
  m = AR.buildModel(Object.assign({}, DATA, { receivers: { total: 0, rows: [] } }), AR.parseView({ rtable: 'receivers', rprefix: '88' }));
  eq([m.hit, m.prefixNote], [false, '']);
  eq(AR.buildModel(DATA, AR.parseView({ rtable: 'receivers' })).prefixNote, '');
});

test('a phone never sorts by a column it hides', () => {
  const dflt = { column: 'requests', direction: 'desc' };
  eq(AR.parseView({ rtable: 'receivers', rsort: 'senders' }, true).sort, dflt);
  eq(AR.parseView({ rsort: 'airtime:asc' }, true).sort, dflt);
  eq(AR.parseView({ rsort: 'flood' }, false).sort, { column: 'flood', direction: 'desc' });
  eq(AR.parseView({ rtable: 'receivers', rsort: 'prefix:asc' }, true).sort, { column: 'prefix', direction: 'asc' });
  // The fallback leaves the URL.
  eq(AR.viewParams(AR.parseView({ rtable: 'receivers', rsort: 'senders' }, true)), { rtable: 'receivers', rsort: '', rprefix: '' });
});

test('error texts', () => {
  eq(AR.errorText({ status: 404 }), 'Request statistics are switched off on this server.');
  eq(AR.errorText({ status: 503 }), 'The request statistics are not ready yet. Try again in a minute.');
  eq(AR.errorText(new Error('network')), 'Could not load the request statistics.');
  eq(AR.errorText(undefined), 'Could not load the request statistics.');
});

test('header clicks', () => {
  const s = { column: 'requests', direction: 'desc' };
  eq(AR.nextSort('senders', s, 'requests'), { column: 'requests', direction: 'asc' });
  eq(AR.nextSort('senders', s, 'prefix'), { column: 'prefix', direction: 'asc' });
  eq(AR.nextSort('senders', s, 'flood'), { column: 'flood', direction: 'desc' });
  eq(AR.nextSort('senders', s, 'most'), s, 'Asks most is not sortable');
  eq(AR.nextSort('receivers', s, 'flood'), s, 'receivers have no flood column');
});

test('sorting keeps ties stable', () => {
  const rows = [{ prefix: 'cc', requests: 5, floodShare: 1 }, { prefix: 'aa', requests: 9, floodShare: 1 }, { prefix: 'bb', requests: 9, floodShare: 0 }];
  eq(AR.sortRows(rows, { column: 'flood', direction: 'desc' }).map(r => r.prefix), ['aa', 'cc', 'bb']);
  eq(AR.sortRows(rows, { column: 'prefix', direction: 'asc' }).map(r => r.prefix), ['aa', 'bb', 'cc']);
  eq(AR.sortRows(rows, { column: 'requests', direction: 'asc' }).map(r => r.prefix), ['cc', 'aa', 'bb']);
});

test('sender rows', () => {
  const m = AR.buildModel(DATA, AR.parseView({}));
  eq(m.coverage, '');
  eq(m.incomplete, '');
  eq(m.count, 'The 3 busiest of 60 sender prefixes. Sorting reorders these rows.');
  const [ab, ef, s20] = m.rows;
  eq([ab.code, ab.perDay, ab.total, ab.receivers, ab.flood], ['AB', '200', '1,400 requests', '2', '25%']);
  assert.strictEqual(ab.name, null, 'two keys: no row name');
  eq(ab.most[0].name, { lead: 'probably', names: [{ name: 'Client', href: '#/nodes/' + K('ab', '01'), knownExit: false }] });
  eq(ab.most[0].nodes, [{ name: 'Hill', href: '#/nodes/' + K('11', '20') + '?section=node-requests' }]);
  eq(ab.most[1].name.lead, 'shared, possibly');
  eq(ab.most[1].name.names[0].href, '#/observers/' + K('AB', '02'), 'a known exit links to its observer page');
  eq([ab.most[1].shared, ab.most[1].nodes.length], [true, 0]);
  eq(ef.name.link, { name: 'One sided', href: '#/nodes/' + K('ef', '05'), knownExit: false });
  eq(ef.name.scope, 'for 1 of the 3 receiver prefixes it asks, 840 of 1,050 requests');
  eq([ab.shared, ef.shared, s20.shared], [true, false, false], 'a shared sender prefix says so');
  assert.strictEqual(ef.most[0].name, null, 'the row name already says it');
  eq([ef.most[0].nodes.length, ef.most[0].more], [0, 7], 'a non-key never becomes a link');
  eq(ef.airtime, 'under 0.1 s');
  eq([s20.flood, s20.airtime, s20.most.length], ['0%', '—', 0]);
});

test('a name over all receivers', () => {
  const d = JSON.parse(JSON.stringify(DATA));
  d.senders.rows[1].name.receivers = 3;
  eq(AR.buildModel(d, AR.parseView({})).rows[1].name.scope, 'for all 3 receiver prefixes it asks');
  d.senders.rows[1].receivers = 1;
  d.senders.rows[1].name.receivers = 1;
  eq(AR.buildModel(d, AR.parseView({})).rows[1].name.scope, 'for all 1 receiver prefix it asks');
});

test('receiver rows', () => {
  const m = AR.buildModel(DATA, AR.parseView({ rtable: 'receivers' }));
  eq(m.count, '3 receiver prefixes.');
  const [r11, r14, r13] = m.rows;
  eq([r11.code, r11.perDay, r11.senders, r11.top.code, r11.top.count, r11.top.name.names[0].name], ['11', '220', '2', 'EF', '840', 'One sided']);
  eq([r14.shared, r14.nodes.map(n => n.name), r14.top.name], [true, ['Share a', 'Share b'], null]);
  eq([r13.top, r13.nodes.length, r13.more], [null, 0, 0]);
});

test('a node hidden by its name is named as plain text (owner decision on #1548)', () => {
  const d = JSON.parse(JSON.stringify(DATA));
  d.senders.rows[1].name.nameHidden = true;
  d.senders.rows[0].topReceivers[0].sender.nameHidden = true;
  d.senders.rows[0].topReceivers[1].senderCandidates[0].nameHidden = true;
  d.senders.rows[0].topReceivers[0].nodes[0].nameHidden = true;
  d.receivers.rows[0].topSender.sender.nameHidden = true;
  d.receivers.rows[1].nodes[1].nameHidden = true;
  let m = AR.buildModel(d, AR.parseView({}));
  const [ab, ef] = m.rows;
  eq(ef.name.link, { name: 'One sided', href: null, knownExit: false }, 'row name');
  eq(ab.most[0].name.names[0], { name: 'Client', href: null, knownExit: false }, 'pair name');
  eq(ab.most[1].name.names.map(n => n.href), [null, '#/nodes/' + K('ab', '03')], 'only the hidden candidate loses its link');
  eq(ab.most[0].nodes, [{ name: 'Hill', href: null }], 'node behind a receiver');
  m = AR.buildModel(d, AR.parseView({ rtable: 'receivers' }));
  eq(m.rows[0].top.name.names[0].href, null, 'top sender');
  eq(m.rows[1].nodes.map(n => n.href), ['#/nodes/' + K('14', '23') + '?section=node-requests', null]);
  const src = fs.readFileSync(path.join(__dirname, 'public', 'analytics-requests.js'), 'utf8');
  assert.ok(/hidden elsewhere on this site by its name/i.test(src), 'the intro says why it has no link');
});

test('partly counted or incomplete: notes and no names', () => {
  const half = Object.assign({}, DATA, { coverageHours: 84 });
  let m = AR.buildModel(half, AR.parseView({}));
  eq(m.coverage, 'Only 84 of the last 168 hours are fully counted, so these daily numbers are probably too low, and names are left out.');
  assert.ok(m.rows.every(r => r.name === null && r.most.every(p => p.name === null)));
  m = AR.buildModel(Object.assign({}, DATA, { coverageHours: 0 }), AR.parseView({ rtable: 'receivers' }));
  assert.ok(/could not confirm how much of the last 7 days/.test(m.coverage));
  assert.ok(m.rows.every(r => !r.top || r.top.name === null));
  m = AR.buildModel(Object.assign({}, DATA, { incomplete: true }), AR.parseView({}));
  assert.ok(/totals per sender may be too low/.test(m.incomplete));
  // The server withholds names per pair; the page keeps the ones it sends.
  eq(m.rows[1].name.link.name, 'One sided');
  eq(AR.buildModel({ windowDays: 1, coverageHours: 24, senders: { total: 0, rows: [] } }, AR.parseView({})).period, 'the last 24 hours');
});

test('Asks most: the count is the prefix\'s, not its node\'s (#2064)', () => {
  const row = AR.senderRow({ prefix: 'ab', requests: 120, receivers: 1, topReceivers: [
    { prefix: '11', requests: 120, nodes: [{ pubkey: K('11', '20'), name: 'Hill', role: 'repeater' }], nodeCount: 1, ambiguous: false },
    { prefix: '12', requests: 30, nodes: [], nodeCount: 0, ambiguous: false },
    { prefix: '13', requests: 9, nodes: [{ pubkey: K('13', '21'), name: 'Dale', role: 'room' }], nodeCount: 3, ambiguous: true },
    { prefix: '15', requests: 4, nodes: [{ pubkey: 'not-a-key', name: 'Bad' }], nodeCount: 2, ambiguous: true }] }, true);
  const items = AR.senderCell('most', row).children[0].children.map(li => li.textContent);
  assert.strictEqual(JSON.stringify(items), JSON.stringify(['11 · 120 requests to the prefix of Hill', '12 · 30 requests to the prefix, no listed node', '13 · 9 requests to the prefix of Dale and 2 more (shared prefix)', '15 · 4 requests to the prefix of 2 more (shared prefix)']));
});

test('Asks most: one request is singular (PR 2066 F7)', () => {
  const row = AR.senderRow({ prefix: 'ab', requests: 1, receivers: 1, topReceivers: [
    { prefix: '11', requests: 1, nodes: [{ pubkey: K('11', '20'), name: 'Hill', role: 'repeater' }], nodeCount: 1, ambiguous: false }] }, true);
  eq(AR.senderCell('most', row).children[0].children[0].textContent, '11 · 1 request to the prefix of Hill');
});

test('neutral wording, no HTML from data, no hardcoded colour', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public', 'analytics-requests.js'), 'utf8');
  assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML/.test(src), 'no HTML sinks');
  assert.ok(!/['"]#[0-9a-f]{3,8}['"]|rgba?\(/i.test(src), 'no hex colours');
  assert.ok(!/\babuse|worst|offender|spam/i.test(src), 'neutral wording');
  // F4: the node page lists ten senders, so this page can name more.
  assert.ok(!/only where the node page would give it/.test(src), 'no claim the node page would give every name');
  // #2063: node pages list no senders any more, so the intro compares nothing with them.
  assert.ok(!/no node page shows|ten busiest senders/.test(src), 'no comparison with node pages');
  assert.ok(/It needs the whole period counted, enough requests a day from that sender to that receiver, and a login before the first of them\./.test(src), 'the intro gives the rule');
  assert.ok(/retry503: false/.test(src), 'no minute of 503 retries (F3)');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8');
  const block = css.slice(css.indexOf('/* #1548'));
  assert.ok(block.length > 100 && !/:[^;]*#[0-9a-f]{3,8}\b|rgba?\(/i.test(block), 'CSS variables only');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
