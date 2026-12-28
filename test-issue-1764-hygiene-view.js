'use strict';
// #1764: Analytics › Scopes › Hygiene as two headline numbers and a bar per
// hash size (public/analytics-message-hash-scope.js), loaded with
// vm.createContext on the real file (and the real url-state.js) and a
// minimal DOM. The table model and its rules are covered by
// test-issue-1045-message-hash-scope.js.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
// Objects built inside the vm context have other prototypes: compare as JSON.
const same = (a, b, msg) => assert.strictEqual(JSON.stringify(a), JSON.stringify(b), msg);

class Node {
  constructor(tag, doc) {
    this.tagName = tag; this.doc = doc; this.children = []; this.attrs = {}; this._text = ''; this.className = '';
    this.isConnected = true; this.style = {}; this.listeners = {}; this.parent = null;
  }
  set textContent(v) { this._text = String(v); this.children.forEach(c => { c.parent = null; }); this.children = []; }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
  set innerHTML(v) { throw new Error('innerHTML sink used'); }
  appendChild(c) {
    if (c.tagName === '#fragment') { c.children.forEach(k => { k.parent = this; this.children.push(k); }); c.children = []; return c; }
    c.parent = this; this.children.push(c); return c;
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  dispatch(type) { (this.listeners[type] || []).forEach(fn => fn({ type, target: this, preventDefault() {} })); }
  contains(n) { for (let e = n; e; e = e.parent) if (e === this) return true; return false; }
  focus(opts) { this.doc.activeElement = this; this.doc.focusOpts = opts; }
  get dataset() { return this.attrs; }
}
const all = n => [n, ...n.children.flatMap(all)];
const byClass = (root, cls) => all(root).filter(n => n.className.split(/\s+/).includes(cls));
const one = (root, cls) => { const f = byClass(root, cls); assert.strictEqual(f.length, 1, 'one .' + cls + ', found ' + f.length); return f[0]; };

function loadModule() {
  const doc = { activeElement: null };
  doc.createElement = t => new Node(t, doc);
  doc.createDocumentFragment = () => new Node('#fragment', doc);
  const ctx = { console, document: doc, setTimeout: () => ({}), clearTimeout: () => {}, URLSearchParams };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const f of ['public/url-state.js', 'public/analytics-message-hash-scope.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, f), 'utf8'), ctx);
  }
  return { M: ctx.MessageHashScope, doc };
}

const counts = (o) => Object.assign({ total: 0, oneByte: 0, noScope: 0, both: 0, unknownHashSize: 0, unknownScope: 0,
  twoByte: 0, threeByte: 0, twoByteNoScope: 0, threeByteNoScope: 0 }, o);
const NEW_FIELDS = ['twoByte', 'threeByte', 'twoByteNoScope', 'threeByteNoScope'];
// 24 h: 1-byte 150 (90 no scope), 2-byte 804 (251), 3-byte 40 (10), 6 unknown.
// 7 days: no 3-byte message, 500 of unknown size, 20 of unknown scope; the
// database holds 3.2 days of everything but all 7 of channel messages.
// 30 days: 3.2 days of everything, 14.4 of channel messages.
function sample() {
  const d24 = counts({ total: 1000, oneByte: 150, both: 90, twoByte: 804, twoByteNoScope: 251, threeByte: 40, threeByteNoScope: 10, unknownHashSize: 6, noScope: 351 });
  const d7 = counts({ total: 5000, oneByte: 1000, both: 500, twoByte: 3500, twoByteNoScope: 1000, unknownHashSize: 500, noScope: 1500, unknownScope: 20 });
  const d30 = counts({ total: 8000, oneByte: 2000, both: 1000, twoByte: 6000, twoByteNoScope: 3000, noScope: 4000 });
  return {
    generatedAt: '2026-12-25T10:00:00Z', ageSeconds: 30, refreshing: false,
    windows: [
      { window: '24h', days: 1, coveredDays: 1, complete: true, channelCoveredDays: 1,
        channel: counts({ total: 600, oneByte: 300, both: 100, twoByte: 300, twoByteNoScope: 30 }), direct: counts({ total: 0 }), all: d24, directRouted: 5 },
      { window: '7d', days: 7, coveredDays: 3.2, complete: false, channelCoveredDays: 7,
        channel: counts({ total: 4000, oneByte: 1000, both: 500, twoByte: 3000, twoByteNoScope: 900, noScope: 1400 }),
        direct: counts({ total: 1000, twoByte: 500, twoByteNoScope: 100, unknownHashSize: 500, noScope: 100 }), all: d7, directRouted: 9 },
      { window: '30d', days: 30, coveredDays: 3.2, complete: false, channelCoveredDays: 14.4,
        channel: counts({ total: 5000, oneByte: 1000, both: 500, twoByte: 4000, twoByteNoScope: 2000, noScope: 2500 }),
        direct: counts({ total: 3000, oneByte: 1000, both: 500, twoByte: 2000, twoByteNoScope: 1000, noScope: 1500 }), all: d30, directRouted: 9 },
    ],
  };
}

const { M, doc } = loadModule();
const HASH0 = '#/analytics?tab=scopes&sub=hygiene';

// --- The view in the address: htype= and hwin=, defaults All and 7 days. ---
same(M.URL_PARAMS, ['htype', 'hwin']);
same(M.parseView({}), { type: 'all', window: '7d' }, 'default: All and 7 days');
same(M.parseView({ htype: 'channel', hwin: '30d' }), { type: 'channel', window: '30d' });
same(M.parseView({ htype: 'direct', hwin: '24h' }), { type: 'direct', window: '24h' });
same(M.parseView({ htype: 'Channel', hwin: '1h' }), { type: 'all', window: '7d' }, 'a bad value falls back to the default');
same(M.parseView({ htype: '__proto__', hwin: 'constructor' }), { type: 'all', window: '7d' });
same(M.viewParams({ type: 'all', window: '7d' }), { htype: '', hwin: '' }, 'defaults are left out of the address');
same(M.viewParams({ type: 'direct', window: '24h' }), { htype: 'direct', hwin: '24h' });

// --- The view model. ---
assert.strictEqual(M.buildView(null, { type: 'all', window: '7d' }).state, 'building');
assert.strictEqual(M.buildView({ building: true, windows: [] }, { type: 'all', window: '7d' }).state, 'building');

const v24 = M.buildView(sample(), { type: 'all', window: '24h' });
assert.strictEqual(v24.state, 'ready');
assert.strictEqual(v24.count, '1,000 messages in 24 h');
assert.strictEqual(v24.coverage, null, 'a fully held period has no coverage note');
same(v24.headlines.map(h => [h.key, h.label, h.value]), [
  ['oneByte', 'Sent with a 1-byte hash', '15.0%'],
  ['noScope', 'Sent without a scope', '35.1%'],
]);
same(v24.headlines[0].compare, [
  { label: '7 days', value: '20.0%', note: 'only 3.2 days of data' },
  { label: '30 days', value: '25.0%', note: 'only 3.2 days of data' },
], 'each headline number with the other two periods below it, and their coverage');
same(v24.headlines[1].compare.map(c => c.value), ['30.0%', '50.0%']);
same(v24.bars.map(b => [b.left, b.right]), [
  ['1-byte · 15.0% of messages', '60.0% of them without a scope'],
  ['2-byte · 80.4% of messages', '31.2% of them without a scope'],
  ['3-byte · 4.0% of messages', '25.0% of them without a scope'],
]);
const b2 = v24.bars[1];
same([b2.size, b2.count, b2.scoped, b2.noScope, b2.empty], [2, 804, 553, 251, false]);
assert.strictEqual(b2.scopedPct, 55.3, 'the part with a scope as a share of all messages');
assert.strictEqual(b2.noScopePct, 25.1, 'the part without a scope as a share of all messages');
const widthSum = v24.bars.reduce((s, b) => s + b.scopedPct + b.noScopePct, 0);
assert.ok(Math.abs(widthSum - 99.4) < 1e-9, 'the three bars add up to the known sizes: ' + widthSum);
assert.strictEqual(b2.sr, '2-byte: 804 of 1,000 messages, 80.4%. With a scope: 553. Without a scope: 251, 31.2% of them.');
assert.strictEqual(v24.unknownSize, '6 messages (0.6%) have a hash size that could not be read; they are in no bar.');
assert.strictEqual(v24.unknownScope, '');
same(v24.legend, ['With a scope', 'Without a scope'], 'no message of unknown scope: the plain legend');
assert.strictEqual(v24.sizesMissing, '', 'a server that reports 2- and 3-byte counts needs no note');

const v7 = M.buildView(sample(), { type: 'all', window: '7d' });
assert.strictEqual(v7.count, '5,000 messages in 7 days');
assert.strictEqual(v7.coverage, 'only 3.2 days of data', 'short coverage shows by the chosen period');
same(v7.headlines[0].compare.map(c => c.label), ['24 h', '30 days'], 'the other two periods, in order');
assert.strictEqual(v7.headlines[0].compare[0].note, null);
const b3 = v7.bars[2];
same([b3.empty, b3.left, b3.right, b3.scopedPct, b3.noScopePct], [true, '3-byte · no messages', '', 0, 0], 'a size with no messages says so');
assert.strictEqual(b3.sr, '3-byte: no messages in 7 days.');
assert.strictEqual(v7.unknownSize, '500 messages (10.0%) have a hash size that could not be read; they are in no bar.');
assert.strictEqual(v7.unknownScope, '20 messages have a scope that could not be read; the bars count them as with a scope.');
same(v7.legend, ['With a scope (or unknown)', 'Without a scope'], 'unknown scope is in the solid part, and the legend says so');

// Channel messages can be kept longer: their own coverage, not the rest's.
assert.strictEqual(M.buildView(sample(), { type: 'channel', window: '7d' }).coverage, null);
assert.strictEqual(M.buildView(sample(), { type: 'channel', window: '30d' }).coverage, 'only 14.4 days of data');
assert.strictEqual(M.buildView(sample(), { type: 'direct', window: '30d' }).coverage, 'only 3.2 days of data');
assert.strictEqual(M.buildView(sample(), { type: 'all', window: '30d' }).coverage, 'only 3.2 days of data');
const noChannelField = sample(); noChannelField.windows.forEach(w => { delete w.channelCoveredDays; });
assert.strictEqual(M.buildView(noChannelField, { type: 'channel', window: '7d' }).coverage, 'only 3.2 days of data',
  'an answer without channelCoveredDays falls back to the common coverage');
const none = sample(); none.windows[2].coveredDays = 0;
assert.strictEqual(M.buildView(none, { type: 'all', window: '30d' }).coverage, 'no data');

// No messages at all in the chosen type and period.
const vEmpty = M.buildView(sample(), { type: 'direct', window: '24h' });
assert.strictEqual(vEmpty.count, 'No messages in 24 h');
same(vEmpty.headlines.map(h => h.value), ['—', '—'], 'no share without messages, never 0% or NaN');
assert.ok(vEmpty.bars.every(b => b.empty), 'every size says it has no messages');
same(M.buildView(sample(), { type: 'direct', window: '7d' }).headlines[0].compare.map(c => c.value), ['—', '33.3%']);

// An older server: no 2/3-byte fields, so only the 1-byte bar.
const old = sample();
old.windows.forEach(w => ['channel', 'direct', 'all'].forEach(k => NEW_FIELDS.forEach(f => { delete w[k][f]; })));
same(M.buildView(old, { type: 'all', window: '24h' }).bars.map(b => b.size), [1], 'an older answer: one bar, no zero rows');
// #1764 review F7: and one short line says why the other sizes are missing.
assert.strictEqual(M.buildView(old, { type: 'all', window: '24h' }).sizesMissing, 'This server does not report counts for hash sizes of 2 and 3 bytes.');
{
  const oldBox = new Node('div', doc);
  M.render(oldBox, old, { getHash: () => HASH0, setHash: () => {} });
  const bars = one(oldBox, 'mhs-bars');
  assert.strictEqual(one(bars, 'mhs-sizes-missing').textContent, 'This server does not report counts for hash sizes of 2 and 3 bytes.');
  assert.ok(bars.children.indexOf(one(bars, 'mhs-sizes-missing')) > bars.children.indexOf(byClass(bars, 'mhs-bar-row')[0]), 'under the bar');
}
// Strings are cast at the boundary.
const str = sample(); str.windows[0].all.twoByte = '804'; str.windows[0].all.total = '1000';
assert.strictEqual(M.buildView(str, { type: 'all', window: '24h' }).bars[1].left, '2-byte · 80.4% of messages');

// --- The view in a DOM. ---
function mount(hash, data) {
  const hashes = [];
  const state = { hash };
  const deps = { getHash: () => state.hash, setHash: (h) => { hashes.push(h); state.hash = h; } };
  const box = new Node('div', doc);
  M.render(box, data || sample(), deps);
  return { box, hashes, state, deps };
}
const HASH = '#/analytics?tab=scopes&sub=hygiene';

{
  const { box, hashes } = mount(HASH);
  assert.strictEqual(hashes.length, 0, 'the default view writes nothing');
  const kids = box.children;
  same(kids.map(k => k.className), ['mhs-title', 'mhs-lead', 'mhs-controls', 'mhs-headlines', 'mhs-bars', 'text-muted mhs-notes', 'mhs-fold', 'mhs-fold'],
    'the page order: title, line, buttons, numbers, bars, notes, All numbers, How this is counted');
  assert.strictEqual(kids[0].tagName, 'h4');
  assert.strictEqual(kids[0].textContent, 'How messages are sent');
  // #1764 review F2: repeaters older than firmware 1.14 drop 2- and 3-byte
  // messages (firmware docs/faq.md 3.9.1, 3.9.6), so the line says when a
  // larger hash helps, and that a scope works where repeaters are set up for it.
  assert.strictEqual(kids[1].textContent,
    'A 2- or 3-byte hash means fewer mix-ups between nodes in a path, once most repeaters in your area run firmware 1.14 or newer; ' +
    'older ones drop such messages. A scope lets repeaters that are set up for it keep a message in its region.');
  assert.ok(!/^Use /.test(kids[1].textContent), 'no plain order to switch');
  // Buttons: two groups, aria-pressed, real buttons.
  const groups = byClass(box, 'req-an-switch');
  same(groups.map(g => g.getAttribute('aria-label')), ['Message type', 'Period']);
  same(groups.map(g => g.getAttribute('role')), ['group', 'group']);
  const btns = byClass(box, 'req-an-switch-btn');
  same(btns.map(b => b.textContent), ['All', 'Channel', 'Direct', '24 h', '7 days', '30 days']);
  same(btns.map(b => b.getAttribute('aria-pressed')), ['true', 'false', 'false', 'false', 'true', 'false']);
  assert.ok(btns.every(b => b.tagName === 'button' && b.type === 'button'));
  // Headlines.
  const hl = byClass(box, 'mhs-headline');
  same(hl.map(h => one(h, 'mhs-hl-label').textContent), ['Sent with a 1-byte hash', 'Sent without a scope']);
  same(hl.map(h => one(h, 'mhs-hl-value').textContent), ['20.0%', '30.0%']);
  // #1764 review F3: the chosen period's coverage stands by its big number,
  // right under it, as the other two periods' notes do.
  same(hl.map(h => one(h, 'mhs-hl-coverage').textContent), ['only 3.2 days of data', 'only 3.2 days of data']);
  same(hl.map(h => h.children.map(c => c.className)), [
    ['mhs-hl-label', 'mhs-hl-value', 'mhs-hl-coverage', 'mhs-hl-compare'],
    ['mhs-hl-label', 'mhs-hl-value', 'mhs-hl-coverage', 'mhs-hl-compare'],
  ]);
  same(byClass(hl[0], 'mhs-hl-compare-item').map(n => n.textContent), ['24 h: 15.0%', '30 days: 25.0% (only 3.2 days of data)']);
  // Bars: legend, number of messages, coverage, one row per size.
  const bars = one(box, 'mhs-bars');
  // #1764 review F4: 20 messages of unknown scope are in the solid part; the legend says so.
  same(byClass(bars, 'mhs-legend-item').map(n => n.textContent), ['With a scope (or unknown)', 'Without a scope']);
  assert.ok(byClass(bars, 'mhs-swatch').every(s => s.getAttribute('aria-hidden') === 'true'));
  // F3: said once in sight, by the numbers just above, so the count line is short.
  assert.strictEqual(one(bars, 'mhs-msgs').textContent, '5,000 messages in 7 days');
  const rows = byClass(bars, 'mhs-bar-row');
  same(rows.map(r => r.getAttribute('data-size')), ['1', '2', '3']);
  same(rows.map(r => one(r, 'mhs-bar-left').textContent), ['1-byte · 20.0% of messages', '2-byte · 70.0% of messages', '3-byte · no messages']);
  same(rows.map(r => one(r, 'mhs-bar-right').textContent), ['50.0% of them without a scope', '28.6% of them without a scope', '']);
  const bar2 = one(rows[1], 'mhs-bar');
  assert.strictEqual(bar2.getAttribute('aria-hidden'), 'true', 'the bar itself is drawn; its numbers are text');
  same(bar2.children.map(c => [c.className, c.style.width]), [['mhs-seg mhs-seg-scoped', '50%'], ['mhs-seg mhs-seg-unscoped', '20%']],
    'first the part with a scope, then without, as shares of all messages');
  assert.strictEqual(one(rows[1], 'sr-only').textContent, '2-byte: 3,500 of 5,000 messages, 70.0%. With a scope: 2,500. Without a scope: 1,000, 28.6% of them.');
  assert.strictEqual(byClass(rows[2], 'mhs-bar').length, 0, 'a size with no messages has no bar');
  assert.ok(byClass(bars, 'mhs-unknown').some(n => n.textContent.startsWith('500 messages (10.0%)')));
  // The two folds, closed, with the table inside the first one.
  const folds = byClass(box, 'mhs-fold');
  same(folds.map(f => [f.tagName, f.getAttribute('data-key'), !!f.open]), [['details', 'all-numbers', false], ['details', 'how', false]]);
  same(folds.map(f => f.children[0].tagName + ':' + f.children[0].textContent), ['summary:All numbers', 'summary:How this is counted']);
  const table = all(folds[0]).find(n => n.tagName === 'table');
  assert.ok(table, 'the table is inside All numbers');
  same(all(table).filter(n => n.tagName === 'tbody').map(t => t.attrs['data-kind']), ['all', 'channel', 'direct'], 'the table keeps every type');
  assert.strictEqual(all(table).filter(n => n.attrs['data-window']).length, 3, 'and every period');
  assert.ok(folds[1].textContent.includes('Channel and direct messages sent as flood, counted once per transmission.'), 'the old intro is in How this is counted');
  assert.ok(folds[1].textContent.includes('"Of them without a scope", and the share on an "of these, no scope" row under All numbers, is of that hash size\'s messages.'),
    'it says what each share is of');
}

// A choice: the address, aria-pressed, the numbers, and the focus stays on the button.
{
  const { box, hashes, state } = mount(HASH);
  let btn = byClass(box, 'req-an-switch-btn').find(b => b.textContent === 'Channel');
  btn.focus();
  btn.dispatch('click');
  same(hashes, [HASH + '&htype=channel']);
  let btns = byClass(box, 'req-an-switch-btn');
  same(btns.map(b => b.getAttribute('aria-pressed')), ['false', 'true', 'false', 'false', 'true', 'false']);
  assert.strictEqual(one(box, 'mhs-msgs').textContent, '4,000 messages in 7 days', 'channel messages are fully held for 7 days');
  assert.strictEqual(byClass(box, 'mhs-hl-coverage').length, 0, 'a fully held period has no note by its numbers');
  same(byClass(box, 'mhs-legend-item').map(n => n.textContent), ['With a scope', 'Without a scope'],
    'no message of unknown scope among channel messages in 7 days: the plain legend');
  assert.strictEqual(doc.activeElement && doc.activeElement.textContent, 'Channel', 'the focus stays on the chosen button');
  assert.ok(box.contains(doc.activeElement));
  btn = btns.find(b => b.textContent === '30 days');
  btn.focus(); btn.dispatch('click');
  assert.strictEqual(state.hash, HASH + '&htype=channel&hwin=30d');
  assert.strictEqual(one(box, 'mhs-msgs').textContent, '5,000 messages in 30 days');
  same(byClass(box, 'mhs-hl-coverage').map(n => n.textContent), ['only 14.4 days of data', 'only 14.4 days of data'],
    'with Channel chosen, channel messages\' own coverage by the numbers');
  // Back to the defaults: they leave the address.
  for (const t of ['All', '7 days']) { const b = byClass(box, 'req-an-switch-btn').find(x => x.textContent === t); b.focus(); b.dispatch('click'); }
  assert.strictEqual(state.hash, HASH);
  const writes = hashes.length;
  byClass(box, 'req-an-switch-btn').find(x => x.textContent === 'All').dispatch('click');
  assert.strictEqual(hashes.length, writes, 'a click on the shown choice writes nothing');
}

// The 60 s refresh: the view from the address, the open folds and the focus survive.
{
  const { box, deps } = mount(HASH + '&htype=direct&hwin=30d');
  same(byClass(box, 'req-an-switch-btn').filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.textContent), ['Direct', '30 days']);
  const folds = byClass(box, 'mhs-fold');
  folds[0].open = true; folds[0].dispatch('toggle');
  folds[1].open = true; folds[1].dispatch('toggle');
  folds[1].open = false; folds[1].dispatch('toggle');
  byClass(box, 'req-an-switch-btn').find(b => b.textContent === '24 h').focus();
  const newer = sample(); newer.windows[2].direct.total = 3001;
  M.render(box, newer, deps);
  same(byClass(box, 'mhs-fold').map(f => !!f.open), [true, false], 'All numbers stays open, How this is counted closed');
  same(byClass(box, 'req-an-switch-btn').filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.textContent), ['Direct', '30 days']);
  assert.strictEqual(doc.activeElement.textContent, '24 h', 'the focus survives the refresh');
  same(doc.focusOpts, { preventScroll: true }, 'without scrolling the page');
  assert.ok(box.contains(doc.activeElement));
  assert.strictEqual(one(box, 'mhs-msgs').textContent, '3,001 messages in 30 days');
  same(byClass(box, 'mhs-hl-coverage').map(n => n.textContent), ['only 3.2 days of data', 'only 3.2 days of data']);
  // A summary keeps its focus too.
  byClass(box, 'mhs-fold')[1].children[0].focus();
  M.render(box, newer, deps);
  assert.strictEqual(doc.activeElement.textContent, 'How this is counted');
  // A click on a summary whose 'toggle' event has not come yet still counts.
  byClass(box, 'mhs-fold')[1].open = true;
  M.render(box, newer, deps);
  same(byClass(box, 'mhs-fold').map(f => !!f.open), [true, true], 'the fold as it is in the DOM, not only as the events said');
  // Focus outside the section is left alone.
  const outside = new Node('button', doc); outside.focus();
  M.render(box, newer, deps);
  assert.strictEqual(doc.activeElement, outside);
}

// A bad value falls back and leaves the address; other keys stay.
{
  const { box, hashes } = mount(HASH + '&htype=bogus&hwin=1h&swin=7d');
  same(hashes, [HASH + '&swin=7d']);
  same(byClass(box, 'req-an-switch-btn').filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.textContent), ['All', '7 days']);
}

// An answer that comes after the section left the page does not touch the address.
{
  const hashes = [];
  const box = new Node('div', doc);
  box.isConnected = false;
  M.render(box, sample(), { getHash: () => '#/packets?filter=a,b', setHash: (h) => hashes.push(h) });
  same(hashes, [], 'no address write from a detached section');
}
// #1764 review F5: nor after another Scopes view was chosen, which hides the
// Hygiene panel but leaves it on the page (no layout box: no client rects).
{
  const hashes = [];
  const box = new Node('div', doc);
  box.getClientRects = () => [];
  M.render(box, sample(), { getHash: () => HASH + '&htype=bogus', setHash: (h) => hashes.push(h) });
  same(hashes, [], 'no address write from a hidden section');
  assert.ok(byClass(box, 'mhs-bars').length === 1, 'it still draws, ready for when it is shown again');
  // Shown (one client rect): the bad value leaves the address as before.
  box.getClientRects = () => [{}];
  M.render(box, sample(), { getHash: () => HASH + '&htype=bogus', setHash: (h) => hashes.push(h) });
  same(hashes, [HASH]);
}

// The honest parts: refresh error, refreshing, channel kept longer, direct-routed, still counting.
{
  const d = sample();
  d.lastError = '<img src=x onerror=alert(1)>'; d.refreshing = true; d.windows[2].channelCoveredDays = 30;
  const { box } = mount(HASH, d);
  const text = box.textContent;
  assert.ok(text.includes('The last refresh failed, so this is the previous result: <img src=x onerror=alert(1)>'), 'error as text');
  assert.ok(text.includes('refreshing'));
  assert.ok(text.includes('Channel messages are kept for longer here: their counts cover up to 30 days, direct messages 3.2 days.'));
  assert.ok(text.includes('Direct-routed messages carry no scope by design and are left out (9 in 30 days).'));
  const err = one(box, 'mhs-error');
  assert.ok(box.children.indexOf(err) > box.children.indexOf(one(box, 'mhs-bars')), 'the error follows the bars, before the folds');
  assert.ok(box.children.indexOf(err) < box.children.indexOf(byClass(box, 'mhs-fold')[0]));

  const building = mount(HASH, { building: true, windows: [] }).box;
  same(building.children.map(k => k.className), ['mhs-title', 'mhs-lead', 'text-muted mhs-building']);
  assert.ok(building.textContent.includes('Counting messages'));
  assert.strictEqual(byClass(building, 'req-an-switch-btn').length, 0, 'no buttons before there is anything to choose');
}

// analytics.js drops the keys when another tab is chosen; the test runs in test-all.sh.
{
  const a = fs.readFileSync(path.join(__dirname, 'public/analytics.js'), 'utf8');
  const m = a.match(/\n\s*scopes: \[([^\]]*)\]/);
  assert.ok(m, 'no TAB_URL_PARAMS entry for scopes');
  const keys = m[1].split(',').map(k => k.trim().replace(/'/g, ''));
  M.URL_PARAMS.forEach(k => assert.ok(keys.includes(k), k + ' is one of the Scopes tab\'s keys'));
  assert.ok(/^run test-issue-1764-hygiene-view\.js$/m.test(fs.readFileSync(path.join(__dirname, 'test-all.sh'), 'utf8')));
}

console.log('test-issue-1764-hygiene-view.js: all passed');
