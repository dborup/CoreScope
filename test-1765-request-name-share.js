#!/usr/bin/env node
/* #1765 — Analytics › Requests: how much of a row a name must account for.
 * The server decides; the page needs no change. This test loads the real
 * public files into one vm context (no copies) and checks:
 *   1. a sender row the server left without a name, but with a name at one
 *      of its receivers, shows that name in Asks most, and nothing in
 *      Probable name;
 *   2. a row with the server's name shows it once, on the row;
 *   3. the docs and config.example.json name the setting and its default,
 *      and the guide has the table of what decides a name.
 *
 * Usage: node test-1765-request-name-share.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function eq(a, b, m) { const x = JSON.stringify(a), y = JSON.stringify(b); assert.ok(x === y, (m ? m + ': ' : '') + x + ' !== ' + y); }

const ctx = { console, Math, JSON, Object, Array, String, Number, isFinite, Intl, URLSearchParams, location: { hash: '' } };
ctx.window = ctx;
vm.createContext(ctx);
for (const f of ['url-state.js', 'node-requests.js', 'analytics-requests.js']) {
  const p = path.join(__dirname, 'public', f);
  vm.runInContext(fs.readFileSync(p, 'utf8'), ctx, { filename: p });
}
const AR = ctx.AnalyticsRequests;
const read = f => fs.readFileSync(path.join(__dirname, f), 'utf8');

const K = (b, fill) => b + fill.repeat(31);
const ONE = { pubkey: K('ef', '05'), name: 'One sided', knownExit: false, matchedBy: 'login-prefix' };
// ef: 120 of its 1,226 requests named at 11, none at 12 (the issue's case).
function data(withName) {
  const row = { prefix: 'ef', requests: 1226, requestsPerDay: 1226, floodShare: 1, airtimeMsPerDay: 1000, receivers: 2,
    topReceivers: [
      { prefix: '12', requests: 1106, nodes: [], nodeCount: 0, ambiguous: false },
      { prefix: '11', requests: 120, nodes: [{ pubkey: K('11', '20'), name: 'Hill', role: 'repeater' }], nodeCount: 1, ambiguous: false, sender: ONE },
    ] };
  if (withName) row.name = Object.assign({ receivers: 1, requests: 120 }, ONE);
  return { windowDays: 1, coverageHours: 24, incomplete: false, rowLimit: 50,
    senders: { total: 1, rows: [row] }, receivers: { total: 0, rows: [] } };
}

test('a row without a name shows the name at its receiver', () => {
  const ef = AR.buildModel(data(false), AR.parseView({})).rows[0];
  assert.strictEqual(ef.name, null, 'no row name');
  assert.strictEqual(ef.most[0].name, null, 'the receiver without a login names nobody');
  eq(ef.most[1].name, { lead: 'probably', names: [{ name: 'One sided', href: '#/nodes/' + K('ef', '05'), knownExit: false }] });
});

// The server names this row only at a setting of 9 or less (120 of 1,226).
test('a row with a name shows it once, on the row', () => {
  const ef = AR.buildModel(data(true), AR.parseView({})).rows[0];
  eq(ef.name.link, { name: 'One sided', href: '#/nodes/' + K('ef', '05'), knownExit: false });
  eq(ef.name.scope, 'for 1 of the 2 receiver prefixes it asks, 120 of 1,226 requests');
  assert.strictEqual(ef.most[1].name, null);
});

test('docs and config.example.json name the setting', () => {
  const ex = JSON.parse(read('config.example.json')).repeaterRequestStats;
  assert.strictEqual(ex.nameMinSharePercent, 50);
  assert.ok(/nameMinSharePercent/.test(ex._comment), 'example comment');
  assert.ok(/\| `nameMinSharePercent` \| `50` \|/.test(read('docs/user-guide/configuration.md')), 'configuration table row');
  const guide = read('docs/user-guide/analytics.md');
  const names = guide.slice(guide.indexOf('**Names** follow the rule'), guide.indexOf('**Hidden nodes.**'));
  for (const s of ['The whole period counted', 'A login before the first request', '`windowDays`', '`listRequestersFromPerDay`', '`nameMinSharePercent`', 'All receivers that give a name agree']) {
    assert.ok(names.includes('| ' + s), 'guide table: ' + s);
  }
  const spec = read('docs/api-spec.md');
  assert.ok(/nameMinSharePercent: 50/.test(spec) && /repeaterRequestStats\.nameMinSharePercent` \(default 50\)/.test(spec), 'api-spec');
  assert.ok(/nameMinSharePercent \(default 50\)/.test(read('cmd/server/openapi.go')), 'OpenAPI');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
