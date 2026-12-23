/* #1340 M3 — public/node-replacement.js, the replaced-hardware hint on the
 * node pages. Loads the production module into a vm context with a small
 * DOM stub whose innerHTML throws, and checks:
 *   - replacedBy / replaces / both render a "Probably replaced …" line with
 *     a link to the other key's page and the swap date;
 *   - no hint, an empty hint and a non-hex key render nothing;
 *   - a hostile name only reaches a title attribute as text;
 *   - formatDate is injected (default: the ISO date).
 * Plus the wiring: index.html loads it before nodes.js, .eslintrc.json,
 * style.css (CSS variables only), and nodes.js fills the hint slot on the
 * full page, the side pane, the slide-over and the inactive-node page.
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

function makeDoc() {
  function Text(t) { this.nodeType = 3; this._t = String(t); }
  Object.defineProperty(Text.prototype, 'textContent', { get() { return this._t; } });
  function El(tag) { this.tagName = tag.toUpperCase(); this.children = []; this.attrs = {}; this.className = ''; this._text = ''; }
  El.prototype.appendChild = function (c) { this.children.push(c); return c; };
  El.prototype.setAttribute = function (k, v) { this.attrs[k] = String(v); };
  El.prototype.getAttribute = function (k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; };
  Object.defineProperty(El.prototype, 'textContent', {
    get() { return this._text + this.children.map(c => c.textContent).join(''); },
    set(v) { this._text = String(v); this.children = []; },
  });
  Object.defineProperty(El.prototype, 'innerHTML', {
    get() { throw new Error('innerHTML read'); },
    set() { throw new Error('innerHTML written: build the DOM with createElement/textContent'); },
  });
  return { createElement: t => new El(t), createTextNode: t => new Text(t) };
}
function all(el, pred, out) {
  out = out || [];
  if (el.tagName && pred(el)) out.push(el);
  (el.children || []).forEach(c => all(c, pred, out));
  return out;
}

const ctx = { window: {}, console, encodeURIComponent };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(__dirname + '/public/node-replacement.js', 'utf8'), ctx, { filename: 'node-replacement.js' });
const R = ctx.window.NodeReplacement;
const doc = makeDoc();
const OLD = '9ebd5bcc' + 'a'.repeat(56);
const NEW = '2b8a3daf' + 'b'.repeat(56);
const link = (pk, extra) => Object.assign({ publicKey: pk, name: 'DK_Hill_OBS', oldLastSeen: '2026-12-11T21:25:00Z', newFirstSeen: '2026-12-11T21:29:00Z' }, extra || {});

console.log('\n=== #1340 M3 replaced-hardware hint ===');

test('replacedBy: "Probably replaced by <new> on <date>", linking the new key', () => {
  const el = R.render({ replacedBy: link(NEW) }, { doc });
  assert.ok(el, 'rendered');
  assert.strictEqual(el.className, 'node-replacement');
  assert.strictEqual(el.getAttribute('role'), 'note');
  const lines = all(el, e => e.className === 'node-replacement-line');
  assert.strictEqual(lines.length, 1);
  assert.strictEqual(lines[0].getAttribute('data-kind'), 'replacedBy');
  assert.strictEqual(lines[0].textContent, 'Probably replaced by 2b8a3daf… on 2026-12-11');
  const a = all(el, e => e.tagName === 'A')[0];
  assert.strictEqual(a.getAttribute('href'), '#/nodes/' + NEW);
  assert.strictEqual(a.getAttribute('title'), 'DK_Hill_OBS · ' + NEW);
  assert.match(el.textContent, /Not confirmed/);
  // The rule's strongest condition is said where the hint is seen (#1514 F4).
  assert.match(el.textContent, /old key has been silent for at least 3 days/);
});

test('replaces: "Probably replaced <old> on <date>", linking the old key', () => {
  const el = R.render({ replaces: link(OLD) }, { doc });
  const lines = all(el, e => e.className === 'node-replacement-line');
  assert.strictEqual(lines.length, 1);
  assert.strictEqual(lines[0].getAttribute('data-kind'), 'replaces');
  assert.strictEqual(lines[0].textContent, 'Probably replaced 9ebd5bcc… on 2026-12-11');
  assert.strictEqual(all(el, e => e.tagName === 'A')[0].getAttribute('href'), '#/nodes/' + OLD);
});

test('both (the middle of three keys): two lines, replacedBy first', () => {
  const el = R.render({ replacedBy: link(NEW), replaces: link(OLD) }, { doc });
  const kinds = all(el, e => e.className === 'node-replacement-line').map(l => l.getAttribute('data-kind'));
  assert.deepStrictEqual(kinds, ['replacedBy', 'replaces']);
});

test('nothing to show: no hint, empty hint, non-hex or short key', () => {
  assert.strictEqual(R.render(null, { doc }), null);
  assert.strictEqual(R.render(undefined, { doc }), null);
  assert.strictEqual(R.render({}, { doc }), null);
  assert.strictEqual(R.render({ replacedBy: link('javascript:alert(1)') }, { doc }), null);
  assert.strictEqual(R.render({ replacedBy: link('abc') }, { doc }), null);
  assert.strictEqual(R.render({ replacedBy: { name: 'x' } }, { doc }), null);
});

test('a hostile name is text in a title attribute, never markup', () => {
  const evil = '<img src=x onerror=alert(1)>';
  const el = R.render({ replacedBy: link(NEW, { name: evil }) }, { doc });
  const a = all(el, e => e.tagName === 'A')[0];
  assert.strictEqual(a.getAttribute('title'), evil + ' · ' + NEW);
  // The visible text is exactly the line and the reason: the name is not in
  // it, and only div and a elements were made (createElement is the only
  // way the stub makes elements; innerHTML throws).
  assert.strictEqual(all(el, e => e.tagName === 'DIV' && e.className === 'node-replacement-line')[0].textContent,
    'Probably replaced by 2b8a3daf… on 2026-12-11');
  assert.deepStrictEqual([...new Set(all(el, () => true).map(e => e.tagName))].sort(), ['A', 'DIV']);
});

test('formatDate is injected; the default is the ISO date', () => {
  const el = R.render({ replaces: link(OLD) }, { doc, formatDate: iso => 'D(' + iso + ')' });
  assert.match(el.textContent, /on D\(2026-12-11T21:29:00Z\)/);
  const el2 = R.render({ replaces: link(OLD, { newFirstSeen: null }) }, { doc });
  assert.match(el2.textContent, /on —/);
});

test('upper-case key from an older server is linked lower case', () => {
  const el = R.render({ replacedBy: link(NEW.toUpperCase()) }, { doc });
  assert.strictEqual(all(el, e => e.tagName === 'A')[0].getAttribute('href'), '#/nodes/' + NEW);
});

// ---- wiring ----
const html = fs.readFileSync(__dirname + '/public/index.html', 'utf8');
const nodesJs = fs.readFileSync(__dirname + '/public/nodes.js', 'utf8');
const css = fs.readFileSync(__dirname + '/public/style.css', 'utf8');

test('index.html loads node-replacement.js before nodes.js', () => {
  const a = html.indexOf('src="node-replacement.js?v=__BUST__"');
  const b = html.indexOf('src="nodes.js?v=__BUST__"');
  assert.ok(a > 0 && b > a, 'order');
});

test('.eslintrc.json declares NodeReplacement', () => {
  const rc = JSON.parse(fs.readFileSync(__dirname + '/.eslintrc.json', 'utf8'));
  assert.strictEqual(rc.globals.NodeReplacement, 'readonly');
});

test('style.css: the hint rules use CSS variables, no hard-coded colours', () => {
  const rules = css.split('\n').filter(l => l.startsWith('.node-replacement'));
  assert.ok(rules.length >= 3, 'rules present');
  rules.forEach(r => assert.ok(!/#[0-9a-f]{3,8}\b|rgb\(/i.test(r), 'hard-coded colour in: ' + r));
});

test('nodes.js fills the slot on the full page, side pane, slide-over and inactive page', () => {
  assert.strictEqual((nodesJs.match(/fillReplacementSlot\(body, nodeData\)/g) || []).length, 1, 'full page');
  assert.strictEqual((nodesJs.match(/fillReplacementSlot\(panel, data\)/g) || []).length, 1, 'side pane');
  assert.strictEqual((nodesJs.match(/closeSheetOnLink\(fillReplacementSlot\(body, data\)\)/g) || []).length, 1, 'slide-over');
  assert.strictEqual((nodesJs.match(/fillReplacementSlot\(body, e && e\.body\)/g) || []).length, 1, 'inactive page');
  assert.ok((nodesJs.match(/node-replacement-slot/g) || []).length >= 5, 'slots in the templates');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
