/**
 * #951 M1 — "Repeaters your traffic depends on" on the observer page. The
 * real public/observer-relays.js in a vm sandbox, with a minimal DOM stub
 * (createElement / textContent / setAttribute / appendChild only: the module
 * must not build HTML strings from node fields).
 *
 * Input: GET /api/observers/{id}/relays (cmd/server/relay_graph.go).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

let passed = 0, failed = 0;
function t(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}

// ---- DOM stub ----
function makeEl(tag) {
  const el = {
    tagName: tag.toUpperCase(), className: '', textContent: '', title: '', href: '', type: '',
    hidden: false, disabled: false, tabIndex: 0, style: {}, attrs: {}, children: [], listeners: {}, parent: null,
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
    appendChild(c) { c.parent = this; this.children.push(c); return c; },
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
    click() { (this.listeners.click || []).forEach(fn => fn()); },
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); },
    focus() { doc.activeElement = this; },
  };
  Object.defineProperty(el, 'innerHTML', { set() { throw new Error('innerHTML used'); }, get() { return ''; } });
  return el;
}
const doc = { createElement: makeEl, activeElement: null };
function all(root, pred, out = []) {
  if (pred(root)) out.push(root);
  root.children.forEach(c => all(c, pred, out));
  return out;
}
const byTestId = (root, id) => all(root, e => e.attrs['data-testid'] === id);
const text = (root) => (root.textContent || '') + root.children.map(text).join(' ');

const SRC = path.join(__dirname, 'public/observer-relays.js');
const ctx = { window: {}, URLSearchParams, Math, Number, String, Array, Object, encodeURIComponent };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(SRC, 'utf8'), ctx);
const R = ctx.window.ObserverRelays;
const plain = v => JSON.parse(JSON.stringify(v));

const RULES = { dependency_min_sole_share: 0.2, dependency_min_packets: 50, dependency_min_sender_areas: 2, min_edge_count: 3 };
function node(key, extra) {
  return Object.assign({ key: key, prefix: key.slice(0, 4).toUpperCase(), name: 'R-' + key.slice(0, 4), role: 'repeater',
    lat: 56, lon: 10, resolved: true, layer: 2, packets: 100, share: 0.5, sole_packets: 10, sole_share: 0.05,
    sender_areas: 3, dependency: false }, extra || {});
}
function resp(extra, totals) {
  return Object.assign({
    anchor: { kind: 'observer', id: 'OBS', name: 'Obs' },
    window: { hours: 24, since: '2026-12-23T00:00:00Z', max_hours: 168 },
    totals: Object.assign({ packets: 3214, observations: 9000, flood_observations: 8800, direct_observations: 200, direct_packets: 150,
      zero_hop_packets: 10, hops: 20000, unresolved_hops: 800, one_byte_packets: 418, withheld_hops: 0, withheld_dependency: false, truncated: false }, totals || {}),
    rules: RULES,
    nodes: [
      node('aa11' + '0'.repeat(60), { name: 'TwinOak Ebeltoft', dependency: true, sole_share: 0.236, share: 0.24, sole_packets: 760, sender_areas: 22, kommune: { code: '0706', name: 'Syddjurs' } }),
      node('bb22' + '0'.repeat(60), { name: 'TwinOak Base', share: 0.83, sole_share: 0.12 }),
      node('?EF', { key: '?EF', prefix: 'EF', name: undefined, resolved: false, share: 0.14, sole_share: 0.01, lat: null, lon: null }),
    ],
    edges: [],
  }, extra || {});
}

console.log('\n=== #951 M1 observer relays ===');

t('module exports its helpers and the title', () => {
  for (const k of ['windowFromHash', 'windowHash', 'groups', 'describe', 'section', 'pct']) assert.strictEqual(typeof R[k], 'function', k);
  assert.strictEqual(R.TITLE, 'Repeaters your traffic depends on');
});

t('window in the URL: default 24 h, ?relays=7d is 168 h', () => {
  assert.strictEqual(R.windowFromHash('#/observers/ABC'), 24);
  assert.strictEqual(R.windowFromHash('#/observers/ABC?section=relays'), 24);
  assert.strictEqual(R.windowFromHash('#/observers/ABC?relays=7d'), 168);
  assert.strictEqual(R.windowFromHash('#/observers/ABC?relays=bogus'), 24);
});

t('windowHash writes the window and section=relays, keeps other params', () => {
  assert.strictEqual(R.windowHash('#/observers/ABC?x=1', 168), '#/observers/ABC?x=1&relays=7d&section=relays');
  assert.strictEqual(R.windowHash('#/observers/ABC?relays=7d&section=relays', 24), '#/observers/ABC?section=relays');
  assert.strictEqual(R.windowFromHash(R.windowHash('#/observers/ABC', 168)), 168);
});

t('windowHash keeps another open section (review 9)', () => {
  assert.strictEqual(R.windowHash('#/observers/ABC?section=score-data', 168), '#/observers/ABC?section=score-data&relays=7d');
  assert.strictEqual(R.windowHash('#/observers/ABC?relays=7d&section=obs-placement', 24), '#/observers/ABC?section=obs-placement');
  assert.strictEqual(R.windowHash('#/observers/ABC?section=score', 168), '#/observers/ABC?section=score&relays=7d');
  // A section that is only a place to scroll to gives way: the link opens here.
  for (const s of ['neighbors', 'exit-hint']) assert.strictEqual(R.windowHash('#/observers/ABC?section=' + s, 168), '#/observers/ABC?section=relays&relays=7d');
});

t('pct rounds and shows <1% for a small non-zero share', () => {
  assert.strictEqual(R.pct(0.236), '24%');
  assert.strictEqual(R.pct(0), '0%');
  assert.strictEqual(R.pct(0.004), '<1%');
  assert.strictEqual(R.pct(1), '100%');
});

t('groups: the server verdict decides; a high share alone is not a dependency', () => {
  const g = plain(R.groups(resp()));
  assert.deepStrictEqual(g.dependencies.map(n => n.name), ['TwinOak Ebeltoft']);
  assert.deepStrictEqual(g.carried.map(n => n.key.slice(0, 4)), ['bb22']);
  assert.deepStrictEqual(g.unnamed.map(n => n.key), ['?EF']);
  // 83 % share, not flagged by the server -> carried
  assert.ok(g.carried.some(n => n.share === 0.83));
});

t('describe uses the plan wording (section 8), never "you will lose"', () => {
  const d = plain(R.describe(resp()));
  assert.strictEqual(d.summary, 'Last 24 h · 3,214 packets');
  assert.strictEqual(d.coverage, 'We could name 96% of hops. 13% of packets used 1-byte hashes and are shown as unknown.');
  assert.strictEqual(d.dependencyNote, 'In the last 24 h, 24% of packets came in only through TwinOak Ebeltoft. If it goes down, other routes may or may not take over.');
  assert.ok(d.notes.includes("150 direct packets don't show where they came from and are left out."));
  assert.ok(d.notes.includes('Based on packets this observer did hear. Traffic that never arrived is not counted.'));
  const all = JSON.stringify(d);
  assert.ok(!/you will lose/i.test(all), all);
  assert.strictEqual(d.empty, '');
});

t('describe: no dependency says so with the server threshold', () => {
  const r = resp({ nodes: [node('bb22' + '0'.repeat(60))] });
  const d = plain(R.describe(r));
  assert.strictEqual(d.dependencyNote, '');
  assert.strictEqual(d.noDependency, 'No repeater met the dependency rule: the only way in for 20% or more of the packets, at least 50 of them, from 2 or more sender areas.');
});

t('groups: a high sole share that misses the rule is not "carried" and says why', () => {
  const r = resp({ nodes: [
    node('?AB12', { key: '?AB12', prefix: 'AB12', resolved: false, name: undefined, share: 1, sole_share: 1, sole_packets: 300, sender_areas: 5 }),
    node('cc33' + '0'.repeat(60), { name: 'Near', share: 0.9, sole_share: 0.9, sole_packets: 900, sender_areas: 1 }),
    node('dd44' + '0'.repeat(60), { name: 'Thin', share: 0.5, sole_share: 0.5, sole_packets: 12, sender_areas: 3 }),
    node('bb22' + '0'.repeat(60), { share: 0.83, sole_share: 0.12 }),
  ] }, { packets: 1000 });
  const g = plain(R.groups(r));
  assert.deepStrictEqual(g.belowRule.map(n => n.key.slice(0, 4)), ['cc33', 'dd44']);
  assert.deepStrictEqual(g.carried.map(n => n.key.slice(0, 4)), ['bb22']);
  assert.strictEqual(R.belowRuleReason(g.belowRule[0], r), '1 sender area');
  assert.strictEqual(R.belowRuleReason(g.belowRule[1], r), 'only 12 packets');
  const root = R.section(r, {}, doc);
  const rows = byTestId(root, 'obs-relays-below-row');
  assert.strictEqual(rows.length, 2);
  assert.ok(/Only way in, below the rule/.test(text(root)));
  assert.ok(/90%/.test(text(rows[0])) && /not a dependency: 1 sender area/.test(text(rows[0])), text(rows[0]));
  assert.ok(!/alone/.test(text(rows[0])));
});

t('unnamed tokens never stand under "Only way in" (review 4)', () => {
  const r = resp({ nodes: [
    node('?33', { key: '?33', prefix: '33', resolved: false, name: undefined, share: 0.9, sole_share: 0.84, sole_packets: 800, sender_areas: 9 }),
    node('?8A', { key: '?8A', prefix: '8A', resolved: false, name: undefined, share: 0.7, sole_share: 0.65, sole_packets: 600, sender_areas: 4 }),
    node('bb22' + '0'.repeat(60), { share: 0.5, sole_share: 0.1 }),
  ] }, { packets: 1000 });
  const g = plain(R.groups(r));
  assert.deepStrictEqual(g.belowRule, []);
  assert.deepStrictEqual(g.dependencies, []);
  assert.deepStrictEqual(g.unnamed.map(n => n.key), ['?33', '?8A']);
  const root = R.section(r, {}, doc);
  assert.strictEqual(byTestId(root, 'obs-relays-below-row').length, 0);
  assert.ok(!/Only way in, below the rule/.test(text(root)));
  const rows = byTestId(byTestId(root, 'obs-relays-unnamed')[0], 'obs-relays-row');
  assert.strictEqual(rows.length, 2);
  assert.ok(/Unnamed hops \(one hash can be several repeaters\)/.test(text(root)), text(root));
  assert.ok(/90% · on every copy 84%/.test(text(rows[0])), text(rows[0]));
  assert.ok(!/alone|only way in/i.test(text(rows[0])), text(rows[0]));
});

t('a window clamped to a shorter retention still presses 7 d', () => {
  const root = R.section(resp({ window: { hours: 72 } }), {}, doc);
  const btns = all(root, e => /\bobs-relays-win\b/.test(e.className));
  assert.deepStrictEqual(btns.map(b => b.attrs['aria-pressed']), ['false', 'true']);
  assert.strictEqual(plain(R.describe(resp({ window: { hours: 72 } }))).summary, 'Last 72 h · 3,214 packets');
});

t('describe: hidden repeaters only as a count, and a possible dependency among them', () => {
  let d = plain(R.describe(resp(null, { withheld_hops: 3 })));
  assert.ok(d.notes.includes('3 hops withheld.'), JSON.stringify(d.notes));
  d = plain(R.describe(resp(null, { withheld_hops: 1, withheld_dependency: true })));
  assert.ok(d.notes.includes('1 hop withheld. It met the dependency rule.'), JSON.stringify(d.notes));
  d = plain(R.describe(resp(null, { withheld_hops: 3, withheld_dependency: true })));
  assert.ok(d.notes.includes('3 hops withheld. At least one of them met the dependency rule.'), JSON.stringify(d.notes));
  d = plain(R.describe(resp()));
  assert.ok(!d.notes.some(n => /withheld/.test(n)));
});

t('describe: a withheld dependency and no visible one do not contradict (review 3)', () => {
  const r = resp({ nodes: [node('bb22' + '0'.repeat(60))] }, { withheld_hops: 1, withheld_dependency: true });
  const d = plain(R.describe(r));
  assert.strictEqual(d.noDependency, 'No visible repeater met the dependency rule; at least one withheld repeater did.');
  assert.ok(!/^No repeater met/.test(JSON.stringify(d)), JSON.stringify(d));
});

t('describe: no "Try 7 d." when the store holds no more than the window (review 10)', () => {
  let d = plain(R.describe(resp({ window: { hours: 24, max_hours: 24 } }, { packets: 12 })));
  assert.strictEqual(d.empty, 'Not enough flood traffic in 24 h (12 packets).');
  d = plain(R.describe(resp({ window: { hours: 12, max_hours: 12 } }, { packets: 12 })));
  assert.strictEqual(d.empty, 'Not enough flood traffic in 12 h (12 packets).');
  d = plain(R.describe(resp({ window: { hours: 24, max_hours: 30 } }, { packets: 12 })));
  assert.strictEqual(d.empty, 'Not enough flood traffic in 24 h (12 packets). Try 7 d.');
});

t('section: the asked window stays pressed; 7 d is off when it adds nothing (review 10)', () => {
  const root = R.section(resp({ window: { hours: 12, max_hours: 12 } }), { hours: 168 }, doc);
  const btns = all(root, e => /\bobs-relays-win\b/.test(e.className));
  assert.deepStrictEqual(btns.map(b => b.attrs['aria-pressed']), ['false', 'true']);
  assert.deepStrictEqual(btns.map(b => b.disabled), [false, true]);
  const open = R.section(resp({ window: { hours: 24, max_hours: 30 } }), { hours: 24 }, doc);
  assert.deepStrictEqual(all(open, e => /\bobs-relays-win\b/.test(e.className)).map(b => b.disabled), [false, false]);
});

t('errorSection keeps the window buttons and offers a retry (review 1)', () => {
  assert.strictEqual(typeof R.errorSection, 'function');
  const calls = [];
  const root = R.errorSection('the server is busy (429).', { hours: 168, onWindow: h => calls.push('w' + h), onRetry: () => calls.push('retry') }, doc);
  assert.strictEqual(root.attrs['data-testid'], 'obs-relays-error');
  assert.ok(/Relays unavailable: the server is busy \(429\)\./.test(text(root)), text(root));
  const btns = all(root, e => /\bobs-relays-win\b/.test(e.className));
  assert.deepStrictEqual(btns.map(b => [b.textContent, b.attrs['aria-pressed']]), [['24 h', 'false'], ['7 d', 'true']]);
  const retry = byTestId(root, 'obs-relays-retry')[0];
  assert.ok(retry && retry.tagName === 'BUTTON' && retry.textContent === 'Retry');
  retry.click();
  // A press shows that it is working, and a second one does not ask again.
  assert.strictEqual(retry.textContent, 'Retrying…');
  assert.strictEqual(retry.attrs['aria-disabled'], 'true');
  assert.ok(!retry.disabled, 'stays focusable');
  retry.click();
  btns[0].click();
  assert.deepStrictEqual(calls, ['retry', 'w24']);
});

t('errorSection disables 7 d on a server known to keep a day', () => {
  const btns = all(R.errorSection('x', { hours: 168, maxHours: 20 }, doc), e => /\bobs-relays-win\b/.test(e.className));
  assert.deepStrictEqual(btns.map(b => !!b.disabled), [false, true]);
});

t('errorText is for the reader: the status, never the API path', () => {
  const api = (status) => Object.assign(new Error('API ' + status + ': /observers/' + 'a'.repeat(64) + '/relays?hours=168'), { status });
  assert.strictEqual(R.errorText(api(429)), 'the server is busy (429). Try again in a moment.');
  assert.strictEqual(R.errorText(api(503)), 'the server is busy (503). Try again in a moment.');
  assert.strictEqual(R.errorText(api(500)), 'the server answered with an error (500).');
  assert.strictEqual(R.errorText(new TypeError('Failed to fetch')), 'no usable answer from the server. Check the connection.');
  assert.strictEqual(R.errorText(undefined), 'no usable answer from the server. Check the connection.');
});

t('describe: empty and thin states', () => {
  let d = plain(R.describe(resp({ nodes: [] }, { packets: 0, direct_packets: 40, hops: 0 })));
  assert.strictEqual(d.empty, "This observer reported only direct packets; they don't show where traffic came from.");
  d = plain(R.describe(resp(null, { packets: 12 })));
  assert.strictEqual(d.empty, 'Not enough flood traffic in 24 h (12 packets). Try 7 d.');
  d = plain(R.describe(resp({ window: { hours: 168 } }, { packets: 12 })));
  assert.strictEqual(d.empty, 'Not enough flood traffic in 7 d (12 packets).');
  d = plain(R.describe(resp(null, { truncated: true })));
  assert.ok(d.notes.includes('Cut to the newest observations and the top rows to stay fast.'));
});

t('section: dependency row, carried rows, unknown prefix, links, no innerHTML', () => {
  const root = R.section(resp(), {}, doc);
  assert.strictEqual(root.attrs['data-testid'], 'obs-relays');
  const deps = byTestId(root, 'obs-relays-dep-row');
  assert.strictEqual(deps.length, 1);
  assert.ok(/TwinOak Ebeltoft/.test(text(deps[0])) && /24%/.test(text(deps[0])) && /Syddjurs · 22 sender areas behind it/.test(text(deps[0])), text(deps[0]));
  const link = all(deps[0], e => e.tagName === 'A')[0];
  assert.strictEqual(link.href, '#/nodes/aa11' + '0'.repeat(60));
  const rows = byTestId(root, 'obs-relays-row');
  assert.strictEqual(rows.length, 2);
  assert.ok(/83% · alone 12%/.test(text(rows[0])), text(rows[0]));
  assert.ok(/\?EF/.test(text(rows[1])) && /unknown \(shared prefix\)/.test(text(rows[1])));
  assert.strictEqual(all(rows[1], e => e.tagName === 'A').length, 0, 'an unknown prefix is not a link');
  assert.ok(/14% · on every copy 1%/.test(text(rows[1])), text(rows[1]));
  const s = text(root);
  assert.ok(s.includes('Only way in (all copies came through it)') && s.includes('Carried (had alternatives)') && s.includes('Unnamed hops'));
});

t('section: a hostile name stays text', () => {
  const r = resp({ nodes: [node('cc33' + '0'.repeat(60), { name: '<img src=x onerror=alert(1)>' })] });
  const root = R.section(r, {}, doc);
  const name = all(root, e => /obs-relays-name/.test(e.className))[0];
  assert.strictEqual(name.textContent, '<img src=x onerror=alert(1)>');
});

t('section: more than VISIBLE_ROWS carried rows hide behind "Show all"', () => {
  const nodes = [];
  for (let i = 0; i < 14; i++) nodes.push(node(('d' + i).padEnd(64, '0')));
  const root = R.section(resp({ nodes }), {}, doc);
  const rows = byTestId(root, 'obs-relays-row');
  assert.strictEqual(rows.filter(r => !r.hidden).length, R.VISIBLE_ROWS);
  const more = byTestId(root, 'obs-relays-more')[0];
  assert.strictEqual(more.textContent, 'Show all 14');
  more.focus();
  more.click();
  assert.strictEqual(rows.filter(r => !r.hidden).length, 14);
  assert.strictEqual(byTestId(root, 'obs-relays-more').length, 0);
  // review 8: focus moves to the first revealed row, not to <body>.
  assert.strictEqual(doc.activeElement, rows[R.VISIBLE_ROWS]);
  assert.strictEqual(rows[R.VISIBLE_ROWS].tabIndex, -1);
});

t('section: window buttons show the pressed one and call onWindow for the other', () => {
  const calls = [];
  const root = R.section(resp(), { onWindow: h => calls.push(h) }, doc);
  const btns = all(root, e => /\bobs-relays-win\b/.test(e.className));
  assert.deepStrictEqual(btns.map(b => [b.textContent, b.attrs['aria-pressed']]), [['24 h', 'true'], ['7 d', 'false']]);
  btns[0].click();
  btns[1].click();
  assert.deepStrictEqual(calls, [168]);
  assert.deepStrictEqual(btns.map(b => b.attrs['aria-pressed']), ['false', 'true']);
  btns[0].click(); // back to 24 h before the 7 d answer came
  assert.deepStrictEqual(calls, [168, 24]);
  assert.deepStrictEqual(btns.map(b => b.attrs['aria-pressed']), ['true', 'false']);
});

t('section: thin window shows the empty note and no rows', () => {
  const root = R.section(resp(null, { packets: 12 }), {}, doc);
  assert.strictEqual(byTestId(root, 'obs-relays-empty').length, 1);
  assert.strictEqual(byTestId(root, 'obs-relays-dep-row').length + byTestId(root, 'obs-relays-row').length, 0);
});

t('observer-detail wires the section: SECTION_IDS.relays, the region and the endpoint', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public/observer-detail.js'), 'utf8');
  assert.ok(/SECTION_IDS\.relays = 'obsRelaysHeading'/.test(src), 'SECTION_IDS.relays');
  assert.ok(src.includes('id="obsRelaysRegion"') && src.includes('id="obsRelaysHeading"'), 'region and heading');
  assert.ok(src.includes("'/relays?hours='"), 'endpoint');
  assert.ok(/R\.windowFromHash\(location\.hash\) !== hours/.test(src), 'a late answer for another window is dropped');
  const html = fs.readFileSync(path.join(__dirname, 'public/index.html'), 'utf8');
  assert.ok(html.indexOf('observer-relays.js') > 0 && html.indexOf('observer-relays.js') < html.indexOf('observer-detail.js'), 'script before observer-detail.js');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
