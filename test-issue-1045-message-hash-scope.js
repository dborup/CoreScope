'use strict';
// #1045: Scopes → Hygiene message counts (public/analytics-message-hash-scope.js),
// loaded with vm.createContext on the real file and a minimal DOM.
const assert = require('assert');
// Arrays built inside the vm context have another Array prototype: compare as JSON.
const same = (a, b, msg) => assert.strictEqual(JSON.stringify(a), JSON.stringify(b), msg);
const fs = require('fs');
const path = require('path');
const vm = require('vm');

class Node {
  constructor(tag) { this.tagName = tag; this.children = []; this.attrs = {}; this._text = ''; this.className = ''; this.isConnected = true; }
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
    document: { createElement: t => new Node(t), createDocumentFragment: () => new Node('#fragment') },
    setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimeout: t => { if (t) t.cleared = true; },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public/analytics-message-hash-scope.js'), 'utf8'), ctx);
  return { M: ctx.MessageHashScope, timers };
}

const counts = (o) => Object.assign({ total: 0, oneByte: 0, noScope: 0, both: 0, unknownHashSize: 0, unknownScope: 0 }, o);
function sample() {
  return {
    generatedAt: '2026-12-22T10:00:00Z', ageSeconds: 125, refreshing: false,
    windows: [
      { window: '24h', days: 1, coveredDays: 1, complete: true,
        channel: counts({ total: 4, oneByte: 1, noScope: 2, both: 1 }), direct: counts({ total: 0 }),
        all: counts({ total: 4, oneByte: 1, noScope: 2, both: 1 }), directRouted: 2 },
      { window: '7d', days: 7, coveredDays: 3.04, complete: false,
        channel: counts({ total: 8, oneByte: 2, noScope: 4, both: 1 }), direct: counts({ total: 2, oneByte: '2', noScope: 1, both: 1 }),
        all: counts({ total: 10, oneByte: 4, noScope: 5, both: 2 }), directRouted: 3 },
      { window: '30d', days: 30, coveredDays: 3.04, complete: false,
        channel: counts({ total: 8, oneByte: 2, noScope: 4, both: 1, unknownHashSize: 1 }), direct: counts({ total: 2, oneByte: 2, noScope: 1, both: 1 }),
        all: counts({ total: 10, oneByte: 4, noScope: 5, both: 2, unknownHashSize: 1 }), directRouted: 'x' },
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
same(allRows.map(r => r.key), ['total', 'oneByte', 'noScope', 'both', 'unknownHashSize'],
  'unknown hash size is its own row when any window has one; unknown scope (all zero) is hidden');
assert.strictEqual(allRows[0].cells[0].share, null, 'the total row has no share');
assert.strictEqual(allRows[1].cells[0].share, '25.0%');
assert.strictEqual(allRows[2].cells[1].share, '50.0%');
assert.strictEqual(allRows[4].cells[2].share, '10.0%');
const direct = m.groups[2].rows;
assert.strictEqual(direct[1].cells[0].share, '—', 'no messages: no share, never 0% or NaN');
assert.strictEqual(direct[1].cells[1].count, 2, 'string counts are cast at the boundary');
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
assert.ok(text.includes('Messages Sent With a 1-Byte Hash or Without a Scope'));
assert.ok(text.includes('Sent with 1-byte hash') && text.includes('No scope') && text.includes('Both'));
assert.ok(text.includes('Channel messages') && text.includes('Direct messages'));
assert.ok(text.includes('only 3 days of data'));
assert.ok(text.includes('Direct-routed messages carry no scope by design and are left out (1,234 in 30 days).'));
assert.ok(text.includes('refreshing'));
assert.ok(text.includes('previous result: <img src=x onerror=alert(1)>'), 'error text is rendered as text');
const table = all(box).find(n => n.tagName === 'table');
assert.ok(table, 'table rendered');
assert.ok(all(box).some(n => n.className === 'mhs-table-wrap'), 'the table scrolls in its own box on a phone');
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
