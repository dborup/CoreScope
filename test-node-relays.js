/**
 * #951 M2 — "Where this node's traffic goes" on the node page. The real
 * public/observer-relays.js (the shared section, node wording) and
 * public/node-relays.js (the lazy, deep-linked card) in a vm sandbox, with a
 * minimal DOM stub that throws on innerHTML.
 *
 * Input: GET /api/nodes/{pubkey}/relays (cmd/server/relay_graph_route.go).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

let passed = 0, failed = 0;
const pending = [];
function t(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      pending.push(r.then(() => { passed++; console.log('  ✓ ' + name); }, (e) => { failed++; console.error('  ✗ ' + name + ': ' + e.message); }));
      return;
    }
    passed++; console.log('  ✓ ' + name);
  } catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}

// ---- DOM stub ----
function makeEl(tag) {
  const el = {
    tagName: tag.toUpperCase(), className: '', textContent: '', title: '', href: '', type: '', id: '',
    hidden: false, disabled: false, tabIndex: 0, style: {}, attrs: {}, children: [], listeners: {}, parent: null,
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
    appendChild(c) { c.parent = this; this.children.push(c); return c; },
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
    dispatch(type) { (this.listeners[type] || []).forEach(fn => fn()); },
    click() { this.dispatch('click'); },
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); },
    focus() { doc.activeElement = this; },
    contains(o) { for (let e = o; e; e = e.parent) if (e === this) return true; return false; },
    querySelector() { return null; },
  };
  // textContent = '' empties the element, as in a browser.
  let txt = '';
  Object.defineProperty(el, 'textContent', {
    get() { return txt; },
    set(v) { txt = String(v); if (txt === '') el.children = []; },
  });
  Object.defineProperty(el, 'innerHTML', { set() { throw new Error('innerHTML used'); }, get() { return ''; } });
  return el;
}
const doc = { createElement: makeEl, createElementNS: (ns, t) => makeEl(t), activeElement: null };
function all(root, pred, out = []) {
  if (pred(root)) out.push(root);
  root.children.forEach(c => all(c, pred, out));
  return out;
}
const byTestId = (root, id) => all(root, e => e.attrs['data-testid'] === id);
const byTag = (root, tag) => all(root, e => e.tagName === tag.toUpperCase());
const text = (root) => (root.textContent || '') + root.children.map(text).join(' ');

const ctx = { window: {}, URLSearchParams, Math, Number, String, Array, Object, Promise, encodeURIComponent, console };
vm.createContext(ctx);
for (const f of ['public/layered-layout.js', 'public/relay-graph.js', 'public/observer-relays.js', 'public/node-relays.js']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, f), 'utf8'), ctx);
}
const R = ctx.window.ObserverRelays;
const N = ctx.window.NodeRelays;
const tick = () => new Promise(r => setTimeout(r, 0));

const PK = 'e5f6' + '1'.repeat(60);
const RULES = { dependency_min_sole_share: 0.2, dependency_min_packets: 50, dependency_min_sender_areas: 2, min_edge_count: 3 };
function node(key, extra) {
  return Object.assign({ key: key, prefix: key.slice(0, 4).toUpperCase(), name: 'R-' + key.slice(0, 4), role: 'repeater',
    lat: 56, lon: 10, resolved: true, layer: 1, packets: 100, share: 0.5, sole_packets: 10, sole_share: 0.05,
    sender_areas: 3, dependency: false }, extra || {});
}
function resp(extra, totals) {
  return Object.assign({
    anchor: { kind: 'node', id: PK, name: 'Anchor' },
    window: { hours: 24, since: '2026-12-23T00:00:00Z', max_hours: 168, max_packets: 2000 },
    totals: Object.assign({ packets: 812, observations: 9000, flood_observations: 8800, direct_observations: 200, direct_packets: 0,
      zero_hop_packets: 10, hops: 20000, unresolved_hops: 800, one_byte_packets: 0, withheld_hops: 0, withheld_dependency: false, truncated: false }, totals || {}),
    rules: RULES,
    nodes: [
      node('aa11' + '0'.repeat(60), { name: 'DK_5550_R01', dependency: true, sole_share: 0.52, share: 0.7, sole_packets: 420, sender_areas: 4 }),
      node('bb22' + '0'.repeat(60), { name: 'DK_5492_Vissenbjerg', share: 0.44, sole_share: 0.02, layer: 3 }),
    ],
    edges: [],
  }, extra || {});
}

console.log('\n=== #951 M2 node relays ===');

t('node wording: title, summary, "only way out", sent-by coverage, observers survivor note', () => {
  assert.strictEqual(N.TITLE, "Where this node's traffic goes");
  const d = R.describe(resp());
  assert.strictEqual(d.summary, 'Last 24 h · 812 packets it sent or relayed');
  assert.ok(/went on only through DK_5550_R01/.test(d.dependencyNote), d.dependencyNote);
  assert.ok(/may or may not take over/.test(d.dependencyNote));
  assert.ok(d.notes.some(n => /Sent counts only this node's own adverts/.test(n)), d.notes.join('|'));
  assert.ok(d.notes.some(n => /^Based on packets observers did hear/.test(n)), d.notes.join('|'));
  assert.ok(!d.notes.some(n => /this observer/.test(n)), 'observer wording on a node page');
});

t('node wording: no dependency names "the only way out"', () => {
  const r = resp();
  r.nodes[0].dependency = false;
  r.nodes[0].sole_share = 0.1;
  assert.ok(/the only way out for 20% or more/.test(R.describe(r).noDependency), R.describe(r).noDependency);
});

t('node wording: direct-only and truncated states', () => {
  const empty = R.describe(resp({ nodes: [] }, { packets: 0, direct_packets: 7 }));
  assert.ok(/only on direct routes/.test(empty.empty), empty.empty);
  const cut = R.describe(resp({}, { truncated: true }));
  assert.ok(cut.notes.some(n => /newest packets \(at most 2,000\)/.test(n)), cut.notes.join('|'));
});

t('node wording: copies on which the node could not be named are counted in a note (#1719, PR 1688 review)', () => {
  const some = R.describe(resp({}, { skipped_copies: 1234 }));
  assert.ok(some.notes.some(n => n === "1,234 copies on which this node could not be named (another route, or a hash it shares) are left out."), some.notes.join('|'));
  const one = R.describe(resp({}, { skipped_copies: 1 }));
  assert.ok(one.notes.some(n => /^1 copy on which/.test(n)), one.notes.join('|'));
  assert.ok(!R.describe(resp()).notes.some(n => /could not be named/.test(n)), 'no note without skipped copies');
});

t('observer wording is unchanged by the node kind', () => {
  const r = resp({ anchor: { kind: 'observer', id: 'OBS', name: 'Obs' } });
  delete r.window.max_packets;
  const d = R.describe(r);
  assert.strictEqual(d.summary, 'Last 24 h · 812 packets');
  assert.ok(/came in only through/.test(d.dependencyNote));
  assert.ok(d.notes.some(n => /^Based on packets this observer did hear/.test(n)));
  assert.ok(!d.notes.some(n => /adverts/.test(n)));
});

t('section: node headings "Only way out", rows link to node pages', () => {
  const root = R.section(resp(), { hours: 24 }, doc);
  const s = text(root);
  assert.ok(s.includes('Only way out (all copies went on through it)'), s);
  assert.ok(!s.includes('Only way in'), s);
  const dep = byTestId(root, 'obs-relays-dep-row');
  assert.strictEqual(dep.length, 1);
  assert.strictEqual(byTag(dep[0], 'a')[0].href, '#/nodes/' + 'aa11' + '0'.repeat(60));
});

t('sectionHash: open writes section=relays and the window; close drops both, keeps the rest', () => {
  assert.strictEqual(N.sectionHash('#/nodes/' + PK, true, 24), '#/nodes/' + PK + '?section=relays');
  assert.strictEqual(N.sectionHash('#/nodes/' + PK + '?tab=x', true, 168), '#/nodes/' + PK + '?tab=x&section=relays&relays=7d');
  assert.strictEqual(N.sectionHash('#/nodes/' + PK + '?section=relays&relays=7d&tab=x', false, 168), '#/nodes/' + PK + '?tab=x');
  assert.strictEqual(N.sectionHash('#/nodes/' + PK + '?section=node-packets', false, 24), '#/nodes/' + PK + '?section=node-packets');
  assert.strictEqual(N.isOpen('#/nodes/' + PK + '?section=relays'), true);
  assert.strictEqual(N.isOpen('#/nodes/' + PK + '?section=node-neighbors'), false);
});

// A browser-ish window: location.hash and history.replaceState.
function fakeWin(hash) {
  const w = { location: { pathname: '/', search: '', hash: hash }, writes: [] };
  w.history = { state: null, replaceState(s, t, url) { w.writes.push(url); w.location.hash = url.slice(url.indexOf('#')); } };
  return w;
}
function fakeApi(answer) {
  const calls = [];
  const fn = (p) => { calls.push(p); return typeof answer === 'function' ? answer(p) : Promise.resolve(answer); };
  fn.calls = calls;
  return fn;
}

t('mount: nothing is fetched until the section is opened', async () => {
  const el = makeEl('div');
  const api = fakeApi(resp());
  const win = fakeWin('#/nodes/' + PK);
  N.mount(el, PK, { api: api, win: win, doc: doc });
  await tick();
  assert.strictEqual(api.calls.length, 0, 'fetched on a closed section');
  const details = byTag(el, 'details')[0];
  assert.ok(details && !details.open);
  assert.ok(text(byTag(details, 'summary')[0]).includes("Where this node's traffic goes"));
  details.open = true;
  details.dispatch('toggle');
  await tick();
  assert.deepStrictEqual(api.calls, ['/nodes/' + PK + '/relays?hours=24']);
  assert.strictEqual(win.location.hash, '#/nodes/' + PK + '?section=relays');
  assert.strictEqual(byTestId(el, 'obs-relays').length, 1);
  // Closed and opened again: the answer of the visit is reused.
  details.open = false;
  details.dispatch('toggle');
  assert.strictEqual(win.location.hash, '#/nodes/' + PK);
  details.open = true;
  details.dispatch('toggle');
  await tick();
  assert.strictEqual(api.calls.length, 1, 'refetched on reopen');
  assert.strictEqual(byTestId(el, 'obs-relays').length, 1);
});

t('mount: ?section=relays opens it and fetches once (the toggle event too)', async () => {
  const el = makeEl('div');
  const api = fakeApi(resp());
  const win = fakeWin('#/nodes/' + PK + '?section=relays&relays=7d');
  N.mount(el, PK, { api: api, win: win, doc: doc });
  const details = byTag(el, 'details')[0];
  assert.strictEqual(details.open, true);
  await tick();
  const drawn = byTestId(el, 'obs-relays')[0];
  assert.ok(drawn, 'not drawn');
  details.dispatch('toggle'); // a browser fires it for the open set in code
  await tick();
  assert.deepStrictEqual(api.calls, ['/nodes/' + PK + '/relays?hours=168']);
  assert.strictEqual(byTestId(el, 'obs-relays')[0], drawn, 'drawn again (a "Show all" would be lost)');
  assert.strictEqual(win.writes.length, 0, 'the deep link was rewritten');
});

t('mount: the window buttons fetch 7 d and write relays=7d', async () => {
  const el = makeEl('div');
  const api = fakeApi((p) => Promise.resolve(resp({ window: { hours: /168/.test(p) ? 168 : 24, max_hours: 168, max_packets: 2000 } })));
  const win = fakeWin('#/nodes/' + PK + '?section=relays');
  N.mount(el, PK, { api: api, win: win, doc: doc });
  await tick();
  const seven = all(el, e => e.attrs['data-hours'] === '168' && e.tagName === 'BUTTON')[0];
  seven.click();
  await tick();
  assert.deepStrictEqual(api.calls, ['/nodes/' + PK + '/relays?hours=24', '/nodes/' + PK + '/relays?hours=168']);
  assert.strictEqual(win.location.hash, '#/nodes/' + PK + '?section=relays&relays=7d');
  assert.strictEqual(byTestId(el, 'obs-relays')[0].attrs['data-hours'], '168');
});

t('mount: a failed answer keeps Retry and the window buttons; Retry asks again', async () => {
  const el = makeEl('div');
  let fail = true;
  const api = fakeApi(() => fail ? Promise.reject(Object.assign(new Error('x'), { status: 429 })) : Promise.resolve(resp()));
  const win = fakeWin('#/nodes/' + PK + '?section=relays');
  N.mount(el, PK, { api: api, win: win, doc: doc });
  await tick(); await tick();
  assert.strictEqual(byTestId(el, 'obs-relays-error').length, 1);
  assert.ok(/busy \(429\)/.test(text(el)), text(el));
  fail = false;
  byTestId(el, 'obs-relays-retry')[0].click();
  await tick(); await tick();
  assert.strictEqual(api.calls.length, 2);
  assert.strictEqual(byTestId(el, 'obs-relays').length, 1);
});

t('mount: a kept card of the same node is not mounted again; another node starts fresh', async () => {
  const el = makeEl('div');
  const api = fakeApi(resp());
  const win = fakeWin('#/nodes/' + PK + '?section=relays');
  N.mount(el, PK, { api: api, win: win, doc: doc });
  await tick();
  N.mount(el, PK, { api: api, win: win, doc: doc });
  await tick();
  assert.strictEqual(byTag(el, 'details').length, 1);
  assert.strictEqual(api.calls.length, 1);
  const other = 'cc33' + '3'.repeat(60);
  N.mount(el, other, { api: api, win: fakeWin('#/nodes/' + other), doc: doc });
  assert.strictEqual(byTag(el, 'details').length, 1);
  assert.strictEqual(byTag(el, 'details')[0].open, false);
  assert.strictEqual(el.getAttribute('data-node'), other);
});

t('a late answer for a closed section is not drawn', async () => {
  const el = makeEl('div');
  let release;
  const api = fakeApi(() => new Promise(r => { release = r; }));
  const win = fakeWin('#/nodes/' + PK + '?section=relays');
  N.mount(el, PK, { api: api, win: win, doc: doc });
  const details = byTag(el, 'details')[0];
  details.open = false;
  details.dispatch('toggle');
  release(resp());
  await tick();
  assert.strictEqual(byTestId(el, 'obs-relays').length, 0);
});

t('nodes.js wires the card: kept across re-renders, ?section=relays scrolls to it, index.html loads it', () => {
  const nodes = fs.readFileSync(path.join(__dirname, 'public/nodes.js'), 'utf8');
  assert.ok(/FULL_NODE_LATE_PARTS = \[[^\]]*'node-relays'/.test(nodes), 'node-relays not a kept part');
  assert.ok(/id="node-relays"/.test(nodes), 'no card');
  assert.ok(/NodeRelays\.mount\(/.test(nodes), 'not mounted');
  assert.ok(/relays: 'node-relays'/.test(nodes), 'no ?section=relays alias');
  const html = fs.readFileSync(path.join(__dirname, 'public/index.html'), 'utf8');
  // Both are read when the page draws, not when they load: order is free.
  assert.ok(html.includes('src="observer-relays.js?v=__BUST__"') && html.includes('src="node-relays.js?v=__BUST__"'), 'scripts not loaded');
});

// ---- #951 M3: the drawn graph on the node page ----
t('sectionHash: closing the card drops relaysGraph too', () => {
  assert.strictEqual(N.sectionHash('#/nodes/' + PK + '?section=relays&relaysGraph=1&tab=x', false, 24), '#/nodes/' + PK + '?tab=x');
  assert.strictEqual(N.sectionHash('#/nodes/' + PK + '?relaysGraph=1', true, 24), '#/nodes/' + PK + '?relaysGraph=1&section=relays');
});

function withEdges() {
  const r = resp();
  r.edges = [{ from: PK, to: r.nodes[0].key, count: 60 }, { from: r.nodes[0].key, to: r.nodes[1].key, count: 20 }];
  return r;
}

t('mount: ?relaysGraph=1 opens the graph; its button writes and drops relaysGraph=1', async () => {
  const el = makeEl('div');
  const api = fakeApi(withEdges());
  const win = fakeWin('#/nodes/' + PK + '?section=relays&relaysGraph=1');
  N.mount(el, PK, { api: api, win: win, doc: doc });
  await tick();
  const btn = byTestId(el, 'obs-relays-graph-toggle')[0];
  assert.ok(btn, 'no graph button');
  assert.strictEqual(btn.attrs['aria-expanded'], 'true');
  assert.strictEqual(all(el, e => e.tagName === 'SVG').length, 1);
  btn.click();
  assert.strictEqual(win.location.hash, '#/nodes/' + PK + '?section=relays');
  btn.click();
  assert.strictEqual(win.location.hash, '#/nodes/' + PK + '?section=relays&relaysGraph=1');
  assert.strictEqual(api.calls.length, 1, 'the graph asks the server nothing');
});

t('mount: a closed card never draws the graph', async () => {
  const el = makeEl('div');
  const api = fakeApi(withEdges());
  N.mount(el, PK, { api: api, win: fakeWin('#/nodes/' + PK + '?relaysGraph=1'), doc: doc });
  await tick();
  assert.strictEqual(api.calls.length, 0);
  assert.strictEqual(all(el, e => e.tagName === 'SVG').length, 0);
});

Promise.all(pending).then(() => {
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
});
