/* #1183 M4 — the observer score's operator values, read-only in the
 * customizer (Display tab, "Observer score"). The owner decision on the M4
 * plan: operator values only, no viewer overrides, no storage, no
 * import/export keys and no badge.
 *
 * The real files run in the customizer sandbox (tests/customizer-sandbox.js):
 * roles.js (the observer thresholds and clock limits), observer-approx.js
 * (the guide URL), observer-score.js (the defaults and resolveConfig),
 * observer-score-ui.js and customize-v2.js. Nothing is copied.
 *
 * Covers: every value with its unit, from the operator's block and the
 * operator's thresholds; a missing block shows the built-in defaults and
 * says so; the section refills when the client config lands; no input,
 * select, textarea or button, and no innerHTML; nothing stored, no badge;
 * the guide link; no section without the score module; roles.js's shared
 * thresholds and clock limits.
 *
 * Run: node test-issue-1183-m4-score-readonly.js
 */
'use strict';

const assert = require('assert');
const { loadCustomizer } = require('./tests/customizer-sandbox');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }

const REPO = 'https://github.com/example/CoreScope';
const OPERATOR = {
  weights: { reporting: 40, position: 10, packets: 20, clock: 20, neighbors: 10 },
  packetGapMinutes: 90, neighborsStaleHours: 36, offlineCap: 10,
};
// observerOnlineMinutes 90 and observerStaleMinutes 2880, as the server
// sends them (config.go ToClientMs).
const THRESHOLDS = { observerOnlineMs: 90 * 60000, observerStaleMs: 2880 * 60000 };
const WANT_OPERATOR = {
  'weights.reporting': '40 points', 'weights.position': '10 points', 'weights.packets': '20 points',
  'weights.clock': '20 points', 'weights.neighbors': '10 points',
  packetGapMinutes: '90 min', neighborsStaleHours: '36 h', offlineCap: '10 %',
  onlineMs: '90 min', staleMs: '48 h', clockWarningSec: '5 min', clockCriticalSec: '1 h',
};
const WANT_DEFAULTS = {
  'weights.reporting': '30 points', 'weights.position': '20 points', 'weights.packets': '20 points',
  'weights.clock': '20 points', 'weights.neighbors': '10 points',
  packetGapMinutes: '60 min', neighborsStaleHours: '48 h', offlineCap: '30 %',
  onlineMs: '1 h', staleMs: '24 h', clockWarningSec: '5 min', clockCriticalSec: '1 h',
};

// opts: score (window.OBSERVER_SCORE_CONFIG; undefined = not arrived),
// set (window.OBSERVER_SCORE_SET, the server's observerScoreSet, #1243 N1),
// client (the /api/config/client answer roles.js gets), realTimers (Node's
// timers; the sandbox runs a setTimeout callback at once),
// thresholds (merged into HEALTH_THRESHOLDS as roles.js does), noScore
// (no observer-score.js), noRepo (no SOURCE_REPO_URL).
function load(opts) {
  opts = opts || {};
  const scripts = ['roles.js', 'observer-approx.js'];
  if (!opts.noScore) scripts.push('observer-score.js', 'observer-score-ui.js');
  const c = loadCustomizer({
    scripts,
    setup(ctx) {
      // roles.js's client config never lands by itself, unless opts.client
      // is the /api/config/client answer.
      ctx.fetch = opts.client
        ? () => Promise.resolve({ json: () => Promise.resolve(opts.client) })
        : () => new Promise(() => {});
      if (!opts.noRepo) ctx.window.SOURCE_REPO_URL = REPO;
      if (opts.realTimers) { ctx.setTimeout = setTimeout; ctx.clearTimeout = clearTimeout; }
    },
    server: {},
  });
  const w = c.ctx.window;
  if (opts.score !== undefined) w.OBSERVER_SCORE_CONFIG = opts.score;
  if (opts.set !== undefined) w.OBSERVER_SCORE_SET = opts.set;
  if (opts.thresholds) Object.assign(w.HEALTH_THRESHOLDS, opts.thresholds);
  return c;
}

// A small DOM for the createElement-built section (test-882-m2-scope-customizer.js).
function fakeDoc() {
  function el(tag) {
    return {
      tagName: tag.toUpperCase(), children: [], attrs: {}, style: {}, className: '', dataset: {},
      _text: '',
      get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); },
      set textContent(v) { this._text = String(v); this.children = []; },
      isConnected: true,
      appendChild(c) { this.children.push(c); return c; },
      setAttribute(n, v) { this.attrs[n] = String(v); },
      getAttribute(n) { return n in this.attrs ? this.attrs[n] : null; },
      hasAttribute(n) { return n in this.attrs; },
      addEventListener() {},
      set innerHTML(v) { throw new Error('innerHTML used: ' + v); },
    };
  }
  return { createElement: el, createElementNS: (_ns, tag) => el(tag) };
}
function walk(n, fn) { fn(n); (n.children || []).forEach((c) => walk(c, fn)); }
function find(root, pred) { let hit = null; walk(root, (n) => { if (!hit && pred(n)) hit = n; }); return hit; }
function values(root) {
  const out = {};
  walk(root, (n) => { const k = n.getAttribute && n.getAttribute('data-cv2-observer-score'); if (k) out[k] = n.textContent; });
  return out;
}
const source = (root) => find(root, (n) => n.hasAttribute && n.hasAttribute('data-cv2-observer-score-source')).textContent;
const link = (root) => find(root, (n) => n.tagName === 'A');

test('the operator values, each with its unit', () => {
  const c = load({ score: OPERATOR, set: true, thresholds: THRESHOLDS });
  const root = c.api.buildObserverScoreSettings(fakeDoc());
  assert.ok(root, 'no section');
  assert.ok(root.hasAttribute('data-cv2-observer-score-section'));
  assert.strictEqual(find(root, (n) => n.className === 'cust-section-title').textContent, 'Observer score');
  assert.deepStrictEqual(values(root), WANT_OPERATOR);
  assert.match(source(root), /^Set by the operator in the server config/);
  assert.doesNotMatch(source(root), /^The built-in defaults/);
});

// #1243 N1: the server sends the block on every instance, the defaults
// when its config has no usable observerScore; only observerScoreSet says
// whether the operator set it.
const SERVER_DEFAULTS = {
  weights: { reporting: 30, position: 20, packets: 20, clock: 20, neighbors: 10 },
  packetGapMinutes: 60, neighborsStaleHours: 48, offlineCap: 30,
};
test('the server\u2019s defaults (observerScoreSet false or missing) are not called the operator\u2019s', () => {
  for (const set of [false, undefined]) {
    const root = load({ score: SERVER_DEFAULTS, set }).api.buildObserverScoreSettings(fakeDoc());
    assert.deepStrictEqual(values(root), WANT_DEFAULTS, 'set ' + set);
    assert.match(source(root), /^The built-in defaults: the operator has not set them in the server config\./, 'set ' + set);
    assert.doesNotMatch(source(root), /^Set by the operator/, 'set ' + set);
    assert.doesNotMatch(source(root), /has not sent/, 'set ' + set);
  }
});

test('an operator section that sets the defaults (observerScoreSet true) is the operator\u2019s', () => {
  const root = load({ score: SERVER_DEFAULTS, set: true }).api.buildObserverScoreSettings(fakeDoc());
  assert.deepStrictEqual(values(root), WANT_DEFAULTS);
  assert.match(source(root), /^Set by the operator in the server config/);
});

test('each value follows its own key (no value shown under another key)', () => {
  // All twelve distinct, so a swapped or shared key would show.
  const c = load({
    score: { weights: { reporting: 31, position: 19, packets: 22, clock: 17, neighbors: 11 }, packetGapMinutes: 45, neighborsStaleHours: 7, offlineCap: 25 },
    thresholds: { observerOnlineMs: 75 * 60000, observerStaleMs: 5 * 3600000 },
  });
  c.ctx.window.OBSERVER_SKEW_LIMITS_SEC.warning = 240;
  c.ctx.window.OBSERVER_SKEW_LIMITS_SEC.critical = 7200;
  assert.deepStrictEqual(values(c.api.buildObserverScoreSettings(fakeDoc())), {
    'weights.reporting': '31 points', 'weights.position': '19 points', 'weights.packets': '22 points',
    'weights.clock': '17 points', 'weights.neighbors': '11 points',
    packetGapMinutes: '45 min', neighborsStaleHours: '7 h', offlineCap: '25 %',
    onlineMs: '75 min', staleMs: '5 h', clockWarningSec: '4 min', clockCriticalSec: '2 h',
  });
});

test('a missing block shows the built-in defaults and says so', () => {
  for (const score of [undefined, null]) {
    const c = load({ score });
    const root = c.api.buildObserverScoreSettings(fakeDoc());
    assert.deepStrictEqual(values(root), WANT_DEFAULTS, 'score ' + score);
    assert.match(source(root), /built-in defaults/, 'score ' + score);
  }
});

test('nothing to edit: no input, select, textarea, button or contenteditable, and no innerHTML', () => {
  const root = load({ score: OPERATOR, thresholds: THRESHOLDS }).api.buildObserverScoreSettings(fakeDoc());
  const tags = new Set();
  walk(root, (n) => { tags.add(n.tagName); assert.ok(!n.hasAttribute('contenteditable'), 'contenteditable'); });
  for (const t of ['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON']) assert.ok(!tags.has(t), t + ' in the section');
});

test('the guide link: the owner guide’s #observer-score, in a new tab; none without a repository URL', () => {
  const a = link(load({ score: OPERATOR }).api.buildObserverScoreSettings(fakeDoc()));
  assert.ok(a, 'no link');
  assert.strictEqual(a.getAttribute('href'), REPO + '/blob/HEAD/docs/user-guide/owner-guide.md#observer-score');
  assert.strictEqual(a.getAttribute('target'), '_blank');
  assert.strictEqual(a.getAttribute('rel'), 'noopener');
  assert.strictEqual(link(load({ score: OPERATOR, noRepo: true }).api.buildObserverScoreSettings(fakeDoc())), null);
});

test('no section without the score module', () => {
  assert.strictEqual(load({ noScore: true }).api.buildObserverScoreSettings(fakeDoc()), null);
});

test('the Display tab has a mount for the section; filling it stores nothing and adds no badge', () => {
  const c = load({ score: OPERATOR });
  const html = c.api.renderDisplay();
  assert.ok(html.includes('data-cv2-observer-score-mount'), 'no mount');
  const before = JSON.stringify(c.localStorage._data);
  const mount = fakeDoc().createElement('div');
  c.api.fillObserverScoreSettings(mount, fakeDoc());
  assert.strictEqual(mount.children.length, 1);
  assert.strictEqual(JSON.stringify(c.localStorage._data), before, 'the section stored something');
  assert.strictEqual(c.api.countOverrides('observerScore'), 0);
  assert.ok(!/cv2-tab-badge/.test(c.api.renderTabs()), 'a Display badge with no overrides');
});

test('observerScore is no viewer section: an import warns and drops it, and it is never stored', () => {
  const c = load({ score: OPERATOR });
  const r = c.api.validateShape({ observerScore: { offlineCap: 5 } });
  assert.ok(r.valid, JSON.stringify(r));
  assert.ok(c.warnings.some((w) => /Unknown top-level key in import: observerScore/.test(w)), c.warnings.join('|'));
  c.api.writeOverrides({ observerScore: { offlineCap: 5 } });
  assert.ok(!/observerScore/.test(c.localStorage.getItem('cs-theme-overrides') || ''), 'stored');
  assert.strictEqual(values(c.api.buildObserverScoreSettings(fakeDoc())).offlineCap, '10 %');
});

test('opened before the client config: refilled with the operator values when it lands', async () => {
  const c = load();
  const w = c.ctx.window;
  let land;
  w.MeshConfigReady = new Promise((r) => { land = r; });
  const doc = fakeDoc();
  const mount = doc.createElement('div');
  c.api.fillObserverScoreSettings(mount, doc);
  assert.deepStrictEqual(values(mount), WANT_DEFAULTS);
  // What roles.js does when /api/config/client answers.
  w.OBSERVER_SCORE_CONFIG = OPERATOR;
  w.OBSERVER_SCORE_SET = true;
  Object.assign(w.HEALTH_THRESHOLDS, THRESHOLDS);
  land();
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(mount.children.length, 1, 'refilled, not appended');
  assert.deepStrictEqual(values(mount), WANT_OPERATOR);
  assert.match(source(mount), /operator/);
});

test('a client config that fails leaves the defaults and does not loop', async () => {
  const c = load();
  const w = c.ctx.window;
  let calls = 0;
  w.MeshConfigReady = Promise.resolve(); // settled, no block (roles.js catches a failure)
  const doc = fakeDoc();
  const mount = doc.createElement('div');
  doc.createElement = ((make) => (t) => { if (t === 'div') calls++; return make(t); })(doc.createElement);
  c.api.fillObserverScoreSettings(mount, doc);
  const after = calls;
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(calls, after, 'rebuilt with no block');
  assert.deepStrictEqual(values(mount), WANT_DEFAULTS);
});

test('a closed panel (mount detached) is not refilled', async () => {
  const c = load();
  const w = c.ctx.window;
  let land;
  w.MeshConfigReady = new Promise((r) => { land = r; });
  const doc = fakeDoc();
  const mount = doc.createElement('div');
  c.api.fillObserverScoreSettings(mount, doc);
  mount.isConnected = false;
  w.OBSERVER_SCORE_CONFIG = OPERATOR;
  land();
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(values(mount), WANT_DEFAULTS);
});

test('roles.js: the observer thresholds, the operator’s or the defaults', () => {
  const w = load().ctx.window;
  assert.deepStrictEqual(JSON.parse(JSON.stringify(w.observerStatusThresholds())), { onlineMs: 3600000, staleMs: 86400000 });
  Object.assign(w.HEALTH_THRESHOLDS, THRESHOLDS);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(w.observerStatusThresholds())), { onlineMs: 90 * 60000, staleMs: 2880 * 60000 });
  Object.assign(w.HEALTH_THRESHOLDS, { observerOnlineMs: 0, observerStaleMs: 'x' });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(w.observerStatusThresholds())), { onlineMs: 3600000, staleMs: 86400000 });
});

test('roles.js: the clock badge reads its limits from OBSERVER_SKEW_LIMITS_SEC', () => {
  const w = load().ctx.window;
  assert.deepStrictEqual(JSON.parse(JSON.stringify(w.OBSERVER_SKEW_LIMITS_SEC)), { warning: 300, critical: 3600 });
  const sev = (s) => w.observerSkewSeverity(s);
  assert.deepStrictEqual([299, 300, -300, 3599, 3600, -3600].map(sev), ['ok', 'warning', 'warning', 'warning', 'critical', 'critical']);
  w.OBSERVER_SKEW_LIMITS_SEC.warning = 60;
  assert.strictEqual(sev(60), 'warning', 'a copy of the limits');
});

test('roles.js: OBSERVER_SCORE_SET is the client config\u2019s observerScoreSet, true only for true', async () => {
  for (const [client, want] of [
    [{ observerScore: OPERATOR, observerScoreSet: true }, true],
    [{ observerScore: SERVER_DEFAULTS, observerScoreSet: false }, false],
    [{ observerScore: SERVER_DEFAULTS }, false],
    [{ observerScore: SERVER_DEFAULTS, observerScoreSet: 'true' }, false],
  ]) {
    const w = load({ client }).ctx.window;
    await w.MeshConfigReady;
    assert.strictEqual(w.OBSERVER_SCORE_SET, want, JSON.stringify(client));
    assert.deepStrictEqual(JSON.parse(JSON.stringify(w.OBSERVER_SCORE_CONFIG)), client.observerScore);
  }
});

// #1243 N2: MeshConfigReady has no deadline; meshConfigReadyWithin bounds it.
test('roles.js: meshConfigReadyWithin is false when the client config hangs past the limit', async () => {
  const w = load({ realTimers: true }).ctx.window; // the client config never lands
  const t0 = Date.now();
  assert.strictEqual(await w.meshConfigReadyWithin(30), false);
  assert.ok(Date.now() - t0 >= 25, 'gave up early');
});

test('roles.js: meshConfigReadyWithin is true when the client config lands, or has landed', async () => {
  const w = load({ client: { observerScore: OPERATOR, observerScoreSet: true }, realTimers: true }).ctx.window;
  assert.strictEqual(await w.meshConfigReadyWithin(5000), true, 'in flight');
  assert.strictEqual(await w.meshConfigReadyWithin(5000), true, 'settled');
  // A failed request settles too (roles.js catches it): no wait for the limit.
  const failed = load({ realTimers: true });
  failed.ctx.window.MeshConfigReady = Promise.resolve();
  const t0 = Date.now();
  assert.strictEqual(await failed.ctx.window.meshConfigReadyWithin(5000), true);
  assert.ok(Date.now() - t0 < 1000, 'waited for the limit');
});

(async () => {
  console.log('\n=== #1183 M4: the observer score, read-only in the customizer ===');
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed) process.exit(1);
})();
