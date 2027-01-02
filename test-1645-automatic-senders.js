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
 *   8. no HTML built from data, no hardcoded colour in the new code;
 *   9. PR 1846 review: a refresh keeps the focus and moves only rows out
 *      of place, one neutral text for an entry without a name, a stopped
 *      run said on a row that answers commands, the period bounded by
 *      coverage, a failed refresh said, the Wardriving link following the
 *      window, a chart's numbers as a table, and the mutants the review
 *      left alive (5 s steps, answer numbers, the view on refresh).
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
// Tests that use AS.refresh() (the newest render's refresh) run one after
// another, after every other test has finished.
const serial = [];
function testSerial(name, fn) { serial.push([name, fn]); }
function eq(a, b, m) { const x = JSON.stringify(a), y = JSON.stringify(b); assert.ok(x === y, (m ? m + ': ' : '') + x + ' !== ' + y); }

// ---- a small DOM, enough for createElement + textContent rendering ----
function makeDoc() {
  class Node {
    constructor(tag) {
      this.tagName = tag ? tag.toUpperCase() : '#text';
      this.children = []; this.parentNode = null; this._text = ''; this.attrs = {};
      this.dataset = {}; this.listeners = {}; this.className = ''; this.hidden = false; this.style = {}; this.title = '';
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
    // As in a browser, taking out (or moving) an element that holds the
    // focus drops the focus to the body.
    removeChild(c) {
      for (let n = doc.activeElement; n; n = n.parentNode) if (n === c) { doc.activeElement = doc.body; break; }
      const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c;
    }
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
    focus(o) { doc.activeElement = this; doc.focusOpts = o; }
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
  eq(AS.parseView({}), { view: 'all', name: '', state: 'all', id: '' });
  eq(AS.parseView({ asstate: 'running', as: ID(5) }), { view: 'steady', name: '', state: 'running', id: ID(5) }, 'an old link opens Steady rhythm');
  eq(AS.parseView({ asstate: 'bogus', as: '"><img>' }), { view: 'all', name: '', state: 'all', id: '' });
  eq(AS.parseView({ as: 'AB'.repeat(16) }), { view: 'all', name: '', state: 'all', id: '' }, 'ids are lower-case hex as the API sends them');
});
test('viewParams: defaults left out', () => {
  eq(AS.viewParams({ view: 'all', name: '', state: 'all', id: '' }), { view: '', bot: '', asstate: '', as: '' });
  eq(AS.viewParams({ view: 'steady', name: '', state: 'running', id: ID(9) }), { view: 'steady', bot: '', asstate: 'running', as: ID(9) });
});
test('resolveView: an unknown id is dropped, a stopped selection widens Running to All', () => {
  const rows = AS.buildRows(DATA);
  const v = (state, id) => ({ view: 'all', name: '', state, id });
  eq(AS.resolveView(v('running', ID(99)), rows, false, 'old'), v('running', ''));
  eq(AS.resolveView(v('running', ID(8)), rows, false, 'old'), v('all', ID(8)));
  eq(AS.resolveView(v('running', ID(3)), rows, false, 'old'), v('running', ID(3)), 'an earlier run of a running row stays');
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
  const m = AS.buildModel(DATA, { view: 'all', state: 'all', id: '' }, iso => iso);
  eq(m.counts, { all: 4, answers: 0, steady: 4, running: 2 });
  eq(m.rows.length, 4);
  assert.ok(m.coverage.indexOf('Seen since ' + T(-24)) === 0, m.coverage);
  assert.ok(/restart rebuilds it from the packets the server holds/.test(m.coverage), m.coverage);
  eq(m.notes.length, 1, 'only the note that this server reports steady rhythms only');
  assert.ok(/does not report senders that answer commands yet/.test(m.notes[0]), m.notes[0]);
  const r = AS.buildModel(DATA, { view: 'all', state: 'running', id: '' }, iso => iso);
  eq(r.rows.map(g => g.head.id), [ID(5), ID(9)]);
});
test('model: warming up, truncated and coverage reduced say so', () => {
  const m = AS.buildModel(Object.assign({}, DATA, { warmingUp: true, truncated: true, coverageReduced: true }), { view: 'all', state: 'all', id: '' }, iso => iso);
  eq(m.notes.length, 4);
  assert.ok(/rebuilding/.test(m.notes[1]));
  assert.ok(/full/.test(m.notes[2]));
  assert.ok(/limit/.test(m.notes[3]));
});
test('model: empty and no coverage yet', () => {
  const m = AS.buildModel({ entries: [], rule: DATA.rule, coverageFrom: '' }, { view: 'all', state: 'all', id: '' }, iso => iso);
  eq(m.rows, []);
  assert.ok(/not seen any data yet/.test(m.coverage), m.coverage);
  assert.ok(m.empty.length > 0);
  const r = AS.buildModel(Object.assign({}, DATA, { entries: [DATA.entries[7]] }), { view: 'all', state: 'running', id: '' }, iso => iso);
  assert.ok(/running now/.test(r.empty), r.empty);
});
test('wording: a row never calls its sender a bot', () => {
  const m = AS.buildModel(DATA, { view: 'all', state: 'all', id: '' }, iso => iso);
  const rowText = JSON.stringify(m.rows.map(g => [AS.channelText(g.head), AS.hopModel(g.head).text, AS.stateText(g.head, x => x)]));
  assert.ok(!/\bbot/i.test(rowText), rowText);
  assert.ok(/steady rhythm/.test(AS.INTRO), AS.INTRO);
  assert.ok(/what was measured, not who sends/.test(AS.INTRO), AS.INTRO);
  assert.ok(!/\bbots?\b/i.test(AS.INTRO), AS.INTRO);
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
  eq(rows.map(r => r.byClass('as-sender')[0].byTag('bdi').map(f => f.textContent)), [['One<b>'], ['Two'], [], []]);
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
  ]), { view: 'all', state: 'all', id: '' }, fmtId);
  eq([m.counts.running, m.counts.all], [2, 2]);
  // Two running runs that fall in one row (a direct key of another route
  // kind) are two running senders.
  const two = AS.buildModel(withEntries([entry({ id: ID(1), running: true, heardDirectly: true, firstHop: '' }),
    entry({ id: ID(2), running: true, heardDirectly: true, firstHop: '' })]), { view: 'all', state: 'running', id: '' }, fmtId);
  eq([two.counts.running, two.rows.length], [2, 1]);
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
  assert.ok(/scoped/.test(rows[1].byClass('as-sender')[0].textContent), texts(rows[1]));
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
  eq(AS.resolveView({ view: 'all', name: '', state: 'running', id: ID(99) }, AS.buildRows(DATA), true, 'old'), { view: 'all', name: '', state: 'running', id: ID(99) });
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
  assert.ok(/route unclear/.test(mixed.byClass('as-sender')[0].textContent), texts(mixed));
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

// ---- #1804 M2: senders that answer commands, one list for both kinds ----
const hist = [5, 40, 30, 10, 5, 2, 1, 0, 0, 0, 0, 0];
const DAYS = ['2026-12-11', '2026-12-12', '2026-12-13', '2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17'];
const hours = n => Array.from({ length: 24 }, (_, i) => (i === 3 ? n : i % 5));
function sender(o) {
  return Object.assign({ name: 'X', messages: 100, airtimeMs: 60000, channels: [{ hash: '7F', name: '#ping', messages: 100, shareOfChannel: 0.2 }],
    perDay: DAYS.map((date, i) => ({ date, listed: 10 + i, all: 100 + i })), perHour: hours(9), lastSeen: T(199), samplePackets: ['c1d2e3f4a5b60718'] }, o);
}
const answers = o => Object.assign({ askers: 6, askersCapped: false, commandShare: 0.9, medianSec: 10.2, p90Sec: 24.5, histogram: hist,
  starts: [{ command: '/ping', count: 480 }, { command: '@name', count: 12 }] }, o);
const REPLY = Object.assign({}, DATA, {
  replyRule: { enabled: true, windowDays: 7, maxDelaySec: 60, minMessages: 10, minCommandShare: 0.5, minAskers: 4,
    commandPrefixes: ['/', '!'], commandWords: ['ping', 'test'], addressedByName: true },
  totals: { readableMessages: 8429, unreadableMessages: 7920, listedMessages: 1449, readableAirtimeMs: 4100000, listedAirtimeMs: 900000,
    perDay: DAYS.map((date, i) => ({ date, listed: 200 + i, all: 1200 + i })), perHour: hours(80) },
  senders: [
    // A name with "Bot" in it: the page shows the name, never calls it that.
    sender({ name: 'HarbourBot', messages: 504, airtimeMs: 289000, answers: answers({ askers: 16, askersCapped: true, commandShare: 0.97 }),
      channels: [{ hash: '7F', name: '#ping', messages: 504, shareOfChannel: 0.24 }] }),
    // The steady sender of entry 9: it joins this row, no row of its own.
    sender({ name: 'WX-Station', messages: 312, steadyEntryIds: [ID(9)], channels: [{ hash: '7F', name: '#weather', messages: 312, shareOfChannel: 0.9 }] }),
    sender({ name: 'Echo One', messages: 40, answers: answers({ askers: 5 }), channels: [] }),
  ],
});
const V = (o) => Object.assign({ view: 'all', name: '', state: 'all', id: '' }, o);

test('#1804 formatting: shares, seconds, airtime, askers', () => {
  eq([AS.pctText(1449, 8429), AS.pctText(1, 1000), AS.pctText(0, 10), AS.pctText(5, 0), AS.pctText(0.24, 1), AS.pctText(2, 1)],
    ['17 %', '<1 %', '0 %', '—', '24 %', '100 %']);
  eq([AS.secText(10.2), AS.secText(9.94), AS.secText(0), AS.secText(24.5)], ['10 s', '9.9 s', '0 s', '25 s']);
  eq([AS.airtimeText(289000), AS.airtimeText(119000), AS.airtimeText(900000), AS.airtimeText(9000000), AS.airtimeText(0)],
    ['289 s', '119 s', '15 min', '2.5 h', '0 s']);
  eq([AS.airtimeText(1), AS.airtimeText(499), AS.airtimeText(500)], ['<1 s', '<1 s', '1 s'], 'some airtime is never shown as 0 (PR 1856 N2)');
  eq([AS.askersText({ askers: 16, askersCapped: true }), AS.askersText({ askers: 1 }), AS.askersText({ askers: 1620 })],
    ['16+ senders', '1 sender', '1,620 senders']);
  eq(AS.answersText({ askers: 162 }), 'Answers commands from 162 senders');
  eq(AS.answerSummary({ answers: { askers: 162, medianSec: 10 }, messages: 504 }), 'Answers commands from 162 senders · median 10 s · 504 messages');
  eq(AS.answerSummary({ answers: null, messages: 5 }), '');
  eq([AS.startText('@name'), AS.startText('/ping')], ['addressed by name', '/ping']);
  eq([AS.channelShareText({ name: '#ping', hash: '7F', shareOfChannel: 0.24 }), AS.channelShareText({ name: '', hash: '7F', shareOfChannel: 0.005 })],
    ['24 % of #ping', '<1 % of hash 7F']);
});
test('#1804 formatting: the hour profile in UTC, or shifted to whole local hours', () => {
  const ph = Array.from({ length: 24 }, (_, i) => i);
  eq(AS.hourProfile(ph, 0), { hours: ph, label: 'UTC' });
  const p1 = AS.hourProfile(ph, 60);
  eq(p1.label, 'UTC+1', 'the offset only: days before a clock change differ, so never "your time"');
  eq(AS.hourProfile(ph, -300).label, 'UTC−5');
  eq([p1.hours[0], p1.hours[1], p1.hours[23]], [23, 0, 22], 'UTC 23 is 00 at UTC+1');
  eq(AS.hourProfile(ph, -300).hours[0], 5, 'UTC 05 is 00 at UTC−5');
  eq(AS.hourProfile(ph, 330).label, 'UTC', 'a half-hour offset stays UTC: the server counts whole UTC hours');
  eq(AS.hourProfile(null, 0).hours.length, 24, 'a missing profile is 24 zeros');
});
test('#1804 the Wardriving link keeps the chosen window=', () => {
  eq(AS.wardrivingHref({ window: '7d' }), '#/analytics?tab=wardriving&window=7d');
  eq(AS.wardrivingHref({ window: '30d' }), '#/analytics?tab=wardriving&window=30d');
  eq(AS.wardrivingHref({ window: '"><x' }), '#/analytics?tab=wardriving', 'an unknown value is left out');
  eq(AS.wardrivingHref({}), '#/analytics?tab=wardriving');
});
test('#1804 rows: sender rows, a steady entry joins its sender\'s row, other groups stay rows', () => {
  const rows = AS.buildRows(REPLY);
  eq(rows.map(r => r.key), ['n|HarbourBot', 'n|WX-Station', 'n|Echo One', 'g|EE|F9EA5E|', 'g|22|direct|', 'g|22|0284|']);
  const wx = rows[1];
  eq(wx.groups.map(g => g.head.id), [ID(9)], 'entry 9 sits in the WX-Station row');
  eq(wx.running, true);
  eq(rows.filter(r => r.groups.some(g => g.head.id === ID(9))).length, 1, 'no second row for entry 9');
  eq([AS.answersState(REPLY), AS.answersState(DATA), AS.answersState(Object.assign({}, REPLY, { replyRule: { enabled: false } }))], ['on', 'old', 'off']);
  // A repeated name keeps its first row; a broken row, or one with neither part, is left out.
  const odd = AS.buildRows(Object.assign({}, REPLY, { entries: [], senders: [sender({ name: 'A', answers: answers() }), sender({ name: 'A', answers: answers() }), null, { name: 5 }, sender({ name: 'B' })] }));
  eq(odd.map(r => r.key), ['n|A']);
  // replyBots off: steady groups only, entry 9 in its own row as before.
  eq(AS.buildRows(Object.assign({}, REPLY, { replyRule: { enabled: false }, senders: [] })).length, 4);
});
test('#1804 deep link: view and bot, known values only', () => {
  eq(AS.parseView({ view: 'answers', bot: 'HarbourBot' }), V({ view: 'answers', name: 'HarbourBot' }));
  eq(AS.parseView({ view: 'bogus', bot: 'x'.repeat(200) }), V({}), 'an unknown view and an overlong name are dropped');
  eq(AS.parseView({ view: 'all', asstate: 'running' }).view, 'all', 'an explicit view wins over the old Running link');
  eq(AS.viewParams(V({ view: 'answers', name: 'Echo One' })), { view: 'answers', bot: 'Echo One', asstate: '', as: '' });
  const rows = AS.buildRows(REPLY);
  eq(AS.resolveView(V({ name: 'Nobody' }), rows, false, 'on'), V({}), 'a name no row holds leaves');
  eq(AS.resolveView(V({ name: 'Nobody' }), rows, true, 'on'), V({ name: 'Nobody' }), 'kept while warming up');
  eq(AS.resolveView(V({ view: 'answers', name: 'WX-Station' }), rows, false, 'on'), V({ name: 'WX-Station' }), 'a row the list hides widens it');
  eq(AS.resolveView(V({ view: 'steady', name: 'Echo One' }), rows, false, 'on'), V({ name: 'Echo One' }));
  eq(AS.resolveView(V({ view: 'answers', state: 'running' }), rows, false, 'on'), V({ view: 'answers' }), 'Running only in Steady rhythm');
  eq(AS.resolveView(V({ view: 'steady', state: 'running' }), rows, false, 'on'), V({ view: 'steady', state: 'running' }));
  eq(AS.resolveView(V({ name: 'HarbourBot', id: ID(9) }), rows, false, 'on'), V({ name: 'HarbourBot' }), 'a run of another row is dropped');
  eq(AS.resolveView(V({ name: 'WX-Station', id: ID(9) }), rows, false, 'on'), V({ name: 'WX-Station', id: ID(9) }));
  eq(AS.resolveView(V({ view: 'answers' }), rows, false, 'off'), V({}), 'no answers part: no Answer commands list');
});
test('#1804 model: counts, views, KPI tiles', () => {
  const m = AS.buildModel(REPLY, V({}), fmtId);
  eq(m.counts, { all: 6, answers: 2, steady: 4, running: 2 });
  eq(m.rows.map(r => r.key), ['n|HarbourBot', 'n|WX-Station', 'g|22|direct|', 'g|EE|F9EA5E|', 'g|22|0284|', 'n|Echo One'], 'most messages first');
  eq(AS.buildModel(REPLY, V({ view: 'answers' }), fmtId).rows.map(r => r.key), ['n|HarbourBot', 'n|Echo One']);
  eq(AS.buildModel(REPLY, V({ view: 'steady' }), fmtId).rows.map(r => r.key), ['g|EE|F9EA5E|', 'n|WX-Station', 'g|22|direct|', 'g|22|0284|'], 'running first, then newest');
  eq(AS.buildModel(REPLY, V({ view: 'steady', state: 'running' }), fmtId).rows.length, 2);
  eq(m.kpis.map(k => k.value), ['2', '17 %', '22 %', '7,920']);
  assert.ok(/1,449 of 8,429/.test(m.kpis[1].label), m.kpis[1].label);
  assert.ok(/cannot read/.test(m.kpis[3].label), m.kpis[3].label);
  eq(m.notes, []);
  assert.ok(/^Answers: the last 7 days\. Steady rhythm: seen since /.test(m.coverage), m.coverage);
});
test('#1804 model: replyBots off, an older server, coverage reduced and empty lists each say so', () => {
  const off = AS.buildModel(Object.assign({}, REPLY, { replyRule: { enabled: false }, senders: [], totals: {} }), V({}), fmtId);
  eq([off.state, off.kpis.length, off.rows.length], ['off', 0, 4]);
  assert.ok(/switched off on this site/.test(off.notes[0]), off.notes[0]);
  const old = AS.buildModel(DATA, V({}), fmtId);
  assert.ok(/does not report senders that answer commands/.test(old.notes[0]), old.notes[0]);
  const red = AS.buildModel(Object.assign({}, REPLY, { coverageReduced: true }), V({}), fmtId);
  assert.ok(red.notes.some(n => /capacity limit/.test(n)), red.notes.join('|'));
  const none = Object.assign({}, REPLY, { entries: [], senders: [] });
  eq(AS.buildModel(none, V({ view: 'answers' }), fmtId).empty, 'No sender is listed as answering commands.');
  assert.ok(/no channel messages at a steady rhythm/.test(AS.buildModel(none, V({}), fmtId).empty));
  assert.ok(/No channel messages at a steady rhythm/.test(AS.buildModel(none, V({ view: 'steady' }), fmtId).empty));
});
test('#1804 help text: the values in force, a name matched on its start, unreadable channels only counted', () => {
  const t = AS.replyRuleText(REPLY.replyRule);
  for (const re of [/last 7 days/, /at least 10 messages/, /at least 50 % of them/, /within 60 s/, /at least 4 different senders/,
    /"\/", "!"/, /"ping", "test"/, /at most 4 words/,
    /matched on the start of the name only, so two senders with one name count as one/,
    /changes its name starts a new row/, /cannot read are only counted/, /never decides/]) assert.ok(re.test(t), re + ' in: ' + t);
  assert.ok(/not counted on this site/.test(AS.replyRuleText(Object.assign({}, REPLY.replyRule, { addressedByName: false }))));
  assert.ok(!/\bbots?\b/i.test(t), t);
});

function renderReply(d, hash0, extra) {
  const el = mount();
  const st = { hash: hash0 || '#/analytics?tab=automatic-senders', el, data: d };
  return AS.render(el, () => Promise.resolve(st.data), () => true, Object.assign({
    enabled: () => Promise.resolve(true), getHash: () => st.hash, setHash: h => { st.hash = h; }, urlState: ctx.URLState, fmt: fmtId, offsetMin: 0, refreshMs: 0,
  }, extra || {})).then(() => st);
}
const viewBtn = (el, v) => el.byClass('as-view-btn').filter(b => b.dataset.view === v)[0];
const rowByKey = (el, k) => el.byClass('as-row').filter(r => r.dataset.key === k)[0];

test('#1804 render: KPI tiles, the charts with their numbers as text, view buttons in the URL', async () => {
  const st = await renderReply(REPLY);
  eq(st.el.byClass('as-kpi').length, 4);
  eq(st.el.byClass('as-kpi-value').map(x => x.textContent), ['2', '17 %', '22 %', '7,920']);
  const charts = st.el.byClass('as-overview')[0].byClass('as-chart');
  eq(charts.map(c => c.byTag('figcaption')[0].textContent), ['Messages per day (UTC)', 'Share of readable messages from the senders listed, per day (UTC)',
    'Messages of the senders listed, per hour of the day (UTC)'], 'an older server: no airtime share (#1804 M3)');
  eq(charts[0].byClass('as-col').length, 7);
  eq(charts[2].byClass('as-col').length, 24);
  eq(charts[0].byClass('as-legend')[0].byTag('li').map(l => l.textContent), ['From the senders listed', 'Other readable messages'], 'a legend in words');
  const nums0 = charts[0].byClass('as-nums')[0].textContent;
  assert.ok(nums0.indexOf('1,200') < 0 && /1,000/.test(nums0), 'other = all − listed');
  eq(charts[0].byClass('as-bars')[0].getAttribute('aria-hidden'), 'true');
  eq(st.el.byClass('as-row').length, 6);
  assert.ok(st.el.byClass('as-states')[0].hidden, 'no Running switch in All');
  viewBtn(st.el, 'answers').click();
  eq(st.hash, '#/analytics?tab=automatic-senders&view=answers');
  eq(st.el.byClass('as-row').map(r => r.dataset.key), ['n|HarbourBot', 'n|Echo One']);
  eq(viewBtn(st.el, 'answers').getAttribute('aria-pressed'), 'true');
  viewBtn(st.el, 'steady').click();
  eq(st.hash, '#/analytics?tab=automatic-senders&view=steady');
  assert.ok(!st.el.byClass('as-states')[0].hidden, 'the Running switch in Steady rhythm');
  st.el.byClass('as-filter-btn').filter(b => b.dataset.state === 'running')[0].click();
  eq(st.hash, '#/analytics?tab=automatic-senders&view=steady&asstate=running');
  eq(st.el.byClass('as-row').length, 2);
  viewBtn(st.el, 'all').click();
  eq(st.hash, '#/analytics?tab=automatic-senders', 'All is the default; Running leaves with Steady rhythm');
});
test('#1804 render: the row says what was measured, bot= opens its detail', async () => {
  const st = await renderReply(REPLY, '#/analytics?tab=automatic-senders&bot=HarbourBot');
  const hb = rowByKey(st.el, 'n|HarbourBot');
  eq(hb.byClass('as-what')[0].textContent, 'Answers commands from 16+ senders');
  eq(hb.byClass('as-median')[0].textContent, '10 s');
  eq(hb.byClass('as-air')[0].textContent, '289 s');
  assert.ok(/#ping/.test(hb.byClass('as-channel')[0].textContent) && /24 % of the channel/.test(hb.byClass('as-channel')[0].textContent));
  eq(hb.byClass('as-toggle')[0].getAttribute('aria-expanded'), 'true');
  eq(hb.byClass('as-toggle')[0].getAttribute('aria-label'), 'Hide details of ⁨HarbourBot⁩');
  const det = st.el.byClass('as-detail')[0];
  eq(det.dataset.key, 'n|HarbourBot');
  const dt = texts(det);
  for (const re of [/97 % of its 504 messages came within 60 s/, /Median answer 10 s, nine in ten within 25 s/, /\/ping \(480\), addressed by name \(12\)/,
    /Time from command to answer/, /Messages per day \(UTC\)/, /per hour of the day \(UTC\)/, /#ping: 504 messages, 24 % of the channel's readable messages/]) assert.ok(re.test(dt), re + ' in ' + dt);
  eq(det.byClass('as-chart-hist')[0].byClass('as-col').length, 12);
  assert.ok(det.byTag('a').some(a => a.href === '#/packets/c1d2e3f4a5b60718'));
  // WX-Station: steady, with its runs under it; its More opens bot=WX-Station.
  const wx = rowByKey(st.el, 'n|WX-Station');
  assert.ok(/^Posts every 30 min/.test(wx.byClass('as-what')[0].textContent), texts(wx));
  wx.byClass('as-toggle')[0].click();
  eq(st.hash, '#/analytics?tab=automatic-senders&bot=WX-Station');
  const wd = st.el.byClass('as-detail')[0];
  eq(wd.byClass('as-run').map(r => r.dataset.id), [ID(9)]);
  assert.ok(/RPT-Hill/.test(texts(wd)), 'its first repeater');
  wd.byClass('as-run-btn')[0].click();
  eq(st.hash, '#/analytics?tab=automatic-senders&bot=WX-Station&as=' + ID(9));
  // An old link to entry 9 opens the WX-Station row.
  const old = await renderReply(REPLY, '#/analytics?tab=automatic-senders&as=' + ID(9));
  eq(old.el.byClass('as-detail')[0].dataset.key, 'n|WX-Station');
});
// ---- #1964: a sender's cell names its two busiest channels ----
const ch = (hash, name, messages, share) => ({ hash: hash, name: name, messages: messages, shareOfChannel: share });
const shownText = p => p.shown.map(c => (c.name || 'hash ' + c.hash) + ' ' + AS.pctText(c.shareOfChannel, 1)).join(', ') + (p.more ? ', +' + p.more + ' more' : '');
test('#1964 channelPicks: none, one, two, four channels', () => {
  eq(AS.channelPicks([]), { shown: [], more: 0 });
  eq(AS.channelPicks(null), { shown: [], more: 0 });
  eq(shownText(AS.channelPicks([ch('7F', '#test', 50, 0.12)])), '#test 12 %');
  eq(shownText(AS.channelPicks([ch('7F', '#test', 50, 0.12), ch('3A', '#vest', 31, 0.15)])), '#test 12 %, #vest 15 %', 'two: no "more"');
  eq(shownText(AS.channelPicks([ch('7F', '#test', 50, 0.12), ch('3A', '#vest', 31, 0.15), ch('11', '#c', 9, 0.02), ch('12', '#d', 3, 0.01)])),
    '#test 12 %, #vest 15 %, +2 more', 'four: the two busiest and "+2 more"');
});
test('#1964 channelPicks: a share of 25 % or more takes the second place', () => {
  const list = [ch('7F', '#test', 50, 0.12), ch('3A', '#a', 30, 0.10), ch('11', '#vestjylland', 30, 0.39), ch('12', '#d', 3, 0.01)];
  eq(shownText(AS.channelPicks(list)), '#test 12 %, #vestjylland 39 %, +2 more', 'the issue example, in the order of the list');
  eq(AS.channelPicks(list).shown.map(c => c.hash), ['7F', '11']);
  // Exactly 25 % counts; 24.9 % does not.
  eq(AS.channelPicks([ch('1', 'a', 9, 0.1), ch('2', 'b', 8, 0.1), ch('3', 'c', 7, 0.25)]).shown.map(c => c.hash), ['1', '3']);
  eq(AS.channelPicks([ch('1', 'a', 9, 0.1), ch('2', 'b', 8, 0.1), ch('3', 'c', 7, 0.249)]).shown.map(c => c.hash), ['1', '2']);
  // Two of them: the higher share wins the one place; the top channel stays.
  eq(AS.channelPicks([ch('1', 'a', 9, 0.1), ch('2', 'b', 8, 0.1), ch('3', 'c', 7, 0.3), ch('4', 'd', 6, 0.6)]).shown.map(c => c.hash), ['1', '4']);
  // A high share already among the two changes nothing.
  const kept = AS.channelPicks([ch('1', 'a', 9, 0.4), ch('2', 'b', 8, 0.5), ch('3', 'c', 7, 0.3)]);
  eq(kept.shown.map(c => c.hash), ['1', '2']);
  eq(kept.more, 1);
});
test('#1964 channelPicks: a channel with no name, and equal counts keep the list order', () => {
  eq(shownText(AS.channelPicks([ch('7F', '', 10, 0.005), ch('3A', '#b', 10, 0.2), ch('11', '#c', 10, 0.2)])), 'hash 7F <1 %, #b 20 %, +1 more');
  eq(AS.channelPicks([ch('1', 'a', 5, 0.1), ch('2', 'b', 5, 0.1), ch('3', 'c', 5, 0.1)]).shown.map(c => c.hash), ['1', '2'], 'equal counts: the server order');
  eq(AS.channelPicks([ch('1', 'a', 5, 0.1), ch('2', 'b', 5, 0.3), ch('3', 'c', 5, 0.3)]).shown.map(c => c.hash), ['1', '2'], 'equal shares of 25 % or more: the list order too');
});
function multi(channels) {
  const d = JSON.parse(JSON.stringify(REPLY));
  d.senders[0].channels = channels;
  return d;
}
const FOUR = [ch('7F', '#test', 60, 0.12), ch('3A', '#a', 30, 0.1), ch('11', '#vestjylland', 30, 0.39), ch('12', '', 3, 0.01)];
test('#1964 render: one channel reads as today; four name two and "+2 more", which opens the More', async () => {
  const one = await renderReply(REPLY);
  const c1 = rowByKey(one.el, 'n|HarbourBot').byClass('as-channel')[0];
  eq(c1.textContent, '#ping24 % of the channel', 'one channel: as today');
  eq(c1.byClass('as-more-channels').length, 0);
  const st = await renderReply(multi(FOUR));
  const cell = rowByKey(st.el, 'n|HarbourBot').byClass('as-channel')[0];
  eq(cell.byTag('bdi').map(b => b.textContent), ['#test', '#vestjylland']);
  eq(cell.textContent.replace(/\s+/g, ' '), '#test 12 %, #vestjylland 39 %, +2 more');
  const more = cell.byClass('as-more-channels')[0];
  // Its own name, its visible text first (not a second "Show details of ...").
  assert.match(more.getAttribute('aria-label'), /^\+2 more channels: Show details of \u2068HarbourBot\u2069$/);
  eq(more.tagName.toLowerCase(), 'button');
  eq(more.textContent, '+2 more');
  eq(more.getAttribute('aria-expanded'), 'false');
  const three = await renderReply(multi(FOUR.slice(0, 3)));
  assert.match(rowByKey(three.el, 'n|HarbourBot').byClass('as-more-channels')[0].getAttribute('aria-label'), /^\+1 more channel: Show details of /);
  eq(st.el.byClass('as-detail').length, 0, 'closed');
  more.click();
  const det = st.el.byClass('as-detail')[0];
  assert.ok(det && det.dataset.key === 'n|HarbourBot', 'it opens the row\'s More');
  const li = det.byClass('as-channels')[0].byTag('li').map(l => l.textContent);
  eq(li.length, 4, 'every channel is listed there');
  assert.ok(/#vestjylland: 30 messages, 39 % of the channel's readable messages/.test(li[2]), li[2]);
  eq(rowByKey(st.el, 'n|HarbourBot').byClass('as-more-channels')[0].getAttribute('aria-expanded'), 'true');
  assert.match(rowByKey(st.el, 'n|HarbourBot').byClass('as-more-channels')[0].getAttribute('aria-label'), /^\+2 more channels: Hide details of /);
});
test('#1964 render: two channels have no "+N more"; a channel with no name shows its hash; the column is named Channels', async () => {
  const st = await renderReply(multi([ch('7F', '', 60, 0.12), ch('3A', '#a', 30, 0.1)]));
  const cell = rowByKey(st.el, 'n|HarbourBot').byClass('as-channel')[0];
  eq(cell.byClass('as-more-channels').length, 0);
  eq(cell.textContent.replace(/\s+/g, ' '), 'hash 7F 12 %, #a 10 %');
  eq(cell.byClass('as-code').map(x => x.textContent), ['hash 7F']);
  assert.ok(st.el.byTag('th').map(t => t.textContent).includes('Channels'));
  eq(rowByKey(st.el, 'n|HarbourBot').byClass('as-channel')[0].getAttribute('data-label'), 'Channels');
});
testSerial('#1964 refresh: a change of a hidden channel that moves the cell redraws the row', async () => {
  const st = await renderReply(multi(FOUR));
  st.data = multi(FOUR);
  st.data.senders[0].channels[2].shareOfChannel = 0.1; // #vestjylland drops under 25 %
  st.data.senders[0].channels[3] = ch('12', '', 3, 0.3); // hash 12: now takes the second place
  eq(await AS.refresh(), true);
  const cell = rowByKey(st.el, 'n|HarbourBot').byClass('as-channel')[0];
  eq(cell.textContent.replace(/\s+/g, ' '), '#test 12 %, hash 12 30 %, +2 more');
});
test('#1804 wording: no row, detail, title or aria-label calls a sender a bot', async () => {
  const BOT = /\bbots?\b/i;
  const stripNames = n => { n.byClass('as-name').forEach(b => { b._text = ''; b.children = []; }); return n; };
  const iso = s => String(s).replace(/⁨[^⁩]*⁩/g, '');
  // Each node's text apart, as a reader sees separate elements: joined
  // text nodes ("senders" + "bot ...") would hide a word from \b.
  const words = n => [n._text].concat(n.children.map(words)).join(' ');
  // HarbourBot also posted at a steady rhythm here (entry 8, stopped): its row says "also posted every".
  const both = JSON.parse(JSON.stringify(REPLY));
  both.senders[0].steadyEntryIds = [ID(8)];
  for (const hash of ['bot=HarbourBot', 'bot=WX-Station', 'bot=Echo%20One', 'as=' + ID(5)]) {
    const st = await renderReply(both, '#/analytics?tab=automatic-senders&' + hash);
    if (hash === 'bot=HarbourBot') assert.ok(/also posted every 10 min · stopped/.test(texts(st.el.byClass('as-row')[0])), texts(st.el.byClass('as-row')[0]));
    const el = st.el;
    // names first, so a name like "HarbourBot" is shown but not counted as our word
    const attrs = el.all(n => n.attrs && (n.attrs['aria-label'] || n.title)).map(n => iso(n.attrs['aria-label'] || '') + ' ' + n.title.replace(/HarbourBot/g, ''));
    stripNames(el);
    const own = el.byClass('as-row').concat(el.byClass('as-detail'), el.byTag('h4'), el.byTag('figcaption'), el.byTag('caption'), el.byTag('th'),
      el.byClass('as-kpi'), el.byClass('as-filter-btn'), el.byClass('as-how'), el.byClass('as-intro'), el.byClass('as-note'));
    assert.ok(own.length > 20, 'checked ' + own.length);
    own.forEach(n => assert.ok(!BOT.test(words(n)), hash + ': ' + n.className + ': ' + words(n).slice(0, 200)));
    attrs.forEach(a => assert.ok(!BOT.test(a), hash + ': attribute ' + a));
    assert.ok(el.byClass('as-detail').length === 1, hash + ' opened a detail');
  }
  // The name itself is shown as it is.
  const st = await renderReply(REPLY);
  assert.ok(st.el.byClass('as-name').some(b => b.textContent === 'HarbourBot'));
});
test('#1804 hidden senders: only what the server sends, a link to a withheld name opens nothing and says nothing', async () => {
  const st = await renderReply(REPLY, '#/analytics?tab=automatic-senders&bot=' + encodeURIComponent('Hidden Name'));
  eq(st.hash, '#/analytics?tab=automatic-senders', 'the name leaves the URL');
  eq(st.el.byClass('as-detail').length, 0);
  assert.ok(!/hidden|withheld|blacklist|not shown/i.test(texts(st.el)), texts(st.el));
  eq(st.el.byClass('as-row').length, 6, 'the rows the server sent, no placeholder');
  eq(st.el.byClass('as-kpi-value')[0].textContent, '2', 'counted from the rows sent');
});
test('#1804 render: the Wardriving link keeps window= from the URL', async () => {
  const st = await renderReply(REPLY, '#/analytics?tab=automatic-senders&window=7d');
  eq(st.el.byClass('as-wardriving')[0].byTag('a')[0].href, '#/analytics?tab=wardriving&window=7d');
});
test('#1804 render: replyBots off, an older server and a failed request each show a clear state; the steady list works', async () => {
  const off = await renderReply(Object.assign({}, REPLY, { replyRule: { enabled: false }, senders: [], totals: {} }));
  assert.ok(/switched off on this site/.test(texts(off.el)), texts(off.el));
  eq(off.el.byClass('as-kpi').length, 0);
  assert.ok(off.el.byClass('as-views')[0].hidden, 'no list buttons');
  assert.ok(!off.el.byClass('as-states')[0].hidden, 'the Running switch');
  eq(off.el.byClass('as-row').length, 4);
  const old = await renderReply(DATA);
  assert.ok(/does not report senders that answer commands yet/.test(texts(old.el)));
  eq(old.el.byClass('as-row').length, 4);
  const el = mount();
  await AS.render(el, () => Promise.reject(new Error('net')), () => true, { enabled: () => Promise.resolve(true), getHash: () => '', setHash() {}, refreshMs: 0 });
  assert.ok(/Could not load the list/.test(texts(el)), texts(el));
});
testSerial('#1804 refresh: rows that did not change keep their element; only the changed row is rebuilt', async () => {
  const st = await renderReply(REPLY, '#/analytics?tab=automatic-senders&bot=HarbourBot');
  const before = new Map(st.el.byClass('as-row').map(r => [r.dataset.key, r]));
  const detBefore = st.el.byClass('as-detail')[0];
  const tbody = st.el.byTag('tbody')[0];
  st.data = JSON.parse(JSON.stringify(REPLY));
  st.data.senders[2].messages = 999; // Echo One moves to the top
  const ok = await AS.refresh();
  eq(ok, true);
  const after = st.el.byClass('as-row');
  eq(after.map(r => r.dataset.key)[0], 'n|Echo One', 'the new order');
  assert.ok(st.el.byTag('tbody')[0] === tbody, 'the same table');
  for (const r of after) {
    if (r.dataset.key === 'n|Echo One') assert.ok(r !== before.get(r.dataset.key), 'the changed row is rebuilt');
    else assert.ok(r === before.get(r.dataset.key), r.dataset.key + ' kept');
  }
  assert.ok(st.el.byClass('as-detail')[0] === detBefore, 'the open detail kept');
  eq(st.hash, '#/analytics?tab=automatic-senders&bot=HarbourBot');
  // A view switch moves rows, it does not rebuild them.
  const hb = rowByKey(st.el, 'n|HarbourBot');
  viewBtn(st.el, 'answers').click();
  assert.ok(rowByKey(st.el, 'n|HarbourBot') === hb);
});

// ---- PR 1846 review: F1-F8 and the surviving mutants ----
function renderLive(d, hash0, extra) {
  const el = mount();
  const st = { hash: hash0 || '#/analytics?tab=automatic-senders', el, data: d, fail: false };
  return AS.render(el, () => (st.fail ? Promise.reject(new Error('net')) : Promise.resolve(st.data)), () => true, Object.assign({
    enabled: () => Promise.resolve(true), getHash: () => st.hash, setHash: h => { st.hash = h; }, urlState: ctx.URLState, fmt: fmtId, offsetMin: 0, refreshMs: 0,
  }, extra || {})).then(() => st);
}
const clone = d => JSON.parse(JSON.stringify(d));
// 20 senders that answer commands, most messages first.
function many() {
  const d = clone(REPLY);
  d.senders = Array.from({ length: 20 }, (_, i) => sender({ name: 'S' + String(i).padStart(2, '0'), messages: 2000 - i * 10, answers: answers() }));
  d.entries = [];
  return d;
}
function countInserts(tbody) {
  const c = { n: 0 };
  const orig = tbody.insertBefore.bind(tbody);
  const origAppend = tbody.appendChild.bind(tbody);
  tbody.insertBefore = (a, b) => { c.n++; return orig(a, b); };
  tbody.appendChild = a => { c.n++; return origAppend(a); };
  return c;
}

testSerial('F1: a refresh moves only the rows that are out of place', async () => {
  const st = await renderLive(many());
  const tbody = st.el.byTag('tbody')[0];
  const c = countInserts(tbody);
  // S00 drops to the bottom: only its rebuilt row is placed, no other row moves.
  st.data = many();
  st.data.senders[0].messages = 1;
  eq(await AS.refresh(), true);
  eq(st.el.byClass('as-row').map(r => r.dataset.key).slice(-2), ['n|S19', 'n|S00']);
  eq(c.n, 1, 'one row placed');
  // S10 rises to the top with the same content otherwise: one row placed.
  c.n = 0;
  st.data = clone(st.data);
  st.data.senders[10].messages = 5000;
  eq(await AS.refresh(), true);
  eq(st.el.byClass('as-row')[0].dataset.key, 'n|S10');
  eq(c.n, 1, 'one row placed');
  eq(tbody.children.length, 20, 'no stale row left');
});
testSerial('F1: a refresh keeps the focus on an unchanged row below a changed one, and on a changed row', async () => {
  const st = await renderLive(many());
  const s15 = rowByKey(st.el, 'n|S15').byClass('as-toggle')[0];
  s15.focus();
  st.data = many();
  st.data.senders[0].messages = 1; // S00 changes and moves below S15
  await AS.refresh();
  assert.ok(doc.activeElement === s15, 'the same, unchanged button keeps the focus');
  assert.ok(s15.isConnected);
  // The focused row itself changes (rebuilt): its new More button gets the focus.
  st.data = clone(st.data);
  st.data.senders[15].messages = 1555;
  st.data.senders[15].answers.askers = 9;
  await AS.refresh();
  const now = doc.activeElement;
  assert.ok(now && now !== s15 && now.isConnected && now.classList.contains('as-toggle') && now.dataset.key === 'n|S15', 'focus on the rebuilt More');
  eq(doc.focusOpts, { preventScroll: true }, 'restoring the focus never scrolls');
});
testSerial('F1: a refresh keeps the focus on a link inside an open detail, also when the detail is rebuilt', async () => {
  const d = clone(REPLY);
  d.senders[0].samplePackets = ['c1d2e3f4a5b60718', 'aaaaaaaabbbbbbbb'];
  const st = await renderLive(d, '#/analytics?tab=automatic-senders&bot=HarbourBot');
  const link = () => st.el.byClass('as-detail')[0].byTag('a').filter(a => a.href === '#/packets/aaaaaaaabbbbbbbb').pop();
  const l0 = link();
  l0.focus();
  st.data = clone(d);
  st.data.senders[2].messages = 999; // another row changes and moves
  await AS.refresh();
  assert.ok(doc.activeElement === l0, 'kept');
  st.data = clone(st.data);
  st.data.senders[0].airtimeMs = 300000; // the open row and its detail are rebuilt
  await AS.refresh();
  assert.ok(doc.activeElement !== l0 && doc.activeElement === link() && link().isConnected, 'the same link in the rebuilt detail');
});
testSerial('mutant: a row is rebuilt when only its answer numbers change', async () => {
  const st = await renderLive(clone(REPLY));
  st.data = clone(REPLY);
  st.data.senders[0].answers.askers = 20;
  st.data.senders[0].answers.askersCapped = false;
  st.data.senders[0].answers.medianSec = 3;
  await AS.refresh();
  const hb = rowByKey(st.el, 'n|HarbourBot');
  eq(hb.byClass('as-what')[0].textContent, 'Answers commands from 20 senders');
  eq(hb.byClass('as-median')[0].textContent, '3 s');
});
testSerial('mutant: a refresh resolves the view again: a row that left closes and leaves the URL', async () => {
  const st = await renderLive(clone(REPLY), '#/analytics?tab=automatic-senders&view=answers&bot=Echo%20One');
  eq(st.el.byClass('as-detail')[0].dataset.key, 'n|Echo One');
  st.data = clone(REPLY);
  st.data.senders.splice(2, 1);
  await AS.refresh();
  eq(st.hash, '#/analytics?tab=automatic-senders&view=answers');
  eq(st.el.byClass('as-detail').length, 0);
});
testSerial('F8: a failed refresh says so and when the list shown is from; a good one says when it was updated', async () => {
  const d = clone(REPLY);
  const st = await renderLive(d);
  const upd = () => st.el.byClass('as-updated')[0];
  eq(upd().textContent, 'Updated ' + d.generatedAt + '.');
  assert.ok(!upd().classList.contains('as-warn'));
  st.fail = true;
  eq(await AS.refresh(), false);
  eq(upd().textContent, 'Could not refresh the list. It shows the list from ' + d.generatedAt + '; the next try is in a minute.');
  assert.ok(upd().classList.contains('as-warn'));
  eq(st.el.byClass('as-row').length, 6, 'the old list stays');
  st.fail = false;
  st.data = clone(d);
  st.data.generatedAt = T(201);
  eq(await AS.refresh(), true);
  eq(upd().textContent, 'Updated ' + T(201) + '.');
  assert.ok(!upd().classList.contains('as-warn'));
});
testSerial('F6: the Wardriving link follows a changed time window', async () => {
  const st = await renderLive(clone(REPLY), '#/analytics?tab=automatic-senders&window=7d');
  const a = () => st.el.byClass('as-wardriving')[0].byTag('a')[0];
  eq(a().href, '#/analytics?tab=wardriving&window=7d');
  st.hash = '#/analytics?tab=automatic-senders&window=24h';
  for (const ev of ['pointerenter', 'focus', 'pointerdown', 'click']) {
    st.hash = '#/analytics?tab=automatic-senders&window=' + (ev === 'click' ? '30d' : '24h');
    a().dispatch(ev);
    eq(a().href, st.hash.replace('automatic-senders', 'wardriving'), ev);
  }
  st.hash = '#/analytics?tab=automatic-senders&window=1h';
  await AS.refresh();
  eq(a().href, '#/analytics?tab=wardriving&window=1h', 'a refresh too');
});

test('F2: one neutral text for every entry without a sender name, row and detail alike', async () => {
  const NEUTRAL = 'No sender name';
  const BAD = /decrypt|not known|unknown|hidden|withheld|blacklist|not shown|secret|private/i;
  for (const e of [entry({ id: ID(1), channelName: '#bots', senders: [] }), entry({ id: ID(1), channelHash: '33' })]) {
    const st = await renderWith(withEntries([e]), '#/analytics?tab=automatic-senders&as=' + ID(1));
    const row = st.el.byClass('as-row')[0];
    eq(row.byClass('as-sender')[0].byClass('as-muted')[0].textContent, NEUTRAL);
    const sp = st.el.byClass('as-detail')[0].byClass('as-senders')[0];
    eq(sp.textContent, NEUTRAL + '.');
    assert.ok(!BAD.test(texts(row.byClass('as-sender')[0]) + ' ' + sp.textContent), texts(row) + ' | ' + sp.textContent);
  }
  // Several names: the row says so, the detail lists them.
  const st = await renderWith(withEntries([entry({ id: ID(1), senders: [{ name: 'A', messages: 5 }, { name: 'B', messages: 4 }] })]), '#/analytics?tab=automatic-senders&as=' + ID(1));
  eq(st.el.byClass('as-row')[0].byClass('as-sender')[0].byClass('as-muted')[0].textContent, 'more than one sender name');
  assert.ok(/A \(5\), B \(4\)/.test(st.el.byClass('as-detail')[0].byClass('as-senders')[0].textContent));
});
test('F3: a row that answers commands says whether its steady run still runs, in every view', async () => {
  for (const view of ['', '&view=steady']) {
    const both = clone(REPLY);
    both.senders[0].steadyEntryIds = [ID(8)]; // entry 8 stopped
    const st = await renderWith(both, '#/analytics?tab=automatic-senders' + view);
    const w = texts(rowByKey(st.el, 'n|HarbourBot').byClass('as-what')[0]);
    assert.ok(/also posted every 10 min · stopped /.test(w) && !/also posts/.test(w), view + ': ' + w);
    both.entries.find(e => e.id === ID(8)).running = true;
    delete both.entries.find(e => e.id === ID(8)).stoppedAt;
    const st2 = await renderWith(both, '#/analytics?tab=automatic-senders' + view);
    const w2 = texts(rowByKey(st2.el, 'n|HarbourBot').byClass('as-what')[0]);
    assert.ok(/also posts every 10 min · running/.test(w2), view + ': ' + w2);
    eq(rowByKey(st2.el, 'n|HarbourBot').byClass('as-dot-on').length, 1, 'the running dot');
  }
});
test('F5: the empty texts claim only the rule; the answer period is bounded by coverage', () => {
  const none = Object.assign({}, REPLY, { entries: [], senders: [] });
  eq(AS.buildModel(none, V({}), fmtId).empty, 'No sender is listed as answering commands, and no channel messages at a steady rhythm were seen.');
  // generatedAt T(200) is 2026-12-25 08:00 UTC: 7 UTC days start on 12-19.
  const full = AS.buildModel(REPLY, V({}), fmtId);
  assert.ok(/^Answers: the last 7 days\. /.test(full.coverage), full.coverage);
  const short = AS.buildModel(Object.assign({}, REPLY, { coverageFrom: T(190) }), V({}), fmtId);
  assert.ok(short.coverage.startsWith('Answers and steady rhythm: seen since ' + T(190) + '. '), short.coverage);
  assert.ok(!/last 7 days/.test(short.coverage), short.coverage);
  eq([full.answersPeriod, short.answersPeriod], ['in the last 7 days', 'since ' + T(190)]);
});
test('F5: a sender detail names the same period', async () => {
  const st = await renderWith(Object.assign({}, REPLY, { coverageFrom: T(190) }), '#/analytics?tab=automatic-senders&bot=HarbourBot');
  assert.ok(/504 messages since /.test(texts(st.el.byClass('as-detail')[0])), texts(st.el.byClass('as-detail')[0]));
});
test('F7: every chart shows its highest value and opens its numbers as a table', async () => {
  const st = await renderWith(REPLY, '#/analytics?tab=automatic-senders&bot=HarbourBot');
  const charts = st.el.byClass('as-chart');
  eq(charts.length, 6, 'three above the list (an older server: no airtime share), three in the detail');
  for (const c of charts) {
    const nums = c.byClass('as-nums')[0];
    eq(nums.tagName, 'DETAILS');
    eq(nums.byTag('summary')[0].textContent, 'Numbers');
    assert.ok(nums.byTag('table').length === 1, 'a table');
    assert.ok(/^Highest: [\d,]+( %)?$/.test(c.byClass('as-scale')[0].textContent), c.byClass('as-scale')[0].textContent);
    eq(c.byClass('sr-only').length, 0, 'the numbers are for everyone');
  }
  const day = charts[0];
  eq(day.byClass('as-scale')[0].textContent, 'Highest: 1,206', 'the tallest stacked bar: 206 + 1,000');
});
test('mutant: the reply-time chart counts in 5 s steps', async () => {
  const st = await renderWith(REPLY, '#/analytics?tab=automatic-senders&bot=HarbourBot');
  const rowsTh = st.el.byClass('as-chart-hist')[0].byClass('as-nums')[0].byTag('th').filter(t => t.scope === 'row').map(t => t.textContent);
  eq(rowsTh.slice(0, 3).concat(rowsTh.slice(-1)), ['0–5 s', '5–10 s', '10–15 s', '55–60 s']);
  const cells = st.el.byClass('as-chart-hist')[0].byClass('as-nums')[0].byTag('td').map(t => t.textContent);
  eq(cells.slice(0, 3), ['5', '40', '30']);
});

// ---- #1804 M3: airtime with all repeats, the share over time ----
// A newer server: relayAirtimeMs on each row, the repeat airtime in the
// totals and their days. REPLY above is an older (M2) server's answer.
const RELAY = Object.assign({}, REPLY, {
  totals: Object.assign({}, REPLY.totals, { readableRelayAirtimeMs: 20000000, listedRelayAirtimeMs: 5000000,
    perDay: DAYS.map((date, i) => ({ date, listed: 200 + i, all: 1200 + i, listedRelayAirtimeMs: 600000 + i * 1000, allRelayAirtimeMs: 2400000 })) }),
  senders: REPLY.senders.map((x, i) => Object.assign({}, x, { relayAirtimeMs: [1734000, 900000, 60000][i] })),
});
test('#1804 M3 clean: the repeat airtime kept when the server sends it, null from an older server', () => {
  const rows = AS.buildRows(RELAY);
  eq(rows.slice(0, 3).map(r => r.sender.relayAirtimeMs), [1734000, 900000, 60000]);
  eq(AS.buildRows(REPLY)[0].sender.relayAirtimeMs, null);
  eq(AS.buildRows(Object.assign({}, RELAY, { senders: [Object.assign({}, RELAY.senders[0], { relayAirtimeMs: 'x' })] }))[0].sender.relayAirtimeMs, null, 'a broken value is not a number');
});
test('#1804 M3 shareDays: per UTC day the share of messages, and of airtime with repeats when counted', () => {
  const d = AS.shareDays(RELAY.totals.perDay);
  eq(d.length, 7);
  eq(d[0].date, DAYS[0]);
  eq(Math.round(d[0].msg * 100) / 100, 16.67, '200 of 1,200');
  eq(d[0].msgText, '17 % (200 of 1,200)');
  eq(d[0].air, 25, '600 s of 2,400 s');
  eq(d[0].airText, '25 % (10 min of 40 min)');
  const old = AS.shareDays(REPLY.totals.perDay);
  eq([old[0].air, old[0].airText], [null, ''], 'an older server: no airtime share');
  eq(AS.shareDays([{ date: DAYS[0], listed: 0, all: 0, listedRelayAirtimeMs: 0, allRelayAirtimeMs: 0 }])[0].msgText, '— (0 of 0)', 'a day without messages');
  const day = (o) => AS.shareDays([Object.assign({ date: DAYS[0], listed: 20, all: 100, listedRelayAirtimeMs: 0, allRelayAirtimeMs: 120000 }, o)])[0];
  eq([day({}).air, day({}).airText], [0, '— (no repeater identified for the senders listed)'], 'listed messages but no repeater identified: not known, never "0 s" (#1863)');
  eq(day({ listed: 0 }).airText, '0 % (0 s of 120 s)', 'nobody listed that day: a true zero');
  eq(AS.shareDays(null), []);
});
test('#1804 M3 KPI: the airtime tile counts the repeats when the server does, one transmission each otherwise', () => {
  const k = AS.buildModel(RELAY, V({}), fmtId).kpis[2];
  eq(k.value, '25 %');
  assert.ok(/with their repeats \(83 min of 5\.6 h\)/.test(k.label), k.label);
  const o = AS.buildModel(REPLY, V({}), fmtId).kpis[2];
  eq(o.value, '22 %');
  assert.ok(!/repeats/.test(o.label), o.label);
});

test('#1804 M3 KPI: listed senders without an identified repeater read "no repeater identified", never 0 s', () => {
  const tile = totals => AS.buildModel(Object.assign({}, RELAY, { totals: Object.assign({}, RELAY.totals, totals) }), V({}), fmtId).kpis[2];
  const t = { readableMessages: 100, listedMessages: 20, readableAirtimeMs: 60000, listedAirtimeMs: 9000, readableRelayAirtimeMs: 120000, listedRelayAirtimeMs: 0 };
  eq(tile(t).value, '—');
  assert.ok(/no repeater identified for the senders listed$/.test(tile(t).label), tile(t).label);
  // Nobody is listed: a true zero.
  eq(tile(Object.assign({}, t, { listedMessages: 0, listedAirtimeMs: 0 })).value, '0 %');
  eq(tile(Object.assign({}, t, { listedRelayAirtimeMs: 30000 })).value, '25 %');
});
test('#1804 M3 help text: in the Airtime tab\'s words; an older server keeps one transmission each', () => {
  const t = AS.replyRuleText(RELAY.replyRule, true);
  for (const re of [/multiplied by the number of different repeaters/, /own transmission is not counted/, /too high or too low/,
    /no observer heard is missing/, /repeaters still ahead in its path count, seen or not/,
    /a repeater whose short prefix fits several repeaters counts only when its neighbours in the path show which one it is/]) assert.ok(re.test(t), re + ' in: ' + t);
  const o = AS.replyRuleText(REPLY.replyRule, false);
  assert.ok(/one transmission, not its repeats/.test(o) && !/still ahead/.test(o), o);
});
// The resolver looks among repeaters and room servers only and uses the
// neighbours in the path (resolveHopWithContext, neighbor_builder.go
// isRelayRole): an ambiguous prefix can count, and "nodes" is wrong. The
// words are those of the Overview's Relay Airtime Share (PR 1850).
test('#1804 M3 fix 1: the page, the guide and the api-spec give the prefix rule of Relay Airtime Share', () => {
  const page = AS.replyRuleText(RELAY.replyRule, true);
  const guide = fs.readFileSync(path.join(__dirname, 'docs', 'user-guide', 'analytics.md'), 'utf8');
  const bots = guide.split('\n').filter(l => l.startsWith('- **Airtime with repeats.**'));
  eq(bots.length, 1, 'the Bots part of the guide has one airtime paragraph');
  const spec = fs.readFileSync(path.join(__dirname, 'docs', 'api-spec.md'), 'utf8');
  const i = spec.indexOf('- **Airtime with repeats (#1804 M3).**');
  assert.ok(i >= 0, 'the api-spec has the airtime paragraph');
  const specPara = spec.slice(i, spec.indexOf('\n- **', i + 1)).replace(/\s+/g, ' ');
  for (const [name, t] of [['page', page], ['guide', bots[0]], ['api-spec', specPara]]) {
    assert.ok(!/fits several nodes/.test(t), name + ': the prefix index holds repeaters only, not every node: ' + t);
    assert.ok(!/prefix fits several \w+ is not counted/.test(t), name + ': an ambiguous prefix can count: ' + t);
  }
  const rule = 'a repeater whose short prefix fits several repeaters counts only when its neighbours in the path show which one it is';
  assert.ok(bots[0].includes(rule), bots[0]);
  assert.ok(specPara.includes('a hop prefix that fits several repeaters counts only when the neighbour graph leaves one candidate next to a neighbouring node in the path or to the observer'), specPara);
  assert.ok(specPara.includes('a hop no repeater can be named for is not counted'), specPara);
});
test('#1804 M3 render: the share per day as charts with their numbers; the table and detail show the repeats', async () => {
  const st = await renderReply(RELAY, '#/analytics?tab=automatic-senders&bot=HarbourBot');
  const charts = st.el.byClass('as-overview')[0].byClass('as-chart');
  eq(charts.map(c => c.byTag('figcaption')[0].textContent), ['Messages per day (UTC)',
    'Share of readable messages from the senders listed, per day (UTC)', 'Share of the airtime with repeats, per day (UTC)',
    'Messages of the senders listed, per hour of the day (UTC)']);
  const msg = charts[1], air = charts[2];
  eq(msg.byClass('as-col').length, 7);
  eq(msg.byClass('as-scale')[0].textContent, 'Highest: 17 %');
  eq(msg.byClass('as-nums')[0].byTag('td')[0].textContent, '17 % (200 of 1,200)');
  eq(air.byClass('as-nums')[0].byTag('td')[6].textContent, '25 % (10 min of 40 min)');
  assert.ok(/^12-17: Senders listed 25 % \(10 min of 40 min\)$/.test(air.byClass('as-col')[6].title), air.byClass('as-col')[6].title);
  eq(air.byClass('as-col')[6].byClass('as-seg')[0].style.height, '100%', 'the highest share fills the bar');
  const row = rowByKey(st.el, 'n|HarbourBot');
  eq(row.byClass('as-air')[0].textContent, '29 min', 'the Airtime column: with repeats');
  const facts = st.el.byClass('as-detail')[0].byClass('as-facts').map(p => p.textContent).join(' | ');
  assert.ok(/29 min of airtime with repeats \(289 s for its own transmissions\)/.test(facts), facts);
  assert.ok(/own transmission is not counted/.test(st.el.byClass('as-how-reply')[0].textContent));
});
test('#1804 M3 render: an older server shows the message share and one transmission each, no airtime share', async () => {
  const st = await renderReply(REPLY, '#/analytics?tab=automatic-senders&bot=HarbourBot');
  const caps = st.el.byClass('as-overview')[0].byClass('as-chart').map(c => c.byTag('figcaption')[0].textContent);
  eq(caps, ['Messages per day (UTC)', 'Share of readable messages from the senders listed, per day (UTC)', 'Messages of the senders listed, per hour of the day (UTC)']);
  eq(rowByKey(st.el, 'n|HarbourBot').byClass('as-air')[0].textContent, '289 s');
  const facts = st.el.byClass('as-detail')[0].byClass('as-facts').map(p => p.textContent).join(' | ');
  assert.ok(/289 s of airtime/.test(facts) && !/repeats/.test(facts), facts);
});
// The share charts are kept and updated in place like the other overview
// charts (makeChart, PR 1846 N1), so an open Numbers table stays open.
testSerial('#1804 M3 refresh: the share charts are updated in place, the airtime share leaves with an older answer', async () => {
  const st = await renderReply(RELAY);
  const chart = cls => st.el.byClass('as-overview')[0].byClass(cls)[0];
  const msg = chart('as-chart-share'), air = chart('as-chart-airshare');
  const perDay = RELAY.totals.perDay.map((x, i) => i === 6 ? Object.assign({}, x, { listed: 400, listedRelayAirtimeMs: 1200000 }) : x);
  st.data = Object.assign({}, RELAY, { totals: Object.assign({}, RELAY.totals, { perDay }) });
  await AS.refresh();
  assert.ok(chart('as-chart-share') === msg && chart('as-chart-airshare') === air, 'the same chart elements');
  eq(msg.byClass('as-nums')[0].byTag('td')[6].textContent, '33 % (400 of 1,206)');
  eq(air.byClass('as-nums')[0].byTag('td')[6].textContent, '50 % (20 min of 40 min)');
  eq(air.byClass('as-scale')[0].textContent, 'Highest: 50 %');
  st.data = REPLY; // an older server: no repeat airtime
  await AS.refresh();
  eq(st.el.byClass('as-overview')[0].byClass('as-chart-airshare').length, 0);
  assert.ok(chart('as-chart-share') === msg, 'the message share stays');
});
testSerial('#1804 M3 refresh: a changed repeat airtime redraws the row', async () => {
  const st = await renderReply(RELAY);
  const before = rowByKey(st.el, 'n|Echo One');
  st.data = Object.assign({}, RELAY, { senders: RELAY.senders.map(x => x.name === 'Echo One' ? Object.assign({}, x, { relayAirtimeMs: 120000 }) : x) });
  await AS.refresh();
  const after = rowByKey(st.el, 'n|Echo One');
  assert.ok(after !== before, 'a new row element');
  eq(after.byClass('as-air')[0].textContent, '120 s');
});

// ---- PR 1856 review: N2 (no 0 that means "not known") and N3 ----
test('PR 1856 N2 senderAirtime: repeats when identified, else own transmissions said so, — when nothing is known', () => {
  const s = o => Object.assign({ airtimeMs: 289000, relayAirtimeMs: null }, o);
  eq(AS.senderAirtime(s({ relayAirtimeMs: 1734000 }), true),
    { text: '29 min', note: '', facts: '29 min of airtime with repeats (289 s for its own transmissions)' });
  eq(AS.senderAirtime(s({ relayAirtimeMs: 0 }), true),
    { text: '289 s', note: '(own transmissions: no repeater identified)', facts: '289 s of airtime for its own transmissions (no repeater identified in the paths heard)' },
    'no repeater identified: never "0 s"');
  eq(AS.senderAirtime(s({ relayAirtimeMs: 0, airtimeMs: 0 }), true), { text: '—', note: '(no airtime known)', facts: 'airtime not known' });
  eq(AS.senderAirtime(s({}), true), { text: '289 s', note: '(own transmissions only)', facts: '289 s of airtime for its own transmissions' },
    'a row without the count in an answer that has it');
  eq(AS.senderAirtime(s({}), false), { text: '289 s', note: '', facts: '289 s of airtime' }, 'an older server');
  eq(AS.senderAirtime(s({ airtimeMs: 0 }), false).text, '—');
  eq([AS.airtimeLabel(true), AS.airtimeLabel(false)], ['Airtime with repeats', 'Airtime']);
  assert.ok(/no repeater identified in its messages' paths shows the airtime of its own transmissions instead, marked so, and "—" means no airtime is known/
    .test(AS.replyRuleText(RELAY.replyRule, true)));
  assert.ok(!/no repeater identified/.test(AS.replyRuleText(RELAY.replyRule, false)));
});
test('PR 1856 N2 render: the header says what is counted; a sender with no repeater identified shows its own airtime, marked', async () => {
  const none = Object.assign({}, RELAY, { senders: RELAY.senders.map(x => x.name === 'HarbourBot' ? Object.assign({}, x, { relayAirtimeMs: 0 }) : x) });
  const st = await renderReply(none, '#/analytics?tab=automatic-senders&bot=HarbourBot');
  const ths = st.el.byClass('as-table')[0].byTag('th').map(t => t.textContent);
  eq(ths[5], 'Airtime with repeats');
  const cellEl = rowByKey(st.el, 'n|HarbourBot').byClass('as-air')[0];
  eq(cellEl.attrs['data-label'], 'Airtime with repeats', 'the phone card says it too');
  eq(cellEl.textContent, '289 s(own transmissions: no repeater identified)');
  eq(cellEl.byClass('as-sub').length, 1);
  assert.ok(!/(^|\D)0 s/.test(cellEl.textContent), cellEl.textContent);
  eq(rowByKey(st.el, 'n|Echo One').byClass('as-air')[0].textContent, '60 s', 'a sender with repeats: the number alone');
  const facts = st.el.byClass('as-detail')[0].byClass('as-facts').map(p => p.textContent).join(' | ');
  assert.ok(/289 s of airtime for its own transmissions \(no repeater identified in the paths heard\)/.test(facts), facts);
  assert.ok(!/0 s of airtime with repeats/.test(facts), facts);
  const old = await renderReply(REPLY);
  eq(old.el.byClass('as-table')[0].byTag('th')[5].textContent, 'Airtime', 'an older server: one transmission each, said in the help text');
  eq(rowByKey(old.el, 'n|HarbourBot').byClass('as-air')[0].attrs['data-label'], 'Airtime');
});
testSerial('PR 1856 N2 refresh: the header and the rows follow the answer', async () => {
  const st = await renderReply(RELAY);
  const th = () => st.el.byClass('as-table')[0].byTag('th')[5].textContent;
  eq(th(), 'Airtime with repeats');
  st.data = REPLY;
  await AS.refresh();
  eq(th(), 'Airtime');
  eq(rowByKey(st.el, 'n|Echo One').byClass('as-air')[0].attrs['data-label'], 'Airtime', 'the row is redrawn with the new label');
});
// The airtime share is drawn only when every day has its airtime: a day
// without it (a partial answer) would be a bar of no value.
test('PR 1856 N3 render: no airtime share when a day has no airtime with repeats; the message share stays', async () => {
  const perDay = RELAY.totals.perDay.map((x, i) => i === 3 ? { date: x.date, listed: x.listed, all: x.all } : x);
  const st = await renderReply(Object.assign({}, RELAY, { totals: Object.assign({}, RELAY.totals, { perDay }) }));
  const ov = st.el.byClass('as-overview')[0];
  eq(ov.byClass('as-chart-airshare').length, 0);
  eq(ov.byClass('as-chart-share').length, 1);
  eq(AS.buildModel(st.data, V({}), fmtId).kpis[2].value, '25 %', 'the airtime tile still counts the repeats');
});

// ---- 7. analytics.js wiring ----
const analyticsSrc = fs.readFileSync(path.join(__dirname, 'public', 'analytics.js'), 'utf8');
test('analytics.js: the tab button is hidden until the client config says on', () => {
  assert.ok(/<button class="tab-btn" data-tab="automatic-senders" hidden>Bots<\/button>/.test(analyticsSrc));
  assert.ok(/MC_AUTOMATIC_SENDERS === true/.test(analyticsSrc));
  assert.ok(/'automatic-senders': \['as', 'asstate', 'view', 'bot'\]/.test(analyticsSrc));
  eq(AS.URL_PARAMS, ['as', 'asstate', 'view', 'bot']);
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

// ---- #2099: a steady sender on two channels names both ----
// A sender listed only for its rhythm whose messages are gone has run groups
// on #pulse (11) and #tick (12): the row counts 23 and must name both. The
// first repeater belongs to one channel only, so it is shown for one channel.
function goneSender(name, ids) {
  return sender({ name, messages: 0, airtimeMs: 0, relayAirtimeMs: 0, channels: [], lastSeen: '', samplePackets: [], steadyEntryIds: ids });
}
function channelCellOf(entries, senders, key) {
  return renderReply(Object.assign({}, REPLY, { entries, senders })).then(st => {
    const tr = rowByKey(st.el, key);
    const td = tr.byClass('as-channel')[0];
    return { td, text: td.textContent, tr, st, hop: td.byClass('as-hop') };
  });
}
const gTwo = [
  entry({ id: ID(61), groupId: ID(61), channelHash: '12', channelName: '#pulse', firstHop: '49321F', messages: 11, lastSeen: T(90), stoppedAt: T(91) }),
  entry({ id: ID(62), groupId: ID(62), channelHash: '34', channelName: '#tick', firstHop: 'AB12', messages: 12, lastSeen: T(80), stoppedAt: T(81) }),
];
test('#2099: two channels: both named, no first repeater, messages as counted', async () => {
  const r = await channelCellOf(gTwo, [goneSender('Twin', [ID(61), ID(62)])], 'n|Twin');
  eq(r.td.byTag('bdi').map(b => b.textContent), ['#pulse', '#tick'], 'both channels, newest first');
  assert.ok(!/first repeater|49321F|AB12/.test(r.text), r.text);
  eq(r.hop.length, 0, 'no first-repeater line');
  eq(r.tr.byClass('as-msgs')[0].textContent.startsWith('23'), true);
  eq(r.td.byTag('button').length, 0, 'no +N more for two');
});
test('#2099: three channels: two named and +1 more, which opens the row', async () => {
  const es = gTwo.concat(entry({ id: ID(63), groupId: ID(63), channelHash: '56', channelName: '#beat', firstHop: 'CD34', lastSeen: T(70), stoppedAt: T(71) }));
  const r = await channelCellOf(es, [goneSender('Trio', [ID(61), ID(62), ID(63)])], 'n|Trio');
  eq(r.td.byTag('bdi').map(b => b.textContent), ['#pulse', '#tick']);
  const b = r.td.byTag('button');
  eq(b.length, 1);
  eq(b[0].textContent, '+1 more');
  eq(b[0].getAttribute('aria-label'), '+1 more channel: Show details of ⁨Trio⁩');
  assert.ok(!/first repeater/.test(r.text), r.text);
});
test('#2099: two groups on one channel look as one group: its name and the newest first repeater', async () => {
  const es = [
    entry({ id: ID(61), groupId: ID(61), channelHash: '12', channelName: '#pulse', firstHop: '49321F', lastSeen: T(90), stoppedAt: T(91) }),
    entry({ id: ID(62), groupId: ID(62), channelHash: '12', channelName: '#pulse', firstHop: 'AB12', lastSeen: T(80), stoppedAt: T(81) }),
  ];
  const r = await channelCellOf(es, [goneSender('Same', [ID(61), ID(62)])], 'n|Same');
  eq(r.td.byTag('bdi').map(b => b.textContent), ['#pulse']);
  eq(r.text, '#pulsefirst repeater 49321F');
});
test('#2099: one group is unchanged', async () => {
  const r = await channelCellOf(gTwo.slice(0, 1), [goneSender('Solo', [ID(61)])], 'n|Solo');
  eq(r.text, '#pulsefirst repeater 49321F');
});
test('#2099: the detail of a two-channel row shows each group with its channel and first repeater', async () => {
  const st = await renderReply(Object.assign({}, REPLY, { entries: gTwo, senders: [goneSender('Twin', [ID(61), ID(62)])] }), '#/analytics?tab=automatic-senders&bot=Twin');
  const det = st.el.byClass('as-detail')[0];
  assert.ok(det, 'the detail is open');
  const t = det.textContent;
  assert.ok(/#pulse/.test(t) && /#tick/.test(t) && /49321F/.test(t) && /AB12/.test(t), t);
});

Promise.all(pending).then(async () => {
  for (const [name, fn] of serial) {
    try { await fn(); passed++; console.log('  ✓ ' + name); } catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
});
