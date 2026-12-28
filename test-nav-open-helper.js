#!/usr/bin/env node
/* Guard for tests/e2e-nav.js, openFromNav (#1038 M2; review PR#1351 N1).
 *
 * The helper runs against a fake page whose in-page functions read a fake
 * location, so what is checked is what the browser runs:
 *   - N1: the click lands, but the page it opens keeps the main thread busy,
 *     so the wait for the hash and every later click time out. The helper
 *     reads the hash before each attempt and is done after ONE click; the
 *     old loop clicked again until all its attempts had failed;
 *   - the same when the landed click's own acknowledgement times out, and a
 *     hash read that throws counts as "not there yet";
 *   - the nav moves the link from the strip into More under a click: that
 *     click fails, and the next attempt opens More and clicks the copy there;
 *   - a hash with a query (#/analytics?tab=growth) is the page; a longer
 *     route name (#/analyticsx) is not;
 *   - a link that is never there fails after ATTEMPTS, naming the route;
 *   - the wait for More is for the button in the DOM: it is hidden while
 *     nothing overflows (#1861).
 *
 * Run: node test-nav-open-helper.js
 */
'use strict';

const assert = require('assert');
const { openFromNav, ATTEMPTS } = require('./tests/e2e-nav');

const INLINE = '.nav-links a[data-route="analytics"]';
const MORE_BTN = '#navMoreBtn';
const IN_MORE = '#navMoreMenu a[href="#/analytics"]';

// fakePage: s.inline says where the link is ('strip' or 'more'); a click on
// it sets the hash, and with s.busyAfterClick the page is busy from then on:
// waits and clicks time out (the in-page check cannot run), while evaluate
// and isVisible answer once the page is free, as Playwright's do.
// s.moveOnClick moves the link into More under the first click on the strip.
function fakePage(s) {
  const rec = { clicks: [], escapes: 0, waits: [] };
  let busy = false;
  global.location = { hash: s.hash || '#/home' };
  const timeout = (what) => Promise.reject(new Error(what + ': Timeout 1500ms exceeded.'));
  const page = {
    async waitForSelector(sel, opts) { rec.waits.push([sel, opts && opts.state]); },
    async evaluate(fn, arg) { return fn(arg); },
    async isVisible(sel) { return sel === INLINE ? s.inline === 'strip' : sel === IN_MORE ? s.inline === 'more' && rec.moreOpen : true; },
    async click(sel) {
      rec.clicks.push(sel);
      if (busy) return timeout('page.click');
      if (sel === MORE_BTN) { rec.moreOpen = true; return; }
      if (sel === INLINE && s.moveOnClick && s.inline === 'strip') { s.inline = 'more'; return timeout('page.click'); }
      const on = (sel === INLINE && s.inline === 'strip') || (sel === IN_MORE && s.inline === 'more' && rec.moreOpen);
      if (!on || s.never) return timeout('page.click');
      global.location.hash = '#/analytics';
      if (s.busyAfterClick) busy = true;
      // The click's own acknowledgement waits for the busy page.
      if (s.ackTimesOut) return timeout('page.click');
    },
    async waitForFunction(fn, arg) {
      if (busy || !fn(arg)) return timeout('page.waitForFunction');
    },
    keyboard: { async press(k) { if (k === 'Escape') { rec.escapes++; rec.moreOpen = false; } } },
  };
  return { page, rec };
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log('  ✓ ' + name);
}

(async () => {
  console.log('\n=== tests/e2e-nav.js ===\n');

  await test('N1: a click that landed on a busy page is not repeated; the page is there after one click', async () => {
    const { page, rec } = fakePage({ inline: 'strip', busyAfterClick: true });
    await openFromNav(page, 'analytics');
    assert.strictEqual(location.hash, '#/analytics');
    assert.deepStrictEqual(rec.clicks, [INLINE]);
  });

  await test('N1 through More: the menu copy is clicked once, also when the page stays busy', async () => {
    const { page, rec } = fakePage({ inline: 'more', busyAfterClick: true });
    await openFromNav(page, 'analytics');
    assert.deepStrictEqual(rec.clicks, [MORE_BTN, IN_MORE]);
  });

  await test('N1: a click that landed but whose acknowledgement timed out is not repeated', async () => {
    const { page, rec } = fakePage({ inline: 'strip', busyAfterClick: true, ackTimesOut: true });
    await openFromNav(page, 'analytics');
    assert.deepStrictEqual(rec.clicks, [INLINE]);
  });

  await test('a hash read that throws (the page is navigating) is "not there yet", not a failure', async () => {
    const { page, rec } = fakePage({ inline: 'strip' });
    const evaluate = page.evaluate;
    let reads = 0;
    page.evaluate = async (fn, arg) => { if (reads++ === 0) throw new Error('Execution context was destroyed'); return evaluate(fn, arg); };
    await openFromNav(page, 'analytics');
    assert.deepStrictEqual(rec.clicks, [INLINE]);
  });

  await test('the link moves into More under the click: the next attempt clicks the copy in More', async () => {
    const { page, rec } = fakePage({ inline: 'strip', moveOnClick: true });
    await openFromNav(page, 'analytics');
    assert.strictEqual(location.hash, '#/analytics');
    assert.deepStrictEqual(rec.clicks, [INLINE, MORE_BTN, IN_MORE]);
    assert.strictEqual(rec.escapes, 1);
  });

  await test('already on the page (a query included): no click at all', async () => {
    const { page, rec } = fakePage({ inline: 'strip', hash: '#/analytics?tab=growth' });
    await openFromNav(page, 'analytics');
    assert.deepStrictEqual(rec.clicks, []);
  });

  await test('a longer route name is not the page', async () => {
    const { page, rec } = fakePage({ inline: 'strip', hash: '#/analyticsx' });
    await openFromNav(page, 'analytics');
    assert.deepStrictEqual(rec.clicks, [INLINE]);
    assert.strictEqual(location.hash, '#/analytics');
  });

  await test('#1861: More may be hidden (nothing overflows yet): the wait is for the button in the DOM, not visible', async () => {
    const { page, rec } = fakePage({ inline: 'strip' });
    await openFromNav(page, 'analytics');
    assert.deepStrictEqual(rec.waits, [[MORE_BTN, 'attached']]);
    assert.deepStrictEqual(rec.clicks, [INLINE]);
  });

  await test('a link that never opens the page fails after ATTEMPTS, naming the route', async () => {
    const { page, rec } = fakePage({ inline: 'strip', never: true });
    await assert.rejects(openFromNav(page, 'analytics'), /could not open analytics from the nav/);
    assert.strictEqual(rec.clicks.length, ATTEMPTS);
  });

  console.log('\n' + passed + ' passed');
})().catch((e) => { console.error('  ✗ ' + (e && e.stack || e)); process.exit(1); });
