#!/usr/bin/env node
/* #1127 M2 — unit tests for the owner badge helper (public/owner-badge.js),
 * the real production file loaded into a vm context, and the customizer
 * keys of its two colours. The badge in a browser (node page, Nodes list,
 * map popup; 375x560 and desktop, light and dark) is
 * test-1127-owner-badge-e2e.js. */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const pub = (f) => path.join(__dirname, 'public', f);

function load() {
  const ctx = { console, Math, JSON, Object, Array, String, Number, Date, isNaN, encodeURIComponent };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(pub('owner-badge.js'), 'utf8'), ctx, { filename: pub('owner-badge.js') });
  return ctx;
}

const OB = load().OwnerBadge;
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

const PK = 'ab'.repeat(32);
const SINCE = '2026-11-30T08:15:00Z';
const verified = { public_key: PK, role: 'repeater', ownerTier: 'verified', ownerSince: SINCE };
const selfRep = { public_key: PK, role: 'repeater', ownerTier: 'self_reported', ownerSince: SINCE };
const none = { public_key: PK, role: 'repeater' };

test('tier: only the two known values; anything else is no badge', () => {
  assert.strictEqual(OB.tier(verified), 'verified');
  assert.strictEqual(OB.tier(selfRep), 'self_reported');
  for (const t of [undefined, null, '', 'VERIFIED', 'admin', 'true', 1]) {
    assert.strictEqual(OB.tier({ ownerTier: t }), '', String(t));
  }
  assert.strictEqual(OB.tier(null), '');
});

test('verified: filled badge, rosette-with-check, "Verified owner", advert tooltip with the date', () => {
  const h = OB.header(verified);
  assert.ok(/class="owner-badge owner-badge-verified"/.test(h), h);
  assert.ok(h.includes('#ph-seal-check'), 'rosette-with-check icon');
  assert.ok(h.includes('>Verified owner<'), 'label');
  assert.ok(h.includes('title="Ownership proven by the node’s own advert, 2026-11-30"'), h);
  assert.ok(h.includes('href="#/nodes/' + PK + '?section=node-antenna"'), 'click goes to the owner section');
  assert.ok(h.includes('data-owner-tier="verified"'));
});

test('self-reported: outlined muted badge, user-check, "Owner", never shown as verified', () => {
  const h = OB.header(selfRep);
  assert.ok(/class="owner-badge owner-badge-self"/.test(h), h);
  assert.ok(!h.includes('owner-badge-verified'), 'a self-reported link shown as verified');
  assert.ok(!h.includes('Verified'), 'a self-reported link labelled verified');
  assert.ok(h.includes('#ph-user-check'));
  assert.ok(!h.includes('#ph-seal-check'));
  assert.ok(h.includes('>Owner<'));
  assert.ok(h.includes('title="The owner signed in to the node as admin; MeshView has not checked this itself"'), h);
  assert.ok(h.includes('href="#/nodes/' + PK + '?section=node-antenna"'));
});

test('no active link: no badge, no compact badge, no hint; the claim link on a repeater or room', () => {
  assert.strictEqual(OB.header(none), '');
  assert.strictEqual(OB.compact(none), '');
  assert.strictEqual(OB.upgradeHint(none), '');
  const c = OB.claimLink(none);
  assert.ok(c.includes('Is this your node? Claim it'), c);
  assert.ok(c.includes('href="#/account?tab=links&node=' + PK + '"'), c);
  assert.strictEqual(OB.claimLink({ public_key: PK, role: 'room' }).length > 0, true);
  assert.strictEqual(OB.claimLink({ public_key: PK, role: 'companion' }), '', 'a companion is not a node to own');
  assert.strictEqual(OB.claimLink(verified), '', 'an owned node offers no claim');
  assert.strictEqual(OB.claimLink(selfRep), '');
});

test('verified tooltip without a usable date leaves the date out', () => {
  assert.strictEqual(OB.tooltip({ ownerTier: 'verified' }), 'Ownership proven by the node’s own advert');
  assert.strictEqual(OB.tooltip({ ownerTier: 'verified', ownerSince: 'nope' }), 'Ownership proven by the node’s own advert');
});

test('compact: icon only, with an accessible label per tier', () => {
  const v = OB.compact(verified), s = OB.compact(selfRep);
  assert.ok(v.includes('role="img"') && v.includes('aria-label="Verified owner"'), v);
  assert.ok(s.includes('aria-label="Owner"') && !s.includes('Verified'), s);
  assert.ok(!/<svg/.test(v) && !/<svg/.test(s), 'compact badge carries an inline svg (perf: one span per row)');
  assert.ok(/class="owner-badge-compact owner-badge-verified"/.test(v) && /class="owner-badge-compact owner-badge-self"/.test(s));
  for (const h of [v, s]) {
    const text = h.replace(/<[^>]*>/g, '').trim();
    assert.strictEqual(text, '', 'compact badge has no visible text: ' + text);
  }
});

test('upgrade hint only on a self-reported link, linking to the claim flow', () => {
  const h = OB.upgradeHint(selfRep);
  assert.ok(h.includes('Make it verified: put the code in the node’s name'), h);
  assert.ok(h.includes('href="#/account?tab=links&node=' + PK + '"'), h);
  assert.strictEqual(OB.upgradeHint(verified), '');
});

test('owner name: "Owned by" only when the server sent one', () => {
  assert.strictEqual(OB.ownerName(verified), '');
  assert.strictEqual(OB.ownerName(Object.assign({}, verified, { ownerName: '   ' })), '');
  assert.ok(OB.ownerName(Object.assign({}, verified, { ownerName: 'Alice' })).includes('Owned by Alice'));
});

test('XSS: the name, the date and the key are escaped or encoded', () => {
  const evil = '"><img src=x onerror=alert(1)>';
  const n = { public_key: evil, role: 'repeater', ownerTier: 'verified', ownerSince: evil, ownerName: evil };
  for (const h of [OB.header(n), OB.compact(n), OB.ownerName(n), OB.claimLink({ public_key: evil, role: 'room' }),
    OB.upgradeHint(Object.assign({}, n, { ownerTier: 'self_reported' }))]) {
    assert.ok(!/<img/i.test(h), 'raw tag in ' + h);
    assert.ok(!/"\s*>\s*<img/.test(h), 'attribute break-out in ' + h);
  }
  assert.ok(OB.ownerName(n).includes('&lt;img'), 'the name is escaped, not dropped');
});

test('customizer: ownerVerified / ownerSelf map onto --owner-verified / --owner-self, labelled, outside presets', () => {
  const src = fs.readFileSync(pub('customize-v2.js'), 'utf8');
  const map = src.slice(src.indexOf('var THEME_CSS_MAP'), src.indexOf('};', src.indexOf('var THEME_CSS_MAP')));
  assert.ok(/ownerVerified: '--owner-verified'/.test(map), 'ownerVerified not in THEME_CSS_MAP');
  assert.ok(/ownerSelf: '--owner-self'/.test(map), 'ownerSelf not in THEME_CSS_MAP');
  assert.ok(/var OWNER_COLOR_KEYS = \['ownerVerified', 'ownerSelf'\]/.test(src));
  assert.ok(/ownerVerified: 'Verified Owner Badge'/.test(src) && /ownerSelf: 'Self-reported Owner Badge'/.test(src), 'labels');
  const css = fs.readFileSync(pub('style.css'), 'utf8');
  assert.ok(/--owner-icon-verified:\s*url\("data:image\/svg\+xml,/.test(css) && /--owner-icon-self:\s*url\("data:image\/svg\+xml,/.test(css), 'mask icons');
  assert.ok(/--owner-verified:\s*var\(--accent\)/.test(css) && /--owner-self:\s*var\(--text-muted\)/.test(css), 'CSS defaults');
});

// F5 (review PR#1166): a title attribute never shows on a touch screen, so
// the verified date and the self-reported caveat are also visible text.
test('F5: the date and the caveat are visible text, not only a tooltip', () => {
  const v = OB.note(verified), s = OB.note(selfRep);
  assert.ok(/data-testid="owner-note"/.test(v), v);
  assert.strictEqual(v.replace(/<[^>]*>/g, '').trim(), 'Proven by the node’s own advert, 2026-11-30');
  assert.strictEqual(OB.note({ ownerTier: 'verified' }).replace(/<[^>]*>/g, '').trim(), 'Proven by the node’s own advert');
  assert.strictEqual(s.replace(/<[^>]*>/g, '').trim(), 'The owner signed in as admin; MeshView has not checked this itself');
  assert.strictEqual(OB.note(none), '');
  const evil = '"><img src=x onerror=alert(1)>';
  assert.ok(!/<img/i.test(OB.note({ ownerTier: 'verified', ownerSince: evil })));
});

// F6: a second tap on a link to the hash we are already on must scroll.
test('F6: the owner badge is a section link (data-section-link), so a re-tap can scroll', () => {
  assert.ok(/<a [^>]*data-section-link/.test(OB.header(verified)), OB.header(verified));
  assert.ok(/<a [^>]*data-section-link/.test(OB.header(selfRep)));
});

// F7: the text on the filled badge follows the badge colour.
test('F7: --owner-verified-text is derived from --owner-verified, with a dark fallback first', () => {
  const css = fs.readFileSync(pub('style.css'), 'utf8');
  const decls = css.match(/--owner-verified-text:[^;]+;/g) || [];
  assert.ok(decls.length >= 2, 'a fallback and a derived declaration: ' + decls.join(' | '));
  assert.ok(/#0f0f23/.test(decls[0]), 'first declaration is the dark fallback');
  const derived = decls[decls.length - 1];
  assert.ok(/oklch\(from var\(--owner-verified\)/.test(derived), 'derived from the badge colour: ' + derived);
  assert.ok(/\.owner-badge-verified\s*\{[^}]*color:\s*var\(--owner-verified-text\)/.test(css), 'the badge uses it');
});

test('icons: both symbols are in the vendored sprite', () => {
  const sprite = fs.readFileSync(pub('icons/phosphor-sprite.svg'), 'utf8');
  assert.ok(sprite.includes('<symbol id="ph-seal-check"'));
  assert.ok(sprite.includes('<symbol id="ph-user-check"'));
});

let failed = 0;
for (const t of tests) {
  try { t.fn(); console.log('  ✓ ' + t.name); } catch (e) { failed++; console.log('  ✗ ' + t.name + '\n    ' + e.message); }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
