/**
 * (AGENTS rule 8) — the Telemetry
 * view's three Display settings in Customize: graphs a row on a wide screen,
 * which graphs are shown, and the range the view opens with.
 *
 * The real public/customize-v2.js runs in a vm sandbox
 * (tests/customizer-sandbox.js); the view (public/node-telemetry-view.js and
 * what it needs) is run in the same sandbox after it, in index.html's order,
 * so the customizer finds the view's rule lazily, as it does on the page.
 * Nothing is copied.
 *   1. the rule (NodeTelemetryView.SETTINGS): the keys and defaults (4 a row,
 *      all 12 graphs, 7 d); valid takes 1, 2 and 4 a row and refuses 3, 0
 *      and "4"; graph ids only from the 12, each once, at least one left;
 *      ranges only the seven; resolve over bad values; a list from before
 *      an older version (received, sent) read as recvsent;
 *   2. the view's part: the opening range when a link names none (a link's
 *      range= wins), the longest range a new repeater has when the opening
 *      one is greyed out, the readings table without a hidden graph's
 *      columns, and a topic with no graph shown left out;
 *   3. the nodeTelemetry section: a known object section, stored per
 *      browser, bad values dropped, nothing accepted without the view;
 *      read before the customizer's pipeline has run (a cold start);
 *   4. import validation with each error's text, export round trip, the
 *      Display badge, Reset All, a default stored back as a cleared override;
 *   5. the Display tab's Telemetry view group: built with createElement only
 *      while the client config's gatewayTelemetry is on, two selects and the
 *      12 graphs by topic, the last shown graph's box disabled; a panel
 *      opened before the config landed asks again once it is in; a stored
 *      list from an older version ticks the boxes as it reads.
 * Usage: node test-node-telemetry-customizer.js
 */
'use strict';
process.env.TZ = 'UTC';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const { loadCustomizer } = require('./tests/customizer-sandbox');

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push([name, fn]); }
const plain = (v) => JSON.parse(JSON.stringify(v === undefined ? null : v));
const eq = (a, b, m) => assert.deepStrictEqual(plain(a), plain(b), m || '');

const GRAPHS = ['battery', 'temperature', 'airtime', 'queue', 'noise', 'activity', 'rssi', 'snr', 'recvsent', 'packets', 'dups', 'errors'];
const RANGES = ['24h', '7d', '30d', '90d', '180d', '365d', 'all'];
const DAY = 86400;
const NOW = 1796385600 + 1234;

// The view's files, in index.html's order, after the customizer.
const VIEW_FILES = ['url-state.js', 'mesh-session.js', 'node-remote.js', 'node-telemetry.js', 'node-telemetry-view.js'];

// o: { theme, telemetry (window.MC_GATEWAY_TELEMETRY; omitted: not set),
//      ready (window.MeshConfigReady), noView (the view is not on the page) }
function load(o) {
  o = o || {};
  const c = loadCustomizer({
    theme: o.theme,
    setup: (ctx) => {
      ctx.URLSearchParams = URLSearchParams;
      if ('telemetry' in o) ctx.window.MC_GATEWAY_TELEMETRY = o.telemetry;
      if (o.ready) ctx.window.MeshConfigReady = o.ready;
    },
  });
  if (!o.noView) {
    VIEW_FILES.forEach((f) => vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), c.ctx, { filename: f }));
  }
  c.V = c.ctx.window.NodeTelemetryView;
  return c;
}

// A small DOM for the createElement-built group; innerHTML throws.
function fakeDoc() {
  function el(tag) {
    return {
      tagName: tag.toUpperCase(), children: [], attrs: {}, style: {}, className: '', textContent: '', value: '', type: '',
      checked: false, disabled: false, listeners: {},
      appendChild(c) { this.children.push(c); return c; },
      setAttribute(n, v) { this.attrs[n] = String(v); },
      getAttribute(n) { return n in this.attrs ? this.attrs[n] : null; },
      addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); },
      fire(t) { (this.listeners[t] || []).forEach((fn) => fn({ type: t, target: this })); },
      set innerHTML(v) { throw new Error('innerHTML used: ' + v); },
    };
  }
  return { createElement: el, createElementNS: (_ns, tag) => el(tag) };
}
function walk(n, fn) { fn(n); (n.children || []).forEach((c) => walk(c, fn)); }
function find(root, pred) { const out = []; walk(root, (n) => { if (pred(n)) out.push(n); }); return out; }
const byAttr = (root, a, v) => find(root, (n) => n.attrs && n.attrs[a] === v)[0];
const textOf = (n) => { let s = n.textContent || ''; (n.children || []).forEach((c) => { s += textOf(c); }); return s; };

// ── 1. The rule ─────────────────────────────────────────────────────────────

test('the keys and their defaults: 4 a row, all 12 graphs, 7 d', () => {
  const R = load().V.SETTINGS;
  eq(R.KEYS, ['perRow', 'hiddenGraphs', 'openRange']);
  eq(R.DEFAULTS, { perRow: 4, hiddenGraphs: [], openRange: '7d' });
  eq(R.PER_ROW, [1, 2, 4]);
  eq(R.GRAPH_IDS, GRAPHS, 'the 12 graphs in the order drawn');
  eq(R.OLD_GRAPHS, { received: 'recvsent', sent: 'recvsent' }, 'the ids from an older version and what they became');
  eq(R.RANGE_IDS, RANGES, 'the seven ranges');
  eq(R.resolve({}), plain(R.DEFAULTS));
  eq(R.resolve(null), plain(R.DEFAULTS));
});

test('valid perRow: 1, 2 and 4; refuses 3, 0, "4" and anything else', () => {
  const R = load().V.SETTINGS;
  [[1, true], [2, true], [4, true], [3, false], [0, false], ['4', false], [5, false], [8, false], [-1, false], [2.5, false],
    [null, false], [undefined, false], [NaN, false], [Infinity, false], [true, false], [[4], false]]
    .forEach(([v, ok]) => assert.strictEqual(R.valid('perRow', v), ok, 'perRow ' + JSON.stringify(v)));
});

test('valid hiddenGraphs: ids only from the 12, each once, at least one left shown', () => {
  const R = load().V.SETTINGS;
  assert.strictEqual(R.valid('hiddenGraphs', []), true, 'none hidden');
  assert.strictEqual(R.valid('hiddenGraphs', ['dups']), true, 'one');
  assert.strictEqual(R.valid('hiddenGraphs', ['temperature', 'battery']), true, 'in any order');
  assert.strictEqual(R.valid('hiddenGraphs', GRAPHS.slice(1)), true, 'eleven: one left');
  assert.strictEqual(R.valid('hiddenGraphs', GRAPHS.slice()), false, 'all 12: nothing left to show');
  [['nope'], ['dups', 'dups'], ['Dups'], [''], [1], [null], ['__proto__'], ['constructor'], ['toString'], 'dups', { dups: true }, null, undefined, 3]
    .forEach((v) => assert.strictEqual(R.valid('hiddenGraphs', v), false, 'hiddenGraphs ' + JSON.stringify(v)));
  [['__proto__'], ['hasOwnProperty'], ['valueOf']].forEach((v) => assert.strictEqual(R.valid('hiddenGraphs', v), false, 'not an old id: ' + v));
  // Flood and direct are one graph: no id per line.
  ['flood_dups_per_hour', 'dups.flood', 'received_direct'].forEach((id) => assert.strictEqual(R.valid('hiddenGraphs', [id]), false, id));
});

test('valid openRange: only the seven', () => {
  const R = load().V.SETTINGS;
  RANGES.forEach((id) => assert.strictEqual(R.valid('openRange', id), true, id));
  ['2y', '7D', '1d', '', 'All', 'toString', '__proto__', 7, null, undefined, ['7d']]
    .forEach((v) => assert.strictEqual(R.valid('openRange', v), false, 'openRange ' + JSON.stringify(v)));
  assert.strictEqual(R.valid('unknown', 4), false, 'an unknown key');
});

test('resolve: each bad value is its default, good ones are kept, unknown keys dropped, copies returned', () => {
  const R = load().V.SETTINGS;
  eq(R.resolve({ perRow: 3, hiddenGraphs: ['nope'], openRange: '2y', extra: 1 }), { perRow: 4, hiddenGraphs: [], openRange: '7d' });
  eq(R.resolve({ perRow: 2, hiddenGraphs: ['dups', 'battery'], openRange: '30d' }), { perRow: 2, hiddenGraphs: ['dups', 'battery'], openRange: '30d' });
  eq(R.resolve({ perRow: '1', hiddenGraphs: GRAPHS, openRange: '365d' }), { perRow: 4, hiddenGraphs: [], openRange: '365d' });
  eq(R.resolve({ hiddenGraphs: ['nope', 'received'] }).hiddenGraphs, [], 'an unknown id still makes the list its default');
  eq(R.resolve('4'), plain(R.DEFAULTS), 'a string section');
  eq(R.resolve([1, 2]), plain(R.DEFAULTS), 'an array section');
  const a = R.resolve({});
  a.hiddenGraphs.push('dups');
  eq(R.DEFAULTS.hiddenGraphs, [], 'the defaults were changed through a resolved copy');
  const src = { hiddenGraphs: ['packets'] };
  const b = R.resolve(src);
  b.hiddenGraphs.push('dups');
  eq(src.hiddenGraphs, ['packets'], 'the stored section was changed through a resolved copy');
  const old = { hiddenGraphs: ['received', 'sent'] };
  R.resolve(old).hiddenGraphs.push('dups');
  eq(old.hiddenGraphs, ['received', 'sent'], 'an old stored list was changed through its reading');
});

test('a list from an older version: received and sent are read, both hidden hide the new graph', () => {
  const R = load().V.SETTINGS;
  [['received'], ['sent'], ['received', 'sent'], ['sent', 'received'], ['received', 'dups'], ['battery', 'sent', 'errors'], ['recvsent', 'received', 'sent']]
    .forEach((v) => assert.strictEqual(R.valid('hiddenGraphs', v), true, 'valid ' + JSON.stringify(v)));
  const read = (v) => R.resolve({ hiddenGraphs: v }).hiddenGraphs;
  eq(read(['received']), [], 'Received hidden alone: the new graph is shown');
  eq(read(['sent']), [], 'Sent hidden alone: shown');
  eq(read(['received', 'sent']), ['recvsent'], 'both hidden: the new graph hidden');
  eq(read(['sent', 'received']), ['recvsent'], 'in either order');
  eq(read(['received', 'dups']), ['dups'], 'the other ids kept');
  eq(read(['battery', 'received', 'errors', 'sent']), ['battery', 'recvsent', 'errors'], 'recvsent where the first old id was');
  eq(read(['recvsent', 'received', 'sent']), ['recvsent'], 'recvsent once');
  // Still refused: an id the view never had, an old id twice, nothing left.
  [['nope'], ['received', 'received'], ['received', 'nope'], ['Received'], ['recvsent', 'recvsent']]
    .forEach((v) => assert.strictEqual(R.valid('hiddenGraphs', v), false, 'invalid ' + JSON.stringify(v)));
  const allOld = GRAPHS.filter((id) => id !== 'recvsent').concat(['received', 'sent']);
  assert.strictEqual(R.valid('hiddenGraphs', allOld), false, 'every graph hidden through the old ids: nothing left');
  assert.strictEqual(R.valid('hiddenGraphs', allOld.filter((id) => id !== 'sent')), true, 'one old id short: the new graph is left');
  eq(read(allOld.filter((id) => id !== 'sent')), GRAPHS.filter((id) => id !== 'recvsent'), 'and it is the one shown');
  eq(R.resolve({ perRow: 2, hiddenGraphs: ['received', 'sent', 'battery'], openRange: '30d' }),
    { perRow: 2, hiddenGraphs: ['recvsent', 'battery'], openRange: '30d' }, 'the other settings kept');
});

// ── 2. The view's part ──────────────────────────────────────────────────────

test('the opening range: the setting when the link names none; a link’s range= wins', () => {
  const V = load().V;
  eq(V.parseState({}, '30d'), { range: '30d', end: null, topic: '' });
  eq(V.parseState({ range: '24h' }, '30d'), { range: '24h', end: null, topic: '' }, 'a link’s range= wins');
  eq(V.parseState({ range: '2y' }, '365d'), { range: '365d', end: null, topic: '' }, 'an unknown range in the link: the setting');
  eq(V.parseState({}, 'nope'), { range: '7d', end: null, topic: '' }, 'a bad setting: 7 d');
  eq(V.parseState({}), { range: '7d', end: null, topic: '' }, 'no setting: 7 d');
  eq(V.parseState({}, 'all'), { range: 'all', end: null, topic: '' });
});

test('a greyed-out opening range opens the longest range the repeater has', () => {
  const V = load().V;
  const f = (range, firstAt) => V.openingFallback(range, firstAt, NOW);
  eq([f('365d', NOW - 3 * DAY), f('180d', NOW - 3 * DAY), f('30d', NOW - 3 * DAY), f('7d', NOW - 3 * DAY)], ['7d', '7d', '7d', '7d'], '3 days of history');
  eq([f('365d', NOW - 100 * DAY), f('180d', NOW - 100 * DAY), f('90d', NOW - 100 * DAY)], ['180d', '180d', '90d'], '100 days');
  eq([f('7d', NOW - 12 * 3600), f('365d', NOW - 12 * 3600)], ['24h', '24h'], 'half a day: 24 h');
  eq([f('365d', null), f('30d', null)], ['24h', '24h'], 'no reading: 24 h');
  eq([f('all', NOW - 3 * DAY), f('24h', NOW - 3 * DAY)], ['all', '24h'], 'All and 24 h are never greyed out');
  eq(f('365d', NOW - 3650 * DAY), '365d', 'a long history keeps the setting');
});

test('the readings table leaves out a hidden graph’s columns, both lines of a two-line graph', () => {
  const V = load().V;
  const t = Date.UTC(2026, 11, 7, 10) / 1000;
  const answer = { bucketSecs: 0, from: t - DAY, to: t + 1, series: [
    { name: 'recv_per_hour', channel: 0, points: [[t, 110]] },
    { name: 'flood_dups_per_hour', channel: 0, points: [[t, 7]] },
    { name: 'direct_dups_per_hour', channel: 0, points: [[t, 1]] },
    { name: 'voltage', channel: 1, points: [[t - 9000, 4.05]] },
  ] };
  const all = V.tableModel(answer);
  eq(all.head.length, 18, 'all shown: the time and 17 columns, each series once');
  const noDups = V.tableModel(answer, ['dups']);
  eq(noDups.head.length, 16, 'Duplicates an hour hidden: 15 columns');
  assert.ok(noDups.head.indexOf('Flood duplicates') < 0 && noDups.head.indexOf('Direct duplicates') < 0, noDups.head.join());
  eq(noDups.head.slice(1), all.head.slice(1).filter((h) => !/duplicates/.test(h)), 'the others in the grid’s order');
  eq(noDups.rows.map((r) => r.length), [16, 16], 'each row as long as the head');
  const noPower = V.tableModel(answer, ['battery', 'temperature']);
  assert.ok(noPower.head.indexOf('Battery') < 0 && noPower.head.indexOf('Temperature') < 0, noPower.head.join());
  eq(noPower.rows.length, 1, 'a sensor reading of a hidden graph makes no row of its own');
  eq(V.gridLines(['dups']).length, 16, 'gridLines without the hidden graph');
  eq(V.tableModel(answer, ['recvsent']).head.length, 14, 'Received and sent hidden: 13 columns, Receive errors from its own graph');
  eq(V.tableModel(answer, ['recvsent']).head.slice(-1), ['Receive errors']);
  eq(V.tableModel(answer, ['errors']).head.length, 18, 'Receive errors hidden: its column stays, from the new graph');
});

test('a topic with no graph shown is left out; the order drawn is kept', () => {
  const V = load().V;
  eq(V.shownGrid([]).map((t) => [t.id, t.graphs.join()]), [['power', 'battery,temperature'], ['load', 'airtime,queue'],
    ['radio', 'noise,activity,rssi,snr'], ['traffic', 'recvsent,packets,dups'], ['errors', 'errors']]);
  eq(V.shownGrid(['battery', 'temperature']).map((t) => t.id), ['load', 'radio', 'traffic', 'errors'], 'Power gone');
  eq(V.shownGrid(['dups']).find((t) => t.id === 'traffic').graphs, ['recvsent', 'packets']);
  eq(V.shownGrid(['errors', 'battery']).map((t) => t.id), ['power', 'load', 'radio', 'traffic']);
});

// ── 3. The section ──────────────────────────────────────────────────────────

test('nodeTelemetry is a known object section; values by the view’s rule; bad ones dropped with a warning', () => {
  const c = load();
  assert.ok(c.api.VALID_SECTIONS.indexOf('nodeTelemetry') >= 0);
  assert.strictEqual(c.api.validateShape({ nodeTelemetry: 'x' }).valid, false, 'an object section');
  assert.strictEqual(c.api.validateShape({ nodeTelemetry: [4] }).valid, false, 'not an array');
  eq(c.api.nodeTelemetrySettings({}), { perRow: 4, hiddenGraphs: [], openRange: '7d' });
  c.api.writeOverrides({ nodeTelemetry: { perRow: 3, hiddenGraphs: ['dups'], openRange: '2y', extra: 1 } });
  eq(c.api.readOverrides(), { nodeTelemetry: { hiddenGraphs: ['dups'] } });
  assert.ok(c.warnings.some((w) => /nodeTelemetry\.perRow/.test(w)), 'a rejected perRow is logged');
  assert.ok(c.warnings.some((w) => /nodeTelemetry\.openRange/.test(w)), 'a rejected openRange is logged');
  eq(c.api.nodeTelemetrySettings(c.api.computeEffective({}, c.api.readOverrides())), { perRow: 4, hiddenGraphs: ['dups'], openRange: '7d' });
  eq(JSON.parse(c.localStorage.getItem('cs-theme-overrides')), { nodeTelemetry: { hiddenGraphs: ['dups'] } }, 'kept per browser');
});

test('without the view on the page no value is accepted and there are no settings', () => {
  const c = load({ noView: true });
  c.api.writeOverrides({ nodeTelemetry: { perRow: 2 } });
  eq(c.api.readOverrides(), {});
  assert.strictEqual(c.api.nodeTelemetrySettings({}), null);
  assert.strictEqual(c.api.setNodeTelemetrySetting('perRow', 2), false);
});

test('a cold start: the stored settings are read before the customizer’s pipeline has run', () => {
  const c = load();
  c.api.writeOverrides({ nodeTelemetry: { perRow: 1, openRange: '30d' } });
  // The page has no SITE_CONFIG before /api/config/theme; the sandbox's {}
  // must not hide the stored section either.
  [undefined, {}].forEach((cfg) => {
    c.ctx.window.SITE_CONFIG = cfg;
    eq(c.api.nodeTelemetrySettings(), { perRow: 1, hiddenGraphs: [], openRange: '30d' }, JSON.stringify(cfg));
  });
  c.api.init({});
  eq(c.api.nodeTelemetrySettings(), { perRow: 1, hiddenGraphs: [], openRange: '30d' }, 'and after it');
});

// ── 4. Import, export, badge, reset ─────────────────────────────────────────

test('import: each bad value refused with its text; unknown keys only warn', () => {
  const { api, warnings } = load();
  const res = api.validateShape({ nodeTelemetry: { perRow: 3, hiddenGraphs: ['dups', 'nope'], openRange: '2y', colour: 'red' } });
  assert.strictEqual(res.valid, false);
  eq(res.errors, [
    'Invalid Telemetry view setting: nodeTelemetry.perRow = 3 — must be 1, 2 or 4',
    'Invalid Telemetry view setting: nodeTelemetry.hiddenGraphs = ["dups","nope"] — must be a list of graphs, each once, among ' +
      GRAPHS.join(', ') + ', with at least one left shown',
    'Invalid Telemetry view setting: nodeTelemetry.openRange = "2y" — must be 24h, 7d, 30d, 90d, 180d, 365d or all',
  ]);
  assert.ok(warnings.some((w) => /Unknown nodeTelemetry key.*colour/.test(w)), 'unknown key warned');
  eq(api.validateShape({ nodeTelemetry: { perRow: '4' } }).errors, ['Invalid Telemetry view setting: nodeTelemetry.perRow = "4" — must be 1, 2 or 4']);
  eq(api.validateShape({ nodeTelemetry: { perRow: 0 } }).valid, false);
  eq(api.validateShape({ nodeTelemetry: { hiddenGraphs: GRAPHS } }).valid, false, 'all 12 hidden');
  eq(api.validateShape({ nodeTelemetry: { perRow: 1, hiddenGraphs: ['battery'], openRange: 'all' } }), { valid: true, errors: [] });
  // A file exported an older version imports: its old ids are read.
  eq(api.validateShape({ nodeTelemetry: { hiddenGraphs: ['received', 'sent', 'dups'] } }), { valid: true, errors: [] }, 'an old export');
  eq(api.validateShape({ nodeTelemetry: { hiddenGraphs: ['received', 'received'] } }).valid, false, 'an old id twice');
  const off = load({ noView: true }).api.validateShape({ nodeTelemetry: { perRow: 2 } });
  eq(off.errors, ['Invalid Telemetry view setting: nodeTelemetry.perRow = 2 — unavailable without the Telemetry view']);
});

test('export / import round trip: the section travels whole and reads back the same', () => {
  const delta = { theme: { telemetryFlood: '#304050' }, nodeTelemetry: { perRow: 2, hiddenGraphs: ['dups', 'temperature'], openRange: '30d' } };
  const a = load();
  a.api.writeOverrides(delta);
  const exported = JSON.parse(JSON.stringify(a.api.readOverrides()));
  eq(exported, delta, 'the export carries the section');
  const b = load();
  const v = b.api.validateShape(exported);
  assert.strictEqual(v.valid, true, JSON.stringify(v.errors));
  b.api.writeOverrides(exported);
  eq(b.api.readOverrides(), delta);
  eq(b.api.nodeTelemetrySettings(b.api.computeEffective({}, b.api.readOverrides())), delta.nodeTelemetry);
});

test('setNodeTelemetrySetting: a default is a cleared override; a bad value is refused', () => {
  const c = load();
  c.api.init({});
  assert.strictEqual(c.api.setNodeTelemetrySetting('perRow', 2), true);
  assert.strictEqual(c.api.setNodeTelemetrySetting('hiddenGraphs', ['dups']), true);
  assert.strictEqual(c.api.setNodeTelemetrySetting('openRange', '365d'), true);
  eq(c.api.readOverrides().nodeTelemetry, { perRow: 2, hiddenGraphs: ['dups'], openRange: '365d' });
  assert.strictEqual(c.api.countOverrides('nodeTelemetry'), 3);
  assert.strictEqual(c.api.setNodeTelemetrySetting('perRow', 4), true);
  assert.strictEqual(c.api.setNodeTelemetrySetting('hiddenGraphs', []), true);
  assert.strictEqual(c.api.setNodeTelemetrySetting('openRange', '7d'), true);
  eq(c.api.readOverrides().nodeTelemetry || null, null, 'the defaults typed back left an override (a stale dot and badge)');
  [['perRow', 3], ['perRow', '4'], ['hiddenGraphs', GRAPHS], ['hiddenGraphs', ['nope']], ['hiddenGraphs', ['received', 'received']], ['openRange', '2y'], ['nope', 1]]
    .forEach(([k, v]) => assert.strictEqual(c.api.setNodeTelemetrySetting(k, v), false, k + ' ' + JSON.stringify(v)));
  assert.strictEqual(c.api.countOverrides('nodeTelemetry'), 0);
});

test('the Display badge counts the section', () => {
  const c = load();
  const before = c.api.countOverrides('nodeTelemetry');
  c.api.writeOverrides({ nodeTelemetry: { perRow: 1, hiddenGraphs: ['dups'], openRange: '30d' } });
  c.ctx.window.SITE_CONFIG = c.api.computeEffective({}, c.api.readOverrides());
  eq([before, c.api.countOverrides('nodeTelemetry')], [0, 3]);
  assert.ok(/data-tab="display"[^>]*>[\s\S]*?cv2-tab-badge">3</.test(c.api.renderTabs()), 'badge');
});

test('Reset All takes the section away', () => {
  const c = load();
  c.api.init({});
  c.api.writeOverrides({ nodeTelemetry: { perRow: 1, hiddenGraphs: ['dups'], openRange: '30d' } });
  c.api.resetAll();
  eq(c.api.readOverrides(), {});
  eq(c.api.nodeTelemetrySettings(c.api.computeEffective({}, c.api.readOverrides())), { perRow: 4, hiddenGraphs: [], openRange: '7d' });
});

// ── 5. The Display tab's group ──────────────────────────────────────────────

test('no group without gatewayTelemetry (off, or not set), only an empty mount in the Display tab', () => {
  [{ telemetry: false }, {}].forEach((o) => {
    const { api } = load(o);
    assert.strictEqual(api.buildNodeTelemetrySettings(fakeDoc()), null, JSON.stringify(o));
    const mount = fakeDoc().createElement('div');
    api.fillNodeTelemetrySettings(mount, fakeDoc());
    eq(mount.children.length, 0);
    const html = api.renderDisplay();
    assert.ok(html.includes('<div data-cv2-node-telemetry-mount></div>'), 'the mount');
    assert.ok(!/Telemetry view|data-cv2-node-telemetry=/.test(html), 'the group in the markup');
  });
  assert.strictEqual(load({ telemetry: true, noView: true }).api.buildNodeTelemetrySettings(fakeDoc()), null, 'shown without the view');
});

test('telemetry on: per row and opening range as selects, the 12 graphs by topic, the current values', () => {
  const c = load({ telemetry: true });
  c.api.writeOverrides({ nodeTelemetry: { perRow: 2, hiddenGraphs: ['dups', 'battery'], openRange: '30d' } });
  c.ctx.window.SITE_CONFIG = c.api.computeEffective({}, c.api.readOverrides());
  const root = c.api.buildNodeTelemetrySettings(fakeDoc());
  assert.ok(root.attrs['data-cv2-node-telemetry-section'] !== undefined, 'section hook');
  assert.ok(/^Telemetry view/.test(textOf(root)), 'titled Telemetry view: ' + textOf(root).slice(0, 40));
  const per = byAttr(root, 'data-cv2-node-telemetry', 'perRow');
  eq([per.tagName, per.value, per.children.map((o) => o.value)], ['SELECT', '2', ['4', '2', '1']]);
  const rng = byAttr(root, 'data-cv2-node-telemetry', 'openRange');
  eq([rng.tagName, rng.value, rng.children.map((o) => o.value)], ['SELECT', '30d', RANGES]);
  eq(rng.children.map((o) => o.textContent), ['24 h', '7 d', '30 d', '90 d', '180 d', '365 d', 'All']);
  const sets = find(root, (n) => n.tagName === 'FIELDSET');
  eq(sets.map((f) => f.children[0].textContent), ['Power', 'Load', 'Radio environment', 'Traffic', 'Errors'], 'the topics in the order drawn');
  const boxes = find(root, (n) => n.tagName === 'INPUT' && n.attrs.type === 'checkbox');
  eq(boxes.map((b) => b.attrs['data-cv2-node-telemetry-graph']), GRAPHS, 'one box a graph, flood and direct together');
  eq(boxes.filter((b) => !b.checked).map((b) => b.attrs['data-cv2-node-telemetry-graph']), ['battery', 'dups'], 'hidden ones unchecked');
  assert.ok(boxes.every((b) => !b.disabled), 'none disabled while two or more are shown');
  const dots = find(root, (n) => n.className === 'cv2-override-dot').map((d) => d.attrs['data-reset-k']);
  eq(dots, ['perRow', 'openRange', 'hiddenGraphs'], 'a reset dot per changed key');
  const labels = find(root, (n) => n.tagName === 'LABEL').map(textOf);
  assert.ok(labels.some((l) => /^Duplicates an hour/.test(l) && /flood and direct/.test(l)), 'the two-line graph says both lines: ' + labels.join(' | '));
  assert.ok(labels.some((l) => /^Received and sent an hour/.test(l) &&
    /received flood, received direct, sent flood, sent direct and receive errors$/.test(l)), 'the five-line graph says its lines: ' + labels.join(' | '));
});

test('a stored list from an older version: the 12 boxes, received and sent read as the new graph', () => {
  const c = load({ telemetry: true });
  c.localStorage.setItem('cs-theme-overrides', JSON.stringify({ nodeTelemetry: { hiddenGraphs: ['received', 'sent', 'battery'] } }));
  eq(c.api.nodeTelemetrySettings().hiddenGraphs, ['recvsent', 'battery'], 'a cold start reads it');
  c.api.init({});
  eq(c.api.nodeTelemetrySettings().hiddenGraphs, ['recvsent', 'battery'], 'and after the pipeline');
  const root = c.api.buildNodeTelemetrySettings(fakeDoc());
  const boxes = find(root, (n) => n.tagName === 'INPUT' && n.attrs.type === 'checkbox');
  eq(boxes.map((b) => b.attrs['data-cv2-node-telemetry-graph']), GRAPHS, '12 boxes');
  eq(boxes.filter((b) => !b.checked).map((b) => b.attrs['data-cv2-node-telemetry-graph']), ['battery', 'recvsent'], 'recvsent and battery unchecked');
  // Ticking Battery stores the list in the new ids.
  const bat = byAttr(root, 'data-cv2-node-telemetry-graph', 'battery');
  bat.checked = true;
  bat.fire('change');
  eq(c.api.readOverrides().nodeTelemetry, { hiddenGraphs: ['recvsent'] }, 'stored as the boxes show it');
  // Only one of the two hidden: the new graph is ticked.
  const d = load({ telemetry: true });
  d.localStorage.setItem('cs-theme-overrides', JSON.stringify({ nodeTelemetry: { hiddenGraphs: ['sent'] } }));
  d.api.init({});
  const r2 = d.api.buildNodeTelemetrySettings(fakeDoc());
  eq(find(r2, (n) => n.tagName === 'INPUT' && n.attrs.type === 'checkbox' && !n.checked).length, 0, 'Sent alone: every box ticked');
});

test('an old list written or imported is kept in the new ids', () => {
  const c = load();
  c.api.writeOverrides({ nodeTelemetry: { perRow: 2, hiddenGraphs: ['received', 'sent', 'dups'] } });
  eq(c.api.readOverrides(), { nodeTelemetry: { perRow: 2, hiddenGraphs: ['recvsent', 'dups'] } }, 'both old ids: recvsent');
  c.api.writeOverrides({ nodeTelemetry: { hiddenGraphs: ['received', 'dups'] } });
  eq(c.api.readOverrides(), { nodeTelemetry: { hiddenGraphs: ['dups'] } }, 'one old id: dropped');
  eq(c.api.nodeTelemetrySettings(c.api.computeEffective({}, c.api.readOverrides())).hiddenGraphs, ['dups']);
});

test('telemetry on, defaults: no dots; the last graph shown cannot be unticked', () => {
  const c = load({ telemetry: true });
  let root = c.api.buildNodeTelemetrySettings(fakeDoc());
  eq(find(root, (n) => n.className === 'cv2-override-dot').length, 0);
  eq(byAttr(root, 'data-cv2-node-telemetry', 'perRow').value, '4');
  eq(byAttr(root, 'data-cv2-node-telemetry', 'openRange').value, '7d');
  c.api.writeOverrides({ nodeTelemetry: { hiddenGraphs: GRAPHS.slice(0, 11) } });
  c.ctx.window.SITE_CONFIG = c.api.computeEffective({}, c.api.readOverrides());
  root = c.api.buildNodeTelemetrySettings(fakeDoc());
  const boxes = find(root, (n) => n.tagName === 'INPUT' && n.attrs.type === 'checkbox');
  eq(boxes.filter((b) => b.checked).map((b) => [b.attrs['data-cv2-node-telemetry-graph'], b.disabled]), [['errors', true]]);
});

test('ticking and choosing store through the rule; a refused pick is put back', () => {
  const c = load({ telemetry: true });
  c.api.init({});
  const root = c.api.buildNodeTelemetrySettings(fakeDoc());
  const box = (id) => byAttr(root, 'data-cv2-node-telemetry-graph', id);
  box('dups').checked = false;
  box('dups').fire('change');
  box('battery').checked = false;
  box('battery').fire('change');
  eq(c.api.readOverrides().nodeTelemetry, { hiddenGraphs: ['battery', 'dups'] }, 'stored in the order drawn');
  box('dups').checked = true;
  box('dups').fire('change');
  eq(c.api.readOverrides().nodeTelemetry, { hiddenGraphs: ['battery'] });
  const per = byAttr(root, 'data-cv2-node-telemetry', 'perRow');
  per.value = '1';
  per.fire('change');
  eq(c.api.readOverrides().nodeTelemetry.perRow, 1, 'a number, not "1"');
  per.value = '3';
  per.fire('change');
  eq([c.api.readOverrides().nodeTelemetry.perRow, per.value], [1, '1'], '3 refused and put back');
  const rng = byAttr(root, 'data-cv2-node-telemetry', 'openRange');
  rng.value = '365d';
  rng.fire('change');
  eq(c.api.readOverrides().nodeTelemetry.openRange, '365d');
  // Unticking down to one disables it; ticking another enables it again.
  GRAPHS.slice(0, 11).forEach((id) => { box(id).checked = false; box(id).fire('change'); });
  eq([box('errors').checked, box('errors').disabled], [true, true], 'the last one');
  box('dups').checked = true;
  box('dups').fire('change');
  assert.strictEqual(box('errors').disabled, false, 'enabled again');
});

test('the group sits in the Display tab after the Live scope legend', () => {
  const html = load({ telemetry: true }).api.renderDisplay();
  const ls = html.indexOf('data-cv2-live-scope-mount');
  const nt = html.indexOf('data-cv2-node-telemetry-mount');
  assert.ok(ls > 0 && nt > ls, 'order ' + ls + ' ' + nt);
});

test('a panel opened before the client config landed asks once the config is in, and only then', async () => {
  let release;
  const ready = new Promise((res) => { release = res; });
  const c = load({ ready });
  let looked = 0;
  const mount = fakeDoc().createElement('div');
  Object.defineProperty(mount, 'isConnected', { get() { looked++; return false; } });
  c.api.fillNodeTelemetrySettings(mount, fakeDoc());
  eq(mount.children.length, 0);
  await Promise.resolve();
  assert.strictEqual(looked, 0, 'looked before the config was in');
  c.ctx.window.MC_GATEWAY_TELEMETRY = true;
  release();
  await new Promise((res) => setImmediate(res));
  assert.strictEqual(looked, 1, 'did not look again once the config was in');
  const off = load({ telemetry: false, ready: new Promise(() => {}) });
  let offLooked = 0;
  const m2 = fakeDoc().createElement('div');
  Object.defineProperty(m2, 'isConnected', { get() { offLooked++; return true; } });
  off.api.fillNodeTelemetrySettings(m2, fakeDoc());
  await new Promise((res) => setImmediate(res));
  assert.strictEqual(offLooked, 0);
});

test('no new colour outside CSS variables, and no Go or client-config change', () => {
  const view = fs.readFileSync(path.join(__dirname, 'public/node-telemetry-view.js'), 'utf8');
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(view.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '').replace(/'#\/nodes|'#\//g, '')), 'a hex colour in the view');
  const roles = fs.readFileSync(path.join(__dirname, 'public/roles.js'), 'utf8');
  assert.ok(!/nodeTelemetry/.test(roles), 'roles.js reads a nodeTelemetry block from /api/config/client');
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); passed++; console.log('  ✅ ' + name); } catch (e) { failed++; console.log('  ❌ ' + name + ': ' + (e && e.stack || e).toString().split('\n').slice(0, 12).join(' | ')); }
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
