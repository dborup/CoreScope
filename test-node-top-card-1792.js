/* #1792 — the order of the node page's top card, its side pane and its
 * slide-over, and the centred back arrow. Runs the real roles.js, app.js,
 * owner-badge.js and nodes.js in vm.createContext (sandbox-634-nodes.js).
 *
 * Wanted order in the full page's top card:
 *   1. the name, with the owner line when the node has an owner (verified
 *      or self-reported);
 *   2. the badges slot (#1780), right under it;
 *   3. the role chips (role, prefix, hash size, status);
 *   4. the public key;
 *   5. the buttons;
 *   6. a thin line and "Is this your node? Claim it", once, last.
 * The duplicate-name section, the "probably replaced" slot and the hash
 * warning keep their order: dup, replaced, chips, warning.
 * The side pane and the slide-over put the badges slot right under the
 * name too. Browser positions: test-node-top-card-1792-e2e.js.
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');
const { loadNodes } = require('./sandbox-634-nodes');

const ctx = loadNodes();
vm.runInContext(fs.readFileSync(__dirname + '/public/owner-badge.js', 'utf8'), ctx);
const w = ctx.window;

let failed = 0;
function test(name, fn) {
  try { fn(); console.log('  ✅ ' + name); } catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

const KEY = 'ab12cd34ef56'.repeat(5) + 'abcd';
const base = { public_key: KEY, name: 'Rep One', role: 'repeater', hash_size: 2, last_seen: new Date().toISOString() };
const node = (extra) => Object.assign({}, base, extra || {});
const card = (n, parts) => w._nodesRenderFullTopCard(n, Object.assign({ roleColor: '#22c55e', dupBadge: '', dupSection: '' }, parts || {}));

// Index of the first match of each marker, in the order given; every marker
// must be there.
function positions(html, markers) {
  return markers.map((m) => {
    const i = html.indexOf(m);
    assert.ok(i >= 0, 'missing ' + m + ' in ' + html);
    return i;
  });
}
function assertOrder(html, markers) {
  const p = positions(html, markers);
  for (let i = 1; i < p.length; i++) assert.ok(p[i - 1] < p[i], markers[i - 1] + ' must come before ' + markers[i]);
}
const count = (html, s) => html.split(s).length - 1;

const NAME = 'class="node-detail-name"';
const BADGES = 'data-node-badges';
const CHIPS = 'class="node-detail-chips"';
const KEYM = 'class="node-detail-key';
const ACTIONS = 'class="node-full-actions"';
const CLAIM = 'data-testid="owner-claim"';
const OWNER = 'data-testid="owner-badge"';

console.log('\n=== #1792: node page top card order ===');

test('the helpers are exported', () => {
  for (const f of ['_nodesRenderFullTopCard', '_nodesRenderPaneTop', '_nodesRenderSlideOverBody'])
    assert.strictEqual(typeof w[f], 'function', f);
});

test('no owner: name, badges, chips, key, buttons, then the claim line last', () => {
  const h = card(node());
  assertOrder(h, [NAME, BADGES, CHIPS, KEYM, ACTIONS, 'owner-claim-line', CLAIM]);
  assert.strictEqual(count(h, CLAIM), 1, 'the claim link once');
  assert.strictEqual(count(h, 'owner-claim-line'), 1, 'one claim line');
  assert.strictEqual(count(h, 'owner-line'), 1, 'no owner line by the name');
  // The claim line follows the buttons' row: nothing of the card after it.
  const closeActions = h.indexOf('</div>', h.indexOf(ACTIONS));
  assert.ok(h.indexOf('owner-claim-line') > closeActions, 'the claim line is after the buttons row, not in it');
  // Rendered hidden: shown once accounts are known to be on (showOwnerClaim).
  assert.match(h, /<div class="owner-line owner-claim-line node-claim-line" hidden>/);
});

test('a verified owner stays by the name, above the badges; no claim link', () => {
  const h = card(node({ ownerTier: 'verified', ownerSince: '2026-12-01T00:00:00Z', ownerName: 'Ann' }));
  assertOrder(h, [NAME, OWNER, BADGES, CHIPS, KEYM, ACTIONS]);
  assert.strictEqual(count(h, CLAIM), 0);
  assert.strictEqual(count(h, OWNER), 1);
  assert.ok(h.indexOf('Owned by Ann') < h.indexOf(BADGES), 'the owner name stays with the badge');
});

test('a self-reported owner stays by the name too', () => {
  const h = card(node({ ownerTier: 'self_reported' }));
  assertOrder(h, [NAME, OWNER, BADGES, CHIPS]);
  assert.strictEqual(count(h, CLAIM), 0);
});

test('an unknown ownerTier is no owner: the claim line at the bottom', () => {
  const h = card(node({ ownerTier: 'bogus' }));
  assert.strictEqual(count(h, OWNER), 0);
  assertOrder(h, [ACTIONS, CLAIM]);
});

test('a companion: no owner line and no claim line', () => {
  const h = card(node({ role: 'companion' }));
  assert.strictEqual(count(h, 'owner-line'), 0);
  assertOrder(h, [NAME, BADGES, CHIPS, KEYM, ACTIONS]);
});

test('dup section, replaced slot and hash warning keep their order, after the badges', () => {
  const h = card(node({ hash_size_inconsistent: true, hash_sizes_seen: [1, 2] }), { dupSection: '<div class="dup-also-known">x</div>' });
  assertOrder(h, [NAME, BADGES, 'dup-also-known', 'node-replacement-slot', CHIPS, 'Adverts show varying hash sizes', KEYM, ACTIONS]);
});

test('the badges slot is one hidden element, once', () => {
  const h = card(node());
  assert.strictEqual(count(h, BADGES), 1);
  assert.match(h, /<div class="node-badges-slot" data-node-badges hidden><\/div>/);
});

test('the side pane: the badges slot right under the name, before the role chips', () => {
  const h = w._nodesRenderPaneTop(node(), '#22c55e', '');
  assertOrder(h, [NAME, BADGES, 'class="node-detail-role"', 'node-replacement-slot']);
  assert.strictEqual(count(h, BADGES), 1);
});

test('the side pane: the badges and the status are their own row; the role row holds only the buttons (#1981)', () => {
  const h = w._nodesRenderPaneTop(node(), '#22c55e', '');
  assertOrder(h, [NAME, BADGES, CHIPS, 'class="node-detail-role"', 'node-replacement-slot']);
  const role = h.slice(h.indexOf('class="node-detail-role"'), h.indexOf('class="node-detail-actions"'));
  assert.ok(!/class="badge/.test(role), 'a badge is in the button row: ' + role);
  assert.strictEqual(count(role, 'node-action-chip'), 3, role);
  assert.ok(!/style="margin-left/.test(role), 'the row spaces its chips with gap, not inline margins');
});

test('the slide-over: the badges slot first, before the replaced slot and the details', () => {
  const h = w._nodesRenderSlideOverBody(node());
  assertOrder(h, [BADGES, 'node-replacement-slot', '<dl']);
});

test('the full page uses the top card helper and the pane the pane helper (no second copy)', () => {
  const src = fs.readFileSync(__dirname + '/public/nodes.js', 'utf8');
  assert.strictEqual(count(src, '${renderFullTopCard(n, {'), 1, 'loadFullNode draws the card through the helper');
  assert.strictEqual(count(src, '${renderPaneTop(n, roleColor, dupBadge)}'), 1, 'renderDetail draws the top through the helper');
  assert.strictEqual(count(src, 'data-node-badges hidden'), 3, 'one slot per view: full page, pane, slide-over');
});

console.log('\n=== #1792: back arrow and claim line styles ===');
const css = fs.readFileSync(__dirname + '/public/style.css', 'utf8');
function rule(sel) {
  const re = new RegExp('(^|\\n)\\s*' + sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\{([^}]*)\\}');
  const m = css.match(re);
  assert.ok(m, 'rule ' + sel);
  return m[2];
}

test('the back button centres its arrow both ways', () => {
  const r = rule('.node-back-btn');
  assert.match(r, /align-items:\s*center/);
  assert.match(r, /justify-content:\s*center/);
});

test('the claim line: a thin line above, muted colour from variables only', () => {
  const r = rule('.node-claim-line');
  assert.match(r, /border-top:\s*1px solid var\(--border\)/);
  const a = rule('.node-claim-line .owner-claim');
  assert.match(a, /color:\s*var\(--text-muted\)/);
  assert.ok(!/#[0-9a-f]{3,8}\b/i.test(r + a), 'no hard-coded colour');
});

process.exit(failed ? 1 : 0);
