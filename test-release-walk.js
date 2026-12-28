'use strict';
/* The release walk's report logic (#1726): scripts/release-walk.js. */
const assert = require('assert');
const { featureOf, summarize, table, tour, checkApp, ANALYTICS_TABS } = require('./scripts/release-walk');
const { installOffsiteStub } = require('./tests/e2e-offsite-stub');

let pass = 0;
const tests = [];
function test(name, fn) { tests.push([name, fn]); }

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

test('--base hostname is not stubbed, without permitting lookalikes or other hosts', async () => {
  const registered = [];
  const ctx = { async route(matcher) { registered.push(matcher); } };
  const type = {
    async launch() { return { async newContext() { return ctx; }, async newPage() { return { context: () => ctx }; } }; },
    async launchPersistentContext() { return ctx; },
  };
  installOffsiteStub({ base: 'https://mesh.test:9443/base' }, { chromium: type });
  const browser = await type.launch();
  await browser.newContext();
  const intercepted = s => registered.some(matcher => typeof matcher === 'function' ? matcher(new URL(s)) : matcher.test(s));
  assert.strictEqual(intercepted('https://mesh.test:9443/index.html'), false);
  assert.strictEqual(intercepted('http://mesh.test/assets'), false, 'the allowed hostname may change scheme or port');
  assert.strictEqual(intercepted('http://localhost:3000/api'), false, 'local fixture stacks still work');
  assert.strictEqual(intercepted('https://mesh.test.other.test/pixel'), true);
  assert.strictEqual(intercepted('https://mesh.test@other.test/pixel'), true);
  assert.strictEqual(intercepted('https://localhost.other.test/pixel'), true);
  assert.strictEqual(intercepted('https://other.test/pixel'), true);
});

test('the first page must show app navigation; empty and failed pages stop the walk', async () => {
  const href = 'http://mesh.test';
  for (const [status, nav, final, error] of [
    [200, 1, href], [200, 0, href, /first page is not the CoreScope app/],
    [404, 1, href, /first page is not the CoreScope app/], [200, 1, 'http://other.test', /redirect left the selected hostname/],
  ]) {
    let closed = 0;
    const page = {
      context() { return { async newCDPSession() { return { on() {}, async send() {} }; } }; },
      url() { return final; },
      async goto(url, opts) {
        assert.strictEqual(url, href + '/#/home');
        assert.strictEqual(opts.waitUntil, 'domcontentloaded');
        return { status: () => status, ok: () => status === 200 };
      },
      locator(selector) {
        assert.match(selector, /\.top-nav/);
        assert.match(selector, /\[data-bottom-nav\]/);
        return { async count() { return nav; } };
      },
      async close() { closed++; },
    };
    const browser = { async newPage() { return page; } };
    if (error) await assert.rejects(checkApp(browser, href), error);
    else await checkApp(browser, href);
    assert.strictEqual(closed, 1, 'close the probe to keep tour contexts cold');
  }
});

(async () => {
  for (const [name, fn] of tests) {
    await fn();
    pass++;
    console.log('  ok ' + name);
  }
  console.log('test-release-walk: ' + pass + ' passed');
})().catch(err => { console.error(err); process.exitCode = 1; });
