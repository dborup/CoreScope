'use strict';
/* The release walk's report logic (#1726): scripts/release-walk.js. */
const assert = require('assert');
const { featureOf, summarize, table, tour, ANALYTICS_TABS } = require('./scripts/release-walk');

let pass = 0;
function test(name, fn) { fn(); pass++; console.log('  ok ' + name); }

test('featureOf names the feature of an off-feature endpoint', () => {
  assert.strictEqual(featureOf('/api/account/session'), 'accounts');
  assert.strictEqual(featureOf('/api/account/config'), null, 'the config probe is how a page learns accounts are off');
  assert.strictEqual(featureOf('/api/config/dagi'), null, 'a config probe is not counted');
  assert.strictEqual(featureOf('/api/channel-proposals/config'), null);
  assert.strictEqual(featureOf('/api/analytics/requests'), 'repeaterRequestStats');
  assert.strictEqual(featureOf('/api/nodes/' + 'ab'.repeat(32) + '/requests'), 'repeaterRequestStats');
  assert.strictEqual(featureOf('/api/analytics/dagi-areas'), 'dagi');
  assert.strictEqual(featureOf('/api/nodes/ab/card.png'), 'share');
  assert.strictEqual(featureOf('/api/nodes'), null);
});

const step = (o) => Object.assign({ walk: 'on', size: '375x560', theme: 'light', page: 'Home', mode: 'tour', faults: [] }, o);

test('summarize groups one fault seen on many pages', () => {
  const f = { kind: 'console-error', detail: 'boom' };
  const g = summarize([step({ page: 'A', faults: [f] }), step({ page: 'B', faults: [f], mode: 'reload', shot: 'b.png' }), step({ page: 'C', faults: [{ kind: 'bad-text', detail: 'NaN' }] })]);
  assert.strictEqual(g.length, 2);
  assert.deepStrictEqual(g[0].places, ['on 375x560 light A', 'on 375x560 light B (reload)']);
  assert.strictEqual(g[0].shot, 'b.png', 'the first step with a screenshot gives the group its screenshot');
});

test('table has one row per page, size and theme, tour and reload together', () => {
  const md = table([step({ page: 'A' }), step({ page: 'A', mode: 'reload', faults: [{ kind: 'spinner-10s', detail: 'x' }] }), step({ page: 'B|C' })]).split('\n');
  assert.strictEqual(md.length, 4);
  assert.strictEqual(md[2], '| on | A | 375x560 | light | spinner-10s |');
  assert.strictEqual(md[3], '| on | B\\|C | 375x560 | light | pass |', 'a pipe in a cell is escaped');
});

test('tour covers every Analytics tab and leaves out a detail with no row', () => {
  const t = tour({ node: null, observer: 'obs1', packet: 'h1', signedIn: false, shares: [['node', '/p?node=x']] });
  const pages = t.map((s) => s.page);
  ANALYTICS_TABS.forEach((tab) => assert(pages.includes('Analytics: ' + tab), tab));
  assert(!pages.includes('Node detail'), 'no node, no Node detail step');
  assert(pages.includes('Observer detail'));
  assert(!pages.includes('Account (signed in)'));
  assert(pages.includes('Share: node'));
  assert(tour({ node: 'n', observer: null, packet: null, signedIn: true, shares: [] }).some((s) => s.page === 'Account (signed in)'));
});

console.log('test-release-walk: ' + pass + ' passed');
