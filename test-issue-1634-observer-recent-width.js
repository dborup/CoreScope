/* #1634: the observer page's Recent Packets table must fit its card on a
 * phone. It uses the same mechanism as Direct Neighbors on the same page:
 * a .table-fluid-wrap around the table, data-priority on each column and
 * TableResponsive.register on the table, so RSSI and Hops go behind
 * "+N hidden" at <= 768 px and a revealed table scrolls inside the wrapper.
 *
 * Runs the real public/observer-detail.js in vm.createContext and calls
 * window.renderRecentPackets with a stubbed #obsRecentPackets element.
 *
 * OBS_DETAIL_SRC=<file> runs the same checks against another copy (used to
 * show the tests fail on the pre-fix file).
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const assert = require('assert');

const SRC = process.env.OBS_DETAIL_SRC || 'public/observer-detail.js';

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}

// A container whose innerHTML is kept as a string; #obsRecentTable exists
// only once the rendered HTML carries that id, like the real DOM.
function makeCtx() {
  const container = { innerHTML: '', listeners: {}, addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); } };
  const table = { id: 'obsRecentTable' };
  const registered = [];
  const ctx = {
    window: { addEventListener: () => {}, dispatchEvent: () => {} },
    document: {
      readyState: 'complete',
      createElement: () => ({ id: '', textContent: '', innerHTML: '' }),
      head: { appendChild: () => {} },
      getElementById: (id) => {
        if (id === 'obsRecentPackets') return container;
        if (id === 'obsRecentTable') return /id="obsRecentTable"/.test(container.innerHTML) ? table : null;
        return null;
      },
      addEventListener: () => {},
      querySelectorAll: () => [],
      querySelector: () => null,
    },
    console, Date, Math, Array, Object, String, Number, Boolean, JSON, Promise,
    setInterval: () => 0, clearInterval: () => {},
    setTimeout: () => 0,
    encodeURIComponent, decodeURIComponent,
  };
  ctx.registerPage = () => {};
  ctx.timeAgo = (iso) => 'TIME_AGO(' + iso + ')';
  ctx.escapeHtml = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
  ctx.Chart = function () { return { destroy() {} }; };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/observer-neighbor-report.js', 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(SRC, 'utf8'), ctx);
  ctx.window.TableResponsive = { register: (t) => registered.push(t) };
  return { ctx, container, table, registered };
}

const PACKETS = [
  { id: 1, hash: 'abcdef0123456789', timestamp: '2026-12-24T10:00:00Z', payload_type: 5, snr: 7.25, rssi: -98, path_json: '["AA","BB"]', decoded_json: '{}' },
  { id: 2, hash: '', timestamp: '2026-12-24T09:59:00Z', payload_type: 4, snr: null, rssi: null, path_json: '[]', decoded_json: '{}' },
];

function render() {
  const env = makeCtx();
  if (typeof env.ctx.window.renderRecentPackets !== 'function') {
    throw new Error('window.renderRecentPackets is not exposed');
  }
  env.ctx.window.renderRecentPackets(PACKETS);
  return env;
}

function headers(html) {
  const thead = (html.match(/<thead>([\s\S]*?)<\/thead>/) || [])[1] || '';
  return [...thead.matchAll(/<th\b([^>]*)>([\s\S]*?)<\/th>/g)].map((m) => ({
    attrs: m[1],
    label: m[2].trim(),
    prio: (m[1].match(/data-priority="(\d+)"/) || [])[1] || null,
  }));
}

console.log('\n=== #1634 — observer page Recent Packets fits a phone ===');

test('the table sits inside a .table-fluid-wrap (scrolls inside the card, not the page)', () => {
  const { container } = render();
  const html = container.innerHTML.trim();
  assert.ok(/^<div class="table-fluid-wrap"><table\b/.test(html),
    'expected the table to be the first child of <div class="table-fluid-wrap">; got ' + html.slice(0, 80));
  assert.ok(/<\/table><\/div>$/.test(html), 'the wrapper must close right after the table');
});

test('the table carries id="obsRecentTable" for TableResponsive', () => {
  const { container } = render();
  assert.ok(/<table class="data-table" id="obsRecentTable"/.test(container.innerHTML));
});

test('every column has a data-priority; RSSI and Hops drop at <= 768 px (5), the rest stay (1)', () => {
  const { container } = render();
  const ths = headers(container.innerHTML);
  assert.deepStrictEqual(ths.map((t) => t.label), ['Time', 'Type', 'Hash', 'SNR', 'RSSI', 'Hops', '']);
  assert.deepStrictEqual(ths.map((t) => t.prio), ['1', '1', '1', '1', '5', '5', '1']);
});

test('the View path column stays visible (priority 1) so the button is reachable on a phone', () => {
  const { container } = render();
  const last = headers(container.innerHTML).pop();
  assert.strictEqual(last.prio, '1');
  assert.ok(container.innerHTML.includes('data-view-path="abcdef0123456789"'));
});

test('TableResponsive.register runs once, on the rendered table', () => {
  const { registered, table } = render();
  assert.strictEqual(registered.length, 1);
  assert.strictEqual(registered[0], table);
});

test('rows keep their content: 7 cells, values unchanged', () => {
  const { container } = render();
  const firstRow = (container.innerHTML.match(/<tr style="cursor:pointer"[\s\S]*?<\/tr>/) || [])[0] || '';
  const tds = [...firstRow.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1].trim());
  assert.strictEqual(tds.length, 7);
  assert.strictEqual(tds[0], 'TIME_AGO(2026-12-24T10:00:00Z)');
  assert.strictEqual(tds[1], 'Channel Msg');
  assert.strictEqual(tds[2], 'abcdef0123');
  assert.strictEqual(tds[3], '7.3');
  assert.strictEqual(tds[4], '-98');
  assert.strictEqual(tds[5], '2');
});

test('no packets: the empty note, no table and no register call', () => {
  const env = makeCtx();
  env.ctx.window.renderRecentPackets([]);
  assert.ok(/No recent packets/.test(env.container.innerHTML));
  assert.strictEqual(env.registered.length, 0);
});

test('without TableResponsive the table still renders (no throw)', () => {
  const env = makeCtx();
  delete env.ctx.window.TableResponsive;
  env.ctx.window.renderRecentPackets(PACKETS);
  assert.ok(/id="obsRecentTable"/.test(env.container.innerHTML));
});

console.log(`\n${'='.repeat(40)}`);
console.log(`#1634 Recent Packets width tests: ${passed} passed, ${failed} failed`);
console.log(`${'='.repeat(40)}\n`);
if (failed > 0) process.exit(1);
