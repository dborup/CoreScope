/**
 * #1170 smoke F1, F2, I2 — unit tests for the account pages' focus and
 * date helpers in public/account.js, loaded into a vm context with a small
 * fake DOM (tests/fake-dom.js, extended here with what the helpers use).
 *
 *   F1 landFocus(scope, target): after a re-render took focus away it lands
 *      on the target, else the first status line that says something (a
 *      live region), else the first heading, made focusable with
 *      tabindex="-1"; focus on a live element elsewhere is left alone;
 *   F2 openConfirm(scope, opener, question, action): the box goes right
 *      after its opener (inside the opener's list item, else after the
 *      opener's row of buttons), focus moves to Keep, Escape and Keep close
 *      it and give focus back to the opener; one box at a time; Escape is
 *      ignored while the request runs; built without HTML strings;
 *   I2 dateText(ms): day, month name and year, never the all-number form;
 *      the account modules (passkeys, companions, links) all use it;
 *   and the wiring in account.js: every account-page re-render ends in
 *   refocus, the three confirm callers pass their opener, no static
 *   #acctConfirm placeholder is left.
 *
 * Usage: node test-1170-account-a11y.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const { El } = require('./tests/fake-dom');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

// ── A DOM just big enough for the helpers ─────────────────────────────
class Node2 extends El {
  get nextSibling() { const p = this.parentNode; if (!p) return null; return p.children[p.children.indexOf(this) + 1] || null; }
  insertBefore(c, ref) {
    if (!ref) return this.appendChild(c);
    if (c.parentNode) c.parentNode.removeChild(c);
    c.parentNode = this;
    this.children.splice(this.children.indexOf(ref), 0, c);
    return c;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  get isConnected() { let n = this; while (n.parentNode) n = n.parentNode; return n === this.ownerDocument; }
  get id() { return this.attrs.id || ''; }
  set id(v) { this.attrs.id = String(v); }
  matches(sel) {
    return sel.split(',').map((s) => s.trim()).some((s) => {
      if (s[0] === '.') return this.classList.contains(s.slice(1));
      if (s[0] === '#') return this.attrs.id === s.slice(1);
      return this.tagName === s.toUpperCase();
    });
  }
  closest(sel) { for (let n = this; n && n.matches; n = n.parentNode) if (n.matches(sel)) return n; return null; }
  querySelectorAll(sel) { return this.all().slice(1).filter((e) => e.matches(sel)); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  getElementById(id) { return this.querySelector('#' + id); }
  focus() { this.ownerDocument.activeElement = this; this.focused = (this.focused || 0) + 1; }
  set innerHTML(_v) { throw new Error('innerHTML used: build the DOM with createElement/textContent'); }
}
function makeDoc() {
  const doc = new Node2('#document');
  doc.ownerDocument = doc;
  doc.createElement = (t) => { const e = new Node2(t); e.ownerDocument = doc; return e; };
  doc.body = doc.createElement('body');
  doc.appendChild(doc.body);
  doc.activeElement = doc.body;
  return doc;
}
function key(el, k) { return el.fire('keydown', { key: k, target: el }); }

function load() {
  const doc = makeDoc();
  const ctx = { document: doc, console, Date, JSON, Math, Promise, encodeURIComponent, isFinite };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const f of ['account.js', 'account-passkeys.js', 'account-identities.js', 'account-links.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', f), 'utf8'), ctx, { filename: f });
  }
  return { ctx, doc, A: ctx.Account };
}

// The signed-in account page, reduced to what the helpers see.
function accountPage(doc) {
  const page = doc.createElement('div'); page.className = 'acct-page';
  doc.body.appendChild(page);
  const card = doc.createElement('section'); card.className = 'acct-card'; page.appendChild(card);
  const h1 = doc.createElement('h1'); h1.textContent = 'Your account'; card.appendChild(h1);
  const status = doc.createElement('p'); status.className = 'acct-status'; status.setAttribute('aria-live', 'polite'); card.appendChild(status);
  const list = doc.createElement('ul'); card.appendChild(list);
  const li = doc.createElement('li'); list.appendChild(li);
  const liActions = doc.createElement('div'); liActions.className = 'acct-actions'; li.appendChild(liActions);
  const rm = doc.createElement('button'); rm.textContent = 'Remove'; liActions.appendChild(rm);
  const zone = doc.createElement('div'); zone.className = 'acct-actions acct-danger-zone'; card.appendChild(zone);
  const del = doc.createElement('button'); del.textContent = 'Delete account'; zone.appendChild(del);
  const after = doc.createElement('p'); after.textContent = 'after the zone'; card.appendChild(after);
  return { page, card, h1, status, li, liActions, rm, zone, del, after };
}

console.log('\n=== #1170 F1/F2/I2 account focus and dates (account.js) ===\n');

// ── F1 ────────────────────────────────────────────────────────────────

test('F1 landFocus: no status said anything → the heading, made focusable with tabindex -1', () => {
  const { doc, A } = load();
  const p = accountPage(doc);
  assert.strictEqual(typeof A.landFocus, 'function', 'Account.landFocus is exported');
  const got = A.landFocus(p.page);
  assert.strictEqual(got, p.h1);
  assert.strictEqual(doc.activeElement, p.h1, 'focus is on the heading');
  assert.strictEqual(p.h1.getAttribute('tabindex'), '-1');
});

test('F1 landFocus: a status line that says something (the outcome) wins over the heading', () => {
  const { doc, A } = load();
  const p = accountPage(doc);
  p.status.textContent = 'Passkey added. You can now sign in with it.';
  assert.strictEqual(A.landFocus(p.page), p.status);
  assert.strictEqual(doc.activeElement, p.status);
  assert.strictEqual(p.status.getAttribute('tabindex'), '-1');
  assert.strictEqual(p.status.getAttribute('aria-live'), 'polite', 'the outcome stays a live region');
});

test('F1 landFocus: an explicit target wins; an existing tabindex is kept', () => {
  const { doc, A } = load();
  const p = accountPage(doc);
  p.status.textContent = 'something';
  p.after.setAttribute('tabindex', '0');
  assert.strictEqual(A.landFocus(p.page, p.after), p.after);
  assert.strictEqual(p.after.getAttribute('tabindex'), '0');
});

test('F1 landFocus: a button target is focused without tabindex -1, so it stays in the Tab order', () => {
  const { doc, A } = load();
  const p = accountPage(doc);
  assert.strictEqual(A.landFocus(p.page, p.rm), p.rm);
  assert.strictEqual(doc.activeElement, p.rm);
  assert.strictEqual(p.rm.getAttribute('tabindex'), null, 'no tabindex on a natively focusable button');
});

test('F1 landFocus: whitespace-only status lines are not an outcome', () => {
  const { doc, A } = load();
  const p = accountPage(doc);
  p.status.textContent = '   ';
  assert.strictEqual(A.landFocus(p.page), p.h1);
});

test('F1 landFocus: focus on a live element elsewhere (the nav, a field) is left alone', () => {
  const { doc, A } = load();
  const p = accountPage(doc);
  const nav = doc.createElement('a'); doc.body.appendChild(nav);
  nav.focus();
  assert.strictEqual(A.landFocus(p.page), null);
  assert.strictEqual(doc.activeElement, nav);
  assert.strictEqual(p.h1.getAttribute('tabindex'), null, 'nothing touched');
});

test('F1 landFocus: focus on an element the re-render removed counts as dropped', () => {
  const { doc, A } = load();
  const p = accountPage(doc);
  p.rm.focus();
  p.li.remove(); // the re-render took the focused button away
  assert.strictEqual(A.landFocus(p.page), p.h1);
});

// ── F2 ────────────────────────────────────────────────────────────────

test('F2 openConfirm: inside the opener\'s list item, right after its buttons; focus on Keep', () => {
  const { doc, A } = load();
  const p = accountPage(doc);
  p.rm.focus();
  const c = A.openConfirm(p.page, p.rm, 'Remove the passkey “<b>x</b>”?', 'Remove passkey');
  assert.strictEqual(c.box.parentNode, p.li, 'the box is in the opener\'s list item');
  assert.strictEqual(p.liActions.nextSibling, c.box, 'right after the opener\'s row');
  assert.strictEqual(c.box.id, 'acctConfirm');
  assert.strictEqual(doc.activeElement, c.no, 'focus is on the safe choice');
  assert.strictEqual(c.no.textContent, 'Keep');
  assert.strictEqual(c.yes.textContent, 'Remove passkey');
  assert.strictEqual(c.box.querySelector('p').textContent, 'Remove the passkey “<b>x</b>”?', 'the question is text, never markup');
  assert.strictEqual(c.box.getAttribute('role'), 'group');
  const q = c.box.querySelector('p');
  assert.ok(q.id && c.box.getAttribute('aria-labelledby') === q.id, 'the group is named by the question');
  assert.strictEqual(c.line.getAttribute('aria-live'), 'polite');
  assert.strictEqual(c.line.getAttribute('data-testid'), 'account-confirm-status');
  assert.strictEqual(c.yes.getAttribute('data-testid'), 'account-confirm-yes');
});

test('F2 openConfirm: outside a list, right after the opener\'s row of buttons', () => {
  const { doc, A } = load();
  const p = accountPage(doc);
  const c = A.openConfirm(p.page, p.del, 'Delete?', 'Delete account');
  assert.strictEqual(c.box.parentNode, p.card);
  assert.strictEqual(p.zone.nextSibling, c.box, 'after the danger zone, before what follows it');
  assert.strictEqual(c.box.nextSibling, p.after);
});

test('F2 openConfirm: Escape closes and gives focus back to the opener', () => {
  const { doc, A } = load();
  const p = accountPage(doc);
  const c = A.openConfirm(p.page, p.del, 'Delete?', 'Delete account');
  const e = key(c.box, 'Escape');
  assert.ok(!c.box.isConnected, 'the box is gone');
  assert.strictEqual(doc.activeElement, p.del, 'focus is back on the opener');
  assert.ok(e.defaultPrevented, 'Escape is consumed');
  key(c.box, 'Escape'); // a second Escape on the closed box does nothing
  assert.strictEqual(doc.activeElement, p.del);
});

test('F2 openConfirm: other keys do nothing; Keep closes and gives focus back', () => {
  const { doc, A } = load();
  const p = accountPage(doc);
  const c = A.openConfirm(p.page, p.rm, 'Remove?', 'Remove passkey');
  key(c.box, 'Enter'); key(c.box, 'a');
  assert.ok(c.box.isConnected);
  c.no.click();
  assert.ok(!c.box.isConnected);
  assert.strictEqual(doc.activeElement, p.rm);
});

test('F2 openConfirm: Escape is ignored while the request runs', () => {
  const { doc, A } = load();
  const p = accountPage(doc);
  const c = A.openConfirm(p.page, p.del, 'Delete?', 'Delete account');
  c.busy(true);
  assert.ok(c.yes.disabled && c.no.disabled);
  key(c.box, 'Escape');
  assert.ok(c.box.isConnected, 'still open while busy');
  c.busy(false);
  key(c.box, 'Escape');
  assert.ok(!c.box.isConnected);
});

test('F2 openConfirm: one box at a time; a gone opener is not focused', () => {
  const { doc, A } = load();
  const p = accountPage(doc);
  const a = A.openConfirm(p.page, p.rm, 'Remove?', 'Remove passkey');
  const b = A.openConfirm(p.page, p.del, 'Delete?', 'Delete account');
  assert.ok(!a.box.isConnected, 'the first box is gone');
  assert.strictEqual(p.page.querySelectorAll('.acct-confirm').length, 1);
  p.zone.remove();
  const before = p.del.focused || 0;
  key(b.box, 'Escape');
  assert.strictEqual(p.del.focused || 0, before, 'no focus on a detached opener');
});

// ── I2 ────────────────────────────────────────────────────────────────

const DAY = Date.UTC(2026, 11, 5, 12);
const MONTHS = /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b/;

test('I2 dateText: day, month name and year; never the all-number form', () => {
  const { A } = load();
  assert.strictEqual(typeof A.dateText, 'function', 'Account.dateText is exported');
  const s = A.dateText(DAY);
  assert.ok(/\bDec\b/.test(s) && /\b5\b/.test(s) && /\b2026\b/.test(s), s);
  assert.ok(!/\d+[/.-]\d+/.test(s), 'no all-number date: ' + s);
  assert.strictEqual(A.dateText(0), '');
  assert.strictEqual(A.dateText(NaN), '');
  assert.strictEqual(A.dateText(undefined), '');
  // The same helper as the account's owned-nodes list (#1018 M2a) used.
  assert.strictEqual(A.dateText(DAY), new Date(DAY).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }));
});

test('I2 the account modules show their dates with Account.dateText', () => {
  const { ctx, A } = load();
  const want = A.dateText(DAY);
  assert.strictEqual(ctx.AccountPasskeys.addedText(DAY), 'Added ' + want);
  assert.strictEqual(ctx.AccountPasskeys.lastUsedText(DAY), 'Last used ' + want);
  assert.strictEqual(ctx.AccountIdentities.lastSignInText({ lastLoginAt: DAY }), 'Last sign-in ' + want);
  for (const s of [ctx.AccountPasskeys.addedText(DAY), ctx.AccountIdentities.lastSignInText({ lastLoginAt: DAY })]) {
    assert.ok(MONTHS.test(s) && !/\d+[/.-]\d+/.test(s), s);
  }
});

test('I2 no account page formats a bare toLocaleDateString() any more; one helper', () => {
  for (const f of ['account.js', 'account-passkeys.js', 'account-identities.js', 'account-links.js']) {
    const src = fs.readFileSync(path.join(__dirname, 'public', f), 'utf8');
    assert.ok(!/toLocaleDateString\(\)/.test(src), f + ' still has a bare toLocaleDateString()');
    if (f !== 'account.js') assert.ok(!/toLocaleDateString/.test(src), f + ' has its own date formatter');
  }
});

// ── Wiring in account.js ──────────────────────────────────────────────

test('wiring: every re-render ends in refocus, the confirm callers pass their opener, no static box', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public', 'account.js'), 'utf8');
  // renderSigned went with M1b (#1172): the signed sign-in goes straight
  // to renderConfirm; its failure path lands focus itself (below).
  for (const fn of ['renderChoose', 'renderCode', 'renderConfirm', 'renderAccount']) {
    const m = new RegExp('function ' + fn + '\\([^)]*\\) \\{([\\s\\S]*?)\\n  \\}\\n').exec(src);
    assert.ok(m, fn + ' found');
    assert.ok(/refocus\(el\)/.test(m[1]), fn + ' calls refocus(el)');
  }
  assert.ok(!/id="acctConfirm"/.test(src), 'no static #acctConfirm placeholder');
  assert.strictEqual((src.match(/confirmStep\(/g) || []).length, 5, 'function + 4 callers');
  assert.ok(/confirmStep\(opener, /.test(src) && /confirmStep\(this, 'End every session/.test(src) && /confirmStep\(this, 'Delete your account/.test(src), 'each caller passes its opener');
  const pk = fs.readFileSync(path.join(__dirname, 'public', 'account-passkeys.js'), 'utf8');
  const ids = fs.readFileSync(path.join(__dirname, 'public', 'account-identities.js'), 'utf8');
  assert.ok(/deps\.confirmRemove\(k, rm\)/.test(pk), 'passkeys pass the Remove button');
  assert.ok(/deps\.confirmRemove\(id, rm\)/.test(ids), 'companions pass the Remove button');
  assert.ok(/function signInWithDevice[\s\S]*?busy\(false\);[\s\S]*?refocus\(el, text \? null : opener\)/.test(src), 'the device sign-in lands focus after a failure');
  assert.ok(/function viaDevice[\s\S]*?landFocus\(add, text \? status : opener\)/.test(ids), 'adding by signature lands focus after a failure');
  assert.ok(/function poll\([\s\S]*?replaceChild\(again, cancel\)[\s\S]*?landFocus\(add, status\)/.test(ids), 'a refusal after the queue lands focus on the add status line (PR#1190 N1)');
});

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
