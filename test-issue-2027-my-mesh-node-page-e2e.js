#!/usr/bin/env node
/* Port of upstream Kpa-clawbot/CoreScope#2027 (head e5536d20, "feat(home):
 * link My Mesh node cards to the node page") plus a keyboard-activation fix
 * found while browser-reproducing the reported finding (not in the upstream
 * commit): the card's own keydown handler called preventDefault()
 * unconditionally on Enter/Space before checking whether the event came
 * from a nested `.mnc-btn`/`.mnc-remove`. A `<button>`'s native
 * Enter/Space-to-click activation is suppressed by an ancestor's
 * preventDefault() on the bubbled keydown, so a keyboard user focused on
 * "Node page ->" (or any other card action button) could not activate it
 * at all -- confirmed here with Playwright's keyboard API (real key events,
 * not dispatchEvent/click()), not just by reading the code.
 *
 * Scope: public/home.js, public/home.css only.
 *
 * Real production rendering: the actual public/app.js, roles.js, home.js
 * and (for the mocked-404 step) nodes.js execute unmodified in a real
 * Chromium page. Only network responses are stubbed (a mock `api()`,
 * following the same technique test-packet-trace-alignment-e2e.js already
 * uses in this repo) -- no card HTML or event-handler logic is duplicated
 * into this test.
 *
 * Node route vs. node data: the button always navigates to the correct
 * `#/nodes/<pubkey>` route; what the detail page then shows depends on the
 * backend's node lookup (GET /api/nodes/{pubkey}). The mocked-404 step only
 * proves the frontend's handling of a 404 from that lookup. It makes no
 * claim about which nodes -- channel-only or otherwise -- the backend can
 * or cannot find.
 *
 * Failure reporting: every page a step opens is closed when the step ends,
 * and any pageerror or console.error that page raised fails the step. The
 * process only exits 0 when all EXPECTED_STEPS scenarios ran with zero
 * failures. SIGINT/SIGTERM/SIGHUP close the browser and exit non-zero.
 *
 * Run: CHROMIUM_REQUIRE=1 node test-issue-2027-my-mesh-node-page-e2e.js
 * (without CHROMIUM_REQUIRE=1 it SKIPs when Chromium is unavailable).
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');
const { SOURCE: SUMMARY_SOURCE } = require('./tests/e2e-my-mesh-summary.js');

const FILE = path.basename(__filename);
const ORIGIN = 'http://127.0.0.1:18739';
const PUB = path.join(__dirname, 'public');
// Bump together with any added/removed step(): a run that finishes fewer
// scenarios is reported as a failure, never as a pass.
const EXPECTED_STEPS = 25;
// Missing elements fail a scenario in seconds instead of Playwright's 30s.
const DEFAULT_TIMEOUT_MS = 5000;

// Real-shaped 64-hex-char pubkeys for the two card states.
// (Both had 63 characters; My Mesh no longer sends such a key, PR #1332 F2.)
const NORMAL_PK = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
const ERROR_PK = 'b2c3d4e5f60718293a4b5c6d7e8f9a1b2c3d4e5f60718293a4b5c6d7e8f9a1b2';
// Deliberately NOT a real MeshCore pubkey shape: the '+' is here only to
// prove encodeURIComponent() actually runs (real pubkeys are plain hex, so
// encoding them is a no-op and wouldn't catch a regression that dropped
// the encodeURIComponent() call).
const ENCODE_PK = 'deadbeef+cafebabe';
// Only ever served through a mocked 404 node lookup.
const MOCK_404_PK = '4040404040404040404040404040404040404040404040404040404040404040';

const HEALTH_OK = {
  node: { name: 'Repeater One', role: 'repeater', lat: null, lon: null },
  stats: { lastHeard: new Date().toISOString(), packetsToday: 12, avgSnr: 5, avgHops: 1.5 },
  directObservers: [{ observer_name: 'ObsOne' }], relayObservers: [],
  recentPackets: [],
};

let passed = 0, failed = 0;
let interrupted = null;
let stepPages = null;

async function step(name, fn) {
  if (interrupted) return;
  const pages = [];
  stepPages = pages;
  let problem = null;
  try {
    await fn();
  } catch (e) {
    problem = e.message;
  } finally {
    stepPages = null;
  }
  if (interrupted) return;
  for (const tracked of pages) {
    // Closing first delivers every event the page emitted before it closed,
    // so errors raised right at the end of the step are still counted.
    if (!tracked.page.isClosed()) await tracked.page.close();
    if (tracked.errors.length) {
      problem = (problem ? problem + '; ' : '') + 'unexpected page errors: ' + JSON.stringify(tracked.errors);
    }
  }
  if (problem) { failed++; console.error('  ❌ ' + name + ': ' + problem); }
  else { passed++; console.log('  ✅ ' + name); }
}

function trackPage(page) {
  assert.ok(stepPages, 'harness pages must be opened inside step()');
  const tracked = { page, errors: [] };
  page.on('pageerror', (e) => tracked.errors.push('[pageerror] ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') tracked.errors.push('[console.error] ' + m.text()); });
  page.setDefaultTimeout(DEFAULT_TIMEOUT_MS);
  stepPages.push(tracked);
  return page;
}

async function newHarness(browser) {
  const page = trackPage(await browser.newPage());

  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort();
    if (url.pathname === '/icons/phosphor-sprite.svg') {
      return route.fulfill({ contentType: 'image/svg+xml', body: fs.readFileSync(path.join(PUB, 'icons', 'phosphor-sprite.svg')) });
    }
    return route.fulfill({ contentType: 'text/html', body: '<html><body><main id="fixture"></main></body></html>' });
  });

  await page.goto(ORIGIN + '/');
  // Match index.html's stylesheet order. The My Mesh grid layout itself
  // comes from home.css; style.css supplies shared base rules the overflow
  // assertion depends on, among others `box-sizing: border-box`.
  await page.addStyleTag({ path: path.join(PUB, 'style.css') });
  await page.addStyleTag({ path: path.join(PUB, 'home.css') });
  for (const file of ['app.js', 'roles.js', 'my-nodes.js', 'heard-by.js', 'my-mesh-observers.js', 'my-mesh-activity.js', 'recommended-adverts.js', 'url-state.js', 'my-mesh-settings.js', 'my-mesh-attention.js', 'my-mesh-view-state.js', 'my-mesh-trends.js', 'my-mesh-overview.js', 'my-mesh-list.js', 'geo-distance.js', 'my-mesh-reach.js', 'my-mesh-map.js']) await page.addScriptTag({ path: path.join(PUB, file) });
  await page.evaluate((src) => { window.__summaryEntrySource = src; }, SUMMARY_SOURCE);
  await page.evaluate(() => {
    // No nav shell / other pages exist in this fixture, so the real router
    // (wired to hashchange at app.js load time) would null-deref walking
    // DOM it expects. It is not the module under test: home.js only needs
    // to set location.hash correctly, a native browser operation
    // independent of any listener on it.
    window.removeEventListener('hashchange', navigate);
    window.fixturePages = {};
    registerPage = (name, mod) => { window.fixturePages[name] = mod; };
    window.__apiCalls = [];
    // #262: the My Mesh grid fetches the bulk observer list once per render.
    // An empty list is the pre-#262 card shape (no node here is an observer).
    window.__apiResponders = { '/observers': { data: { observers: [] } } };
    // #902: the health panel also reads the cached bulk observer roster, so
    // the fetch counts below exclude '/observers' and count health fetches.
    // #1303 M2: the grid reads ONE /my-mesh/summary for every card, built
    // here from the stubbed health responders (a 404 is a key the server
    // does not know). It is not counted with the health fetches below.
    const summaryEntry = new Function('return ' + window.__summaryEntrySource)();
    api = async (p, opts) => {
      if (p === '/my-mesh/summary') {
        (window.__summaryCalls = window.__summaryCalls || []).push(opts.post.keys);
        return { generatedAt: new Date().toISOString(), nodes: opts.post.keys.map((k) => {
          const r = window.__apiResponders['/nodes/' + encodeURIComponent(k) + '/health?include=advertIntervals'];
          if (r && r.error && !/404/.test(r.error.message)) throw r.error;
          return summaryEntry(k, r && r.data);
        }) };
      }
      window.__apiCalls.push(p);
      const r = window.__apiResponders[p];
      if (!r) throw new Error('unstubbed api call: ' + p);
      if (r.error) throw r.error;
      return r.data;
    };
  });
  await page.addScriptTag({ path: path.join(PUB, 'home.js') });

  return { page };
}

function stub(page, path_, data) {
  return page.evaluate(({ p, d }) => {
    window.__apiResponders[p] = { data: d };
    // My Mesh cards opt into advert intervals on their existing health
    // request, and Full health reuses that URL for claimed nodes. Nodes
    // outside My Mesh fetch the unqualified URL.
    if (p.endsWith('/health')) window.__apiResponders[p + '?include=advertIntervals'] = { data: d };
  }, { p: path_, d: data });
}
function stubError(page, path_, message) {
  return page.evaluate(({ p, m }) => {
    window.__apiResponders[p] = { error: new Error(m) };
    if (p.endsWith('/health')) window.__apiResponders[p + '?include=advertIntervals'] = { error: new Error(m) };
  }, { p: path_, m: message });
}

async function renderMyMesh(page, myNodes) {
  await page.evaluate((nodes) => {
    localStorage.setItem('meshcore-user-level', 'experienced');
    localStorage.setItem('meshcore-my-nodes', JSON.stringify(nodes.map((pubkey) => ({ pubkey, name: 'N-' + pubkey.slice(0, 6), addedAt: new Date().toISOString() }))));
  }, myNodes);
  await page.evaluate(() => window.fixturePages.home.init(document.getElementById('fixture')));
  await page.waitForSelector('.my-node-card', { timeout: 5000 });
  // All cards resolve (success or 404) before assertions run.
  await page.waitForFunction((n) => document.querySelectorAll('.my-node-card').length === n, myNodes.length);
}

function cardFor(page, pubkey) {
  return page.locator(`.my-node-card[data-key="${pubkey}"]`);
}

(async () => {
  // Only the explicit success path at the end may report success.
  process.exitCode = 1;
  const requireChromium = process.env.CHROMIUM_REQUIRE === '1';
  let browser;

  // Playwright's own SIGTERM/SIGHUP handlers only close the browser; once
  // its connection is gone the event loop can drain and the process exits 0
  // without a summary. This file owns the signals instead: it reports the
  // interrupted run, closes the browser and exits 128+signal.
  const onSignal = (signal) => {
    const code = 128 + os.constants.signals[signal];
    if (interrupted) process.exit(code);
    interrupted = signal;
    console.error(`${FILE}: FAIL — interrupted by ${signal} after ${passed + failed} of ${EXPECTED_STEPS} scenarios (${failed} failing)`);
    const exit = () => process.exit(code);
    setTimeout(exit, 5000);
    if (!browser) return exit();
    browser.close().then(exit, (err) => {
      console.error(`${FILE}: browser.close() after ${signal} failed: ${err.message}`);
      exit();
    });
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, onSignal);

  try {
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
    });
  } catch (err) {
    if (requireChromium) {
      console.error('test-issue-2027-my-mesh-node-page-e2e.js: FAIL — Chromium required but unavailable: ' + err.message);
      process.exit(1);
    }
    console.log('test-issue-2027-my-mesh-node-page-e2e.js: SKIP (Chromium unavailable: ' + err.message.split('\n')[0] + ')');
    process.exit(0);
  }

  console.log('\n=== #2027 port: My Mesh "Node page ->" link + keyboard fix ===');

  // ---- 1/2. Card content: normal vs error state ----
  await step('normal card shows Node page, Full health, View packets in order', async () => {
    const { page } = await newHarness(browser);
    await stub(page, '/nodes/' + encodeURIComponent(NORMAL_PK) + '/health', HEALTH_OK);
    await renderMyMesh(page, [NORMAL_PK]);
    const btns = await cardFor(page, NORMAL_PK).locator('.mnc-actions .mnc-btn').all();
    assert.equal(btns.length, 3, 'expected exactly 3 action buttons');
    const info = await Promise.all(btns.map(async (b) => ({ action: await b.getAttribute('data-action'), text: (await b.textContent()).trim() })));
    assert.deepEqual(info.map((i) => i.action), ['node', 'health', 'packets']);
    assert.equal(info[0].text, 'Node page →');
    await page.close();
  });

  await step('health-error card shows Node page but not Full health / View packets', async () => {
    const { page } = await newHarness(browser);
    await stubError(page, '/nodes/' + encodeURIComponent(ERROR_PK) + '/health', 'API 404: /nodes/' + encodeURIComponent(ERROR_PK) + '/health');
    await renderMyMesh(page, [ERROR_PK]);
    const card = cardFor(page, ERROR_PK);
    const btns = await card.locator('.mnc-btn').all();
    assert.equal(btns.length, 1, 'error card must show exactly one action button');
    assert.equal(await btns[0].getAttribute('data-action'), 'node');
    assert.equal((await btns[0].textContent()).trim(), 'Node page →');
    const healthBtn = await card.locator('.mnc-btn[data-action="health"]').count();
    const packetsBtn = await card.locator('.mnc-btn[data-action="packets"]').count();
    assert.equal(healthBtn, 0, 'error card must not offer Full health');
    assert.equal(packetsBtn, 0, 'error card must not offer View packets');
    await page.close();
  });

  // ---- 3/4/11. Navigation: mouse + keyboard, both card states, encoding ----
  for (const [label, pk, fixtureCall] of [
    ['normal card', NORMAL_PK, async (page) => stub(page, '/nodes/' + encodeURIComponent(NORMAL_PK) + '/health', HEALTH_OK)],
    ['error card', ERROR_PK, async (page) => stubError(page, '/nodes/' + encodeURIComponent(ERROR_PK) + '/health', 'API 404: not found')],
  ]) {
    await step(`mouse click on Node page (${label}) navigates to the exact node route`, async () => {
      const { page } = await newHarness(browser);
      await fixtureCall(page);
      await renderMyMesh(page, [pk]);
      await cardFor(page, pk).locator('.mnc-btn[data-action="node"]').click();
      const hash = await page.evaluate(() => location.hash);
      assert.equal(hash, '#/nodes/' + encodeURIComponent(pk));
      await page.close();
    });

    for (const key of ['Enter', 'Space']) {
      await step(`${key} on Node page (${label}) navigates via the browser's native keyboard activation`, async () => {
        const { page } = await newHarness(browser);
        await fixtureCall(page);
        await renderMyMesh(page, [pk]);
        await cardFor(page, pk).locator('.mnc-btn[data-action="node"]').focus();
        await page.keyboard.press(key);
        await page.waitForTimeout(50);
        const hash = await page.evaluate(() => location.hash);
        assert.equal(hash, '#/nodes/' + encodeURIComponent(pk), key + ' on the button must open the node page');
        await page.close();
      });
    }
  }

  await step('pubkey is URL-encoded in the node-page navigation (not a no-op on real hex keys)', async () => {
    const { page } = await newHarness(browser);
    await stubError(page, '/nodes/' + encodeURIComponent(ENCODE_PK) + '/health', 'API 404: not found');
    await renderMyMesh(page, [ENCODE_PK]);
    await cardFor(page, ENCODE_PK).locator('.mnc-btn[data-action="node"]').click();
    const hash = await page.evaluate(() => location.hash);
    assert.equal(hash, '#/nodes/deadbeef%2Bcafebabe');
    assert.ok(!hash.includes('+'), 'the raw + must not reach the hash unescaped');
    await page.close();
  });

  // ---- 5/9. Node page must never trigger the card's own health handler ----
  for (const trigger of ['click', 'Enter', 'Space']) {
    await step(`Node page via ${trigger} does not also fire the card's health handler`, async () => {
      const { page } = await newHarness(browser);
      await stub(page, '/nodes/' + encodeURIComponent(NORMAL_PK) + '/health', HEALTH_OK);
      await renderMyMesh(page, [NORMAL_PK]);
      const before = await page.evaluate(() => window.__apiCalls.filter(p => p !== '/observers').length); // 1: the render-time fetch
      const btn = cardFor(page, NORMAL_PK).locator('.mnc-btn[data-action="node"]');
      if (trigger === 'click') { await btn.click(); }
      else { await btn.focus(); await page.keyboard.press(trigger); }
      await page.waitForTimeout(100);
      const after = await page.evaluate(() => window.__apiCalls.filter(p => p !== '/observers').length);
      assert.equal(after, before, 'no additional /health fetch should happen from the Node page action');
      const homeHealthVisible = await page.evaluate(() => document.getElementById('homeHealth')?.classList.contains('visible'));
      assert.ok(!homeHealthVisible, 'the home health panel must not open');
      await page.close();
    });
  }

  // ---- 6/10. Enter/Space on the CARD ITSELF must still open health ----
  for (const key of ['Enter', 'Space']) {
    await step(key + ' on the card itself (not a nested button) still opens health', async () => {
      const { page } = await newHarness(browser);
      await stub(page, '/nodes/' + encodeURIComponent(NORMAL_PK) + '/health', HEALTH_OK);
      await renderMyMesh(page, [NORMAL_PK]);
      const before = await page.evaluate(() => window.__apiCalls.filter(p => p !== '/observers').length);
      await cardFor(page, NORMAL_PK).focus();
      await page.keyboard.press(key);
      await page.waitForTimeout(100);
      const after = await page.evaluate(() => window.__apiCalls.filter(p => p !== '/observers').length);
      assert.equal(after, before + 1, key + ' on the card must trigger exactly one health fetch');
      const visible = await page.evaluate(() => document.getElementById('homeHealth')?.classList.contains('visible'));
      assert.ok(visible, 'health panel should be visible after ' + key + ' on the card');
      await page.close();
    });
  }

  // ---- 7. Existing buttons + Remove still work, and the same keyboard
  //         guard now protects them too (not special-cased to "node") ----
  await step('mouse click on Full health / View packets still work without an extra card click', async () => {
    const { page } = await newHarness(browser);
    await stub(page, '/nodes/' + encodeURIComponent(NORMAL_PK) + '/health', HEALTH_OK);
    await renderMyMesh(page, [NORMAL_PK]);
    const before = await page.evaluate(() => window.__apiCalls.filter(p => p !== '/observers').length);
    await cardFor(page, NORMAL_PK).locator('.mnc-btn[data-action="health"]').click();
    await page.waitForTimeout(80);
    const after = await page.evaluate(() => window.__apiCalls.filter(p => p !== '/observers').length);
    assert.equal(after, before + 1, 'Full health must trigger exactly one fetch (not two, from a bubbled card click)');
    await cardFor(page, NORMAL_PK).locator('.mnc-btn[data-action="packets"]').click();
    const hash = await page.evaluate(() => location.hash);
    assert.equal(hash, '#/packets/' + NORMAL_PK);
    await page.close();
  });

  for (const key of ['Enter', 'Space']) {
    await step(key + ' on Full health button navigates via native activation, not the card handler', async () => {
      const { page } = await newHarness(browser);
      await stub(page, '/nodes/' + encodeURIComponent(NORMAL_PK) + '/health', HEALTH_OK);
      await renderMyMesh(page, [NORMAL_PK]);
      const before = await page.evaluate(() => window.__apiCalls.filter(p => p !== '/observers').length);
      await cardFor(page, NORMAL_PK).locator('.mnc-btn[data-action="health"]').focus();
      await page.keyboard.press(key);
      await page.waitForTimeout(100);
      const after = await page.evaluate(() => window.__apiCalls.filter(p => p !== '/observers').length);
      assert.equal(after, before + 1, key + ' on Full health must fetch exactly once (button activation), not zero (swallowed) or two (card + button)');
      await page.close();
    });
  }

  await step('mouse click on Remove still removes the card without opening health', async () => {
    const { page } = await newHarness(browser);
    await stub(page, '/nodes/' + encodeURIComponent(NORMAL_PK) + '/health', HEALTH_OK);
    await renderMyMesh(page, [NORMAL_PK]);
    await cardFor(page, NORMAL_PK).locator('.mnc-remove').click();
    const remaining = await page.locator('.my-node-card').count();
    assert.equal(remaining, 0, 'card must be removed');
    const visible = await page.evaluate(() => document.getElementById('homeHealth')?.classList.contains('visible'));
    assert.ok(!visible, 'removing must not open the health panel');
    await page.close();
  });

  for (const key of ['Enter', 'Space']) {
    await step(`${key} on a focused Remove removes that node exactly once without opening health`, async () => {
      const { page } = await newHarness(browser);
      await stub(page, '/nodes/' + encodeURIComponent(NORMAL_PK) + '/health', HEALTH_OK);
      await stubError(page, '/nodes/' + encodeURIComponent(ERROR_PK) + '/health', 'API 404: not found');
      await renderMyMesh(page, [NORMAL_PK, ERROR_PK]);
      const before = await page.evaluate(() => window.__apiCalls.length);
      await cardFor(page, NORMAL_PK).locator('.mnc-remove').focus();
      await page.keyboard.press(key);
      await page.waitForFunction((pk) => !document.querySelector(`.my-node-card[data-key="${pk}"]`)
        && document.querySelectorAll('.my-node-card').length === 1, NORMAL_PK);
      // loadMyNodes() issues its fetches synchronously, so a doubled remove
      // (or a leaked card click) has already recorded its calls by the time
      // the re-render lands.
      const added = await page.evaluate((n) => window.__apiCalls.slice(n), before);
      // #1303 M2: the re-render asks one summary for the remaining node
      // (recorded apart) and no health at all.
      assert.deepEqual(added, ['/observers'],
        'exactly one re-render (one bulk observer fetch, #262) and no health fetch');
      const summaries = await page.evaluate(() => window.__summaryCalls);
      assert.deepEqual(summaries[summaries.length - 1], [ERROR_PK], 'the re-render asks for the remaining node only');
      assert.equal(summaries.length, 2, 'one summary per render: the first and the one after the remove');
      const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('meshcore-my-nodes') || '[]').map((n) => n.pubkey));
      assert.deepEqual(stored, [ERROR_PK], 'only the focused node is removed from My Mesh');
      assert.equal(await page.evaluate(() => location.hash), '', 'removing must not navigate');
      const visible = await page.evaluate(() => document.getElementById('homeHealth')?.classList.contains('visible'));
      assert.ok(!visible, 'removing must not open the health panel');
      await page.close();
    });
  }

  // ---- 7b. The now-reachable Remove must be visible while focused ----
  // The keydown guard makes Remove genuinely keyboard-activatable. It is
  // hover-revealed (opacity: 0), so without a focus rule a keyboard user
  // would be operating an invisible destructive control (WCAG 2.4.7).
  await step('keyboard-focused Remove is visible, and still hidden when unfocused', async () => {
    const { page } = await newHarness(browser);
    await page.setViewportSize({ width: 1280, height: 900 });
    await stub(page, '/nodes/' + encodeURIComponent(NORMAL_PK) + '/health', HEALTH_OK);
    await renderMyMesh(page, [NORMAL_PK]);
    const remove = cardFor(page, NORMAL_PK).locator('.mnc-remove');
    // .mnc-remove eases opacity over .15s, so wait for the transition to land
    // and assert the meaningful contract (visible vs invisible) rather than an
    // exact value an easing curve only approaches.
    const awaitOpacity = async (visible) => {
      await page.waitForFunction(
        ([pk, wantVisible]) => {
          const el = document.querySelector(`.my-node-card[data-key="${pk}"] .mnc-remove`);
          if (!el) return false;
          const o = parseFloat(getComputedStyle(el).opacity);
          return wantVisible ? o > 0.9 : o < 0.1;
        },
        [NORMAL_PK, visible],
      );
      return parseFloat(await remove.evaluate((el) => getComputedStyle(el).opacity));
    };
    assert.ok(await awaitOpacity(false) < 0.1, 'Remove stays hidden while nothing on the card has focus');
    await remove.focus();
    assert.ok(await awaitOpacity(true) > 0.9, 'Remove becomes visible once it holds keyboard focus');
    await page.evaluate(() => document.activeElement.blur());
    assert.ok(await awaitOpacity(false) < 0.1, 'Remove hides again when focus leaves the card');
    await page.close();
  });

  // ---- 8. Narrow screen: buttons wrap, no horizontal overflow ----
  await step('narrow card wraps the 3 action buttons without horizontal overflow', async () => {
    const { page } = await newHarness(browser);
    await page.setViewportSize({ width: 320, height: 700 });
    await stub(page, '/nodes/' + encodeURIComponent(NORMAL_PK) + '/health', HEALTH_OK);
    await renderMyMesh(page, [NORMAL_PK]);
    await cardFor(page, NORMAL_PK).locator('.mm-compact-toggle').click();
    const grid = page.locator('#myNodesGrid');
    const overflow = await grid.evaluate((el) => el.scrollWidth - el.clientWidth);
    assert.ok(overflow <= 1, 'my-nodes-grid must not overflow horizontally at 320px, got ' + overflow + 'px');
    const tops = await cardFor(page, NORMAL_PK).locator('.mnc-actions .mnc-btn').evaluateAll(
      (els) => els.map((el) => el.getBoundingClientRect().top)
    );
    const distinctRows = new Set(tops.map((t) => Math.round(t))).size;
    assert.ok(distinctRows >= 2, 'expected the 3 buttons to wrap onto at least 2 rows at 320px, got ' + distinctRows);
    await page.close();
  });

  // ---- 9 (nav away/back). Re-render must not double-wire handlers ----
  await step('loadMyNodes() called twice (data refresh) does not double-fire on a later click', async () => {
    const { page } = await newHarness(browser);
    await stub(page, '/nodes/' + encodeURIComponent(NORMAL_PK) + '/health', HEALTH_OK);
    await renderMyMesh(page, [NORMAL_PK]);
    // Simulate a second render pass over the same grid, as a WS/data
    // refresh would do, without navigating away first.
    await page.evaluate(() => window.fixturePages.home.init(document.getElementById('fixture')));
    await page.waitForSelector('.my-node-card');
    const before = await page.evaluate(() => window.__apiCalls.filter(p => p !== '/observers').length);
    await cardFor(page, NORMAL_PK).locator('.mnc-btn[data-action="health"]').click();
    await page.waitForTimeout(80);
    const after = await page.evaluate(() => window.__apiCalls.filter(p => p !== '/observers').length);
    assert.equal(after, before + 1, 'exactly one fetch after a re-render, not two from a stacked listener');
    await page.close();
  });

  // ---- Mocked 404 from the node lookup: frontend handling only. Whether a
  //      real node resolves depends on the backend's GET /api/nodes/{pubkey}
  //      lookup, which this fixture does not exercise. ----
  await step('a mocked 404 from the node lookup renders nodes.js\'s existing "Node not found" state', async () => {
    const page = trackPage(await browser.newPage());
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== ORIGIN) return route.abort();
      if (url.pathname === '/icons/phosphor-sprite.svg') {
        return route.fulfill({ contentType: 'image/svg+xml', body: fs.readFileSync(path.join(PUB, 'icons', 'phosphor-sprite.svg')) });
      }
      return route.fulfill({ contentType: 'text/html', body: '<html><body><main id="fixture"></main></body></html>' });
    });
    await page.goto(ORIGIN + '/');
    for (const file of ['app.js', 'roles.js', 'my-nodes.js', 'heard-by.js', 'my-mesh-observers.js', 'my-mesh-activity.js']) await page.addScriptTag({ path: path.join(PUB, file) });
    await page.evaluate(() => {
      window.removeEventListener('hashchange', navigate);
      window.fixturePages = {};
      registerPage = (name, mod) => { window.fixturePages[name] = mod; };
      api = async (p) => { throw new Error('API 404: ' + p); };
    });
    await page.addScriptTag({ path: path.join(PUB, 'nodes.js') });
    const r = await page.evaluate(async (pubkey) => {
      await window.fixturePages.nodes.init(document.getElementById('fixture'), pubkey);
      await new Promise((res) => setTimeout(res, 200));
      return {
        title: document.querySelector('.node-full-title')?.textContent || '',
        bodyText: (document.getElementById('nodeFullBody')?.textContent || '').replace(/\s+/g, ' ').trim(),
      };
    }, MOCK_404_PK);
    assert.match(r.title, /Node not found/);
    assert.match(r.bodyText, /Node not found/);
    await page.close();
  });

  // ---- Combined interactions on one page. The page/console error check
  //      itself runs for every step's pages (see step()). ----
  await step('combined click/Enter/Space on both card types raises no page or console errors', async () => {
    const { page } = await newHarness(browser);
    await stub(page, '/nodes/' + encodeURIComponent(NORMAL_PK) + '/health', HEALTH_OK);
    await stubError(page, '/nodes/' + encodeURIComponent(ERROR_PK) + '/health', 'API 404: not found');
    await renderMyMesh(page, [NORMAL_PK, ERROR_PK]);
    for (const pk of [NORMAL_PK, ERROR_PK]) {
      await cardFor(page, pk).locator('.mnc-btn[data-action="node"]').click();
      await cardFor(page, pk).locator('.mnc-btn[data-action="node"]').focus();
      await page.keyboard.press('Enter');
      await page.keyboard.press('Space');
    }
    await page.waitForTimeout(150);
    await page.close();
  });

  if (interrupted) return;
  const completed = passed + failed;
  console.log(`\n${'='.repeat(50)}`);
  console.log(`#2027 My Mesh node-page-link tests: ${passed} passed, ${failed} failed`);
  if (completed !== EXPECTED_STEPS) {
    console.error(`${FILE}: FAIL — ${completed} of ${EXPECTED_STEPS} expected scenarios ran`);
  }
  await browser.close();
  process.exit(failed === 0 && completed === EXPECTED_STEPS ? 0 : 1);
})().catch((e) => {
  console.error(`${FILE}: FAIL — fatal: ${e && e.stack ? e.stack : e}`);
  process.exit(1);
});
