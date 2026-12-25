'use strict';
/* #1726: with request statistics off (/api/config/client requestStats
 * false), the node page draws no "Requests from the mesh" section and asks
 * no /nodes/{pk}/requests: the walk saw a 404 and a console error on every
 * repeater's page. The real public/node-requests.js in a vm context. */
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, 'public', 'node-requests.js'), 'utf8');

function load(win) {
  const ctx = { Intl, console, window: win, document: fakeDocument() };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx, { filename: 'node-requests.js' });
  return win.NodeRequests;
}

function fakeDocument() {
  const el = (tag) => ({
    tagName: tag, children: [], dataset: {}, attrs: {}, hidden: false, textContent: '', className: '', id: '',
    append(...c) { this.children.push(...c); }, replaceChildren(...c) { this.children = c; },
    setAttribute(k, v) { this.attrs[k] = v; }, contains() { return false; }, closest() { return null; },
  });
  return { createElement: el, createTextNode: (t) => ({ textContent: t }), activeElement: null };
}

const repeater = { role: 'repeater', public_key: 'ab'.repeat(32) };

let passed = 0;
function test(name, fn) { fn(); passed++; console.log('  ok ' + name); }

test('off: no section and no request', () => {
  const asked = [];
  const win = { MC_REQUEST_STATS: false };
  const NR = load(win);
  const section = NR.create(repeater, (p) => { asked.push(p); return new Promise(() => {}); });
  assert.equal(section, null);
  assert.deepEqual(asked, []);
  assert.equal(NR.enabled(), false);
});

for (const [label, value] of [['on', true], ['before the client config has answered', undefined]]) {
  test(label + ': the section asks /requests once, as before', () => {
    const asked = [];
    const win = {};
    if (value !== undefined) win.MC_REQUEST_STATS = value;
    const NR = load(win);
    const section = NR.create(repeater, (p) => { asked.push(p); return new Promise(() => {}); });
    assert.notEqual(section, null);
    assert.deepEqual(asked, ['/nodes/' + repeater.public_key + '/requests']);
    assert.equal(NR.enabled(), true);
  });
}

console.log('test-1726-request-stats-off: ' + passed + ' passed');
