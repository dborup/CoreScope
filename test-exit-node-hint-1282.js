/* #1282 M1b — public/exit-node-hint.js, the one JS helper of the
 * "behaves like an exit node" hint. Loads the production module into a vm
 * context (with a tiny DOM stub for badge/section) and checks:
 *   resolveConfig(server, override) -> defaults, server values, null = off,
 *     invalid values fall back, the override touches only the thresholds;
 *   evaluate(basis, cfg) -> per-check true/false/null and flagged, the Go
 *     applyObserverRoleHint semantics (>= / <=, null gap fails, off ignored),
 *     string inputs cast at the boundary;
 *   hintShown(obs) -> only role_hint "exitnode" with no role and no
 *     role_source (precedence: device > rule > hint);
 *   tooltipText / badge / precedenceText / section -> fixed text,
 *     textContent only; a rule or device exit gets its measured exit
 *     traffic under the precedence line.
 * Plus the wiring: index.html, .eslintrc.json, roles.js, customize-v2.js,
 * style.css (light + dark).
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

let passed = 0, failed = 0;
const pending = [];
function test(name, fn) {
  const ok = () => { passed++; console.log('  ✅ ' + name); };
  const bad = e => { failed++; console.log('  ❌ ' + name + ': ' + e.message); };
  try {
    const r = fn();
    if (r && typeof r.then === 'function') pending.push(r.then(ok, bad));
    else ok();
  } catch (e) { bad(e); }
}

// A minimal DOM: elements with className, attributes, textContent and
// children. innerHTML is a trap, so a regression to HTML strings fails.
function makeDoc() {
  function El(tag) {
    this.tagName = tag.toUpperCase(); this.children = []; this.attrs = {};
    this.className = ''; this.id = ''; this.tabIndex = 0; this._text = '';
  }
  El.prototype.appendChild = function (c) { this.children.push(c); return c; };
  El.prototype.setAttribute = function (k, v) { this.attrs[k] = String(v); };
  El.prototype.getAttribute = function (k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; };
  Object.defineProperty(El.prototype, 'textContent', {
    get() { return this._text + this.children.map(c => c.textContent).join(''); },
    set(v) { this._text = String(v); this.children = []; },
  });
  Object.defineProperty(El.prototype, 'innerHTML', {
    get() { throw new Error('innerHTML read'); },
    set() { throw new Error('innerHTML written: build the DOM with createElement/textContent'); },
  });
  return { createElement: tag => new El(tag) };
}
function all(el, pred, out) {
  out = out || [];
  if (pred(el)) out.push(el);
  el.children.forEach(c => all(c, pred, out));
  return out;
}

function load(win) {
  const ctx = { window: win || {}, console };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(__dirname + '/public/exit-node-hint.js', 'utf8'), ctx, { filename: 'exit-node-hint.js' });
  return ctx.window.ExitNodeHint;
}
const H = load();
const doc = makeDoc();

// The production-shaped basis of a flagged exit (PRELIMINARY re-check row).
const FLAGGED = {
  nodeRole: 'companion', sessionReqPerDay: 254.1, activeHours: 24, anonReqPerDay: 441.2,
  loginsHeardByOthers: 1783, sessionDestinations: 12, medianAnonGapSec: 42, daysPresent: 4,
  coverageHours: 96, checks: { loginsHeardByOthers: true, sessionReqPerDay: true, activeHours: true, anonReqPerDay: null, medianAnonGapSec: null },
  flagged: true, suppressedBy: null,
};
const SERVER = { enabled: true, windowDays: 7, roles: ['companion'], minLoginsHeardByOthers: 1, minSessionReqPerDay: 160, minActiveHours: 20, minAnonReqPerDay: null, maxMedianAnonGapSec: null };

console.log('\n=== #1282 M1b exit-node hint helper ===');

// The Go defaults (M1a exitHintDefault*): minSessionReqPerDay is 160 by the
// owner decision on #1282 of 2026-12-15 (was 200).
test('resolveConfig: no server block gives the Go defaults (160 session requests a day)', () => {
  const c = H.resolveConfig(null, null);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(c)), SERVER);
});

test('resolveConfig: server values win; null turns a condition off', () => {
  const c = H.resolveConfig({ enabled: false, windowDays: 3, roles: ['Companion', 'room'], minLoginsHeardByOthers: null, minSessionReqPerDay: 120, minActiveHours: 18, minAnonReqPerDay: 30, maxMedianAnonGapSec: 600 }, null);
  assert.strictEqual(c.enabled, false);
  assert.strictEqual(c.windowDays, 3);
  assert.deepStrictEqual(Array.from(c.roles), ['companion', 'room']);
  assert.strictEqual(c.minLoginsHeardByOthers, null);
  assert.strictEqual(c.minSessionReqPerDay, 120);
  assert.strictEqual(c.minActiveHours, 18);
  assert.strictEqual(c.minAnonReqPerDay, 30);
  assert.strictEqual(c.maxMedianAnonGapSec, 600);
});

test('resolveConfig: invalid values fall back per member; numeric strings are cast', () => {
  const c = H.resolveConfig({ windowDays: 30, minLoginsHeardByOthers: 1.5, minSessionReqPerDay: '150', minActiveHours: 25, minAnonReqPerDay: -1, maxMedianAnonGapSec: 'soon', roles: [] }, null);
  assert.strictEqual(c.windowDays, 7, 'windowDays over 14');
  assert.strictEqual(c.minLoginsHeardByOthers, 1, 'a count must be whole');
  assert.strictEqual(c.minSessionReqPerDay, 150, 'a numeric string is cast');
  assert.strictEqual(c.minActiveHours, 20, 'hours over 24');
  assert.strictEqual(c.minAnonReqPerDay, null, 'negative keeps the default (off)');
  assert.strictEqual(c.maxMedianAnonGapSec, null, 'a word keeps the default (off)');
  assert.deepStrictEqual(Array.from(c.roles), ['companion'], 'an empty roles list keeps the default');
});

test('resolveConfig: the override sets only the five thresholds (Q7)', () => {
  const c = H.resolveConfig(SERVER, { minSessionReqPerDay: 100, maxMedianAnonGapSec: 600, minActiveHours: null, windowDays: 2, roles: ['repeater'], enabled: false, minLoginsHeardByOthers: 'x' });
  assert.strictEqual(c.minSessionReqPerDay, 100);
  assert.strictEqual(c.maxMedianAnonGapSec, 600);
  assert.strictEqual(c.minActiveHours, null, 'null in the override turns the condition off');
  assert.strictEqual(c.minLoginsHeardByOthers, 1, 'an invalid override value is ignored');
  assert.strictEqual(c.windowDays, 7);
  assert.deepStrictEqual(Array.from(c.roles), ['companion']);
  assert.strictEqual(c.enabled, true);
  assert.deepStrictEqual(Array.from(H.THRESHOLD_KEYS), ['minLoginsHeardByOthers', 'minSessionReqPerDay', 'minActiveHours', 'minAnonReqPerDay', 'maxMedianAnonGapSec']);
});

test('currentConfig: reads window.EXIT_NODE_HINT_CONFIG (roles.js), else the defaults', () => {
  assert.strictEqual(load({}).currentConfig().minSessionReqPerDay, 160);
  assert.strictEqual(load({ EXIT_NODE_HINT_CONFIG: Object.assign({}, SERVER, { minSessionReqPerDay: 120 }) }).currentConfig().minSessionReqPerDay, 120);
});

test('evaluate: the flagged exit passes every enabled check; off checks are null', () => {
  const ev = H.evaluate(FLAGGED, H.resolveConfig(SERVER, null));
  assert.deepStrictEqual(JSON.parse(JSON.stringify(ev.checks)), FLAGGED.checks, 'the same per-check results as the server');
  assert.strictEqual(ev.flagged, true);
});

test('evaluate: the thresholds are inclusive at the defaults (159.9 vs 160, 19 vs 20 hours)', () => {
  const cfg = H.resolveConfig(null, null);
  assert.strictEqual(H.evaluate(Object.assign({}, FLAGGED, { sessionReqPerDay: 160 }), cfg).flagged, true);
  let ev = H.evaluate(Object.assign({}, FLAGGED, { sessionReqPerDay: 159.9 }), cfg);
  assert.strictEqual(ev.checks.sessionReqPerDay, false);
  assert.strictEqual(ev.flagged, false);
  assert.strictEqual(H.evaluate(Object.assign({}, FLAGGED, { activeHours: 20 }), cfg).flagged, true);
  ev = H.evaluate(Object.assign({}, FLAGGED, { activeHours: 19 }), cfg);
  assert.strictEqual(ev.checks.activeHours, false);
  ev = H.evaluate(Object.assign({}, FLAGGED, { loginsHeardByOthers: 0 }), cfg);
  assert.strictEqual(ev.checks.loginsHeardByOthers, false);
});

test('evaluate: R5 at least, R6 at most; a null median gap fails an enabled R6', () => {
  const cfg = H.resolveConfig(SERVER, { minAnonReqPerDay: 30, maxMedianAnonGapSec: 600 });
  let ev = H.evaluate(FLAGGED, cfg);
  assert.strictEqual(ev.checks.anonReqPerDay, true);
  assert.strictEqual(ev.checks.medianAnonGapSec, true);
  ev = H.evaluate(Object.assign({}, FLAGGED, { medianAnonGapSec: 600 }), cfg);
  assert.strictEqual(ev.checks.medianAnonGapSec, true, '600 <= 600');
  ev = H.evaluate(Object.assign({}, FLAGGED, { medianAnonGapSec: 601, anonReqPerDay: 29.9 }), cfg);
  assert.strictEqual(ev.checks.medianAnonGapSec, false);
  assert.strictEqual(ev.checks.anonReqPerDay, false);
  ev = H.evaluate(Object.assign({}, FLAGGED, { medianAnonGapSec: null }), cfg);
  assert.strictEqual(ev.checks.medianAnonGapSec, false, 'fewer than two logins');
  assert.strictEqual(ev.flagged, false);
});

test('evaluate: every condition off -> flagged (nothing failed); no basis -> not flagged', () => {
  const off = { minLoginsHeardByOthers: null, minSessionReqPerDay: null, minActiveHours: null };
  const ev = H.evaluate({ sessionReqPerDay: 0 }, H.resolveConfig(SERVER, off));
  assert.deepStrictEqual(Object.values(ev.checks), [null, null, null, null, null]);
  assert.strictEqual(ev.flagged, true);
  assert.strictEqual(H.evaluate(null, H.resolveConfig(SERVER, off)).flagged, false);
});

test('evaluate: strings are cast at the boundary; junk fails, never throws', () => {
  const cfg = H.resolveConfig(SERVER, null);
  assert.strictEqual(H.evaluate({ loginsHeardByOthers: '3', sessionReqPerDay: '250.5', activeHours: '24' }, cfg).flagged, true);
  const ev = H.evaluate({ loginsHeardByOthers: true, sessionReqPerDay: 'lots', activeHours: '' }, cfg);
  assert.deepStrictEqual([ev.checks.loginsHeardByOthers, ev.checks.sessionReqPerDay, ev.checks.activeHours], [false, false, false]);
});

test('hintShown: only role_hint "exitnode" while neither device nor rule set a role', () => {
  assert.strictEqual(H.hintShown({ role: null, role_source: null, role_hint: 'exitnode' }), true);
  assert.strictEqual(H.hintShown({ role_hint: 'exitnode' }), true, 'role fields absent');
  for (const o of [
    { role: 'exitnode', role_source: 'device', role_hint: 'exitnode' },
    { role: 'exitnode', role_source: 'rule', role_hint: 'exitnode' },
    { role: null, role_source: 'device', role_hint: 'exitnode' }, // Q2: a withdrawn device role also wins
    { role: null, role_source: null, role_hint: null },
    { role: null, role_source: null, role_hint: 'gateway' },
    { role: null, role_source: null }, null, undefined,
  ]) assert.strictEqual(H.hintShown(o), false, JSON.stringify(o));
});

test('tooltipText: the counts, fixed formatting, no locale', () => {
  assert.strictEqual(H.tooltipText(FLAGGED),
    'Behaves like an exit node: 254.1 session requests a day in 24 of 24 hours, 1,783 logins heard by other observers, over 4.00 days present (96 h counted). A hint from its traffic, not its role (#1282).');
  // #1329 N3: days present with M1a's two decimals (one hour is 0.04, not 0.0).
  assert.match(H.tooltipText(Object.assign({}, FLAGGED, { daysPresent: 0.04 })), /over 0\.04 days present/);
  assert.match(H.tooltipText(null), /^Behaves like an exit node: — session requests a day in — of 24 hours/);
  assert.match(H.tooltipText({ sessionReqPerDay: '1354' }), /1,354\.0 session requests/);
});

test('badge: a span with constant text and the tooltip; nothing without the hint', () => {
  const b = H.badge({ id: 'a', role: null, role_source: null, role_hint: 'exitnode', role_hint_basis: FLAGGED }, doc);
  assert.strictEqual(b.tagName, 'SPAN');
  assert.strictEqual(b.className, 'badge-exitnode-hint');
  // #1329 N1: a one-line list label; the full wording and the counts are in
  // the tooltip, the slide-over and the detail page.
  assert.strictEqual(b.textContent, '≈ Exit node');
  assert.strictEqual(b.getAttribute('title'), H.tooltipText(FLAGGED));
  assert.strictEqual(b.getAttribute('aria-label'), 'Behaves like an exit node');
  assert.strictEqual(b.getAttribute('data-observer-role-hint'), 'exitnode');
  assert.strictEqual(H.badge({ role: 'exitnode', role_source: 'rule', role_hint: 'exitnode', role_hint_basis: FLAGGED }, doc), null);
  assert.strictEqual(H.badge({ role_hint: null, role_hint_basis: FLAGGED }, doc), null);
});

test('rows: value, threshold and pass/fail/off per condition, then the context rows', () => {
  const r = H.rows(Object.assign({}, FLAGGED, { activeHours: 19 }), H.resolveConfig(SERVER, { maxMedianAnonGapSec: 600 }));
  const by = {};
  r.rows.forEach(x => { by[x.key] = x; });
  assert.deepStrictEqual(Array.from(r.rows, x => x.key), ['loginsHeardByOthers', 'sessionReqPerDay', 'activeHours', 'anonReqPerDay', 'medianAnonGapSec', 'sessionDestinations', 'daysPresent', 'coverageHours']);
  assert.deepStrictEqual([by.loginsHeardByOthers.value, by.loginsHeardByOthers.threshold, by.loginsHeardByOthers.state], ['1,783', '≥ 1', 'pass']);
  assert.deepStrictEqual([by.sessionReqPerDay.value, by.sessionReqPerDay.threshold, by.sessionReqPerDay.state], ['254.1', '≥ 160', 'pass']);
  assert.deepStrictEqual([by.activeHours.value, by.activeHours.threshold, by.activeHours.state], ['19 of 24', '≥ 20', 'fail']);
  assert.deepStrictEqual([by.anonReqPerDay.value, by.anonReqPerDay.threshold, by.anonReqPerDay.state], ['441.2', 'off', 'off']);
  assert.deepStrictEqual([by.medianAnonGapSec.value, by.medianAnonGapSec.threshold, by.medianAnonGapSec.state], ['42 s', '≤ 600 s', 'pass']);
  assert.deepStrictEqual([by.sessionDestinations.value, by.daysPresent.value, by.coverageHours.value], ['12', '4.00', '96 of 168']);
  assert.strictEqual(by.daysPresent.state, '');
  assert.strictEqual(r.flagged, false);
  const gap = H.rows(Object.assign({}, FLAGGED, { medianAnonGapSec: null }), H.resolveConfig(SERVER, null)).rows[4];
  assert.strictEqual(gap.value, '—');
});

test('summaryText: flagged, not flagged with the count; a defined exit gets the checks against the thresholds', () => {
  const cfg = H.resolveConfig(SERVER, null);
  assert.strictEqual(H.summaryText(FLAGGED, cfg), 'Behaves like an exit node: every enabled check passes.');
  assert.strictEqual(H.summaryText(Object.assign({}, FLAGGED, { sessionReqPerDay: 135.6, activeHours: 2 }), cfg), 'Not flagged: 2 of 3 enabled checks fail.');
  assert.strictEqual(H.summaryText(Object.assign({}, FLAGGED, { suppressedBy: 'rule' }), cfg), "Against the hint's thresholds, every enabled check passes.");
  assert.strictEqual(H.summaryText(Object.assign({}, FLAGGED, { suppressedBy: 'device', sessionReqPerDay: 135.6, activeHours: 2 }), cfg), "Against the hint's thresholds, 2 of 3 enabled checks fail.");
  assert.strictEqual(H.summaryText(Object.assign({}, FLAGGED, { suppressedBy: 'toString' }), cfg), 'Behaves like an exit node: every enabled check passes.');
});

// The owner request on #1282 (2026-12-15): show the measured traffic for
// the defined exits too, under the precedence line. M1a sends their basis
// with role_hint null and suppressedBy "rule" or "device".
test('precedenceText: who defined the role, whether or not the checks pass; nothing without suppressedBy', () => {
  const tail = ', which comes before the hint: no hint badge is shown.';
  assert.strictEqual(H.precedenceText(Object.assign({}, FLAGGED, { suppressedBy: 'rule', flagged: false }), 'exitnode'), 'Defined as an exit node by a firmware rule' + tail);
  assert.strictEqual(H.precedenceText(Object.assign({}, FLAGGED, { suppressedBy: 'device' }), 'exitnode'), 'Defined as an exit node by the device itself' + tail);
  assert.strictEqual(H.precedenceText(Object.assign({}, FLAGGED, { suppressedBy: 'device' }), null), 'The device reports its own role' + tail, 'Q2: a withdrawn device role');
  assert.strictEqual(H.precedenceText(FLAGGED, null), '');
  assert.strictEqual(H.precedenceText(Object.assign({}, FLAGGED, { suppressedBy: 'toString' }), null), '');
  assert.strictEqual(H.precedenceText(null, null), '');
});

const RULE_EXIT = Object.assign({}, FLAGGED, {
  sessionReqPerDay: 135.6, flagged: false, suppressedBy: 'rule',
  checks: { loginsHeardByOthers: true, sessionReqPerDay: false, activeHours: true, anonReqPerDay: null, medianAnonGapSec: null },
});

test('section: a rule exit below the threshold shows its measured exit traffic under the precedence line', () => {
  const s = H.section({ id: 'r', role: 'exitnode', role_source: 'rule', role_hint: null, role_hint_basis: RULE_EXIT }, H.resolveConfig(SERVER, null), doc);
  assert.ok(s, 'a section, not nothing');
  assert.strictEqual(all(s, e => e.tagName === 'H4')[0].textContent, 'Measured exit traffic');
  assert.strictEqual(all(s, e => e.tagName === 'H4')[0].id, 'obsExitHintHeading', 'the same ?section=exit-hint target');
  const prec = all(s, e => e.getAttribute('data-testid') === 'obs-exit-hint-precedence');
  assert.strictEqual(prec.length, 1, 'one precedence line');
  assert.match(prec[0].textContent, /^Defined as an exit node by a firmware rule/);
  assert.strictEqual(all(s, e => e.getAttribute('data-testid') === 'obs-exit-hint-summary')[0].textContent, "Against the hint's thresholds, 1 of 3 enabled checks fail.");
  assert.strictEqual(all(s, e => e.tagName === 'CAPTION')[0].textContent, "Measured exit traffic: each measurement against the hint's threshold");
  const by = {};
  all(s, e => e.getAttribute('data-hint-row') != null).forEach(tr => { by[tr.getAttribute('data-hint-row')] = tr.children.map(c => c.textContent); });
  assert.deepStrictEqual(by.loginsHeardByOthers, ['Logins heard by other observers', '1,783', '≥ 1', 'Pass']);
  assert.deepStrictEqual(by.sessionReqPerDay, ['Session requests a day', '135.6', '≥ 160', 'Fail']);
  assert.deepStrictEqual(by.activeHours, ['Hours of the day with session requests', '24 of 24', '≥ 20', 'Pass']);
  assert.deepStrictEqual(by.sessionDestinations, ['Session destinations', '12', '', '']);
  assert.deepStrictEqual(by.daysPresent, ['Days present', '4.00', '', '']);
});

test('section: a device exit says the device defined it; a hint observer gets no precedence line', () => {
  const cfg = H.resolveConfig(SERVER, null);
  let s = H.section({ id: 'd', role: 'exitnode', role_source: 'device', role_hint: null, role_hint_basis: Object.assign({}, FLAGGED, { suppressedBy: 'device' }) }, cfg, doc);
  assert.match(all(s, e => e.getAttribute('data-testid') === 'obs-exit-hint-precedence')[0].textContent, /^Defined as an exit node by the device itself/);
  assert.strictEqual(all(s, e => e.tagName === 'H4')[0].textContent, 'Measured exit traffic');
  s = H.section({ id: 'a', role_hint: 'exitnode', role_hint_basis: FLAGGED }, cfg, doc);
  assert.strictEqual(all(s, e => e.tagName === 'H4')[0].textContent, 'Exit-node hint');
  assert.strictEqual(all(s, e => e.getAttribute('data-testid') === 'obs-exit-hint-precedence').length, 0);
  assert.strictEqual(all(s, e => e.tagName === 'CAPTION')[0].textContent, 'Exit-node hint: each measurement against its threshold');
});

// #1329 N4: a device that withdrew the role (Q2) is not an exit, so its
// table is "Measured traffic", under the device precedence line.
test('section: a withdrawn device role gets "Measured traffic", not "Measured exit traffic"', () => {
  const s = H.section({ id: 'w', role: null, role_source: 'device', role_hint: null, role_hint_basis: Object.assign({}, FLAGGED, { suppressedBy: 'device' }) }, H.resolveConfig(SERVER, null), doc);
  assert.strictEqual(all(s, e => e.tagName === 'H4')[0].textContent, 'Measured traffic');
  assert.strictEqual(all(s, e => e.tagName === 'CAPTION')[0].textContent, "Measured traffic: each measurement against the hint's threshold");
  assert.match(all(s, e => e.getAttribute('data-testid') === 'obs-exit-hint-precedence')[0].textContent, /^The device reports its own role/);
  assert.strictEqual(all(s, e => e.getAttribute('data-hint-row') != null).length, 8, 'the whole table');
});

// #1329 N2: the phone slide-over spells the hint and its counts out (touch
// has no title tooltip).
test('slideOverDetail: the label and the counts as text; nothing without the hint', () => {
  const d = H.slideOverDetail({ id: 'a', role: null, role_source: null, role_hint: 'exitnode', role_hint_basis: FLAGGED }, doc);
  assert.ok(d, 'content for a hint observer');
  assert.strictEqual(d.getAttribute('data-testid'), 'obs-hint-detail');
  assert.strictEqual(d.children[0].textContent, 'Behaves like an exit node');
  assert.strictEqual(d.children[1].textContent,
    '254.1 session requests a day in 24 of 24 hours, 1,783 logins heard by other observers, over 4.00 days present (96 h counted). A hint from its traffic, not its role.');
  assert.strictEqual(d.getAttribute('title'), null, 'no tooltip: the text is on the page');
  assert.strictEqual(H.slideOverDetail({ role: 'exitnode', role_source: 'rule', role_hint: 'exitnode', role_hint_basis: FLAGGED }, doc), null, 'precedence');
  assert.strictEqual(H.slideOverDetail({ role_hint: null, role_hint_basis: FLAGGED }, doc), null);
});

test('section: the table with text marks (no emoji), the deep-link heading id', () => {
  const s = H.section({ id: 'a', role_hint: 'exitnode', role_hint_basis: FLAGGED }, H.resolveConfig(SERVER, null), doc);
  const h = all(s, e => e.tagName === 'H4')[0];
  assert.strictEqual(h.id, 'obsExitHintHeading');
  assert.strictEqual(h.tabIndex, -1);
  assert.strictEqual(s.getAttribute('data-testid'), 'obs-exit-hint');
  const marks = all(s, e => e.getAttribute('data-hint-state') != null).map(e => e.textContent);
  assert.deepStrictEqual(Array.from(marks), ['Pass', 'Pass', 'Pass', 'Off', 'Off']);
  assert.ok(!/[\u{1F300}-\u{1FAFF}✅❌✔✖]/u.test(s.textContent), 'no emoji or check-mark glyphs');
  assert.strictEqual(all(s, e => e.getAttribute('data-hint-row') != null).length, 8);
});

test('section: Q4 no basis = "node role unknown"; a known other role says so; off or old server = nothing', () => {
  const cfg = H.resolveConfig(SERVER, null);
  let s = H.section({ id: 'a', role_hint: null }, cfg, doc);
  assert.match(s.textContent, /Not a candidate: node role unknown \(the hint looks only at companion\)/);
  s = H.section({ id: 'a', role_hint: null, nodeRole: 'repeater' }, cfg, doc);
  assert.match(s.textContent, /the node role is repeater/);
  assert.strictEqual(H.section({ id: 'a' }, cfg, doc), null, 'a server without #1282');
  assert.strictEqual(H.section({ id: 'a', role_hint: null }, H.resolveConfig({ enabled: false }, null), doc), null, 'the hint is off');
});

// ── Wiring ──
const read = f => fs.readFileSync(__dirname + '/' + f, 'utf8');

test('index.html loads exit-node-hint.js before observers.js and observer-detail.js', () => {
  const html = read('public/index.html');
  const at = html.indexOf('<script src="exit-node-hint.js?v=__BUST__"');
  assert.ok(at > 0, 'script tag with __BUST__');
  assert.ok(at < html.indexOf('<script src="observers.js'), 'before observers.js');
  assert.ok(at < html.indexOf('<script src="observer-detail.js'), 'before observer-detail.js');
});

test('.eslintrc.json registers ExitNodeHint as a readonly global', () => {
  assert.strictEqual(JSON.parse(read('.eslintrc.json')).globals.ExitNodeHint, 'readonly');
});

// #1329 N5: the real roles.js in a browser-shaped sandbox, its
// /api/config/client fetch answered here; then ExitNodeHint.currentConfig()
// in the same window reads what roles.js kept.
function rolesWindow(client) {
  const ctx = {
    window: { addEventListener() {}, dispatchEvent() {} },
    document: {
      readyState: 'loading', head: { appendChild() {} }, addEventListener() {},
      createElement: () => ({ setAttribute() {}, appendChild() {}, style: {} }),
      getElementById: () => null, querySelectorAll: () => [], querySelector: () => null,
    },
    console, Promise, JSON, Math, Date, Object, Array, String, Number, RegExp, Error, Map, Set,
    isNaN, isFinite, parseInt, parseFloat, encodeURIComponent, decodeURIComponent,
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { hash: '' }, addEventListener() {}, dispatchEvent() {}, CustomEvent: class {},
    fetch: url => (String(url).indexOf('/api/config/client') === 0
      ? Promise.resolve({ json: () => Promise.resolve(client) })
      : Promise.reject(new Error('offline'))),
  };
  vm.createContext(ctx);
  for (const f of ['roles.js', 'exit-node-hint.js']) {
    vm.runInContext(read('public/' + f), ctx, { filename: f });
    for (const k of Object.keys(ctx.window)) ctx[k] = ctx.window[k];
  }
  return ctx.window;
}

test('roles.js keeps the served exitNodeHint block; currentConfig() reads it', async () => {
  let w = rolesWindow({ exitNodeHint: Object.assign({}, SERVER, { minSessionReqPerDay: 200, minActiveHours: 22 }) });
  await w.MeshConfigReady;
  assert.strictEqual(w.EXIT_NODE_HINT_CONFIG.minSessionReqPerDay, 200);
  assert.strictEqual(w.ExitNodeHint.currentConfig().minSessionReqPerDay, 200);
  assert.strictEqual(w.ExitNodeHint.currentConfig().minActiveHours, 22);
  w = rolesWindow({});
  await w.MeshConfigReady;
  assert.strictEqual(w.EXIT_NODE_HINT_CONFIG, null, 'a server without #1282');
  assert.strictEqual(w.ExitNodeHint.currentConfig().minSessionReqPerDay, 160, 'the defaults');
});

test('customizer: obsExitNodeHint maps --obs-exitnode-hint, with a label, a description and an Advanced slot', () => {
  const cz = read('public/customize-v2.js');
  assert.ok(/obsExitNodeHint: '--obs-exitnode-hint'/.test(cz), String(/obsExitNodeHint: '--obs-exitnode-hint'/));
  assert.ok(/obsExitNodeHint: 'Exit Node Hint Badge'/.test(cz), String(/obsExitNodeHint: 'Exit Node Hint Badge'/));
  assert.ok(/obsExitNodeHint: '[^']*#1282[^']*'/.test(cz), String(/obsExitNodeHint: '[^']*#1282[^']*'/));
  assert.ok(/var ADVANCED_KEYS = \[[^\]]*'obsExitNodeHint'/.test(cz), String(/var ADVANCED_KEYS = \[[^\]]*'obsExitNodeHint'/));
});

test('style.css defines --obs-exitnode-hint in light and in both dark blocks', () => {
  const css = read('public/style.css');
  const n = (css.match(/--obs-exitnode-hint:\s*#[0-9a-fA-F]{6};/g) || []).length;
  assert.strictEqual(n, 3, 'light :root, the dark @media block and [data-theme="dark"]');
  assert.ok(/\.badge-exitnode-hint\s*\{[^}]*var\(--obs-exitnode-hint\)/.test(css), String(/\.badge-exitnode-hint\s*\{[^}]*var\(--obs-exitnode-hint\)/));
});

test('observers.js and observer-role.js: the hint badge is DOM-built; nobody but ExitNodeHint reads role_hint', () => {
  const src = read('public/observers.js');
  assert.ok(/var H = window\.ExitNodeHint;[\s\S]*?H\.badge\(list\[i\], document\)/.test(src), 'observers.js builds the badge through ExitNodeHint.badge');
  assert.ok(!/role_hint/.test(src), 'observers.js never reads role_hint itself: the helper owns precedence');
  const role = read('public/observer-role.js');
  assert.ok(!/role_hint/.test(role), 'observer-role.js reuses ExitNodeHint.hintShown, no copy of the predicate');
  assert.ok(/H\.hintShown\(o\)/.test(role), 'roleRank goes through ExitNodeHint.hintShown');
});

// ── Owner request on #1329: ?role=exitnode and ?sort=role take the hint ──
// observer-approx.js, exit-node-hint.js, observer-role.js and table-sort.js
// in one context, as in index.html.
function loadList() {
  const ctx = { window: {}, console, URLSearchParams };
  vm.createContext(ctx);
  for (const f of ['observer-approx.js', 'exit-node-hint.js', 'observer-role.js', 'table-sort.js']) {
    vm.runInContext(read('public/' + f), ctx, { filename: f });
  }
  return ctx.window;
}
const LW = loadList();
const OR = LW.ObserverRole;
const L_DEVICE = { id: 'dev', role: 'exitnode', role_source: 'device', role_hint: null };
const L_RULE = { id: 'rule', role: 'exitnode', role_source: 'rule', role_hint: null };
const L_HINT = { id: 'hint', role: null, role_source: null, role_hint: 'exitnode', role_hint_basis: FLAGGED };
const L_HINT2 = { id: 'hint2', role_hint: 'exitnode' }; // role fields absent
const L_BOTH = { id: 'both', role: 'exitnode', role_source: 'rule', role_hint: 'exitnode' };
const L_WITHDRAWN = { id: 'wd', role: null, role_source: 'device', role_hint: 'exitnode' };
const L_PLAIN = { id: 'plain', role: null, role_source: null, role_hint: null };
const L_OLD = { id: 'old' };

test('roleRank: 2 defined, 1 measured (the hint), 0 for the rest', () => {
  assert.strictEqual(typeof OR.roleRank, 'function', 'ObserverRole.roleRank');
  assert.deepStrictEqual([L_DEVICE, L_RULE, L_BOTH, L_HINT, L_HINT2, L_WITHDRAWN, L_PLAIN, L_OLD, null].map(OR.roleRank),
    [2, 2, 2, 1, 1, 0, 0, 0, 0]);
});

test('rolePass with hints: ?role=exitnode keeps defined and measured exits, in list order', () => {
  const list = [L_PLAIN, L_HINT, L_DEVICE, L_WITHDRAWN, L_HINT2, L_RULE, L_OLD];
  const on = OR.rolePass(list, 'exitnode');
  assert.deepStrictEqual(Array.from(on.rows, o => o.id), ['hint', 'dev', 'hint2', 'rule']);
  assert.deepStrictEqual(Object.assign({}, on.counts), { exitnode: 4, defined: 2, measured: 2 });
  const off = OR.rolePass(list, null);
  assert.strictEqual(off.rows, list, 'no filter: the same array, no copy');
  assert.deepStrictEqual(Object.assign({}, off.counts), { exitnode: 4, defined: 2, measured: 2 });
});

test('rolePass: role and hint together count once, as defined', () => {
  const on = OR.rolePass([L_BOTH, L_HINT], 'exitnode');
  assert.deepStrictEqual(Array.from(on.rows, o => o.id), ['both', 'hint']);
  assert.deepStrictEqual(Object.assign({}, on.counts), { exitnode: 2, defined: 1, measured: 1 });
});

test('rolePass: a withdrawn device role with a hint is neither filtered in nor counted', () => {
  const on = OR.rolePass([L_WITHDRAWN, L_PLAIN], 'exitnode');
  assert.strictEqual(on.rows.length, 0);
  assert.deepStrictEqual(Object.assign({}, on.counts), { exitnode: 0, defined: 0, measured: 0 });
  assert.strictEqual(OR.matchesRole(L_WITHDRAWN, 'exitnode'), false);
  assert.strictEqual(OR.matchesRole(L_HINT, 'exitnode'), true);
  assert.strictEqual(OR.matchesRole(L_HINT, 'gateway'), false, 'only the exitnode filter takes the hint');
});

test('rolePass and matchesRole share one predicate (PR #1329 review N1)', () => {
  const list = [L_DEVICE, L_RULE, L_HINT, L_HINT2, L_BOTH, L_WITHDRAWN, L_PLAIN, L_OLD];
  const want = list.filter(o => OR.matchesRole(o, 'exitnode')).map(o => o.id);
  assert.deepStrictEqual(Array.from(OR.rolePass(list, 'exitnode').rows, o => o.id), want);
  assert.deepStrictEqual(want, ['dev', 'rule', 'hint', 'hint2', 'both']);
  const src = read('public/observer-role.js');
  const body = src.slice(src.indexOf('function rolePass('), src.indexOf('function badge('));
  assert.ok(/rankMatches\(r, filter\)/.test(body), 'rolePass filters through rankMatches, the rule matchesRole uses');
  assert.ok(/return !filter \|\| rankMatches\(roleRank\(o\), filter\);/.test(src), 'matchesRole delegates to rankMatches');
});

test('summaryHtml: the count shows the split once there are measured exits', () => {
  const html = OR.summaryHtml({ exitnode: 6, defined: 2, measured: 4, filter: null }).replace(/<svg[\s\S]*?<\/svg>/, '');
  assert.ok(/>\s*6 exit nodes \(2 defined, 4 measured\)<\/a>/.test(html), html);
  assert.ok(/href="#\/observers\?role=exitnode"/.test(html), 'the deep link stays ?role=exitnode');
  const one = OR.summaryHtml({ exitnode: 1, defined: 0, measured: 1, filter: null }).replace(/<svg[\s\S]*?<\/svg>/, '');
  assert.ok(/>\s*1 exit node \(0 defined, 1 measured\)<\/a>/.test(one), one);
  const defOnly = OR.summaryHtml({ exitnode: 2, defined: 2, measured: 0, filter: null });
  assert.ok(/2 exit nodes<\/a>/.test(defOnly), 'no split without measured exits: ' + defOnly);
});

test('sort by role: defined, then measured, then the rest; list order inside each group', () => {
  // The list arrives in the API order (last_seen DESC, the default sort).
  // TableSort sorts the cells' data-value (roleRank) with its numeric
  // comparator, descending for a numeric ?sort=role without ?dir=.
  const list = [L_PLAIN, L_HINT, L_DEVICE, L_OLD, L_WITHDRAWN, L_HINT2, L_RULE];
  const cmp = LW.TableSort.comparators.numeric;
  const sorted = list.map(o => ({ o, v: String(OR.roleRank(o)) })).sort((a, b) => -1 * cmp(a.v, b.v)).map(x => x.o.id);
  assert.deepStrictEqual(sorted, ['dev', 'rule', 'hint', 'hint2', 'plain', 'old', 'wd']);
});

test('rankCell: "Defined", "Measured" or a muted dash, constants only', () => {
  assert.ok(/>Defined</.test(OR.rankCell(2)) && />Measured</.test(OR.rankCell(1)), OR.rankCell(2) + OR.rankCell(1));
  assert.ok(/title="Defined: [^"<>]+"/.test(OR.rankCell(2)) && /title="Measured: [^"<>]+"/.test(OR.rankCell(1)), 'the full word in a title');
  assert.ok(/text-muted/.test(OR.rankCell(0)) && /text-muted/.test(OR.rankCell(undefined)));
  assert.ok(/text-muted/.test(OR.rankCell('constructor')) && /text-muted/.test(OR.rankCell(3)), 'no other rank prints anything');
});

test('observers.js: an "Exit node" column sorted by ?sort=role, its cells carry roleRank', () => {
  const src = read('public/observers.js');
  assert.ok(/<th scope="col" data-priority="3" data-sort-key="role" data-type="numeric"[^>]*>Exit node<\/th>/.test(src), 'role <th>, priority 3: visible above 1024 px, so at 1280x800 (PR #1329 review N2)');
  assert.ok(/const _roleRank = R \? R\.roleRank\(o\) : 0;/.test(src));
  assert.ok(/<td data-testid="obs-cell-role" data-value="\$\{_roleRank\}">\$\{R \? R\.rankCell\(_roleRank\) : ''\}<\/td>/.test(src));
  assert.ok(/defined: roleCounts\.defined, measured: roleCounts\.measured/.test(src), 'the summary gets the split');
});

test('observer-detail.js: ?section=exit-hint targets the section heading', () => {
  const src = read('public/observer-detail.js');
  assert.ok(/SECTION_IDS\['exit-hint'\] = 'obsExitHintHeading'/.test(src), String(/SECTION_IDS\['exit-hint'\] = 'obsExitHintHeading'/));
  assert.ok(/var H = window\.ExitNodeHint;[\s\S]*?H\.section\(obs, H\.currentConfig\(\), document\)/.test(src), 'observer-detail.js builds the section through ExitNodeHint.section');
});

// M2: run the real customizer pipeline against the server's client config.
// Theme defaults are a separate response and contain no exitNodeHint.
function customize(config = SERVER, saved) {
  let requests = 0;
  const c = require('./tests/customizer-sandbox').loadCustomizer({
    scripts: ['exit-node-hint.js', 'observer-role.js'], server: {},
    setup(ctx) {
      ctx.window.EXIT_NODE_HINT_CONFIG = config;
      ctx.api = ctx.window.api = ctx.fetch = ctx.window.fetch = () => { requests++; };
      if (saved) ctx.localStorage.setItem('cs-theme-overrides', JSON.stringify(saved));
    },
  });
  return { ...c, w: c.ctx.window, requests: () => requests };
}

test('M2: local changes re-flag loaded measurements and reset to the operator value without a fetch', () => {
  const block = Object.freeze({ ...SERVER, windowDays: 4, minSessionReqPerDay: 200 });
  const { api, w, requests } = customize(block);
  const poller = Object.freeze({ role_hint: null, role_hint_basis: { ...FLAGGED, sessionReqPerDay: 160, flagged: false } });
  const list = [poller, L_HINT, L_RULE, L_WITHDRAWN, L_PLAIN, L_OLD];
  const measured = () => w.ObserverRole.rolePass(list, null).counts.measured;
  assert.strictEqual(measured(), 1);
  api.setOverride('exitNodeHint', 'minSessionReqPerDay', 160);
  assert.strictEqual(w.ExitNodeHint.currentConfig().minSessionReqPerDay, 160);
  assert.strictEqual(w.ExitNodeHint.currentConfig().windowDays, 4);
  const decimal = w.ExitNodeHint.resolveConfig(block, { minSessionReqPerDay: 160.05 });
  assert.strictEqual(w.ExitNodeHint.rows(FLAGGED, decimal).rows[1].threshold, '≥ 160.05');
  assert.strictEqual(measured(), 2);
  assert.ok(w.ExitNodeHint.badge(poller, doc));
  assert.ok(w.ExitNodeHint.slideOverDetail(poller, doc));
  assert.strictEqual(w.ExitNodeHint.hintShown({ ...poller, role_hint_basis: { ...FLAGGED, suppressedBy: 'rule' } }), false);
  assert.strictEqual(w.ExitNodeHint.hintShown({ ...poller, role_hint_basis: { ...FLAGGED, nodeRole: 'room' } }), false);
  api.setOverride('exitNodeHint', 'minSessionReqPerDay', 255);
  assert.strictEqual(measured(), 0, 'a stricter override hides a server hint');
  api.setOverride('exitNodeHint', 'minSessionReqPerDay', null);
  assert.strictEqual(measured(), 2);
  api.clearOverride('exitNodeHint', 'minSessionReqPerDay');
  assert.strictEqual(measured(), 1);
  assert.strictEqual(w.ExitNodeHint.currentConfig().minSessionReqPerDay, 200);
  assert.strictEqual(api.readOverrides().exitNodeHint, undefined);
  assert.strictEqual(poller.role_hint, null);
  assert.strictEqual(requests(), 0);
});

test('M2: five nullable limits round-trip, 0 stays enabled, and a pre-M2 file restores server defaults', () => {
  const old = { distanceUnit: 'mi' };
  const saved = { ...old, exitNodeHint: { minLoginsHeardByOthers: null, minSessionReqPerDay: 0,
    minActiveHours: 24, minAnonReqPerDay: 1.5, maxMedianAnonGapSec: 0 } };
  const { api, w } = customize();
  assert.strictEqual(api.validateShape(saved).valid, true);
  api.writeOverrides(saved);
  const exported = JSON.parse(JSON.stringify(api.readOverrides()));
  assert.deepStrictEqual(exported, saved);
  const reload = customize(SERVER, exported);
  const hint = reload.w.ExitNodeHint;
  assert.deepStrictEqual(JSON.parse(JSON.stringify(hint.currentConfig())), { ...SERVER, ...saved.exitNodeHint });
  assert.strictEqual(hint.hintShown(L_HINT), false, 'a maximum gap of zero is a check');
  reload.api.setOverride('exitNodeHint', 'maxMedianAnonGapSec', null);
  assert.strictEqual(hint.hintShown(L_HINT), true);
  assert.ok(!('maxMedianAnonGapSec' in reload.api.readOverrides().exitNodeHint), 'returning to off drops a redundant override');
  assert.strictEqual(api.validateShape(old).valid, true);
  api.writeOverrides(old);
  api.init({});
  assert.deepStrictEqual(JSON.parse(JSON.stringify(w.ExitNodeHint.currentConfig())), SERVER);
});

test('M2: malformed or server-only members cannot change the effective rule, even from storage', () => {
  const bad = { enabled: true, roles: ['room'], windowDays: 1, minLoginsHeardByOthers: 0.1,
    minSessionReqPerDay: -1, minActiveHours: 25, maxMedianAnonGapSec: false, minAnonReqPerDay: '' };
  const disabled = { ...SERVER, enabled: false };
  const { api, w } = customize(disabled, { exitNodeHint: { ...bad, minActiveHours: 0 } });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(w.ExitNodeHint.currentConfig())), { ...disabled, minActiveHours: 0 });
  assert.strictEqual(w.ExitNodeHint.hintShown(L_HINT), false);
  assert.strictEqual(w.ExitNodeHint.section(L_HINT, w.ExitNodeHint.currentConfig(), doc), null);
  for (const [k, v] of Object.entries(bad)) {
    assert.strictEqual(api.validateShape({ exitNodeHint: { [k]: v } }).valid, false, k);
  }
  for (const v of [null, [], 0]) assert.strictEqual(api.validateShape({ exitNodeHint: v }).valid, false);
  api.writeOverrides({ exitNodeHint: { ...bad, minActiveHours: 0 } });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(api.readOverrides())), { exitNodeHint: { minActiveHours: 0 } });
});

test('M2: a missed client config must not erase saved choices equal to the built-ins', () => {
  const saved = { exitNodeHint: { minSessionReqPerDay: 160, maxMedianAnonGapSec: null } };
  const server = { ...SERVER, minSessionReqPerDay: 200, maxMedianAnonGapSec: 300 };
  let overrides = saved;
  for (const config of [server, null, server]) {
    const { api } = customize(config, overrides);
    overrides = JSON.parse(JSON.stringify(api.readOverrides()));
    assert.deepStrictEqual(overrides, saved);
  }
  assert.strictEqual(customize(SERVER, saved).api.readOverrides().exitNodeHint, undefined);
});

test('M2: show the exact median when a half-second determines the outcome', () => {
  for (const [maxMedianAnonGapSec, state] of [[10.5, 'pass'], [10.49, 'fail']]) {
    const cfg = H.resolveConfig(SERVER, { maxMedianAnonGapSec });
    const row = H.rows({ ...FLAGGED, medianAnonGapSec: 10.5 }, cfg).rows[4];
    assert.deepStrictEqual([row.value, row.threshold, row.state], ['10.5 s', '≤ ' + maxMedianAnonGapSec + ' s', state]);
  }
});

test('M2: accept decimal commas, keep empty separate from Off and apply the server bounds', () => {
  const rate = H.CHECKS.find(c => c.cfg === 'minSessionReqPerDay');
  const hours = H.CHECKS.find(c => c.cfg === 'minActiveHours');
  assert.equal(H.threshold('', rate), undefined);
  assert.equal(H.threshold('  ', hours), undefined);
  assert.equal(H.threshold(null, rate), null);
  assert.equal(H.threshold('0', rate), 0);
  assert.equal(H.threshold('10,5', rate), 10.5);
  assert.equal(H.threshold(' 150.5 ', rate), 150.5);
  assert.equal(H.threshold('24', hours), 24);
  for (const n of ['25', '2,5', '-1', '3.2']) assert.equal(H.threshold(n, hours), undefined);
  for (const n of ['1,5,0', '1.2,3', '10x', '0x10', '1e12', '1 234', '15,']) {
    assert.equal(H.threshold(n, rate), undefined, n);
  }
  for (const check of H.CHECKS.filter(c => c !== hours)) {
    assert.equal(H.threshold(2147483647, check), 2147483647);
    assert.equal(H.threshold(2147483648, check), undefined);
    assert.equal(customize().api.validateShape({ exitNodeHint: { [check.cfg]: 1e12 } }).valid, false);
  }
});

test('M2: missing operator settings preserve saved limits but use the server verdict', () => {
  const saved = { exitNodeHint: { minSessionReqPerDay: 140 } };
  const basis = { ...FLAGGED, activeHours: 12, sessionReqPerDay: 145 };
  const first = { role_hint: 'exitnode', role_hint_basis: { ...basis, sessionReqPerDay: 200 } };
  const second = { role_hint: null, role_hint_basis: basis };
  for (const config of [{ ...SERVER, minActiveHours: 12 }, null]) {
    const { w, api } = customize(config, saved);
    const h = w.ExitNodeHint;
    assert.equal(h.hintShown(first), true);
    assert.equal(h.hintShown(second), !!config);
    assert.equal(h.localLimitsActive(), !!config);
    assert.equal(api.readOverrides().exitNodeHint.minSessionReqPerDay, 140);
    const card = h.section(first, h.currentConfig(), doc);
    assert.match(card.textContent, config ? /limits set in this browser/i : /server.*exit.node/i);
    assert.equal(all(card, e => e.tagName === 'TABLE').length, config ? 1 : 0);
  }
  assert.equal(customize().w.ExitNodeHint.localLimitsActive(), false);
  assert.equal(customize({ ...SERVER, enabled: false }, saved).w.ExitNodeHint.localLimitsActive(), false);
});

test('M2: Reset All also cancels a pending local edit', () => {
  const { api, ctx, w } = customize();
  let fire;
  ctx.setTimeout = fn => { fire = fn; };
  api.setOverride('exitNodeHint', 'minSessionReqPerDay', 100);
  api.resetAll();
  fire();
  assert.strictEqual(api.readOverrides().exitNodeHint, undefined);
  assert.strictEqual(w.ExitNodeHint.currentConfig().minSessionReqPerDay, 160);
});

// #1459 point 1: a pasted 1,000 or 1.000 was saved as 1 without a message.
test('#1459: refuse a dot or comma before exactly three digits, keep 10,5 and the other decimals', () => {
  const rate = H.CHECKS.find(c => c.cfg === 'minSessionReqPerDay');
  const logins = H.CHECKS.find(c => c.cfg === 'minLoginsHeardByOthers');
  const hours = H.CHECKS.find(c => c.cfg === 'minActiveHours');
  assert.ok(logins.whole && !rate.whole, 'one whole and one decimal field');
  for (const check of [rate, logins, hours]) {
    for (const n of ['1,000', '1.000', ' 1,000 ', '10,000', '999.000', '2.500']) {
      assert.equal(H.threshold(n, check), undefined, check.cfg + ' ' + n);
    }
  }
  for (const [n, v] of [['10,5', 10.5], ['1,50', 1.5], ['1.0000', 1], ['150,5', 150.5], ['.5', 0.5], ['1000', 1000],
    ['0,125', 0.125], ['0.000', 0]]) {
    assert.equal(H.threshold(n, rate), v, n);
  }
  assert.equal(H.threshold('1000', logins), 1000);
  assert.equal(H.threshold(1.5, rate), 1.5, 'a stored number is not text');
  assert.equal(Object.keys(H.cleanOverrides({ minSessionReqPerDay: '1,000' })).length, 0, 'an imported string obeys the same rule');
});

test('#1459: the messages name the separator and drop the 2147483647 bound', () => {
  const rate = H.CHECKS.find(c => c.cfg === 'minSessionReqPerDay');
  const logins = H.CHECKS.find(c => c.cfg === 'minLoginsHeardByOthers');
  const hours = H.CHECKS.find(c => c.cfg === 'minActiveHours');
  assert.equal(H.thresholdError('1,000', logins), 'Type the number without a thousands separator, for example 1000.');
  assert.equal(H.thresholdError('1.000', rate),
    'Type the number without a thousands separator, for example 1000. For a decimal, use one or two digits after the comma or dot.');
  assert.equal(H.thresholdError('2.5', logins), 'Enter a whole number, 0 or more.');
  assert.equal(H.thresholdError('-1', rate), 'Enter a number, 0 or more.');
  assert.equal(H.thresholdError('2147483648', logins), 'Enter a whole number, 0 or more.');
  assert.equal(H.thresholdError('25', hours), 'Enter a whole number from 0 to 24.');
  assert.equal(H.thresholdError('1,000', hours), 'Enter a whole number from 0 to 24.', '1000 is no example for hours');
  for (const [n, check] of [['10,5', rate], ['0', logins], ['24', hours]]) assert.equal(H.thresholdError(n, check), '', n);
  const src = fs.readFileSync(__dirname + '/public/customize-v2.js', 'utf8');
  assert.ok(!src.includes('2147483647.'), 'no bound in the customizer message');
  assert.match(src, /error\.textContent = H\.thresholdError\(input\.value, check\);/);
});

// #1459 point 2: the phone row panel covers the list header and its note.
test('#1459: the slide-over hint row says when limits set in this browser are in use', () => {
  const obs = { role_hint: null, role_hint_basis: { ...FLAGGED, sessionReqPerDay: 150, flagged: false } };
  const flagged = { role_hint: 'exitnode', role_hint_basis: FLAGGED };
  const note = d => all(d, e => e.getAttribute('data-testid') === 'obs-local-limits');
  let h = customize(SERVER, { exitNodeHint: { minSessionReqPerDay: 140 } }).w.ExitNodeHint;
  let d = h.slideOverDetail(obs, doc);
  assert.ok(d, 'flagged by the local 140/day');
  assert.equal(note(d).length, 1);
  assert.equal(note(d)[0].textContent, 'Exit-node limits set in this browser');
  h = customize(SERVER).w.ExitNodeHint;
  assert.equal(note(h.slideOverDetail(flagged, doc)).length, 0, 'no note without a saved choice');
  h = customize(null, { exitNodeHint: { minSessionReqPerDay: 140 } }).w.ExitNodeHint;
  assert.equal(note(h.slideOverDetail(flagged, doc)).length, 0, 'no note while the server verdict is used');
});

Promise.all(pending).then(() => {
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed) process.exit(1);
});
