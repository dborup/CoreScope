/** #2063: a node page no longer counts the requests to a node: its section
 * links to Analytics › Requests, which counts the prefix. Real taps, with
 * contract-shaped /requests and /api/analytics/requests answers routed by
 * Playwright, at 1280x800 and 375x560 in light and dark: the link opens
 * "Asked the most" at the node's prefix row (rprefix), marked and in view,
 * also from the 768x800 slide-over, which closes; a prefix that is not
 * listed gets one line; another table drops rprefix from the URL; on a
 * phone the line above each table says that a row is a prefix; a node link
 * in the table lands on the section of the node page. External requests
 * are blocked in Chromium.
 */
'use strict';
const assert = require('node:assert/strict');
const { chromium, request } = require('playwright');
const BASE = process.env.BASE_URL || 'http://localhost:3000';
assert(['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname), 'local server required');
const section = '#node-requests';
const key = (prefix, suffix) => prefix + suffix.padStart(62, '0');
const WHY = 'We cannot count the requests to this node. A request names its receiver only by the first two characters of the key';

// The node page's answer: two other known nodes with the asked node's byte.
const nodeAnswer = pk => ({
  prefix: pk.slice(0, 2), windowDays: 7, coverageHours: 168, requests: 900, requestsPerDay: 128.6,
  ambiguous: true, incomplete: false, requesters: [], distinctRequesters: 0,
  sharedPrefix: [{ pubkey: pk.slice(0, 2) + '1'.repeat(62), name: 'Hill', role: 'repeater' },
    { pubkey: pk.slice(0, 2) + '2'.repeat(62), name: 'Dale', role: 'room' }],
  receiver: { couldBeThisNode: 0, probablyOtherNode: 0, unknown: 900, incomplete: false },
});
// Analytics: 50 receiver rows, the node's byte among them unless left out.
function analyticsAnswer(pk, { listed = true, total = 120 } = {}) {
  const own = pk.slice(0, 2).toLowerCase();
  const bytes = [];
  for (let b = 0; bytes.length < (listed ? 49 : 50); b++) {
    const hex = b.toString(16).padStart(2, '0');
    if (hex !== own) bytes.push(hex);
  }
  if (listed) bytes.splice(40, 0, own);
  const rows = bytes.map((prefix, i) => ({
    prefix, requests: 5000 - i * 10, requestsPerDay: (5000 - i * 10) / 7, floodShare: 0.5, airtimeMsPerDay: 1000, senders: 3,
    topSender: { prefix: 'ab', requests: 100 },
    nodes: prefix === own ? [{ pubkey: pk.toLowerCase(), name: 'This node', role: 'repeater' }] : [], nodeCount: prefix === own ? 3 : 0,
    ambiguous: prefix === own,
  }));
  return {
    windowDays: 7, coverageHours: 168, incomplete: false, rowLimit: 50,
    senders: { total: 1, rows: [{ prefix: 'ab', requests: 7, requestsPerDay: 1, floodShare: 0, airtimeMsPerDay: 0, receivers: 1, topReceivers: [] }] },
    receivers: { total, rows },
  };
}

(async () => {
  const client = await request.newContext({ baseURL: BASE });
  let nodes;
  try {
    const res = await client.get('/api/nodes?limit=2000');
    assert(res.ok());
    const data = await res.json();
    nodes = data.nodes || data;
  } finally { await client.dispose(); }
  const repeater = nodes.find(n => n.role === 'repeater' && /^[a-f\d]{64}$/i.test(n.public_key) && n.name);
  assert(repeater, 'fixture needs a repeater');
  const pk = repeater.public_key;
  const prefix = pk.slice(0, 2).toLowerCase();
  const PREFIX = prefix.toUpperCase();
  const toAnalytics = `#/analytics?tab=requests&rtable=receivers&rprefix=${prefix}`;

  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  let passed = 0;
  async function check(name, run, opts = {}) {
    const { width = 1280, height = 800, theme = 'light', analytics = analyticsAnswer(pk) } = opts;
    const ctx = await browser.newContext({ viewport: { width, height }, hasTouch: true, isMobile: width <= 640 });
    const errors = [];
    await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1|\[::1\])/i, route => route.abort());
    await ctx.route(url => /^\/api\/nodes\/[^/]+\/requests$/.test(url.pathname),
      route => route.fulfill({ status: 200, json: nodeAnswer(new URL(route.request().url()).pathname.split('/')[3]) }));
    await ctx.route(url => url.pathname === '/api/analytics/requests', route => route.fulfill({ status: 200, json: analytics }));
    await ctx.addInitScript(theme => {
      localStorage.setItem('meshcore-theme', theme);
      ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
        .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
    }, theme);
    const page = await ctx.newPage();
    page.on('pageerror', e => errors.push(e.message));
    page.setDefaultTimeout(10000);
    try {
      await run(page);
      assert.deepEqual(errors, [], 'page errors');
      passed++;
      console.log('  ✓ ' + name);
    } finally { await ctx.close(); }
  }
  const hit = page => page.locator('.req-an-table tr.req-an-hit');
  async function inView(locator) {
    return locator.evaluate(e => { const r = e.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; });
  }

  try {
    for (const [width, height] of [[1280, 800], [375, 560]]) {
      for (const theme of ['light', 'dark']) {
        await check(`${width}x${height} ${theme}: the section's link opens Asked the most at the node's prefix`, async page => {
          await page.goto(BASE + `/#/nodes/${pk}?section=node-requests`);
          const text = page.locator(section + ' .node-requests-text');
          await text.waitFor();
          assert.equal((await text.innerText()).trim(), `${WHY}, and 3 known nodes start with ${PREFIX}.`);
          await page.locator(section + ` a[href="${toAnalytics}"]`).tap();
          await hit(page).waitFor();
          assert.equal(await page.evaluate(() => location.hash), toAnalytics);
          assert.equal(await page.locator('.req-an-switch-btn[data-table="receivers"]').getAttribute('aria-pressed'), 'true');
          assert.equal(await hit(page).count(), 1);
          assert.equal(await hit(page).getAttribute('data-prefix'), prefix);
          assert.equal(await hit(page).getAttribute('aria-current'), 'true');
          assert(await inView(hit(page)), 'the marked row is out of view');
          const colours = await hit(page).evaluate(tr => {
            const marked = getComputedStyle(tr.cells[1]).backgroundColor;
            const other = getComputedStyle(tr.parentNode.rows[0].cells[1]).backgroundColor;
            return [marked, other];
          });
          assert.notEqual(colours[0], colours[1], 'the marked row looks like the others');
          assert.equal(await page.locator('.req-an-prefix-note').count(), 0);
          // Next to the numbers, also on a phone: a row is a prefix.
          const count = page.locator('.req-an-count');
          assert(await count.isVisible());
          assert.match(await count.innerText(), /^The 50 busiest of 120 receiver prefixes\./);
          assert.equal(await count.evaluate(e => e.nextElementSibling.firstElementChild.tagName), 'TABLE', 'the line stands right above the table');
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0, 'sideways scroll');
          // Another table has no receiver prefix: rprefix leaves the URL.
          await page.locator('.req-an-switch-btn[data-table="senders"]').tap();
          await page.waitForFunction(() => !location.hash.includes('rprefix'));
          assert.match(await count.innerText(), /sender prefix/);
          assert.equal(await hit(page).count(), 0);
        }, { width, height, theme });
      }
    }
    await check('375x560: a prefix that is not among the busiest gets one line', async page => {
      await page.goto(BASE + '/' + toAnalytics);
      const note = page.locator('.req-an-prefix-note');
      await note.waitFor();
      assert.equal((await note.innerText()).trim(), `Prefix ${PREFIX} is not among the 50 busiest receiver prefixes.`);
      assert.equal(await hit(page).count(), 0);
      assert.equal(await page.evaluate(() => location.hash), toAnalytics, 'a valid prefix stays in the URL');
    }, { width: 375, height: 560, analytics: analyticsAnswer(pk, { listed: false }) });
    await check('1280x800: a bad rprefix is dropped from the URL and marks nothing', async page => {
      await page.goto(BASE + '/#/analytics?tab=requests&rtable=receivers&rprefix=%3Cimg%3E');
      await page.locator('.req-an-table').waitFor();
      await page.waitForFunction(() => !location.hash.includes('rprefix'));
      assert.equal(await hit(page).count(), 0);
      assert.equal(await page.locator('.req-an-prefix-note').count(), 0);
    });
    await check('375x560: a node link in the marked row lands on the section of its page', async page => {
      await page.goto(BASE + '/' + toAnalytics);
      await hit(page).waitFor();
      await hit(page).locator(`a[href="#/nodes/${pk.toLowerCase()}?section=node-requests"]`).tap();
      await page.waitForFunction(k => location.hash === `#/nodes/${k}?section=node-requests`, pk.toLowerCase());
      const text = page.locator('#nodeFullBody ' + section + ' .node-requests-text');
      await text.waitFor();
      await page.waitForFunction(() => {
        const r = document.getElementById('node-requests').getBoundingClientRect();
        return r.top >= 0 && r.top < innerHeight;
      });
    }, { width: 375, height: 560 });
    await check('768x800 slide-over: the link closes the sheet and opens the marked row', async page => {
      await page.goto(BASE + '/#/nodes');
      await page.locator('#nodeSearch').fill(pk);
      await page.waitForFunction(k => {
        const rows = document.querySelectorAll('#nodesBody tr[data-key]');
        return location.hash.includes('search=') && rows.length === 1 && rows[0].dataset.key === k;
      }, pk);
      await page.locator(`tr[data-key="${pk}"] td:visible`).first().tap();
      const link = page.locator(`.slide-over-content ${section} a[href="${toAnalytics}"]`);
      await link.waitFor();
      await link.tap();
      await page.waitForSelector('.slide-over-panel', { state: 'detached' });
      await hit(page).waitFor();
      assert.equal(await page.evaluate(() => location.hash), toAnalytics);
    }, { width: 768, height: 800 });
  } finally { await browser.close(); }
  console.log(`\n${passed} passed`);
})().catch(err => { console.error(err); process.exit(1); });
