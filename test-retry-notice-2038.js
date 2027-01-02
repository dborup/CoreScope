/* #2038 — public/retry-notice.js, the shared "Try again": the real file in
 * vm.createContext with tests/fake-dom.js. */
'use strict';
const assert = require('assert');
const { makeDoc, loadPublic } = require('./tests/fake-dom');

// #2015: the shared runner waits for the async showIn() test.
const { createRunner } = require('./scripts/awaited-test-runner');
const runner = createRunner();
const t = runner.test;

function setup() {
  const win = loadPublic('retry-notice.js');
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.ownerDocument = doc;
  host.isConnected = true;
  host.replaceChildren = function () { this.children = []; for (const c of arguments) this.appendChild(c); };
  const origCreate = doc.createElement;
  doc.createElement = (tag) => { const e = origCreate(tag); e.ownerDocument = doc; e.focus = function () { doc.activeElement = e; }; return e; };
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

t('landed(): moves the focus to the host when the keyboard was on Try again', () => {
  const { RN, doc, host } = setup();
  host.focus = function () { doc.activeElement = host; };
  const b1 = RN.show(host, 'x', () => {}, doc);
  doc.activeElement = b1;
  b1.fire('click');
  assert.strictEqual(RN.landed(host), true);
  assert.strictEqual(doc.activeElement, host);
  assert.strictEqual(host.tabIndex, -1);
  assert.strictEqual(RN.landed(host), false);
});
t('landed(): a mouse press leaves the focus alone', () => {
  const { RN, doc, host } = setup();
  host.focus = function () { doc.activeElement = host; };
  const b1 = RN.show(host, 'x', () => {}, doc);
  doc.activeElement = null;
  b1.fire('click');
  assert.strictEqual(RN.landed(host), false);
  assert.notStrictEqual(doc.activeElement, host);
});
t('moveFocus(): the keyboard\'s place follows a retry that redraws a larger host', () => {
  const { RN, doc, host } = setup();
  const outer = doc.createElement('div');
  outer.appendChild(host); // the box sits inside the host that is redrawn
  const b1 = RN.show(host, 'x', () => {}, doc);
  doc.activeElement = b1;
  b1.fire('click');
  RN.moveFocus(host, outer);
  assert.strictEqual(RN.took(host), false);
  assert.strictEqual(RN.took(outer), true);
});
t('showIn(): a failure after a keyboard press takes the focus; a load that works lands it on the outer host', async () => {
  const { RN, doc, host } = setup();
  const outer = doc.createElement('div');
  outer.appendChild(host); // the box sits inside the host that is redrawn
  outer.focus = function () { doc.activeElement = outer; };
  let works = false;
  const again = () => { if (!works) RN.showIn(host, outer, 'x', again); return Promise.resolve(); };
  const b1 = RN.showIn(host, outer, 'x', again);
  doc.activeElement = b1;
  b1.fire('click');
  await Promise.resolve(); await Promise.resolve();
  const b2 = find(host, 'retry-notice').children[1];
  assert.notStrictEqual(b2, b1);
  assert.strictEqual(doc.activeElement, b2, 'the next Try again has the focus');
  works = true;
  b2.fire('click');
  await Promise.resolve(); await Promise.resolve();
  assert.strictEqual(doc.activeElement, outer, 'the focus is in the page');
});

// F7 (PR 2046 review): a retry never takes focus the visitor has moved, and
// leaves no flag behind for a later notice on the same host.
function elsewhere(doc) {
  const other = doc.createElement('button');
  doc.body.appendChild(other);
  return other;
}
t('the keyboard moved elsewhere after the press: the next notice leaves it there', () => {
  const { RN, doc, host } = setup();
  const b1 = RN.show(host, 'x', () => {}, doc);
  doc.activeElement = b1;
  b1.fire('click');
  const other = elsewhere(doc);
  doc.activeElement = other;
  RN.show(host, 'x', () => {}, doc);
  assert.strictEqual(doc.activeElement, other);
});
t('the keyboard moved elsewhere after the press: took() and landed() are false and leave it there', () => {
  const { RN, doc, host } = setup();
  host.focus = function () { doc.activeElement = host; };
  const other = elsewhere(doc);
  for (const read of [(h) => RN.took(h), (h) => RN.landed(h)]) {
    const b1 = RN.show(host, 'x', () => {}, doc);
    doc.activeElement = b1;
    b1.fire('click');
    doc.activeElement = other;
    assert.strictEqual(read(host), false);
    assert.strictEqual(doc.activeElement, other);
  }
});
t('no flag is left behind: a later notice or load on the same host does not take the focus', () => {
  const { RN, doc, host } = setup();
  host.focus = function () { doc.activeElement = host; };
  const other = elsewhere(doc);
  const b1 = RN.show(host, 'x', () => {}, doc);
  doc.activeElement = b1;
  b1.fire('click');
  doc.activeElement = other;
  RN.show(host, 'x', () => {}, doc);    // the retry failed while the focus was elsewhere
  doc.activeElement = doc.body;         // later the focus is free again
  const b3 = RN.show(host, 'x', () => {}, doc);
  assert.notStrictEqual(doc.activeElement, b3, 'a later notice took the focus');
  assert.strictEqual(RN.landed(host), false, 'a later load took the focus');
  assert.strictEqual(doc.activeElement, doc.body);
});

runner.finish().then((code) => process.exit(code));
