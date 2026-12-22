/**
 * Docs check (#1247): the owner guide's "Exit node" section and the
 * configuration guide's "Exit nodes" section quote the defaults the code
 * runs with.
 *
 * The defaults are read from the server code (exit_node_hint.go,
 * observer_role.go), config.example.json and the browser's fallback
 * (public/exit-node-hint.js DEFAULTS); the three must agree, and both guides
 * must quote them. A changed default makes this test red until the guides
 * follow. The UI labels the owner guide quotes must exist in public/, and
 * the links of both guides must resolve. The owner guide's two deep links
 * (#/observers?role=exitnode, #/observers?sort=role) and the two status
 * values it tells an owner to send ("role": "" and "role": "exitnode") are
 * pinned as exact strings, and the links are checked against public/.
 *
 * What this test does NOT guard: the behaviour prose. The order of the
 * sources (device, then rule, then hint), what a missing or null `role`
 * does, and when the hint applies are checked by hand against the code
 * (cmd/ingestor/main.go extractObserverMeta, cmd/server/observer_role.go,
 * cmd/server/exit_node_hint.go); a sentence that gets them wrong stays green
 * here.
 *
 * Usage: node test-issue-1247-exit-node-docs.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { brokenLinks } = require('./test-docs-links');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}
const read = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');
const OWNER = 'docs/user-guide/owner-guide.md';
const CONFIG = 'docs/user-guide/configuration.md';

// match returns group 1 of re in the file f, or fails.
function match(f, re) {
  const m = re.exec(read(f));
  assert.ok(m, f + ' has no ' + re);
  return m[1];
}

// section returns the "## <title>" section of the file f, up to the next
// "## " heading.
function section(f, title) {
  const md = read(f);
  const at = md.indexOf('\n## ' + title + '\n');
  assert.ok(at >= 0, f + ' has no "## ' + title + '" section');
  const rest = md.slice(at + 1);
  const next = rest.indexOf('\n## ', 1);
  return next < 0 ? rest : rest.slice(0, next);
}

// The defaults as the server runs them.
const hintGo = 'cmd/server/exit_node_hint.go';
const goDefaults = {
  prefix: match('cmd/server/observer_role.go',
    /var defaultObserverRoleRules = \[\]ObserverRoleRule\{\s*\{FirmwarePrefix: "([^"]+)", Role: ObserverRoleExitNode\},\s*\}/),
  windowDays: Number(match(hintGo, /\bexitHintDefaultWindowDays\s*= (\d+)/)),
  maxWindowDays: Number(match(hintGo, /\bexitHintMaxWindowDays\s*= (\d+)/)),
  minLoginsHeardByOthers: Number(match(hintGo, /\bexitHintDefaultMinLogins\s*= (\d+)/)),
  minSessionReqPerDay: Number(match(hintGo, /\bexitHintDefaultMinSessionReqPerDay\s*= (\d+)/)),
  minActiveHours: Number(match(hintGo, /\bexitHintDefaultMinActiveHours\s*= (\d+)/)),
  roles: JSON.parse('[' + match(hintGo, /func defaultExitNodeHintConfig\(\)[\s\S]*?Roles:\s*\[\]string\{([^}]*)\}/) + ']'),
  enabled: match(hintGo, /func defaultExitNodeHintConfig\(\)[\s\S]*?Enabled:\s*(true|false),/) === 'true',
};
// The two optional conditions have no default constant: they stay nil (off).
const hintBody = match(hintGo, /(func defaultExitNodeHintConfig\(\)[\s\S]*?\n\})/);

// The browser's fallback, from the real module.
const sandbox = { window: {} };
vm.runInNewContext(read('public/exit-node-hint.js'), sandbox);
const jsDefaults = sandbox.window.ExitNodeHint.DEFAULTS;

const example = JSON.parse(read('config.example.json'));

console.log('\n📄 #1247 — the Exit node guides quote the code\'s defaults\n');

test('the server defaults were read (' + JSON.stringify(goDefaults) + ')', () => {
  ['windowDays', 'maxWindowDays', 'minLoginsHeardByOthers', 'minSessionReqPerDay', 'minActiveHours'].forEach((k) =>
    assert.ok(Number.isFinite(goDefaults[k]) && goDefaults[k] > 0, k + ' = ' + goDefaults[k]));
  assert.ok(goDefaults.roles.length > 0, 'no default roles');
  assert.ok(!/MinAnonReqPerDay|MaxMedianAnonGapSec/.test(hintBody), 'an optional condition now has a default; quote it in the guides');
});

test('config.example.json and public/exit-node-hint.js carry the server defaults', () => {
  assert.deepStrictEqual(example.observerRoleRules, [{ firmwarePrefix: goDefaults.prefix, role: 'exitnode' }]);
  const want = {
    enabled: goDefaults.enabled,
    windowDays: goDefaults.windowDays,
    roles: goDefaults.roles,
    minLoginsHeardByOthers: goDefaults.minLoginsHeardByOthers,
    minSessionReqPerDay: goDefaults.minSessionReqPerDay,
    minActiveHours: goDefaults.minActiveHours,
    minAnonReqPerDay: null,
    maxMedianAnonGapSec: null,
  };
  const ex = Object.assign({}, example.exitNodeHint);
  delete ex._comment;
  assert.deepStrictEqual(ex, want, 'config.example.json exitNodeHint');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(jsDefaults)), want, 'exit-node-hint.js DEFAULTS');
});

test('the owner guide quotes the defaults', () => {
  const s = section(OWNER, 'Exit node');
  [
    '`' + goDefaults.prefix + '` by default',
    'over the last ' + goDefaults.windowDays + ' days (the default window)',
    'at least ' + goDefaults.minLoginsHeardByOthers + ' login: another observer heard',
    'at least ' + goDefaults.minSessionReqPerDay + ' requests a day to the nodes it logged in to',
    'at least ' + goDefaults.minActiveHours + ' of the 24 hours of the day',
  ].forEach((k) => assert.ok(s.includes(k), 'missing ' + JSON.stringify(k)));
  // The guide names one role; it must be the default one.
  assert.deepStrictEqual(goDefaults.roles, ['companion'], 'the default roles changed; update "own node is a companion"');
  assert.ok(s.includes("the observer's own node is a companion"), 'missing the node role condition');
  assert.ok(s.includes('Customize → Display → Exit-node hint'), 'missing browser limit controls');
  assert.match(s, /limits set in this browser/i, 'explain the local limits notice');
});

test('the configuration guide quotes the defaults, in its JSON and its table', () => {
  const s = section(CONFIG, 'Exit nodes');
  const json = /```json\n([\s\S]*?)\n```/.exec(s);
  assert.ok(json, 'no JSON block');
  const cfg = JSON.parse('{' + json[1] + '}');
  assert.deepStrictEqual(cfg.observerRoleRules, example.observerRoleRules, 'observerRoleRules');
  const ex = Object.assign({}, example.exitNodeHint);
  delete ex._comment;
  assert.deepStrictEqual(cfg.exitNodeHint, ex, 'exitNodeHint');
  Object.keys(ex).forEach((k) => {
    const row = '| `' + k + '` | `' + JSON.stringify(ex[k]) + '` |';
    assert.ok(s.includes(row), 'no table row ' + JSON.stringify(row));
  });
  assert.ok(s.includes('Days of traffic counted, 1–' + goDefaults.maxWindowDays), 'windowDays range');
});

test('the owner guide pins the deep links and the role values an owner sends', () => {
  const s = section(OWNER, 'Exit node');
  [
    '`#/observers?role=exitnode`',
    '`#/observers?sort=role`',
    'send `"role": ""`',
    'send `"role": "exitnode"`',
  ].forEach((k) => assert.ok(s.includes(k), 'missing ' + JSON.stringify(k)));
  // The links lead where the UI puts them.
  assert.ok(read('public/observer-role.js').includes('href="#/observers?role=exitnode"'), 'public/observer-role.js has no ?role=exitnode link');
  assert.ok(read('public/observers.js').includes('data-sort-key="role"'), 'public/observers.js has no role sort key');
});

test('the UI labels the owner guide quotes exist in public/', () => {
  const role = read('public/observer-role.js');
  const hint = read('public/exit-node-hint.js');
  [
    [role, "exitnode: 'Exit node'"],
    [role, "device: 'reported by the device'"],
    [role, "rule: 'by firmware rule'"],
    [role, "'<div class=\"stat-label\">Type</div>'"],
    [role, "['', 'Measured', 'Defined']"],
    [role, "' exit node' + (n === 1 ? '' : 's')"],
    [hint, "var LIST_LABEL = '≈ Exit node';"],
    [hint, "'Exit-node hint'"],
    [hint, "'Measured exit traffic'"],
    [read('public/observers.js'), "insertRow(dl, 'Role', dd, at);"],
    [read('public/observer-detail.js'), "SECTION_IDS['exit-hint'] = 'obsExitHintHeading';"],
  ].forEach(([src, k]) => assert.ok(src.includes(k), 'public/ no longer has ' + k));
});

test('every relative link in both guides resolves', () => {
  const bad = brokenLinks(OWNER, read(OWNER)).concat(brokenLinks(CONFIG, read(CONFIG)));
  assert.ok(!bad.length, bad.join('; '));
});

test('test-all.sh runs this test', () => {
  assert.ok(/^run test-issue-1247-exit-node-docs\.js$/m.test(read('test-all.sh')), 'not in test-all.sh');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
process.exit(failed ? 1 : 0);
