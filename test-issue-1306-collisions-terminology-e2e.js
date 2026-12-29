#!/usr/bin/env node
/**
 * #1306 — Prefix Tool & Collisions tabs use the word "collisions" with
 * different meanings; Prefix Tool doesn't list WHICH prefixes/nodes
 * collide.
 *
 * Asserts (would fail on master):
 *  1. Prefix Tool Network Overview cards use disambiguating wording
 *     ("address conflicts" or "would-collide") rather than bare
 *     "collisions" — and include a cross-reference link to
 *     `#/analytics?tab=collisions`.
 *  2. When a tier has colliding slices (1-byte in the e2e fixture has
 *     20), an expandable toggle is rendered; clicking it reveals a
 *     table with at least 2 node links (`#/nodes/<pubkey>`).
 *  3. The Collisions (Hash Issues) tab body contains the reverse
 *     cross-reference link back to `#/analytics?tab=prefix-tool`
 *     framed around "actually observed" / packet traffic wording.
 *  4. #1914: shared Hash Issues links restore the selected byte size and
 *     its server data; selection survives navigation and refreshes.
 *  5. Prefix collisions navigates to the selected risk section by click,
 *     keyboard or touch under CSP; zero collisions remains a statistic.
 *
 * The shared server's config has no areas, so the area filter's refresh runs
 * against a server of its own with two (E2E_PORT_BASE, default 18060).
 *
 * Usage: BASE_URL=http://localhost:13581 CORESCOPE_SERVER_BIN=./corescope-server \
 *   CORESCOPE_MIGRATE_BIN=./corescope-migrate node test-issue-1306-collisions-terminology-e2e.js
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
process.env.E2E_PORT_BASE = process.env.E2E_PORT_BASE || '18060';
const { requiredFile, startServer, stop } = require('./tests/e2e-1055-live');

let BASE = process.env.BASE_URL || 'http://localhost:13581';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  \u2713 ' + name); }
  catch (e) { failed++; console.error('  \u2717 ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

async function openPrefixTool(page) {
  await page.goto(BASE + '/#/analytics?tab=prefix-tool', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__collisionsThemeReady);
  await page.waitForSelector('#ptOverview', { timeout: 15000 });
  // expand the overview body (collapsed by default)
  await page.evaluate(() => {
    const body = document.getElementById('ptOverviewBody');
    if (body) body.style.display = '';
  });
}

async function openCollisions(page, query = '') {
  await page.goto('about:blank');
  await page.goto(BASE + '/#/analytics?tab=collisions' + query, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#hashMatrixSection', { timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('#hashMatrix .analytics-stat-value'));
}

function hashParams(page) {
  return new URLSearchParams(new URL(page.url()).hash.split('?')[1] || '');
}

async function refreshCollisions(page, action) {
  const previous = await page.locator('#hashMatrix').elementHandle();
  await action();
  await page.waitForFunction(el => !el.isConnected, previous);
  await previous.dispose();
}

async function assertHashView(page, bytes, collisionData) {
  await page.waitForFunction(() => window.__collisionsThemeReady);
  await page.waitForFunction(() => document.querySelector('#hashMatrix .analytics-stat-value'));
  const selected = page.locator('#hashByteSelector .hash-byte-btn.active');
  assert(await selected.count() === 1, 'Exactly one byte-size button should be selected');
  const actual = await selected.getAttribute('data-bytes');
  assert(actual === String(bytes), `Expected ${bytes}-byte selection, got ${actual}`);
  const riskTitle = await page.locator('#collisionRiskTitle').textContent();
  assert(riskTitle.includes(bytes + '-Byte Collision Risk'), 'Risk title does not match selected byte size');
  const usingCard = page.locator('#hashMatrix .analytics-stat-card').nth(1);
  assert((await usingCard.textContent()).includes('Using ' + bytes + '-byte ID'), 'Matrix uses the wrong byte-size data');
  const expected = collisionData.by_size[String(bytes)];
  assert(!!expected, 'Fixture must include ' + bytes + '-byte collision data');
  const usingCount = Number((await usingCard.locator('.analytics-stat-value').textContent()).replace(/,/g, ''));
  assert(usingCount === (expected.stats.using_this_size || 0), 'Matrix count differs from the selected server data');
  assert(await page.locator('#hashMatrix .hash-matrix-table').count() === (bytes === 3 ? 0 : 1), 'Expected a grid only for 1-byte and 2-byte views');
  const prefixes = await page.locator('#collisionList tbody tr > td:first-child').allTextContents();
  assert(JSON.stringify(prefixes) === JSON.stringify((expected.collisions || []).map(c => c.prefix)), 'Collision risk rows differ from the selected server data');
  if (!prefixes.length) {
    assert((await page.locator('#collisionList').textContent()).includes('No ' + bytes + '-byte'), 'Empty collision result should name the selected byte size');
  }
}

// Nonempty matrix counts for all three render paths, independent of the
// real fixture's collision distribution. 1/2-byte cards derive their
// counts from cells; 3-byte uses stats.collision_count.
function collisionControlFixture() {
  const nodes = [1, 2].map(n => ({ public_key: 'ab1234' + String(n).padStart(58, '0'), name: 'Repeater ' + n, role: 'repeater' }));
  const risk = prefix => ({ prefix, appearances: 1, classification: 'unknown', nodes });
  const stats = { total_nodes: 2, using_this_size: 2, unique_prefixes: 1, collision_count: 1 };
  return { inconsistent_nodes: [], by_size: {
    1: { stats, one_byte_cells: { AB: nodes }, collisions: [risk('AB')] },
    2: { stats, two_byte_cells: { AB: { group_nodes: nodes, max_collision: 2, collision_count: 1, two_byte_map: { AB12: nodes } } }, collisions: [risk('AB12')] },
    3: { stats, collisions: [risk('AB1234')] }
  } };
}

async function assertCollisionControl(browser, mobile) {
  const ctx = await browser.newContext(mobile
    ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }
    : { viewport: { width: 1280, height: 800 } });
  try {
    const origin = new URL(BASE).origin;
    // Keep this test local and enforce inline-handler CSP even if the
    // local server is configured to run with a looser development policy.
    await ctx.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await ctx.route(url => url.origin === origin && url.pathname === '/', async route => {
      const response = await route.fetch();
      const headers = response.headers();
      headers['content-security-policy'] = [headers['content-security-policy'], "script-src-attr 'none'"].filter(Boolean).join(', ');
      await route.fulfill({ response, headers });
    });
    const fixture = collisionControlFixture();
    let collisionRequests = 0;
    await ctx.route('**/api/analytics/hash-collisions*', route => {
      collisionRequests++;
      return route.fulfill({ json: fixture });
    });
    await ctx.addInitScript(() => {
      window.addEventListener('theme-refresh', () => { window.__collisionsThemeReady = true; }, { once: true });
      window.__collisionCspViolations = [];
      document.addEventListener('securitypolicyviolation', e => {
        if (e.effectiveDirective === 'script-src-attr') window.__collisionCspViolations.push(e.blockedURI);
      });
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(15000);
    const card = page.locator('#hashMatrix .analytics-stat-card').filter({ hasText: 'Prefix collisions' });
    const risk = page.locator('#collisionRiskSection');
    const installScrollProbe = () => risk.evaluate(el => {
      const original = el.scrollIntoView.bind(el);
      el.dataset.testScrollCount = '0';
      el.scrollIntoView = options => {
        el.dataset.testScrollCount = String(Number(el.dataset.testScrollCount) + 1);
        original(options);
      };
    });
    const scrollCount = () => risk.getAttribute('data-test-scroll-count').then(Number);
    const activate = locator => mobile ? locator.tap() : locator.click();
    async function checkScroll(expected) {
      // Let the browser dispatch securitypolicyviolation for a blocked
      // inline handler before reporting the result of the actual action.
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const csp = await page.evaluate(() => window.__collisionCspViolations);
      assert(await scrollCount() === expected, `Expected ${expected} risk scroll(s), got ${await scrollCount()} (CSP violations: ${JSON.stringify(csp)})`);
      assert(!csp.length, 'Prefix collisions must not trigger an inline-handler CSP violation');
    }

    await openCollisions(page);
    await assertHashView(page, 1, fixture);
    await installScrollProbe();
    let expectedScrolls = 0;
    const initialRequests = collisionRequests;
    for (const bytes of [1, 2, 3, 1]) {
      if (hashParams(page).get('bytes') !== String(bytes)) await activate(page.locator(`.hash-byte-btn[data-bytes="${bytes}"]`));
      await assertHashView(page, bytes, fixture);
      // Exercise the nested value/icon, not just the button surface.
      await activate(card.locator('.analytics-stat-value'));
      await checkScroll(++expectedScrolls);
      assert(await card.evaluate(el => el.tagName === 'BUTTON' && el.type === 'button' && el.tabIndex === 0), 'Nonzero collisions must render a focusable native button');
      assert(await card.getAttribute('aria-controls') === 'collisionRiskSection', 'Collision control must name its target section');
      const before = hashParams(page).get('bytes');
      if (!mobile) {
        await card.press('Enter');
        await checkScroll(++expectedScrolls);
        await card.press('Space');
        await checkScroll(++expectedScrolls);
      }
      assert(hashParams(page).get('bytes') === before, 'Activating the card must retain byte size');
    }
    assert(collisionRequests === initialRequests, 'Byte switching and activating cards must not refetch collision data');

    await refreshCollisions(page, () => page.evaluate(() => window.dispatchEvent(new Event('theme-refresh'))));
    await assertHashView(page, 1, fixture);
    await installScrollProbe();
    await activate(card);
    await checkScroll(1);

    // A cold re-entry with a zero-count response must not expose an action,
    // even after previously showing an actionable card.
    fixture.by_size[3] = { stats: { ...fixture.by_size[3].stats, collision_count: 0 }, collisions: [] };
    await openCollisions(page, '&bytes=3');
    await assertHashView(page, 3, fixture);
    await installScrollProbe();
    assert(await card.evaluate(el => el.tagName === 'DIV' && el.tabIndex < 0 && !el.hasAttribute('aria-controls')), 'Zero collisions must not be a focusable control');
    await activate(card);
    await checkScroll(0);
  } finally {
    await ctx.close();
  }
}

(async () => {
  const requireChromium = process.env.CHROMIUM_REQUIRE === '1';
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    });
  } catch (err) {
    if (requireChromium) {
      console.error('test-issue-1306-collisions-terminology-e2e.js: FAIL — Chromium required but unavailable: ' + err.message);
      process.exit(1);
    }
    console.log('test-issue-1306-collisions-terminology-e2e.js: SKIP (Chromium unavailable: ' + err.message.split('\n')[0] + ')');
    process.exit(0);
  }

  const ctx = await browser.newContext({ viewport: { width: 1400, height: 1200 } });
  // Initial theme loading rebuilds analytics once; wait for it before
  // interacting with an expanded panel or asserting the restored view.
  await ctx.addInitScript(() => {
    window.addEventListener('theme-refresh', () => { window.__collisionsThemeReady = true; }, { once: true });
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror', (e) => console.error('[pageerror]', e.message));

  console.log('\n=== #1306 collisions-terminology E2E against ' + BASE + ' ===');

  await step('Prefix Tool overview uses disambiguated wording + cross-ref link', async () => {
    await openPrefixTool(page);
    const overviewText = (await page.locator('#ptOverview').textContent()) || '';
    const lower = overviewText.toLowerCase();
    // Must contain disambiguating phrasing
    const hasDisambig = lower.includes('address conflict') || lower.includes('would-collide') || lower.includes('would collide');
    assert(hasDisambig, 'Prefix Tool overview should use "address conflict" or "would-collide" terminology, got: ' + overviewText.slice(0, 200));
    // Must include a cross-reference link to the Collisions/Hash Issues tab
    const xrefHref = await page.locator('#ptOverview a[href="#/analytics?tab=collisions"]').count();
    assert(xrefHref >= 1, 'Prefix Tool overview missing cross-reference link to #/analytics?tab=collisions');
  });

  await step('Tier with colliding slices renders expandable list of WHICH nodes collide', async () => {
    await openPrefixTool(page);
    // Find the toggle for any tier (1-byte fixture has 20 theoretical collisions)
    const toggle = page.locator('[data-pt-collide-toggle]').first();
    const count = await toggle.count();
    assert(count >= 1, 'No expandable "which collides" toggle found in Network Overview');
    await toggle.click();
    // After click, a panel with node links should appear
    const panel = page.locator('[data-pt-collide-panel]').first();
    await panel.waitFor({ state: 'visible', timeout: 4000 });
    const nodeLinks = await panel.locator('a[href^="#/nodes/"]').count();
    assert(nodeLinks >= 2, 'Expanded collision panel should list >=2 node links, got ' + nodeLinks);
  });

  await step('Collisions tab includes reverse cross-reference to Prefix Tool', async () => {
    await openCollisions(page);
    // Look for a link back to the prefix-tool tab with "actually observed" framing nearby
    const bodyText = (await page.locator('#hashIssuesToc, .analytics-card').first().locator('xpath=ancestor-or-self::*').last().textContent()) || '';
    const fullText = await page.evaluate(() => document.body.innerText);
    const lower = fullText.toLowerCase();
    const hasObservedFraming = lower.includes('actually observed') || lower.includes('observed in actual packet') || lower.includes('observed in packet traffic');
    assert(hasObservedFraming, 'Collisions tab missing "actually observed" framing line');
    const xref = await page.locator('a[href="#/analytics?tab=prefix-tool"]').count();
    assert(xref >= 1, 'Collisions tab missing cross-reference link to #/analytics?tab=prefix-tool');
  });

  const collisionResponse = await page.request.get(BASE + '/api/analytics/hash-collisions');
  assert(collisionResponse.ok(), 'Local collision API must respond successfully');
  const collisionData = await collisionResponse.json();

  for (const section of ['hashMatrixSection', 'collisionRiskSection']) {
    for (const bytes of [1, 2, 3]) {
      await step(`#1914: ${bytes}-byte ${section} deep link restores selection and data`, async () => {
        await openCollisions(page, '&section=' + section + '&bytes=' + bytes);
        await assertHashView(page, bytes, collisionData);
        assert(hashParams(page).get('section') === section, 'Deep link must retain the target section');
      });
    }
  }

  await step('#1914: byte clicks update a reloadable URL without losing other parameters', async () => {
    await openCollisions(page, '&section=collisionRiskSection&window=7d&filter=kept');
    for (const bytes of [2, 3, 1]) {
      await page.locator(`.hash-byte-btn[data-bytes="${bytes}"]`).click();
      const params = hashParams(page);
      assert(params.get('bytes') === String(bytes), `Byte click should write bytes=${bytes}, got ${params.get('bytes')}`);
      assert(params.get('section') === 'collisionRiskSection' && params.get('window') === '7d' && params.get('filter') === 'kept', 'Byte click must preserve other parameters');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await assertHashView(page, bytes, collisionData);
    }
  });

  await step('#1914: section and top links preserve byte size and other parameters', async () => {
    await openCollisions(page, '&bytes=3&window=7d&filter=kept');
    for (const section of ['hashMatrixSection', 'collisionRiskSection', 'inconsistentHashSection']) {
      const link = page.locator(`#hashIssuesToc a[href*="section=${section}"]`);
      const params = new URLSearchParams((await link.getAttribute('href')).split('?')[1]);
      assert(params.get('bytes') === '3' && params.get('window') === '7d' && params.get('filter') === 'kept', 'Section href must carry the selected view for copying or opening');
      await link.click();
      await assertHashView(page, 3, collisionData);
      assert(hashParams(page).get('section') === section, 'Section click must update its URL target');
    }
    await page.locator('#collisionRiskSection a', { hasText: 'top' }).click();
    await assertHashView(page, 3, collisionData);
    assert(!hashParams(page).has('section') && hashParams(page).get('bytes') === '3', 'Top link should clear only the section');
  });

  await step('#1914: time-window, tab and theme refreshes retain the chosen byte size', async () => {
    await openCollisions(page);
    await page.locator('.hash-byte-btn[data-bytes="2"]').click();
    await refreshCollisions(page, () => page.locator('#analyticsTimeWindow').selectOption('24h'));
    await page.waitForFunction(() => new URLSearchParams(location.hash.split('?')[1]).get('window') === '24h');
    await assertHashView(page, 2, collisionData);
    await page.locator('#analyticsTabs [data-tab="hashsizes"]').click();
    await page.locator('#analyticsTabs [data-tab="collisions"]').click();
    await assertHashView(page, 2, collisionData);
    await page.evaluate(() => window.dispatchEvent(new Event('theme-refresh')));
    await assertHashView(page, 2, collisionData);
    assert(hashParams(page).get('bytes') === '2' && hashParams(page).get('window') === '24h', 'Refreshes must preserve the view URL');
  });

  for (const value of [null, '', '0', '4', '-1', '2.5', '2bytes', '02', 'NaN']) {
    await step(`#1914: ${value === null ? 'missing' : JSON.stringify(value)} byte size safely defaults to 1`, async () => {
      await openCollisions(page, value === null ? '' : '&bytes=' + encodeURIComponent(value));
      await assertHashView(page, 1, collisionData);
    });
  }

  // The page must show what the server answers for the chosen filter. 2-byte,
  // not 3: the fixture has no 3-byte repeater, so with or without a filter the
  // page said 0, and a filter that was never sent passed.
  async function filterRefresh(filter, all) {
    await openCollisions(page, '&bytes=2');
    const container = page.locator(filter === 'region' ? '#analyticsRegionFilter' : '#analyticsAreaFilter');
    const options = container.locator(`[data-${filter}]:not([data-${filter}="__all__"])`);
    await options.first().waitFor({ state: 'attached' });
    const using = (d) => d.by_size['2'].stats.using_this_size;
    // Two options whose numbers differ from no filter and from each other: a
    // page that sends the same option whatever is chosen shows a wrong number.
    const picks = new Map();
    for (const selected of await options.evaluateAll((els, f) => els.map((el) => el.getAttribute('data-' + f)), filter)) {
      const response = await page.request.get(BASE + '/api/analytics/hash-collisions?' + filter + '=' + encodeURIComponent(selected));
      assert(response.ok(), 'Filtered collision API must respond successfully');
      const filtered = await response.json();
      if (using(filtered) !== using(all) && !picks.has(using(filtered))) picks.set(using(filtered), { selected, filtered });
      if (picks.size === 2) break;
    }
    assert(picks.size === 2, `two ${filter}s with numbers of their own are needed (no filter: ${using(all)}), found ${[...picks.values()].map((p) => p.selected)}`);
    const dropdown = container.locator('.region-dropdown-trigger');
    for (const { selected, filtered } of picks.values()) {
      if (await dropdown.count()) await dropdown.click();
      await refreshCollisions(page, () => container.locator(`[data-${filter}="${selected}"]`).click());
      await assertHashView(page, 2, filtered);
      assert(hashParams(page).get('bytes') === '2', 'Filter refresh must preserve the byte-size URL');
      if (await dropdown.count()) await dropdown.click();
      await refreshCollisions(page, () => container.locator(`[data-${filter}="__all__"]`).click());
      await assertHashView(page, 2, all);
    }
  }
  await step('#1914: region filter refresh retains byte size and selects its server data', () => filterRefresh('region', collisionData));
  await step('#1914: area filter refresh retains byte size and selects its server data', async () => {
    const shared = BASE, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs1306-'));
    let own;
    try {
      own = await startServer(requiredFile('CORESCOPE_SERVER_BIN'), dir, {
        SJC: { label: 'San Jose', latMin: 37.20, latMax: 37.45, lonMin: -122.10, lonMax: -121.70 },
        EBAY: { label: 'East Bay', latMin: 37.60, latMax: 38.00, lonMin: -122.35, lonMax: -121.90 },
      }, []);
      BASE = own.base;
      const all = await page.request.get(BASE + '/api/analytics/hash-collisions');
      assert(all.ok(), 'Collision API must respond successfully');
      await filterRefresh('area', await all.json());
    } finally {
      BASE = shared;
      if (own) await stop(own.child);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await step('#1914: nonempty risk rows follow deep-linked and clicked byte sizes', async () => {
    const prefixesBySize = { 1: ['A1'], 2: ['B2C3', 'B2D4'], 3: ['D4E5F6'] };
    const routePattern = '**/api/analytics/hash-collisions*';
    await page.route(routePattern, async route => {
      const response = await route.fetch();
      const json = await response.json();
      // Keep the real matrix data, but distinguish each risk list even
      // when the local fixture has no observed collisions.
      for (const [bytes, prefixes] of Object.entries(prefixesBySize)) {
        json.by_size[bytes].collisions = prefixes.map(prefix => ({
          prefix, appearances: 1, with_coords: 0, classification: 'unknown', nodes: []
        }));
      }
      await route.fulfill({ response, json });
    });
    try {
      await openCollisions(page, '&section=collisionRiskSection&bytes=2');
      await page.waitForFunction(() => window.__collisionsThemeReady);
      for (const bytes of [2, 3, 1]) {
        if (bytes !== 2) await page.locator(`.hash-byte-btn[data-bytes="${bytes}"]`).click();
        const prefixes = await page.locator('#collisionList tbody tr > td:first-child').allTextContents();
        assert(JSON.stringify(prefixes) === JSON.stringify(prefixesBySize[bytes]),
          `Expected ${bytes}-byte risk prefixes ${prefixesBySize[bytes]}, got ${prefixes}`);
      }
    } finally {
      await page.unroute(routePattern);
    }
  });

  await step('Prefix collisions card supports click and keyboard under CSP (desktop)', () => assertCollisionControl(browser, false));
  await step('Prefix collisions card supports touch under CSP (phone)', () => assertCollisionControl(browser, true));

  await browser.close();

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed > 0) {
    console.error('test-issue-1306-collisions-terminology-e2e.js: FAIL');
    process.exit(1);
  }
  console.log('test-issue-1306-collisions-terminology-e2e.js: PASS');
})();
