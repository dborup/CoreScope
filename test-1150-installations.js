#!/usr/bin/env node
/* #1150 — unit tests for the 13 grouped installations and the note under
 * Other in public/antenna-claims.js: the real production file loaded into
 * a vm context with a minimal DOM whose innerHTML throws (every string
 * reaches the page as text). The browser flow at 375x560 on the real
 * ingestor and server is test-1150-installations-e2e.js. */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = __dirname;
const FILES = ['antenna-height.js', 'admin-key.js', 'hardware.js', 'station-photos.js', 'antenna-claims.js']
  .map((f) => path.join(ROOT, 'public', f));

const GROUPS = [
  ['Outdoor on a building', [['roof', 'Roof'], ['chimney', 'Chimney'], ['wall', 'Wall / facade'], ['balcony', 'Balcony']]],
  ['Indoor', [['attic', 'Attic / under the roof'], ['window', 'Window'], ['indoor', 'Indoor']]],
  ['High places', [['mast', 'Mast'], ['tower', 'Tower / tall structure'], ['tree', 'Tree']]],
  ['Mobile', [['vehicle', 'Vehicle (car, boat)'], ['portable', 'Portable']]],
  ['Other', [['other', 'Other']]],
];
const VALUES = GROUPS.flatMap((g) => g[1].map((o) => o[0]));

function fakeDom() {
  function Node(tag) {
    this.tagName = tag.toUpperCase(); this.children = []; this.attrs = {}; this._text = ''; this.className = '';
    this.hidden = false; this.listeners = {}; this.value = '';
    this.classList = { add() {}, remove() {}, toggle() {} };
  }
  Node.prototype.appendChild = function (c) { this.children.push(c); c.parentNode = this; return c; };
  Node.prototype.setAttribute = function (k, v) { this.attrs[k] = String(v); };
  Node.prototype.getAttribute = function (k) { return k in this.attrs ? this.attrs[k] : null; };
  Node.prototype.addEventListener = function (t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); };
  Node.prototype.fire = function (t) {
    for (let n = this; n; n = n.parentNode) (n.listeners[t] || []).forEach((fn) => fn({ type: t, target: this }));
  };
  Object.defineProperty(Node.prototype, 'textContent', {
    get() { return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text; },
    set(v) { this.children = []; this._text = String(v); },
  });
  Object.defineProperty(Node.prototype, 'innerHTML', { get() { throw new Error('innerHTML read'); }, set() { throw new Error('innerHTML set'); } });
  return {
    createElement: (t) => new Node(t),
    createTextNode: (t) => { const n = new Node('#text'); n._text = String(t); return n; },
  };
}

function load() {
  const ctx = { console, Promise, Math, JSON, Object, Array, String, Number, encodeURIComponent, URLSearchParams, document: fakeDom() };
  ctx.window = ctx; ctx.setTimeout = setTimeout; ctx.clearTimeout = clearTimeout;
  vm.createContext(ctx);
  for (const f of FILES) vm.runInContext(fs.readFileSync(f, 'utf8'), ctx, { filename: f });
  return ctx.AntennaClaims;
}

const AC = load();
let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e && e.stack || e)); }
}
const eq = (a, b, m) => assert.strictEqual(JSON.stringify(a), JSON.stringify(b), m);
const find = (n, pred, out = []) => { if (pred(n)) out.push(n); (n.children || []).forEach((c) => find(c, pred, out)); return out; };
const DET = (o) => ({ details: Object.assign({ op: 'set', antennaType: '', gainRaw: '', power: {}, installation: '', contactPublic: '', contactAdmin: '' }, o) });

console.log('#1150 — installations');

test('the groups and values, in order', () => {
  eq(AC.INSTALLATION_GROUPS, GROUPS);
  eq(AC.INSTALLATIONS.map((o) => o[0]), VALUES);
  assert.strictEqual(VALUES.length, 13);
});

test('the picker: Not given first, 5 optgroups, 13 options, built as text', () => {
  const p = AC.installationPicker();
  const sel = p.select;
  assert.strictEqual(sel.tagName, 'SELECT');
  assert.strictEqual(sel.getAttribute('data-testid'), 'ac-installation');
  assert.strictEqual(sel.children[0].tagName, 'OPTION');
  assert.strictEqual(sel.children[0].textContent, 'Not given');
  assert.strictEqual(sel.children[0].value, '');
  const groups = sel.children.filter((c) => c.tagName === 'OPTGROUP');
  eq(groups.map((g) => g.label), GROUPS.map((g) => g[0]));
  const opts = find(sel, (n) => n.tagName === 'OPTION');
  assert.strictEqual(opts.length, 14);
  eq(opts.slice(1).map((o) => [o.value, o.textContent]), GROUPS.flatMap((g) => g[1]));
  eq(groups.map((g) => g.children.map((o) => o.value)), GROUPS.map((g) => g[1].map((o) => o[0])));
});

test('the note row is hidden unless Other', () => {
  const p = AC.installationPicker();
  assert.strictEqual(p.noteRow.hidden, true, 'hidden at first');
  assert.strictEqual(p.note.getAttribute('maxlength'), '64');
  assert.strictEqual(p.note.getAttribute('data-testid'), 'ac-installation-note');
  for (const v of VALUES) {
    p.select.value = v;
    p.select.fire('change');
    assert.strictEqual(p.noteRow.hidden, v !== 'other', v);
  }
  p.set('other', 'Grain silo');
  assert.strictEqual(p.noteRow.hidden, false);
  eq(p.read(), { installation: 'other', installationNote: 'Grain silo' });
  // A note typed under Other, then another installation: it is not read.
  p.select.value = 'mast';
  p.select.fire('change');
  eq(p.read(), { installation: 'mast', installationNote: '' });
});

test('buildClaimBody sends every value and the note only under Other', () => {
  for (const v of VALUES) eq(AC.buildClaimBody(DET({ installation: v })).body, { details: { installation: v } });
  eq(AC.buildClaimBody(DET({ installation: 'other', installationNote: 'Grain silo' })).body,
    { details: { installation: 'other', installationNote: 'Grain silo' } });
  // Hidden: a note under any other installation is dropped, never sent.
  eq(AC.buildClaimBody(DET({ installation: 'mast', installationNote: 'Grain silo' })).body, { details: { installation: 'mast' } });
  eq(AC.buildClaimBody(DET({ installation: '', installationNote: 'x', gainRaw: '3' })).body, { details: { gainDbi: 3 } });
  eq(AC.buildClaimBody(DET({ installation: 'garage', gainRaw: '3' })).body, { details: { gainDbi: 3 } });
});

test('buildClaimBody refuses an invalid note, never trimming it', () => {
  for (const bad of ['a:b', '<b>', ' x', 'x ', 'a  b', 'x'.repeat(33), 'ø'.repeat(32) + 'x', 'me@x', 'a‮b']) {
    const r = AC.buildClaimBody(DET({ installation: 'other', installationNote: bad }));
    assert.ok(r.error, JSON.stringify(bad) + ' accepted');
    assert.strictEqual(r.field, 'installationNote');
    assert.ok(/^Installation note: /.test(r.error), r.error);
  }
  eq(AC.buildClaimBody(DET({ installation: 'other', installationNote: 'Mast (rør) 2.5/3' })).body.details.installationNote, 'Mast (rør) 2.5/3');
});

test('the view: "Installation: Attic / under the roof", "Other: note" or "Other"', () => {
  const rows = (d) => AC.stationView({ details: d, approvedAt: 1 }, null).rows;
  eq(rows({ installation: 'attic' }), [['Installation', 'Attic / under the roof']]);
  eq(rows({ installation: 'tower' }), [['Installation', 'Tower / tall structure']]);
  eq(rows({ installation: 'other', installationNote: 'Grain silo' }), [['Installation', 'Other: Grain silo']]);
  eq(rows({ installation: 'other' }), [['Installation', 'Other']]);
  // A note without Other is not shown; an unknown value gives no row.
  eq(rows({ installation: 'mast', installationNote: 'x' }), [['Installation', 'Mast']]);
  assert.strictEqual(AC.stationView({ details: { installation: 'garage' }, approvedAt: 1 }, null), null);
});

test('prefill from /station, the note only under Other', () => {
  const pf = (d) => AC.stationPrefill({ details: d });
  assert.strictEqual(pf({ installation: 'other', installationNote: 'Grain silo' }).installationNote, 'Grain silo');
  assert.strictEqual(pf({ installation: 'other', installationNote: 'Grain silo' }).installation, 'other');
  assert.strictEqual(pf({ installation: 'mast', installationNote: 'x' }).installationNote, '');
  assert.strictEqual(pf({ installation: 'vehicle' }).installation, 'vehicle');
  assert.strictEqual(pf({ installation: 'garage' }).installation, '');
});

test('the admin row shows the note as text', () => {
  const XSS = '<img src=x onerror=alert(1)>';
  const li = AC.renderAdminRow({ id: '1150115011501150', pubkey: 'a'.repeat(64), name: 'x', status: 'proven', heightM: null, detailsOp: 'set',
    details: { installation: 'other', installationNote: XSS } });
  assert.ok(li.textContent.includes('Other: ' + XSS), li.textContent);
  assert.strictEqual(find(li, (n) => n.tagName === 'IMG').length, 0);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
