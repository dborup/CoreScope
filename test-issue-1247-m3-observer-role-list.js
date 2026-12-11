/* #1247 M3 — the Exit node badge and the ?role=exitnode filter on the
 * Observers list (public/observer-role.js, wired in public/observers.js).
 * Loads the production modules into a vm context:
 *   ObserverRole.matchesRole(o, filter)     -> the filter predicate
 *   ObserverRole.parseRoleFilter(hash)      -> 'exitnode' | null
 *   ObserverRole.withRoleFilter(hash, r)    -> hash with ?role= set/removed
 *   ObserverRole.rolePass(list, filter)     -> { rows, counts: { exitnode } }
 *   ObserverRole.badge(o)                   -> badge HTML (constants only) or ""
 *   ObserverRole.summaryHtml({exitnode, filter}) -> the summary link + Clear chip
 *   ObserverRole.syncBadgeText(el)          -> the badge text through MCContrast
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

function load(extra) {
  const ctx = Object.assign({ window: {}, console, URLSearchParams }, extra || {});
  vm.createContext(ctx);
  // observer-approx.js (ObserverPosition) owns withHashParams, as in index.html.
  vm.runInContext(fs.readFileSync(__dirname + '/public/observer-approx.js', 'utf8'), ctx, { filename: 'observer-approx.js' });
  vm.runInContext(fs.readFileSync(__dirname + '/public/observer-role.js', 'utf8'), ctx, { filename: 'observer-role.js' });
  return ctx.window.ObserverRole;
}
const R = load();

const DEVICE = { id: 'a', role: 'exitnode', role_source: 'device' };
const RULE = { id: 'b', role: 'exitnode', role_source: 'rule' };
const WITHDRAWN = { id: 'c', role: null, role_source: 'device' };
const PLAIN = { id: 'd', role: null, role_source: null };
const UNKNOWN = { id: 'e', role: 'gateway', role_source: 'device' };
const OLD = { id: 'f' }; // a server without the M1 fields

console.log('\n=== #1247 M3 observer role: list badge and filter ===');

test('the filter predicate: only role "exitnode" passes the exitnode filter', () => {
  assert.strictEqual(R.matchesRole(DEVICE, 'exitnode'), true);
  assert.strictEqual(R.matchesRole(RULE, 'exitnode'), true);
  for (const o of [WITHDRAWN, PLAIN, UNKNOWN, OLD, { role: 'EXITNODE' }, { role: ' exitnode' }, null, undefined]) {
    assert.strictEqual(R.matchesRole(o, 'exitnode'), false, JSON.stringify(o));
  }
});

test('the filter predicate: no filter passes every observer', () => {
  for (const o of [DEVICE, WITHDRAWN, PLAIN, UNKNOWN, OLD]) assert.strictEqual(R.matchesRole(o, null), true);
});

test('parseRoleFilter: ?role=exitnode, case-insensitive; anything else is no filter', () => {
  assert.strictEqual(R.parseRoleFilter('#/observers?role=exitnode'), 'exitnode');
  assert.strictEqual(R.parseRoleFilter('#/observers?role=ExitNode'), 'exitnode');
  assert.strictEqual(R.parseRoleFilter('#/observers?position=none&role=exitnode&sort=name'), 'exitnode');
  for (const h of ['#/observers', '#/observers?role=', '#/observers?role=gateway', '#/observers?role=toString',
    '#/observers?role=__proto__', '#/observers?rolex=exitnode', '', null, undefined]) {
    assert.strictEqual(R.parseRoleFilter(h), null, String(h));
  }
});

test('withRoleFilter: sets and removes ?role=, keeps the other params in order', () => {
  assert.strictEqual(R.withRoleFilter('#/observers', 'exitnode'), '#/observers?role=exitnode');
  assert.strictEqual(R.withRoleFilter('#/observers?position=none&sort=name', 'exitnode'), '#/observers?position=none&sort=name&role=exitnode');
  assert.strictEqual(R.withRoleFilter('#/observers?position=none&role=exitnode', null), '#/observers?position=none');
  assert.strictEqual(R.withRoleFilter('#/observers?role=exitnode', 'gateway'), '#/observers', 'an unknown role clears');
});

test('rolePass: the rows pass the filter; the exit node count ignores the filter', () => {
  const list = [DEVICE, WITHDRAWN, RULE, PLAIN, UNKNOWN, OLD];
  const on = R.rolePass(list, 'exitnode');
  assert.deepStrictEqual(Array.from(on.rows, o => o.id), ['a', 'b']);
  assert.strictEqual(on.counts.exitnode, 2);
  const off = R.rolePass(list, null);
  assert.strictEqual(off.rows, list, 'no filter: the same array, no copy');
  assert.strictEqual(off.counts.exitnode, 2);
  assert.strictEqual(R.rolePass(null, 'exitnode').rows.length, 0);
});

test('badge: "Exit node" on exit nodes only, from constants', () => {
  for (const o of [DEVICE, RULE]) {
    const html = R.badge(Object.assign({ name: '<img src=x onerror=alert(1)>' }, o));
    assert.ok(/<span class="badge-exitnode"[^>]*data-observer-role="exitnode"[^>]*>Exit node<\/span>/.test(html), html);
    assert.ok(!/img|alert/.test(html), 'nothing from the observer echoed: ' + html);
  }
  assert.ok(/reported by the device/.test(R.badge(DEVICE)), 'the title names the source');
  assert.ok(/by firmware rule/.test(R.badge(RULE)), 'the title names the source');
  for (const o of [WITHDRAWN, PLAIN, UNKNOWN, OLD, { role: '<b>x</b>' }, null]) {
    assert.strictEqual(R.badge(o), '', JSON.stringify(o));
  }
});

test('summaryHtml: nothing while there are no exit nodes and no filter', () => {
  assert.strictEqual(R.summaryHtml(null), '');
  assert.strictEqual(R.summaryHtml({ exitnode: 0, filter: null }), '');
});

test('summaryHtml: a link to the deep link with the count; no Clear chip without the filter', () => {
  const one = R.summaryHtml({ exitnode: 1, filter: null });
  assert.ok(/<a class="obs-stat obs-role-stat" href="#\/observers\?role=exitnode" data-action="obs-role-filter"/.test(one), one);
  assert.ok(/>\s*1 exit node<\/a>/.test(one.replace(/<svg[\s\S]*?<\/svg>/, '')), one);
  assert.ok(/2 exit nodes/.test(R.summaryHtml({ exitnode: 2, filter: null })));
  assert.ok(!/obs-role-clear/.test(one), one);
});

test('summaryHtml: the Clear chip while the filter is on, also with 0 exit nodes', () => {
  const html = R.summaryHtml({ exitnode: 0, filter: 'exitnode' });
  assert.ok(/<button type="button" class="obs-position-chip obs-role-chip" data-action="obs-role-clear" data-testid="obs-role-clear"/.test(html), html);
  assert.ok(/Exit node[\s\S]*Clear<\/button>/.test(html), html);
  assert.ok(/aria-label="Type: Exit node — clear the filter"/.test(html), html);
  assert.strictEqual(R.summaryHtml({ exitnode: 0, filter: 'gateway' }), '', 'an unknown filter shows nothing');
});

function fakeEl(bg) {
  const props = {};
  return {
    props,
    style: { setProperty: (k, v) => { props[k] = v; }, removeProperty: k => { delete props[k]; } },
    _bg: bg,
  };
}
function gcs(el) { return { getPropertyValue: n => (n === '--obs-exitnode' ? ' ' + el._bg + ' ' : '') }; }

test('syncBadgeText: the text colour comes from MCContrast.readableTextOn(the badge colour)', () => {
  const calls = [];
  const MC = { readableTextOn: (bg, fb) => { calls.push([bg, fb]); return bg === '#fde047' ? '#000000' : '#ffffff'; } };
  const R2 = load({ getComputedStyle: gcs });
  R2._setContrast(MC);
  const el = fakeEl('#fde047');
  assert.strictEqual(R2.syncBadgeText(el), '#000000');
  assert.strictEqual(el.props['--obs-exitnode-text'], '#000000');
  assert.deepStrictEqual(calls[0], ['#fde047', null], 'the trimmed computed colour, no fallback');
  el._bg = '#0e7490';
  assert.strictEqual(R2.syncBadgeText(el), '#ffffff');
  assert.strictEqual(el.props['--obs-exitnode-text'], '#ffffff');
});

test('syncBadgeText: without MCContrast or with an unreadable colour the stylesheet default applies', () => {
  const R2 = load({ getComputedStyle: gcs });
  const el = fakeEl('#123456');
  el.props['--obs-exitnode-text'] = '#000000';
  assert.strictEqual(R2.syncBadgeText(el), null, 'no MCContrast on this page');
  assert.ok(!('--obs-exitnode-text' in el.props), 'a stale inline value is dropped');
  R2._setContrast({ readableTextOn: () => null });
  el.props['--obs-exitnode-text'] = '#000000';
  assert.strictEqual(R2.syncBadgeText(el), null);
  assert.ok(!('--obs-exitnode-text' in el.props));
  assert.strictEqual(R2.syncBadgeText(null), null, 'no element: no throw');
});

test('syncBadgeText: uses window.MCContrast (roles.js) when no override is set', () => {
  const ctx = { window: {}, console, URLSearchParams, getComputedStyle: gcs };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(__dirname + '/public/observer-role.js', 'utf8'), ctx);
  ctx.window.MCContrast = { readableTextOn: () => '#000000' };
  const el = fakeEl('#eeeeee');
  assert.strictEqual(ctx.window.ObserverRole.syncBadgeText(el), '#000000');
});

// ── Wiring and theming, read from the production files ──
const obs = fs.readFileSync(__dirname + '/public/observers.js', 'utf8');
const css = fs.readFileSync(__dirname + '/public/style.css', 'utf8');
const cz = fs.readFileSync(__dirname + '/public/customize-v2.js', 'utf8');

test('observers.js: the badge sits in the Name cell, guarded like the other modules', () => {
  const nameCell = obs.split('\n').find(l => l.includes('data-testid="obs-cell-name"'));
  assert.ok(nameCell, 'Name cell');
  assert.ok(/\$\{window\.ObserverRole \? window\.ObserverRole\.badge\(o\) : ''\}<\/td>/.test(nameCell), nameCell);
});

test('observers.js: the ?role= deep link is read in init and applied in render', () => {
  assert.ok(/roleFilter = window\.ObserverRole \? window\.ObserverRole\.parseRoleFilter\(location\.hash\) : null/.test(obs));
  assert.ok(/const R = window\.ObserverRole;/.test(obs) && /R\.rolePass\(pass\.rows, roleFilter\)/.test(obs), 'render filters through rolePass');
  assert.ok(/dataset\.action === 'obs-role-filter'/.test(obs) && /'obs-role-clear'/.test(obs), 'click wiring');
  assert.ok(/function setRoleFilter\(/.test(obs) && /history\.replaceState\(history\.state, '', next\)/.test(obs));
  assert.ok(/roleFilter = null;/.test(obs), 'destroy resets the filter');
});

test('style.css: the badge uses CSS variables, AA by default', () => {
  assert.ok(/--obs-exitnode:\s*#0e7490;/.test(css), '--obs-exitnode default');
  assert.ok(/--obs-exitnode-text:\s*#ffffff;/.test(css), '--obs-exitnode-text default');
  const rule = /\n\.badge-exitnode\s*\{([^}]*background[^}]*)\}/.exec(css);
  assert.ok(rule, '.badge-exitnode rule');
  assert.ok(/background:\s*var\(--obs-exitnode\)/.test(rule[1]) && /color:\s*var\(--obs-exitnode-text\)/.test(rule[1]), rule[1]);
  assert.ok(!/#[0-9a-f]{3,8}\b/i.test(rule[1]), 'no hex in the rule');
  assert.ok(/\.badge-listener,\s*\.badge-repeater,\s*\.badge-exitnode\s*\{/.test(css), 'shares the role badge shape');
});

test('the default badge colours meet WCAG AA (4.5:1)', () => {
  const lum = h => {
    const c = [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255).map(v => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const a = lum('#0e7490'), b = lum('#ffffff');
  const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  assert.ok(ratio >= 4.5, ratio.toFixed(2));
});

test('customizer: obsExitNode maps --obs-exitnode in THEME_CSS_MAP, with a label, a description and an Advanced slot', () => {
  assert.ok(/obsExitNode: '--obs-exitnode'/.test(cz));
  assert.ok(/obsExitNode: 'Exit Node Badge'/.test(cz));
  assert.ok(/obsExitNode: '[^']*Exit node[^']*#1247[^']*'/.test(cz));
  assert.ok(/var ADVANCED_KEYS = \[[^\]]*'obsExitNode'/.test(cz));
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
