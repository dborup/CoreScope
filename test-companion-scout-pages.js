/**
 * Companion Scouts on the pages (account-links.js, owner-badge.js, nodes.js),
 * loaded into a vm context. A companion whose key is a Scout now can be
 * linked like a repeater (channelregistry/account scout.go); the server
 * marks it (GET /api/account myNodes[].scout, node detail node.scout) and
 * names each node's role in a link code (nodes[].role):
 *
 *   1. the link page lists a companion Scout, not a plain companion, and
 *      names it a Scout;
 *   2. the code view tells a companion to set its name in the app and send
 *      a flood advert: no repeater CLI lines, no CLI name warning, no
 *      factory password note when every node is a companion;
 *   3. the texts name Scouts with repeaters and room servers, and say
 *      "companion Scout" where only the companion one is meant;
 *   4. the node page offers the claim link and the owner count on a
 *      companion Scout, and on a companion that has an owner; the station
 *      (antenna) section stays repeater and room only, and a companion's
 *      owner badge is not a link.
 *
 * Usage: node test-companion-scout-pages.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

function load(files) {
  const ctx = { console, Date, JSON, Math, Object, Array, String, Number, isNaN, encodeURIComponent, decodeURIComponent, isFinite, location: { hash: '' } };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const f of files) vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), ctx, { filename: f });
  return ctx;
}
const j = (v) => JSON.parse(JSON.stringify(v));
const K = (c) => c.repeat(64);
const ctx = load(['account.js', 'account-links.js', 'owner-badge.js']);
const L = ctx.AccountLinks;
const OB = ctx.OwnerBadge;
const linksSrc = fs.readFileSync(path.join(__dirname, 'public', 'account-links.js'), 'utf8');
const nodesSrc = fs.readFileSync(path.join(__dirname, 'public', 'nodes.js'), 'utf8');
const styleSrc = fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8');

console.log('\n=== companion Scouts on the pages ===\n');

test('linkable: a companion Scout is listed, a plain companion is not', () => {
  const my = [
    { pubkey: K('1'), name: 'Hill', role: 'repeater' },
    { pubkey: K('2'), name: 'Pocket', role: 'companion', scout: true },
    { pubkey: K('3'), name: 'Phone', role: 'companion' },
    { pubkey: K('4'), name: 'Weather', role: 'sensor', scout: true },
    { pubkey: K('5'), name: 'Owned', role: 'Companion', scout: true }
  ];
  const links = [{ pubkey: K('5'), tier: 'verified' }];
  assert.deepStrictEqual(j(L.linkable(my, links)).map(n => n.name), ['Hill', 'Pocket']);
});

test('roleText: a companion Scout is named a Scout; others keep their role', () => {
  assert.strictEqual(L.roleText({ role: 'companion', scout: true }), 'Scout (companion)');
  assert.strictEqual(L.roleText({ role: 'repeater', scout: true }), 'repeater');
  assert.strictEqual(L.roleText({ role: 'room' }), 'room');
});

test('byApp: a companion sets its name in the app; a repeater or room by the CLI', () => {
  assert.strictEqual(L.byApp({ role: 'companion' }), true);
  assert.strictEqual(L.byApp({ role: 'Companion' }), true);
  assert.strictEqual(L.byApp({ role: 'repeater' }), false);
  assert.strictEqual(L.byApp({}), false);
});

test('codeNote: the app for companions, the CLI for the rest, both when mixed', () => {
  const app = L.codeNote([{ role: 'companion' }]);
  assert.match(app, /^For each companion Scout: /, 'a Scout on repeater firmware has the CLI: the note names the companion');
  assert.match(app, /app/);
  assert.match(app, /flood advert/);
  assert.ok(!/two commands/.test(app), app);
  const cli = L.codeNote([{ role: 'repeater' }, { role: 'room' }]);
  assert.match(cli, /run these two commands/);
  assert.ok(!/flood advert/.test(cli), cli);
  const mixed = L.codeNote([{ role: 'repeater' }, { role: 'companion' }]);
  assert.match(mixed, /two commands/);
  assert.match(mixed, /For a companion Scout: /);
  assert.match(mixed, /flood advert/);
  for (const t of [app, cli, mixed]) assert.match(t, /24 hours/);
});

test('the code view: the name row for a companion, the CLI rows and their warnings for the rest', () => {
  const view = linksSrc.slice(linksSrc.indexOf('function renderCode('), linksSrc.indexOf('function noticesSection('));
  assert.ok(/if \(byApp\(n\)\)/.test(view), 'renderCode does not branch on byApp');
  assert.ok(/commandRow\(li, n\.suggestedName, 'account-link-name'\)/.test(view), 'no name row for a companion');
  assert.ok(/codeNote\(p\.nodes\)/.test(view), 'the note is not codeNote');
  assert.ok(view.includes("'Companion Scout: set this name in the app, then send a flood advert.'"), 'the row does not name the companion Scout');
  assert.ok(/p\.nodes\.some\(function \(n\) \{ return !byApp\(n\); \}\)/.test(view), 'the factory password note is not limited to CLI nodes');
  assert.ok(!/innerHTML/.test(linksSrc), 'an HTML string in the module');
});

test('the texts name Scouts with repeaters and room servers', () => {
  assert.match(L.issueError({ status: 404 }), /not a repeater, room server or Scout heard here/);
  assert.ok(linksSrc.includes('Prove that you control a repeater, room server or Scout'), 'panel note');
  assert.ok(linksSrc.includes('Add your repeaters, room servers and Scouts to My Mesh first'), 'empty list');
  assert.ok(/el\('span', 'acct-muted', ' ' \+ roleText\(n\)\)/.test(linksSrc), 'the picker does not use roleText');
});

test('an owned companion Scout has no Edit station data: it has no station section', () => {
  assert.strictEqual(L.stationEditable({ role: 'repeater' }), true);
  assert.strictEqual(L.stationEditable({ role: 'Room' }), true);
  assert.strictEqual(L.stationEditable({ role: 'companion' }), false);
  assert.strictEqual(L.stationEditable({ role: 'Companion' }), false);
  assert.strictEqual(L.stationEditable({ role: '' }), true, 'a link whose node row is gone keeps it');
  assert.strictEqual(L.stationEditable(null), false);
  const card = linksSrc.slice(linksSrc.indexOf('function ownerCard('), linksSrc.indexOf('function visibilityControl('));
  assert.ok(/if \(stationEditable\(l\)\) \{\s+var href = editStationHref\(l\.pubkey\);\s+var edit = el\('a', 'acct-owner-action acct-edit-station'/.test(card), 'Edit station data is not behind stationEditable');
});

test('ownable: repeaters and rooms; a companion when it is a Scout or has an owner', () => {
  assert.strictEqual(OB.ownable({ role: 'repeater' }), true);
  assert.strictEqual(OB.ownable({ role: 'room' }), true);
  assert.strictEqual(OB.ownable({ role: 'companion' }), false);
  assert.strictEqual(OB.ownable({ role: 'companion', scout: true }), true);
  assert.strictEqual(OB.ownable({ role: 'companion', ownerTier: 'verified' }), true);
  assert.strictEqual(OB.ownable({ role: 'sensor', scout: true }), false);
  assert.strictEqual(OB.ownable(null), false);
});

test('claimLink: offered on a companion Scout with no owner, not on a plain companion', () => {
  const pk = 'ab'.repeat(32);
  const c = OB.claimLink({ public_key: pk, role: 'companion', scout: true });
  assert.ok(c.includes('#/account?tab=links&amp;node=' + pk) || c.includes('#/account?tab=links&node=' + pk), c);
  assert.strictEqual(OB.claimLink({ public_key: pk, role: 'companion' }), '');
  assert.strictEqual(OB.claimLink({ public_key: pk, role: 'companion', scout: true, ownerTier: 'verified' }), '', 'owned: no claim');
});

test('the node page badge: a link to the station section; on a companion the badge alone', () => {
  const pk = 'ab'.repeat(32);
  const rep = OB.header({ public_key: pk, role: 'repeater', ownerTier: 'verified' });
  assert.ok(rep.startsWith('<a class="owner-badge owner-badge-verified"'), rep);
  assert.ok(rep.includes('href="#/nodes/' + pk + '?section=node-antenna"') && rep.includes('data-section-link'), rep);
  // A companion has no station section, and its owner count shows only when
  // an owner chose to show it: a link would lead nowhere.
  for (const role of ['companion', 'Companion']) {
    const comp = OB.header({ public_key: pk, role, ownerTier: 'self_reported' });
    assert.ok(comp.startsWith('<span class="owner-badge owner-badge-static owner-badge-self"'), comp);
    assert.ok(!/<a |href="#|data-section-link/.test(comp), comp);
    assert.ok(comp.includes('data-testid="owner-badge"'), comp);
  }
  assert.strictEqual(OB.header({ public_key: pk, role: 'companion' }), '', 'no badge without an active link');
  assert.ok(/\.owner-badge\.owner-badge-static:hover \{ text-decoration: none; \}/.test(styleSrc), 'the static badge underlines on hover');
});

test('the node page: the owner count by ownable, the station section repeater and room only', () => {
  const line = nodesSrc.split('\n').find(l => l.includes('id="node-owners"'));
  assert.ok(line, 'no owner count element');
  assert.ok(/window\.OwnerBadge\.ownable\(n\)/.test(line), line);
  const antenna = nodesSrc.split('\n').find(l => l.includes('id="node-antenna"'));
  assert.ok(antenna && /n\.role === 'repeater' \|\| n\.role === 'room'/.test(antenna), antenna);
  assert.ok(!/ownable/.test(antenna), 'the station section follows ownable');
});

test('one-click linking leaves out a companion Scout: a companion has no admin login', () => {
  const c2 = { console, Date, JSON, Math, Promise, Uint8Array, DataView, TextEncoder, TextDecoder, Error, TypeError, Object, Array, String, Number, RegExp, isFinite,
    setTimeout, clearTimeout, navigator: {}, isSecureContext: true };
  c2.window = c2;
  vm.createContext(c2);
  for (const f of ['companion-link.js', 'account-links.js', 'node-login.js', 'account-oneclick.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), c2, { filename: f });
  }
  const O = c2.AccountOneClick;
  const account = { myNodes: [{ pubkey: K('1'), name: 'Hill', role: 'repeater' }, { pubkey: K('2'), name: 'Pocket', role: 'companion', scout: true }], links: [] };
  assert.deepStrictEqual(j(O.candidates(account)).map(n => n.name), ['Hill']);
  assert.deepStrictEqual(j(O.verifiedCandidates(account)).map(n => n.name), ['Hill']);
  const oc = fs.readFileSync(path.join(__dirname, 'public', 'account-oneclick.js'), 'utf8');
  assert.ok(/d\.verified \? verifiedCandidates\(d\.account, d\.myNodeKeys\)/.test(oc), 'the verified list is not verifiedCandidates');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
