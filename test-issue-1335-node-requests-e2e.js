/** M2: Requests from the mesh. Use the real node list/detail UI and local API.
 * One real /requests response is checked as-is; controlled contract-shaped
 * answers exercise visibility, coverage, errors and shared prefixes regardless
 * of the fixture's login history. External requests are blocked in Chromium.
 */
'use strict';
const assert = require('node:assert/strict');
const { chromium, request } = require('playwright');
const path = require('node:path');
const BASE = process.env.BASE_URL || 'http://localhost:3000';
assert(['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname), 'local server required');
const section = '#node-requests';
const key = (prefix, suffix) => prefix + suffix.padStart(62, '0');
const exitKey = key('ab', '2');
const otherKey = key('ab', '3');
const identity = (pubkey, name, knownExit) => ({ pubkey, name, knownExit, matchedBy: 'login-prefix' });
const hostileName = '<img src=x onerror="window.__requestsXss=1">';
const sample = {
  prefix: '11', windowDays: 7, coverageHours: 168,
  requests: 840, requestsPerDay: 120, logins: 14, loginsPerDay: 2,
  responses: 700, responsesPerDay: 100, floodShare: 0.25, relays: 60,
  airtimeMsPerDay: 42000, percentile: 80, distinctRequesters: 3,
  ambiguous: true, sharedPrefix: [{ pubkey: key('11', '2'), name: 'Other receiver', role: 'room' }],
  incomplete: false,
  requesters: [
    { prefix: '12', requests: 700, requestsPerDay: 100, floodShare: 0.3,
      airtimeMsPerDay: 36000, ...identity(key('12', '1'), hostileName, false) },
    { prefix: 'cd', requests: 133 },
    { prefix: 'ab', requests: 7, requestsPerDay: 1, floodShare: 0,
      airtimeMsPerDay: 500, sharedPrefix: true,
      candidates: [identity(exitKey, 'Probable exit', true), identity(otherKey, 'Other candidate', false)] },
  ],
};

(async () => {
  const client = await request.newContext({ baseURL: BASE });
  let nodes, observer;
  try {
    const res = await client.get('/api/nodes?limit=2000');
    assert(res.ok());
    const data = await res.json();
    nodes = data.nodes || data;
    const observers = await client.get('/api/observers');
    assert(observers.ok());
    observer = (await observers.json()).observers.find(o => /^[a-f\d]{64}$/i.test(o.id));
  } finally { await client.dispose(); }
  const byRole = role => nodes.filter(n => n.role === role && /^[a-f\d]{64}$/i.test(n.public_key) && n.name);
  const repeaters = byRole('repeater');
  const repeater = repeaters.find(n => n.public_key === key('01', '1')) || repeaters[0];
  const room = byRole('room')[0];
  const companion = byRole('companion')[0];
  assert(repeater && room && companion, 'fixture needs a repeater, room and companion');
  assert(observer, 'fixture needs a full-key observer');

  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  let passed = 0;
  async function check(name, run, opts = {}) {
    const { width = 1280, height = 800, theme = 'light', answer, status = 200, real = false } = opts;
    const ctx = await browser.newContext({ viewport: { width, height }, hasTouch: true,
      isMobile: width <= 640 });
    const calls = [];
    const errors = [];
    await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1|\[::1\])/i, route => route.abort());
    await ctx.route(url => /^\/api\/nodes\/[^/]+\/requests$/.test(url.pathname), async route => {
      calls.push(new URL(route.request().url()).pathname);
      if (real) return route.continue();
      if (typeof answer === 'function') return answer(route);
      return route.fulfill({ status, json: answer || sample });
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
  async function coldRow(page, node, width) {
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.MeshConfigReady !== undefined);
    await page.evaluate(() => window.MeshConfigReady);
    if (!(await page.locator('.nav-link[data-route="nodes"]').isVisible())) {
      await tap(page, '[data-bottom-nav-tab="more"]');
      await tap(page, '[data-bottom-nav-more-route="nodes"]');
    } else await tap(page, '.nav-link[data-route="nodes"]');
    await page.locator('#nodeSearch').fill(node.public_key);
    await tap(page, `tr[data-key="${node.public_key}"] td:visible`);
    if (width >= 1024) await tap(page, '#nodesRight .node-detail-btn');
  }
  async function waitText(page, text) {
    await page.locator(section).getByText(text, { exact: false }).first().waitFor();
  }
  async function complete(page, calls, node) {
    await waitText(page, 'Probable exit');
    const root = page.locator(section);
    const contents = await root.innerText();
    for (const t of ['REQUESTS FROM THE MESH', '120', '25%', '42 s', '80% of visible repeaters',
      'Other nodes share this key prefix', 'Other receiver', 'Identity known only by prefix',
      '133 requests in window', 'Shared requester prefix', 'Probable login-prefix match', hostileName]) {
      assert(contents.includes(t), 'missing ' + t + ' in ' + contents);
    }
    assert.equal(await root.locator('img').count(), 0, 'untrusted name was parsed as HTML');
    assert.equal(await page.evaluate(() => window.__requestsXss), undefined);
    assert.equal(await root.locator('a[href="#/observers/' + exitKey.toUpperCase() + '"]').count(), 1);
    assert.equal(await root.locator('a[href="#/nodes/' + otherKey + '"]').count(), 1);
    assert.equal(await root.locator('a[href="#/nodes/' + key('11', '2') + '"]').count(), 1);
    assert.equal(await root.evaluate(e => e.scrollWidth - e.clientWidth), 0, 'section overflows sideways');
    assert.deepEqual(calls, [`/api/nodes/${node.public_key}/requests`]);
  }

  try {
    for (const width of [1280, 375, 768]) {
      for (const theme of ['light', 'dark']) {
        await check(`${width}x${width === 375 ? 560 : 800} ${theme}: cold taps, real navigation and one request`, async (page, calls) => {
          const node = width === 768 ? room : repeater;
          await coldRow(page, node, width);
          await complete(page, calls, node);
          assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
          if (width === 768) assert.equal(await page.locator('.slide-over-content ' + section).count(), 1);
          else assert.equal(await page.locator('#nodeFullBody ' + section).count(), 1);
          // A real redraw of the same view keeps the already fetched section.
          const old = await page.locator(width === 768 ? '.slide-over-content > dl' : '#node-stats').elementHandle();
          await page.evaluate(() => {
            window.dispatchEvent(new CustomEvent('theme-refresh'));
            window.dispatchEvent(new CustomEvent('theme-refresh'));
          });
          await page.waitForFunction(old => !old.isConnected, old);
          await complete(page, calls, node);
          if (process.env.SCREENSHOT_DIR) {
            await page.locator(section).evaluate(el => el.scrollIntoView({ block: 'start', behavior: 'instant' }));
            await page.screenshot({path: path.join(process.env.SCREENSHOT_DIR, `1335-${width}-${theme}.png`)});
          }
          if (width === 768) {
            // Closing the actual slide-over ends the view, even for the same
            // node. Reopening must fetch once, not reuse the previous view.
            await tap(page, '.slide-over-close');
            await page.waitForSelector(section, { state: 'detached' });
            await tap(page, `tr[data-key="${node.public_key}"] td:visible`);
            await waitText(page, 'Probable exit');
            assert.equal(calls.length, 2, 'reopened slide-over needs one request');
            await tap(page, section + ' a[href*="?section=node-requests"]');
            await page.waitForSelector('#nodeFullBody ' + section);
            await page.waitForSelector('.slide-over-panel', { state: 'detached', timeout: 5000 });
            await page.locator('#nodeFullBody ' + section).getByText('Probable exit', { exact: true }).waitFor();
            assert.equal(await page.evaluate(() => location.hash), `#/nodes/${node.public_key}?section=node-requests`);
            assert.equal(calls.length, 3, 'new full view needs one request');
          }
        }, { width, height: width === 375 ? 560 : 800, theme });
      }
    }
    await check('deep link: actual local endpoint renders its own counts', async (page, calls) => {
      const res = await page.request.get(BASE + `/api/nodes/${repeater.public_key}/requests`);
      assert(res.ok(), 'local /requests API: ' + res.status());
      const data = await res.json();
      await page.goto(BASE + `/#/nodes/${repeater.public_key}?section=node-requests`);
      await page.waitForSelector(section + ' dl');
      const got = await page.locator(section + ' dl dd').first().innerText();
      const expected = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(data.requestsPerDay);
      assert.equal(got, expected, 'real API per-day count');
      await page.waitForFunction(() => {
        const el = document.getElementById('node-requests');
        const y = el.getBoundingClientRect().top;
        return y >= 0 && y < innerHeight;
      });
      assert.equal(calls.length, 1);
    }, { real: true });
    await check('probable exit links to a real observer page by full key', async (page, calls) => {
      await coldRow(page, repeater, 768);
      await waitText(page, 'Probable exit');
      const request = page.waitForResponse(res => new URL(res.url()).pathname === '/api/observers/' + observer.id.toUpperCase());
      await tap(page, section + ' a[href="#/observers/' + observer.id.toUpperCase() + '"]');
      assert((await request).ok(), 'observer page lookup failed');
      await page.waitForSelector('.slide-over-panel', { state: 'detached' });
      assert.equal(await page.evaluate(() => location.hash), '#/observers/' + observer.id.toUpperCase());
      assert.equal(calls.length, 1);
    }, { width: 768, height: 800, answer: { ...sample, requesters: [{
      prefix: observer.id.slice(0, 2), requests: 700, ...identity(observer.id, 'Probable exit', true),
    }] } });
    await check('partial coverage and partial ranking are explicit; no identity guess', async (page, calls) => {
      await page.goto(BASE + `/#/nodes/${repeater.public_key}?section=node-requests`);
      await waitText(page, 'Coverage is not verified');
      const text = await page.locator(section).innerText();
      assert(text.includes('ranking may be incomplete'));
      assert(text.includes('Other nodes share this key prefix'));
      assert(!text.includes('Probable exit'));
      assert.equal(calls.length, 1);
    }, { answer: { ...sample, coverageHours: 0, incomplete: true, sharedPrefix: [], requesters: [{prefix:'ab', requests: 7}] } });
    await check('404 unavailable; companion never fetches', async (page, calls) => {
      await page.goto(BASE + `/#/nodes/${repeater.public_key}`);
      await page.waitForFunction(() => document.getElementById('node-requests')?.hidden === true);
      await page.goto(BASE + `/#/nodes/${companion.public_key}`);
      await page.waitForSelector('#node-stats');
      assert.equal(await page.locator(section).count(), 0);
      assert.equal(calls.length, 1);
    }, { status: 404 });
    await check('503 unavailable, not zero traffic and no automatic retry', async (page, calls) => {
      await page.goto(BASE + `/#/nodes/${room.public_key}`);
      await waitText(page, 'Request statistics are unavailable');
      assert.equal(await page.locator(section + ' dl').count(), 0);
      assert.equal(calls.length, 1);
    }, { status: 503 });
    let releaseFirst, firstStarted;
    const started = new Promise(resolve => { firstStarted = resolve; });
    let firstFinished;
    const held = new Promise(resolve => { releaseFirst = resolve; });
    const finished = new Promise(resolve => { firstFinished = resolve; });
    await check('late response on A cannot replace B or a new view of A', async (page, calls) => {
      try {
        await page.goto(BASE + `/#/nodes/${repeater.public_key}`);
        await waitText(page, 'Loading request statistics');
        await started;
        await page.evaluate(pk => { location.hash = '#/nodes/' + pk; }, room.public_key);
        await page.waitForSelector(section + `[data-node="${room.public_key}"]`);
        await waitText(page, 'Probable exit');
        await page.evaluate(pk => { location.hash = '#/nodes/' + pk; }, repeater.public_key);
        await page.waitForSelector(section + `[data-node="${repeater.public_key}"]`);
        await waitText(page, 'Probable exit');
        releaseFirst();
        await finished;
        // Wait until the browser has finished consuming the held response.
        await page.waitForLoadState('networkidle');
        assert(!(await page.locator(section).innerText()).includes('999 requests'));
        assert.equal(calls.length, 3);
      } finally { releaseFirst(); }
    }, { answer: (() => { let n = 0; return async route => {
      if (++n === 1) {
        firstStarted();
        await held;
        try { await route.fulfill({ json: { ...sample, requesters: [{prefix:'ab', requests:999}] } }); }
        finally { firstFinished(); }
      } else await route.fulfill({ json: sample });
    }; })() });
  } finally { await browser.close(); }
  console.log(`${passed} node-request E2E cases passed`);
})().catch(err => { console.error(err); process.exitCode = 1; });
