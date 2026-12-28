#!/usr/bin/env node
/* #1645 M2 — Analytics › Automatic senders: unit tests for
 * public/analytics-automatic-senders.js, with the real url-state.js loaded
 * into the same vm context (no copies), and a small DOM for render().
 *
 * Covers:
 *   1. one row per channel and first repeater: runs of the same channel
 *      and first hop are grouped, the newest (a running one first) leads,
 *      the earlier runs sit under it; heard directly is its own row;
 *   2. the deep link (as, asstate): known values only, defaults left out,
 *      an unknown or malformed id dropped, a stopped selection widens the
 *      Running filter to All;
 *   3. the texts: period, state, channel (name only when decrypted, else
 *      "hash 7F"), first repeater (node name only from the API, else the
 *      prefix as heard), never "bot" as a fact about a row;
 *   4. coverage: how far back the list goes and that a restart rebuilds it,
 *      warming up, truncated, coverage reduced, empty;
 *   5. render(): names from the network only through textContent (a
 *      hostile name stays text), sender names capped at 32 characters and 3
 *      per entry, links only from well-formed keys and hashes, one request,
 *      the URL kept canonical;
 *   6. off: no request at all while the server says the feature is off;
 *      a 404 and a 503 say so;
 *   7. analytics.js: the tab button is hidden until /api/config/client
 *      says the feature is on, and its URL keys are owned by the tab;
 *   8. no HTML built from data, no hardcoded colour in the new code.
 *
 * Usage: node test-1645-automatic-senders.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let passed = 0, failed = 0;
const pending = [];
function test(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      pending.push(r.then(() => { passed++; console.log('  ✓ ' + name); },
        e => { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }));
      return;
    }
    passed++; console.log('  ✓ ' + name);
  } catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function eq(a, b, m) { const x = JSON.stringify(a), y = JSON.stringify(b); assert.ok(x === y, (m ? m + ': ' : '') + x + ' !== ' + y); }

// ---- a small DOM, enough for createElement + textContent rendering ----
function makeDoc() {
  class Node {
    constructor(tag) {
      this.tagName = tag ? tag.toUpperCase() : '#text';
      this.children = []; this.parentNode = null; this._text = ''; this.attrs = {};
      this.dataset = {}; this.listeners = {}; this.className = ''; this.hidden = false;
      const self = this;
      this.classList = {
        add(c) { const s = new Set(self.className.split(/\s+/).filter(Boolean)); s.add(c); self.className = Array.from(s).join(' '); },
        remove(c) { self.className = self.className.split(/\s+/).filter(x => x && x !== c).join(' '); },
        contains(c) { return self.className.split(/\s+/).indexOf(c) >= 0; },
        toggle(c, on) { if (on === undefined) on = !this.contains(c); if (on) this.add(c); else this.remove(c); return on; },
      };
    }
    get isConnected() { let n = this; while (n.parentNode) n = n.parentNode; return n === doc.body; }
    appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; }
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c; }
    insertBefore(c, ref) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; const i = this.children.indexOf(ref); this.children.splice(i < 0 ? this.children.length : i, 0, c); return c; }
    get firstChild() { return this.children[0] || null; }
    set textContent(v) { this.children.forEach(c => { c.parentNode = null; }); this.children = []; this._text = String(v); }
    get textContent() { return this.tagName === '#text' ? this._text : this._text + this.children.map(c => c.textContent).join(''); }
    set innerHTML(v) { throw new Error('innerHTML used: ' + String(v).slice(0, 60)); }
    setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'class') this.className = String(v); }
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
    removeAttribute(k) { delete this.attrs[k]; }
    addEventListener(t, f) { (this.listeners[t] = this.listeners[t] || []).push(f); }
    dispatch(t) { (this.listeners[t] || []).forEach(f => f({ type: t, target: this, preventDefault() {} })); }
    click() { this.dispatch('click'); }
    focus() { doc.activeElement = this; }
    scrollIntoView(o) { doc.scrolled.push([this, o]); }
    all(pred, out) { out = out || []; this.children.forEach(c => { if (pred(c)) out.push(c); c.all(pred, out); }); return out; }
    byClass(c) { return this.all(n => n.classList && n.classList.contains(c)); }
    byTag(t) { return this.all(n => n.tagName === t.toUpperCase()); }
    // Only a single class selector (".x"), which is all the page uses.
    querySelectorAll(sel) { if (!/^\.[\w-]+$/.test(sel)) throw new Error('selector not supported: ' + sel); return this.byClass(sel.slice(1)); }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    createTHead() { return this.appendChild(new Node('thead')); }
    createTBody() { return this.appendChild(new Node('tbody')); }
    insertRow() { return this.appendChild(new Node('tr')); }
  }
  const doc = {
    body: new Node('body'),
    activeElement: null,
    scrolled: [],
    createElement(t) { return new Node(t); },
    createTextNode(t) { const n = new Node(null); n._text = String(t); return n; },
  };
  return doc;
}

const doc = makeDoc();
const ctx = { console, Math, JSON, Object, Array, String, Number, Date, isFinite, Intl, URLSearchParams, Promise, setTimeout,
  location: { hash: '' }, document: doc };
ctx.window = ctx;
vm.createContext(ctx);
for (const f of ['url-state.js', 'analytics-automatic-senders.js']) {
  const p = path.join(__dirname, 'public', f);
  vm.runInContext(fs.readFileSync(p, 'utf8'), ctx, { filename: p });
}
const AS = ctx.AnalyticsAutomaticSenders;
assert.ok(AS, 'window.AnalyticsAutomaticSenders is defined');

const K = (b, fill) => b + fill.repeat(31);
const ID = n => String(n).padStart(32, '0');
const T = h => new Date(Date.UTC(2026, 11, 17, 0, 0, 0) + h * 3600e3).toISOString().replace('.000Z', 'Z');
function entry(o) {
  return Object.assign({ id: ID(1), channelHash: '22', heardDirectly: false, firstHop: '68CE', periodSec: 600, jitterSec: 1,
    messages: 40, typicalBytes: 99, since: T(0), lastSeen: T(10), running: false, breaks: 0, samplePackets: [] }, o);
}
// The 59-minute sender of the issue's replay: five runs on one key, the
// newest running; one other channel behind the same repeater; one heard
// directly; one with a named first-hop node and a decrypted channel.
const DATA = {
  warmingUp: false, coverageFrom: T(-24), generatedAt: T(200), truncated: false, coverageReduced: false,
  rule: { minPeriodSec: 60, maxPeriodSec: 3600, minPulses: 8, maxChance: 0.01, excludedHashes: ['81'] },
  entries: [
    entry({ id: ID(5), channelHash: 'EE', firstHop: 'F9EA5E', periodSec: 3540, messages: 30, since: T(150), lastSeen: T(190), running: true, breaks: 1 }),
    entry({ id: ID(9), channelHash: '7F', channelName: '#weather', firstHop: '68CE', firstHopNode: { publicKey: K('68', 'ce'), name: 'RPT-Hill' },
      periodSec: 1800, messages: 312, since: T(3), lastSeen: T(185), running: true,
      senders: [{ name: 'WX-Station', messages: 312 }], samplePackets: ['a1b2c3d4e5f60718', 'not-a-hash!'] }),
    entry({ id: ID(4), channelHash: 'EE', firstHop: 'F9EA5E', periodSec: 3560, messages: 12, since: T(110), lastSeen: T(130), stoppedAt: T(131) }),
    entry({ id: ID(3), channelHash: 'EE', firstHop: 'F9EA5E', periodSec: 3540, messages: 14, since: T(80), lastSeen: T(100), stoppedAt: T(101) }),
    entry({ id: ID(7), channelHash: '22', heardDirectly: true, firstHop: '', periodSec: 300, messages: 287, since: T(30), lastSeen: T(95), stoppedAt: T(96) }),
    entry({ id: ID(2), channelHash: 'EE', firstHop: 'F9EA5E', periodSec: 3540, messages: 10, since: T(40), lastSeen: T(60), stoppedAt: T(61) }),
    entry({ id: ID(1), channelHash: 'EE', firstHop: 'f9ea5e', periodSec: 3540, messages: 9, since: T(5), lastSeen: T(25), stoppedAt: T(26) }),
    entry({ id: ID(8), channelHash: '22', firstHop: '0284', periodSec: 600, messages: 46, since: T(20), lastSeen: T(21), stoppedAt: T(22) }),
  ],
};

console.log('\n=== #1645 M2: Automatic senders ===');

// ---- 1. grouping ----
test('one row per stream (here a channel and first repeater), newest run leads', () => {
  const g = AS.groupEntries(DATA.entries);
  eq(g.map(x => x.head.id), [ID(5), ID(9), ID(7), ID(8)], 'running rows first, then by last seen');
  const ee = g[0];
  eq(ee.runs.map(r => r.id), [ID(5), ID(4), ID(3), ID(2), ID(1)], 'the five runs of the 59-minute sender, newest first');
  assert.strictEqual(ee.running, true);
  assert.strictEqual(ee.messages, 30 + 12 + 14 + 10 + 9, 'messages over every run');
  // The prefix is compared case-insensitively: f9ea5e joins F9EA5E.
  assert.strictEqual(g.length, 4);
});
test('heard directly is its own row, never merged with a first repeater', () => {
  const g = AS.groupEntries([entry({ id: ID(1), heardDirectly: true, firstHop: '' }), entry({ id: ID(2), firstHop: '22' })]);
  assert.strictEqual(g.length, 2);
});
test('a running run leads even when a stopped one was seen later', () => {
  const g = AS.groupEntries([entry({ id: ID(1), lastSeen: T(50) }), entry({ id: ID(2), running: true, lastSeen: T(40) })]);
  assert.strictEqual(g.length, 1);
  assert.strictEqual(g[0].head.id, ID(2));
  assert.strictEqual(g[0].running, true);
});
test('a missing or broken entries list gives no rows', () => {
  eq(AS.groupEntries(null), []);
  eq(AS.groupEntries([null, 5, 'x']).length, 0);
});

// ---- 2. deep link ----
test('parseView: known values only', () => {
  eq(AS.parseView({}), { state: 'all', id: '' });
  eq(AS.parseView({ asstate: 'running', as: ID(5) }), { state: 'running', id: ID(5) });
  eq(AS.parseView({ asstate: 'bogus', as: '"><img>' }), { state: 'all', id: '' });
  eq(AS.parseView({ as: 'AB'.repeat(16) }), { state: 'all', id: '' }, 'ids are lower-case hex as the API sends them');
});
test('viewParams: defaults left out', () => {
  eq(AS.viewParams({ state: 'all', id: '' }), { asstate: '', as: '' });
  eq(AS.viewParams({ state: 'running', id: ID(9) }), { asstate: 'running', as: ID(9) });
});
test('resolveView: an unknown id is dropped, a stopped selection widens Running to All', () => {
  const groups = AS.groupEntries(DATA.entries);
  eq(AS.resolveView({ state: 'running', id: ID(99) }, groups), { state: 'running', id: '' });
  eq(AS.resolveView({ state: 'running', id: ID(8) }, groups), { state: 'all', id: ID(8) });
  eq(AS.resolveView({ state: 'running', id: ID(3) }, groups), { state: 'running', id: ID(3) }, 'an earlier run of a running row stays');
});

// ---- 3. texts ----
test('period text', () => {
  eq([60, 90, 600, 1790, 3540, 3600].map(AS.periodText), ['1 min', '2 min', '10 min', '30 min', '59 min', '1 h']);
  eq(AS.periodText(0), '—');
});
test('channel: name only when decrypted, else the hash', () => {
  eq(AS.channelText(entry({ channelHash: '7f' })), 'hash 7F');
  eq(AS.channelText(entry({ channelHash: '7F', channelName: '#weather' })), '#weather');
});
test('first repeater: the node only from the API, else the prefix as heard', () => {
  eq(AS.hopModel(entry({ firstHop: '68ce' })), { text: '68CE', node: null });
  eq(AS.hopModel(entry({ heardDirectly: true, firstHop: '' })), { text: 'heard directly', node: null });
  const m = AS.hopModel(entry({ firstHop: '68CE', firstHopNode: { publicKey: K('68', 'ce'), name: 'RPT-Hill' } }));
  eq(m.text, '68CE'); eq(m.node, { name: 'RPT-Hill', href: '#/nodes/' + K('68', 'ce') });
  eq(AS.hopModel(entry({ firstHop: '68CE', firstHopNode: { publicKey: 'javascript:x', name: 'Bad' } })).node, null, 'no link from a non-key');
});
test('state text says running or stopped, and breaks', () => {
  const fmt = iso => 'T' + iso.slice(11, 16);
  eq(AS.stateText(entry({ running: true, breaks: 0 }), fmt), 'running');
  eq(AS.stateText(entry({ running: true, breaks: 4 }), fmt), 'running, 4 breaks');
  eq(AS.stateText(entry({ running: false, breaks: 1, stoppedAt: T(2) }), fmt), 'stopped T02:00, 1 break');
});
test('sender names are capped at 32 characters and 3 per entry', () => {
  const long = 'N'.repeat(40);
  const s = AS.senderList(entry({ senders: [{ name: long, messages: 9 }, { name: 'b', messages: 3 }, { name: 'c', messages: 2 }, { name: 'd', messages: 1 }] }));
  eq(s.length, 3);
  eq(Array.from(s[0].name).length, 32);
  assert.ok(s[0].name.endsWith('…'));
  eq(s[1], { name: 'b', messages: 3 });
});

// ---- 4. model ----
test('model: counts, coverage and the restart sentence', () => {
  const m = AS.buildModel(DATA, { state: 'all', id: '' }, iso => iso);
  eq(m.counts, { running: 2, all: 4 });
  eq(m.groups.length, 4);
  assert.ok(m.coverage.indexOf('Seen since ' + T(-24)) === 0, m.coverage);
  assert.ok(/restart rebuilds it from the packets the server holds/.test(m.coverage), m.coverage);
  eq(m.notes, []);
  const r = AS.buildModel(DATA, { state: 'running', id: '' }, iso => iso);
  eq(r.groups.map(g => g.head.id), [ID(5), ID(9)]);
});
test('model: warming up, truncated and coverage reduced say so', () => {
  const m = AS.buildModel(Object.assign({}, DATA, { warmingUp: true, truncated: true, coverageReduced: true }), { state: 'all', id: '' }, iso => iso);
  eq(m.notes.length, 3);
  assert.ok(/rebuilding/.test(m.notes[0]));
  assert.ok(/full/.test(m.notes[1]));
  assert.ok(/limit/.test(m.notes[2]));
});
test('model: empty and no coverage yet', () => {
  const m = AS.buildModel({ entries: [], rule: DATA.rule, coverageFrom: '' }, { state: 'all', id: '' }, iso => iso);
  eq(m.groups, []);
  assert.ok(/not seen any data yet/.test(m.coverage), m.coverage);
  assert.ok(m.empty.length > 0);
  const r = AS.buildModel(Object.assign({}, DATA, { entries: [DATA.entries[7]] }), { state: 'running', id: '' }, iso => iso);
  assert.ok(/running now/.test(r.empty), r.empty);
});
test('wording: a row never calls its sender a bot', () => {
  const m = AS.buildModel(DATA, { state: 'all', id: '' }, iso => iso);
  const rowText = JSON.stringify(m.groups.map(g => [AS.channelText(g.head), AS.hopModel(g.head).text, AS.stateText(g.head, x => x)]));
  assert.ok(!/\bbot/i.test(rowText), rowText);
  assert.ok(/steady rhythm/.test(AS.INTRO), AS.INTRO);
  assert.ok(/not proof/.test(AS.INTRO), AS.INTRO);
});
test('rule text: the values in force and the excluded hashes', () => {
  const t = AS.ruleText(DATA.rule);
  assert.ok(/8 messages/.test(t) && /1 min/.test(t) && /1 h/.test(t) && /0\.01/.test(t) && /81/.test(t), t);
  assert.ok(/1 in 256/.test(t), t);
});
test('#1794: groupId groups runs: one id is one row whatever the first repeater; two ids are two rows', () => {
  const one = AS.groupEntries([entry({ id: ID(2), groupId: ID(1), firstHop: '2222', running: true }), entry({ id: ID(1), groupId: ID(1), firstHop: '1111' })]);
  eq(one.length, 1);
  eq(one[0].runs.map(r => r.id), [ID(2), ID(1)]);
  eq(AS.groupEntries([entry({ id: ID(1), groupId: ID(1), firstHop: '68CE' }), entry({ id: ID(2), groupId: ID(2), firstHop: '68CE' })]).length, 2);
  // an older server without groupId: channel, first repeater and route, as before
  eq(AS.groupEntries([entry({ id: ID(1), firstHop: '68CE' }), entry({ id: ID(2), firstHop: '68CE' })]).length, 1);
  // a malformed groupId is ignored
  eq(AS.groupEntries([entry({ id: ID(1), groupId: 'x', firstHop: '68CE' }), entry({ id: ID(2), groupId: 'y', firstHop: '68CE' })]).length, 1);
});
test('#1794 rule text: a decrypted channel has one row per sender name; the old limit only where not decrypted', () => {
  const t = AS.ruleText(DATA.rule);
  assert.ok(/decrypted here, a row is one sender name/.test(t), t);
  assert.ok(/most of its messages first/.test(t), t);
  assert.ok(/not decrypted here, two senders behind the same repeater/.test(t), t);
  assert.ok(!/A rhythm that drifts by more than a few seconds, or two senders behind the same repeater on one channel, may not be found/.test(t), t);
});

// ---- 5./6. render ----
function mount() { const el = doc.createElement('div'); doc.body.appendChild(el); return el; }
function texts(el) { return el.textContent.replace(/\s+/g, ' '); }
const hostile = '<img src=x onerror="window.__asXss=1">';

test('render: one request, the rows, the URL kept canonical', async () => {
  const el = mount();
  const calls = [];
  let hash = '#/analytics?tab=automatic-senders&as=' + ID(99) + '&asstate=running';
  await AS.render(el, (p, o) => { calls.push([p, o]); return Promise.resolve(DATA); }, () => true, {
    enabled: () => Promise.resolve(true), getHash: () => hash, setHash: h => { hash = h; }, urlState: ctx.URLState, fmt: iso => iso,
  });
  eq(calls.length, 1); eq(calls[0][0], '/analytics/automatic-senders');
  eq(hash, '#/analytics?tab=automatic-senders&asstate=running', 'the unknown id leaves the URL');
  const rows = el.byClass('as-row');
  eq(rows.map(r => r.dataset.id), [ID(5), ID(9)]);
  assert.ok(/Seen since/.test(texts(el)));
  assert.ok(/RPT-Hill/.test(texts(el)) && /#weather/.test(texts(el)) && /hash EE/.test(texts(el)));
  // The filter switch: All shows the stopped rows and updates the URL.
  const allBtn = el.byClass('as-filter-btn').filter(b => b.dataset.state === 'all')[0];
  allBtn.click();
  eq(el.byClass('as-row').length, 4);
  eq(hash, '#/analytics?tab=automatic-senders');
  // Opening a row shows its earlier runs and puts its id in the URL.
  const toggle = el.byClass('as-row')[0].byClass('as-toggle')[0];
  toggle.click();
  eq(hash, '#/analytics?tab=automatic-senders&as=' + ID(5));
  eq(el.byClass('as-row')[0].byClass('as-toggle')[0].getAttribute('aria-expanded'), 'true', 'redrawn open');
  const runs = el.byClass('as-run');
  eq(runs.map(r => r.dataset.id), [ID(5), ID(4), ID(3), ID(2), ID(1)]);
  // Picking an earlier run selects it.
  runs[2].byTag('button')[0].click();
  eq(hash, '#/analytics?tab=automatic-senders&as=' + ID(3));
  eq(el.byClass('as-run').filter(r => r.getAttribute('aria-current') === 'true').map(r => r.dataset.id), [ID(3)]);
});

test('render: names stay text, links only from well-formed keys and hashes', async () => {
  const el = mount();
  const d = Object.assign({}, DATA, { entries: [entry({ id: ID(1), running: true, channelName: hostile, firstHopNode: { publicKey: K('68', 'ce'), name: hostile },
    senders: [{ name: hostile, messages: 3 }], samplePackets: ['a1b2c3d4e5f60718', 'javascript:alert(1)'] })] });
  let hash = '#/analytics?tab=automatic-senders&as=' + ID(1);
  await AS.render(el, () => Promise.resolve(d), () => true, {
    enabled: () => Promise.resolve(true), getHash: () => hash, setHash: h => { hash = h; }, urlState: ctx.URLState, fmt: iso => iso,
  });
  assert.ok(texts(el).indexOf(hostile.slice(0, 32 - 1)) >= 0, 'the hostile name is shown as text');
  const links = el.byTag('a').map(a => a.href);
  assert.ok(links.indexOf('#/nodes/' + K('68', 'ce')) >= 0, links.join(' '));
  assert.ok(links.indexOf('#/packets/a1b2c3d4e5f60718') >= 0, links.join(' '));
  // The one fixed link leads to the Wardriving tab.
  assert.ok(links.every(h => h === '#/analytics?tab=wardriving' || /^#\/(nodes|packets)\/[0-9a-f]+$/.test(h)), links.join(' '));
  assert.strictEqual(ctx.__asXss, undefined);
});

test('render: off makes no request and says so', async () => {
  const el = mount();
  let calls = 0;
  await AS.render(el, () => { calls++; return Promise.resolve(DATA); }, () => true, { enabled: () => Promise.resolve(false), getHash: () => '', setHash() {} });
  eq(calls, 0);
  assert.ok(/not switched on/.test(texts(el)), texts(el));
});
test('render: the default enabled() reads the client config flag', async () => {
  const el = mount();
  let calls = 0;
  ctx.MeshConfigReady = Promise.resolve();
  ctx.MC_AUTOMATIC_SENDERS = undefined;
  await AS.render(el, () => { calls++; return Promise.resolve(DATA); }, () => true, { getHash: () => '', setHash() {} });
  eq(calls, 0, 'flag missing: no request');
  ctx.MC_AUTOMATIC_SENDERS = true;
  await AS.render(el, () => { calls++; return Promise.resolve(DATA); }, () => true, { getHash: () => '', setHash() {}, fmt: x => x });
  eq(calls, 1, 'flag on: one request');
});
test('render: 404 and 503 texts', async () => {
  eq(/switched off/.test(AS.errorText({ status: 404 })), true);
  eq(/rebuilding|not ready/.test(AS.errorText({ status: 503 })), true);
  const el = mount();
  await AS.render(el, () => Promise.reject({ status: 404 }), () => true, { enabled: () => Promise.resolve(true), getHash: () => '', setHash() {} });
  assert.ok(/switched off/.test(texts(el)), texts(el));
});
test('render: an answer after leaving the tab is dropped', async () => {
  const el = mount();
  el.appendChild(doc.createTextNode('keep'));
  await AS.render(el, () => Promise.resolve(DATA), () => false, { enabled: () => Promise.resolve(true), getHash: () => '', setHash() {} });
  assert.ok(!/Seen since/.test(texts(el)), texts(el));
});

// ---- review of PR 1698: F1, F2 and the nits ----
const fmtId = iso => iso;
function renderWith(d, hash0) {
  const el = mount();
  const st = { hash: hash0 || '#/analytics?tab=automatic-senders', el };
  return AS.render(el, () => Promise.resolve(d), () => true, {
    enabled: () => Promise.resolve(true), getHash: () => st.hash, setHash: h => { st.hash = h; }, urlState: ctx.URLState, fmt: fmtId,
  }).then(() => st);
}
const withEntries = entries => Object.assign({}, DATA, { entries });

test('F1: a flood and a scoped sender on one channel and first repeater are two rows', () => {
  const g = AS.groupEntries([entry({ id: ID(1), running: true, routeClass: 'flood' }), entry({ id: ID(2), running: true, routeClass: 'tflood', periodSec: 420 })]);
  eq(g.length, 2);
  eq(g.map(x => x.runs.length), [1, 1]);
  // An older server sends no routeClass: the runs still group.
  eq(AS.groupEntries([entry({ id: ID(1) }), entry({ id: ID(2) })]).length, 1);
});
test('#1799 review F3: a row says its one sender name under the channel; none without a name or with several', async () => {
  const st = await renderWith(withEntries([
    entry({ id: ID(1), running: true, channelName: '#bots', senders: [{ name: '\u202EOne<b>', messages: 9 }] }),
    entry({ id: ID(2), groupId: ID(2), channelName: '#bots', senders: [{ name: 'Two', messages: 9 }], lastSeen: T(9) }),
    entry({ id: ID(3), channelHash: '7F', firstHop: '0101', senders: [{ name: 'A', messages: 5 }, { name: 'B', messages: 4 }], lastSeen: T(8) }),
    entry({ id: ID(4), channelHash: '33', lastSeen: T(7) }),
  ]));
  const rows = st.el.byClass('as-row');
  eq(rows.map(r => r.byClass('as-from').map(f => f.textContent)), [['from One<b>'], ['from Two'], [], []]);
  eq(rows[0].byClass('as-from')[0].byTag('bdi').length, 1);
  const label = i => rows[i].byClass('as-toggle')[0].getAttribute('aria-label');
  eq(label(0), 'Show details and runs of \u2068#bots\u2069 from \u2068One<b>\u2069');
  eq(label(3), 'Show details and runs of \u2068hash 33\u2069');
});
test('#1799 review F1: the rule text says what a shared or a changed name does', () => {
  const t = AS.ruleText(DATA.rule);
  assert.ok(/same name on one channel count as one/.test(t) && /changes its name starts a new row/.test(t), t);
});
test('F1: "scoped" in plain words for tflood and tdirect, "route unclear" for mixed and unknown (#1735 R1), nothing otherwise', () => {
  eq(['tflood', 'tdirect', 'flood', 'direct', 'mixed', 'unknown', undefined, 'TFLOOD'].map(rc => AS.routeText(entry({ routeClass: rc }))),
    ['scoped', 'scoped', '', '', 'route unclear', 'route unclear', '', '']);
});
test('F1: Running counts running senders, not rows', () => {
  const m = AS.buildModel(withEntries([
    entry({ id: ID(1), running: true, routeClass: 'flood' }), entry({ id: ID(2), running: true, routeClass: 'tflood' }),
    entry({ id: ID(3), running: false, routeClass: 'flood', lastSeen: T(5) }),
  ]), { state: 'all', id: '' }, fmtId);
  eq(m.counts, { running: 2, all: 2 });
  // Two running runs that fall in one row (a direct key of another route
  // kind) are two running senders.
  const two = AS.buildModel(withEntries([entry({ id: ID(1), running: true, heardDirectly: true, firstHop: '' }),
    entry({ id: ID(2), running: true, heardDirectly: true, firstHop: '' })]), { state: 'running', id: '' }, fmtId);
  eq([two.counts.running, two.groups.length], [2, 1]);
});
test('#wardriving left out: named in the rule text, with a link to its tab; neither when it is not excluded', async () => {
  const crypto = require('crypto');
  const sha = b => crypto.createHash('sha256').update(b).digest();
  eq(sha(sha('#wardriving').subarray(0, 16))[0].toString(16), '81', 'the hash byte of #wardriving');
  assert.ok(/Left out: channel hash 81 \(#wardriving\), 7F\./.test(AS.ruleText(Object.assign({}, DATA.rule, { excludedHashes: ['81', '7f'] }))));
  assert.ok(!/#wardriving/.test(AS.ruleText(Object.assign({}, DATA.rule, { excludedHashes: ['7F'] }))));
  const on = (await renderWith(DATA)).el.byClass('as-wardriving');
  eq(on.length, 1);
  eq(on[0].textContent, 'Wardriving messages (#wardriving) are left out here. They are on the Wardriving tab.');
  eq(on[0].byTag('a')[0].href, '#/analytics?tab=wardriving');
  for (const excludedHashes of [['7F'], [], undefined]) {
    const st = await renderWith(Object.assign({}, DATA, { rule: Object.assign({}, DATA.rule, { excludedHashes }) }));
    eq(st.el.byClass('as-wardriving').length, 0);
  }
});
test('F1: the row and its More button say scoped; the rule text says why', async () => {
  const st = await renderWith(withEntries([entry({ id: ID(1), running: true, routeClass: 'flood' }),
    entry({ id: ID(2), running: true, routeClass: 'tflood', lastSeen: T(9) })]));
  const rows = st.el.byClass('as-row');
  eq(rows.map(r => r.dataset.id), [ID(1), ID(2)]);
  assert.ok(!/scoped/.test(texts(rows[0])), texts(rows[0]));
  assert.ok(/scoped/.test(rows[1].byClass('as-channel')[0].textContent), texts(rows[1]));
  assert.ok(/, scoped/.test(rows[1].byClass('as-toggle')[0].getAttribute('aria-label')));
  assert.ok(!/scoped/.test(rows[0].byClass('as-toggle')[0].getAttribute('aria-label')));
  assert.ok(/Running \(2\)/.test(texts(st.el)), texts(st.el));
  assert.ok(/scoped/.test(AS.ruleText(DATA.rule)), AS.ruleText(DATA.rule));
});

test('F2: while warming up an id no row holds yet stays in the URL', async () => {
  const hash = '#/analytics?tab=automatic-senders&as=' + ID(99);
  const st = await renderWith(Object.assign({}, DATA, { warmingUp: true }), hash);
  eq(st.hash, hash, 'as kept while warming up');
  eq(st.el.byClass('as-detail').length, 0, 'nothing opened');
  // Running keeps it too, the list is still incomplete.
  st.el.byClass('as-filter-btn').filter(b => b.dataset.state === 'running')[0].click();
  eq(st.hash, hash + '&asstate=running');
  eq(AS.resolveView({ state: 'running', id: ID(99) }, AS.groupEntries(DATA.entries), true), { state: 'running', id: ID(99) });
  // Once warm, it is dropped as before.
  const done = await renderWith(DATA, hash);
  eq(done.hash, '#/analytics?tab=automatic-senders');
});

test('N1: Since is when the row\'s first run began, next to the total over all runs', async () => {
  const st = await renderWith(DATA);
  const ee = st.el.byClass('as-row').filter(r => r.dataset.id === ID(5))[0];
  eq(ee.byClass('as-since')[0].textContent, T(5), 'the oldest run of EE/F9EA5E began at T(5)');
  eq(st.el.byClass('as-row').filter(r => r.dataset.id === ID(9))[0].byClass('as-since')[0].textContent, T(3));
});
test('N2: the More button\'s name caps the channel name and isolates it', async () => {
  const evil = '‮evil' + 'x'.repeat(200);
  const st = await renderWith(withEntries([entry({ id: ID(1), channelName: evil })]));
  const label = st.el.byClass('as-toggle')[0].getAttribute('aria-label');
  const m = /⁨([^⁩]*)⁩/.exec(label);
  assert.ok(m, 'isolated: ' + JSON.stringify(label));
  eq(Array.from(m[1]).length, 32);
  assert.ok(m[1].endsWith('…'));
});
test('N3/N6: focus returns to the redrawn toggle and run, also for an id a selector cannot hold', async () => {
  const odd = 'x"] .y, [a="b';
  const st = await renderWith(withEntries([entry({ id: odd, running: true }), entry({ id: ID(2), lastSeen: T(5) })]));
  st.el.byClass('as-toggle')[0].click();
  const t = doc.activeElement;
  assert.ok(t && t.classList.contains('as-toggle') && t.dataset.id === odd && t.getAttribute('aria-expanded') === 'true', 'focus on the open toggle');
  assert.ok(t.isConnected, 'the redrawn button, not the removed one');
  st.el.byClass('as-run')[1].byTag('button')[0].click();
  const r = doc.activeElement;
  assert.ok(r && r.classList.contains('as-run-btn') && r.getAttribute('aria-pressed') === 'true' && r.isConnected, 'focus on the picked run');
  eq(r.dataset.id, ID(2));
});
test('N4: opening a row scrolls its detail into view; picking a run or closing does not', async () => {
  const st = await renderWith(DATA);
  doc.scrolled.length = 0;
  st.el.byClass('as-toggle')[3].click();
  eq(doc.scrolled.length, 1);
  assert.ok(doc.scrolled[0][0].classList.contains('as-detail'));
  eq(doc.scrolled[0][1], { block: 'nearest' });
  st.el.byClass('as-detail')[0].byClass('as-run-btn')[0].click();
  eq(doc.scrolled.length, 1, 'no scroll when a run is picked');
  st.el.byClass('as-toggle')[3].click();
  eq(doc.scrolled.length, 1, 'no scroll on close');
});
test('N6: groups are sorted by the page, whatever order the API sends', () => {
  const g = AS.groupEntries([entry({ id: ID(1), channelHash: 'AA', lastSeen: T(1) }), entry({ id: ID(2), channelHash: 'BB', lastSeen: T(9) }),
    entry({ id: ID(3), channelHash: 'CC', lastSeen: T(2), running: true })]);
  eq(g.map(x => x.head.id), [ID(3), ID(2), ID(1)]);
});
test('N6: a name is cut by whole characters, never inside a surrogate pair', () => {
  const s = AS.senderList(entry({ senders: [{ name: '😀'.repeat(40), messages: 1 }] }))[0].name;
  eq(Array.from(s).length, 32);
  eq(s, '😀'.repeat(31) + '…');
});
test('N6: heard directly never joins the same prefix heard through a repeater', () => {
  eq(AS.groupEntries([entry({ id: ID(1), heardDirectly: true, firstHop: '68CE' }), entry({ id: ID(2), firstHop: '68CE' })]).length, 2);
});
test('N6: the channel hash is compared without case', () => {
  eq(AS.groupEntries([entry({ id: ID(1), channelHash: 'ee' }), entry({ id: ID(2), channelHash: 'EE' })]).length, 1);
});
test('N6: Running with a stopped run selected clears the selection and stays on Running', async () => {
  const st = await renderWith(DATA, '#/analytics?tab=automatic-senders&as=' + ID(8));
  eq(st.el.byClass('as-detail').length, 1);
  st.el.byClass('as-filter-btn').filter(b => b.dataset.state === 'running')[0].click();
  eq(st.hash, '#/analytics?tab=automatic-senders&asstate=running');
  eq(st.el.byClass('as-detail').length, 0);
  eq(st.el.byClass('as-filter-btn').filter(b => b.dataset.state === 'running')[0].getAttribute('aria-pressed'), 'true');
});

// ---- #1735: R1–R4 from the second review of PR 1698 ----
test('#1735 R1: a mixed or unknown route is labelled, so it never reads as a second, unscoped sender', () => {
  eq(['mixed', 'unknown'].map(rc => AS.routeText(entry({ routeClass: rc }))), ['route unclear', 'route unclear']);
  // An older server sends no routeClass: no word, as before.
  eq(AS.routeText(entry({})), '');
  const guide = fs.readFileSync(path.join(__dirname, 'docs', 'user-guide', 'analytics.md'), 'utf8');
  assert.ok(/\*\*route unclear\*\*/.test(guide), 'the guide explains route unclear');
});
test('#1735 R1: the mixed row and its More button say route unclear', async () => {
  const st = await renderWith(withEntries([entry({ id: ID(1), running: true, routeClass: 'tflood' }),
    entry({ id: ID(2), running: true, routeClass: 'mixed', lastSeen: T(9) })]));
  const mixed = st.el.byClass('as-row').filter(r => r.dataset.id === ID(2))[0];
  assert.ok(/route unclear/.test(mixed.byClass('as-channel')[0].textContent), texts(mixed));
  assert.ok(/, route unclear$/.test(mixed.byClass('as-toggle')[0].getAttribute('aria-label')));
});
const BIDI = /[‪-‮⁦-⁩]/;
test('#1735 R2: direction marks are removed from the channel name in the More button\'s name', async () => {
  const names = ['#x⁩‮after-pdi', '‪a‫b‬c‭d‮e⁦f⁧g⁨h⁩i'];
  for (const name of names) {
    const st = await renderWith(withEntries([entry({ id: ID(1), channelName: name, routeClass: 'tflood' })]));
    const label = st.el.byClass('as-toggle')[0].getAttribute('aria-label');
    eq([(label.match(/⁨/g) || []).length, (label.match(/⁩/g) || []).length], [1, 1], JSON.stringify(label));
    const inner = /⁨([^⁩]*)⁩/.exec(label)[1];
    assert.ok(!BIDI.test(inner), JSON.stringify(inner));
    assert.ok(/, scoped$/.test(label), 'the route word stays outside the isolate: ' + JSON.stringify(label));
  }
  // The name itself is otherwise kept: only the marks go.
  const st = await renderWith(withEntries([entry({ id: ID(1), channelName: '#x⁩‮after-pdi' })]));
  assert.ok(st.el.byClass('as-toggle')[0].getAttribute('aria-label').includes('⁨#xafter-pdi⁩'));
});
test('#1735 R2: the shown channel and sender names carry no direction marks either', async () => {
  const st = await renderWith(withEntries([entry({ id: ID(1), channelName: '#x\u2069\u202Eafter-pdi' })]));
  const texts = st.el.byTag('bdi').map((b) => b.textContent);
  assert.ok(texts.includes('#xafter-pdi'), JSON.stringify(texts));
  assert.ok(texts.every((t) => !BIDI.test(t)), JSON.stringify(texts));
});
test('#1735 R3: a long name is cut by whole characters, so a joined emoji stays whole', async () => {
  const family = '\u{1F468}‍\u{1F469}‍\u{1F467}';
  const name = '#' + 'a'.repeat(29) + family + 'tail';
  const st = await renderWith(withEntries([entry({ id: ID(1), channelName: name, senders: [{ name, messages: 1 }] })]));
  const want = '#' + 'a'.repeat(29) + family + '…';
  eq(st.el.byClass('as-channel')[0].byTag('bdi')[0].textContent, want, 'the cell');
  assert.ok(st.el.byClass('as-toggle')[0].getAttribute('aria-label').includes('⁨' + want + '⁩'), 'the label');
  eq(AS.senderList(entry({ senders: [{ name, messages: 1 }] }))[0].name, want, 'a sender name');
  // Cut one character earlier, the family is left out whole, never split.
  const early = AS.senderList(entry({ senders: [{ name: '#' + 'a'.repeat(30) + family + 'tail', messages: 1 }] }))[0].name;
  eq(early, '#' + 'a'.repeat(30) + '…');
  // A name of at most 32 characters is kept as it is.
  eq(AS.senderList(entry({ senders: [{ name: 'a'.repeat(31) + family, messages: 1 }] }))[0].name, 'a'.repeat(31) + family);
});
test('#1735 R3: without Intl.Segmenter a name is cut by code points, never inside a surrogate pair', () => {
  const c2 = { console, Math, JSON, Object, Array, String, Number, Date, isFinite, URLSearchParams, Promise, setTimeout,
    Intl: { DateTimeFormat: Intl.DateTimeFormat }, location: { hash: '' }, document: doc };
  c2.window = c2;
  vm.createContext(c2);
  const p = path.join(__dirname, 'public', 'analytics-automatic-senders.js');
  vm.runInContext(fs.readFileSync(p, 'utf8'), c2, { filename: p });
  const name = '#' + 'a'.repeat(29) + '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}' + 'tail';
  const got = c2.AnalyticsAutomaticSenders.senderList(entry({ senders: [{ name, messages: 1 }] }))[0].name;
  eq(Array.from(got).length, 32);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(got), 'no lone surrogate');
});
test('#1735 R4: a kept link opened while warming up says to reload; a found or a warm one does not', async () => {
  const say = /Reload in a minute to open the linked run/;
  const st = await renderWith(Object.assign({}, DATA, { warmingUp: true }), '#/analytics?tab=automatic-senders&as=' + ID(99));
  assert.ok(say.test(texts(st.el)), texts(st.el));
  eq(st.el.byClass('as-warn').filter(p => say.test(p.textContent)).length, 1, 'one note');
  const found = await renderWith(Object.assign({}, DATA, { warmingUp: true }), '#/analytics?tab=automatic-senders&as=' + ID(5));
  assert.ok(!say.test(texts(found.el)), 'the run is in the list and opens');
  const none = await renderWith(Object.assign({}, DATA, { warmingUp: true }));
  assert.ok(!say.test(texts(none.el)), 'no link');
  const warm = await renderWith(DATA, '#/analytics?tab=automatic-senders&as=' + ID(99));
  assert.ok(!say.test(texts(warm.el)), 'warm: the id is dropped');
});

// ---- 7. analytics.js wiring ----
const analyticsSrc = fs.readFileSync(path.join(__dirname, 'public', 'analytics.js'), 'utf8');
test('analytics.js: the tab button is hidden until the client config says on', () => {
  assert.ok(/<button class="tab-btn" data-tab="automatic-senders" hidden>Bots<\/button>/.test(analyticsSrc));
  assert.ok(/MC_AUTOMATIC_SENDERS === true/.test(analyticsSrc));
  assert.ok(/'automatic-senders': \['as', 'asstate'\]/.test(analyticsSrc));
  eq(AS.URL_PARAMS, ['as', 'asstate']);
  assert.ok(/case 'automatic-senders':/.test(analyticsSrc));
});
test('roles.js: the flag comes from /api/config/client', () => {
  const roles = fs.readFileSync(path.join(__dirname, 'public', 'roles.js'), 'utf8');
  assert.ok(/window\.MC_AUTOMATIC_SENDERS = cfg\.automaticSenders === true/.test(roles));
});
test('index.html loads the module', () => {
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  assert.ok(/<script src="analytics-automatic-senders\.js\?v=__BUST__"/.test(html));
});

// ---- 8. source rules ----
test('no HTML from data and no hardcoded colour in the new code', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public', 'analytics-automatic-senders.js'), 'utf8');
  assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML|document\.write/.test(src));
  // Issue numbers (#1645) are not colours: only a quoted hex value is.
  assert.ok(!/['"]#[0-9a-f]{3,8}['"]|rgba?\(/i.test(src), 'no hex colours');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8');
  const block = css.slice(css.indexOf('/* #1645 M2'), css.indexOf('/* /#1645 M2'));
  assert.ok(block.length > 50, 'the CSS block is marked');
  // A colour value ends in ; , ) or !; an issue number in a comment does not.
  assert.ok(!/#[0-9a-f]{3,8}\s*[;,)!]|rgba?\(|hsla?\(/i.test(block), 'colours only from CSS variables');
});

Promise.all(pending).then(() => {
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
});
