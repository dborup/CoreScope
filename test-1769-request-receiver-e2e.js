/** #1769, #2063: Requests from the mesh on a node whose prefix is shared.
 * The endpoint still splits the prefix's requests by route, but the node
 * page shows none of it (#2063): only that the requests to the node cannot
 * be counted, the number of known nodes with the prefix and a link to
 * Analytics › Requests. Real taps from a cold start through the nodes list,
 * with a contract-shaped /requests answer, at 1280x800, 375x560 and 360x640
 * in light and dark, the fold of other nodes tapped open; nearly all
 * unknown, no evidence, no request and an unshared prefix read the same
 * apart from the count; the real local endpoint's three counts add up.
 * External requests are blocked in Chromium.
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
const silent = { ...sample, requests: 0, requestsPerDay: 0, logins: 0, loginsPerDay: 0, responses: 0, responsesPerDay: 0, percentile: 0,
  distinctRequesters: 0, requesters: [], receiver: { couldBeThisNode: 0, probablyOtherNode: 0, unknown: 0, incomplete: false } };
const WHY = 'We cannot count the requests to this node. A request names its receiver only by the first two characters of the key';
// The server lists only nodes with the asked node's first byte.
const onPrefix = (answer, pk) => ({ ...answer, sharedPrefix: answer.sharedPrefix.map(p => ({ ...p, pubkey: pk.slice(0, 2) + p.pubkey.slice(2) })) });
// No count, rate, share, comparison, sender or route word (#2063).
const COUNTED = /Asked|a day|[\d,]+ requests? to prefix|in the last|Logins|Answers|flood|Airtime|more often|Who asks|Prefix AB|probably|could have been|route does not tell|at least|at most|How is this counted/;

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
      return real ? route.continue() : route.fulfill({ status: 200, json: onPrefix(answer, new URL(route.request().url()).pathname.split('/')[3]) });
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
    await page.locator(section + ' .node-requests-text').waitFor();
  }
  const text = async page => (await page.locator(section).innerText()).replace(/\s+/g, ' ');
  // Every digit in the section but the known-node count and the prefix
  // fails; node names are left out (they come from the mesh).
  async function onlyCertainDigits(page, allowed) {
    const all = await page.locator(section).evaluate(e => {
      const c = e.cloneNode(true);
      c.querySelectorAll('bdi').forEach(b => b.remove());
      return c.textContent.replace(/\s+/g, ' ');
    });
    let rest = all;
    for (const a of allowed) rest = rest.split(a).join(' ');
    assert(!/\d/.test(rest), 'a number that is not certain for this node: ' + all);
  }

  try {
    const heights = { 1280: 800, 375: 560, 360: 640 };
    const prefix = repeater.public_key.slice(0, 2).toUpperCase();
    for (const width of [1280, 375, 360]) {
      for (const theme of ['light', 'dark']) {
        await check(`${width}x${heights[width]} ${theme}: the known nodes and the link, nothing counted, the fold taps open`, async (page, calls) => {
          await coldRow(page, width);
          const root = page.locator(section);
          const contents = await text(page);
          for (const t of [WHY + `, and 16 known nodes start with ${prefix}.`,
            'See the requests to all of them together: Analytics › Requests', `Other known nodes that start with ${prefix}`]) {
            assert(contents.includes(t), 'missing ' + t + ' in ' + contents);
          }
          assert(!COUNTED.test(contents), 'a count or a route guess: ' + contents);
          await onlyCertainDigits(page, [prefix, '16 known nodes']);
          assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
          assert.equal(await root.locator('a[href="#/analytics?tab=requests&rtable=receivers&rprefix=' + prefix.toLowerCase() + '"]').count(), 1);
          // The other nodes are folded away until a tap.
          const peer = root.getByRole('link', { name: 'Peer 15' });
          assert(!(await peer.isVisible()), 'the fold is open from the start');
          await root.locator('summary').tap();
          await peer.waitFor({ state: 'visible' });
          assert.equal(await root.locator('.node-requests-shared li').count(), 15);
          assert(!COUNTED.test(await text(page)), 'a count inside the fold');
          await onlyCertainDigits(page, [prefix, '16 known nodes']);
          const sideways = await page.evaluate(() => [document.documentElement.scrollWidth - document.documentElement.clientWidth,
            document.getElementById('node-requests').scrollWidth - document.getElementById('node-requests').clientWidth]);
          assert.deepEqual(sideways, [0, 0], 'sideways scroll (page, section)');
          const small = await root.evaluate(e => matchMedia('(pointer: coarse)').matches
            ? [...e.querySelectorAll('a, summary')].filter(x => x.offsetParent && x.getBoundingClientRect().height < 43.5).map(x => x.textContent) : []);
          assert.deepEqual(small, [], 'touch targets under 44px');
          assert.deepEqual(calls, [`/api/nodes/${repeater.public_key}/requests`]);
          if (process.env.SCREENSHOT_DIR) {
            await root.evaluate(el => el.scrollIntoView({ block: 'start', behavior: 'instant' }));
            await page.screenshot({ path: path.join(process.env.SCREENSHOT_DIR, `2063-${width}-${theme}.png`) });
          }
        }, { width, height: heights[width], theme });
      }
    }
    // The route split, its absence or no request at all change nothing; an
    // unshared prefix changes only the sentence about the other nodes.
    const shared = WHY + `, and 16 known nodes start with ${prefix}.`;
    for (const [name, answer, expected] of [['nearly all unknown', mostlyUnknown, shared], ['no evidence', noEvidence, shared],
      ['no request counted', silent, shared],
      ['a prefix that is not shared', unshared, WHY + `, here ${prefix}. No other known node starts with ${prefix}, but a node that is not known here can.`]]) {
      for (const width of [1280, 375]) {
        await check(`${width}x${heights[width]} ${name}: the same section, no number but the known nodes`, async page => {
          await page.goto(BASE + `/#/nodes/${repeater.public_key}?section=node-requests`);
          const line = page.locator(section + ' .node-requests-text');
          await line.waitFor();
          assert.equal((await line.innerText()).replace(/\s+/g, ' ').trim(), expected);
          const contents = await text(page);
          assert(!COUNTED.test(contents), contents);
          await onlyCertainDigits(page, [prefix, '16 known nodes']);
          const box = await line.boundingBox();
          assert(box && box.x >= 0 && box.x + box.width <= width, 'the text runs off the screen: ' + JSON.stringify(box));
          const sideways = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
          assert.equal(sideways, 0, 'sideways scroll');
        }, { width, height: heights[width], answer });
      }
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
