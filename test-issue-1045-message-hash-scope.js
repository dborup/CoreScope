'use strict';
// #1045: Scopes → Hygiene message counts (public/analytics-message-hash-scope.js),
// loaded with vm.createContext on the real file and a minimal DOM.
const assert = require('assert');
// Arrays built inside the vm context have another Array prototype: compare as JSON.
const same = (a, b, msg) => assert.strictEqual(JSON.stringify(a), JSON.stringify(b), msg);
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// #1764: the view adds buttons, bars and folds (style, listeners, contains).
class Node {
  constructor(tag) { this.tagName = tag; this.children = []; this.attrs = {}; this._text = ''; this.className = ''; this.isConnected = true; this.style = {}; }
  addEventListener() {}
  contains() { return false; }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
  set innerHTML(v) { throw new Error('innerHTML sink used'); }
  appendChild(c) {
    if (c.tagName === '#fragment') { c.children.forEach(k => this.children.push(k)); c.children = []; return c; }
    this.children.push(c); return c;
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k]; }
}
const all = n => [n, ...n.children.flatMap(all)];

function loadModule() {
  const timers = [];
  const ctx = {
    console,
    document: { createElement: t => new Node(t), createDocumentFragment: () => new Node('#fragment'), activeElement: null },
    setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimeout: t => { if (t) t.cleared = true; },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/analytics-message-hash-scope.js'), 'utf8'), ctx);
  return { M: ctx.MessageHashScope, timers };
}

// #1522: the answer's counts carry the 2-byte and 3-byte fields too.
const counts = (o) => Object.assign({ total: 0, oneByte: 0, noScope: 0, both: 0, unknownHashSize: 0, unknownScope: 0,
  twoByte: 0, threeByte: 0, twoByteNoScope: 0, threeByteNoScope: 0 }, o);
const NEW_FIELDS = ['twoByte', 'threeByte', 'twoByteNoScope', 'threeByteNoScope'];
function sample() {
  return {
    generatedAt: '2026-12-22T10:00:00Z', ageSeconds: 125, refreshing: false,
    windows: [
      { window: '24h', days: 1, coveredDays: 1, complete: true,
        channel: counts({ total: 4, oneByte: 1, noScope: 2, both: 1, twoByte: 3, twoByteNoScope: 1 }), direct: counts({ total: 0 }),
        all: counts({ total: 4, oneByte: 1, noScope: 2, both: 1, twoByte: 3, twoByteNoScope: 1 }), directRouted: 2 },
      { window: '7d', days: 7, coveredDays: 3.04, complete: false,
        channel: counts({ total: 8, oneByte: 2, noScope: 4, both: 1, twoByte: 4, twoByteNoScope: 2, threeByte: 2, threeByteNoScope: 1 }),
        direct: counts({ total: 2, oneByte: '2', noScope: 1, both: 1 }),
        all: counts({ total: 10, oneByte: 4, noScope: 5, both: 2, twoByte: 4, twoByteNoScope: 2, threeByte: 2, threeByteNoScope: 1 }), directRouted: 3 },
      { window: '30d', days: 30, coveredDays: 3.04, complete: false,
        channel: counts({ total: 8, oneByte: 2, noScope: 4, both: 1, unknownHashSize: 1, twoByte: 3, twoByteNoScope: 2, threeByte: 2, threeByteNoScope: 1 }),
        direct: counts({ total: 2, oneByte: 2, noScope: 1, both: 1 }),
        all: counts({ total: 10, oneByte: 4, noScope: 5, both: 2, unknownHashSize: 1, twoByte: 3, twoByteNoScope: 2, threeByte: 2, threeByteNoScope: 1 }), directRouted: 'x' },
    ],
  };
}

const { M, timers } = loadModule();

// Building / no data yet.
assert.strictEqual(M.buildModel({ building: true, windows: [] }).state, 'building');
assert.strictEqual(M.buildModel(null).state, 'building');
assert.strictEqual(M.buildModel({ windows: [] }).state, 'building');

// Ready: columns, honest coverage, shares of the window's total.
const m = M.buildModel(sample());
assert.strictEqual(m.state, 'ready');
same(m.columns.map(c => c.label), ['24 h', '7 days', '30 days']);
assert.strictEqual(m.columns[0].note, null, 'a fully held window has no coverage note');
assert.strictEqual(m.columns[1].note, 'only 3 days of data');
assert.strictEqual(m.columns[2].note, 'only 3 days of data');
same(m.groups.map(g => g.key), ['all', 'channel', 'direct']);
const allRows = m.groups[0].rows;
const row = (rows, key) => rows.find(r => r.key === key);
same(allRows.map(r => r.key), ['total', 'oneByte', 'both', 'twoByte', 'twoByteNoScope', 'threeByte', 'threeByteNoScope', 'noScope', 'unknownHashSize'],
  '#1522: each width with its "of these, no scope" row under it, then no scope; unknown hash size is its own row ' +
  'when any window has one; unknown scope (all zero) is hidden');
assert.strictEqual(allRows[0].cells[0].share, null, 'the total row has no share');
assert.strictEqual(row(allRows, 'oneByte').cells[0].share, '25.0%', 'a width is a share of all counted messages');
assert.strictEqual(row(allRows, 'twoByte').cells[0].share, '75.0%');
assert.strictEqual(row(allRows, 'threeByte').cells[0].share, '0.0%', 'no 3-byte messages of 4: a real 0%');
assert.strictEqual(row(allRows, 'threeByte').cells[1].share, '20.0%');
assert.strictEqual(row(allRows, 'noScope').cells[1].share, '50.0%', 'no scope is a share of all counted messages');
assert.strictEqual(row(allRows, 'unknownHashSize').cells[2].share, '10.0%');
// The "of these" rows: a share of their own width's messages, not of the total.
assert.strictEqual(row(allRows, 'both').cells[0].share, '100.0%', '1 of 1 one-byte message');
assert.strictEqual(row(allRows, 'both').cells[1].share, '50.0%', '2 of 4 one-byte messages');
assert.strictEqual(row(allRows, 'twoByteNoScope').cells[0].share, '33.3%', '1 of 3 two-byte messages');
assert.strictEqual(row(allRows, 'threeByteNoScope').cells[1].share, '50.0%', '1 of 2 three-byte messages');
assert.strictEqual(row(allRows, 'threeByteNoScope').cells[0].share, '—', 'no 3-byte messages: "—", never 0% or NaN');
assert.strictEqual(row(allRows, 'threeByteNoScope').cells[0].count, 0);
// #1522 review F3: the visible label alone says the share is of its own size.
for (const [k, n] of [['both', 1], ['twoByteNoScope', 2], ['threeByteNoScope', 3]]) {
  assert.strictEqual(row(allRows, k).sub, true, k + ' is an "of these" row');
  assert.strictEqual(row(allRows, k).label, '– of these, no scope (% of ' + n + '-byte)');
}
assert.strictEqual(row(allRows, 'both').srLabel, 'Of the 1-byte messages, no scope; share of the 1-byte messages');
assert.strictEqual(row(allRows, 'threeByteNoScope').srLabel, 'Of the 3-byte messages, no scope; share of the 3-byte messages');
same(['oneByte', 'twoByte', 'threeByte', 'noScope'].map(k => row(allRows, k).label),
  ['Sent with 1-byte hash', 'Sent with 2-byte hash', 'Sent with 3-byte hash', 'No scope']);
assert.ok(!row(allRows, 'oneByte').sub && !row(allRows, 'noScope').sub);
const direct = m.groups[2].rows;
assert.strictEqual(row(direct, 'oneByte').cells[0].share, '—', 'no messages: no share, never 0% or NaN');
assert.strictEqual(row(direct, 'both').cells[0].share, '—');
assert.strictEqual(row(direct, 'oneByte').cells[1].count, 2, 'string counts are cast at the boundary');
assert.strictEqual(row(direct, 'both').cells[1].share, '50.0%', '1 of 2 one-byte direct messages (a string count)');
assert.strictEqual(row(direct, 'twoByte').cells[1].share, '0.0%');
assert.strictEqual(row(direct, 'twoByteNoScope').cells[1].share, '—');

// #1522: an answer from an older server has no 2/3-byte fields. Its page
// shows no 2/3-byte rows, rather than zeros; the 1-byte row keeps its
// "of these" row (the old Both), as a share of the 1-byte messages.
const old = sample();
old.windows.forEach(w => ['channel', 'direct', 'all'].forEach(k => NEW_FIELDS.forEach(f => { delete w[k][f]; })));
const oldModel = M.buildModel(old);
same(oldModel.groups[0].rows.map(r => r.key), ['total', 'oneByte', 'both', 'noScope', 'unknownHashSize'], 'older answer: no 2/3-byte rows');
assert.strictEqual(row(oldModel.groups[0].rows, 'both').cells[1].share, '50.0%');
const oldBox = new Node('div'); M.render(oldBox, old);
// #1764: the line under the title recommends 2- or 3-byte hashes; no count, bar or row does.
const oldText = oldBox.textContent.replace(all(oldBox).find(n => n.className === 'mhs-lead').textContent, '');
assert.ok(!oldText.includes('2-byte') && !oldText.includes('3-byte'), 'older answer renders no 2/3-byte text');
// One window without the fields is enough to leave the rows out: no half-zero rows.
const mixed = sample(); NEW_FIELDS.forEach(f => { delete mixed.windows[1].all[f]; });
assert.ok(!M.buildModel(mixed).groups[0].rows.some(r => r.key === 'twoByte'), 'a window without the fields leaves the rows out');
assert.ok(M.buildModel(mixed).groups[1].rows.some(r => r.key === 'twoByte'), 'per kind: channel messages keep them');
assert.strictEqual(m.directRouted, 0, 'a non-numeric count reads as 0');
assert.strictEqual(m.age, '2 min ago');
// No data at all in a window.
const empty = sample(); empty.windows[2].coveredDays = 0;
assert.strictEqual(M.buildModel(empty).columns[2].note, 'no data');
const short = sample(); short.windows[1].coveredDays = 0.25;
assert.strictEqual(M.buildModel(short).columns[1].note, 'only 6 hours of data');
const oneDay = sample(); oneDay.windows[1].coveredDays = 1.02;
assert.strictEqual(M.buildModel(oneDay).columns[1].note, 'only 1 day of data');

// Channel messages kept longer than direct ones: said under the table.
assert.strictEqual(m.channelLonger, '', 'an answer without the field says nothing');
const longer = sample(); longer.windows[2].channelCoveredDays = 30;
assert.strictEqual(M.buildModel(longer).channelLonger, '30 days');
for (const [days, want] of [[3.04, ''], [3.4, ''], [3.6, '3.6 days']]) {
  const near = sample(); near.windows[2].channelCoveredDays = days;
  assert.strictEqual(M.buildModel(near).channelLonger, want, 'half a day apart is worth a note: ' + days);
}
const longBox = new Node('div'); M.render(longBox, longer);
assert.ok(longBox.textContent.includes('their counts cover up to 30 days, direct messages 3 days. "All messages" adds the two.'));

// Render: DOM only (innerHTML throws), labels and notes present, server text as text.
const box = new Node('div');
const withErr = sample(); withErr.lastError = '<img src=x onerror=alert(1)>'; withErr.refreshing = true;
withErr.windows[2].directRouted = 1234;
M.render(box, withErr);
const text = box.textContent;
assert.ok(text.includes('How messages are sent'), '#1764: the heading of the new layout');
assert.ok(!text.includes('Messages by Hash Size and Scope') && !text.includes('1-Byte Hash or Without'), 'the old headings are gone');
assert.ok(text.includes('Sent with 1-byte hash') && text.includes('Sent with 2-byte hash') && text.includes('Sent with 3-byte hash'));
assert.ok(text.includes('No scope') && text.includes('– of these, no scope'));
assert.ok(!/\bBoth\b/.test(text), 'the Both row is replaced by the 1-byte "of these" row');
assert.ok(text.includes('the share on an "of these, no scope" row under All numbers, is of that hash size\'s messages'),
  'How this is counted (#1764: the old intro) says what an "of these" share is of');
// The "of these" rows: indented (class), the visible label hidden from a
// screen reader, which reads the full label instead.
const subRows = all(box).filter(n => n.tagName === 'tr' && n.className === 'mhs-sub');
assert.strictEqual(subRows.length, 9, 'three "of these" rows in each of the three groups');
const subTh = subRows.find(r => r.attrs['data-row'] === 'twoByteNoScope').children[0];
assert.strictEqual(subTh.attrs.scope, 'row');
assert.strictEqual(subTh.children[0].attrs['aria-hidden'], 'true');
assert.strictEqual(subTh.children[0].textContent, '– of these, no scope (% of 2-byte)');
assert.strictEqual(subTh.children[0].children[0].className, 'mhs-of', '"(% of 2-byte)" in its own span that does not wrap');
assert.strictEqual(subTh.children[0].children[0].textContent, '(% of 2-byte)');
assert.strictEqual(subTh.children[1].className, 'sr-only');
assert.strictEqual(subTh.children[1].textContent, 'Of the 2-byte messages, no scope; share of the 2-byte messages');
const plainTh = all(box).find(n => n.tagName === 'tr' && n.attrs['data-row'] === 'twoByte').children[0];
assert.strictEqual(plainTh.textContent, 'Sent with 2-byte hash');
assert.strictEqual(plainTh.children.length, 0, 'a width row has a plain label');
assert.ok(text.includes('Channel messages') && text.includes('Direct messages'));
assert.ok(text.includes('only 3 days of data'));
assert.ok(text.includes('Direct-routed messages carry no scope by design and are left out (1,234 in 30 days).'));
assert.ok(text.includes('refreshing'));
assert.ok(text.includes('previous result: <img src=x onerror=alert(1)>'), 'error text is rendered as text');
const table = all(box).find(n => n.tagName === 'table');
assert.ok(table, 'table rendered');
assert.ok(all(box).some(n => n.className === 'mhs-table-wrap'), 'the table scrolls in its own box on a phone');
// #1522 review F1: not an .analytics-table, so the #206 scroll wrapper (and its
// min-width: 480px) and the column resizer in analytics.js never pick it up,
// whichever renders first; the table sizes itself to fit a phone.
assert.ok(!/(^|\s)analytics-table(\s|$)/.test(table.className), 'mhs table is not an .analytics-table: ' + table.className);
assert.ok(/(^|\s)mhs-table(\s|$)/.test(table.className));
assert.strictEqual(all(table).filter(n => n.tagName === 'tbody').length, 3);

// Building state renders a message, not a table.
const box2 = new Node('div');
M.render(box2, { building: true, windows: [] });
assert.ok(box2.textContent.includes('Counting messages'));
assert.ok(!all(box2).some(n => n.tagName === 'table'));

// load(): building schedules one retry; stop() cancels it; errors render.
(async () => {
  const calls = [];
  const box3 = new Node('div');
  await M.load(box3, (p, o) => { calls.push([p, o]); return Promise.resolve({ building: true, windows: [] }); });
  assert.deepStrictEqual(calls[0][0], '/analytics/message-hash-scope');
  assert.strictEqual(timers.length, 1);
  assert.strictEqual(timers[0].ms, 10000);
  M.stop();
  assert.ok(timers[0].cleared, 'stop() cancels the retry');

  await M.load(box3, () => Promise.resolve(sample()));
  assert.strictEqual(timers.length, 1, 'a ready answer schedules no retry');
  assert.ok(all(box3).some(n => n.tagName === 'table'));

  await M.load(box3, () => Promise.reject(new Error('HTTP 503')));
  assert.ok(box3.textContent.includes('Could not load the message counts: HTTP 503'));

  // A detached container does not keep polling.
  const box4 = new Node('div');
  let apiCalls = 0;
  await M.load(box4, () => { apiCalls++; return Promise.resolve({ building: true, windows: [] }); });
  assert.strictEqual(apiCalls, 1);
  box4.isConnected = false;
  timers[timers.length - 1].fn();
  assert.strictEqual(apiCalls, 1, 'no fetch for a container that left the page');
  box4.isConnected = true;
  const before = timers.length;
  await M.load(box4, () => { apiCalls++; return Promise.resolve({ building: true, windows: [] }); });
  timers[timers.length - 1].fn();
  assert.strictEqual(apiCalls, 3, 'the retry fetches again while the container is shown');
  assert.ok(timers.length > before);
  console.log('test-issue-1045-message-hash-scope.js: all passed');
})().catch(e => { console.error(e); process.exit(1); });
