#!/usr/bin/env node
/* #2064 — Analytics › Requests › Asked the most: the Probable node column
 * and the "Asks most" wording, on the real public/analytics-requests.js
 * (with url-state.js and node-requests.js) in a vm context with a minimal
 * DOM (no copies).
 *
 * Covers:
 *   1. the wording: one node "probably X · 240 of 1,802 requests (13%)",
 *      a group "probably X, Y or Z · 1,796 of 2,689 (67%)";
 *   2. no entry, an entry without a node key, a partly counted period:
 *      "—"; a node hidden by its name: text without a link;
 *   3. the incomplete mark is a visible line, not a tooltip;
 *   4. the column is its own, apart from the counted ones, shown on a
 *      phone and not sortable; the Airtime tab's columns are unchanged;
 *   5. the intro sentence; no HTML from data, no colour in the new code.
 *
 * Usage: node test-2064-probable-receiver.js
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

// A minimal DOM: elements with children, text and the properties the
// cells set. textContent reads like the browser's.
function el(tag) {
  const e = {
    tagName: tag.toUpperCase(), className: '', children: [], dataset: {}, attrs: {}, title: '', href: '',
    classList: { add(c) { e.className = (e.className ? e.className + ' ' : '') + c; } },
    appendChild(c) { e.children.push(c); return c; },
    setAttribute(k, v) { e.attrs[k] = String(v); },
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
const find = (e, pred) => pred(e) ? e : (e.children || []).reduce((hit, c) => hit || find(c, pred), null);
const all = (e, pred, out = []) => { if (pred(e)) out.push(e); (e.children || []).forEach(c => all(c, pred, out)); return out; };

const ROW = {
  prefix: '88', requests: 2689, requestsPerDay: 384.1, floodShare: 0.08, airtimeMsPerDay: 9000, senders: 12,
  nodes: [{ pubkey: K('88', '01'), name: 'North Ridge', role: 'repeater' }], nodeCount: 14, ambiguous: true,
  probableReceiver: { requests: 1796, nodes: [
    { pubkey: K('88', '01'), name: 'North Ridge', role: 'repeater' },
    { pubkey: K('88', '02'), name: 'River Bend', role: 'repeater' },
    { pubkey: K('88', '03'), name: 'Old Mill Øst', role: 'repeater' }] },
};
const ONE = { ...ROW, prefix: '85', requests: 1802, probableReceiver: { requests: 240, nodes: [{ pubkey: K('85', '04'), name: 'Hilltop Relay', role: 'repeater' }] } };
const cell = row => AR.receiverCell('probable', AR.receiverRow(row, true));

test('one node and a group, worded as on the issue', () => {
  assert.strictEqual(cell(ONE).textContent, 'probably Hilltop Relay · 240 of 1,802 requests (13%)');
  assert.strictEqual(cell(ROW).textContent, 'probably North Ridge, River Bend or Old Mill Øst · 1,796 of 2,689 (67%)');
  const two = { ...ROW, probableReceiver: { requests: 521, nodes: ROW.probableReceiver.nodes.slice(0, 2) }, requests: 583 };
  assert.strictEqual(cell(two).textContent, 'probably North Ridge or River Bend · 521 of 583 (89%)');
  // Each name is a link to its node page's requests section, inside <bdi>.
  const links = all(cell(ROW), e => e.tagName === 'A');
  assert.strictEqual(JSON.stringify(links.map(a => a.href)), JSON.stringify(ROW.probableReceiver.nodes.map(n => '#/nodes/' + n.pubkey + '?section=node-requests')));
  assert.ok(links.every(a => a.children[0].tagName === 'BDI'));
  // The lead word is muted: a guess, apart from the counts.
  assert.strictEqual(find(cell(ROW), e => e.textContent === 'probably ' && e.tagName).className, 'req-an-muted req-an-guess');
});

test('the share is never 100% while one request is missing (PR 2066 F2)', () => {
  const at = (n, total) => cell({ ...ONE, requests: total, probableReceiver: { requests: n, nodes: ONE.probableReceiver.nodes } }).textContent;
  assert.strictEqual(at(199, 200), 'probably Hilltop Relay · 199 of 200 requests (over 99%)');
  assert.strictEqual(at(641, 643), 'probably Hilltop Relay · 641 of 643 requests (over 99%)');
  assert.strictEqual(at(200, 200), 'probably Hilltop Relay · 200 of 200 requests (100%)');
  assert.strictEqual(at(240, 1802), 'probably Hilltop Relay · 240 of 1,802 requests (13%)');
});

test('no entry, no usable node, a partly counted period: a dash', () => {
  for (const row of [{ ...ROW, probableReceiver: undefined }, { ...ROW, probableReceiver: null },
    { ...ROW, probableReceiver: { requests: 30, nodes: [{ pubkey: 'not-a-key', name: 'x' }] } },
    { ...ROW, probableReceiver: { requests: 0, nodes: ROW.probableReceiver.nodes } },
    { ...ROW, probableReceiver: { requests: 60, nodes: [ROW.probableReceiver.nodes[0], { pubkey: 'x', name: 'partial' }] } }]) {
    assert.strictEqual(cell(row).textContent, '—');
  }
  assert.strictEqual(AR.receiverRow(ROW, false).probable, null);
  assert.strictEqual(AR.receiverCell('probable', AR.receiverRow(ROW, false)).textContent, '—');
  // buildModel withholds it with the names while the period is not counted.
  const d = { windowDays: 7, coverageHours: 100, receivers: { total: 1, rows: [ROW] }, senders: { total: 0, rows: [] } };
  assert.strictEqual(AR.buildModel(d, { table: 'receivers', sort: { column: 'requests', direction: 'desc' } }).rows[0].probable, null);
  d.coverageHours = 168;
  assert.ok(AR.buildModel(d, { table: 'receivers', sort: { column: 'requests', direction: 'desc' } }).rows[0].probable);
});

test('a node hidden by its name is named as text without a link', () => {
  const row = { ...ONE, probableReceiver: { requests: 240, nodes: [{ ...ONE.probableReceiver.nodes[0], nameHidden: true }] } };
  const td = cell(row);
  assert.strictEqual(td.textContent, 'probably Hilltop Relay · 240 of 1,802 requests (13%)');
  assert.strictEqual(all(td, e => e.tagName === 'A').length, 0);
  // In a group, the hidden member is text and the others stay links.
  const nodes = ROW.probableReceiver.nodes.map((n, i) => i === 1 ? { ...n, nameHidden: true } : n);
  const g = cell({ ...ROW, probableReceiver: { requests: 1796, nodes } });
  assert.strictEqual(g.textContent, 'probably North Ridge, River Bend or Old Mill Øst · 1,796 of 2,689 (67%)');
  assert.strictEqual(JSON.stringify(all(g, e => e.tagName === 'A').map(a => a.textContent)), JSON.stringify(['North Ridge', 'Old Mill Øst']));
});

test('phones: the guess is a line of its own under the row, starting "Probable node:" (PR 2066 F3)', () => {
  const line = AR.guessRow(AR.receiverRow(ROW, true), 7);
  assert.strictEqual(line.tagName, 'TR');
  assert.strictEqual(line.className, 'req-an-guess-row');
  assert.strictEqual(line.children.length, 1, 'one cell across the table');
  assert.strictEqual(line.children[0].colSpan, 7);
  assert.strictEqual(line.textContent, 'Probable node: North Ridge, River Bend or Old Mill Øst · 1,796 of 2,689 (67%)');
  const one = AR.guessRow(AR.receiverRow(ONE, true), 7);
  assert.strictEqual(one.textContent, 'Probable node: Hilltop Relay · 240 of 1,802 requests (13%)');
  // Names are links inside <bdi>, as in the column.
  const links = all(line, e => e.tagName === 'A');
  assert.strictEqual(links.length, 3);
  assert.ok(links.every(a => a.children[0].tagName === 'BDI'));
  // Nothing is drawn for a row without a guess, or while names are withheld.
  assert.strictEqual(AR.guessRow(AR.receiverRow({ ...ROW, probableReceiver: undefined }, true), 7), null);
  assert.strictEqual(AR.guessRow(AR.receiverRow({ ...ROW, probableReceiver: { requests: 0, nodes: [] } }, true), 7), null);
  assert.strictEqual(AR.guessRow(AR.receiverRow(ROW, false), 7), null);
  // A node hidden by its name is text, and the incomplete line is shown.
  const hid = { ...ONE, probableReceiver: { requests: 240, incomplete: true, nodes: [{ ...ONE.probableReceiver.nodes[0], nameHidden: true }] } };
  const hl = AR.guessRow(AR.receiverRow(hid, true), 7);
  assert.strictEqual(all(hl, e => e.tagName === 'A').length, 0);
  assert.ok(/could not be kept/.test(find(hl, e => e.className === 'req-an-sub').textContent));
  // The same words as the column, after its lead word: one builder.
  assert.strictEqual(cell(ROW).textContent.replace(/^probably /, ''), line.textContent.replace(/^Probable node: /, ''));
});

test('incomplete: a visible line under the entry', () => {
  const row = { ...ONE, probableReceiver: { ...ONE.probableReceiver, incomplete: true } };
  const sub = find(cell(row), e => e.className === 'req-an-sub');
  assert.ok(sub && /could not be kept/.test(sub.textContent));
  assert.ok(!find(cell(ONE), e => e.className === 'req-an-sub'));
});

test('its own column on desktop, not sortable, hidden on a phone; Airtime unchanged', () => {
  const cols = AR.TABLES.receivers.columns;
  const c = cols[cols.length - 1];
  // PR 2066 F3: no fifth narrow column; the phone gets a line of its own.
  assert.ok(c.key === 'probable' && c.label === 'Probable node' && !c.sort && c.wide === true && !c.num, JSON.stringify(c));
  assert.ok(!AR.TABLES.senders.columns.some(x => x.key === 'probable'));
  assert.strictEqual(JSON.stringify(AR.parseView({ rtable: 'receivers', rsort: 'probable:asc' }).sort), JSON.stringify({ column: 'requests', direction: 'desc' }));
  const air = fs.readFileSync(path.join(__dirname, 'public', 'analytics-airtime.js'), 'utf8');
  assert.ok(air.includes("['prefix', 'requests', 'airtime', 'nodes']"), 'Airtime picks its own receiver columns');
});

test('the intro says most requests cannot be tied to a node, in text', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public', 'analytics-requests.js'), 'utf8');
  assert.ok(src.includes("'Most requests cannot be tied to a node: they came by flood or were heard without their route."));
  // PR 2066 F4, F5: which prefix, which neighbours, what the share is, what "—" is.
  assert.ok(src.includes('when only one, two or three nodes whose key starts with this row\\\'s prefix are its known neighbours, the requests through it point to them.'));
  assert.ok(src.includes('The share is how many of the row\\\'s requests point there; it is not how sure the guess is.'));
  assert.ok(src.includes('"—" means too few requests point to one node or group, or the period is not fully counted.'));
  assert.ok(!src.includes('are its neighbours,') && !src.includes('requests do;') && !src.includes('"—" means too few.'));
  const added = src.slice(src.indexOf('function probableEntry'), src.indexOf('// receivers counts receiver prefixes'));
  assert.ok(!/innerHTML|insertAdjacentHTML|#[0-9a-f]{3,6}\b|rgb\(/i.test(added));
  assert.ok(!/\.title\s*=/.test(src.slice(src.indexOf("case 'probable':"), src.indexOf("case 'probable':") + 900)), 'no tooltip-only text');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
