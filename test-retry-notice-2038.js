/* #2038 — public/retry-notice.js, the shared "Try again": the real file in
 * vm.createContext with tests/fake-dom.js. */
'use strict';
const assert = require('assert');
const { makeDoc, loadPublic } = require('./tests/fake-dom');

let passed = 0, failed = 0;
function t(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); } catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

function setup() {
  const win = loadPublic('retry-notice.js');
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.isConnected = true;
  host.replaceChildren = function () { this.children = []; for (const c of arguments) this.appendChild(c); };
  const origCreate = doc.createElement;
  doc.createElement = (tag) => { const e = origCreate(tag); e.focus = function () { doc.activeElement = e; }; return e; };
  return { RN: win.RetryNotice, doc, host };
}
const find = (el, cls) => (el.className.split(/\s+/).includes(cls) ? el : el.children.map((c) => find(c, cls)).find(Boolean));

t('draws the plain text and a "Try again" button of the shared look', () => {
  const { RN, doc, host } = setup();
  const btn = RN.show(host, 'Observers could not be loaded.', () => {}, doc);
  assert.strictEqual(btn.textContent, 'Try again');
  assert.ok(btn.className.split(/\s+/).includes('btn') && btn.className.split(/\s+/).includes('retry-notice-btn'));
  assert.strictEqual(find(host, 'retry-notice-text').textContent, 'Observers could not be loaded.');
  assert.strictEqual(find(host, 'retry-notice').attrs.role, 'alert');
});
t('the text is set as text, never as markup', () => {
  const { RN, doc, host } = setup();
  RN.show(host, '<img src=x onerror=1>', () => {}, doc);
  assert.strictEqual(find(host, 'retry-notice-text').textContent, '<img src=x onerror=1>');
});
t('a press calls onRetry once and disables the button', () => {
  const { RN, doc, host } = setup();
  let n = 0;
  const btn = RN.show(host, 'x', () => { n++; }, doc);
  btn.fire('click');
  btn.fire('click');
  assert.strictEqual(n, 1);
  assert.strictEqual(btn.disabled, true);
});
t('the keyboard on the button: the next notice takes the focus', () => {
  const { RN, doc, host } = setup();
  const b1 = RN.show(host, 'x', () => {}, doc);
  doc.activeElement = b1;
  b1.fire('click');
  const b2 = RN.show(host, 'x', () => {}, doc);
  assert.notStrictEqual(b2, b1);
  assert.strictEqual(doc.activeElement, b2);
});
t('a mouse press does not steal the focus', () => {
  const { RN, doc, host } = setup();
  const b1 = RN.show(host, 'x', () => {}, doc);
  doc.activeElement = null;
  b1.fire('click');
  const b2 = RN.show(host, 'x', () => {}, doc);
  assert.notStrictEqual(doc.activeElement, b2);
});
t('took(): true once after a keyboard retry that worked, else false', () => {
  const { RN, doc, host } = setup();
  const b1 = RN.show(host, 'x', () => {}, doc);
  doc.activeElement = b1;
  b1.fire('click');
  assert.strictEqual(RN.took(host), true);
  assert.strictEqual(RN.took(host), false);
});
t('a host that left the page is not drawn into', () => {
  const { RN, doc, host } = setup();
  host.isConnected = false;
  assert.strictEqual(RN.show(host, 'x', () => {}, doc), null);
  assert.strictEqual(host.children.length, 0);
});
t('a second notice replaces the first', () => {
  const { RN, doc, host } = setup();
  RN.show(host, 'one', () => {}, doc);
  RN.show(host, 'two', () => {}, doc);
  assert.strictEqual(host.children.length, 1);
  assert.strictEqual(find(host, 'retry-notice-text').textContent, 'two');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
