/**
 * #1114 M3 — unit tests for the Summary section helpers of
 * public/account-owners-admin.js (Tools → Node owners, ?view=summary),
 * loaded into a vm context:
 *
 *   1. parseView: ?view=summary is the summary, ?view=telemetry the
 *      telemetry section (gateway telemetry), anything else the list;
 *   2. changeText: each kind of recent change, and an unknown kind;
 *   3. photosHeading: the pending photos with both counts;
 *   4. the new CSS uses variables only.
 *
 * Usage: node test-1114-m3-owners-admin.js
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

const ctx = { console, Date, JSON, Math, encodeURIComponent, decodeURIComponent, location: { hash: '' } };
ctx.window = ctx;
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', 'account-owners-admin.js'), 'utf8'), ctx, { filename: 'account-owners-admin.js' });
const A = ctx.AccountOwnersAdmin;

console.log('\n=== #1114 M3 owner summary (account-owners-admin.js) ===\n');

test('parseView: ?view=summary or ?view=telemetry only', () => {
  assert.strictEqual(A.parseView('#/tools/node-owners?view=summary'), 'summary');
  assert.strictEqual(A.parseView('#/tools/node-owners?view=telemetry'), 'telemetry');
  assert.strictEqual(A.parseView('#/tools/node-owners?filter=all&view=telemetry&x=1'), 'telemetry');
  assert.strictEqual(A.parseView('#/tools/node-owners?filter=all&view=summary'), 'summary');
  assert.strictEqual(A.parseView('#/tools/node-owners?view=summary&x=1'), 'summary');
  for (const h of ['', '#/tools/node-owners', '#/tools/node-owners?filter=objections', '#/tools/node-owners?view=summaryX',
    '#/tools/node-owners?view=links', '#/tools/node-owners?xview=summary', '#/tools/node-owners?view=telemetryX', undefined, null]) {
    assert.strictEqual(A.parseView(h), 'links', String(h));
  }
});

test('changeText: links made, links ended, station edits', () => {
  assert.strictEqual(A.changeText({ kind: 'linked', tier: 'verified', method: 'manual' }), 'Linked · verified · code in the name');
  assert.strictEqual(A.changeText({ kind: 'linked', tier: 'self_reported', method: 'admin_login' }),
    'Linked · admin login (self-reported) · admin login');
  assert.strictEqual(A.changeText({ kind: 'link_ended', status: 'removed', endedBy: 'admin' }), 'Link ended · removed by admin');
  assert.strictEqual(A.changeText({ kind: 'link_ended', status: 'left' }), 'Link ended · left');
  assert.strictEqual(A.changeText({ kind: 'station_edit', via: 'link' }), 'Station details saved · by an owner');
  assert.strictEqual(A.changeText({ kind: 'station_edit', via: 'advert' }), 'Station details saved · code in the name');
  assert.strictEqual(A.changeText({ kind: 'later_kind' }), 'later_kind');
  assert.strictEqual(A.changeText(null), 'change');
});

test('photosHeading: the photo and node counts', () => {
  assert.strictEqual(A.photosHeading({ count: 3, nodes: 2 }), 'Pending photos (3 on 2 nodes)');
  assert.strictEqual(A.photosHeading({ count: 1, nodes: 1 }), 'Pending photos (1 on 1 node)');
  assert.strictEqual(A.photosHeading({ count: 0, nodes: 0 }), 'Pending photos (0)');
  assert.strictEqual(A.photosHeading(undefined), 'Pending photos (0)');
});

test('the summary CSS uses variables, no hardcoded colour', () => {
  const css = fs.readFileSync(path.join(__dirname, 'public', 'account.css'), 'utf8');
  const rules = css.split('\n').filter((l) => /^\.owners-summary/.test(l));
  assert.ok(rules.length >= 2, 'the summary rules');
  for (const r of rules) assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i.test(r), r);
});

test('the summary draws with textContent: no HTML sink in the module', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public', 'account-owners-admin.js'), 'utf8');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(src));
});

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
