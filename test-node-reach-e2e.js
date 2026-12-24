// E2E for the per-node Reach page (#/nodes/<pubkey>/reach).
// Defaults to localhost:3000 — NEVER point at prod (AGENTS.md). CI sets BASE_URL.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const BASE = process.env.BASE_URL || 'http://localhost:3000';

async function getJson(page, url) {
  const resp = await page.request.get(url);
  if (!resp.ok()) throw new Error('GET ' + url + ' → HTTP ' + resp.status());
  return resp.json();
}

async function checkScanLimit(browser) {
  const page = await browser.newPage();
  const pk = 'aaaa'.repeat(16);
  const peer = 'bbbb'.repeat(16);
  await page.route('**/api/nodes/' + pk + '/reach?*', route => {
    const days = Number(new URL(route.request().url()).searchParams.get('days'));
    const window = { days, since: '2025-01-01T00:00:00Z' };
    if (days !== 14) window.truncated = days === 7 || days === 1;
    if (days === 7) window.newest_first = true; // new V3 capped selection
    const links = days === 1 ? [] : [{
      pubkey: peer, name: 'Test neighbour', we_hear: 5, they_hear: 2, bottleneck: 2, bidir: true
    }];
    return route.fulfill({ json: {
      node: { pubkey: pk, name: 'Test repeater', role: 'repeater' },
      window, reliable_tokens: ['aaaa'], links, direct_observers: [],
      importance: {
        neighbor_degree: 4, degree_rank: 2, nodes_with_edges: 9, rank_status: 'ranked',
        relay_observations: links.length * 7, bidirectional_links: links.length, direct_observers: 0
      }
    } });
  });

  await page.goto(BASE + '/#/nodes/' + pk + '/reach');
  const warning = page.locator('.nq-partial');
  await warning.waitFor({ timeout: 5000 });
  assert.match(await warning.innerText(), /shorter/i);
  assert.match(await warning.innerText(), /all.time/i);
  assert.match(await warning.innerText(), /most recent matching observations/i);
  assert.equal(await page.locator('#nqRows tr').count(), 1);
  assert.match(await page.locator('.analytics-stats').first().innerText(), /#2 \/ 9/);

  async function selectDays(days) {
    const button = page.locator('#nqDays button[data-days="' + days + '"]');
    await button.click();
    await page.locator('#nqDays button[data-days="' + days + '"][aria-pressed="true"]').waitFor();
  }
  await selectDays(30); // explicit false
  assert.equal(await warning.count(), 0);
  await selectDays(1); // partial with no observed links, at the shortest available period
  assert.ok(await warning.isVisible());
  assert.doesNotMatch(await warning.innerText(), /most recent/i); // old/V2 answer: no ordering guarantee
  assert.doesNotMatch(await warning.innerText(), /try a shorter/i);
  assert.match(await page.locator('.nq-empty').innerText(), /scanned/i);
  assert.doesNotMatch(await page.locator('.nq-empty').innerText(), /try a longer/i);
  await selectDays(14); // legacy response without the flag
  assert.equal(await warning.count(), 0);
  await page.close();
}

(async () => {
  const browser = await chromium.launch();
  await checkScanLimit(browser);
  const page = await browser.newPage();

  // A repeater is most likely to have reach data (it relays).
  const nodes = await getJson(page, BASE + '/api/nodes?role=repeater&limit=1');
  if (!nodes.nodes || !nodes.nodes.length) {
    console.log('node-reach E2E SKIP (no repeater in dataset)');
    await browser.close();
    return;
  }
  const pk = nodes.nodes[0].public_key;

  // 1. The endpoint returns the documented shape.
  const reach = await getJson(page, BASE + '/api/nodes/' + pk + '/reach?days=7');
  for (const k of ['node', 'window', 'reliable_tokens', 'importance', 'links', 'direct_observers']) {
    if (!(k in reach)) throw new Error('reach response missing key: ' + k);
  }
  if (!Array.isArray(reach.links)) throw new Error('reach.links must be an array');

  // 2. The page renders.
  await page.goto(BASE + '/#/nodes/' + pk + '/reach');
  await page.waitForSelector('.nq-head', { timeout: 20000 });
  if (!(await page.locator('h2', { hasText: 'Reach' }).count())) {
    throw new Error('Reach header missing');
  }

  // 3. If this node is identifiable, exercise the table, toggles and links.
  if (reach.reliable_tokens.length && (await page.locator('#nqRows').count())) {
    await page.waitForSelector('#nqIncoming');
    await page.waitForSelector('#nqOutgoing');

    // Derive the EXACT expected row counts from the API so the toggles are
    // verified, not just "didn't shrink" (tautology). Base shows two-way only;
    // incoming adds we-only links; +outgoing adds the rest (= all links).
    const twoWayExp = reach.links.filter(l => l.bidir).length;
    const weOnlyExp = reach.links.filter(l => !l.bidir && l.we_hear > 0 && l.they_hear === 0).length;
    const allExp = reach.links.length;

    const base = await page.locator('#nqRows tr').count();
    if (base !== twoWayExp) throw new Error(`base rows ${base} != two-way ${twoWayExp}`);
    await page.check('#nqIncoming');
    const withIncoming = await page.locator('#nqRows tr').count();
    if (withIncoming !== twoWayExp + weOnlyExp) {
      throw new Error(`incoming rows ${withIncoming} != two-way+we-only ${twoWayExp + weOnlyExp}`);
    }
    await page.check('#nqOutgoing');
    const withBoth = await page.locator('#nqRows tr').count();
    if (withBoth !== allExp) throw new Error(`both-toggles rows ${withBoth} != all links ${allExp}`);

    // Neighbour rows link to a node detail page.
    if (await page.locator('#nqRows a.nq-link').count()) {
      const href = await page.locator('#nqRows a.nq-link').first().getAttribute('href');
      if (!href || !href.startsWith('#/nodes/')) throw new Error('neighbour link malformed: ' + href);
    }

    // Map must render whenever the node and at least one link have GPS (no
    // swallowed failure). node-reach.js only builds the map when the node
    // itself has a location. L.map('nqMap') puts .leaflet-container on #nqMap
    // itself, so the selector is a compound one, not a descendant one.
    if (reach.node.lat != null && reach.links.some(l => l.lat != null && l.lon != null)) {
      await page.waitForSelector('#nqMap.leaflet-container', { timeout: 10000 });
      await page.waitForSelector('#nqMap .leaflet-map-pane', { state: 'attached', timeout: 10000 });
    }
  }

  console.log('node-reach E2E OK');
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
