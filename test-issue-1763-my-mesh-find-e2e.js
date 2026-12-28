'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();
const { postedKeys, summaryEntry, summaryFor } = require('./tests/e2e-my-mesh-summary');
const BASE = process.env.BASE_URL || 'http://localhost:3000';
const GRID = '#myNodesGrid';
const CARD = `${GRID} .my-node-card`;
const FIND = '#myMeshFind';
const SORT = '#myMeshSort';
const MORE = '#myNodesMore';
const BADGES = '/api/analytics/node-badges';

async function openHome(browser, width, height, theme, count, badgeReply, reverseSaved) {
  const phone = width === 375;
  const ctx = await browser.newContext({ viewport: { width, height }, hasTouch: phone, isMobile: phone, serviceWorkers: 'block' });
  const keys = Array.from({ length: count }, (_, i) => (i + 1).toString(16).padStart(64, '0'));
  const names = keys.map((_, i) => `Test node ${String(i + 1).padStart(2, '0')}`);
  const entries = {};
  keys.forEach((key, i) => {
    const heard = new Date(Date.now() - (count - i) * 60e3).toISOString();
    entries[key] = summaryEntry(key, {
      node: { name: names[i], role: 'repeater' },
      stats: { lastHeard: heard, lastAdvert: heard, lastAdvertSource: 'window', totalTransmissions: 10 },
      directObservers: [{ observer_id: 'fixture', observer_name: 'Local observer', packetCount: 5 }]
    });
  });
  await ctx.addInitScript(([appearance, saved]) => {
    localStorage.setItem('meshcore-theme', appearance);
    localStorage.setItem('meshcore-user-level', 'experienced');
    localStorage.setItem('meshcore-my-nodes', JSON.stringify(saved.map((pubkey) => ({ pubkey, name: '', addedAt: '2026-01-01T00:00:00Z' }))));
    ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
  }, [theme, reverseSaved ? keys.slice().reverse() : keys]);
  const calls = [];
  await ctx.route(`${BASE}/api/my-mesh/summary`, (r) => r.fulfill({ json: summaryFor(postedKeys(r.request()), entries) }));
  await ctx.route(`${BASE}/api/observers`, (r) => r.fulfill({ json: { observers: [] } }));
  if (badgeReply) {
    const badges = { nodes: [{ pubkey: keys[count - 1], badges: [{ kind: 'busiest', area: { name: 'Test area' }, passedOn: 10 }] }] };
    await ctx.route(`${BASE}${BADGES}`, async (r) => r.fulfill(await badgeReply(badges)));
  }
  ctx.on('request', (req) => {
    if (req.url().startsWith(`${BASE}/api/`)) calls.push(new URL(req.url()).pathname);
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.goto(`${BASE}/#/home?postnr=8000`, { waitUntil: 'load' });
  await page.locator(CARD).first().waitFor();
  const activate = (loc) => phone ? loc.tap() : loc.click();
  return { ctx, page, keys, names, entries, errors, calls, activate };
}

async function verify(browser, width, height, theme) {
  const { ctx, page, keys, names, errors, calls, activate } = await openHome(browser, width, height, theme, 60, null, true);
  try {
    const filter = page.locator(FIND), sort = page.locator(SORT), cards = page.locator(CARD);
    const params = () => new URLSearchParams(new URL(page.url()).hash.split('?')[1]);
    const first = () => cards.first().getAttribute('data-key');
    const phone = width === 375;
    const meshRequests = () => calls.filter((p) => p.startsWith('/api/my-mesh/') || /^\/api\/nodes\/[^/]+\/health$/.test(p));
    assert.deepEqual(meshRequests(), ['/api/my-mesh/summary']);
    await filter.waitFor();
    const displayedKeys = () => cards.evaluateAll((els) => els.map(el => el.dataset.key));
    assert.equal(await sort.inputValue(), 'my-order');
    assert.deepEqual(await displayedKeys(), keys.slice(-24).reverse(), 'the first page follows the saved order, not name or attention');
    await activate(filter);
    await filter.fill('Test node 0');
    assert.deepEqual(await displayedKeys(), keys.slice(0, 9).reverse(), 'a search preserves the saved order of its matches');
    await filter.fill(names[0].toUpperCase());
    assert.equal(await cards.count(), 1, 'filter also finds a node beyond the first page');
    assert.equal(await first(), keys[0]);
    assert.equal(params().get('find'), names[0].toUpperCase());
    assert.equal(params().get('postnr'), '8000', 'unrelated URL state survives');
    await filter.fill(keys[58]);
    assert.equal(await first(), keys[58], 'a public key is searchable as well as a name');
    await filter.fill('No matching fixture name');
    assert.equal(await cards.count(), 0);
    await activate(page.getByRole('button', { name: 'Show all nodes' }));
    assert.equal(await filter.inputValue(), '');
    assert.equal(params().has('find'), false);
    assert.equal(await cards.count(), 24);
    await sort.selectOption('name');
    assert.equal(await first(), keys[0]);
    await sort.selectOption('heard');
    assert.equal(await first(), keys[59]);
    await sort.selectOption('score');
    assert.equal(await first(), keys[0], 'all scores missing: name tie-break');
    await sort.selectOption('attention');
    assert.equal(params().get('sort'), 'attention', 'Attention is an explicit choice on Overview');
    await sort.selectOption('my-order');
    assert.equal(params().has('sort'), false);
    assert.deepEqual(await displayedKeys(), keys.slice(-24).reverse());
    await sort.selectOption('heard');
    await activate(filter);
    await filter.fill('Test node 60');
    if (phone) {
      const card = cards.first(), toggle = card.getByRole('button', { name: /^Test node 60/ });
      const evidence = card.locator('.mnc-evidence summary');
      assert.equal(await evidence.isVisible(), false, 'compact before an actual tap');
      assert((await toggle.boundingBox()).height >= 44, 'touch target is at least 44 px');
      await activate(toggle);
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
      assert.equal(await evidence.isVisible(), true, 'the same card details remain available');
      await activate(evidence);
      assert.equal(await evidence.locator('..').getAttribute('open'), '');
      await activate(toggle);
      assert.equal(await evidence.isVisible(), false);
    } else {
      assert.equal(await cards.first().locator('.mnc-evidence summary').isVisible(), true, 'desktop details remain available');
    }
    assert.deepEqual(meshRequests(), ['/api/my-mesh/summary'], 'filter/sort/compact toggle make no new data requests');
    await page.reload({ waitUntil: 'load' });
    await cards.first().waitFor();
    assert.equal(await filter.inputValue(), 'Test node 60');
    assert.equal(await sort.inputValue(), 'heard');
    assert.equal(await first(), keys[59]);
    assert.equal(await cards.count(), 1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'no horizontal overflow');
    assert.deepEqual(errors, []);
    console.log(`  ✓ ${width}×${height} ${theme}: filter, ordering, URL reload, layout, details and no extra data requests`);
  } finally { await ctx.close(); }
}

async function verifyBadgeRequests(browser, firstAnswer) {
  let release;
  const held = firstAnswer === 'pending' ? new Promise((resolve) => { release = resolve; }) : null;
  let setupReplies = 0;
  const { ctx, page, keys, names, errors, calls, activate } = await openHome(browser, 375, 560, 'light', 60, async (json) => {
    const n = ++setupReplies;
    if (held && n === 1) await held;
    return firstAnswer === 'failure' && n === 1 ? { status: 503 } : { json };
  });
  try {
    const card = page.locator(`${CARD}[data-key="${keys[59]}"]`);
    const find = page.locator(FIND), sort = page.locator(SORT);
    const badge = card.locator('.node-badge-label').filter({ hasText: 'Key relay in Test area' });
    const count = () => calls.filter((p) => p === BADGES).length;
    const cachedBadgeCount = () => page.evaluate((k) => NodeBadges.peek(k)?.length, keys[59]);
    assert.equal(await card.count(), 0, 'a repeater with a badge is outside the first page');
    assert.equal(count(), 1, 'Home preloads badges once');
    if (firstAnswer === 'pending') {
      await activate(find);
      await find.fill(names[59]);
      await activate(card.locator('.mm-compact-toggle'));
      assert.equal(await badge.count(), 0, 'the reply is still held');
      release();
      await badge.waitFor();
      await find.fill('');
      await sort.selectOption('heard');
      await badge.waitFor();
      assert.equal(count(), 1, 'search joins the pending reply; sort uses the fresh reply');
    } else {
      // Join the initial preload, then age only the badge cache. A failed
      // load is past its retry cooldown; a successful one is past its TTL.
      await page.evaluate(async () => { await NodeBadges.load(); });
      assert.equal(await cachedBadgeCount(), firstAnswer === 'failure' ? undefined : 1);
      await page.evaluate(() => NodeBadges.setClock(() => Date.now() + NodeBadges.KEEP_MS + NodeBadges.RETRY_MS));
      assert.equal(await cachedBadgeCount(), undefined);
      await activate(find);
      await find.fill(names[59]);
      await card.waitFor();
      await find.fill('');
      await sort.selectOption('heard');
      await card.waitFor();
      await page.waitForLoadState('networkidle');
      assert.equal(count(), 1, `search and sort must not retry the ${firstAnswer} GET ${BADGES}`);
      // An ordinary My Mesh data reload can refresh badges again. Start
      // with the target outside the page to exercise a newly drawn card.
      await sort.selectOption('name');
      await page.evaluate(() => MyNodes.importLocal(MyNodes.exportLocal()));
      await page.waitForFunction((k) => NodeBadges.peek(k)?.length === 1, keys[59]);
      await find.fill(names[59]);
      await activate(card.locator('.mm-compact-toggle'));
      await badge.waitFor();
      assert.equal(count(), 2, 'only the ordinary data reload refreshes badges');
    }
    assert.deepEqual(errors, []);
    console.log(`  ✓ badge GET, ${firstAnswer}: no request from filter or sort; normal and in-flight badges still work`);
  } finally { if (release) release(); await ctx.close(); }
}

async function measure(browser, mode) {
  for (const count of [15, 60]) {
    const { ctx, page, activate, keys, entries } = await openHome(browser, 375, 560, 'dark', count);
    try {
      while (await page.locator(MORE).count()) await activate(page.locator(MORE));
      assert.equal(await page.locator(CARD).count(), count);
      const height = await page.locator(GRID).evaluate((grid) => ({
        page: document.scrollingElement.scrollHeight,
        grid: grid.offsetHeight,
        row: Math.round(grid.querySelector('.my-node-card').getBoundingClientRect().height)
      }));
      if (process.env.SHOT_DIR) {
        await page.locator(GRID).evaluate((grid) => window.scrollTo(0, grid.getBoundingClientRect().top + scrollY - 112));
        await page.screenshot({ path: path.join(process.env.SHOT_DIR, `${mode}-${count}-nodes.png`), animations: 'disabled' });
      }
      console.log(`${mode} ${count} nodes height: ${JSON.stringify(height)}`);
      if (count === 60) {
        const stats = await page.evaluate(({ keys, entries }) => {
          const deps = {
            viewState: MyMeshViewState, attention: MyMeshAttention, activity: MyMeshActivity, observers: MyMeshObservers,
            heardBy: HeardBy, recommended: RecommendedAdverts, trends: MyMeshTrends, parts: MyMeshOverview.parts,
            reach: MyMeshReach, geo: GeoDistance, timeAgo: window.timeAgo, truncate: window.truncate,
          };
          const host = document.createElement('div'), grid = document.createElement('div'), overview = document.createElement('section');
          grid.className = 'my-nodes-grid';
          host.append(overview, grid);
          document.body.appendChild(host);
          try {
            const view = MyMeshOverview.create({ grid, overview, deps, wide: false });
            const input = { myNodes: keys.map((pubkey) => ({ pubkey })), summary: { nodes: Object.values(entries) },
              observerIndex: MyMeshObservers.index({ observers: [] }), nowMs: Date.now() };
            const render = () => { view.render(MyMeshOverview.buildModel(input, deps)); return grid.offsetHeight; };
            render();
            while (grid.querySelector('.my-nodes-more-btn')) grid.querySelector('.my-nodes-more-btn').click();
            if (grid.querySelectorAll('.my-node-card').length !== keys.length) throw new Error('redraw benchmark must show all nodes');
            render();
            const ms = [];
            for (let i = 0; i < 21; i++) {
              const start = performance.now();
              render();
              ms.push(performance.now() - start);
            }
            ms.sort((a, b) => a - b);
            return { median: ms[10], p95: ms[19], max: ms[20], runs: ms.length };
          } finally { host.remove(); }
        }, { keys, entries });
        console.log(`${mode} ${count} nodes keyed redraw ms, including layout: ${JSON.stringify(stats)}`);
      }
    } finally { await ctx.close(); }
  }
}

(async () => {
  const browser = await chromium.launch({ args: ['--disable-background-networking'] });
  try {
    if (process.env.MEASURE) await measure(browser, process.env.MEASURE);
    else {
      const failures = [];
      for (const firstAnswer of ['expired', 'failure', 'pending']) {
        try { await verifyBadgeRequests(browser, firstAnswer); } catch (e) { failures.push(e); }
      }
      if (failures.length) throw new AggregateError(failures, 'My Mesh badge requests');
      for (const [w, h] of [[375, 560], [1280, 800]]) {
        for (const theme of ['light', 'dark']) await verify(browser, w, h, theme);
      }
    }
  } finally { await browser.close(); }
})().catch((err) => { console.error(err); process.exitCode = 1; });
