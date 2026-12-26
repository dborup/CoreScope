/* #1787: the node page of a repeater says when another repeater of the
 * Collision Risk list (#1807) shares its first key byte (or first two bytes) and hears the same nodes:
 * one line under Hash Prefix, on the full page, the side pane and the
 * tablet preview (all three render renderHashPrefix). The server sends
 * node.prefix_partners (see cmd/server/prefix_partners.go); nothing is
 * shown without it. Runs the real public/nodes.js in a vm context. */
'use strict';
const assert = require('assert');
const { loadNodes } = require('./sandbox-634-nodes');
const ctx = loadNodes();
const w = ctx.window;
let failed = 0;
function test(name, fn) {
  try { fn(); console.log('  ✅ ' + name); } catch (e) { failed++; console.log('  ❌ ' + name + ': ' + e.message); }
}
console.log('\n=== #1787: node page prefix partners ===');

const k = t => t.padEnd(64, '0');
const self = (extra) => Object.assign({ public_key: k('4911'), name: 'Alpha', role: 'repeater', hash_size: 1 }, extra || {});
const partner = (extra) => Object.assign({ bytes: 1, prefix: '49', public_key: k('4932'), name: 'Bravo',
  dist_km: 1.0, common_neighbors: 8, are_neighbors: true, others: 0 }, extra || {});
const text = html => html.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
const line = (n, table) => {
  const html = w._nodesRenderHashPrefix(n, table);
  const m = html.match(/<(?:tr|dd)[^>]*data-prefix-partners[^>]*>([\s\S]*?)<\/(?:tr|dd)>/);
  return m ? m[1] : null;
};

test('one line names the partner, the distance and the neighbours both hear', () => {
  const l = line(self({ prefix_partners: [partner()] }), true);
  assert.ok(l, 'a prefix-partner line');
  const t = text(l);
  assert.ok(/Shares the 1-byte prefix 49 with Bravo/.test(t), t);
  assert.ok(/1\.0 km away/.test(t), t);
  assert.ok(/8 neighbours in common/.test(t), t);
  assert.ok(/neighbours of each other/.test(t), t);
  assert.ok(/On 2-byte paths the two are told apart/.test(t), 'the second bytes differ (11 vs 32): ' + t);
  assert.ok(l.includes('href="#/nodes/' + k('4932') + '"'), 'links the partner: ' + l);
});

test('the side pane and tablet preview (list form) show the same line', () => {
  const l = line(self({ prefix_partners: [partner()] }), false);
  assert.ok(l && /Shares the 1-byte prefix 49 with Bravo/.test(text(l)), l);
  assert.ok(w._nodesRenderHashPrefix(self({ prefix_partners: [partner()] }), false).includes('<dt'), 'a dt/dd pair');
});

test('several partners: the named one, then "and N more" linking to Hash Issues', () => {
  const l = line(self({ prefix_partners: [partner({ others: 2 })] }), true);
  const t = text(l);
  assert.ok(/and 2 more/.test(t), t);
  assert.ok(/href="#\/analytics\?tab=collisions[^"]*"/.test(l), 'links Hash Issues: ' + l);
  const one = text(line(self({ prefix_partners: [partner({ others: 1 })] }), true));
  assert.ok(/and 1 more\b/.test(one), one);
});

test('each line links Hash Issues at its own prefix size (#1807: bytes=2 on the 2-byte line)', () => {
  const two = partner({ bytes: 2, prefix: '4932', public_key: k('493299'), name: 'Charlie', others: 3 });
  const n = self({ public_key: k('493211'), prefix_partners: [partner({ public_key: k('4932aa') }), two] });
  const html = line(n, true);
  const lines = html.split('</div>');
  const hrefs = l => (l.match(/href="#\/analytics\?[^"]*"/g) || []);
  assert.ok(hrefs(lines[0]).length && hrefs(lines[0]).every(h => /[?&]bytes=1(&|")/.test(h)), lines[0]);
  assert.ok(hrefs(lines[1]).length && hrefs(lines[1]).every(h => /[?&]bytes=2(&|")/.test(h)), lines[1]);
  assert.ok(hrefs(lines[1]).every(h => /tab=collisions/.test(h) && /section=collisionRiskSection/.test(h)), lines[1]);
});

test('a single partner still links Hash Issues', () => {
  assert.ok(/href="#\/analytics\?tab=collisions/.test(line(self({ prefix_partners: [partner()] }), true)));
});

test('the 2-byte line, and both sizes at once', () => {
  const two = partner({ bytes: 2, prefix: '4932', public_key: k('493299'), name: 'Charlie', common_neighbors: 1, are_neighbors: false, dist_km: null });
  const n = self({ public_key: k('493211'), prefix_partners: [partner({ public_key: k('4932aa') }), two] });
  const t = text(line(n, true));
  assert.ok(/Shares the 1-byte prefix 49 with Bravo/.test(t) && /Shares the 2-byte prefix 4932 with Charlie/.test(t), t);
  const charlie = t.slice(t.indexOf('Charlie'));
  assert.ok(/1 neighbour in common/.test(charlie) && !/neighbours of each other/.test(charlie), charlie);
  assert.ok(/On 3-byte paths the two are told apart/.test(t), t);
  assert.ok(!/On 2-byte paths/.test(t), 'Bravo shares the first two bytes too: no claim they are told apart there: ' + t);
  assert.ok(!/null|undefined|NaN/.test(t), t);
});

test('nothing at all without partners, for companions, or from an older server', () => {
  for (const n of [self(), self({ prefix_partners: [] }), self({ prefix_partners: null })]) {
    assert.strictEqual(line(n, true), null);
    assert.ok(!/Shares the/.test(w._nodesRenderHashPrefix(n, true)));
  }
  assert.strictEqual(line(self({ role: 'companion', prefix_partners: [partner()] }), true), null);
});

test('a room server shows no line (#1807: Collision Risk members only; forwarding is off by default)', () => {
  for (const role of ['room', 'room_server']) {
    assert.strictEqual(line(self({ role, prefix_partners: [partner()] }), true), null, role);
  }
});

test('the label names repeaters only (#1807)', () => {
  const html = w._nodesRenderHashPrefix(self({ prefix_partners: [partner()] }), true);
  const title = (html.match(/<span title="([^"]*)">Prefix shared/) || [])[1] || '';
  assert.ok(/repeater/.test(title) && !/room/.test(title), title);
});

test('names are escaped', () => {
  const l = line(self({ prefix_partners: [partner({ name: '<img src=x onerror=alert(1)>' })] }), true);
  assert.ok(!l.includes('<img'), l);
  assert.ok(l.includes('&lt;img'), l);
});

test('a partner without a name is named by its key', () => {
  const t = text(line(self({ prefix_partners: [partner({ name: '' })] }), true));
  assert.ok(/with 4932000000/.test(t), t);
});

if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
console.log('\ntest-issue-1787-prefix-partners.js: all passed');
