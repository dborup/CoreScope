#!/usr/bin/env node
/* #1306 M2 — the owner's Edit in place and the ⋯ menu: unit tests for the
 * pure helpers and the DOM builders in the real production files
 * (public/station-card.js, public/antenna-claims.js,
 * public/account-station.js, public/owner-badge.js), loaded into a vm
 * context with a small fake DOM (no copies of the code under test).
 *
 * Covers:
 *   - editBody(before, form): only a changed height, plus the full details
 *     set; never a clear; an emptied height or emptied details point at the
 *     ⋯ menu; nothing to save is refused;
 *   - editBefore(station, antenna): what the form starts from (the owner's
 *     height only, and whether details are in force);
 *   - editParams(hash) / editHash(hash, on): the &edit=1 and &field=
 *     deep link, read and written, other parameters kept; Edit anchors at
 *     ?section=node-antenna (review PR#1348 N2), field= is used once, and
 *     closing drops that section (review PR#1348 N1);
 *   - editButtonKind(count): filled below 6 of 6, quiet at 6 of 6 (and
 *     filled without a count, e.g. no /antenna answer);
 *   - the remove bodies, questions and results of the ⋯ menu's two items;
 *   - ownerActions: the Edit button and the ⋯ menu (aria, Esc, outside
 *     click, one remove per item, no Remove details without details);
 *   - renderCard with the owner's actions and the empty owner card; a
 *     visitor's card has neither.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { fakeDom } = require('./tests/station-card-fake-dom');

const PUB = path.join(__dirname, 'public');
const FILES = ['antenna-height.js', 'admin-key.js', 'hardware.js', 'station-photos.js', 'antenna-claims.js', 'owner-badge.js', 'station-card.js', 'account-station.js']
  .map((f) => path.join(PUB, f));

function load() {
  const ctx = { console, Promise, Math, JSON, Object, Array, String, Number, Date, isFinite, encodeURIComponent, URLSearchParams, document: fakeDom() };
  ctx.window = ctx;
  ctx.setTimeout = setTimeout;
  ctx.clearTimeout = clearTimeout;
  vm.createContext(ctx);
  for (const f of FILES) vm.runInContext(fs.readFileSync(f, 'utf8'), ctx, { filename: f });
  return ctx;
}

const W = load();
const SC = W.StationCard;
const AC = W.AntennaClaims;
const AS = W.AccountStation;
const OB = W.OwnerBadge;

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e && e.stack || e)); }
}
// Values from the vm context are from another realm: compare as JSON.
const eq = (a, b, m) => assert.strictEqual(JSON.stringify(a), JSON.stringify(b), m);
const find = (n, pred, out = []) => { if (pred(n)) out.push(n); (n.children || []).forEach((c) => find(c, pred, out)); return out; };
const byTestId = (n, id) => find(n, (x) => x.getAttribute && x.getAttribute('data-testid') === id);

const PK = 'ab'.repeat(32);
const VERIFIED = { public_key: PK, role: 'repeater', ownerTier: 'verified' };

// A details form as detailsFields().read() gives it.
function form(o) {
  return Object.assign({
    antennaType: 'omni', gainRaw: '6.0', power: { mains: false, solar: true, battery: true },
    installation: 'mast', installationNote: '', contactPublic: 'OZ1ABC', contactAdmin: '',
    stationRaw: { txPowerDbm: '22', cableLossDb: '1.5', batteryWh: '33.3', solarW: '20' },
    keepPhotos: true, hardware: 'heltec-v3', hardwareModel: ''
  }, o || {});
}
const FULL_DETAILS = {
  antennaType: 'omni', gainDbi: 6, power: ['solar', 'battery'], installation: 'mast',
  txPowerDbm: 22, cableLossDb: 1.5, batteryWh: 33.3, solarW: 20, hardware: 'heltec-v3', contactPublic: 'OZ1ABC'
};
const BEFORE = { heightM: 18.5, heightRaw: '18.5', hadDetails: true };
const NO_BEFORE = { heightM: null, heightRaw: '', hadDetails: false };

console.log('#1306 M2 — the owner\'s Edit in place and the ⋯ menu');

// ── editBody ──────────────────────────────────────────────────────────────
test('editBody: a changed height and the full details set in one body', () => {
  const b = AC.editBody(BEFORE, { heightRaw: '20', details: form() });
  assert.ok(!b.error, b.error);
  eq(Object.keys(b.body).sort(), ['details', 'heightM', 'photo']);
  assert.strictEqual(b.body.heightM, 20);
  eq(b.body.details, FULL_DETAILS);
  assert.strictEqual(b.body.photo, 'keep');
});

test('editBody: an unchanged height is not sent, however it is typed', () => {
  for (const raw of ['18.5', ' 18.5 ', '18,5', '18.50']) {
    const b = AC.editBody(BEFORE, { heightRaw: raw, details: form() });
    assert.ok(!b.error, raw + ': ' + b.error);
    assert.ok(!('heightM' in b.body), raw + ' sent the height again');
    eq(b.body.details, FULL_DETAILS, raw);
  }
});

test('editBody: never a clear; an emptied height points at ⋯ Remove height', () => {
  const b = AC.editBody(BEFORE, { heightRaw: '  ', details: form() });
  assert.strictEqual(b.field, 'height');
  assert.ok(/Remove height/.test(b.error), b.error);
  for (const h of ['20', '18.5', '']) {
    const r = AC.editBody(h ? BEFORE : NO_BEFORE, { heightRaw: h, details: form() });
    assert.ok(r.body && !('clear' in r.body) && !('clearDetails' in r.body), JSON.stringify(r));
  }
});

test('editBody: a height the server would refuse is refused here, on the height field', () => {
  for (const raw of ['abc', '18.55', '101', '-1']) {
    const b = AC.editBody(BEFORE, { heightRaw: raw, details: form() });
    assert.strictEqual(b.field, 'height', raw);
    assert.ok(b.error, raw);
  }
});

test('editBody: no height before and none typed: the details alone', () => {
  const b = AC.editBody(NO_BEFORE, { heightRaw: '', details: form() });
  eq(Object.keys(b.body).sort(), ['details', 'photo']);
});

test('editBody: details off on the site: the height alone, or nothing to save', () => {
  eq(AC.editBody(BEFORE, { heightRaw: '12', details: null }).body, { heightM: 12 });
  const none = AC.editBody(BEFORE, { heightRaw: '18.5', details: null });
  assert.ok(none.error && !none.body, JSON.stringify(none));
});

test('editBody: no details in force and none filled in: the height alone, or nothing to save', () => {
  const empty = form({ antennaType: '', gainRaw: '', power: {}, installation: '', contactPublic: '', stationRaw: {}, hardware: '', keepPhotos: false });
  eq(AC.editBody(NO_BEFORE, { heightRaw: '9.5', details: empty }).body, { heightM: 9.5 });
  const none = AC.editBody(NO_BEFORE, { heightRaw: '', details: empty });
  assert.ok(none.error && !none.body, JSON.stringify(none));
  assert.ok(!/Keep/.test(none.error), 'the error names the Keep radio, which Edit has not: ' + none.error);
});

test('editBody: details in force, every one emptied: points at ⋯ Remove details', () => {
  const empty = form({ antennaType: '', gainRaw: '', power: {}, installation: '', contactPublic: '', stationRaw: {}, hardware: '' });
  const b = AC.editBody(BEFORE, { heightRaw: '18.5', details: empty });
  assert.ok(/Remove details/.test(b.error) && !/Keep/.test(b.error), b.error);
});

test('editBody: a details error keeps its field (the form focuses it)', () => {
  const b = AC.editBody(BEFORE, { heightRaw: '18.5', details: form({ gainRaw: '99' }) });
  assert.strictEqual(b.field, 'gain');
  const c = AC.editBody(BEFORE, { heightRaw: '18.5', details: form({ stationRaw: { batteryWh: '13400' } }) });
  assert.strictEqual(c.field, 'batteryWh');
});

// ── editBefore ────────────────────────────────────────────────────────────
test('editBefore: the owner height and whether details are in force', () => {
  eq(AC.editBefore({ details: FULL_DETAILS, stale: false }, { antennaM: 18.5, antennaSource: 'owner' }), BEFORE);
  eq(AC.editBefore({ details: FULL_DETAILS }, { antennaM: 12, antennaSource: 'owner' }), { heightM: 12, heightRaw: '12', hadDetails: true });
  for (const src of ['dsm-estimate', 'role-default', 'operator-node']) {
    eq(AC.editBefore(null, { antennaM: 22, antennaSource: src }), NO_BEFORE, src + ' is the site\'s height, not the owner\'s');
  }
  eq(AC.editBefore({ details: null, stale: true }, null), NO_BEFORE, 'stale');
  eq(AC.editBefore({ details: FULL_DETAILS, stale: true }, null), NO_BEFORE, 'stale details are not in force');
  eq(AC.editBefore(null, null), NO_BEFORE);
});

// ── the deep link ─────────────────────────────────────────────────────────
test('editParams: &edit=1 opens Edit, &field= names a known field only', () => {
  const h = '#/nodes/' + PK + '?section=node-antenna';
  eq(SC.editParams(h), { edit: false, field: '' });
  eq(SC.editParams(h + '&edit=1'), { edit: true, field: '' });
  eq(SC.editParams(h + '&edit=1&field=battery'), { edit: true, field: 'battery' });
  eq(SC.editParams(h + '&field=battery&edit=1'), { edit: true, field: 'battery' });
  eq(SC.editParams(h + '&edit=1&field=bogus'), { edit: true, field: '' });
  eq(SC.editParams(h + '&edit=1&field=%3Cimg%3E'), { edit: true, field: '' });
  eq(SC.editParams(h + '&field=battery'), { edit: false, field: '' }, 'a field without edit opens nothing');
  for (const v of ['0', 'true', 'yes', '']) eq(SC.editParams(h + '&edit=' + v), { edit: false, field: '' }, v);
  eq(SC.editParams('#/nodes/' + PK), { edit: false, field: '' });
  eq(SC.editParams(''), { edit: false, field: '' });
  eq(SC.editParams(null), { edit: false, field: '' });
  for (const f of ['height', 'hardware', 'antenna', 'gain', 'battery', 'solar', 'contact', 'photo']) {
    eq(SC.editParams(h + '&edit=1&field=' + f), { edit: true, field: f }, f);
  }
});

test('editHash: Edit writes &edit=1 at ?section=node-antenna and drops field= (used once); Cancel and Save drop edit= and that section; the rest is kept', () => {
  const h = '#/nodes/' + PK + '?section=node-antenna';
  const bare = '#/nodes/' + PK;
  assert.strictEqual(SC.editHash(h, true), h + '&edit=1');
  assert.strictEqual(SC.editHash(h + '&edit=1&field=battery', true), h + '&edit=1', 'field= is used once');
  assert.strictEqual(SC.editHash(h + '&edit=1', true), h + '&edit=1', 'not twice');
  // Review PR#1348 N2: Edit opened from a URL without the anchor writes it.
  assert.strictEqual(SC.editHash(bare, true), bare + '?section=node-antenna&edit=1');
  assert.strictEqual(SC.editHash(bare + '?x=y', true), bare + '?x=y&section=node-antenna&edit=1');
  assert.strictEqual(SC.editHash(bare + '?section=node-packets', true), bare + '?section=node-antenna&edit=1', 'Edit is in the owner section');
  // Review PR#1348 N1: closed, the section Edit wrote goes too, so a later
  // re-render of the node page does not scroll back to it.
  assert.strictEqual(SC.editHash(h + '&edit=1&field=battery', false), bare);
  assert.strictEqual(SC.editHash(h + '&edit=1', false), bare);
  assert.strictEqual(SC.editHash(bare + '?edit=1', false), bare);
  assert.strictEqual(SC.editHash(bare + '?edit=1&section=node-antenna&x=y', false), bare + '?x=y');
  assert.strictEqual(SC.editHash(bare + '?section=node-packets&edit=1', false), bare + '?section=node-packets', 'another section is not Edit\'s');
  // Round trip.
  eq(SC.editParams(SC.editHash(h + '&edit=1&field=solar', true)), { edit: true, field: '' });
  eq(SC.editParams(SC.editHash(SC.editHash(h, true), false)), { edit: false, field: '' });
});

// ── the Edit button ───────────────────────────────────────────────────────
test('editButtonKind: filled below 6 of 6, quiet at 6 of 6; no count (an answer missing) is filled', () => {
  for (let d = 0; d < 6; d++) assert.strictEqual(SC.editButtonKind({ done: d, total: 6 }), 'filled', d + ' of 6');
  assert.strictEqual(SC.editButtonKind({ done: 6, total: 6 }), 'quiet');
  assert.strictEqual(SC.editButtonKind(null), 'filled');
  assert.strictEqual(SC.editButtonKind(undefined), 'filled');
  assert.strictEqual(SC.editButtonKind({}), 'filled');
  assert.strictEqual(SC.editButtonKind({ done: 'x', total: 6 }), 'filled');
  assert.strictEqual(SC.editButtonKind({ done: 0, total: 0 }), 'filled', 'no total is no proof of complete');
});

// ── the ⋯ menu's remove bodies ────────────────────────────────────────────
test('removePartBody: Remove height clears the height only, Remove details the details only', () => {
  eq(AS.removePartBody('height'), { clear: true });
  eq(AS.removePartBody('details'), { clearDetails: true });
  for (const bad of ['', 'both', 'photo', null, undefined]) assert.strictEqual(AS.removePartBody(bad), null, String(bad));
  // The no-position node keeps its one combined removal.
  eq(AS.removeBody(true), { clear: true, clearDetails: true });
});

test('removePartAsk / removePartText: the confirm question and the result per part', () => {
  assert.ok(/antenna height/.test(AS.removePartAsk('height')) && /\?$/.test(AS.removePartAsk('height')));
  assert.ok(/station details/.test(AS.removePartAsk('details')) && /photo/.test(AS.removePartAsk('details')));
  assert.strictEqual(AS.removePartAsk('x'), '');
  eq(AS.removePartText('height', ''), { text: 'Your antenna height was removed.', kind: 'success' });
  eq(AS.removePartText('details', ''), { text: 'Your station details were removed.', kind: 'success' });
  const held = AS.removePartText('details', 'probation');
  assert.strictEqual(held.kind, 'info');
  assert.ok(/^Sent to the administrator\./.test(held.text), held.text);
});

// ── the DOM: the owner's actions ──────────────────────────────────────────
function actions(o) {
  const calls = { edit: 0, remove: [] };
  const a = SC.ownerActions(Object.assign({ kind: 'filled', detailsEnabled: true,
    onEdit: () => { calls.edit++; }, onRemove: (p) => { calls.remove.push(p); } }, o || {}));
  return { a, calls };
}

test('ownerActions: an Edit button (pencil, filled or quiet) and a ⋯ button that is a menu button', () => {
  const { a, calls } = actions();
  const edit = byTestId(a.el, 'station-card-edit')[0];
  assert.ok(edit && edit.tagName === 'BUTTON' && edit.getAttribute('type') === 'button');
  assert.ok(edit.textContent.trim() === 'Edit', edit.textContent);
  assert.ok(edit.classList.contains('btn-primary') && edit.getAttribute('data-kind') === 'filled');
  assert.strictEqual(find(edit, (n) => n.tagName === 'USE')[0].getAttribute('href'), '/icons/phosphor-sprite.svg#ph-pencil-simple');
  const quiet = actions({ kind: 'quiet' }).a;
  const qe = byTestId(quiet.el, 'station-card-edit')[0];
  assert.ok(!qe.classList.contains('btn-primary') && qe.classList.contains('btn-secondary') && qe.getAttribute('data-kind') === 'quiet');
  edit.click();
  assert.strictEqual(calls.edit, 1);
  const more = byTestId(a.el, 'station-card-more')[0];
  assert.ok(more && more.tagName === 'BUTTON');
  assert.strictEqual(more.getAttribute('aria-haspopup'), 'menu');
  assert.strictEqual(more.getAttribute('aria-expanded'), 'false');
  assert.ok(/more/i.test(more.getAttribute('aria-label')), more.getAttribute('aria-label'));
  assert.strictEqual(find(more, (n) => n.tagName === 'USE')[0].getAttribute('href'), '/icons/phosphor-sprite.svg#ph-dots-three');
  const menu = byTestId(a.el, 'station-card-menu')[0];
  assert.strictEqual(menu.getAttribute('role'), 'menu');
  assert.strictEqual(more.getAttribute('aria-controls'), menu.id);
  assert.ok(menu.hidden, 'the menu starts closed');
});

test('ownerActions: the menu opens on ⋯, each item asks for its own removal once, and closes', () => {
  const { a, calls } = actions();
  const more = byTestId(a.el, 'station-card-more')[0];
  const menu = byTestId(a.el, 'station-card-menu')[0];
  more.click();
  assert.ok(!menu.hidden && more.getAttribute('aria-expanded') === 'true');
  const items = find(menu, (n) => n.getAttribute && n.getAttribute('role') === 'menuitem');
  eq(items.map((i) => [i.getAttribute('data-testid'), i.textContent]), [
    ['station-card-remove-height', 'Remove height'], ['station-card-remove-details', 'Remove details']]);
  items[1].click();
  eq(calls.remove, ['details']);
  assert.ok(menu.hidden && more.getAttribute('aria-expanded') === 'false', 'the menu stays open after a choice');
  more.click();
  items[0].click();
  eq(calls.remove, ['details', 'height']);
  more.click();
  more.click();
  assert.ok(menu.hidden, 'a second tap on ⋯ closes it');
  eq(calls.remove, ['details', 'height']);
});

test('ownerActions: without station details on the site, only Remove height', () => {
  const { a } = actions({ detailsEnabled: false });
  const items = find(byTestId(a.el, 'station-card-menu')[0], (n) => n.getAttribute && n.getAttribute('role') === 'menuitem');
  eq(items.map((i) => i.getAttribute('data-testid')), ['station-card-remove-height']);
});

test('ownerActions: Esc closes the menu only (not the node page) and the focus goes back to ⋯', () => {
  const { a, calls } = actions();
  const more = byTestId(a.el, 'station-card-more')[0];
  const menu = byTestId(a.el, 'station-card-menu')[0];
  more.click();
  const item = byTestId(menu, 'station-card-remove-height')[0];
  const r = item.dispatch('keydown', { key: 'Escape' });
  assert.ok(r.stopped, 'Esc reached the document: the node page goes back to the list (nodes.js)');
  assert.ok(menu.hidden, 'Esc left the menu open');
  assert.strictEqual(W.document.activeElement, more, 'the focus is not back on ⋯');
  eq(calls.remove, []);
  // Esc with the menu closed is the page's own.
  assert.ok(!more.dispatch('keydown', { key: 'Escape' }).stopped, 'Esc with the menu closed was taken');
});

test('ownerActions: a tap outside closes the menu and removes its listener; arrows move between items', () => {
  const { a } = actions();
  const more = byTestId(a.el, 'station-card-more')[0];
  const menu = byTestId(a.el, 'station-card-menu')[0];
  const before = W.document.count('click');
  more.click();
  const items = find(menu, (n) => n.getAttribute && n.getAttribute('role') === 'menuitem');
  assert.strictEqual(W.document.activeElement, items[0], 'the first item has the focus');
  items[0].dispatch('keydown', { key: 'ArrowDown' });
  assert.strictEqual(W.document.activeElement, items[1]);
  items[1].dispatch('keydown', { key: 'ArrowDown' });
  assert.strictEqual(W.document.activeElement, items[0], 'ArrowDown wraps');
  items[0].dispatch('keydown', { key: 'ArrowUp' });
  assert.strictEqual(W.document.activeElement, items[1], 'ArrowUp wraps');
  assert.ok(!menu.hidden);
  W.document.createElement('div').dispatch('click');
  assert.ok(menu.hidden, 'a tap outside left the menu open');
  assert.strictEqual(W.document.count('click'), before, 'the outside-click listener stays on the document');
});

// ── renderCard with the owner's actions; the empty owner card ─────────────
test('renderCard: the owner\'s actions sit in the card header; a visitor\'s card has none', () => {
  const m = SC.cardModel({ details: { antennaType: 'omni' }, approvedAt: 1, stale: false, photos: [] }, null, null, VERIFIED,
    { stationView: AC.stationView, coverPhoto: null, tier: OB.tier, caveat: OB.tooltip, dateText: null });
  const { a } = actions();
  const host = W.document.createElement('div');
  SC.renderCard(host, m, { pubkey: PK, node: VERIFIED, badgeEl: OB.badgeEl, actions: a.el });
  const head = find(host, (n) => n.classList && n.classList.contains('sc-head'))[0];
  assert.ok(head.contains(byTestId(host, 'station-card-edit')[0]), 'Edit is not in the header');
  assert.ok(head.contains(byTestId(host, 'station-card-more')[0]), '⋯ is not in the header');
  const visitor = W.document.createElement('div');
  SC.renderCard(visitor, m, { pubkey: PK, node: VERIFIED, badgeEl: OB.badgeEl });
  assert.strictEqual(byTestId(visitor, 'station-card-edit').length + byTestId(visitor, 'station-card-more').length, 0);
});

test('emptyModel: the owner\'s card with nothing given yet: the header, one muted line, no footer', () => {
  const m = SC.emptyModel();
  eq(m.rows, []);
  assert.strictEqual(m.cover, null);
  const { a } = actions();
  const host = W.document.createElement('div');
  SC.renderCard(host, m, { pubkey: PK, node: VERIFIED, badgeEl: OB.badgeEl, actions: a.el });
  const card = byTestId(host, 'station-card')[0];
  assert.ok(card && byTestId(card, 'station-card-edit').length === 1);
  assert.strictEqual(byTestId(card, 'station-card-row').length, 0);
  assert.strictEqual(byTestId(card, 'station-card-footer').length, 0, 'a footer for nothing given');
  assert.ok(/Nothing/.test(byTestId(card, 'station-card-empty')[0].textContent));
});

// ── The account page's "Edit station data" opens Edit (#1306 M2) ──────────
test('AccountLinks.editStationHref: the node page\'s owner section with Edit open', () => {
  const ctx = { console, Promise, Math, JSON, Object, Array, String, Number, Date, encodeURIComponent, URLSearchParams };
  ctx.window = ctx;
  vm.createContext(ctx);
  const f = path.join(PUB, 'account-links.js');
  vm.runInContext(fs.readFileSync(f, 'utf8'), ctx, { filename: f });
  const href = ctx.AccountLinks.editStationHref(PK);
  assert.strictEqual(href, '#/nodes/' + PK + '?section=node-antenna&edit=1');
  eq(SC.editParams(href), { edit: true, field: '' });
  assert.strictEqual(ctx.AccountLinks.editStationHref('a"b<c>'), '#/nodes/a%22b%3Cc%3E?section=node-antenna&edit=1', 'not encoded');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
