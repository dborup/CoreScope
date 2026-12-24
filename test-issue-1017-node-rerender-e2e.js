#!/usr/bin/env node
/* E2E (#1017, review of PR #1153): the full node page's re-render guards.
 *
 * A re-render of the node already shown (the load-time theme-refresh, a
 * customizer or timestamp-mode change) keeps #fullPathsSection and
 * #node-clock-skew in place until their new answer replaces them. With the
 * paths and clock-skew answers played by Playwright, on a phone (375x560):
 *
 *   1. the Paths heading follows every answer of a same-node re-render: the
 *      counts for an answer with paths, the plain title for an empty or a
 *      failed answer (never the old counts above "No paths observed");
 *   2. a clock-skew answer without severity hides the section that the
 *      re-render kept shown;
 *   3. navigating from node A to node B keeps neither A's paths, A's clock
 *      skew nor A's scroll position: B starts at the top with its own
 *      sections loading.
 *
 * The pubkey guard of the re-render itself (fullNodeKeep) is pinned by the
 * unit tests in test-frontend-helpers.js: navigate() always builds a new
 * #nodeFullBody, so step 3 checks the behaviour, not that guard.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1017-node-rerender-e2e.js
 */
'use strict';

const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const TIMEOUT = 15000;
// How long an answer may take to reach the page once its response is in.
const SETTLE = 3000;

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

// Counts re-renders of #nodeFullBody after a theme-refresh in
// window.__rerenders (a new first card), like the M6 photo suite.
function countRerenders() {
  window.__rerenders = 0;
  window.__refreshes = 0;
  window.addEventListener('theme-refresh', () => {
    window.__refreshes++;
    const body = document.getElementById('nodeFullBody');
    if (!body) { window.__rerenders++; return; }
    const old = body.querySelector(':scope > .node-full-card');
    const mo = new MutationObserver(() => {
      const now = body.querySelector(':scope > .node-full-card');
      if (now && now !== old) { mo.disconnect(); window.__rerenders++; }
    });
    mo.observe(body, { childList: true });
  });
}

const onePath = (pk) => ({
  node: { public_key: pk },
  paths: [{
    hops: [{ prefix: pk.slice(0, 2).toUpperCase(), name: 'E2E hop', pubkey: pk }],
    count: 2, lastSeen: new Date().toISOString(), sampleHash: 'e2e0000000000001',
  }],
  totalPaths: 1, totalTransmissions: 2,
});
const noPaths = (pk) => ({ node: { public_key: pk }, paths: [], totalPaths: 0, totalTransmissions: 0 });
const skewShown = { severity: 'warning', recentMedianSkewSec: 600, medianSkewSec: 600, samples: [] };

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  const ctx = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true });
  await ctx.addInitScript(countRerenders);
  const page = await ctx.newPage();
  page.setDefaultTimeout(TIMEOUT);
  const pageErrors = [];
  page.on('pageerror', (e) => { pageErrors.push(e.message); console.error('[pageerror]', e.message); });

  console.log(`\n=== #1017 node page re-render E2E against ${BASE} ===`);

  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  const [A, B] = await page.evaluate(async () => {
    const d = await (await fetch('/api/nodes?limit=20')).json();
    return (d.nodes || []).slice(0, 2).map(n => n.public_key);
  });
  assert(A && B && A !== B, 'need two nodes from /api/nodes');
  console.log('  → node A ' + A.slice(0, 12) + '…, node B ' + B.slice(0, 12) + '…');

  // The answers each node gets next; a held answer waits for its release.
  const next = { [A]: { paths: onePath(A), skew: skewShown }, [B]: { paths: null, skew: {} } };
  let releaseB = null;
  const heldB = new Promise((resolve) => { releaseB = resolve; });
  for (const pk of [A, B]) {
    await page.route((u) => new URL(u).pathname === '/api/nodes/' + pk + '/paths', async (route) => {
      if (pk === B) await heldB;
      const answer = next[pk].paths;
      if (answer === 'fail') return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"e2e"}' });
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(answer || noPaths(pk)) });
    });
    await page.route((u) => new URL(u).pathname === '/api/nodes/' + pk + '/clock-skew', (route) =>
      route.fulfill({ contentType: 'application/json', body: JSON.stringify(next[pk].skew) }));
  }

  const state = () => page.evaluate(() => {
    const body = document.getElementById('nodeFullBody');
    const head = document.querySelector('#fullPathsSection h4');
    const content = document.getElementById('fullPathsContent');
    const skew = document.getElementById('node-clock-skew');
    return {
      node: body && body.getAttribute('data-node'),
      scrollTop: body ? body.scrollTop : null,
      heading: head ? head.textContent.trim() : null,
      content: content ? content.textContent.trim() : null,
      skewShown: !!skew && skew.style.display !== 'none',
      fromA: !!(document.getElementById('fullPathsSection') || {}).__fromA || !!(skew || {}).__fromA,
    };
  });
  const contentHas = (text) => page.waitForFunction((t) => {
    const el = document.getElementById('fullPathsContent');
    return !!el && el.textContent.includes(t);
  }, text, { timeout: SETTLE });

  // A same-node re-render with the given answers; resolves once both the
  // paths answer is on the page and the clock-skew answer has come in.
  async function rerender(paths, skew, contentText) {
    next[A].paths = paths;
    next[A].skew = skew;
    const skewIn = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/nodes/' + A + '/clock-skew');
    const before = await page.evaluate(() => window.__rerenders);
    await page.evaluate(() => { invalidateApiCache(); window.dispatchEvent(new Event('theme-refresh')); });
    await page.waitForFunction((n) => window.__rerenders > n, before);
    await skewIn;
    await contentHas(contentText);
    const s = await state();
    assert(s.node === A, 'still node A: ' + s.node);
    return s;
  }

  await step('first render of node A shows the paths count and the clock skew', async () => {
    await page.goto(BASE + '/#/nodes/' + A, { waitUntil: 'domcontentloaded' });
    await contentHas('E2E hop');
    // Let the load-time theme-refresh pass first. It renders the page again
    // only when the theme came after the page was drawn (#1390), so the step
    // asks for one re-render itself.
    await page.waitForFunction(() => window.__refreshes >= 1);
    await page.evaluate(() => window.dispatchEvent(new Event('theme-refresh')));
    await page.waitForFunction(() => window.__rerenders >= 1);
    await contentHas('E2E hop');
    await page.waitForFunction(() => {
      const el = document.getElementById('node-clock-skew');
      return !!el && el.style.display !== 'none';
    });
    const s = await state();
    assert(s.heading === 'Paths Through This Node (1 unique, 2 transmissions)', 'heading: ' + s.heading);
  });

  await step('a same-node re-render whose paths answer fails drops the old counts from the heading', async () => {
    const s = await rerender('fail', skewShown, 'Failed to load paths');
    assert(s.heading === 'Paths Through This Node', 'stale heading above "Failed to load paths": ' + s.heading);
  });

  await step('a same-node re-render with paths again writes the counts', async () => {
    const s = await rerender(onePath(A), skewShown, 'E2E hop');
    assert(s.heading === 'Paths Through This Node (1 unique, 2 transmissions)', 'heading: ' + s.heading);
    assert(s.skewShown, 'clock skew with severity is shown');
  });

  await step('a same-node re-render with no paths and no skew severity: plain heading, skew hidden again', async () => {
    const s = await rerender(noPaths(A), {}, 'No paths observed through this node');
    assert(s.heading === 'Paths Through This Node', 'stale heading above "No paths observed": ' + s.heading);
    await page.waitForFunction(() => {
      const el = document.getElementById('node-clock-skew');
      return !!el && el.style.display === 'none';
    }, null, { timeout: SETTLE }).catch(() => {
      throw new Error('#node-clock-skew stays shown after an answer without severity');
    });
  });

  await step('navigating from node A to node B keeps none of A\'s parts nor its scroll', async () => {
    await rerender(onePath(A), skewShown, 'E2E hop');
    await page.waitForFunction(() => {
      const el = document.getElementById('node-clock-skew');
      return !!el && el.style.display !== 'none';
    }, null, { timeout: SETTLE });
    const scrolled = await page.evaluate(() => {
      const body = document.getElementById('nodeFullBody');
      document.getElementById('fullPathsSection').__fromA = true;
      document.getElementById('node-clock-skew').__fromA = true;
      body.scrollTop = body.scrollHeight;
      return body.scrollTop;
    });
    assert(scrolled > 200, 'node A page must scroll for this check (scrollTop ' + scrolled + ')');
    await page.evaluate((pk) => { location.hash = '#/nodes/' + pk; }, B);
    await page.waitForFunction((pk) => {
      const body = document.getElementById('nodeFullBody');
      return !!body && body.getAttribute('data-node') === pk && !!document.getElementById('fullPathsContent');
    }, B);
    const s = await state();
    assert(!s.fromA, 'node B shows a section kept from node A');
    assert(s.heading === 'Paths Through This Node', 'node B heading: ' + s.heading);
    assert(/Loading paths/.test(s.content), 'node B paths must load, not show A\'s: ' + s.content);
    assert(!s.skewShown, 'node B must not show node A\'s clock skew');
    assert(s.scrollTop < 50, 'node B must start at the top, not at A\'s scrollTop ' + scrolled + ' (got ' + s.scrollTop + ')');
    releaseB();
    await contentHas('No paths observed through this node');
  });

  await step('no page errors', async () => {
    assert(pageErrors.length === 0, pageErrors.join(' | '));
  });

  await browser.close();
  console.log(`\n${passed}/${passed + failed} passed`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(2); });
