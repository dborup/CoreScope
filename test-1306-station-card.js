#!/usr/bin/env node
/* #1306 M1 — the read-only station card: unit tests for the pure model
 * and the DOM builder in public/station-card.js, and the DOM badge in
 * public/owner-badge.js. The real production files are loaded into a vm
 * context with a small fake DOM (no copies of the code under test).
 *
 * Covers: the row order and grouping, every empty-row case (no row is ever
 * a "—"), the owner height only for antennaSource 'owner', a stale answer,
 * the cover thumbnail (an unknown coverPhotoId gives none), the verified
 * and self-reported footers, a hostile public contact or model name ending
 * up as text only, the viewer line for each viewer, which claim form a
 * viewer gets, the hidden-identity rule (#1023/#743 404s), and
 * OwnerBadge.badgeEl / iconId; the footer and the gallery caption in the
 * app's one date format (Account.dateText), and the gallery's focus when a
 * theme-refresh's move reopens it (review PR#1333 F1, F7). */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const PUB = path.join(__dirname, 'public');
const FILES = ['antenna-height.js', 'admin-key.js', 'hardware.js', 'station-photos.js', 'antenna-claims.js', 'owner-badge.js', 'station-card.js', 'account.js']
  .map((f) => path.join(PUB, f));
const HW_ENTRIES = JSON.parse(fs.readFileSync(path.join(__dirname, 'internal', 'channelregistry', 'hardware', 'catalogue.json'), 'utf8')).entries;

// ── A small fake DOM: enough for createElement(NS), attributes, text and
// events. innerHTML throws, so a builder that uses it fails loudly. ──────
class Node {
  constructor(tag, ns) {
    this.tagName = String(tag).toUpperCase();
    this.namespaceURI = ns || 'http://www.w3.org/1999/xhtml';
    this.children = [];
    this.attrs = {};
    this.listeners = {};
    this.hidden = false;
    this._text = '';
    this.parentNode = null;
    this.style = {};
    const self = this;
    this.classList = {
      add: (...c) => { const s = new Set(self.className.split(' ').filter(Boolean)); c.forEach((x) => s.add(x)); self.className = [...s].join(' '); },
      remove: (...c) => { self.className = self.className.split(' ').filter((x) => x && !c.includes(x)).join(' '); },
      contains: (c) => self.className.split(' ').includes(c),
      toggle: (c, on) => { if (on === undefined) on = !self.classList.contains(c); if (on) self.classList.add(c); else self.classList.remove(c); return on; },
    };
  }
  get className() { return this.attrs.class || ''; }
  set className(v) { this.attrs.class = String(v); }
  get id() { return this.attrs.id || ''; }
  set id(v) { this.attrs.id = String(v); }
  get title() { return this.attrs.title || ''; }
  set title(v) { this.attrs.title = String(v); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  hasAttribute(k) { return k in this.attrs; }
  removeAttribute(k) { delete this.attrs[k]; }
  appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; }
  removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentNode = null; return c; }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  get firstChild() { return this.children[0] || null; }
  get childNodes() { return this.children; }
  get textContent() { return this.tagName === '#TEXT' ? this._text : this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { this.children.forEach((c) => { c.parentNode = null; }); this.children = []; if (v !== '' && v != null) { const t = new Node('#text'); t._text = String(v); t.parentNode = this; this.children.push(t); } }
  set innerHTML(v) { throw new Error('innerHTML used: ' + v); }
  get innerHTML() { throw new Error('innerHTML read'); }
  addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
  fire(t, ev) { (this.listeners[t] || []).forEach((fn) => fn(Object.assign({ type: t, target: this, preventDefault() {} }, ev || {}))); }
  showModal() { this.open = true; this.attrs.open = ''; }
  close() { this.open = false; delete this.attrs.open; this.fire('close'); }
  focus() {}
}
function fakeDom() {
  return {
    createElement: (t) => new Node(t),
    createElementNS: (ns, t) => new Node(t, ns),
    createTextNode: (t) => { const n = new Node('#text'); n._text = String(t); return n; },
  };
}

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
const OB = W.OwnerBadge;
const AC = W.AntennaClaims;
const SP = W.MCStationPhotos;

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
const PHOTO_ID = 'c'.repeat(16);
const PHOTO = { id: PHOTO_ID, width: 800, height: 600, approvedAt: Date.UTC(2026, 11, 13, 12) };
const APPROVED_AT = Date.UTC(2026, 11, 13, 12); // 13 Dec 2026, noon UTC: the same day in every time zone used here
const FULL = {
  hardware: 'heltec-v3', antennaType: 'yagi', gainDbi: 9, azimuthDeg: 135, beamwidthDeg: 40,
  txPowerDbm: 27.5, cableLossDb: 1.5, power: ['solar', 'battery'], batteryWh: 33.3, solarW: 20,
  installation: 'mast', contactPublic: 'OZ1ABC'
};
const OWNER_H = { antennaM: 18.5, antennaSource: 'owner', assumed: false };
const VERIFIED = { public_key: PK, role: 'repeater', ownerTier: 'verified', ownerSince: '2026-11-30T08:15:00Z' };
const SELF = { public_key: PK, role: 'repeater', ownerTier: 'self_reported' };
const NONE = { public_key: PK, role: 'repeater' };
const st = (details, extra) => Object.assign({ details, approvedAt: APPROVED_AT, stale: false, photos: [] }, extra || {});
// The app's one date format (account.js), in this process's locale.
const DAY = W.Account.dateText(APPROVED_AT);

function deps() {
  return { stationView: AC.stationView, coverPhoto: SP.popupPhoto, tier: OB.tier, caveat: OB.tooltip, dateText: W.Account.dateText };
}
const model = (station, antenna, node, entries) => SC.cardModel(station, antenna, entries === undefined ? HW_ENTRIES : entries, node || VERIFIED, deps());
const rowsOf = (m) => m.rows.map((r) => [r.key, r.value]);

console.log('#1306 M1 — the station card');

test('the rows in drawn order, the antenna row with type · gain · direction · owner height', () => {
  const m = model(st(FULL), OWNER_H);
  eq(m.rows.map((r) => r.key), ['hardware', 'antenna', 'radio', 'power', 'installation', 'contact']);
  eq(rowsOf(m), [
    ['hardware', 'Heltec v3 · ESP32-S3 · SX1262'],
    ['antenna', 'Yagi · 9.0 dBi · 135° (SE) · 40° beam · 18.5 m above ground'],
    ['radio', '27.5 dBm at the antenna port · cable loss 1.5 dB · ≈ 35.0 dBm EIRP'],
    ['power', 'Solar + Battery · 33.3 Wh battery · 20.0 W solar panel'],
    ['installation', 'Mast'],
    ['contact', 'OZ1ABC'],
  ]);
  eq(m.rows.map((r) => r.label), ['Hardware', 'Antenna', 'Radio', 'Power', 'Installation', 'Owner contact']);
  eq(m.rows.map((r) => r.icon), ['ph-cpu', 'ph-broadcast', 'ph-radio', 'ph-lightning', 'ph-buildings', 'ph-envelope-simple']);
});

test('every public value the Station block had is in the card (no label is dropped)', () => {
  const sv = AC.stationView(st(FULL), HW_ENTRIES);
  const text = rowsOf(model(st(FULL), null)).map((r) => r[1]).join(' | ');
  for (const row of sv.rows) assert.ok(text.includes(row[1]), row[0] + ' "' + row[1] + '" missing from ' + text);
  // Each card row label is known: a new stationView label would fail here.
  for (const row of sv.rows) assert.ok(SC.groupOf(row[0]), 'no card row for the label ' + row[0]);
});

test('empty rows are left out, never shown as "—"', () => {
  eq(rowsOf(model(st({ antennaType: 'omni' }), null)), [['antenna', 'Omni']]);
  eq(rowsOf(model(st({ gainDbi: 6 }), null)), [['antenna', '6.0 dBi']]);
  eq(rowsOf(model(st({ power: ['mains'] }), null)), [['power', 'Mains']]);
  eq(rowsOf(model(st({ contactPublic: 'OZ1ABC' }), null)), [['contact', 'OZ1ABC']]);
  eq(rowsOf(model(st({ hardware: 'no-such-board', antennaType: 'omni' }), null)), [['antenna', 'Omni']]);
  eq(rowsOf(model(st({ antennaType: 'dish' }), OWNER_H)), [['antenna', '18.5 m above ground']], 'an unknown value is not shown');
  assert.strictEqual(model(st({}), null), null);
  assert.strictEqual(model(st({ antennaType: 'dish' }), null), null);
  assert.strictEqual(model(null, null), null);
  assert.strictEqual(model(st(null), { antennaM: 10, antennaSource: 'role-default' }), null);
  const all = model(st(FULL), OWNER_H);
  for (const r of all.rows) assert.ok(r.value && r.value !== '—' && r.value.trim() === r.value, JSON.stringify(r));
});

test('the height is in the card only when the owner gave it', () => {
  for (const src of ['dsm-estimate', 'role-default', 'operator-node', 'operator-role', '', undefined]) {
    eq(rowsOf(model(st({ antennaType: 'omni' }), { antennaM: 22, antennaSource: src })), [['antenna', 'Omni']], String(src));
  }
  eq(rowsOf(model(st(null), OWNER_H)), [['antenna', '18.5 m above ground']]);
  eq(rowsOf(model(null, { antennaM: 12, antennaSource: 'owner' })), [['antenna', '12 m above ground']]);
  for (const bad of [NaN, Infinity, '18', null]) {
    assert.strictEqual(model(null, { antennaM: bad, antennaSource: 'owner' }), null, String(bad));
  }
  assert.strictEqual(SC.ownerHeight(OWNER_H), '18.5 m above ground');
  assert.strictEqual(SC.ownerHeight({ antennaM: 18.5, antennaSource: 'dsm-estimate' }), '');
});

test('a stale answer gives no detail rows and no photo', () => {
  const stale = st(FULL, { stale: true, photos: [PHOTO], coverPhotoId: PHOTO_ID });
  assert.strictEqual(model(stale, null), null);
  const m = model(stale, OWNER_H);
  eq(rowsOf(m), [['antenna', '18.5 m above ground']], 'the owner height alone');
  assert.strictEqual(m.cover, null);
  assert.strictEqual(m.footer.approvedAt, null, 'no confirmed date from a stale answer');
});

test('the cover thumbnail: the coverPhotoId when it is one of the photos; an unknown id gives none', () => {
  const m = model(st({ antennaType: 'omni' }, { photos: [PHOTO], coverPhotoId: PHOTO_ID }), null);
  eq(m.cover, PHOTO);
  eq(m.photos, [PHOTO]);
  assert.strictEqual(model(st({ antennaType: 'omni' }, { photos: [PHOTO], coverPhotoId: 'd'.repeat(16) }), null).cover, null);
  assert.strictEqual(model(st({ antennaType: 'omni' }, { photos: [PHOTO] }), null).cover, null);
  assert.strictEqual(model(st({ antennaType: 'omni' }, { photos: [], coverPhotoId: PHOTO_ID }), null).cover, null);
  // A photo alone (no detail row) still makes a card with its thumbnail.
  const only = model(st({}, { photos: [PHOTO], coverPhotoId: PHOTO_ID }), null);
  assert.ok(only && only.cover && only.rows.length === 0);
});

test('the verified footer: given by the owner, confirmed on the day', () => {
  const f = model(st(FULL), null, VERIFIED).footer;
  eq(f, { tier: 'verified', approvedAt: APPROVED_AT, text: 'Given by the node owner · confirmed ' + DAY, caveat: '' });
  eq(model(st(FULL), null, NONE).footer, { tier: '', approvedAt: APPROVED_AT, text: 'Given by the node owner · confirmed ' + DAY, caveat: '' });
  eq(model(st(FULL, { approvedAt: null }), null, NONE).footer.text, 'Given by the node owner');
  eq(model(st(FULL), null, Object.assign({}, VERIFIED, { ownerTier: 'admin' })).footer.tier, '', 'an unknown tier is no tier');
});

test('the self-reported footer: "Self-reported by the owner" with the caveat', () => {
  const f = model(st(FULL), null, SELF).footer;
  assert.strictEqual(f.tier, 'self_reported');
  assert.strictEqual(f.text, 'Self-reported by the owner');
  assert.strictEqual(f.caveat, OB.tooltip(SELF));
  assert.ok(/has not checked this itself/.test(f.caveat), f.caveat);
});

test('the footer and the gallery caption share the app\'s one date format (Account.dateText; review PR#1333 F7)', () => {
  assert.ok(/13/.test(DAY) && /Dec/.test(DAY) && /2026/.test(DAY) && !/\d+\/\d+/.test(DAY), 'not the day, month name and year: ' + DAY);
  assert.strictEqual(SC.fmtDay, undefined, 'the card has its own date formatter again');
  const m = model(st({ antennaType: 'omni' }, { photos: [PHOTO], coverPhotoId: PHOTO_ID }), null);
  const host = render(m);
  assert.ok(byTestId(host, 'station-card-footer')[0].textContent.startsWith('Given by the node owner · confirmed ' + DAY));
  byTestId(host, 'station-card-thumb')[0].fire('click');
  const cap = find(byTestId(host, 'station-card-gallery')[0], (n) => /ac-photo-caption/.test(n.className || ''))[0];
  assert.strictEqual(cap.textContent, 'Confirmed by the owner, ' + DAY);
  const noDate = model(st(FULL, { approvedAt: null }), null, NONE, undefined);
  assert.strictEqual(noDate.footer.text, 'Given by the node owner', 'no date, no "confirmed"');
  for (const src of ['station-card.js', 'station-photos.js']) {
    assert.ok(!/toLocaleDateString|MONTHS/.test(fs.readFileSync(path.join(PUB, src), 'utf8')), src + ' has its own date formatter');
  }
});

test('the viewer line: sign in when signed out, link when signed in, nothing for the owner or an unowned node', () => {
  const v = (link, signedIn, accountsOn) => ({ link, signedIn, accountsOn: accountsOn !== false });
  const d = { tier: OB.tier, claimHref: OB.claimHref };
  eq(SC.viewerLine(VERIFIED, v(null, false), d), { text: 'Is this your node?', linkText: 'Sign in to manage it', href: '#/account' });
  eq(SC.viewerLine(SELF, v(null, false), d), { text: 'Is this your node?', linkText: 'Sign in to manage it', href: '#/account' });
  eq(SC.viewerLine(VERIFIED, v(null, true), d), { text: 'Is this your node?', linkText: 'Link it in your account', href: '#/account?tab=links&node=' + PK });
  assert.strictEqual(SC.viewerLine(VERIFIED, v({ pubkey: PK, tier: 'verified' }, true), d), null, 'the owner');
  assert.strictEqual(SC.viewerLine(NONE, v(null, false), d), null, 'no owner: the claim button instead');
  assert.strictEqual(SC.viewerLine(VERIFIED, v(null, false, false), d), null, 'accounts off: no account to sign in to');
  assert.strictEqual(SC.viewerLine(VERIFIED, null, d), null);
});

test('the claim form: never on a verified node, folded on a self-reported or unowned one, the owner keeps Save', () => {
  assert.strictEqual(SC.claimForm(VERIFIED, null, OB.tier), 'none');
  assert.strictEqual(SC.claimForm(SELF, null, OB.tier), 'folded');
  assert.strictEqual(SC.claimForm(NONE, null, OB.tier), 'folded');
  assert.strictEqual(SC.claimForm(Object.assign({}, NONE, { ownerTier: 'bogus' }), null, OB.tier), 'folded');
  for (const n of [VERIFIED, SELF, NONE]) assert.strictEqual(SC.claimForm(n, { pubkey: PK, tier: 'verified' }, OB.tier), 'owner');
});

test('the hidden-identity rule: a 404 from /antenna or /station hides the section; 503 (terrain off) does not', () => {
  assert.strictEqual(SC.answersHidden(404, 200), true);
  assert.strictEqual(SC.answersHidden(200, 404), true);
  assert.strictEqual(SC.answersHidden(404, 0), true);
  assert.strictEqual(SC.answersHidden(503, 200), false);
  assert.strictEqual(SC.answersHidden(503, 0), false, 'details off: no /station');
  assert.strictEqual(SC.answersHidden(200, 500), false);
  assert.strictEqual(SC.answersHidden(0, 0), false);
});

// ── The DOM builder ───────────────────────────────────────────────────────
function render(m, node) {
  const host = W.document.createElement('div');
  SC.renderCard(host, m, { pubkey: PK, node: node || VERIFIED, badgeEl: OB.badgeEl, photoUrl: SP.photoUrl, renderPhotos: SP.renderPhotos });
  return host;
}

test('renderCard: one row per model row, icons from the sprite by constant id, values as text', () => {
  const host = render(model(st(FULL), OWNER_H));
  const card = byTestId(host, 'station-card')[0];
  assert.ok(card, 'no card');
  const rows = byTestId(card, 'station-card-row');
  eq(rows.map((r) => r.getAttribute('data-row')), ['hardware', 'antenna', 'radio', 'power', 'installation', 'contact']);
  const uses = find(card, (n) => n.tagName === 'USE').map((u) => u.getAttribute('href'));
  eq(uses.slice(0, 6), ['/icons/phosphor-sprite.svg#ph-cpu', '/icons/phosphor-sprite.svg#ph-broadcast', '/icons/phosphor-sprite.svg#ph-radio',
    '/icons/phosphor-sprite.svg#ph-lightning', '/icons/phosphor-sprite.svg#ph-buildings', '/icons/phosphor-sprite.svg#ph-envelope-simple']);
  for (const s of find(card, (n) => n.tagName === 'SVG')) assert.strictEqual(s.getAttribute('aria-hidden'), 'true');
  assert.strictEqual(byTestId(card, 'station-card-contact')[0].textContent, 'OZ1ABC');
  assert.strictEqual(byTestId(card, 'station-card-thumb').length, 0, 'no cover, no thumbnail');
});

test('renderCard: a hostile public contact and model name stay text', () => {
  const XSS = '<img src=x onerror=alert(1)>';
  const hostile = st({ hardware: 'other', hardwareModel: XSS, contactPublic: XSS, installation: 'other', installationNote: XSS });
  const host = render(model(hostile, null));
  const card = byTestId(host, 'station-card')[0];
  assert.ok(card.textContent.includes('Other · ' + XSS), card.textContent);
  assert.strictEqual(byTestId(card, 'station-card-contact')[0].textContent, XSS);
  assert.strictEqual(find(card, (n) => n.tagName === 'IMG').length, 0, 'an element was made from a value');
  for (const n of find(card, () => true)) for (const k of Object.keys(n.attrs)) assert.ok(!/^on/i.test(k), 'an on* attribute: ' + k);
});

test('renderCard: the footer with the verified badge, or the self badge and caveat', () => {
  const v = byTestId(render(model(st(FULL), null, VERIFIED), VERIFIED), 'station-card')[0];
  const vf = byTestId(v, 'station-card-footer')[0];
  assert.ok(vf.textContent.startsWith('Given by the node owner · confirmed ' + DAY), vf.textContent);
  const vb = byTestId(vf, 'station-card-badge')[0];
  assert.ok(vb && vb.classList.contains('owner-badge-verified') && vb.textContent === 'Verified owner');
  assert.strictEqual(byTestId(v, 'station-card-caveat').length, 0);

  const s = byTestId(render(model(st(FULL), null, SELF), SELF), 'station-card')[0];
  const sf = byTestId(s, 'station-card-footer')[0];
  assert.ok(sf.textContent.startsWith('Self-reported by the owner'), sf.textContent);
  const sb = byTestId(sf, 'station-card-badge')[0];
  assert.ok(sb && sb.classList.contains('owner-badge-self') && sb.textContent === 'Owner');
  assert.strictEqual(byTestId(s, 'station-card-caveat')[0].textContent, OB.tooltip(SELF));

  const n = byTestId(render(model(st(FULL), null, NONE), NONE), 'station-card')[0];
  assert.strictEqual(byTestId(n, 'station-card-badge').length, 0, 'no owner, no badge');
});

test('renderCard: the cover thumbnail opens the photo gallery in a dialog', () => {
  const m = model(st({ antennaType: 'omni' }, { photos: [PHOTO], coverPhotoId: PHOTO_ID }), null);
  const host = render(m);
  const thumb = byTestId(host, 'station-card-thumb')[0];
  assert.ok(thumb && thumb.tagName === 'BUTTON', 'the thumbnail is a button');
  assert.strictEqual(thumb.getAttribute('type'), 'button');
  assert.ok(/gallery|photo/i.test(thumb.getAttribute('aria-label')), thumb.getAttribute('aria-label'));
  const img = find(thumb, (n) => n.tagName === 'IMG')[0];
  assert.strictEqual(img.src, '/api/nodes/' + PK + '/photo/' + PHOTO_ID + '.jpg?size=thumb');
  assert.strictEqual(byTestId(host, 'station-card-gallery').length, 0, 'the gallery is built on the first tap only');
  thumb.fire('click');
  const dlg = byTestId(host, 'station-card-gallery')[0];
  assert.ok(dlg && dlg.tagName === 'DIALOG' && dlg.open, 'the gallery dialog is open');
  assert.strictEqual(byTestId(dlg, 'ac-photos').length, 1, 'the gallery holds the photos');
  const close = byTestId(dlg, 'station-card-gallery-close')[0];
  close.fire('click');
  assert.ok(!dlg.open, 'Close closes it');
  thumb.fire('click');
  assert.strictEqual(byTestId(host, 'station-card-gallery').length, 1, 'one dialog, reused');
});

test('renderCard: Esc in the gallery closes the dialog only, never the node page behind it', () => {
  const m = model(st({ antennaType: 'omni' }, { photos: [PHOTO], coverPhotoId: PHOTO_ID }), null);
  const host = render(m);
  byTestId(host, 'station-card-thumb')[0].fire('click');
  const dlg = byTestId(host, 'station-card-gallery')[0];
  let stopped = false, prevented = false;
  dlg.fire('keydown', { key: 'Escape', stopPropagation() { stopped = true; }, preventDefault() { prevented = true; } });
  assert.ok(stopped, 'Esc reached the document: the node page goes back to the list (nodes.js _nodesEsc)');
  assert.ok(!prevented, 'Esc must still close the dialog natively');
  let other = false;
  dlg.fire('keydown', { key: 'Enter', stopPropagation() { other = true; } });
  assert.ok(!other, 'another key is left alone');
});

test('renderCard: a close that the theme-refresh move reopens at once keeps the focus in the gallery (review PR#1333 F1)', () => {
  const m = model(st({ antennaType: 'omni' }, { photos: [PHOTO], coverPhotoId: PHOTO_ID }), null);
  const host = render(m);
  const thumb = byTestId(host, 'station-card-thumb')[0];
  let focused = 0;
  thumb.focus = () => { focused++; };
  thumb.fire('click');
  const dlg = byTestId(host, 'station-card-gallery')[0];
  // adopt() closes and reopens it; the close event is queued and arrives
  // with the dialog open again.
  dlg.fire('close');
  assert.strictEqual(focused, 0, 'the focus left the reopened gallery for the thumbnail');
  dlg.close();
  assert.strictEqual(focused, 1, 'a real close does not return the focus to the thumbnail');
});

test('renderCard: a malformed cover gives no thumbnail', () => {
  const m = model(st({ antennaType: 'omni' }, { photos: [PHOTO], coverPhotoId: PHOTO_ID }), null);
  const host = W.document.createElement('div');
  SC.renderCard(host, m, { pubkey: 'not-a-key', node: VERIFIED, badgeEl: OB.badgeEl, photoUrl: SP.photoUrl, renderPhotos: SP.renderPhotos });
  assert.strictEqual(byTestId(host, 'station-card-thumb').length, 0);
});

// ── OwnerBadge.badgeEl / iconId ───────────────────────────────────────────
test('OwnerBadge.iconId: the seal for verified, the user-check for self, nothing otherwise', () => {
  assert.strictEqual(OB.iconId(VERIFIED), 'ph-seal-check');
  assert.strictEqual(OB.iconId(SELF), 'ph-user-check');
  for (const n of [NONE, { ownerTier: 'bogus' }, null]) assert.strictEqual(OB.iconId(n), '');
});

test('OwnerBadge.badgeEl: a DOM badge with label and tooltip; null for an unknown tier', () => {
  const b = OB.badgeEl(VERIFIED);
  assert.strictEqual(b.tagName, 'SPAN');
  assert.ok(b.classList.contains('owner-badge') && b.classList.contains('owner-badge-verified'));
  assert.strictEqual(b.getAttribute('data-owner-tier'), 'verified');
  assert.strictEqual(b.title, OB.tooltip(VERIFIED));
  assert.strictEqual(b.textContent, 'Verified owner');
  assert.strictEqual(find(b, (n) => n.tagName === 'USE')[0].getAttribute('href'), '/icons/phosphor-sprite.svg#ph-seal-check');
  const s = OB.badgeEl(SELF);
  assert.ok(s.classList.contains('owner-badge-self') && s.textContent === 'Owner');
  assert.strictEqual(find(s, (n) => n.tagName === 'USE')[0].getAttribute('href'), '/icons/phosphor-sprite.svg#ph-user-check');
  for (const n of [NONE, { ownerTier: 'bogus' }, { ownerTier: '<b>' }, null, undefined]) assert.strictEqual(OB.badgeEl(n), null, JSON.stringify(n));
});

test('the HTML helpers are unchanged by the DOM builder (header still a link with the same icon)', () => {
  assert.ok(OB.header(VERIFIED).includes('#ph-seal-check'));
  assert.ok(OB.header(SELF).includes('#ph-user-check'));
  assert.strictEqual(OB.header(NONE), '');
});

// ── AccountStation.viewer: who is looking, from the account boot only ──────
async function viewerTests() {
  const ctx = { console, Promise, Math, JSON, Object, Array, String, Number, Date, encodeURIComponent };
  ctx.window = ctx;
  vm.createContext(ctx);
  const f = path.join(PUB, 'account-station.js');
  vm.runInContext(fs.readFileSync(f, 'utf8'), ctx, { filename: f });
  const AS = ctx.AccountStation;
  const link = { pubkey: PK, tier: 'verified' };
  const acct = (o) => Object.assign({ boot: () => Promise.resolve(), enabled: () => true, signedIn: () => false, linkFor: () => null }, o);
  const cases = [
    ['no account module', undefined, { accountsOn: false, signedIn: false, link: null }],
    ['accounts off', acct({ enabled: () => false, signedIn: () => true, linkFor: () => link }), { accountsOn: false, signedIn: false, link: null }],
    ['signed out', acct({}), { accountsOn: true, signedIn: false, link: null }],
    ['signed in, not an owner', acct({ signedIn: () => true }), { accountsOn: true, signedIn: true, link: null }],
    ['the owner', acct({ signedIn: () => true, linkFor: (k) => (k === PK ? link : null) }), { accountsOn: true, signedIn: true, link }],
    ['boot failed', acct({ boot: () => Promise.reject(new Error('x')), linkFor: () => link }), { accountsOn: false, signedIn: false, link: null }],
  ];
  for (const [name, A, want] of cases) {
    try {
      ctx.Account = A;
      eq(await AS.viewer(PK), want, name);
      // ownerLink stays the link alone (#1018 M2d).
      eq(await AS.ownerLink(PK), want.link, name + ' (ownerLink)');
      passed++; console.log('  ✓ AccountStation.viewer: ' + name);
    } catch (e) { failed++; console.error('  ✗ AccountStation.viewer: ' + name + '\n    ' + (e && e.stack || e)); }
  }
}

viewerTests().then(() => {
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
});
