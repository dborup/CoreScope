/** #1769: Requests from the mesh on a node whose prefix is shared. The
 * routes split the prefix's requests; the big number must read as the
 * prefix's. Real taps from a cold start through the nodes list, with a
 * contract-shaped /requests answer, at 1280x800, 375x560 and 360x640 in
 * light and dark; nearly all unknown at 1280x800 and 375x560 leads with
 * the unknown part and fits; no evidence and an unshared prefix leave the
 * page as before; the real local endpoint's three counts add up. External requests
 * are blocked in Chromium.
 */
'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium, request } = require('playwright');
const BASE = process.env.BASE_URL || 'http://localhost:3000';
assert(['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname), 'local server required');
const section = '#node-requests';
const key = (prefix, suffix) => prefix + suffix.padStart(62, '0');
const sample = {
  prefix: '86', windowDays: 2, coverageHours: 48,
  requests: 2500, requestsPerDay: 1250, logins: 14, loginsPerDay: 7,
  responses: 700, responsesPerDay: 350, floodShare: 0.25, relays: 60,
  airtimeMsPerDay: 42000, percentile: 97, distinctRequesters: 2,
  ambiguous: true, incomplete: false,
  sharedPrefix: Array.from({ length: 15 }, (_, i) => ({ pubkey: key('86', String(i + 1)), name: 'Peer ' + (i + 1), role: 'repeater' })),
  requesters: [{ prefix: 'ab', requests: 2000 }, { prefix: 'cd', requests: 500 }],
  receiver: { couldBeThisNode: 300, probablyOtherNode: 2000, unknown: 200, incomplete: false },
};
const noEvidence = { ...sample, receiver: { couldBeThisNode: 0, probablyOtherNode: 0, unknown: 2500, incomplete: false } };
// About half of all real requests are heard only on their last leg.
const mostlyUnknown = { ...sample, receiver: { couldBeThisNode: 1, probablyOtherNode: 0, unknown: 2499, incomplete: false } };
const unshared = { ...sample, ambiguous: false, sharedPrefix: [], receiver: { couldBeThisNode: 2500, probablyOtherNode: 0, unknown: 0, incomplete: false } };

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

  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  let passed = 0;
  async function check(name, run, opts = {}) {
    const { width = 1280, height = 800, theme = 'light', answer = sample, real = false } = opts;
    const ctx = await browser.newContext({ viewport: { width, height }, hasTouch: true, isMobile: width <= 640 });
    const calls = [];
    const errors = [];
    await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1|\[::1\])/i, route => route.abort());
    await ctx.route(url => /^\/api\/nodes\/[^/]+\/requests$/.test(url.pathname), route => {
      calls.push(new URL(route.request().url()).pathname);
      return real ? route.continue() : route.fulfill({ status: 200, json: answer });
    });
    await ctx.addInitScript(theme => {
      localStorage.setItem('meshcore-theme', theme);
      ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
        .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
    }, theme);
    const page = await ctx.newPage();
    page.on('pageerror', e => errors.push(e.message));
    page.setDefaultTimeout(10000);
    try {
      await run(page, calls);
      assert.deepEqual(errors, [], 'page errors');
      passed++;
      console.log('  ✓ ' + name);
    } finally { await ctx.close(); }
  }
  const tap = (page, selector) => page.locator(selector).first().tap();
  // From Home, as a reader would: the nodes tab, a search, the row, and on
  // a wide screen the full page.
  async function coldRow(page, width) {
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.MeshConfigReady !== undefined);
    await page.evaluate(() => window.MeshConfigReady);
    if (!(await page.locator('.nav-link[data-route="nodes"]').isVisible())) {
      await tap(page, '[data-bottom-nav-tab="more"]');
      await tap(page, '[data-bottom-nav-more-route="nodes"]');
    } else await tap(page, '.nav-link[data-route="nodes"]');
    await page.locator('#nodeSearch').fill(repeater.public_key);
    await page.waitForFunction(pk => {
      const rows = document.querySelectorAll('#nodesBody tr[data-key]');
      return location.hash.includes('search=') && rows.length === 1 && rows[0].dataset.key === pk;
    }, repeater.public_key);
    await tap(page, `tr[data-key="${repeater.public_key}"] td:visible`);
    if (width >= 1024) await tap(page, '#nodesRight .node-detail-btn');
    await page.locator(section + ' .node-requests-headline').waitFor();
  }
  const text = async page => (await page.locator(section).innerText()).replace(/\s+/g, ' ');

  try {
    const heights = { 1280: 800, 375: 560, 360: 640 };
    for (const width of [1280, 375, 360]) {
      for (const theme of ['light', 'dark']) {
        await check(`${width}x${heights[width]} ${theme}: the prefix's number and what the routes say`, async (page, calls) => {
          await coldRow(page, width);
          const root = page.locator(section);
          const contents = await text(page);
          for (const t of ['2,500 requests to prefix 86 in the last 2 days (1,250 a day), shared by 16 known nodes.',
            '2,000 probably went to another node. 300 could have been for this node. For 200 the route does not tell.',
            'Prefix 86 is asked more often than the prefixes of 97% of the repeaters here.',
            'The other numbers here are for the whole prefix.', 'Who asks prefix 86']) {
            assert(contents.includes(t), 'missing ' + t + ' in ' + contents);
          }
          assert(!/Asked [\d,.]+ times a day/.test(contents), 'the prefix count reads as this node\'s own: ' + contents);
          assert(!/at least/i.test(contents), 'no lower bound is claimed: ' + contents);
          assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
          // The split sits right under the number, before any list.
          const order = await root.evaluate(e => {
            const head = e.querySelector('.node-requests-headline');
            return head.nextElementSibling && head.nextElementSibling.classList.contains('node-requests-receiver');
          });
          assert(order, 'the split does not follow the number');
          await root.locator('summary').tap();
          await root.getByText('never proof').last().waitFor({ state: 'visible' });
          await root.getByText('the last of them is next to the receiver').waitFor({ state: 'visible' });
          const sideways = await page.evaluate(() => [document.documentElement.scrollWidth - document.documentElement.clientWidth,
            document.getElementById('node-requests').scrollWidth - document.getElementById('node-requests').clientWidth]);
          assert.deepEqual(sideways, [0, 0], 'sideways scroll (page, section)');
          const small = await root.evaluate(e => matchMedia('(pointer: coarse)').matches
            ? [...e.querySelectorAll('a, summary')].filter(x => x.offsetParent && x.getBoundingClientRect().height < 43.5).map(x => x.textContent) : []);
          assert.deepEqual(small, [], 'touch targets under 44px');
          assert.deepEqual(calls, [`/api/nodes/${repeater.public_key}/requests`]);
          if (process.env.SCREENSHOT_DIR) {
            await root.evaluate(el => el.scrollIntoView({ block: 'start', behavior: 'instant' }));
            await page.screenshot({ path: path.join(process.env.SCREENSHOT_DIR, `1769-${width}-${theme}.png`) });
          }
        }, { width, height: heights[width], theme });
      }
    }
    for (const width of [1280, 375]) {
      await check(`${width}x${heights[width]} nearly all unknown: the unknown part leads and fits`, async page => {
        await page.goto(BASE + `/#/nodes/${repeater.public_key}?section=node-requests`);
        const line = page.locator(section + ' .node-requests-receiver');
        await line.waitFor();
        assert.equal((await line.innerText()).replace(/\s+/g, ' ').trim(), 'For 2,499 the route does not tell. 1 could have been for this node.');
        const box = await line.boundingBox();
        assert(box && box.x >= 0 && box.x + box.width <= width, 'the split runs off the screen: ' + JSON.stringify(box));
        const sideways = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        assert.equal(sideways, 0, 'sideways scroll');
      }, { width, height: heights[width], answer: mostlyUnknown });
    }
    for (const [name, answer] of [['no evidence', noEvidence], ['a prefix that is not shared', unshared]]) {
      await check(`${name}: the page is as before`, async page => {
        await page.goto(BASE + `/#/nodes/${repeater.public_key}?section=node-requests`);
        await page.locator(section + ' .node-requests-headline').waitFor();
        const contents = await text(page);
        assert(contents.includes('Asked 1,250 times a day (2,500 requests in the last 2 days)'), contents);
        assert(contents.includes('Asked more often than 97% of the repeaters here.'), contents);
        assert(!/requests to prefix|could have been for this node|probably went to another node|the route does not tell/.test(contents), contents);
        assert.equal(await page.locator(section + ' .node-requests-receiver').count(), 0);
      }, { answer });
    }
    await check('the real local endpoint: the three counts add up to its requests', async page => {
      const res = await page.request.get(BASE + `/api/nodes/${repeater.public_key}/requests`);
      assert(res.ok(), 'local /requests API: ' + res.status());
      const data = await res.json();
      const r = data.receiver;
      assert(r && [r.couldBeThisNode, r.probablyOtherNode, r.unknown].every(Number.isInteger), JSON.stringify(r));
      assert.equal(r.couldBeThisNode + r.probablyOtherNode + r.unknown, data.requests);
      assert.equal(typeof r.incomplete, 'boolean');
    }, { real: true });
  } finally { await browser.close(); }
  console.log(`\n${passed} passed`);
})().catch(err => { console.error(err); process.exit(1); });
