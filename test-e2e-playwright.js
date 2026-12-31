/**
 * Playwright E2E tests — proof of concept
 * Runs against prod (analyzer.00id.net), read-only.
 * Usage: node test-e2e-playwright.js
 */
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { unlockSiteAdmin } = require('./tests/e2e-site-admin');
const { getReady, hasDistanceData } = require('./tests/e2e-api-ready');
// #1871: each observation's own bytes, built from its path_json (shared with #598's suite).
const { ownObservationBytes } = require('./tests/e2e-own-observation-bytes');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const GO_BASE = process.env.GO_BASE_URL || '';  // e.g. https://analyzer.00id.net:82
const results = [];

async function test(name, fn) {
  try {
    await fn();
    results.push({ name, pass: true });
    console.log(`  \u2705 ${name}`);
  } catch (err) {
    results.push({ name, pass: false, error: err.message });
    console.log(`  \u274c ${name}: ${err.message}`);
    console.log(`\nFail-fast: stopping after first failure.`);
    process.exit(1);
  }
}

function assert(condition, msg) {
  if (!condition) throw new Error(msg || 'Assertion failed');
}

// Use this instead of page.goto(BASE + '#/packets') for any test that waits on packet rows.
// A bare hash-change goto keeps the prior test's open detail pane in the DOM (hidden rows),
// which causes waitForSelector('table tbody tr:not([id^=vscroll])') to time out in CI.
// This helper always does a full reload so SPA state is clean before the test body runs.
async function gotoPackets(page) {
  await page.evaluate(() => {
    localStorage.removeItem('meshcore-groupbyhash');
    localStorage.setItem('meshcore-time-window', '525600');
  });
  await page.goto(`${BASE}/#/packets`, { waitUntil: 'domcontentloaded' });
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('table tbody tr[data-hash]', { timeout: 15000 });
}

// Clicks a packets-table row and waits for what the click leads to (#1857:
// instead of a fixed wait). The row asks /api/packets/<hash>; with an answer,
// the detail pane shows that packet (renderDetail writes the pane in one go,
// and its Copy Link button carries the hash). Without one (a 404, as for the
// fixture's seeded rows) the pane stays as it was. A click that fails
// changes nothing, so there is nothing to wait for. Returns whether the
// click landed. `selector` is the row's selector, not a handle: the table is
// drawn again shortly after it loads, and a handle taken before that points at
// a row that is gone. A locator finds the row again until the click lands.
async function clickPacketRow(page, selector) {
  const row = page.locator(selector).first();
  const hash = await row.getAttribute('data-hash', { timeout: 3000 }).catch(() => null);
  // In the time column: the row's middle is its path, whose hop links lead to
  // the node's page instead of the packet (#1882).
  const cell = row.locator('td.col-time');
  const target = (await cell.count()) ? cell : row;
  if (!hash) return target.click({ timeout: 3000 }).then(() => true, () => false);
  let onResponse, timer;
  const answered = new Promise((resolve) => {
    onResponse = (r) => { if (new URL(r.url()).pathname === '/api/packets/' + hash) resolve(r); };
    page.on('response', onResponse);
  });
  try {
    const clicked = await target.click({ timeout: 3000 }).then(() => true, () => false);
    if (!clicked) return false;
    // One limit for the answer and the pane together (PR #1870 review).
    const deadline = Date.now() + 15000;
    const res = await Promise.race([answered, new Promise((resolve) => { timer = setTimeout(resolve, 15000, null); })]);
    // No request at all: an answer kept from before, so the pane follows.
    if (!res || res.ok()) {
      await page.waitForSelector(`.copy-link-btn[data-packet-hash="${hash}"]`, { state: 'attached', timeout: Math.max(1, deadline - Date.now()) });
    }
    return true;
  } finally {
    clearTimeout(timer);
    page.off('response', onResponse);
  }
}

// #1871: the steps that compare a packet's observations need a packet that
// opens and has at least two. On the prepared fixture the first rows are the
// #122 seed, whose hashes (122cmp…) are not hex, so /api/packets/<hash>
// answers 404 and no detail opens; and the first click redraws the table, so
// the row handles a step took before it are detached. The fixture's one such
// packet (the #1486 seed) sorts last. So the step asks the API for one and
// opens it through the hash filter, as the #1486 suite does. Without one the
// step fails: a skip would hide that nothing was tested.
let multiObsHash = null;
async function findMultiObsPacket() {
  if (multiObsHash) return multiObsHash;
  const res = await fetch(`${BASE}/api/packets?groupByHash=true&limit=10000`);
  assert(res.ok, `/api/packets answered ${res.status}`);
  const { packets = [] } = await res.json();
  for (const p of packets.filter((x) => x.observation_count >= 2)) {
    const d = await fetch(`${BASE}/api/packets/${encodeURIComponent(p.hash)}`);
    if (!d.ok) continue;
    const body = await d.json();
    if (body.packet && (body.observations || []).length >= 2) return (multiObsHash = p.hash);
  }
  throw new Error('no packet in /api/packets opens with ≥2 observations: the fixture needs one (#1871)');
}

// A node the API has neighbors for and one it has none for. The server builds
// the neighbor graph in the background after it starts, so this asks again
// until one has some. "Some" is what the page lists: a node with weak rows
// only gets a note instead of a table (#1340), so the page's own rule decides.
const { isWeakNeighbor } = require('./public/neighbor-list.js').NeighborList;
async function nodesByNeighbors() {
  const keys = ((await (await fetch(`${BASE}/api/nodes?limit=200`)).json()).nodes || []).map((n) => n.public_key);
  for (const end = Date.now() + 30000; Date.now() < end; await new Promise((k) => setTimeout(k, 500))) {
    let some, none;
    for (const k of keys) {
      const list = (await (await fetch(`${BASE}/api/nodes/${k}/neighbors`)).json()).neighbors || [];
      if (!list.length) none = none || k;
      else if (list.some((n) => !isWeakNeighbor(n))) some = some || k;
      if (some && none) return { some, none };
    }
  }
  throw new Error('the fixture needs a node with neighbors and one without');
}

// Opens the packets page filtered to that packet (a fresh load, as
// gotoPackets) and returns its hash once its row is drawn.
async function gotoMultiObsPacket(page) {
  const hash = await findMultiObsPacket();
  await page.evaluate(() => localStorage.removeItem('meshcore-groupbyhash'));
  await page.goto(`${BASE}/#/packets?hash=${hash}`, { waitUntil: 'domcontentloaded' });
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector(`table tbody tr[data-hash="${hash}"][data-action]`, { timeout: 15000 });
  return hash;
}

// Clicks the detail pane's observation row n and waits until the pane shows
// that observation. The pane is redrawn on each pick, so the row is looked
// up again each time. Returns the observation id.
async function pickObservation(page, n) {
  const row = page.locator('.detail-obs-row').nth(n);
  const id = await row.getAttribute('data-obs-id', { timeout: 5000 });
  await row.click({ timeout: 5000 });
  await page.waitForSelector(`.detail-obs-row.observation-current[data-obs-id="${id}"]`, { timeout: 10000 });
  return id;
}

// Waits up to 10 s for fn(arg) to be true in the page, and returns either
// way: the assertion after it decides (#1857: instead of a fixed wait).
async function until(page, fn, arg) {
  await page.waitForFunction(fn, arg, { timeout: 10000 }).catch(() => {});
}

// Live has wired its buttons (fullscreen, controls cog) and restored their
// saved state: connectWS() runs in the same step of init(), after loadNodes().
async function waitLiveReady(page) {
  await page.waitForFunction(() => typeof window._liveWSHandler === 'function' && !!window._liveWSHandler(), null, { timeout: 20000 });
}

// Waits until the channels page has rendered its /api/channels list and the
// channel count has stopped changing. channels.js sets its WS test hooks
// synchronously in init(), before loadChannels() resolves, so a test that
// snapshots the list as soon as the hook exists can see 0 channels and then
// the full list one evaluate later, whatever its WS message did.
async function waitForChannelListSettled(page, { timeout = 10000, stableMs = 300 } = {}) {
  const deadline = Date.now() + timeout;
  let last = -1;
  let since = Date.now();
  for (;;) {
    const count = await page.evaluate(() => {
      const list = document.getElementById('chList');
      if (!list || list.querySelector('.ch-loading') || typeof window._channelsGetStateForTest !== 'function') return -1;
      return window._channelsGetStateForTest().channels.length;
    });
    if (count !== last) { last = count; since = Date.now(); }
    if (count > 0 && Date.now() - since >= stableMs) return count;
    if (Date.now() > deadline) throw new Error(`channel list did not settle within ${timeout}ms (last count ${count})`);
    await page.waitForTimeout(50);
  }
}

async function run() {
  console.log('Launching Chromium...');
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage']
  });
  const context = await browser.newContext();
  // #1532 — `.live-controls` defaults collapsed; pre-seed the user's pin
  // preference so toggle children (#liveHeatToggle, etc.) are visible in
  // tests that pre-date the change.
  await context.addInitScript(() => {
    try { localStorage.setItem('live-controls-expanded', 'true'); } catch (_) {}
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);

  console.log(`\nRunning E2E tests against ${BASE}\n`);

  // #382 (port of upstream 2132): Total Packets / "(seen N×)" help in both node views.
  const packetCountCases = [];
  for (const [view, width, full] of [['desktop side pane', 1280, false], ['desktop full view', 1280, true], ['mobile full view', 375, true]]) {
    for (const interaction of ['', 'Escape', 'scroll edges', ...(width < 640 ? [] : ['hover Escape', 'hover transfer'])]) {
      packetCountCases.push({ view, width, full, interaction, stats: { totalTransmissions: 233, totalPackets: 500, totalObservations: 12278 } });
    }
  }
  // Text variants: no seen count shown, and the advert_count fallback.
  packetCountCases.push({ view: 'desktop full view', width: 1280, full: true, interaction: '', variant: 'no seen',
    stats: { totalTransmissions: 233, totalPackets: 233, totalObservations: 233 } });
  packetCountCases.push({ view: 'desktop full view', width: 1280, full: true, interaction: '', variant: 'advert fallback', stats: {} });
  packetCountCases.push({ view: 'desktop side pane', width: 1280, full: false, interaction: '', variant: 'advert fallback', stats: {} });
  for (const { view, width, full, interaction, variant, stats } of packetCountCases) {
    await test(`#382 packet count help${variant ? ' ' + variant : ''}${interaction ? ' ' + interaction : ''} in ${view}`, async () => {
      const height = interaction === 'scroll edges' ? 600 : (width < 640 ? 667 : 900);
      const fixtureContext = await browser.newContext({ viewport: { width, height }, hasTouch: width < 640 });
      const fixturePage = await fixtureContext.newPage();
      await fixturePage.addInitScript(() => {
        window.addEventListener('theme-refresh', () => { window.__packetCountThemeReady = true; }, { once: true });
      });
      const pubkey = 'b'.repeat(64);
      const node = { public_key: pubkey, name: 'Packet count fixture', role: 'repeater',
        last_seen: new Date().toISOString(), advert_count: 900 };
      // Keep enough real detail content below the metric to scroll it to either edge.
      const recentAdverts = Array.from({ length: 12 }, (_, i) => ({ hash: i.toString(16).padStart(64, '0'),
        timestamp: new Date(Date.now() - i * 60000).toISOString(), payload_type: 4, route_type: 1 }));
      await fixturePage.route('**/api/nodes**', async route => {
        const path = new URL(route.request().url()).pathname;
        let body;
        if (path === '/api/nodes') body = { nodes: [node], total: 1 };
        else if (path === '/api/nodes/' + pubkey) body = { node, recentAdverts };
        else if (path === '/api/nodes/' + pubkey + '/health') body = { stats };
        else return route.continue();
        await route.fulfill({ json: body });
      });
      try {
        // Initial theme refresh rebuilds node details; finish it before testing focus.
        await fixturePage.goto(`${BASE}/#/home`, { waitUntil: 'domcontentloaded' });
        await fixturePage.waitForFunction(() => window.__packetCountThemeReady);
        await fixturePage.goto(`${BASE}/#/nodes${full ? '/' + pubkey : ''}`, { waitUntil: 'domcontentloaded' });
        if (!full) await fixturePage.locator(`tr[data-key="${pubkey}"]`).click();
        const label = fixturePage.locator(full ? '#nodeFullBody td:first-child' : '#nodesRight dt')
          .filter({ has: fixturePage.getByRole('button', { name: 'Total Packets help', exact: true }) });
        await label.waitFor();
        const count = await label.evaluate(el => el.nextElementSibling.innerText.trim());
        const fallback = !stats.totalTransmissions;
        const expectedCount = fallback ? '900' : (full && !variant ? '233 (seen 12278×)' : '233');
        assert(count === expectedCount, `Packet counts changed: ${count}, expected ${expectedCount}`);

        const help = label.getByRole('button', { name: 'Total Packets help', exact: true });
        assert(await help.count() === 1, `Total Packets help is missing in ${view}`);
        const descriptionId = await help.getAttribute('aria-describedby');
        assert(descriptionId, 'Packet count help must have an accessible description');
        const tooltip = fixturePage.locator('#' + descriptionId);
        assert(await tooltip.count() === 1, 'Packet count description must reference one tooltip');
        await fixturePage.mouse.move(0, 0);
        assert(!await tooltip.isVisible(), 'Packet count tooltip should start closed');
        if (width < 640) {
          await help.tap();
        } else {
          await help.hover();
          assert(await tooltip.isVisible(), 'Packet count help must open on hover');
          await fixturePage.mouse.move(0, 0);
          await help.focus();
          await fixturePage.keyboard.press('Shift+Tab');
          await fixturePage.keyboard.press('Tab');
          assert(await help.evaluate(el => el === document.activeElement), 'Packet count help must be keyboard reachable');
        }
        assert(await tooltip.isVisible(), `Packet count help is not visible after ${width < 640 ? 'tap' : 'keyboard focus'}`);
        const explanation = await tooltip.innerText();
        if (fallback) {
          assert(/advert count/i.test(explanation) && !/distinct transmissions/i.test(explanation),
            `Fallback help must describe the advert count, got: ${explanation}`);
        } else {
          assert(/distinct transmissions/i.test(explanation), 'Help must explain the Total Packets count');
          assert(/originator/i.test(explanation) && /destination/i.test(explanation) && /resolved relay/i.test(explanation),
            'Help must explain that counted traffic can involve this node in different roles');
          assert(/packet window/i.test(explanation) && /retention/i.test(explanation) && /not all.time/i.test(explanation),
            `Help must say the count covers the current packet window, got: ${explanation}`);
          const seenShown = full && !variant;
          if (seenShown) {
            assert(/seen/i.test(explanation) && /one transmission can have multiple observations/i.test(explanation),
              'Help must explain why seen observations can exceed transmissions');
          } else {
            assert(!/seen/i.test(explanation), `Help must not mention a seen count that is not shown, got: ${explanation}`);
          }
        }
        const box = await tooltip.boundingBox();
        assert(box && box.x >= 0 && box.x + box.width <= width && box.y >= 0 && box.y + box.height <= height,
          `Packet count help is clipped in ${view}`);
        const clippedBy = await tooltip.evaluate(el => {
          const rect = el.getBoundingClientRect();
          for (let parent = el.parentElement; parent; parent = parent.parentElement) {
            const style = getComputedStyle(parent);
            const bounds = parent.getBoundingClientRect();
            if ((/hidden|auto|scroll|clip/.test(style.overflowX) && (rect.left < bounds.left - 1 || rect.right > bounds.right + 1)) ||
                (/hidden|auto|scroll|clip/.test(style.overflowY) && (rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1))) {
              return parent.id || parent.className || parent.tagName;
            }
          }
          return null;
        });
        assert(!clippedBy, `Packet count help is clipped by ${clippedBy} in ${view}`);
        if (width < 640) await label.locator('..').locator('td').nth(1).tap();
        else await fixturePage.keyboard.press('Tab');
        assert(!await tooltip.isVisible(), 'Packet count help must close when focus or touch moves away');

        if (interaction === 'Escape' || interaction === 'hover Escape') {
          const selectedUrl = fixturePage.url();
          if (interaction === 'Escape') await help.focus();
          else await help.hover();
          const focusedBeforeEscape = await fixturePage.evaluateHandle(() => document.activeElement);
          assert(await tooltip.isVisible(), 'Help must be open before Escape');
          await fixturePage.keyboard.press('Escape');
          assert(await help.count() === 1, `Escape dismissed the selected node in ${view}`);
          assert(fixturePage.url() === selectedUrl, `Escape changed the selected node URL in ${view}`);
          assert(await focusedBeforeEscape.evaluate(el => el === document.activeElement), 'Escape must preserve the current focus');
          assert(!await tooltip.isVisible(), 'Escape must dismiss the packet count help');
          await fixturePage.keyboard.press('Escape');
          await fixturePage.waitForFunction(() => location.hash === '#/nodes');
          await help.waitFor({ state: 'detached' });
          assert(await help.count() === 0, 'A second Escape must retain normal node dismissal');
          if (!full) assert(await fixturePage.locator('#nodesRight.empty').count() === 1, 'A second Escape must clear the side pane');
        }

        if (interaction === 'scroll edges') {
          const container = fixturePage.locator(full ? '#nodeFullBody' : '#nodesRight');
          // Content above the metric varies by layout; pad it so both edges are reachable.
          await help.evaluate(el => {
            const spacer = document.createElement('div');
            spacer.style.height = '700px';
            el.closest('table, dl').before(spacer);
          });
          for (const edge of ['top', 'bottom']) {
            await help.evaluate((el, edge) => {
              const scroller = el.closest('#nodeFullBody, #nodesRight');
              const bounds = scroller.getBoundingClientRect();
              const trigger = el.getBoundingClientRect();
              const target = edge === 'top' ? bounds.top + 40 : bounds.bottom - trigger.height - 40;
              scroller.scrollTop += trigger.top - target;
            }, edge);
            const trigger = await help.boundingBox();
            const bounds = await container.boundingBox();
            assert(trigger && bounds && trigger.y >= bounds.y && trigger.y + trigger.height <= bounds.y + bounds.height,
              `Help trigger must remain visible near the ${edge} in ${view}`);
            assert(edge === 'top' ? trigger.y - bounds.y <= 50 : bounds.y + bounds.height - trigger.y - trigger.height <= 50,
              `Help trigger did not reach the ${edge} of the scroll container in ${view}`);
            if (width < 640) await help.tap();
            else await help.hover();
            assert(await tooltip.isVisible(), `Help must open after scrolling near the ${edge} in ${view}`);
            const tip = await tooltip.boundingBox();
            assert(tip && tip.x >= Math.max(0, bounds.x) && tip.x + tip.width <= Math.min(width, bounds.x + bounds.width) &&
              tip.y >= Math.max(0, bounds.y) && tip.y + tip.height <= Math.min(height, bounds.y + bounds.height),
            `Packet count help is clipped at the scroll container ${edge} in ${view}: ${JSON.stringify({ tip, bounds })}`);
            if (width < 640) await label.locator('..').locator('td').nth(1).tap();
            else await fixturePage.mouse.move(0, 0);
            assert(!await tooltip.isVisible(), 'Help must close before testing the next scroll edge');
          }
        }

        if (interaction === 'hover transfer') {
          assert(!await help.evaluate(el => el === document.activeElement), 'Hover transfer must not rely on trigger focus');
          await help.hover();
          assert(await tooltip.isVisible(), 'Help must open before pointer transfer');
          const tip = await tooltip.boundingBox();
          await fixturePage.mouse.move(tip.x + tip.width / 2, tip.y + tip.height / 2, { steps: 20 });
          assert(await tooltip.isVisible(), `Help disappeared while the pointer moved into its explanation in ${view}`);
          await fixturePage.mouse.move(0, 0);
          assert(!await tooltip.isVisible(), 'Help must close when the pointer leaves both trigger and explanation');
        }
      } finally {
        await fixtureContext.close();
      }
    });
  }

  // #382: position() must tolerate a help label outside the two node containers.
  await test('#382 packet count help positioning tolerates a label outside the node containers', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage();
    const errors = [];
    p.on('pageerror', e => errors.push(e.message));
    const pubkey = 'd'.repeat(64);
    const node = { public_key: pubkey, name: 'Guard fixture', role: 'repeater', last_seen: new Date().toISOString(), advert_count: 3 };
    await p.route('**/api/nodes**', async route => {
      const path = new URL(route.request().url()).pathname;
      let body;
      if (path === '/api/nodes') body = { nodes: [node], total: 1 };
      else if (path === '/api/nodes/' + pubkey) body = { node, recentAdverts: [] };
      else if (path === '/api/nodes/' + pubkey + '/health') body = { stats: { totalTransmissions: 5, totalObservations: 9 } };
      else return route.continue();
      await route.fulfill({ json: body });
    });
    try {
      await p.goto(`${BASE}/#/nodes/${pubkey}`, { waitUntil: 'domcontentloaded' });
      await p.locator('#nodeFullBody .node-packet-count-help').waitFor();
      await p.evaluate(() => {
        const stray = document.createElement('button');
        stray.id = 'strayHelp';
        stray.className = 'sort-help node-packet-count-help';
        stray.innerHTML = 'Stray <span class="sort-help-tip">stray help</span>';
        document.getElementById('app').appendChild(stray);
        stray.focus();
      });
      await p.waitForTimeout(100);
      assert(errors.length === 0, `Positioning a help outside the node containers threw: ${errors.join('; ')}`);
      assert(await p.locator('#strayHelp .sort-help-tip').isVisible(), 'The stray help should still open');
    } finally { await ctx.close(); }
  });

  // #382: .node-stats-table no longer clips (overflow: visible, so the help
  // tooltip can extend past it). Striped and hovered rows must still follow the
  // rounded corners, in both themes.
  for (const scheme of ['light', 'dark']) {
    await test(`#382 node stats table rows follow the rounded corners in ${scheme} theme`, async () => {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: scheme });
      const p = await ctx.newPage();
      await p.addInitScript(() => {
        window.addEventListener('theme-refresh', () => { window.__packetCountThemeReady = true; }, { once: true });
      });
      const pubkey = 'c'.repeat(64);
      const node = { public_key: pubkey, name: 'Corner fixture', role: 'repeater', last_seen: new Date().toISOString(), advert_count: 3 };
      await p.route('**/api/nodes**', async route => {
        const path = new URL(route.request().url()).pathname;
        let body;
        if (path === '/api/nodes') body = { nodes: [node], total: 1 };
        else if (path === '/api/nodes/' + pubkey) body = { node, recentAdverts: [] };
        else if (path === '/api/nodes/' + pubkey + '/health') body = { stats: { totalTransmissions: 5, totalObservations: 9 } };
        else return route.continue();
        await route.fulfill({ json: body });
      });
      try {
        // The initial theme refresh replaces this table; settle it before
        // evaluating row styles, just as the packet-count fixtures above do.
        await p.goto(`${BASE}/#/home`, { waitUntil: 'domcontentloaded' });
        await p.waitForFunction(() => window.__packetCountThemeReady);
        await p.goto(`${BASE}/#/nodes/${pubkey}`, { waitUntil: 'domcontentloaded' });
        const table = p.locator('#nodeFullBody .node-stats-table').first();
        await table.waitFor();
        const rows = table.locator('tr');
        const last = (await rows.count()) - 1;
        for (const index of [0, 1, last - 1, last]) {
          await rows.nth(index).hover();
          const r = await table.evaluate((t, index) => {
            const tr = t.querySelectorAll('tr')[index];
            const cells = tr.querySelectorAll('td');
            const corner = (td, prop) => parseFloat(getComputedStyle(td)[prop]);
            const tableRadius = parseFloat(getComputedStyle(t).borderTopLeftRadius);
            const lastRow = t.querySelectorAll('tr').length - 1;
            return {
              tableRadius, collapse: getComputedStyle(t).borderCollapse, overflow: getComputedStyle(t).overflow,
              trBg: getComputedStyle(tr).backgroundColor,
              topLeft: corner(cells[0], 'borderTopLeftRadius'), topRight: corner(cells[cells.length - 1], 'borderTopRightRadius'),
              bottomLeft: corner(cells[0], 'borderBottomLeftRadius'), bottomRight: corner(cells[cells.length - 1], 'borderBottomRightRadius'),
              isFirst: index === 0, isLast: index === lastRow,
            };
          }, index);
          assert(r.overflow === 'visible', `Table must not clip the help tooltip (overflow ${r.overflow})`);
          assert(r.collapse === 'separate', `border-radius needs border-collapse: separate, got ${r.collapse} in ${scheme}`);
          assert(r.trBg === 'rgba(0, 0, 0, 0)', `Row ${index} paints a square background on the tr in ${scheme}: ${r.trBg}`);
          if (r.isFirst) assert(r.topLeft > 0 && r.topRight > 0, `First row top corners are square in ${scheme}`);
          if (r.isLast) assert(r.bottomLeft > 0 && r.bottomRight > 0, `Last row bottom corners are square in ${scheme}`);
        }
      } finally { await ctx.close(); }
    });
  }

  // --- Group: Home page (tests 1, 6, 7) ---

  // Test 1: Home page loads
  await test('Home page loads', async () => {
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('nav, .navbar, .nav, [class*="nav"]');
    const title = await page.title();
    assert(title.toLowerCase().includes('corescope'), `Title "${title}" doesn't contain CoreScope`);
    const nav = await page.$('nav, .navbar, .nav, [class*="nav"]');
    assert(nav, 'Nav bar not found');
  });

  await test('Regions map deep link renders observed repeaters without claiming RF coverage', async () => {
    const repeater = (key, lat, lon) => ({ publicKey: key, name: key, role: 'repeater', lat, lon,
      positionSource: 'reported', scopes: [{ name: '#dk', lastRelayed: '2026-10-16T11:00:00Z' }] });
    const nodes = [repeater('a', 55, 10), repeater('b', 55, 11), repeater('c', 56, 10)];
    await page.route('**/api/regions/observed?*', route => route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ window: '24h', windowStart: '2026-10-15T12:00:00Z', windowEnd: '2026-10-16T12:00:00Z',
        generatedAt: '2026-10-16T12:00:00Z', coverage: { start: '2026-10-15T12:00:00Z', complete: true, loading: false },
        nodes, truncated: false, scopesTruncated: false }) }));
    try {
      await page.goto(`${BASE}/#/regions?scope=%23dk`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.regions-status');
      await page.waitForFunction(() => document.querySelector('.regions-status')?.textContent.includes('3 positioned relay nodes'));
      assert(await page.locator('.regions-leaflet .leaflet-interactive').count() >= 3, 'repeater markers missing');
      assert((await page.locator('.regions-note').textContent()).includes('not a radio coverage measurement'), 'coverage disclaimer missing');
      const scope = page.getByRole('combobox', { name: 'Region scope' });
      assert(await scope.inputValue() === '#dk', 'scope deep link not selected');
      await scope.selectOption('');
      assert((await page.evaluate(() => location.hash)) === '#/regions?window=24h', 'scope change not reflected in URL');
    } finally {
      await page.unroute('**/api/regions/observed?*');
    }
  });

  // #1137 follow-up: Aldrich webfont must actually load so the navbar logo SVG
  // renders in the intended typeface (not the silent monospace fallback).
  await test('#1137 Aldrich webfont is loaded for navbar logo SVG', async () => {
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    // Explicitly request the font (waits for download). On the broken state
    // there is no @font-face for Aldrich, so no FontFace matches and check()
    // stays false — the assertion below fails on behavior, not infra.
    const aldrichLoaded = await page.evaluate(async () => {
      try { await document.fonts.load('1em Aldrich'); } catch (_) {}
      await document.fonts.ready;
      return document.fonts.check('1em Aldrich');
    });
    assert(aldrichLoaded, 'document.fonts.check("1em Aldrich") returned false — Aldrich is not loaded');
    // Sanity: the inline SVG <text> still declares Aldrich in its font-family.
    const fontFamily = await page.evaluate(() => {
      const t = document.querySelector('nav svg text, .navbar svg text, header svg text');
      return t ? (t.getAttribute('font-family') || getComputedStyle(t).fontFamily) : null;
    });
    assert(fontFamily && /aldrich/i.test(fontFamily),
      `Navbar SVG <text> font-family should include Aldrich, got: ${fontFamily}`);
  });

  // Test 6: Theme customizer opens (reuses home page from test 1)
  await test('Theme customizer opens', async () => {
    // Look for palette/customize button
    const btn = await page.$('button[title*="ustom" i], button[aria-label*="theme" i], [class*="customize"], button:has-text("\ud83c\udfa8")');
    if (!btn) {
      // Try finding by emoji content
      const allButtons = await page.$$('button');
      let found = false;
      for (const b of allButtons) {
        const text = await b.textContent();
        if (text.includes('\ud83c\udfa8')) {
          await b.click();
          found = true;
          break;
        }
      }
      assert(found, 'Could not find theme customizer button');
    } else {
      await btn.click();
    }
    // The panel itself (#1882): the word "theme" is on every page.
    await until(page, () => !!document.querySelector('.cust-overlay:not(.hidden) .cust-tab'));
    const panel = await page.evaluate(() => {
      const el = document.querySelector('.cust-overlay:not(.hidden)');
      return el && { height: el.getBoundingClientRect().height, tabs: [...el.querySelectorAll('.cust-tab')].filter((t) => t.offsetHeight > 0).length };
    });
    assert(panel && panel.height > 100 && panel.tabs > 0, 'Customizer panel not open after clicking: ' + JSON.stringify(panel));
  });

  await test('Customizer open does not overwrite server home config without edits', async () => {
    // TODO: requires running server with full customize/home wiring
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('nav, .navbar, .nav, [class*="nav"]');
    await page.evaluate(() => {
      localStorage.removeItem('cs-theme-overrides');
      window.SITE_CONFIG = window.SITE_CONFIG || {};
      window.SITE_CONFIG.home = {
        heroTitle: 'Server Hero (E2E)',
        heroSubtitle: 'Server Subtitle (E2E)',
        steps: [{ emoji: 'S', title: 'Server Step', description: 'server' }],
        checklist: [{ question: 'Server Q', answer: 'Server A' }],
        footerLinks: [{ label: 'Server Link', url: '#/server' }]
      };
    });
    const before = await page.evaluate(() => JSON.stringify(window.SITE_CONFIG && window.SITE_CONFIG.home));
    const btn = await page.$('#customizeToggle, button[title*="ustom" i], [class*="customize"]');
    assert(btn, 'Customizer toggle not found');
    await btn.click();
    await page.waitForTimeout(200);
    const after = await page.evaluate(() => JSON.stringify(window.SITE_CONFIG && window.SITE_CONFIG.home));
    assert(after === before, 'Opening customizer should not mutate server home config');
  });

  await test('Home customization persists through page refresh', async () => {
    // TODO: requires running server with full customize/home wiring
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('nav, .navbar, .nav, [class*="nav"]');
    const toggleSelector = '#customizeToggle, button[title*="ustom" i], button[aria-label*="theme" i], [class*="customize"]';
    const btn = await page.$(toggleSelector);
    assert(btn, 'Customizer toggle not found');
    const editedHero = 'Persisted Hero From Playwright';
    await unlockSiteAdmin(page); // #1033 E: the Home tab is an admin tab
    await page.click(toggleSelector);
    const homeTab = page.locator('.cust-tab[data-tab="home"]');
    await homeTab.waitFor({ state: 'visible', timeout: 10000 });
    await homeTab.click();
    const heroInput = page.locator('[data-cv2-field="home.heroTitle"]');
        await heroInput.waitFor({ state: 'visible', timeout: 10000 });
    await heroInput.fill(editedHero);
    await page.waitForTimeout(700); // debounce is 300ms, allow margin
    await page.reload({ waitUntil: 'domcontentloaded' });
    const persistedHero = await page.evaluate(() => {
      try {
        const saved = JSON.parse(localStorage.getItem('cs-theme-overrides') || '{}');
        return saved && saved.home ? saved.home.heroTitle : '';
      } catch {
        return '';
      }
    });
    assert(persistedHero === editedHero, `Expected persisted hero "${editedHero}" but got "${persistedHero}"`);
  });

  // Test 7: Dark mode toggle (fresh navigation \u2014 customizer panel may be open)
  await test('Dark mode toggle', async () => {
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('nav, .navbar, .nav, [class*="nav"]');
    const themeBefore = await page.$eval('html', el => el.getAttribute('data-theme'));

    // The toggle may be a <label#darkModeToggle> wrapping a checkbox (new toggle-switch
    // design) or a <button#darkModeToggle> (legacy button design). Try the checkbox path
    // first, then fall back to the old button scan.
    let toggled = false;

    // New toggle-switch: click the label or directly set the checkbox
    const toggleLabel = await page.$('#darkModeToggle');
    if (toggleLabel) {
      await toggleLabel.click();
      toggled = true;
    } else {
      // Legacy fallback: scan buttons for sun/moon emoji
      const allButtons = await page.$$('button');
      for (const b of allButtons) {
        const text = await b.textContent();
        if (text.includes('\u2600') || text.includes('\ud83c\udf19') || text.includes('\ud83c\udf11') || text.includes('\ud83c\udf15')) {
          await b.click();
          toggled = true;
          break;
        }
      }
    }

    assert(toggled, 'Could not find dark mode toggle button');
    await page.waitForFunction(
      (before) => document.documentElement.getAttribute('data-theme') !== before,
      themeBefore
    );
    const themeAfter = await page.$eval('html', el => el.getAttribute('data-theme'));
    assert(themeBefore !== themeAfter, `Theme didn't change: before=${themeBefore}, after=${themeAfter}`);

    // PR #893 follow-up: tighten — if the new toggle-switch is present, verify
    // (a) the checkbox is present and behaves as role="switch", and
    // (b) the chosen theme persists across a full reload (localStorage path).
    const checkbox = await page.$('#darkModeCheckbox');
    assert(checkbox, 'no #darkModeCheckbox');
    const role = await checkbox.evaluate(el => el.getAttribute('role'));
    assert(role === 'switch', `Expected role="switch" on #darkModeCheckbox, got "${role}"`);
    const checkedNow = await checkbox.evaluate(el => el.checked);
    assert(checkedNow === (themeAfter === 'dark'),
      `Checkbox state out of sync: checked=${checkedNow}, theme=${themeAfter}`);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#darkModeToggle');
    const themePersisted = await page.$eval('html', el => el.getAttribute('data-theme'));
    assert(themePersisted === themeAfter,
      `Theme did not persist across reload: was=${themeAfter}, after-reload=${themePersisted}`);
  });

  // Test: Version info is on Perf page (not navbar)
  await test('Version info lives on Perf dashboard, not in navbar', async () => {
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    // Wait for nav stats bar to load
    await page.waitForFunction(() => {
      const stats = document.getElementById('navStats');
      return stats && stats.textContent.trim().length > 5;
    }, { timeout: 10000 });
    const navStats = await page.$('#navStats');
    assert(navStats, 'Nav stats bar (#navStats) not found');
    // Version/engine badges must NOT appear in the navbar
    const navVersionBadge = await page.$('#navStats .version-badge');
    assert(!navVersionBadge, 'version-badge should not be in the navbar (moved to Perf dashboard)');
    const navEngineBadge = await page.$('#navStats .engine-badge');
    assert(!navEngineBadge, 'engine-badge should not be in the navbar (moved to Perf dashboard)');
    // The server resolves version/commit from ldflags, .git-commit or
    // `git rev-parse` in its cwd; without any of them both read "unknown" and
    // the card is deliberately hidden, so the card used to depend on where
    // the server was started (#567). Serve fixed values through the real
    // /api/health response instead. uptimeHuman, which the Uptime card shows,
    // marks which response the overview was rendered from.
    let served = null;
    await page.route('**/api/health', async route => {
      const res = await route.fetch();
      await route.fulfill({ response: res, json: { ...(await res.json()), ...served } });
    });
    const versionCardAfter = async (health, reload) => {
      served = health;
      if (reload) await page.reload({ waitUntil: 'domcontentloaded' });
      else await page.goto(`${BASE}/#/perf`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(uptime => Array.from(document.querySelectorAll('.perf-card'))
        .some(c => c.querySelector('.perf-label')?.textContent.trim() === 'Uptime' &&
          c.querySelector('.perf-num')?.textContent.trim() === uptime), health.uptimeHuman, { timeout: 10000 });
      return page.evaluate(() => {
        const label = Array.from(document.querySelectorAll('.perf-card .perf-label'))
          .find(el => el.textContent.trim() === 'Version');
        if (!label) return null;
        const num = label.closest('.perf-card').querySelector('.perf-num, .perf-num--small');
        return num ? num.textContent.trim() : '';
      });
    };
    try {
      const hidden = await versionCardAfter({ version: 'unknown', commit: 'unknown', uptimeHuman: 'e2e-567-unknown' }, false);
      assert(hidden === null, `Version card must be hidden when version and commit are unknown, got "${hidden}"`);
      const shown = await versionCardAfter({ version: 'v9.9.9-e2e', commit: '0123456789abcdef', uptimeHuman: 'e2e-567-known' }, true);
      assert(shown !== null, 'Version perf-card not found on #/perf');
      assert(shown === 'v9.9.9-e2e · 01234567', `Version card text = "${shown}", want "v9.9.9-e2e · 01234567"`);
    } finally {
      await page.unroute('**/api/health');
    }
  });

  // --- Group: Nodes page (tests 2, 5) ---

  // Test 2: Nodes page loads with data
  await test('Nodes page loads with data', async () => {
    await page.goto(`${BASE}/#/nodes`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-loaded="true"]', { timeout: 15000 });
    await page.waitForSelector('table tbody tr:not([id^=vscroll])');
    const headers = await page.$$eval('th', els => els.map(e => e.textContent.trim()));
    for (const col of ['Name', 'Public Key', 'Role']) {
      assert(headers.some(h => h.includes(col)), `Missing column: ${col}`);
    }
    assert(headers.some(h => h.includes('Last Seen') || h.includes('Last')), 'Missing Last Seen column');
    const rows = await page.$$('table tbody tr:not([id^=vscroll])');
    assert(rows.length >= 1, `Expected >=1 nodes, got ${rows.length}`);
  });

  // Test 5: Node detail loads (reuses nodes page from test 2)
  await test('Node detail loads', async () => {
    await page.waitForSelector('table tbody tr:not([id^=vscroll])');
    // Use page.click() instead of an element handle to avoid detached-element races
    // when the WebSocket auto-refresh re-renders the table between querySelector and click.
    await page.click('table tbody tr:not([id^=vscroll])');
    // Wait for detail pane to appear
    await page.waitForSelector('.node-detail');
    // #1906: the word "status" is on every page. The label is in the pane's own chips.
    const chips = await page.$eval('.node-detail :is(.node-detail-role, .node-detail-chips)', (el) => el.textContent);
    assert(/Active|Stale/.test(chips), 'No status label in the node pane: ' + chips);
  });

  // Test: Node side panel Details link navigates to full detail page (#778)
  await test('Node side panel Details link navigates', async () => {
    await page.goto(`${BASE}/#/nodes`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-loaded="true"]', { timeout: 15000 });
    await page.waitForSelector('table tbody tr:not([id^=vscroll])');
    // Use page.click() to avoid detached-element race with WebSocket auto-refresh.
    await page.click('table tbody tr:not([id^=vscroll])');
    await page.waitForSelector('.node-detail');
    // Find the Details link in the side panel
    await page.waitForSelector('#nodesRight a.btn-primary[href^="#/nodes/"]');
    const href = await page.$eval('#nodesRight a.btn-primary[href^="#/nodes/"]', el => el.getAttribute('href'));
    assert(href, 'Details link not found in side panel');
    // Click the Details link — this should navigate to the full detail page
    await page.click('#nodesRight a.btn-primary[href^="#/nodes/"]');
    // Wait for navigation — the full detail page has sections like neighbors/packets
    await page.waitForFunction((expectedHash) => {
      return location.hash === expectedHash;
    }, href, { timeout: 5000 });
    // Verify we're on the full detail page (should have section tabs or detail content)
    const hash = await page.evaluate(() => location.hash);
    assert(hash === href, `Expected hash "${href}" but got "${hash}"`);
  });

  // #1023 M4: a node that renames itself into hiding (name starts with a
  // hidden-name prefix from /api/config/client) leaves the Nodes list at once;
  // the advert's name and position are never shown. An ordinary advert for a
  // listed node still updates it in place, and neither costs a request (#279).
  await test('Nodes list drops a node whose WS advert renames it into hiding, without a request (#1023 M4)', async () => {
    const ctx = await browser.newContext();
    const p = await ctx.newPage();
    const hidePk = 'e'.repeat(64), keepPk = 'f'.repeat(64);
    const now = new Date().toISOString();
    const served = [
      { public_key: hidePk, name: 'Hide Me Node', role: 'repeater', lat: null, lon: null, last_seen: now, advert_count: 1 },
      { public_key: keepPk, name: 'Keep Me Node', role: 'repeater', lat: null, lon: null, last_seen: now, advert_count: 1 },
    ];
    let listCalls = 0;
    await p.route('**/api/config/client', async route => {
      const res = await route.fetch();
      const json = await res.json();
      json.hiddenNamePrefixes = ['\u{1F6AB}'];
      await route.fulfill({ response: res, json });
    });
    await p.route('**/api/nodes**', async route => {
      const path = new URL(route.request().url()).pathname;
      if (path !== '/api/nodes') return route.continue();
      listCalls++;
      await route.fulfill({ json: { nodes: served, total: served.length, counts: {} } });
    });
    try {
      await p.goto(`${BASE}/#/nodes`, { waitUntil: 'domcontentloaded' });
      await p.waitForSelector('[data-loaded="true"]', { timeout: 15000 });
      await p.waitForFunction(() => {
        const b = document.getElementById('nodesBody');
        return b && b.innerText.includes('Hide Me Node') && b.innerText.includes('Keep Me Node');
      }, null, { timeout: 15000 });
      await p.waitForFunction(() => Array.isArray(window.MC_HIDDEN_NAME_PREFIXES) && window.MC_HIDDEN_NAME_PREFIXES.length === 1, null, { timeout: 15000 });
      const before = listCalls;
      await p.evaluate(([hide, keep]) => {
        const advert = (pk, name, lat, lon) => ({ type: 'packet', data: {
          packet: { payload_type: 4, timestamp: new Date().toISOString() },
          decoded: { header: { payloadTypeName: 'ADVERT' }, payload: { type: 'ADVERT', pubKey: pk, name, lat, lon } } } });
        for (let i = 0; i < 25; i++) {
          wsListeners.forEach(fn => fn(advert(hide, '\u{1F6AB}LEAKED-HIDDEN-NAME', 55.5, 12.5)));
          wsListeners.forEach(fn => fn(advert(keep, 'Keep Me Renamed', null, null)));
        }
      }, [hidePk, keepPk]);
      // Past the 5 s WS debounce.
      await p.waitForFunction(() => {
        const b = document.getElementById('nodesBody');
        return b && b.innerText.includes('Keep Me Renamed');
      }, null, { timeout: 10000 });
      const text = await p.evaluate(() => document.getElementById('nodesBody').innerText);
      assert(!text.includes('LEAKED-HIDDEN-NAME'), 'the hiding advert name must never reach the node list');
      assert(!text.includes('Hide Me Node'), 'the node that hid itself must leave the list');
      const extra = listCalls - before;
      assert(extra === 0, 'known-node adverts, hiding or not, cost no /api/nodes request (got ' + extra + ')');
    } finally {
      await ctx.close();
    }
  });

  // Test: Nodes page has WebSocket auto-update listener (#131)
  // NOTE: This test verifies the WS *infrastructure* exists on the Nodes page.
  // It deliberately does NOT wait for `table tbody tr` — that creates a flake
  // because rows arriving via WS push are timing-dependent in CI. The preceding
  // "Nodes page loads with data" test already covers initial table population.
  await test('Nodes page has WebSocket auto-update', async () => {
    await page.goto(`${BASE}/#/nodes`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-loaded="true"]', { timeout: 15000 });
    // #1173: #liveDot was replaced by the brand-logo packet-pulse animation.
    // WS connectivity is now reflected by the .logo-disconnected class on the
    // SVG (added on close, removed on open). Verify the Logo state machine and
    // the WS infra exist, then the connection.
    const logoExists = await page.$('.brand-logo');
    assert(logoExists, 'Brand logo (.brand-logo) not found — needed for WS state surface');
    // Verify WS infrastructure exists (onWS/offWS globals from app.js)
    const hasWsInfra = await page.evaluate(() => {
      return typeof onWS === 'function' && typeof offWS === 'function';
    });
    assert(hasWsInfra, 'WebSocket listener infrastructure (onWS/offWS) should be available');
    // Verify the Logo connection-state hook exists (#1173). The seam at
    // window.__corescopeLogo.setConnected exposes the state-toggle for tests.
    const hasLogoSeam = await page.evaluate(() => {
      return !!(window.__corescopeLogo && typeof window.__corescopeLogo.setConnected === 'function');
    });
    assert(hasLogoSeam, 'Logo state seam (window.__corescopeLogo.setConnected) should be available');
    // #1906: the connection itself. The server takes the socket without any
    // MQTT feed, so there is no reason to let a page without one pass.
    await until(page, () => !!ws && ws.readyState === WebSocket.OPEN);
    const logo = () => page.evaluate(() => ({ state: ws && ws.readyState, off: document.querySelector('.brand-logo').classList.contains('logo-disconnected') }));
    const up = await logo();
    assert(up.state === 1 && !up.off, 'the socket should be open and the logo in its connected state: ' + JSON.stringify(up));
    await page.evaluate(() => ws.close());
    await page.waitForSelector('.brand-logo.logo-disconnected', { state: 'attached', timeout: 5000 });
    // It comes back by itself.
    await page.waitForFunction(() => !!ws && ws.readyState === WebSocket.OPEN && !document.querySelector('.brand-logo').classList.contains('logo-disconnected'), null, { timeout: 15000 });
  });

  // --- Group: Map page (tests 3, 9, 10, 13, 16) ---

  // Test 3: Map page loads with markers
  await test('Map page loads with markers', async () => {
    await page.goto(`${BASE}/#/map`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-loaded="true"]', { timeout: 15000 });
    await page.waitForSelector('.leaflet-container');
    await page.waitForSelector('.leaflet-tile-loaded');
    // Wait for markers/overlays to render (may not exist with empty DB)
    try {
      await page.waitForSelector('.leaflet-marker-icon, .leaflet-interactive, circle, .marker-cluster, .leaflet-marker-pane > *, .leaflet-overlay-pane svg path, .leaflet-overlay-pane svg circle', { timeout: 8000 });
    } catch (_) {
      // No markers with empty DB \u2014 assertion below handles it
    }
    const markers = await page.$$('.leaflet-marker-icon, .leaflet-interactive, circle, .marker-cluster, .leaflet-marker-pane > *, .leaflet-overlay-pane svg path, .leaflet-overlay-pane svg circle');
    assert(markers.length > 0, 'No map markers/overlays found');
  });

  // Test 9: Map heat checkbox persists in localStorage (reuses map page)
  await test('Map heat checkbox persists in localStorage', async () => {
    await page.waitForSelector('#mcHeatmap');
    // Uncheck first to ensure clean state
    await page.evaluate(() => localStorage.removeItem('meshcore-map-heatmap'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#mcHeatmap');
    let checked = await page.$eval('#mcHeatmap', el => el.checked);
    assert(!checked, 'Heat checkbox should be unchecked by default');
    // Check it
    await page.click('#mcHeatmap');
    const stored = await page.evaluate(() => localStorage.getItem('meshcore-map-heatmap'));
    assert(stored === 'true', `localStorage should be "true" but got "${stored}"`);
    // Reload and verify persisted — wait for async map init to restore state
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => {
      const el = document.getElementById('mcHeatmap');
      return el && el.checked;
    }, { timeout: 10000 });
    checked = await page.$eval('#mcHeatmap', el => el.checked);
    assert(checked, 'Heat checkbox should be checked after reload');
    // Clean up
    await page.evaluate(() => localStorage.removeItem('meshcore-map-heatmap'));
  });

  // Test 10: Map heat checkbox is not disabled (unless matrix mode)
  await test('Map heat checkbox is clickable', async () => {
    await page.waitForSelector('#mcHeatmap');
    const disabled = await page.$eval('#mcHeatmap', el => el.disabled);
    assert(!disabled, 'Heat checkbox should not be disabled');
    // Click and verify state changes
    const before = await page.$eval('#mcHeatmap', el => el.checked);
    await page.click('#mcHeatmap');
    const after = await page.$eval('#mcHeatmap', el => el.checked);
    assert(before !== after, 'Heat checkbox state should toggle on click');
  });

  // Test 13: Heatmap opacity stored in localStorage (reuses map page)
  await test('Heatmap opacity persists in localStorage', async () => {
    await page.evaluate(() => localStorage.setItem('meshcore-heatmap-opacity', '0.5'));
    // Enable heat to trigger layer creation with saved opacity
    await page.evaluate(() => localStorage.setItem('meshcore-map-heatmap', 'true'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#mcHeatmap');
    const opacity = await page.evaluate(() => localStorage.getItem('meshcore-heatmap-opacity'));
    assert(opacity === '0.5', `Opacity should persist as "0.5" but got "${opacity}"`);
    // The layer is built when the map has its nodes, after the checkbox is there.
    await until(page, () => !!(window._meshcoreHeatLayer && window._meshcoreHeatLayer._canvas));
    const canvasOpacity = await page.evaluate(() => {
      if (window._meshcoreHeatLayer && window._meshcoreHeatLayer._canvas) {
        return window._meshcoreHeatLayer._canvas.style.opacity;
      }
      return null;
    });
    assert(canvasOpacity !== null, 'no heat layer on the map, so its opacity is not tested (the map needs nodes heard in the last 30 days: prepare the fixture)');
    assert(canvasOpacity === '0.5', `Canvas opacity should be "0.5" but got "${canvasOpacity}"`);
    // Clean up
    await page.evaluate(() => {
      localStorage.removeItem('meshcore-heatmap-opacity');
      localStorage.removeItem('meshcore-map-heatmap');
    });
  });

  // Test 16: Map re-renders markers on resize (decollision recalculates)
  await test('Map re-renders on resize', async () => {
    await page.waitForSelector('.leaflet-container');
    // Wait for markers (may not exist with empty DB)
    try {
      await page.waitForSelector('.leaflet-marker-icon, .leaflet-interactive', { timeout: 8000 });
    } catch (_) {
      // No markers with empty DB
    }
    // Count markers before resize
    const beforeCount = await page.$$eval('.leaflet-marker-icon, .leaflet-interactive', els => els.length);
    // Resize viewport
    await page.setViewportSize({ width: 600, height: 400 });
    // Wait for Leaflet to process resize
    await page.waitForFunction(() => {
      const c = document.querySelector('.leaflet-container');
      return c && c.offsetWidth <= 600;
    });
    // Markers should still be present after resize (re-rendered, not lost)
    const afterCount = await page.$$eval('.leaflet-marker-icon, .leaflet-interactive', els => els.length);
    assert(afterCount > 0, `Should have markers after resize, got ${afterCount}`);
    // Restore
    await page.setViewportSize({ width: 1280, height: 720 });
  });

  // --- Group: Packets page (test 4) ---

  // Test 4: Packets page loads with filter
  await test('Packets page loads with filter', async () => {
    // Ensure desktop viewport and broad time window so fixture timestamps are included.
    await page.setViewportSize({ width: 1280, height: 720 });
    // Set time window BEFORE packets.js IIFE re-executes (525600 min ≈ 1 year).
    // Navigate to the packets URL then reload — avoids about:blank cross-origin issues
    // that can prevent the SPA from fully initializing within the timeout.
    await page.goto(`${BASE}/#/packets`, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => localStorage.setItem('meshcore-time-window', '525600'));
    await page.reload({ waitUntil: 'load' });
    await page.waitForSelector('[data-loaded="true"]', { timeout: 15000 });
    await page.waitForSelector('table tbody tr:not([id^=vscroll])', { timeout: 15000 });
    const rowsBefore = await page.$$('table tbody tr:not([id^=vscroll])');
    assert(rowsBefore.length > 0, 'No packets visible');
    // Use the specific filter input
    const filterInput = await page.$('#packetFilterInput');
    assert(filterInput, 'Packet filter input not found');
    await filterInput.fill('type == ADVERT');
    // Client-side filter has input debounce (~250ms); wait for it to apply
    await page.waitForTimeout(500);
    // Verify filter was applied (count may differ)
    const rowsAfter = await page.$$('table tbody tr:not([id^=vscroll])');
    assert(rowsAfter.length > 0, 'No packets after filtering');
  });

  // Test (#1791, #1986): "Channel Data" (payload_type=6, "Group Data" before #1986) appears in the message-type
  // filter checklist and selecting it narrows the table to type-6 rows only.
  await test('Packets type filter includes Channel Data (#1791, #1986)', async () => {
    // Selector shared across assertion + interaction; keep in one place.
    const TYPE_6_CHECKBOX_SEL = '#typeMenu input[data-type-id="6"]';
    // Wide time window so the seeded GRP_DATA fixture row is included.
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto(`${BASE}/#/packets`, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => {
      localStorage.setItem('meshcore-time-window', '525600');
      localStorage.removeItem('meshcore-type-filter');
    });
    await page.reload({ waitUntil: 'load' });
    await page.waitForSelector('[data-loaded="true"]', { timeout: 15000 });
    await page.waitForSelector('table tbody tr:not([id^=vscroll])', { timeout: 15000 });

    // Open the type multi-select menu.
    const typeTrigger = await page.$('#typeTrigger');
    assert(typeTrigger, 'Type filter trigger (#typeTrigger) not found');
    await typeTrigger.click();
    await page.waitForSelector('#typeMenu.open', { timeout: 5000 });

    // Assert the Channel Data checkbox exists (regression: was missing in #1791).
    const grpDataCheckbox = await page.$(TYPE_6_CHECKBOX_SEL);
    assert(grpDataCheckbox, '#1791: "Channel Data" (data-type-id="6") checkbox missing from type filter menu');
    const grpDataLabel = await page.$eval(TYPE_6_CHECKBOX_SEL, el => (el.parentElement && el.parentElement.textContent || '').trim());
    // Strict equality: the rendered label must be exactly "Channel Data"
    // (no casing/whitespace drift) to guard against silent renames.
    assert(grpDataLabel === 'Channel Data', `#1791: checkbox for type 6 should be labeled exactly "Channel Data", got "${grpDataLabel}"`);

    // Select only Channel Data and verify the table narrows to type-6 rows.
    await grpDataCheckbox.click();
    // Filter is applied via renderTableRows synchronously; allow a frame for DOM swap.
    await page.waitForFunction(() => {
      const rows = document.querySelectorAll('#pktBody tr:not([id^=vscroll])');
      if (rows.length === 0) return false;
      // Every visible row should show a type-6 badge. #1986: its text names
      // what the packet holds (Picture, an app, Channel Data), so the class
      // is what marks the type.
      return Array.from(rows).every(r => {
        const badge = r.querySelector('.col-type .badge');
        return badge && badge.classList.contains('badge-grp-data');
      });
    }, { timeout: 5000 });

    const badges = await page.$$eval('#pktBody tr:not([id^=vscroll]) .col-type .badge', els => els.map(e => ({ cls: e.className, text: e.textContent.trim() })));
    assert(badges.length > 0, '#1791: expected at least one Channel Data row after filter');
    const nonGrp = badges.filter(b => !/\bbadge-grp-data\b/.test(b.cls));
    assert(nonGrp.length === 0, `#1791: type filter should yield only type-6 rows, found other types: ${nonGrp.map(b => b.text).join(',')}`);
    const named = await page.evaluate(() => [window.ChannelData.LABEL_PICTURE, window.ChannelData.LABEL_DATA].concat(window.ChannelData.APP_NAMES));
    const unnamed = badges.filter(b => named.indexOf(b.text) === -1);
    assert(unnamed.length === 0, `#1986: a type-6 row must say Picture, an app or Channel Data, got: ${unnamed.map(b => b.text).join(',')}`);

    // Cleanup: close the open #typeMenu, clear all localStorage keys this
    // test set, and reload so the in-memory `selectedTypes` Set is reset
    // for subsequent tests (clearing localStorage alone leaks state).
    await typeTrigger.click();
    await page.waitForSelector('#typeMenu:not(.open)', { timeout: 5000 }).catch(() => {});
    await page.evaluate(() => {
      localStorage.removeItem('meshcore-type-filter');
      localStorage.removeItem('meshcore-time-window');
    });
    await page.reload({ waitUntil: 'load' });
  });

  // Test (#1798): The Packets-page type checklist must include the three
  // firmware payload types currently missing from `typeMap` in `public/packets.js`:
  //   10 — Multipart
  //   11 — Control
  //   15 — Raw Custom
  // Other surfaces (`packet-filter.js`, `live.js`, `map.js`) already know about
  // these three types; only the Packets checklist UI omits them. This regression
  // test renders the checklist and asserts each new `data-type-id` checkbox is
  // present with the expected label.
  await test('Packets type filter includes Multipart/Control/Raw Custom (#1798)', async () => {
    const EXPECTED = [
      { id: '10', label: 'Multipart' },
      { id: '11', label: 'Control' },
      { id: '15', label: 'Raw Custom' },
    ];
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto(`${BASE}/#/packets`, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => {
      localStorage.setItem('meshcore-time-window', '525600');
      localStorage.removeItem('meshcore-type-filter');
    });
    await page.reload({ waitUntil: 'load' });
    await page.waitForSelector('[data-loaded="true"]', { timeout: 15000 });

    // Open the type multi-select menu.
    const typeTrigger = await page.$('#typeTrigger');
    assert(typeTrigger, 'Type filter trigger (#typeTrigger) not found');
    await typeTrigger.click();
    await page.waitForSelector('#typeMenu.open', { timeout: 5000 });

    for (const { id, label } of EXPECTED) {
      const sel = `#typeMenu input[data-type-id="${id}"]`;
      const cb = await page.$(sel);
      assert(cb, `#1798: checkbox for data-type-id="${id}" (${label}) missing from type filter menu`);
      const rendered = await page.$eval(sel, el => (el.parentElement && el.parentElement.textContent || '').trim());
      assert(rendered === label, `#1798: checkbox for type ${id} should be labeled exactly "${label}", got "${rendered}"`);
    }

    // Cleanup: close menu and reset state for subsequent tests.
    await typeTrigger.click();
    await page.waitForSelector('#typeMenu:not(.open)', { timeout: 5000 }).catch(() => {});
    await page.evaluate(() => {
      localStorage.removeItem('meshcore-type-filter');
      localStorage.removeItem('meshcore-time-window');
    });
    await page.reload({ waitUntil: 'load' });
  });

  await test('Packets initial fetch honors persisted time window', async () => {
    // Set persisted time window to 60 min and reload so the IIFE reads it
    await page.evaluate(() => localStorage.setItem('meshcore-time-window', '60'));

    const packetsRequestPromise = page.waitForRequest((req) => {
      try {
        const parsed = new URL(req.url());
        return parsed.pathname === '/api/packets' && parsed.searchParams.has('since');
      } catch {
        return false;
      }
    }, { timeout: 10000 });

    // Force a full page reload to reset module-level state (savedTimeWindowMin is
    // read from localStorage once at IIFE time). Navigating from /#/packets to /#/packets
    // is a hash-only change — no reload, so the IIFE never re-reads localStorage.
    // Going to / first forces a fresh page load, then the hash change to /#/packets
    // calls init() with the freshly-read savedTimeWindowMin = 60.
    await page.goto(`${BASE}/`, { waitUntil: 'load' });
    await page.goto(`${BASE}/#/packets`, { waitUntil: 'load' });
    await page.waitForSelector('#fTimeWindow', { timeout: 10000 });
    const timeWindowValue = await page.$eval('#fTimeWindow', (el) => el.value);
    assert(timeWindowValue === '60', `Expected time window dropdown to restore 60, got ${timeWindowValue}`);

    const req = await packetsRequestPromise;
    const parsed = new URL(req.url());
    const since = parsed.searchParams.get('since');
    assert(since, 'Expected since query parameter on initial packets request');

    const deltaMin = (Date.now() - Date.parse(since)) / 60000;
    assert(deltaMin > 45 && deltaMin < 75, `Expected ~60 minute window, got ${deltaMin.toFixed(2)} minutes`);
  });

  // Test: Packet detail pane hidden on fresh load
  await test('Packets detail pane hidden on fresh load', async () => {
    await page.goto(`${BASE}/#/packets`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#pktRight', { state: 'attached' });
    const isEmpty = await page.$eval('#pktRight', el => el.classList.contains('empty'));
    assert(isEmpty, 'Detail pane should have "empty" class on fresh load');
  });

  // Test: Packets groupByHash toggle changes view
  await test('Packets groupByHash toggle works', async () => {
    // Restore wide time window — previous test set it to 60 min which excludes fixture data
    await page.evaluate(() => localStorage.setItem('meshcore-time-window', '525600'));
    await page.reload({ waitUntil: 'load' });
    await page.waitForSelector('table tbody tr:not([id^=vscroll])', { timeout: 15000 });
    const groupBtn = await page.$('#fGroup');
    assert(groupBtn, 'Group by hash button (#fGroup) not found');
    // Check initial state (default is grouped/active)
    const initialActive = await page.$eval('#fGroup', el => el.classList.contains('active'));
    // Click to toggle
    await groupBtn.click();
    await page.waitForFunction((wasActive) => {
      const btn = document.getElementById('fGroup');
      return btn && btn.classList.contains('active') !== wasActive;
    }, initialActive, { timeout: 5000 });
    const afterFirst = await page.$eval('#fGroup', el => el.classList.contains('active'));
    assert(afterFirst !== initialActive, 'Group button state should change after click');
    await page.waitForSelector('table tbody tr:not([id^=vscroll])');
    const rows = await page.$$eval('table tbody tr:not([id^=vscroll])', r => r.length);
    assert(rows > 0, 'Should have rows after toggle');
    // Click again to toggle back
    await groupBtn.click();
    await page.waitForFunction((prev) => {
      const btn = document.getElementById('fGroup');
      return btn && btn.classList.contains('active') !== prev;
    }, afterFirst, { timeout: 5000 });
    const afterSecond = await page.$eval('#fGroup', el => el.classList.contains('active'));
    assert(afterSecond === initialActive, 'Group button should return to initial state after second click');
  });

  // Test: clicking a packet row opens its detail pane, and ✕ closes it (#125).
  // Both steps were switched off as flaky (#1882). They clicked the table's
  // first row, which on the fixture is a seeded packet without a detail
  // (404), and read the pane while the table was still being drawn. Now they
  // open a packet the API can show, and wait for that packet in the pane.
  await test('Packets clicking row shows detail pane', async () => {
    const hash = await gotoMultiObsPacket(page);
    assert(await page.$eval('#pktRight', (el) => el.classList.contains('empty')), 'the pane is open before the click: the click proves nothing');
    const row = `table tbody tr[data-hash="${hash}"][data-action]`;
    assert(await clickPacketRow(page, row), `could not click the row of packet ${hash}`);
    const pane = await page.$eval('#pktRight', (el) => ({ empty: el.classList.contains('empty'), text: el.textContent }));
    assert(!pane.empty, 'the detail pane should open after a click on a row');
    assert(pane.text.toLowerCase().includes(hash.toLowerCase()), `the pane does not show packet ${hash}: ${pane.text.trim().slice(0, 200)}`);
  });

  await test('Packet detail pane closes on ✕ click', async () => {
    const hash = await gotoMultiObsPacket(page);
    const row = `table tbody tr[data-hash="${hash}"][data-action]`;
    assert(await clickPacketRow(page, row), `could not click the row of packet ${hash}`);
    assert(!(await page.$eval('#pktRight', (el) => el.classList.contains('empty'))), 'the pane is not open: nothing to close');
    await page.click('#pktRight .panel-close-btn');
    await until(page, () => document.getElementById('pktRight').classList.contains('empty'));
    assert(await page.$eval('#pktRight', (el) => el.classList.contains('empty')), 'the detail pane should close on ✕');
  });

  // Test: GRP_TXT packet detail shows Channel Hash (#123)
  await test('GRP_TXT packet detail shows Channel Hash', async () => {
    // Find an undecrypted GRP_TXT packet via API (only these show Channel Hash)
    const hash = await page.evaluate(async () => {
      try {
        const res = await fetch('/api/packets?limit=500');
        const data = await res.json();
        for (const p of (data.packets || [])) {
          try {
            const d = JSON.parse(p.decoded_json || '{}');
            if (d.type === 'GRP_TXT' && !d.text && d.channelHash != null) return p.hash;
          } catch {}
        }
      } catch {}
      return null;
    });
    assert(hash, 'no undecrypted GRP_TXT packet in the fixture');
    await page.goto(`${BASE}/#/packets/${hash}`, { waitUntil: 'domcontentloaded' });
    // Wait for detail to render with actual content (not "Loading…")
    await page.waitForFunction(() => {
      const panel = document.getElementById('pktRight');
      if (!panel || panel.classList.contains('empty')) return false;
      const text = panel.textContent;
      return text.length > 50 && !text.includes('Loading');
    }, { timeout: 8000 });
    const detailHtml = await page.$eval('#pktRight', el => el.innerHTML);
    const hasChannelHash = detailHtml.includes('Channel Hash') || detailHtml.includes('Ch 0x');
    assert(hasChannelHash, 'Undecrypted GRP_TXT detail should show "Channel Hash"');
  });

  await test('#1530 copy-link-btn color differs from accent', async () => {
    const hash = await page.evaluate(async () => (await (await fetch('/api/packets?limit=1')).json()).packets?.[0]?.hash);
    assert(hash, 'no packet in the fixture');
    await page.goto(`${BASE}/#/packets/${hash}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.copy-link-btn', { timeout: 8000 });
    const diff = await page.evaluate(() => window.getComputedStyle(document.querySelector('.copy-link-btn')).color !== window.getComputedStyle(document.documentElement).getPropertyValue('--accent').trim());
    assert(diff, 'copy-link-btn color should not match --accent');
  });

  // --- Group: Analytics page (test 8 + sub-tabs) ---

  // Test 8: Analytics page loads with overview
  await test('Analytics page loads', async () => {
    await page.goto(`${BASE}/#/analytics`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#analyticsTabs');
    const tabs = await page.$$('#analyticsTabs .tab-btn');
    assert(tabs.length >= 10, `Expected >=10 analytics tabs, got ${tabs.length}`);
    // Overview tab should be active by default and show stat cards
    await page.waitForSelector('#analyticsContent .stat-card', { timeout: 8000 });
    const cards = await page.$$('#analyticsContent .stat-card');
    assert(cards.length >= 3, `Expected >=3 overview stat cards, got ${cards.length}`);
  });

  // Test 8b (#842): time-window picker triggers requests with ?window=… param.
  await test('Analytics time-window picker refetches with window param', async () => {
    // Picker must be rendered.
    await page.waitForSelector('#analyticsTimeWindow', { timeout: 5000 });
    const opts = await page.$$eval('#analyticsTimeWindow option', els => els.map(e => e.value));
    assert(opts.includes('24h'), `picker must offer 24h, got ${JSON.stringify(opts)}`);

    // Capture all analytics requests fired after we change the picker.
    const seen = [];
    const onReq = r => {
      const u = r.url();
      if (/\/api\/analytics\/(rf|topology|channels|hash-sizes|hash-collisions)(\?|$)/.test(u)) {
        seen.push(u);
      }
    };
    page.on('request', onReq);
    const reqPromise = page.waitForRequest(
      r => /\/api\/analytics\/rf(\?|$)/.test(r.url()),
      { timeout: 8000 }
    );
    await page.selectOption('#analyticsTimeWindow', '24h');
    const req = await reqPromise;
    assert(
      /[?&]window=24h(&|$)/.test(req.url()),
      `analytics/rf request should carry window=24h, got ${req.url()}`
    );
    // Drain the rest of the parallel fetches.
    await page.waitForTimeout(500);
    page.off('request', onReq);

    // Hash Sizes includes packet statistics for this window. Hash
    // Collisions continues to use the whole retained history.
    const winFor = pat => seen.filter(u => pat.test(u)).some(u => /[?&]window=24h(&|$)/.test(u));
    const noWinFor = pat => seen.filter(u => pat.test(u)).every(u => !/[?&]window=/.test(u));
    assert(winFor(/\/api\/analytics\/rf/), `expected window=24h on rf, saw: ${seen.join(', ')}`);
    assert(winFor(/\/api\/analytics\/topology/), `expected window=24h on topology, saw: ${seen.join(', ')}`);
    assert(winFor(/\/api\/analytics\/channels/), `expected window=24h on channels, saw: ${seen.join(', ')}`);
    assert(winFor(/\/api\/analytics\/hash-sizes/), `expected window=24h on hash-sizes, saw: ${seen.join(', ')}`);
    assert(noWinFor(/\/api\/analytics\/hash-collisions/), `hash-collisions must NOT carry window param, saw: ${seen.join(', ')}`);
  });

  // #89: Relay Airtime Share rows mirror the API rows, and a mixed ADVERT row
  // (same payload seen on flood and zero-hop routes) has its own identity,
  // fixed colour and tooltip. The fixture DB has no mixed rows, so the second
  // half injects one via page.route.
  await test('#89 Relay Airtime Share renders API rows and the mixed ADVERT row', async () => {
    const relayUrl = '**/api/analytics/relay-airtime-share*';
    const readRows = () => page.$$eval('.dumbbell-row', els => els.map(e => ({
      type: e.getAttribute('data-payload-type'),
      routeClass: e.getAttribute('data-route-class'),
      label: e.querySelector('.dumbbell-label').textContent,
      dot: e.querySelector('.dumbbell-dot-airtime').style.background,
      title: e.getAttribute('title'),
    })));

    // Not performance.getEntriesByType('resource'): it stops at 250 entries (#2024).
    let shareUrl = null;
    const seeShare = (r) => { if (/\/api\/analytics\/relay-airtime-share(\?|$)/.test(r.url())) shareUrl = r.url(); };
    page.on('request', seeShare);
    await page.goto(`${BASE}/#/analytics?tab=overview`, { waitUntil: 'domcontentloaded' });
    await page.reload({ waitUntil: 'load' });
    await page.waitForSelector('.dumbbell-chart, .analytics-card .text-muted', { timeout: 15000 });
    // Re-read exactly the URL the page rendered from (window param included);
    // the server caches it and the fixture DB is static.
    page.off('request', seeShare);
    assert(shareUrl, 'Overview asked for no relay airtime share');
    const api = await page.evaluate(async (u) => (await fetch(u)).json(), shareUrl);
    assert(api.route_mask_backfill && ['pending', 'backfilling', 'complete'].includes(api.route_mask_backfill.status),
      `route_mask_backfill must report a status, got ${JSON.stringify(api.route_mask_backfill)}`);
    const real = await readRows();
    assert(api.total_score > 0, 'the fixture gives no relay airtime share: the rows are not tested');
    assert(real.length === api.rows.length, `DOM rows ${real.length} != API rows ${api.rows.length}`);
    api.rows.forEach((r, i) => {
      assert(real[i].type === String(r.type) && real[i].routeClass === r.route_class && real[i].label === (r.payload_type || 'UNK'),
        `row ${i}: DOM ${JSON.stringify(real[i])} != API ${JSON.stringify(r)}`);
    });

    await page.route(relayUrl, route => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        total_count: 3, total_score: 3000, window: '', cached: false,
        route_mask_backfill: { status: 'complete', remaining: 0 },
        rows: [
          { payload_type: 'ADVERT (flood)', type: 4, route_class: 'flood', count: 1, count_pct: 33.3, score: 2000, airtime_pct: 66.7 },
          { payload_type: 'ADVERT (mixed)', type: 4, route_class: 'mixed', count: 1, count_pct: 33.3, score: 1000, airtime_pct: 33.3 },
          { payload_type: 'ADVERT (zero-hop)', type: 4, route_class: 'zero_hop', count: 1, count_pct: 33.3, score: 0, airtime_pct: 0 },
        ],
      }),
    }));
    try {
      await page.reload({ waitUntil: 'load' });
      await page.waitForSelector('.dumbbell-row[data-route-class="mixed"]', { timeout: 15000 });
      const rows = await readRows();
      assert(rows.length === 3, `expected 3 injected rows, got ${rows.length}`);
      const mixed = rows.find(r => r.routeClass === 'mixed');
      assert(mixed.label === 'ADVERT (mixed)' && mixed.type === '4', `mixed row identity: ${JSON.stringify(mixed)}`);
      assert(mixed.dot === 'var(--status-purple)', `mixed row colour must be var(--status-purple), got ${mixed.dot}`);
      assert(/observed on both flood and zero-hop routes; counted once/.test(mixed.title), `mixed tooltip: ${mixed.title}`);
      rows.filter(r => r.routeClass !== 'mixed').forEach(r => {
        assert(!/counted once/.test(r.title), `non-mixed row ${r.label} must not carry the mixed tooltip`);
      });
    } finally {
      await page.unroute(relayUrl);
    }
  });

  // Analytics sub-tab tests
  await test('Analytics RF tab renders content', async () => {
    await page.click('[data-tab="rf"]');
    await page.waitForSelector('#analyticsContent .analytics-table, #analyticsContent svg', { timeout: 8000 });
    const hasTables = await page.$$eval('#analyticsContent .analytics-table', els => els.length);
    const hasSvg = await page.$$eval('#analyticsContent svg', els => els.length);
    assert(hasTables > 0 || hasSvg > 0, 'RF tab should render tables or SVG charts');
  });

  await test('Analytics Topology tab renders content', async () => {
    await page.click('[data-tab="topology"]');
    await page.waitForFunction(() => {
      const c = document.getElementById('analyticsContent');
      return c && (c.querySelector('.repeater-list') || c.querySelector('.analytics-card') || c.querySelector('.reach-rings'));
    }, { timeout: 8000 });
    const hasContent = await page.$$eval('#analyticsContent .analytics-card, #analyticsContent .repeater-list', els => els.length);
    assert(hasContent > 0, 'Topology tab should render cards or repeater list');
  });

  await test('Analytics Channels tab renders content', async () => {
    await page.click('[data-tab="channels"]');
    await page.waitForFunction(() => {
      const c = document.getElementById('analyticsContent');
      return c && c.textContent.trim().length > 10;
    }, { timeout: 8000 });
    const content = await page.$eval('#analyticsContent', el => el.textContent.trim());
    assert(content.length > 10, 'Channels tab should render content');
  });

  await test('Analytics Hash Stats tab renders content', async () => {
    await page.click('[data-tab="hashsizes"]');
    await page.waitForSelector('#analyticsContent .hash-bar-row, #analyticsContent .analytics-table', { timeout: 8000 });
    const content = await page.$eval('#analyticsContent', el => el.textContent.trim());
    assert(content.length > 10, 'Hash Stats tab should render content');
  });

  await test('Analytics Hash Issues tab renders content', async () => {
    await page.click('[data-tab="collisions"]');
    await page.waitForFunction(() => {
      const c = document.getElementById('analyticsContent');
      return c && (c.querySelector('#hashMatrix') || c.querySelector('#inconsistentHashSection') || c.textContent.trim().length > 20);
    }, { timeout: 8000 });
    const hasContent = await page.$('#analyticsContent #hashMatrix, #analyticsContent #inconsistentHashSection');
    const text = await page.$eval('#analyticsContent', el => el.textContent.trim());
    assert(hasContent || text.length > 20, 'Hash Issues tab should render content');
  });

  await test('Analytics Route Patterns tab renders content', async () => {
    await page.click('[data-tab="subpaths"]');
    await page.waitForFunction(() => {
      const c = document.getElementById('analyticsContent');
      return c && (c.querySelector('.subpath-layout') || c.textContent.trim().length > 20);
    }, { timeout: 8000 });
    const content = await page.$eval('#analyticsContent', el => el.textContent.trim());
    assert(content.length > 10, 'Route Patterns tab should render content');
  });

  await test('Analytics Distance tab renders content', async () => {
    // A fresh server builds the distance index lazily (202 building, #1011)
    // and the tab shows "Building the distance index…", which is longer than
    // any text check: wait for the data, then for the drawn cards or tables
    // (#1694 review F1).
    await getReady(BASE, '/api/analytics/distance', { ready: hasDistanceData });
    await page.click('[data-tab="distance"]');
    await page.waitForFunction(() => {
      const c = document.getElementById('analyticsContent');
      return c && !c.querySelector('#distanceBuilding') && (c.querySelector('.stat-card') || c.querySelector('.data-table'));
    }, { timeout: 15000 });
    const content = await page.$eval('#analyticsContent', el => el.textContent.trim());
    assert(content.length > 10, 'Distance tab should render content');
  });

  await test('Analytics Neighbor Graph tab renders canvas and stats', async () => {
    await page.click('[data-tab="neighbor-graph"]');
    await page.waitForSelector('#ngCanvas', { timeout: 8000 });
    const hasCanvas = await page.$('#ngCanvas');
    assert(hasCanvas, 'Neighbor Graph tab should have a canvas element');
    // Stats are populated after the async API call — wait for at least one card before counting
    await page.waitForSelector('#ngStats .stat-card', { timeout: 8000 });
    const hasStats = await page.$$eval('#ngStats .stat-card', els => els.length);
    assert(hasStats >= 3, `Neighbor Graph stats should have >=3 cards, got ${hasStats}`);
    // Verify filters exist
    const hasSlider = await page.$('#ngMinScore');
    assert(hasSlider, 'Should have min score slider');
    const hasConfidence = await page.$('#ngConfidence');
    assert(hasConfidence, 'Should have confidence filter');
  });

  await test('Analytics Neighbor Graph filter changes update stats', async () => {
    // Capture edge count before filter
    const edgesBefore = await page.$eval('#ngStats', el => {
      const cards = el.querySelectorAll('.stat-card');
      for (const c of cards) {
        if (c.textContent.toLowerCase().includes('edge')) {
          const m = c.textContent.match(/\d+/);
          if (m) return parseInt(m[0], 10);
        }
      }
      return -1;
    });
    // Set min score slider to high value to reduce edges
    await page.$eval('#ngMinScore', el => { el.value = 90; el.dispatchEvent(new Event('input')); });
    await page.waitForTimeout(300);
    const edgesAfter = await page.$eval('#ngStats', el => {
      const cards = el.querySelectorAll('.stat-card');
      for (const c of cards) {
        if (c.textContent.toLowerCase().includes('edge')) {
          const m = c.textContent.match(/\d+/);
          if (m) return parseInt(m[0], 10);
        }
      }
      return -1;
    });
    assert(edgesBefore >= 0, 'Should find edge count in stats before filter');
    assert(edgesAfter >= 0, 'Should find edge count in stats after filter');
    assert(edgesAfter <= edgesBefore, `Raising min score should reduce (or keep) edge count: ${edgesBefore} → ${edgesAfter}`);
    // Reset slider
    await page.$eval('#ngMinScore', el => { el.value = 0; el.dispatchEvent(new Event('input')); });
    await page.waitForTimeout(200);
  });

  // --- Group: Compare page ---

  await test('Compare page loads with observer dropdowns', async () => {
    await page.goto(`${BASE}/#/compare`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => {
      const selA = document.getElementById('compareObsA');
      return selA && selA.options.length > 1;
    }, { timeout: 10000 });
    const optionsA = await page.$$eval('#compareObsA option', opts => opts.length);
    const optionsB = await page.$$eval('#compareObsB option', opts => opts.length);
    assert(optionsA > 1, `Observer A dropdown should have options, got ${optionsA}`);
    assert(optionsB > 1, `Observer B dropdown should have options, got ${optionsB}`);
  });

  await test('Compare page runs comparison', async () => {
    const options = await page.$$eval('#compareObsA option', opts =>
      opts.filter(o => o.value).map(o => o.value)
    );
    assert(options.length >= 2, `Need >=2 observers, got ${options.length}`);
    await page.selectOption('#compareObsA', options[0]);
    await page.selectOption('#compareObsB', options[1]);
    // #1646 — comparison auto-runs once both observers are chosen; the
    // legacy explicit Compare button has been removed entirely. The
    // picker collapses (.is-collapsed) once the run kicks off.
    await page.waitForFunction(() => {
      const c = document.getElementById('compareContent');
      return c && c.textContent.trim().length > 20;
    }, { timeout: 15000 });
    const hasResults = await page.$eval('#compareContent', el => el.textContent.trim().length > 0);
    assert(hasResults, 'Comparison should produce results');
    // And the picker should have collapsed (.is-collapsed class).
    const collapsed = await page.$eval('#compareControls', el => el.classList.contains('is-collapsed'));
    assert(collapsed, 'Picker should collapse once both observers chosen (.is-collapsed missing)');
    // The legacy Compare button must NOT exist in the DOM (#1646).
    const btnExists = await page.$('#compareBtn');
    assert(btnExists === null, 'Legacy #compareBtn must be removed — auto-run replaces it');
  });

  // Test: Compare results show shared/unique breakdown (#129)
  await test('Compare results show shared/unique cards', async () => {
    // Results should be visible from previous test.
    // Redesign (#1644) replaced the 3-card layout with a proportional strip
    // (shared-axis small-multiples): two side segments (A-only / B-only)
    // flanking a middle segment (shared).
    const stripMid = await page.$('.compare-strip-mid');
    assert(stripMid, 'Should have "shared" strip middle (.compare-strip-mid)');
    const sides = await page.$$('.compare-strip-side');
    assert(sides.length >= 2, `Should have >=2 side strips (A-only + B-only), got ${sides.length}`);
    // All three cells now lead with a percentage (#1646 Tufte): two
    // .compare-strip-side-pct on the sides + one .compare-strip-mid-pct
    // in the middle. The raw shared count still hangs underneath.
    const sidePcts = await page.$$eval('.compare-strip-side-pct', els => els.map(e => e.textContent.trim()));
    const midPct = await page.$eval('.compare-strip-mid-pct', el => el.textContent.trim());
    assert(sidePcts.length >= 2, `Expected >=2 side pct cells, got ${sidePcts.length}`);
    assert(/\d+%/.test(midPct), `Mid pct should look like a percentage, got "${midPct}"`);
    sidePcts.concat([midPct]).forEach((c, i) => {
      assert(/\d+\s*%/.test(c), `Pct ${i} should contain a % value but got "${c}"`);
    });
    // The raw shared count exists and is purely numeric (no embedded label).
    const midCount = await page.$eval('.compare-strip-mid-count', el => el.textContent.trim());
    assert(/^[\d,]+$/.test(midCount), `Shared count should be a bare number, got "${midCount}"`);
    // Verify tab buttons exist for both/onlyA/onlyB
    const tabs = await page.$$eval('[data-cview]', els => els.map(e => e.getAttribute('data-cview')));
    assert(tabs.includes('both'), 'Should have "both" tab');
    assert(tabs.includes('onlyA'), 'Should have "onlyA" tab');
    assert(tabs.includes('onlyB'), 'Should have "onlyB" tab');
  });

  // Test: Compare "both" tab shows table with shared packets
  await test('Compare both tab shows shared packets table', async () => {
    const bothTab = await page.$('[data-cview="both"]');
    assert(bothTab, '"both" tab button not found');
    await bothTab.click();
    // Table renders inside #compareDetail (not #compareContent)
    await page.waitForFunction(() => {
      const d = document.getElementById('compareDetail');
      return d && (d.querySelector('.compare-table') || d.textContent.trim().length > 5);
    }, { timeout: 5000 });
    const table = await page.$('#compareDetail .compare-table');
    if (table) {
      // Verify table has expected columns (Hash, Time, Type)
      const headers = await page.$$eval('#compareDetail .compare-table th', els => els.map(e => e.textContent.trim()));
      assert(headers.some(h => h.includes('Hash') || h.includes('hash')), 'Table should have Hash column');
      assert(headers.some(h => h.includes('Type') || h.includes('type')), 'Table should have Type column');
    } else {
      // No shared packets — should show "No packets" message
      const text = await page.$eval('#compareDetail', el => el.textContent.trim());
      assert(text.includes('No packets'), 'Should show the table or say that there are no packets, got: ' + text.slice(0, 120));
    }
  });

  // No two observers of the fixture heard the same packet in the last 24 h, so
  // the step above only ever sees the "No packets" line. Here the second
  // observer also gets three packets of the first one's real answer.
  await test('Compare both tab lists exactly the packets both observers heard', async () => {
    const res = await (await fetch(`${BASE}/api/packets?limit=500`)).json();
    const byObs = new Map();
    for (const p of res.packets || []) if (p.observer_id) byObs.set(p.observer_id, (byObs.get(p.observer_id) || []).concat(p));
    const [a, b] = [...byObs].sort((x, y) => y[1].length - x[1].length).map(([id]) => id);
    assert(b && byObs.get(a).length >= 5, 'the fixture needs two observers, one with 5 packets');
    const packets = { [a]: byObs.get(a), [b]: byObs.get(b).concat(byObs.get(a).slice(0, 3)) };
    const isPair = (u) => u.pathname === '/api/packets' && !!packets[u.searchParams.get('observer')];
    await page.route(isPair, (r) => r.fulfill({ json: { packets: packets[new URL(r.request().url()).searchParams.get('observer')] } }));
    try {
      await page.goto(`${BASE}/#/home`, { waitUntil: 'domcontentloaded' });
      await page.goto(`${BASE}/#/compare`, { waitUntil: 'domcontentloaded' });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction((id) => !!document.querySelector(`#compareObsA option[value="${CSS.escape(id)}"]`), a, { timeout: 10000 });
      await page.selectOption('#compareObsA', a);
      await page.selectOption('#compareObsB', b);
      await page.click('[data-cview="both"]', { timeout: 15000 });
      await page.waitForSelector('#compareDetail .compare-table tbody tr', { timeout: 5000 });
      const headers = await page.$$eval('#compareDetail .compare-table th', els => els.map(e => e.textContent.trim()));
      assert(['Hash', 'Time', 'Type', 'Observer'].every((h, i) => headers[i] === h), 'columns: ' + headers.join(', '));
      const rows = await page.$$eval('#compareDetail .compare-table tbody tr', els => els.map(e => e.dataset.value.replace('#/packets/', '')));
      const want = [...new Set(packets[a].slice(0, 3).map((p) => p.hash))];
      assert(JSON.stringify(rows.sort()) === JSON.stringify(want.sort()), `rows ${rows.join(', ')}, heard by both ${want.join(', ')}`);
    } finally { await page.unroute(isPair); }
  });

  // --- Group: Live page ---

  // Test (issue #1046): Activating the Live nav link MUST NOT cause the
  // "🔴 Live" label to wrap onto two lines, which makes the whole top
  // nav bar grow taller and "hop". The label has to stay on one line in
  // every state, and the nav bar height must be identical with/without
  // the .active class.
  await test('Live nav-link does not wrap or change nav height when active (#1046)', async () => {
    // Use the exact viewport width from the issue screenshots.
    await page.setViewportSize({ width: 1115, height: 800 });
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('a.nav-link[data-route="live"]');

    const measure = await page.evaluate(() => {
      const link = document.querySelector('a.nav-link[data-route="live"]');
      const nav  = document.querySelector('.top-nav');
      const ws   = getComputedStyle(link).whiteSpace;
      // Force inactive state.
      const wasActive = link.classList.contains('active');
      link.classList.remove('active');
      const inactive = {
        navH:  nav.getBoundingClientRect().height,
        lines: link.getClientRects().length,
      };
      // Force active state.
      link.classList.add('active');
      const active = {
        navH:  nav.getBoundingClientRect().height,
        lines: link.getClientRects().length,
      };
      // Restore.
      link.classList.toggle('active', wasActive);
      return { ws, inactive, active };
    });

    assert(
      ['nowrap', 'pre', 'pre-wrap'].includes(measure.ws),
      `Live nav-link must not wrap; computed white-space=${measure.ws}`,
    );
    assert(
      measure.inactive.lines === 1,
      `Live nav-link must render on one line when inactive (got ${measure.inactive.lines})`,
    );
    assert(
      measure.active.lines === 1,
      `Live nav-link must render on one line when active (got ${measure.active.lines})`,
    );
    assert(
      measure.active.navH === measure.inactive.navH,
      `Top nav height must not change when Live becomes active (inactive=${measure.inactive.navH}, active=${measure.active.navH})`,
    );
  });

  // Test: Live page loads with map and stats
  await test('Live page loads with map and stats', async () => {
    await page.goto(`${BASE}/#/live`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#liveMap');
    // Verify key page elements exist
    const hasMap = await page.$('#liveMap');
    assert(hasMap, 'Live page should have map element');
    const hasHeader = await page.$('#liveHeader, .live-header');
    assert(hasHeader, 'Live page should have header');
    // Check stats elements exist
    const pktCount = await page.$('#livePktCount');
    assert(pktCount, 'Live page should have packet count element');
    const nodeCount = await page.$('#liveNodeCount');
    assert(nodeCount, 'Live page should have node count element');
  });

  // Test: Live page WebSocket connects
  await test('Live page WebSocket connects', async () => {
    // #1906: this looked for the beacon twice and never at a socket.
    await page.goto(BASE + '/#/live');
    const opened = page.waitForEvent('websocket', { timeout: 15000 });
    await page.reload({ waitUntil: 'load' });
    const ws = await opened;
    await waitLiveReady(page);
    assert(new URL(ws.url()).host === new URL(BASE).host, 'the socket goes to ' + ws.url());
    assert(!ws.isClosed(), 'the socket was closed again');
    assert(await page.$('.live-beacon'), 'Live page should have beacon indicator');
    assert(await page.$('#vcrMode, #vcrLcdMode'), 'Live page should have VCR mode indicator');
  });


  // Issue #1207: Live Feed panel (bottom-left) must NOT render as orphan
  // chrome (only header buttons ✕ + ◫) when there are no feed items yet.
  // Either content (live-feed-item) renders, or an explicit empty-state
  // placeholder with the "Waiting for packets…" copy fills the panel-content
  // body. The bug is the panel showing its header chrome with an empty body
  // on first paint / cold load.
  await test('#1207 Live Feed panel never renders as empty chrome', async () => {
    await page.goto(`${BASE}/#/live`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#liveFeed', { timeout: 10000 });
    // Force the empty state: clear any feed items that may have arrived,
    // then verify the placeholder copy is rendered in the panel body.
    const state = await page.evaluate(() => {
      const feed = document.getElementById('liveFeed');
      if (!feed) return { found: false };
      const content = feed.querySelector('.panel-content');
      if (!content) return { found: true, hasContent: false };
      // Wipe item children to simulate first-paint / no-traffic state.
      content.querySelectorAll('.live-feed-item').forEach((el) => el.remove());
      const visibleText = (content.innerText || '').trim();
      return {
        found: true,
        hasContent: true,
        feedHidden: feed.classList.contains('hidden'),
        visibleText,
      };
    });
    assert(state.found, '#liveFeed should be present on Live page');
    assert(state.hasContent, '#liveFeed must have a .panel-content body');
    assert(!state.feedHidden, 'the feed is hidden, so its placeholder is not tested');
    // Pin to the actual placeholder copy — a non-empty div with no recognisable
    // text would still be orphan chrome.
    assert(
      /Waiting for packets/i.test(state.visibleText),
      `#1207: Live Feed body must contain placeholder copy "Waiting for packets…". ` +
        `Got: ${JSON.stringify(state.visibleText)}`,
    );
  });

  // Issue #1207 (kent #2): the eviction loop in addFeedItem must use
  // querySelectorAll('.live-feed-item').length, NOT feed.children.length —
  // otherwise the placeholder div counts as a "child" and gets trimmed
  // (or items are under-evicted) once the feed is full. Fill the feed with
  // synthetic items, run the eviction guard, then strip items back to zero
  // and assert the placeholder survives.
  await test('#1207 eviction loop never trims the empty-state placeholder', async () => {
    await page.goto(`${BASE}/#/live`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#liveFeed .panel-content', { timeout: 10000 });
    // Drive the REAL production addFeedItem (exposed as window._liveAddFeedItem)
    // 30 times so the production eviction guard inside addFeedItem fires past
    // the cap of 25. If production reverts to feed.children.length, the
    // placeholder counts as a child and either under-evicts (26 items) or
    // gets trimmed itself — both observable failures below.
    const result = await page.evaluate(() => {
      if (typeof window._liveAddFeedItem !== 'function') {
        return { ok: false, reason: 'window._liveAddFeedItem not exposed (test seam missing)' };
      }
      const feed = document.querySelector('#liveFeed .panel-content');
      if (!feed) return { ok: false, reason: 'no .panel-content' };
      // Clean slate: remove any pre-existing items the page may have rendered.
      feed.querySelectorAll('.live-feed-item').forEach((el) => el.remove());
      // Re-add placeholder if a prior packet wiped it.
      if (!feed.querySelector('.live-feed-empty')) {
        const ph = document.createElement('div');
        ph.className = 'live-feed-empty';
        ph.setAttribute('aria-hidden', 'true');
        ph.textContent = 'Waiting for packets…';
        feed.appendChild(ph);
      }
      const placeholderBefore = !!feed.querySelector('.live-feed-empty');

      // Fire 30 distinct packets through PRODUCTION addFeedItem.
      // Unique hashes prevent dedup; minimal pkt shape mirrors what
      // renderPacketTree passes through.
      for (let i = 0; i < 30; i++) {
        const hash = 'evict-test-' + i.toString(16).padStart(8, '0');
        const pkt = {
          hash,
          _ts: Date.now() + i,
          route_type: 0,
          observation_count: 1,
          decoded: { header: { payloadTypeName: 'TXT_MSG' }, payload: { text: 'evict-' + i }, path: { hops: [] } },
        };
        window._liveAddFeedItem('💬', 'TXT_MSG', { text: 'evict-' + i }, [], '#888', pkt);
      }
      const itemsAfterEvict = feed.querySelectorAll('.live-feed-item').length;
      const placeholderAfterEvict = !!feed.querySelector('.live-feed-empty');
      const childrenAfterEvict = feed.children.length;
      return {
        ok: true,
        placeholderBefore,
        itemsAfterEvict,
        placeholderAfterEvict,
        childrenAfterEvict,
      };
    });
    assert(result.ok, `setup failed: ${result.reason || ''}`);
    assert(result.placeholderBefore, 'placeholder must be present before firing packets');
    // The production guard `while (feed.querySelectorAll('.live-feed-item').length > 25)`
    // MUST cap items at exactly 25. A buggy `feed.children.length` form caps at 25
    // total children (24 items + 1 placeholder) → itemsAfterEvict === 24 → fails here.
    assert(
      result.itemsAfterEvict === 25,
      `eviction guard must cap at 25 .live-feed-item (got ${result.itemsAfterEvict}). ` +
        `If 24: production is using feed.children.length (placeholder counted as child).`,
    );
    // And the placeholder must SURVIVE the eviction loop. A buggy form that
    // does removeChild on the last child would yank the placeholder once it's
    // appended last.
    assert(
      result.placeholderAfterEvict,
      'eviction must NOT remove .live-feed-empty placeholder',
    );
    // Total children == 25 items + 1 placeholder.
    assert(
      result.childrenAfterEvict === 26,
      `feed.children.length should be 26 (25 items + 1 placeholder), got ${result.childrenAfterEvict}`,
    );
  });

  // Issue #1207 (kent #3): CSS rule
  //   .live-feed .panel-content:has(.live-feed-item) .live-feed-empty { display: none }
  // must hide the placeholder when at least one item is present. Inject an
  // item and assert getComputedStyle(empty).display === 'none'.
  await test('#1207 :has() rule hides placeholder when items present', async () => {
    await page.goto(`${BASE}/#/live`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#liveFeed .panel-content', { timeout: 10000 });
    const result = await page.evaluate(() => {
      const feed = document.querySelector('#liveFeed .panel-content');
      if (!feed) return { ok: false, reason: 'no .panel-content' };
      // Strip any pre-existing items to isolate the test.
      feed.querySelectorAll('.live-feed-item').forEach((el) => el.remove());
      // Ensure placeholder exists.
      if (!feed.querySelector('.live-feed-empty')) {
        const ph = document.createElement('div');
        ph.className = 'live-feed-empty';
        ph.textContent = 'Waiting for packets…';
        feed.appendChild(ph);
      }
      const ph = feed.querySelector('.live-feed-empty');
      const displayBefore = getComputedStyle(ph).display;
      // Inject a real .live-feed-item child of .panel-content (sibling of ph).
      const item = document.createElement('div');
      item.className = 'live-feed-item';
      item.textContent = 'injected';
      feed.prepend(item);
      const displayAfter = getComputedStyle(ph).display;
      return { ok: true, displayBefore, displayAfter };
    });
    assert(result.ok, `setup failed: ${result.reason || ''}`);
    assert(
      result.displayBefore !== 'none',
      `placeholder must be visible with no items (got display=${result.displayBefore})`,
    );
    assert(
      result.displayAfter === 'none',
      `:has(.live-feed-item) rule must hide placeholder (got display=${result.displayAfter})`,
    );
  });

  // Issue #1207 (kent #4): rebuildFeedList() must re-add the empty-state
  // placeholder when it was previously removed. Without this, a sequence of
  // (live packets render → user navigates / state rebuilds → placeholder gone)
  // leaves the panel as orphan chrome. Drive the REAL production
  // rebuildFeedList (via window._liveRebuildFeedList) AFTER explicitly
  // removing the placeholder; assert it comes back.
  await test('#1207 rebuildFeedList re-adds placeholder when missing', async () => {
    await page.goto(`${BASE}/#/live`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#liveFeed .panel-content', { timeout: 10000 });
    const result = await page.evaluate(() => {
      if (typeof window._liveRebuildFeedList !== 'function') {
        return { ok: false, reason: 'window._liveRebuildFeedList not exposed (test seam missing)' };
      }
      const feed = document.querySelector('#liveFeed .panel-content');
      if (!feed) return { ok: false, reason: 'no .panel-content' };
      // Simulate: ingest wiped the placeholder out (e.g. innerHTML replace,
      // or a future code path that forgot to preserve it).
      feed.querySelectorAll('.live-feed-empty').forEach((el) => el.remove());
      feed.querySelectorAll('.live-feed-item').forEach((el) => el.remove());
      const placeholderBefore = !!feed.querySelector('.live-feed-empty');
      // Call production rebuild.
      window._liveRebuildFeedList();
      const placeholderAfter = feed.querySelector('.live-feed-empty');
      return {
        ok: true,
        placeholderBefore,
        placeholderPresent: !!placeholderAfter,
        placeholderText: placeholderAfter ? (placeholderAfter.textContent || '').trim() : '',
        ariaHidden: placeholderAfter ? placeholderAfter.getAttribute('aria-hidden') : null,
      };
    });
    assert(result.ok, `setup failed: ${result.reason || ''}`);
    assert(
      result.placeholderBefore === false,
      'precondition: placeholder must be removed before rebuildFeedList()',
    );
    assert(
      result.placeholderPresent,
      'rebuildFeedList MUST re-add .live-feed-empty placeholder when missing',
    );
    assert(
      /Waiting for packets/i.test(result.placeholderText),
      `re-added placeholder copy must match. Got: ${JSON.stringify(result.placeholderText)}`,
    );
    assert(
      result.ariaHidden === 'true',
      `re-added placeholder must have aria-hidden="true" (got ${JSON.stringify(result.ariaHidden)})`,
    );
  });

  // Test 11: Live page heat checkbox disabled by matrix/ghosts mode
  await test('Live heat disabled when ghosts mode active', async () => {
    await page.goto(`${BASE}/#/live`, { waitUntil: 'domcontentloaded' });
    // Wait for live init to complete (Leaflet tiles load after map creation + loadNodes)
    await page.waitForSelector('.leaflet-tile-loaded', { timeout: 15000 });
    await page.waitForSelector('#liveHeatToggle');
    // Enable matrix mode if not already
    const matrixEl = await page.$('#liveMatrixToggle');
    assert(matrixEl, 'no #liveMatrixToggle');
    await page.evaluate(() => {
      const mt = document.getElementById('liveMatrixToggle');
      if (mt && !mt.checked) mt.click();
    });
    await page.waitForFunction(() => {
      const heat = document.getElementById('liveHeatToggle');
      return heat && heat.disabled;
    });
    const heatDisabled = await page.$eval('#liveHeatToggle', el => el.disabled);
    assert(heatDisabled, 'Heat should be disabled when ghosts/matrix is on');
    // Turn off matrix
    await page.evaluate(() => {
      const mt = document.getElementById('liveMatrixToggle');
      if (mt && mt.checked) mt.click();
    });
    await page.waitForFunction(() => {
      const heat = document.getElementById('liveHeatToggle');
      return heat && !heat.disabled;
    });
    const heatEnabled = await page.$eval('#liveHeatToggle', el => !el.disabled);
    assert(heatEnabled, 'Heat should be re-enabled when ghosts/matrix is off');
  });

  // Test 12: Live page heat checkbox persists across reload (reuses live page)
  await test('Live heat checkbox persists in localStorage', async () => {
    await page.waitForSelector('#liveHeatToggle');
    // Clear state and set to 'false' so we can verify persistence after reload
    await page.evaluate(() => localStorage.setItem('meshcore-live-heatmap', 'false'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    // Wait for async init to read localStorage and uncheck the toggle
    await page.waitForFunction(() => {
      const el = document.getElementById('liveHeatToggle');
      return el && !el.checked;
    }, { timeout: 10000 });
    const afterReload = await page.$eval('#liveHeatToggle', el => el.checked);
    assert(!afterReload, 'Live heat checkbox should stay unchecked after reload');
    // Set to 'true' and verify that also persists
    await page.evaluate(() => localStorage.setItem('meshcore-live-heatmap', 'true'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => {
      const el = document.getElementById('liveHeatToggle');
      return el && el.checked;
    }, { timeout: 10000 });
    const afterReload2 = await page.$eval('#liveHeatToggle', el => el.checked);
    assert(afterReload2, 'Live heat checkbox should stay checked after reload');
    // Clean up
    await page.evaluate(() => localStorage.removeItem('meshcore-live-heatmap'));
  });

  // --- Group: No navigation needed (tests 14, 15) ---

  // Test 14: Live heatmap opacity stored in localStorage
  await test('Live heatmap opacity persists in localStorage', async () => {
    // #1906: this read its own localStorage value back. The Live heat layer
    // has to be drawn with the saved opacity after a reload.
    const heat = await page.evaluate(() => localStorage.getItem('meshcore-live-heatmap'));
    await page.evaluate(() => { localStorage.setItem('meshcore-live-heatmap-opacity', '0.6'); localStorage.setItem('meshcore-live-heatmap', 'true'); });
    try {
      await page.goto(BASE + '/#/live');
      await page.reload({ waitUntil: 'load' });
      await waitLiveReady(page);
      const opacity = () => page.evaluate(() => { const l = window._meshcoreLiveHeatLayer; return l && l._canvas ? l._canvas.style.opacity : null; });
      await until(page, () => { const l = window._meshcoreLiveHeatLayer; return !!(l && l._canvas && l._canvas.style.opacity); });
      assert(await opacity() === '0.6', `the Live heat layer should have the saved opacity 0.6 but has "${await opacity()}"`);
    } finally {
      await page.evaluate((h) => { localStorage.removeItem('meshcore-live-heatmap-opacity'); if (h === null) localStorage.removeItem('meshcore-live-heatmap'); else localStorage.setItem('meshcore-live-heatmap', h); }, heat);
    }
  });

  // Test 15: Customizer has separate Map and Live opacity sliders
  await test('Customizer has separate map and live opacity sliders', async () => {
    // Verify by checking JS source \u2014 avoids heavy page reloads that crash ARM chromium
    const custJs = await page.evaluate(async () => {
      const res = await fetch('/customize.js?_=' + Date.now());
      return res.text();
    });
    assert(custJs.includes('custHeatOpacity'), 'customize.js should have map opacity slider (custHeatOpacity)');
    assert(custJs.includes('custLiveHeatOpacity'), 'customize.js should have live opacity slider (custLiveHeatOpacity)');
    assert(custJs.includes('meshcore-heatmap-opacity'), 'customize.js should use meshcore-heatmap-opacity key');
    assert(custJs.includes('meshcore-live-heatmap-opacity'), 'customize.js should use meshcore-live-heatmap-opacity key');
    // Verify labels are distinct
    assert(custJs.includes('Nodes Map') || custJs.includes('nodes map') || custJs.includes('\ud83d\uddfa'), 'Map slider should have map-related label');
    assert(custJs.includes('Live Map') || custJs.includes('live map') || custJs.includes('\ud83d\udce1'), 'Live slider should have live-related label');
  });

  // --- Group: Channels page ---

  await test('Channels page loads with channel list', async () => {
    await page.goto(`${BASE}/#/channels`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#chList', { timeout: 8000 });
    // Channels are fetched async — wait for items to render
    await page.waitForFunction(() => {
      const list = document.getElementById('chList');
      return list && list.querySelectorAll('.ch-item').length > 0;
    }, { timeout: 15000 });
    const items = await page.$$('#chList .ch-item');
    assert(items.length > 0, `Expected >=1 channel items, got ${items.length}`);
    // Verify channel items have names
    const names = await page.$$eval('#chList .ch-item-name', els => els.map(e => e.textContent.trim()));
    assert(names.length > 0, 'Channel items should have names');
    assert(names[0].length > 0, 'First channel name should not be empty');
  });

  await test('Channels clicking channel shows messages', async () => {
    await page.waitForFunction(() => {
      const list = document.getElementById('chList');
      return list && list.querySelectorAll('.ch-item').length > 0;
    }, { timeout: 10000 });
    const firstItem = await page.$('#chList .ch-item');
    assert(firstItem, 'No channel items to click');
    await firstItem.click();
    await page.waitForFunction(() => {
      const msgs = document.getElementById('chMessages');
      return msgs && msgs.children.length > 0;
    }, { timeout: 10000 });
    const msgCount = await page.$$eval('#chMessages > *', els => els.length);
    assert(msgCount > 0, `Expected messages after clicking channel, got ${msgCount}`);
    // Verify header updated with channel name
    const header = await page.$eval('#chHeader', el => el.textContent.trim());
    assert(header.length > 0, 'Channel header should show channel name');
  });

  // --- Group: Traces page ---

  await test('Traces page loads with search input', async () => {
    await page.goto(`${BASE}/#/traces`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#traceHashInput', { timeout: 8000 });
    const input = await page.$('#traceHashInput');
    assert(input, 'Trace hash input not found');
    const btn = await page.$('#traceBtn');
    assert(btn, 'Trace button not found');
  });

  await test('Traces search returns results for valid hash', async () => {
    // First get a real packet hash from the packets API
    const hash = await page.evaluate(async () => {
      const res = await fetch('/api/packets?limit=1');
      const data = await res.json();
      if (data.packets && data.packets.length > 0) return data.packets[0].hash;
      if (Array.isArray(data) && data.length > 0) return data[0].hash;
      return null;
    });
    assert(hash, 'no packet in the fixture');
    await page.fill('#traceHashInput', hash);
    await page.click('#traceBtn');
    await page.waitForFunction(() => {
      const r = document.getElementById('traceResults');
      return r && r.textContent.trim().length > 10;
    }, { timeout: 10000 });
    const content = await page.$eval('#traceResults', el => el.textContent.trim());
    assert(content.length > 10, 'Trace results should have content');
  });

  // --- Group: Observers page ---

  await test('Observers page loads with table', async () => {
    await page.goto(`${BASE}/#/observers`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#obsTable', { timeout: 8000 });
    const table = await page.$('#obsTable');
    assert(table, 'Observers table not found');
    // Check for summary stats
    const summary = await page.$('.obs-summary');
    assert(summary, 'Observer summary stats not found');
    // Verify table has rows
    const rows = await page.$$('#obsTable tbody tr');
    assert(rows.length > 0, `Expected >=1 observer rows, got ${rows.length}`);
  });

  await test('Observers table shows health indicators', async () => {
    const dots = await page.$$('#obsTable .health-dot');
    assert(dots.length > 0, 'Observer rows should have health status dots');
    // Verify at least one row has an observer name
    const firstCell = await page.$eval('#obsTable tbody tr td', el => el.textContent.trim());
    assert(firstCell.length > 0, 'Observer name cell should not be empty');
  });

  // --- Group: Perf page ---

  await test('Perf page loads with metrics', async () => {
    await page.goto(`${BASE}/#/perf`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#perfContent', { timeout: 8000 });
    // Wait for perf cards to render (fetches /api/perf and /api/health)
    await page.waitForFunction(() => {
      const c = document.getElementById('perfContent');
      return c && (c.querySelector('.perf-card') || c.querySelector('.perf-table') || c.textContent.trim().length > 20);
    }, { timeout: 10000 });
    const content = await page.$eval('#perfContent', el => el.textContent.trim());
    assert(content.length > 10, 'Perf page should show metrics content');
  });

  await test('Perf page has refresh button', async () => {
    const refreshBtn = await page.$('#perfRefresh');
    assert(refreshBtn, 'Perf refresh button not found');
    // Click refresh and verify content updates (no errors)
    await refreshBtn.click();
    await page.waitForFunction(() => {
      const c = document.getElementById('perfContent');
      return c && c.textContent.trim().length > 10;
    }, { timeout: 8000 });
    const content = await page.$eval('#perfContent', el => el.textContent.trim());
    assert(content.length > 10, 'Perf content should still be present after refresh');
  });



  // Test: Go perf page shows Go Runtime section (goroutines, GC)
  // NOTE: This test requires GO_BASE_URL pointing to Go staging (port 82)
  if (GO_BASE) {
    await test('Go perf page shows Go Runtime metrics', async () => {
      await page.goto(`${GO_BASE}/#/perf`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#perfContent', { timeout: 8000 });
      await page.waitForFunction(() => {
        const c = document.getElementById('perfContent');
        return c && c.textContent.trim().length > 20;
      }, { timeout: 10000 });
      const perfText = await page.$eval('#perfContent', el => el.textContent);
      assert(perfText.includes('Go Runtime'), 'Go perf page should show "Go Runtime" section');
      assert(perfText.includes('Goroutines') || perfText.includes('goroutines'),
        'Go perf page should show Goroutines metric');
      assert(perfText.includes('GC') || perfText.includes('Heap'),
        'Go perf page should show GC or Heap metrics');
      // Should NOT show Event Loop on Go server
      const hasEventLoop = perfText.includes('Event Loop');
      assert(!hasEventLoop, 'Go perf page should NOT show Event Loop section');
    });
  } else {
    console.log('  ⏭️  Go perf test skipped (set GO_BASE_URL for Go staging, e.g. port 82)');
  }

  // --- Group: Audio Lab page ---

  await test('Audio Lab page loads with controls', async () => {
    await page.goto(`${BASE}/#/audio-lab`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#alabSidebar', { timeout: 8000 });
    // Verify core controls exist
    const playBtn = await page.$('#alabPlay');
    assert(playBtn, 'Audio Lab play button not found');
    const voiceSelect = await page.$('#alabVoice');
    assert(voiceSelect, 'Audio Lab voice selector not found');
    const bpmSlider = await page.$('#alabBPM');
    assert(bpmSlider, 'Audio Lab BPM slider not found');
    const volSlider = await page.$('#alabVol');
    assert(volSlider, 'Audio Lab volume slider not found');
  });

  await test('Audio Lab sidebar lists packets', async () => {
    // Wait for packets to load from API
    await page.waitForFunction(() => {
      const sidebar = document.getElementById('alabSidebar');
      return sidebar && sidebar.querySelectorAll('.alab-pkt').length > 0;
    }, { timeout: 10000 });
    const packets = await page.$$('#alabSidebar .alab-pkt');
    assert(packets.length > 0, `Expected packets in sidebar, got ${packets.length}`);
    // Verify type headers exist
    const typeHeaders = await page.$$('#alabSidebar .alab-type-hdr');
    assert(typeHeaders.length > 0, 'Should have packet type headers');
  });

  await test('Audio Lab clicking packet shows detail', async () => {
    const firstPkt = await page.$('#alabSidebar .alab-pkt');
    assert(firstPkt, 'No packets to click');
    await firstPkt.click();
    await page.waitForFunction(() => {
      const detail = document.getElementById('alabDetail');
      return detail && detail.textContent.trim().length > 10;
    }, { timeout: 5000 });
    const detail = await page.$eval('#alabDetail', el => el.textContent.trim());
    assert(detail.length > 10, 'Packet detail should show content after click');
    // Verify hex dump is present
    const hexDump = await page.$('#alabHex');
    assert(hexDump, 'Hex dump should be visible after selecting a packet');
  });

  // --- Group: Customizer v2 E2E tests ---

  await test('Customizer v2: setOverride persists and applies CSS', async () => {
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('nav, .navbar, .nav, [class*="nav"]');
    // Force light mode — CI headless browsers may default to dark mode,
    // and in dark mode themeDark.accent overwrites theme.accent in applyCSS
    await page.evaluate(() => {
      localStorage.setItem('meshcore-theme', 'light');
      document.documentElement.setAttribute('data-theme', 'light');
    });
    // Clear any existing overrides
    await page.evaluate(() => localStorage.removeItem('cs-theme-overrides'));
    // Wait for init() to complete (server config fetch + full pipeline) before
    // setting override, so _runPipeline from init doesn't overwrite our value.
    await page.waitForFunction(() => {
      return window._customizerV2 && window._customizerV2.initDone;
    }, { timeout: 5000 });
    // Set an override via the API
    const result = await page.evaluate(() => {
      window._customizerV2.setOverride('theme', 'accent', '#ff0000');
      // Wait for debounce (300ms) + buffer
      return new Promise(resolve => setTimeout(() => {
        const stored = JSON.parse(localStorage.getItem('cs-theme-overrides') || '{}');
        const cssVal = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
        resolve({ stored, cssVal });
      }, 500));
    });
    assert(result.stored.theme && result.stored.theme.accent === '#ff0000',
      'Override not persisted to localStorage');
    assert(result.cssVal === '#ff0000',
      `CSS variable --accent expected #ff0000 but got "${result.cssVal}"`);
    // Cleanup
    await page.evaluate(() => localStorage.removeItem('cs-theme-overrides'));
  });

  await test('Customizer v2: clearOverride resets to server default', async () => {
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('nav, .navbar, .nav, [class*="nav"]');
    // Force light mode for consistent CSS testing
    await page.evaluate(() => {
      localStorage.setItem('meshcore-theme', 'light');
      document.documentElement.setAttribute('data-theme', 'light');
    });
    // Wait for init() to complete so _serverDefaults is populated
    await page.waitForFunction(() => {
      return window._customizerV2 && window._customizerV2.initDone;
    }, { timeout: 5000 });
    const result = await page.evaluate(() => {
      // Set the server default accent
      window._customizerV2.setOverride('theme', 'accent', '#ff0000');
      return new Promise(resolve => setTimeout(() => {
        window._customizerV2.clearOverride('theme', 'accent');
        const stored = JSON.parse(localStorage.getItem('cs-theme-overrides') || '{}');
        const hasAccent = stored.theme && stored.theme.hasOwnProperty('accent');
        resolve({ hasAccent });
      }, 500));
    });
    assert(!result.hasAccent, 'accent should be removed from overrides after clearOverride');
    await page.evaluate(() => localStorage.removeItem('cs-theme-overrides'));
  });

  await test('Customizer v2: full reset clears all overrides', async () => {
    // #1906: the test removed the overrides itself. The page's own reset does it here.
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!window._customizerV2);
    const accent = () => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim());
    const own = await accent();
    await page.evaluate(() => localStorage.setItem('cs-theme-overrides', JSON.stringify({ theme: { accent: '#ff0000' }, themeDark: { accent: '#ff0000' }, nodeColors: { repeater: '#00ff00' } })));
    await page.reload({ waitUntil: 'load' });
    await until(page, () => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() === '#ff0000');
    assert(await accent() === '#ff0000', 'the override is not on the page before the reset');
    await page.click('#customizeToggle, button[title*="ustom" i], [class*="customize"]');
    await page.click('.cust-tab[data-tab="export"]', { timeout: 5000 });
    page.once('dialog', (d) => d.accept());
    await page.click('#cv2ResetAll');
    await until(page, () => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() !== '#ff0000');
    const stored = await page.evaluate(() => localStorage.getItem('cs-theme-overrides'));
    assert(stored === null, 'overrides left after the full reset: ' + stored);
    assert(await accent() === own, `accent after the reset is ${await accent()}, not the site's ${own}`);
  });

  await test('Customizer v2: export produces valid JSON', async () => {
    // #1906: this parsed what it had serialised itself. It downloads the file now.
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => localStorage.setItem('cs-theme-overrides', JSON.stringify({ theme: { accent: '#123456' } })));
    try {
      await page.reload({ waitUntil: 'load' });
      await page.click('#customizeToggle, button[title*="ustom" i], [class*="customize"]');
      await page.click('.cust-tab[data-tab="export"]', { timeout: 5000 });
      const [download] = await Promise.all([page.waitForEvent('download', { timeout: 10000 }), page.click('#cv2Download')]);
      const file = JSON.parse(require('fs').readFileSync(await download.path(), 'utf8'));
      assert(file.theme && file.theme.accent === '#123456', 'the exported file must hold the stored override: ' + JSON.stringify(file));
    } finally {
      await page.evaluate(() => localStorage.removeItem('cs-theme-overrides'));
    }
  });

  await test('Customizer v2: import applies overrides', async () => {
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('nav, .navbar, .nav, [class*="nav"]');
    const result = await page.evaluate(() => {
      if (!window._customizerV2) return { error: 'customizerV2 not loaded' };
      localStorage.removeItem('cs-theme-overrides');
      const importData = { theme: { accent: '#abcdef' }, nodeColors: { repeater: '#112233' } };
      const validation = window._customizerV2.validateShape(importData);
      if (!validation.valid) return { error: 'Validation failed: ' + validation.errors.join(', ') };
      window._customizerV2.writeOverrides(importData);
      const stored = window._customizerV2.readOverrides();
      return { accent: stored.theme && stored.theme.accent, repeater: stored.nodeColors && stored.nodeColors.repeater };
    });
    assert(!result.error, result.error || '');
    assert(result.accent === '#abcdef', 'Imported accent should be #abcdef');
    assert(result.repeater === '#112233', 'Imported repeater should be #112233');
    await page.evaluate(() => localStorage.removeItem('cs-theme-overrides'));
  });

  await test('Customizer v2: migration from legacy keys', async () => {
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('nav, .navbar, .nav, [class*="nav"]');
    const result = await page.evaluate(() => {
      if (!window._customizerV2) return { error: 'customizerV2 not loaded' };
      // Clear new key so migration can run
      localStorage.removeItem('cs-theme-overrides');
      // Set legacy keys
      localStorage.setItem('meshcore-user-theme', JSON.stringify({ theme: { accent: '#aabb01' }, branding: { siteName: 'LegacyName' } }));
      localStorage.setItem('meshcore-timestamp-mode', 'absolute');
      localStorage.setItem('meshcore-heatmap-opacity', '0.5');
      // Run migration
      const migrated = window._customizerV2.migrateOldKeys();
      const stored = window._customizerV2.readOverrides();
      const legacyGone = localStorage.getItem('meshcore-user-theme') === null &&
                         localStorage.getItem('meshcore-timestamp-mode') === null &&
                         localStorage.getItem('meshcore-heatmap-opacity') === null;
      return {
        migrated: !!migrated,
        accent: stored.theme && stored.theme.accent,
        siteName: stored.branding && stored.branding.siteName,
        tsMode: stored.timestamps && stored.timestamps.defaultMode,
        opacity: stored.heatmapOpacity,
        legacyGone
      };
    });
    assert(!result.error, result.error || '');
    assert(result.migrated, 'migrateOldKeys should return non-null');
    assert(result.accent === '#aabb01', 'Theme accent should be migrated');
    assert(result.siteName === 'LegacyName', 'Branding should be migrated');
    assert(result.tsMode === 'absolute', 'Timestamp mode should be migrated');
    assert(result.opacity === 0.5, 'Heatmap opacity should be migrated');
    assert(result.legacyGone, 'Legacy keys should be removed after migration');
    await page.evaluate(() => localStorage.removeItem('cs-theme-overrides'));
  });

  await test('Customizer v2: browser-local banner visible', async () => {
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('nav, .navbar, .nav, [class*="nav"]');
    // Open customizer
    const toggleSel = '#customizeToggle, button[title*="ustom" i], [class*="customize"]';
    const btn = await page.$(toggleSel);
    assert(btn, 'Customizer toggle not found');
    await btn.click();
    await page.waitForSelector('.cv2-local-banner', { timeout: 5000 });
    const bannerText = await page.$eval('.cv2-local-banner', el => el.textContent);
    assert(bannerText.includes('browser only'), `Banner should mention "browser only" but got "${bannerText}"`);
  });

  await test('Customizer v2: auto-save status indicator', async () => {
    // Panel should already be open from previous test
    const statusEl = await page.$('#cv2-save-status');
    assert(statusEl, 'Save status element not found');
    const statusText = await page.$eval('#cv2-save-status', el => el.textContent);
    assert(statusText.includes('saved') || statusText.includes('Saving'),
      `Status should show save state but got "${statusText}"`);
  });

  await test('Customizer v2: override indicator appears and disappears', async () => {
    // Set override BEFORE page load so _renderTheme sees it during init
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => {
      // Force light mode so theme tab renders 'theme' section (not 'themeDark')
      localStorage.setItem('meshcore-theme', 'light');
      localStorage.setItem('cs-theme-overrides', JSON.stringify({ theme: { accent: '#ff0000' } }));
    });
    // Reload so customizer v2 initializes with the override in place
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('nav, .navbar, .nav, [class*="nav"]');
    // Ensure light mode is active (CI headless may default to dark)
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    const result = await page.evaluate(() => {
      if (!window._customizerV2) return { error: 'customizerV2 not loaded' };
      return { ok: true };
    });
    assert(!result.error, result.error || '');
    // Open customizer and check for override dot
    const toggleSel = '#customizeToggle, button[title*="ustom" i], [class*="customize"]';
    const btn = await page.$(toggleSel);
    assert(btn, 'Customizer toggle not found');
    await btn.click();
    await page.waitForSelector('.cust-overlay', { timeout: 5000 });
    // Click theme tab
    const themeTab = await page.$('.cust-tab[data-tab="theme"]');
    if (themeTab) await themeTab.click();
    await page.waitForTimeout(200);
    // Check for override dot
    const dots = await page.$$('.cv2-override-dot');
    assert(dots.length > 0, 'Override dot should be visible when overrides exist');
    // Clear overrides and reload to verify dots disappear
    await page.evaluate(() => localStorage.removeItem('cs-theme-overrides'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('nav, .navbar, .nav, [class*="nav"]');
    const btn2 = await page.$(toggleSel);
    if (btn2) await btn2.click();
    await page.waitForSelector('.cust-overlay', { timeout: 5000 });
    const themeTab2 = await page.$('.cust-tab[data-tab="theme"]');
    if (themeTab2) await themeTab2.click();
    await page.waitForTimeout(200);
    const dotsAfter = await page.$$('.cv2-override-dot');
    assert(dotsAfter.length === 0, 'Override dots should disappear after clearing overrides');
  });

  await test('Customizer v2: presets apply through standard pipeline', async () => {
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('nav, .navbar, .nav, [class*="nav"]');
    await page.evaluate(() => localStorage.removeItem('cs-theme-overrides'));
    const toggleSel = '#customizeToggle, button[title*="ustom" i], [class*="customize"]';
    const btn = await page.$(toggleSel);
    assert(btn, 'Customizer toggle not found');
    await btn.click();
    await page.waitForSelector('.cust-overlay', { timeout: 5000 });
    // Click theme tab
    const themeTab = await page.$('.cust-tab[data-tab="theme"]');
    if (themeTab) await themeTab.click();
    await page.waitForTimeout(200);
    // Click ocean preset
    const oceanBtn = await page.$('.cust-preset-btn[data-preset="ocean"]');
    assert(oceanBtn, 'Ocean preset button not found');
    await oceanBtn.click();
    await until(page, () => !!JSON.parse(localStorage.getItem('cs-theme-overrides') || '{}').theme &&
      ['#0077b6', '#48cae4'].includes(getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()));
    const result = await page.evaluate(() => {
      const stored = JSON.parse(localStorage.getItem('cs-theme-overrides') || '{}');
      const cssAccent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
      return { hasTheme: !!stored.theme, cssAccent };
    });
    assert(result.hasTheme, 'Preset should write theme to localStorage');
    // #1906: --accent always has a value. It has to be Ocean's, light or dark.
    assert(['#0077b6', '#48cae4'].includes(result.cssAccent), 'the accent should be the Ocean one after the preset, got ' + result.cssAccent);
    await page.evaluate(() => localStorage.removeItem('cs-theme-overrides'));
  });

  await test('Customizer v2: page load applies overrides from localStorage', async () => {
    // Set overrides BEFORE navigating
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => {
      localStorage.setItem('cs-theme-overrides', JSON.stringify({ theme: { accent: '#ee1122' } }));
    });
    // Reload to trigger init with overrides
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('nav, .navbar, .nav, [class*="nav"]');
    await page.waitForTimeout(500); // allow pipeline to run
    const cssAccent = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()
    );
    assert(cssAccent === '#ee1122', `Page load should apply override accent #ee1122 but got "${cssAccent}"`);
    await page.evaluate(() => localStorage.removeItem('cs-theme-overrides'));
  });

  await test('Customizer v2: typing in text field does not collapse focus (re-render guard)', async () => {
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('nav, .navbar, .nav, [class*="nav"]');
    await page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone, { timeout: 5000 });
    const toggleSel = '#customizeToggle, button[title*="ustom" i], [class*="customize"]';
    const btn = await page.$(toggleSel);
    assert(btn, 'Customizer toggle not found');
    // #1033 E: the guard is for the Branding text fields (the first text
    // input it finds), an admin tab now.
    await unlockSiteAdmin(page);
    await btn.click();
    await page.waitForSelector('.cust-overlay', { timeout: 5000 });
    const result = await page.evaluate(() => {
      const input = document.querySelector('.cust-overlay input[type="text"][data-cv2-field]');
      if (!input) return { skipped: true };
      input.focus();
      input.value = 'test';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const inputRef = input;
      return new Promise(resolve => {
        setTimeout(() => {
          const panel = document.querySelector('.cust-overlay');
          resolve({
            inputConnected: inputRef.isConnected,
            focusInPanel: panel ? panel.contains(document.activeElement) : false,
          });
        }, 500);
      });
    });
    assert(!result.skipped, 'no text field in the customizer panel');
    assert(result.inputConnected, 'Input element should remain connected to DOM after debounce fires');
    assert(result.focusInPanel, 'Focus should remain inside panel after debounce — re-render must not run while typing');
    await page.evaluate(() => localStorage.removeItem('cs-theme-overrides'));
  });


  await test('Show Neighbors populates neighborPubkeys from affinity API', async () => {
    const testPubkey = 'aabbccdd11223344556677889900aabbccddeeff00112233445566778899001122';
    const neighborPubkey1 = '1111111111111111111111111111111111111111111111111111111111111111';
    const neighborPubkey2 = '2222222222222222222222222222222222222222222222222222222222222222';

    await page.route(`**/api/nodes/${testPubkey}/neighbors*`, route => {
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          node: testPubkey,
          neighbors: [
            { pubkey: neighborPubkey1, prefix: '11', name: 'Neighbor-1', role: 'repeater', count: 50, score: 0.9, ambiguous: false },
            { pubkey: neighborPubkey2, prefix: '22', name: 'Neighbor-2', role: 'companion', count: 20, score: 0.7, ambiguous: false }
          ],
          total_observations: 70
        })
      });
    });

    await page.goto(`${BASE}/#/map`, { waitUntil: 'domcontentloaded' });
    await until(page, () => typeof window._mapSelectRefNode === 'function' && !!document.querySelector('#leaflet-map[data-loaded="true"]'));

    const result = await page.evaluate(async (args) => {
      if (typeof window._mapSelectRefNode !== 'function') return { error: 'no _mapSelectRefNode' };
      await window._mapSelectRefNode(args.pk, 'TestNode');
      return { neighbors: window._mapGetNeighborPubkeys() };
    }, { pk: testPubkey });

    assert(!result.error, result.error || '');
    assert(result.neighbors.includes(neighborPubkey1), 'Should contain neighbor1');
    assert(result.neighbors.includes(neighborPubkey2), 'Should contain neighbor2');
    assert(result.neighbors.length === 2, `Expected 2 neighbors, got ${result.neighbors.length}`);
    await page.unroute(`**/api/nodes/${testPubkey}/neighbors*`);
  });

  await test('Show Neighbors resolves correct node on hash collision via affinity API', async () => {
    const nodeA = 'c0dedad4208acb6cbe44b848943fc6d3c5d43cf38a21e48b43826a70862980e4';
    const nodeB = 'c0f1a2b3000000000000000000000000000000000000000000000000000000ff';
    const neighborR1 = 'r1aaaaaa000000000000000000000000000000000000000000000000000000aa';
    const neighborR2 = 'r2bbbbbb000000000000000000000000000000000000000000000000000000bb';
    const neighborR4 = 'r4dddddd000000000000000000000000000000000000000000000000000000dd';

    await page.route(`**/api/nodes/${nodeA}/neighbors*`, route => {
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          node: nodeA,
          neighbors: [
            { pubkey: neighborR1, prefix: 'R1', name: 'Repeater-R1', role: 'repeater', count: 100, score: 0.95, ambiguous: false },
            { pubkey: neighborR2, prefix: 'R2', name: 'Repeater-R2', role: 'repeater', count: 80, score: 0.85, ambiguous: false }
          ],
          total_observations: 180
        })
      });
    });

    await page.route(`**/api/nodes/${nodeB}/neighbors*`, route => {
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          node: nodeB,
          neighbors: [
            { pubkey: neighborR4, prefix: 'R4', name: 'Repeater-R4', role: 'repeater', count: 60, score: 0.75, ambiguous: false }
          ],
          total_observations: 60
        })
      });
    });

    await page.goto(`${BASE}/#/map`, { waitUntil: 'domcontentloaded' });
    await until(page, () => typeof window._mapSelectRefNode === 'function' && !!document.querySelector('#leaflet-map[data-loaded="true"]'));

    // Select Node A — should get R1, R2 but NOT R4
    const resultA = await page.evaluate(async (pk) => {
      await window._mapSelectRefNode(pk, 'NodeA');
      return window._mapGetNeighborPubkeys();
    }, nodeA);
    assert(resultA.includes(neighborR1), 'Node A should have R1');
    assert(resultA.includes(neighborR2), 'Node A should have R2');
    assert(!resultA.includes(neighborR4), 'Node A should NOT have R4');

    // Select Node B — should get R4 but NOT R1, R2
    const resultB = await page.evaluate(async (pk) => {
      await window._mapSelectRefNode(pk, 'NodeB');
      return window._mapGetNeighborPubkeys();
    }, nodeB);
    assert(resultB.includes(neighborR4), 'Node B should have R4');
    assert(!resultB.includes(neighborR1), 'Node B should NOT have R1');
    assert(!resultB.includes(neighborR2), 'Node B should NOT have R2');

    await page.unroute(`**/api/nodes/${nodeA}/neighbors*`);
    await page.unroute(`**/api/nodes/${nodeB}/neighbors*`);
  });

  await test('Show Neighbors falls back to path walking when affinity API returns empty', async () => {
    const testPubkey = 'fallbacktest0000000000000000000000000000000000000000000000000000';
    const hopBefore = 'aaaa000000000000000000000000000000000000000000000000000000000000';
    const hopAfter = 'bbbb000000000000000000000000000000000000000000000000000000000000';

    await page.route(`**/api/nodes/${testPubkey}/neighbors*`, route => {
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ node: testPubkey, neighbors: [], total_observations: 0 })
      });
    });

    await page.route(`**/api/nodes/${testPubkey}/paths*`, route => {
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          paths: [{
            hops: [
              { pubkey: hopBefore, name: 'HopBefore' },
              { pubkey: testPubkey, name: 'Self' },
              { pubkey: hopAfter, name: 'HopAfter' }
            ]
          }]
        })
      });
    });

    await page.goto(`${BASE}/#/map`, { waitUntil: 'domcontentloaded' });
    await until(page, () => typeof window._mapSelectRefNode === 'function' && !!document.querySelector('#leaflet-map[data-loaded="true"]'));

    const result = await page.evaluate(async (pk) => {
      if (typeof window._mapSelectRefNode !== 'function') return { error: 'no-function' };
      await window._mapSelectRefNode(pk, 'FallbackNode');
      return { neighbors: window._mapGetNeighborPubkeys() };
    }, testPubkey);

    assert(!result.error, result.error || '');
    assert(result.neighbors.includes(hopBefore), 'Fallback should find hopBefore');
    assert(result.neighbors.includes(hopAfter), 'Fallback should find hopAfter');
    assert(result.neighbors.length === 2, `Expected 2 fallback neighbors, got ${result.neighbors.length}`);
    await page.unroute(`**/api/nodes/${testPubkey}/neighbors*`);
    await page.unroute(`**/api/nodes/${testPubkey}/paths*`);
  });
  // ─── Neighbor section tests ───────────────────────────────────────────────

  await test('Node detail: neighbors section exists with correct columns', async () => {
    // Full-screen node view (with #node-neighbors) is mobile-only since #676 fix.
    await page.setViewportSize({ width: 390, height: 844 });
    // One node with neighbors and one without: the first of the list has none,
    // so the table's columns were never checked.
    const nbrs = await nodesByNeighbors();
    for (const [pubkey, wantTable] of [[nbrs.some, true], [nbrs.none, false]]) {
      await page.goto(BASE + '/#/nodes');
      await page.waitForSelector('#nodesBody tr[data-key]', { timeout: 10000 });
      // Use evaluate to change hash (reliable same-document navigation)
      await page.evaluate((pk) => { location.hash = '#/nodes/' + pk; }, pubkey);
      // Wait for the full-node view to render (async API fetch populates body)
      await page.waitForSelector('.node-fullscreen', { timeout: 10000 });
      await page.waitForSelector('#node-neighbors', { timeout: 25000 });
      // Check the section exists
      const header = await page.$eval('#fullNeighborsHeader', el => el.textContent);
      assert(header.startsWith('Neighbors'), 'Header should start with "Neighbors", got: ' + header);
      // Wait for content to load (either table or empty state)
      await page.waitForFunction(() => {
        const el = document.getElementById('fullNeighborsContent');
        return el && !el.innerHTML.includes('spinner');
      }, { timeout: 10000 });
      const hasTable = await page.$('#fullNeighborsContent .data-table');
      assert(!!hasTable === wantTable, `node ${pubkey.slice(0, 8)}: ${wantTable ? 'the API has neighbors but there is no table' : 'a table without neighbors'}`);
      if (wantTable) {
        // Check columns
        const headers = await page.$$eval('#fullNeighborsContent thead th', ths => ths.map(t => t.textContent.trim().replace(/\s*[▲▼]\s*$/, '')));
        assert(headers.includes('Neighbor'), 'Should have Neighbor column');
        assert(headers.includes('Role'), 'Should have Role column');
        assert(headers.includes('Score'), 'Should have Score column');
        assert(headers.includes('Obs'), 'Should have Obs column');
        assert(headers.includes('Last Seen'), 'Should have Last Seen column');
        assert(headers.includes('Conf'), 'Should have Conf column');
        assert(await page.locator('#fullNeighborsContent .data-table tbody tr').count() >= 1, 'the table has no rows');
      } else {
        // Empty state
        const text = await page.$eval('#fullNeighborsContent', el => el.textContent);
        assert(text.includes('No neighbor data'), 'Should show the empty state, got: ' + text.trim().slice(0, 120));
      }
    }
    await page.setViewportSize({ width: 1280, height: 800 });
  });


  // ─── End neighbor section tests ───────────────────────────────────────────

  // ─── Affinity debug tests (the map overlay is removed, #1886) ─────────────

  await test('Map: the affinity debug checkbox is gone (#1886)', async () => {
    await page.goto(BASE + '/#/map');
    await page.waitForSelector('#mapControls', { timeout: 5000 });
    const left = await page.evaluate(() => ['mcAffinityDebug', 'mcAffinityDebugLabel'].filter((id) => document.getElementById(id)));
    assert(left.length === 0, 'the removed affinity debug overlay left ' + left.join(', ') + ' in Map Controls');
  });

  await test('Map: the affinity debug key shows no overlay toggle and asks nothing of /api/debug/affinity (#1886)', async () => {
    // #1886: the hidden overlay is removed; its ideas moved to Important
    // Links. The key still shows the node page's debug card (below).
    const crashes = [];
    const asked = [];
    const onError = (e) => crashes.push(String(e.message));
    const onRequest = (r) => { if (new URL(r.url()).pathname === '/api/debug/affinity') asked.push(r.url()); };
    page.on('pageerror', onError);
    page.on('request', onRequest);
    try {
      await page.goto(BASE + '/#/map');
      await page.waitForSelector('#mapControls', { timeout: 5000 });
      await page.evaluate(() => localStorage.setItem('meshcore-affinity-debug', 'true'));
      await page.reload();
      await page.waitForSelector('#mapControls', { timeout: 5000 });
      await until(page, () => document.getElementById('leaflet-map')?.getAttribute('data-loaded') === 'true');
      const left = await page.evaluate(() => ['mcAffinityDebug', 'mcAffinityDebugLabel'].filter((id) => document.getElementById(id)));
      assert(left.length === 0, 'with the key set the map still has ' + left.join(', '));
      const text = await page.$eval('#mapControls', (el) => el.textContent);
      assert(!/Affinity Debug/i.test(text), 'Map Controls still offer "Affinity Debug"');
      await page.waitForTimeout(200);   // a late request or error
      assert(asked.length === 0, 'the map asked /api/debug/affinity: ' + asked.join(', '));
      assert(crashes.length === 0, 'page errors: ' + crashes.join('; '));
    } finally {
      page.off('pageerror', onError);
      page.off('request', onRequest);
      await page.evaluate(() => localStorage.removeItem('meshcore-affinity-debug'));
    }
  });

  await test('Node detail: affinity debug section expandable', async () => {
    // #1882: this step looked for the section behind a link that led to
    // another page and asserted nothing. The section is on the full node page.
    await page.goto(BASE + '/#/nodes');
    await page.waitForSelector('#nodesBody tr[data-key]', { timeout: 10000 });
    await page.evaluate(() => localStorage.setItem('meshcore-affinity-debug', 'true'));
    try {
      const key = await page.$eval('#nodesBody tr[data-key]', (el) => el.dataset.key);
      await page.goto(`${BASE}/#/nodes/${encodeURIComponent(key)}`);
      await page.reload({ waitUntil: 'load' });
      await page.waitForSelector('#node-affinity-debug .affinity-debug-toggle', { state: 'visible', timeout: 15000 });
      // The sections above it load one by one and push it down: click when they are in.
      await until(page, () => !document.querySelector('#node-affinity-debug').closest('.node-fullscreen, #app').querySelector('.spinner'));
      const state = () => page.evaluate(() => {
        const body = document.getElementById('affinityDebugBody');
        return { open: getComputedStyle(body).display !== 'none', aria: document.querySelector('.affinity-debug-toggle').getAttribute('aria-expanded') };
      });
      const folded = await state();
      assert(!folded.open && folded.aria === 'false', 'the debug section should start folded: ' + JSON.stringify(folded));
      await page.click('.affinity-debug-toggle');
      await until(page, () => document.querySelector('.affinity-debug-toggle').getAttribute('aria-expanded') === 'true');
      const open = await state();
      assert(open.open && open.aria === 'true', 'the debug section should be open after a click: ' + JSON.stringify(open));
    } finally {
      await page.evaluate(() => localStorage.removeItem('meshcore-affinity-debug'));
    }
  });

  // ─── End affinity debug tests ─────────────────────────────────────────────

  // ─── Mobile filter dropdown tests (#534) ──────────────────────────────────

  await test('Mobile: filter toggle expands filter bar on packets page (#534)', async () => {
    // Use a mobile viewport
    await page.setViewportSize({ width: 480, height: 800 });
    await page.goto(`${BASE}/#/packets`);
    await page.waitForSelector('.filter-bar', { timeout: 15000 }).catch(() => {});
    // mobile-page-actions.js adds the navbar mirror of the toggle on a phone.
    await page.waitForSelector('.filter-toggle-btn-mirror', { state: 'attached', timeout: 10000 }).catch(() => {});

    const filterBar = await page.$('.filter-bar');
    assert(filterBar, 'Filter bar should exist on packets page');

    // #1471: on mobile, the in-page .filter-toggle-btn is hidden + the
    // operator-visible toggle is the navbar mirror injected by
    // public/mobile-page-actions.js (class: filter-toggle-btn-mirror).
    // Try mirror first, fall back to in-page button for any test rig where
    // the mirror script didn't load.
    let toggleBtn = await page.$('.filter-toggle-btn-mirror');
    if (!toggleBtn) {
      toggleBtn = await page.$('.filter-toggle-btn');
    }
    assert(toggleBtn, 'Filter toggle button (navbar mirror or in-page fallback) should exist on mobile');

    await toggleBtn.click();
    await until(page, () => document.querySelector('.filter-bar').classList.contains('filters-expanded'));

    // After clicking, .filters-expanded should be on the filter bar
    const expanded = await filterBar.evaluate(el => el.classList.contains('filters-expanded'));
    assert(expanded, 'Filter bar should have filters-expanded class after toggle');

    // Filter inputs should now be visible
    const filterInput = await page.$('.filter-bar input');
    assert(filterInput, 'no input in the filter bar');
    const display = await filterInput.evaluate(el => getComputedStyle(el).display);
    assert(display !== 'none', `Filter input should be visible when expanded, got display: ${display}`);

    const filterSelect = await page.$('.filter-bar select');
    assert(filterSelect, 'no select in the filter bar');
    const selectDisplay = await filterSelect.evaluate(el => getComputedStyle(el).display);
    assert(selectDisplay !== 'none', `Filter select should be visible when expanded, got display: ${selectDisplay}`);

    // Reset viewport
    await page.setViewportSize({ width: 1280, height: 720 });
  });

  // ─── End mobile filter tests ──────────────────────────────────────────────

  // ─── #1468 — drop client-side "unknown" channel synthesis ────────────────

  await test('#1468: live WS CHAN message with no payload.channel is dropped (no "unknown" bucket)', async () => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto(`${BASE}/#/channels`, { waitUntil: 'domcontentloaded' });
    // Wait for the channels init() to mount and expose the test hook.
    await page.waitForFunction(() => typeof window._channelsProcessWSBatchForTest === 'function', { timeout: 10000 });
    // The hook exists before /api/channels has answered; snapshot only the
    // loaded list, or the count can jump from 0 between before and after.
    await waitForChannelListSettled(page);

    // Snapshot starting state so we can compare deltas.
    const before = await page.evaluate(() => {
      const s = window._channelsGetStateForTest();
      return { count: s.channels.length, names: s.channels.map(c => c.name || c.channel || '') };
    });

    // Feed a CHAN-like message with NO payload.channel field (but valid hash).
    await page.evaluate(() => {
      window._channelsProcessWSBatchForTest([
        {
          type: 'packet',
          data: {
            hash: 'test1468drophash' + Date.now(),
            decoded: {
              header: { payloadTypeName: 'GRP_TXT' },
              payload: { /* no `channel` */ text: 'orphan: hello' },
            },
          },
        },
      ], null);
    });

    const after = await page.evaluate(() => {
      const s = window._channelsGetStateForTest();
      return { count: s.channels.length, names: s.channels.map(c => c.name || c.channel || '') };
    });

    // No "unknown" channel materialized.
    assert(!after.names.includes('unknown'),
      'channels list does not contain a synthesized "unknown" entry — got ' + JSON.stringify(after.names));
    // And the channel-count delta is 0 — the orphan message was dropped, not bucketed.
    assert(after.count === before.count,
      `channel count unchanged after orphan WS msg — before=${before.count}, after=${after.count}`);
  });

  await test('#1468 control: same WS message WITH payload.channel is still routed', async () => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto(`${BASE}/#/channels`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof window._channelsProcessWSBatchForTest === 'function', { timeout: 10000 });
    // Same as above: route the message into the loaded list, not one that
    // loadChannels() replaces a moment later.
    await waitForChannelListSettled(page);

    const sentinel = '__test_chan_1468_' + Date.now();
    const before = await page.evaluate((name) => {
      const s = window._channelsGetStateForTest();
      return { hasSentinel: s.channels.some(c => (c.name || c.channel) === name) };
    }, sentinel);
    assert(!before.hasSentinel, 'pre: sentinel channel does not pre-exist');

    await page.evaluate((name) => {
      window._channelsProcessWSBatchForTest([
        {
          type: 'packet',
          data: {
            hash: 'test1468hash' + Date.now(),
            decoded: {
              header: { payloadTypeName: 'GRP_TXT' },
              payload: { channel: name, text: 'alice: hi', sender: 'alice' },
            },
          },
        },
      ], null);
    }, sentinel);

    const after = await page.evaluate((name) => {
      const s = window._channelsGetStateForTest();
      return {
        hasSentinel: s.channels.some(c => (c.name || c.channel) === name),
        names: s.channels.map(c => c.name || c.channel || ''),
      };
    }, sentinel);
    assert(after.hasSentinel,
      'control: channel WITH payload.channel IS routed into the registry — got ' + JSON.stringify(after.names));
  });

  // ─── End #1468 tests ──────────────────────────────────────────────────────

  // Extract frontend coverage if instrumented server is running
  try {
    const coverage = await page.evaluate(() => window.__coverage__);
    if (coverage) {
      const fs = require('fs');
      const path = require('path');
      const outDir = path.join(__dirname, '.nyc_output');
      if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, 'e2e-coverage.json'), JSON.stringify(coverage));
      console.log(`Frontend coverage from E2E: ${Object.keys(coverage).length} files`);
    }
  } catch {}

  // --- Group: Deep linking (#536) ---

  // Test: nodes tab deep link
  await test('Nodes tab deep link restores active tab', async () => {
    await page.goto(BASE + '#/nodes?tab=repeater', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.node-tab', { timeout: 8000 });
    const activeTab = await page.$('.node-tab.active');
    assert(activeTab, 'No active tab found');
    const tabText = await activeTab.textContent();
    assert(tabText.includes('Repeater'), `Expected Repeater tab active, got: ${tabText}`);
    const url = page.url();
    assert(url.includes('tab=repeater'), `URL should contain tab=repeater, got: ${url}`);
  });

  // Test: nodes tab click updates URL
  await test('Nodes tab click updates URL', async () => {
    await page.goto(BASE + '#/nodes', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.node-tab', { timeout: 8000 });
    const roomTab = await page.$('.node-tab[data-tab="room"]');
    assert(roomTab, 'Room tab (data-tab="room") not found — nodes page may not have rendered or tab selector changed');
    await roomTab.click();
    await page.waitForTimeout(300);
    const url = page.url();
    assert(url.includes('tab=room'), `URL should contain tab=room after click, got: ${url}`);
  });

  // Test: clicking a node on desktop updates URL hash (#676)
  await test('Desktop: clicking a node updates URL to #/nodes/{pubkey}', async () => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(BASE + '#/nodes', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#nodesBody tr[data-key]', { timeout: 10000 });
    const pubkey = await page.$eval('#nodesBody tr[data-key]', el => el.dataset.key);
    await page.click('#nodesBody tr[data-key]');
    await until(page, (k) => location.hash.includes(k) && !!document.querySelector('#nodesRight:not(.empty)'), encodeURIComponent(pubkey));
    const url = page.url();
    assert(url.includes(encodeURIComponent(pubkey)), `URL should contain pubkey after click, got: ${url}`);
    assert(await page.isVisible('#nodesRight:not(.empty)'), 'Split panel should be visible on desktop');
  });

  // Test: loading #/nodes/{pubkey} on desktop opens full-screen detail view (#823)
  // Updated from #676's earlier "split panel on desktop" assertion. The Details
  // link now opens the full-screen single-node view on desktop too — see PR #824.
  await test('Desktop: deep link #/nodes/{pubkey} opens full-screen detail view', async () => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(BASE + '#/nodes', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#nodesBody tr[data-key]', { timeout: 10000 });
    const pubkey = await page.$eval('#nodesBody tr[data-key]', el => el.dataset.key);
    await page.goto(BASE + '#/nodes/' + encodeURIComponent(pubkey), { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(500);
    const hasFullScreen = await page.$('.node-fullscreen');
    assert(hasFullScreen, 'Full-screen detail view should be open on desktop deep link (#823)');
  });

  // Test: short URL prefix resolves AND copy short URL button is rendered (#772)
  await test('Short URL: 8-char prefix resolves and Copy short URL button is present', async () => {
    await page.setViewportSize({ width: 1280, height: 800 });
    // A listed node whose 8-char prefix no other node shares (#1882: the first
    // row's can be shared by seeded nodes, and the step then skipped).
    const res = await fetch(`${BASE}/api/nodes?limit=10000`);
    assert(res.ok, `/api/nodes answered ${res.status}`);
    const keys = (await res.json()).nodes.map((n) => n.public_key.toLowerCase());
    const count = new Map();
    keys.forEach((k) => count.set(k.slice(0, 8), (count.get(k.slice(0, 8)) || 0) + 1));
    const pubkey = keys.find((k) => count.get(k.slice(0, 8)) === 1);
    assert(pubkey, 'every node in the fixture shares its 8-char prefix');
    // Navigate via the SHORT URL only.
    await page.goto(BASE + '#/nodes/' + pubkey.slice(0, 8), { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.node-fullscreen #copyShortUrlBtn', { timeout: 10000 });
    const txt = await page.$eval('#copyShortUrlBtn', (el) => el.textContent);
    assert(txt.includes('Copy short URL'), `expected button text to include 'Copy short URL', got: ${txt}`);
    const shown = await page.$eval('.node-fullscreen', (el) => el.textContent.toLowerCase());
    assert(shown.includes(pubkey), `the short URL opened another node than ${pubkey}`);
  });

  // Test: packets timeWindow deep link
  await test('Packets timeWindow deep link restores dropdown', async () => {
    await page.goto(BASE + '#/packets?timeWindow=60', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#fTimeWindow', { timeout: 8000 });
    const val = await page.$eval('#fTimeWindow', el => el.value);
    assert(val === '60', `Expected timeWindow dropdown = 60, got: ${val}`);
    const url = page.url();
    assert(url.includes('timeWindow=60'), `URL should still contain timeWindow=60, got: ${url}`);
  });

  // Test: hash filter updates URL and is restored (#682)
  await test('Packets hash filter updates URL and restores on reload', async () => {
    await page.goto(BASE + '#/packets', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#fHash', { timeout: 8000 });
    await page.fill('#fHash', 'abc123');
    await page.waitForTimeout(500);
    const url = page.url();
    assert(url.includes('hash=abc123'), `URL should contain hash=abc123, got: ${url}`);
    // Reload and check input restored
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#fHash', { timeout: 8000 });
    const val = await page.$eval('#fHash', el => el.value);
    assert(val === 'abc123', `fHash should be restored to abc123, got: ${val}`);
  });

  // Test: Wireshark filter expression updates URL and is restored (#682)
  await test('Packets filter expression updates URL and restores on reload', async () => {
    await page.goto(BASE + '#/packets', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#packetFilterInput', { timeout: 8000 });
    await page.fill('#packetFilterInput', 'type == ADVERT');
    await page.waitForTimeout(500);
    const url = page.url();
    assert(url.includes('filter=') && url.includes('ADVERT'), `URL should contain filter=type%3D%3DADVERT, got: ${url}`);
    // Reload and check expression restored
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#packetFilterInput', { timeout: 8000 });
    const val = await page.$eval('#packetFilterInput', el => el.value);
    assert(val === 'type == ADVERT', `packetFilterInput should be restored, got: ${val}`);
  });

  // Test: timeWindow change updates URL
  await test('Packets timeWindow change updates URL', async () => {
    await page.goto(BASE + '#/packets', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#fTimeWindow', { timeout: 8000 });
    await page.selectOption('#fTimeWindow', '30');
    await page.waitForTimeout(300);
    const url = page.url();
    assert(url.includes('timeWindow=30'), `URL should contain timeWindow=30 after change, got: ${url}`);
  });

  // Test: channels selected channel survives refresh (already implemented, verify it still works)
  await test('Channels channel selection is URL-addressable', async () => {
    await page.goto(BASE + '#/channels', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.ch-item', { timeout: 8000 }).catch(() => null);
    const firstChannel = await page.$('.ch-item');
    assert(firstChannel, 'no channel in the list');
    await firstChannel.click();
    await page.waitForTimeout(500);
    const url = page.url();
    assert(/#\/channels\/[^/?]+/.test(url), `URL should reflect channel selection, got: ${url}`);
  });

  // Test: Expanded group children have unique observation ids (#866)
  await test('Expanded group children update detail pane per-observation', async () => {
    // #1871: a packet with ≥2 observations draws a group row that expands
    // on click (data-action="toggle-select"); the step fails without one.
    const hash = await gotoMultiObsPacket(page);
    const expandBtn = await page.$(`table tbody tr[data-hash="${hash}"][data-action="toggle-select"]`);
    assert(expandBtn, `packet ${hash} has ≥2 observations but no expandable group row`);

    // Click expand and wait for the /packets/<hash> detail API call
    const [detailResp] = await Promise.all([
      page.waitForResponse(resp => {
        const u = new URL(resp.url(), BASE);
        // Match /api/packets/<hash> but not /api/packets?... or /api/packets/observations
        return /\/api\/packets\/[A-Fa-f0-9]+$/.test(u.pathname) && resp.status() === 200;
      }, { timeout: 15000 }),
      expandBtn.click(),
    ]);
    assert(detailResp, 'Expected /api/packets/<hash> response on expand');

    // Wait for child rows to appear
    await page.waitForSelector('table tbody tr.child-row, table tbody tr[class*="child"]', { timeout: 5000 });
    // #1871: a pick redraws the table, so each child row is looked up again
    // (a handle taken before is detached), and the URL is read once it names
    // the child clicked; the assertions below decide.
    const childRows = page.locator('table tbody tr.child-row, table tbody tr[class*="child"]');
    const childCount = await childRows.count();
    assert(childCount >= 2, `group ${hash} drew ${childCount} child rows, expected ≥2`);
    const clickChild = async (n) => {
      const id = await childRows.nth(n).getAttribute('data-value');
      await childRows.nth(n).click();
      await until(page, (v) => new URLSearchParams(location.hash.split('?')[1] || '').get('obs') === v, id);
    };

    // Click first child row
    await clickChild(0);
    await page.waitForFunction(() => {
      const panel = document.getElementById('pktRight');
      return panel && !panel.classList.contains('empty') && panel.textContent.trim().length > 0;
    }, { timeout: 10000 });
    const url1 = page.url();

    // Click second child row
    await clickChild(1);
    const url2 = page.url();

    // #1906: each click must name the child clicked in the URL. These checks
    // were skipped when obs= was missing from one of the two.
    const obsOf = (url) => new URLSearchParams(new URL(url).hash.split('?')[1] || '').get('obs');
    const ids = [await childRows.nth(0).getAttribute('data-value'), await childRows.nth(1).getAttribute('data-value')];
    assert(/^\d+$/.test(ids[0]) && /^\d+$/.test(ids[1]) && ids[0] !== ids[1], `two child rows with ids of their own expected, got ${ids}`);
    assert(obsOf(url1) === ids[0], `the URL should name child ${ids[0]}, got: ${url1}`);
    assert(obsOf(url2) === ids[1], `the URL should name child ${ids[1]}, got: ${url2}`);
    // The ids are the observations' own, not the group's packet id (the bug
    // from #866; that id is 0 for a packet read from the database, which is
    // why the old comparison never ran).
    const own = (await detailResp.json()).observations.map((o) => String(o.id));
    assert(ids.every((id) => own.includes(id)), `child ids ${ids} are not among the packet's observations ${own}`);
  });

  // Test: per-observation raw_hex — hex pane updates when switching observations (#881)
  await test('Packet detail hex pane updates per observation', async () => {
    // #1871: open a packet with ≥2 observations; the step fails without one.
    const hash = await findMultiObsPacket();
    // The fixture stores no bytes per observation; each gets its own (#1906).
    const unroute = await ownObservationBytes(page, hash);
    await gotoMultiObsPacket(page);
    const row = `table tbody tr[data-hash="${hash}"][data-action]`;
    assert(await clickPacketRow(page, row), `could not click the row of packet ${hash}`);
    const obsCount = await page.$$eval('.detail-obs-row', (trs) => trs.length);
    assert(obsCount >= 2, `packet ${hash} has ≥2 observations but its detail lists ${obsCount}`);

    // Click first observation, capture hex dump
    const id1 = await pickObservation(page, 0);
    const hex1 = await page.$eval('.hex-dump', el => el.textContent).catch(() => '');

    // Click second observation, capture hex dump
    const id2 = await pickObservation(page, 1);
    const hex2 = await page.$eval('.hex-dump', el => el.textContent).catch(() => '');

    // #1871: a pane without its hex dump is a failure, not a skip.
    assert(hex1 && hex2, `no hex dump for both observations of ${hash} (first ${hex1.length} chars, second ${hex2.length})`);
    assert(hex1 !== hex2, 'the hex dump did not change with the observation');
    // Each dump is that observation's own bytes, as the page was sent them.
    const raw = await page.evaluate(async (h) => Object.fromEntries((await (await fetch('/api/packets/' + h)).json()).observations.map((o) => [o.id, o.raw_hex.toLowerCase()])), hash);
    const bytes = (dump) => dump.replace(/\s/g, '').toLowerCase();
    assert(bytes(hex1) === raw[id1], `observation ${id1} shows ${bytes(hex1)}, its bytes are ${raw[id1]}`);
    assert(bytes(hex2) === raw[id2], `observation ${id2} shows ${bytes(hex2)}, its bytes are ${raw[id2]}`);
    await unroute();
  });

  // #1882: the packets the next two steps open. They took the table's first
  // rows, but on the prepared fixture 12 of those are the #122 seed (404, no
  // detail), the next has no path, and its pane redraws the table: every row
  // handle after it was detached. So both steps skipped on every CI run. Now
  // they ask the API and open each packet through the hash filter. Without a
  // packet of each kind they fail: a skip would hide that nothing was tested.
  //   own:     the frame shown holds the path the observation reported
  //   foreign: it holds another path (#1876: the pane then says so in a note)
  function frameHops(raw) {
    const routeType = parseInt(raw.slice(0, 2), 16) & 3;
    const at = routeType === 0 || routeType === 3 ? 10 : 2;   // transport codes first
    const pl = parseInt(raw.slice(at, at + 2), 16);
    const size = (pl >> 6) + 1, n = pl & 0x3f;
    const path = raw.slice(at + 2, at + 2 + n * size * 2).toUpperCase();
    return size > 3 || path.length !== n * size * 2 ? null : { size, hops: path.match(new RegExp(`.{${size * 2}}`, 'g')) || [] };
  }
  let pathPackets = null;
  async function findPathPackets() {
    if (pathPackets) return pathPackets;
    const res = await fetch(`${BASE}/api/packets?groupByHash=true&limit=10000`);
    assert(res.ok, `/api/packets answered ${res.status}`);
    const { packets = [] } = await res.json();
    const TRACE = 9;   // its path bytes are SNR values, not hops
    const found = { own1: null, own2: null, foreign: null };
    for (const p of packets.filter((x) => /^[0-9a-f]{16}$/i.test(x.hash) && x.payload_type !== TRACE)) {
      if (Object.values(found).every(Boolean)) break;
      const d = await fetch(`${BASE}/api/packets/${p.hash}`);
      if (!d.ok) continue;
      const { packet, observations = [] } = await d.json();
      if (!packet || observations.length !== 1) continue;   // one observation: the pane shows that one
      const hops = JSON.parse(observations[0].path_json || '[]').map((h) => h.toUpperCase());
      const frame = frameHops(observations[0].raw_hex || packet.raw_hex || '');
      if (!frame || !hops.length) continue;
      const same = frame.hops.join() === hops.join();
      const kind = !same ? 'foreign' : hops.length < 2 ? null : frame.size === 1 ? 'own1' : 'own2';
      if (kind && !found[kind]) found[kind] = { kind, hash: p.hash, hops, frame };
    }
    for (const [kind, p] of Object.entries(found)) assert(p, `the fixture has no "${kind}" path packet that opens (#1882)`);
    return (pathPackets = Object.values(found));
  }
  // Opens the packet's detail pane as a reader does and reads its path three ways.
  async function readPathPane(page, hash) {
    await page.evaluate(() => {
      localStorage.removeItem('meshcore-groupbyhash');
      localStorage.setItem('meshcore-time-window', '525600');
    });
    await page.goto(`${BASE}/#/packets?hash=${hash}`, { waitUntil: 'domcontentloaded' });
    await page.reload({ waitUntil: 'load' });
    const row = `table tbody tr[data-hash="${hash}"][data-action]`;
    await page.waitForSelector(row, { timeout: 15000 });
    assert(await clickPacketRow(page, row), `could not click the row of packet ${hash}`);
    return page.evaluate(() => {
      const pane = document.getElementById('pktRight');
      const dt = [...pane.querySelectorAll('dl.detail-meta dt')].find((x) => x.textContent.trim() === 'Path');
      const dd = dt && dt.nextElementSibling;
      const badge = dd && dd.querySelector('.badge');
      const table = pane.querySelector('table.field-table');
      const trs = table ? [...table.querySelectorAll('tr')] : [];
      const section = trs.map((tr) => tr.textContent.trim().match(/^Path\s*\((\d+)\s*hops?\)/)).find(Boolean);
      const span = pane.querySelector('.hex-dump span.hex-byte.hex-path');
      const note = pane.querySelector('.field-path-note');
      return {
        pill: badge ? Number((badge.textContent.match(/(\d+)\s*hop/) || [])[1]) : null,
        pillNames: dd ? dd.querySelectorAll('.hop').length : 0,
        section: section ? Number(section[1]) : null,
        rows: trs.map((tr) => [...tr.cells].map((c) => c.textContent.trim())).filter((c) => c.length >= 3 && /^Hop\s+\d+/.test(c[1])).map((c) => c[2]),
        strip: span ? span.textContent.trim().split(/\s+/).filter(Boolean).join('').toUpperCase() : '',
        note: note ? note.textContent.trim() : null,
      };
    });
  }

  // Test: path pill (top) and byte breakdown (bottom) agree on hop count
  // Regression for visual mismatch where badge said "1 hop" but path text listed N names
  await test('Packet detail path pill and byte breakdown agree on hop count', async () => {
    for (const p of await findPathPackets()) {
      const r = await readPathPane(page, p.hash);
      const at = `${p.kind} ${p.hash} ${JSON.stringify(r)}`;
      assert(r.pill === p.hops.length, `the pill does not say the observation's ${p.hops.length} hops: ${at}`);
      assert(r.pillNames === p.hops.length, `the pill does not name ${p.hops.length} hops: ${at}`);
      // The byte table holds the hops in the bytes. They are the pill's hops,
      // or a note names the path the pill shows (#1876).
      assert((r.section || 0) === p.frame.hops.length, `the byte table's heading does not say the bytes' ${p.frame.hops.length} hops: ${at}`);
      assert(r.rows.length === p.frame.hops.length, `the byte table does not list the bytes' ${p.frame.hops.length} hops: ${at}`);
      if (p.kind === 'foreign') assert(r.note && r.note.includes(p.hops.join(' → ')), `no note with the observation's path ${p.hops.join(' → ')}: ${at}`);
      else assert(r.note === null, `a note on a packet whose bytes hold its path: ${at}`);
      console.log(`    ✓ ${p.kind} ${p.hash}: pill ${r.pill}, byte table ${r.rows.length}${r.note ? ', note' : ''}`);
    }
  });

  // Test: hex-strip color spans match the labeled byte rows (per-obs raw_hex).
  // Regression #891: server-supplied breakdown was computed once from top-level
  // raw_hex, so per-observation rendering had off-by-N highlights vs the labels.
  await test('Packet detail hex strip Path range matches hop row count', async () => {
    for (const p of await findPathPackets()) {
      const r = await readPathPane(page, p.hash);
      const at = `${p.kind} ${p.hash} ${JSON.stringify(r)}`;
      assert(r.strip === p.frame.hops.join(''), `the strip's path bytes are not the frame's ${p.frame.hops.join(' ') || '(none)'}: ${at}`);
      assert(r.rows.length === p.frame.hops.length && r.rows.every((v, i) => v.toUpperCase().startsWith(p.frame.hops[i])),
        `the labelled hop rows are not the strip's bytes: ${at}`);
      console.log(`    ✓ ${p.kind} ${p.hash}: ${r.strip.length / 2} path bytes, ${r.rows.length} hop rows (hash_size=${p.frame.size})`);
    }
  });

  // Test: clicking a different observation row re-renders strip + breakdown consistently.
  // Regression: observations of the same packet hash have different raw_hex (#882),
  // so picking a different obs must recompute the byte ranges, not reuse the old ones.
  await test('Packet detail switches consistently across observations', async () => {
    // #1871: open a packet with ≥2 observations; the step fails without one.
    // The detail pane lists them as .detail-obs-row (the old
    // table.observations-table / .obs-row selectors match nothing).
    // The fixture's packet stores no raw_hex per observation, and its one
    // raw_hex has no path while each observation reports one hop: the pane
    // then labels hops on bytes that are not there (reported in #1871's PR,
    // its own issue). This step is about each observation's own bytes
    // (#882), so it gets them, built from each observation's path.
    const hash = await findMultiObsPacket();
    const unroute = await ownObservationBytes(page, hash);
    await gotoMultiObsPacket(page);
    const row = `table tbody tr[data-hash="${hash}"][data-action]`;
    assert(await clickPacketRow(page, row), `could not click the row of packet ${hash}`);
    const obsCount = await page.$$eval('.detail-obs-row', (trs) => trs.length);
    assert(obsCount >= 2, `packet ${hash} has ≥2 observations but its detail lists ${obsCount}`);

    async function snapshot() {
      return page.evaluate(() => {
        const dump = document.querySelector('.hex-dump');
        const fieldTable = document.querySelector('table.field-table');
        if (!dump || !fieldTable) return null;
        const pathSpan = dump.querySelector('span.hex-byte.hex-path');
        const pathBytes = pathSpan ? pathSpan.textContent.trim().split(/\s+/).filter(Boolean).length : 0;
        const hopRows = [];
        for (const tr of fieldTable.querySelectorAll('tr')) {
          const cells = [...tr.cells].map(c => c.textContent.trim());
          if (cells.length >= 2 && /^Hop\s+\d+/.test(cells[1])) hopRows.push(cells[2]);
        }
        const rawHexParts = [...dump.querySelectorAll('span.hex-byte')].map(s => s.textContent.trim());
        return { pathBytes, hopCount: hopRows.length, rawHexJoined: rawHexParts.join('|') };
      });
    }

    const snapA = await snapshot();
    assert(snapA, 'first snapshot must have hex dump + field table');
    assert(snapA.hopCount === 0 || snapA.pathBytes >= snapA.hopCount,
      `obs A inconsistent: hex-path ${snapA.pathBytes} bytes vs ${snapA.hopCount} hop rows`);

    // The second observation row: the pane is redrawn with it as current.
    await pickObservation(page, 1);

    const snapB = await snapshot();
    assert(snapB, 'second snapshot must have hex dump + field table');
    assert(snapB.hopCount === 0 || snapB.pathBytes >= snapB.hopCount,
      `obs B inconsistent: hex-path ${snapB.pathBytes} bytes vs ${snapB.hopCount} hop rows`);
    console.log(`    ✓ obs A: ${snapA.pathBytes} path bytes / ${snapA.hopCount} hops; obs B: ${snapB.pathBytes} / ${snapB.hopCount}`);
    // Each observation has its own bytes here, so the strip must follow the pick.
    assert(snapA.rawHexJoined !== snapB.rawHexJoined, `hex strip kept obs A's bytes after picking obs B: ${snapB.rawHexJoined}`);
    await unroute();
  });

  // Test: clicking the 🔍 Details button in the nodes side panel navigates to
  // the full-screen node detail view. Regression: hash already === target,
  // so location.hash assignment was a no-op and the panel stayed open.
  await test('Nodes side panel Details button opens full-screen view', async () => {
    await page.goto(BASE + '#/nodes', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('table tbody tr[data-action]', { timeout: 15000 });
    await page.waitForTimeout(500);
    // Open side panel
    await page.click('table tbody tr[data-action]');
    await page.waitForSelector('#nodesRight .node-detail-btn', { timeout: 5000 });
    // Click Details
    await page.click('#nodesRight .node-detail-btn');
    // Wait for full-screen view to appear
    await page.waitForSelector('.node-fullscreen', { timeout: 5000 });
    const isFullScreen = await page.evaluate(() => !!document.querySelector('.node-fullscreen'));
    assert(isFullScreen, 'Details button should open full-screen node view');
  });

  // === Hash color toggle E2E tests (#946) ===

  await test('Color-by-hash toggle present on Live page, defaults ON', async () => {
    await page.goto(BASE + '#/live', { waitUntil: 'domcontentloaded' });
    // Wait until live.js has initialized the toggle (checked = true by default)
    await page.waitForFunction(() => {
      const el = document.getElementById('liveColorHashToggle');
      return el && el.checked === true;
    }, { timeout: 10000 });
    const checked = await page.$eval('#liveColorHashToggle', el => el.checked);
    assert(checked, 'Color by hash toggle should default to ON');
  });

  await test('Color-by-hash toggle persists across reload', async () => {
    await page.goto(BASE + '#/live', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#liveColorHashToggle', { timeout: 10000 });
    // Uncheck toggle
    await page.click('#liveColorHashToggle');
    const unchecked = await page.$eval('#liveColorHashToggle', el => !el.checked);
    assert(unchecked, 'Toggle should be OFF after click');
    // Reload
    await page.goto(BASE + '#/live', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#liveColorHashToggle', { timeout: 10000 });
    const afterReload = await page.$eval('#liveColorHashToggle', el => !el.checked);
    assert(afterReload, 'Toggle OFF state should persist after reload');
    // Reset to ON for other tests
    await page.click('#liveColorHashToggle');
  });

  await test('Packets table rows have border-left stripe when toggle ON', async () => {
    // Set toggle before gotoPackets so the SPA picks it up on the reload.
    await page.evaluate(() => localStorage.setItem('meshcore-color-packets-by-hash', 'true'));
    await gotoPackets(page);  // full reload from scratch; waits for visible rows
    // Diagnostic: capture actual DOM/LS state before asserting.
    const stripeDebug = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('table tbody tr[data-hash]')];
      return {
        rowCount: rows.length,
        hashColorDefined: !!window.HashColor,
        colorLS: localStorage.getItem('meshcore-color-packets-by-hash'),
        timeWindowLS: localStorage.getItem('meshcore-time-window'),
        sampleRows: rows.slice(0, 3).map(r => ({
          dataHash: r.getAttribute('data-hash'),
          styleAttr: r.getAttribute('style') || '',
          borderLeftWidth: r.style.borderLeftWidth,
        })),
      };
    });
    console.log('  [stripe-debug]', JSON.stringify(stripeDebug));
    // Wait for hash stripe to be applied (inline style set during render).
    // Use style.borderLeftWidth (parsed value) not getAttribute('style') — Chromium
    // normalizes the raw attribute string (e.g. adds spaces) making string-match unreliable.
    // Check ALL rows, not just the first, since a row with empty data-hash has no stripe.
    const hasStripe = await page.waitForFunction(() => {
      const rows = document.querySelectorAll('table tbody tr[data-hash]');
      return Array.from(rows).some(r => r.style.borderLeftWidth === '4px');
    }, { timeout: 5000 }).then(() => true).catch(() => false);
    assert(hasStripe, 'At least one <tr> should have hash-color border-left:4px stripe when toggle ON');
  });

  await test('Packets table rows have NO border-left stripe when toggle OFF', async () => {
    await page.evaluate(() => {
      localStorage.setItem('meshcore-color-packets-by-hash', 'false');
    });
    // Hard reload (page.goto with same hash URL no-ops — must reload to re-init
    // the page handler and re-render rows with the new toggle state).
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('table tbody tr[data-hash]', { timeout: 15000 });
    await page.waitForTimeout(500);
    const noStripe = await page.evaluate(() => {
      const rows = document.querySelectorAll('table tbody tr[data-hash]');
      // Hash stripe is 4px (per spec §2.10). Channel-color highlight uses
      // 3px and is independent of the hash-color toggle. Only assert no
      // 4px hash stripe is present. Use style.borderLeftWidth (parsed value)
      // not getAttribute('style') — Chromium normalizes the attribute string.
      return !Array.from(rows).some(r => r.style.borderLeftWidth === '4px');
    });
    assert(noStripe, 'No <tr> should have hash-color border-left:4px stripe when toggle OFF');
    // Reset
    await page.evaluate(() => localStorage.setItem('meshcore-color-packets-by-hash', 'true'));
  });

  // --- Live feed hash-color stripe ---
  await test('Live feed items have border-left stripe when toggle ON', async () => {
    // #1882: the fixture sends no live packets, so this step skipped on every
    // run. It hands Live one packet itself, with the colouring on, then off.
    const feedStripe = async (on) => {
      await page.evaluate((v) => localStorage.setItem('meshcore-color-packets-by-hash', v), String(on));
      await page.goto(BASE + '/#/live');
      await page.reload({ waitUntil: 'load' });
      await waitLiveReady(page);
      const hash = on ? '1882aaaaaaaaaaaa' : '1882bbbbbbbbbbbb';
      // Read when the row is added: a rebuilt feed (the theme arriving late, a
      // filter toggle) draws its rows without the hash stripe (#1909).
      return page.evaluate((h) => new Promise((resolve, reject) => {
        const feed = document.getElementById('liveFeed');
        const seen = new MutationObserver(() => {
          const row = feed.querySelector(`.live-feed-item[data-hash="${h}"]`);
          if (row) { seen.disconnect(); resolve(row.style.borderLeftWidth); }
        });
        seen.observe(feed, { childList: true, subtree: true });
        setTimeout(() => reject(new Error('the packet never reached the live feed')), 15000);
        window._liveBufferPacket({
          id: 1882001, hash: h, observer_id: 'e2e-1882', observer_name: 'E2E 1882', snr: 5, rssi: -90, _ts: Date.now(),
          raw_hex: '15000102030405060708090a0b0c0d0e0f', timestamp: new Date().toISOString(),
          decoded: { header: { payloadTypeName: 'GRP_TXT' }, payload: { channel: '#e2e1882', text: 'stripe' }, path: { hops: [] } },
        });
      }), hash);
    };
    const on = await feedStripe(true), off = await feedStripe(false);
    await page.evaluate(() => localStorage.setItem('meshcore-color-packets-by-hash', 'true'));
    assert(on === '4px', `a live feed item should have the 4px hash stripe when the toggle is ON, got "${on}"`);
    assert(off === '' || off === '0px', `a live feed item should have no hash stripe when the toggle is OFF, got "${off}"`);
  });

  // --- Roles folded into Analytics (issue #1085) ---
  // Acceptance criteria:
  //   1. "Roles" link does NOT exist in top nav
  //   2. Analytics page has a "Roles" tab with the same content
  //   3. Old #/roles URL redirects to #/analytics?tab=roles
  await test('Roles fold-in (#1085): no "Roles" link in top nav', async () => {
    await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('nav.top-nav .nav-links', { timeout: 10000 });
    var hasRolesLink = await page.evaluate(() => {
      var links = document.querySelectorAll('nav.top-nav .nav-links a.nav-link[data-route="roles"]');
      return links.length > 0;
    });
    assert(!hasRolesLink, 'Top nav must NOT contain a "Roles" link (data-route="roles")');
  });

  await test('Roles fold-in (#1085): Analytics page has a "Roles" tab', async () => {
    await page.goto(BASE + '/#/analytics', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#analyticsTabs', { timeout: 10000 });
    var rolesTab = await page.$('#analyticsTabs .tab-btn[data-tab="roles"]');
    assert(rolesTab, 'Analytics tabs must include a [data-tab="roles"] button');
    var label = await page.evaluate(el => el.textContent.trim(), rolesTab);
    assert(/roles/i.test(label), 'Roles tab label must say "Roles", got ' + JSON.stringify(label));
    // Click the tab and verify the same Roles content renders.
    await page.click('#analyticsTabs [data-tab="roles"]');
    // Wait for the tab to settle on real content: either the populated
    // table (#rolesTable) or the explicit empty-state. "Loading" and
    // "Failed to load" are NOT acceptable terminal states (#1085 polish).
    await page.waitForFunction(() => {
      var el = document.getElementById('analyticsContent');
      if (!el) return false;
      if (el.querySelector('#rolesTable')) return true;
      if (/No roles to show/i.test(el.textContent)) return true;
      return false;
    }, { timeout: 10000 });
    var bodyText = await page.evaluate(() => document.getElementById('analyticsContent').innerText);
    assert(!/Page not yet implemented/i.test(bodyText), 'Roles tab must not show SPA placeholder');
    assert(!/Failed to load/i.test(bodyText), 'Roles tab must not show "Failed to load" terminal state');
    assert(!/Loading…/.test(bodyText), 'Roles tab must not be stuck on "Loading…"');
  });

  await test('Roles fold-in (#1085): old #/roles URL redirects to #/analytics?tab=roles', async () => {
    await page.goto(BASE + '/#/roles', { waitUntil: 'domcontentloaded' });
    // Allow router to process the redirect.
    await page.waitForFunction(() => /^#\/analytics(\?|$)/.test(location.hash), { timeout: 5000 });
    var hash = await page.evaluate(() => location.hash);
    assert(/^#\/analytics\?/.test(hash), 'After visiting #/roles, hash must redirect to #/analytics?…, got ' + hash);
    assert(/[?&]tab=roles(&|$)/.test(hash), 'Redirect must carry tab=roles, got ' + hash);
  });

  // --- Geofilter draft: save/load/download buttons (issue #819, rule 18) ---
  await test('Geofilter draft: save → reload → load → download round-trip', async () => {
    // Open the geofilter builder page and clear any prior draft.
    await page.goto(BASE + '/geofilter-builder.html', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#map', { timeout: 10000 });
    await page.evaluate(() => localStorage.removeItem('geofilter-draft'));
    // Wait for leaflet to finish initial render so click handlers are bound.
    await page.waitForFunction(() => window.L && document.querySelector('#map.leaflet-container'), { timeout: 10000 });
    await page.waitForTimeout(300);

    // Click 3 distinct points on the map to form a polygon.
    const mapBox = await page.$eval('#map', el => {
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    });
    const clicks = [
      { x: mapBox.x + mapBox.w * 0.30, y: mapBox.y + mapBox.h * 0.30 },
      { x: mapBox.x + mapBox.w * 0.70, y: mapBox.y + mapBox.h * 0.30 },
      { x: mapBox.x + mapBox.w * 0.50, y: mapBox.y + mapBox.h * 0.70 },
    ];
    for (const c of clicks) {
      await page.mouse.click(c.x, c.y);
      await page.waitForTimeout(120);
    }
    // Verify the page registered 3 points before we save.
    await page.waitForFunction(() => {
      const txt = (document.getElementById('counter') || {}).textContent || '';
      return /^3 points?/.test(txt);
    }, { timeout: 5000 });

    // Save draft → assert localStorage populated with the polygon.
    await page.click('#btnSaveDraft');
    const draftRaw = await page.evaluate(() => localStorage.getItem('geofilter-draft'));
    assert(draftRaw, 'localStorage geofilter-draft should be populated after Save Draft click');
    const draft = JSON.parse(draftRaw);
    assert(Array.isArray(draft.polygon) && draft.polygon.length === 3,
      `draft.polygon should contain exactly 3 points, got ${draft.polygon && draft.polygon.length}`);
    assert(typeof draft.polygon[0][0] === 'number' && typeof draft.polygon[0][1] === 'number',
      'draft.polygon points should be [lat, lon] number pairs');

    // Reload the page (draft persists in localStorage), then Load Draft.
    await page.goto(BASE + '/geofilter-builder.html', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#btnLoadDraft', { timeout: 10000 });
    await page.waitForFunction(() => window.GeofilterDraft && typeof window.GeofilterDraft.loadDraft === 'function', { timeout: 5000 });
    // Counter should start at 0 after reload (before Load Draft click).
    const counterBefore = await page.$eval('#counter', el => el.textContent);
    assert(/^0 points?/.test(counterBefore),
      `Counter should be "0 points" right after reload, got "${counterBefore}"`);
    await page.click('#btnLoadDraft');
    await page.waitForFunction(() => {
      const txt = (document.getElementById('counter') || {}).textContent || '';
      return /^3 points?/.test(txt);
    }, { timeout: 5000 });
    // Output should now contain a populated geo_filter snippet (not the empty placeholder).
    const outputAfterLoad = await page.$eval('#output', el => el.textContent);
    assert(outputAfterLoad.includes('"geo_filter"') && outputAfterLoad.includes('"polygon"'),
      `#output should contain geo_filter+polygon after Load Draft, got: ${outputAfterLoad.slice(0, 120)}`);

    // Download → intercept the blob, parse it, assert valid geo_filter snippet.
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 5000 }),
      page.click('#btnDownload'),
    ]);
    const dlPath = await download.path();
    assert(dlPath, 'Download should produce a file path');
    const fs = require('fs');
    const downloaded = fs.readFileSync(dlPath, 'utf8');
    let parsed;
    try { parsed = JSON.parse(downloaded); }
    catch (e) { throw new Error('Downloaded file is not valid JSON: ' + e.message); }
    assert(parsed.geo_filter, 'Downloaded JSON must have a top-level "geo_filter" key');
    assert(Array.isArray(parsed.geo_filter.polygon) && parsed.geo_filter.polygon.length === 3,
      `Downloaded geo_filter.polygon should contain 3 points, got ${parsed.geo_filter.polygon && parsed.geo_filter.polygon.length}`);
    assert(typeof parsed.geo_filter.bufferKm === 'number',
      'Downloaded geo_filter.bufferKm should be a number');

    // Cleanup: remove the draft so we leave no test data behind.
    await page.evaluate(() => localStorage.removeItem('geofilter-draft'));
  });

  // --- Group: Fluid scaffolding (#1054) — no horizontal overflow at any viewport ---
  // Asserts document.documentElement.scrollWidth <= clientWidth across breakpoints.
  // Deterministic: pure layout assertion, no timing/network dependencies beyond domcontentloaded.
  {
    const viewports = [768, 1080, 1440, 1920, 2560];
    const HEIGHT = 900;

    async function assertNoHOverflow(page, label) {
      // Wait for layout to settle: ensure body is rendered and any web fonts/CSS applied.
      await page.waitForSelector('body', { timeout: 10000 });
      await page.evaluate(() => document.fonts && document.fonts.ready ? document.fonts.ready : null);
      const m = await page.evaluate(() => ({
        sw: document.documentElement.scrollWidth,
        cw: document.documentElement.clientWidth,
        bsw: document.body.scrollWidth,
        bcw: document.body.clientWidth,
      }));
      assert(m.sw <= m.cw,
        `${label}: documentElement horizontal overflow — scrollWidth=${m.sw} > clientWidth=${m.cw}`);
      assert(m.bsw <= m.cw,
        `${label}: body horizontal overflow — body.scrollWidth=${m.bsw} > documentElement.clientWidth=${m.cw}`);
    }

    for (const w of viewports) {
      await test(`No horizontal overflow at ${w}px (home)`, async () => {
        await page.setViewportSize({ width: w, height: HEIGHT });
        await page.goto(BASE, { waitUntil: 'domcontentloaded' });
        await assertNoHOverflow(page, `home @ ${w}x${HEIGHT}`);
      });
    }

    // ── #1034 PR3: QR generate + scan wiring (channel modal) ──
    await test('#1034 PR3: Generate & Show QR renders QR + Copy Key into #qr-output', async () => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(BASE + '/#/channels', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#chAddChannelBtn', { timeout: 8000 });
      await page.click('#chAddChannelBtn');
      await page.waitForSelector('#chAddChannelModal:not(.hidden)', { timeout: 3000 });
      await page.fill('#chGenerateName', 'wiring-e2e');
      // Sanity: pre-click, qr-output should be empty.
      const before = await page.evaluate(() =>
        (document.getElementById('qr-output').innerHTML || '').trim()
      );
      assert(before === '', `#qr-output should start empty, got: ${before.slice(0,60)}`);
      await page.click('#chGenerateBtn');
      // ChannelQR.generate writes the meshcore:// URL line + a Copy Key
      // button regardless of whether QRCode renders as <canvas> or <img>.
      // Wait for the URL line which is always populated.
      await page.waitForFunction(() => {
        const el = document.getElementById('qr-output');
        return el && /meshcore:\/\/channel\/add/.test(el.textContent || '');
      }, { timeout: 4000 });
      const html = await page.innerHTML('#qr-output');
      assert(/meshcore:\/\/channel\/add/.test(html),
        '#qr-output must contain meshcore://channel/add URL');
      assert(/canvas|<img|qr/i.test(html),
        '#qr-output must contain a QR rendering (canvas/img/QR table)');
      assert(/Copy Key/.test(html),
        '#qr-output must contain a Copy Key button');
      // Close modal for next test.
      const close = await page.$('[data-action="ch-modal-close"], #chModalClose');
      if (close) await close.click().catch(() => {});
    });

    await test('#1034 PR3: scan-qr-btn is enabled (no longer placeholder)', async () => {
      await page.goto(BASE + '/#/channels', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#chAddChannelBtn', { timeout: 8000 });
      await page.click('#chAddChannelBtn');
      await page.waitForSelector('#scan-qr-btn', { timeout: 3000 });
      const disabled = await page.$eval('#scan-qr-btn', (b) => b.hasAttribute('disabled'));
      assert(!disabled, '#scan-qr-btn must be enabled (wired to ChannelQR.scan)');
      await page.keyboard.press('Escape').catch(() => {});
    });

    await test('#1034 PR3: scan handler populates #chPskKey + #chPskName from result', async () => {
      // Stub ChannelQR.scan to return a deterministic result, then click
      // the scan button and assert the form fields are populated.
      await page.goto(BASE + '/#/channels', { waitUntil: 'domcontentloaded' });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#chAddChannelBtn', { timeout: 8000 });
      await page.click('#chAddChannelBtn');
      await page.waitForSelector('#scan-qr-btn', { timeout: 3000 });
      await page.evaluate(() => {
        window.ChannelQR = window.ChannelQR || {};
        window.ChannelQR.scan = function () {
          return Promise.resolve({
            name: 'scanned-e2e',
            secret: 'a'.repeat(32),
          });
        };
      });
      await page.click('#scan-qr-btn');
      // Give the async handler a tick.
      await page.waitForFunction(() => {
        const k = document.getElementById('chPskKey');
        return k && k.value && k.value.length === 32;
      }, { timeout: 3000 });
      const key = await page.$eval('#chPskKey', (el) => el.value);
      const name = await page.$eval('#chPskName', (el) => el.value);
      assert(key === 'a'.repeat(32), `#chPskKey populated, got: ${key}`);
      assert(name === 'scanned-e2e', `#chPskName populated, got: ${name}`);
    });

    // Spot-check a couple other pages at the smallest and largest viewports.
    const otherPages = [
      { name: 'packets', hash: '#/packets' },
      { name: 'nodes', hash: '#/nodes' },
      { name: 'analytics', hash: '#/analytics' },
    ];
    for (const w of [768, 2560]) {
      for (const p of otherPages) {
        await test(`No horizontal overflow at ${w}px (${p.name})`, async () => {
          await page.setViewportSize({ width: w, height: HEIGHT });
          await page.goto(BASE + '/' + p.hash, { waitUntil: 'domcontentloaded' });
          await assertNoHOverflow(page, `${p.name} @ ${w}x${HEIGHT}`);
        });
      }
    }
  }

  // === Live page node filter (#1110) ===
  // Bug: filter input was oversized, white background ignoring dark mode,
  // no autocomplete dropdown, required Enter to apply, and Enter triggered
  // a full page reload. Fix wires it to /api/nodes/search with a 200ms
  // debounce, prevents form submission, and styles via CSS variables.

  await test('#1110 Live node filter input matches toolbar styling (theme-aware bg)', async () => {
    await page.goto(BASE + '#/live', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#liveNodeFilterInput', { timeout: 10000 });
    // Force dark theme so we catch the "ignored dark mode" regression.
    await page.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'dark');
    });
    const bg = await page.$eval('#liveNodeFilterInput', el => getComputedStyle(el).backgroundColor);
    // Bright white (255,255,255) is the bug. Anything else (transparent,
    // dark surface, or color-mix from CSS variables) is acceptable.
    assert(bg !== 'rgb(255, 255, 255)' && bg !== '#ffffff' && bg !== 'white',
      `Filter bg should not be hardcoded white in dark mode, got ${bg}`);
    // And it should not be vastly larger than the toolbar's label row
    // (the global a11y rule enforces 48px min-height on text inputs, so we
    // allow some slop and just guard against the "way too big" regression).
    const inputH = await page.$eval('#liveNodeFilterInput', el => el.getBoundingClientRect().height);
    const labelH = await page.$eval('.live-toggles label', el => el.getBoundingClientRect().height);
    assert(inputH > 0 && labelH > 0,
      `expected non-zero heights (input=${inputH}, label=${labelH})`);
    assert(inputH <= Math.max(labelH + 40, 56),
      `Filter input height (${inputH}) should not be vastly larger than toolbar label (${labelH})`);
  });

  await test('#1110 Live node filter shows autocomplete dropdown on input', async () => {
    await page.goto(BASE + '#/live', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#liveNodeFilterInput', { timeout: 10000 });
    // Clear any persisted filter from prior runs.
    await page.evaluate(() => { try { localStorage.removeItem('live-node-filter'); } catch (_) {} });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#liveNodeFilterInput', { timeout: 10000 });
    const input = await page.$('#liveNodeFilterInput');
    await input.click();
    await input.type('te', { delay: 30 });
    // Wait for dropdown of suggestions (the new feature).
    await page.waitForSelector('#liveNodeFilterDropdown:not(.hidden) .live-node-filter-option', { timeout: 5000 });
    const count = await page.$$eval('#liveNodeFilterDropdown .live-node-filter-option', els => els.length);
    assert(count >= 1, `Expected at least 1 suggestion, got ${count}`);
  });

  await test('#1110 Live node filter applies on suggestion click without page reload', async () => {
    await page.goto(BASE + '#/live', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#liveNodeFilterInput', { timeout: 10000 });
    await page.evaluate(() => { try { localStorage.removeItem('live-node-filter'); } catch (_) {} });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#liveNodeFilterInput', { timeout: 10000 });
    // Tag the window so we can detect a full page reload.
    await page.evaluate(() => { window.__live1110Marker = 'still-here'; });
    const urlBefore = page.url();
    await page.fill('#liveNodeFilterInput', '');
    await page.type('#liveNodeFilterInput', 'te', { delay: 30 });
    await page.waitForSelector('#liveNodeFilterDropdown:not(.hidden) .live-node-filter-option', { timeout: 5000 });
    await page.click('#liveNodeFilterDropdown .live-node-filter-option');
    // Window marker must survive (no reload).
    const marker = await page.evaluate(() => window.__live1110Marker);
    assert(marker === 'still-here', 'Page should not have reloaded after selecting a suggestion');
    // URL should not have navigated away from the live page.
    const urlAfter = page.url();
    assert(urlAfter.includes('#/live'), `URL should still target #/live, got ${urlAfter}`);
    // Filter should be active.
    const keys = await page.evaluate(() => (window._liveGetNodeFilterKeys ? window._liveGetNodeFilterKeys() : []));
    assert(Array.isArray(keys) && keys.length >= 1, `Expected an active filter key after click, got ${JSON.stringify(keys)}`);
  });

  await test('#1110 Live node filter does not navigate or reload on Enter', async () => {
    await page.goto(BASE + '#/live', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#liveNodeFilterInput', { timeout: 10000 });
    await page.evaluate(() => { try { localStorage.removeItem('live-node-filter'); } catch (_) {} });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#liveNodeFilterInput', { timeout: 10000 });
    await page.evaluate(() => { window.__live1110Marker2 = 'still-here'; });
    const urlBefore = page.url();
    await page.fill('#liveNodeFilterInput', 'te');
    await page.focus('#liveNodeFilterInput');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(200);
    const marker = await page.evaluate(() => window.__live1110Marker2);
    assert(marker === 'still-here', 'Enter on filter input must not reload the page');
    assert(page.url() === urlBefore || page.url().includes('#/live'),
      `URL should not navigate away, got ${page.url()} (was ${urlBefore})`);
  });

  // Issue #1221: VCR LED clock must sit in-row with VCR playback controls
  // (same flex container) and must be fully visible — not clipped — on a
  // 375x800 mobile viewport. It must also be visibly smaller than desktop.
  await test('#1221 VCR LED clock in-row with controls and unclipped on mobile', async () => {
    await page.setViewportSize({ width: 375, height: 800 });
    await page.goto(BASE + '/#/live', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#vcrBar', { timeout: 10000 });
    await page.waitForSelector('#vcrLcdCanvas', { timeout: 10000 });
    const m = await page.evaluate(() => {
      const bar  = document.getElementById('vcrBar');
      const lcd  = document.querySelector('.vcr-lcd');
      const ctrl = document.querySelector('.vcr-controls');
      const lcdR = lcd.getBoundingClientRect();
      const ctrlR = ctrl.getBoundingClientRect();
      return {
        lcdInBar: bar.contains(lcd),
        sharedParent: lcd.parentElement === ctrl.parentElement,
        lcd:  { left: lcdR.left, right: lcdR.right, top: lcdR.top, bottom: lcdR.bottom, width: lcdR.width },
        ctrl: { top: ctrlR.top, bottom: ctrlR.bottom },
        vw: window.innerWidth, vh: window.innerHeight,
      };
    });
    assert(m.lcdInBar, '#1221: LCD clock must live inside .vcr-bar');
    assert(m.sharedParent, '#1221: LCD clock and .vcr-controls must share a parent (one flex row container)');
    assert(m.lcd.left >= 0, `#1221: LCD clipped on left (left=${m.lcd.left})`);
    assert(m.lcd.right <= m.vw, `#1221: LCD clipped on right (right=${m.lcd.right}, vw=${m.vw})`);
    assert(m.lcd.top  >= 0, `#1221: LCD clipped on top (top=${m.lcd.top})`);
    assert(m.lcd.bottom <= m.vh, `#1221: LCD clipped on bottom (bottom=${m.lcd.bottom}, vh=${m.vh})`);
    // In-row check: LCD and controls must vertically overlap (same row in the flex layout).
    const overlaps = !(m.lcd.bottom <= m.ctrl.top || m.lcd.top >= m.ctrl.bottom);
    assert(overlaps, `#1221: LCD not in same row as controls (lcd y=[${m.lcd.top},${m.lcd.bottom}], ctrl y=[${m.ctrl.top},${m.ctrl.bottom}])`);
    // Mobile scale: LCD must be smaller than desktop baseline (.vcr-lcd min-width is 110px on desktop).
    assert(m.lcd.width < 100, `#1221: LCD should be scaled down on mobile (got ${m.lcd.width}px, expected <100)`);
    await page.setViewportSize({ width: 1280, height: 800 });
  });

  // Issue #1220: On mobile (≤640px), the MESH LIVE panel must NOT render
  // as ~200px of empty chrome. When the body+controls are collapsed it
  // should be a compact strip (≤ 60px tall) sharing one row with the
  // count badge + toggle buttons. When the body is expanded it must
  // contain actual feed/stat content (header ≥ 100px). The bug state
  // (panel 100–200px tall while both bodies are display:none) is what
  // we forbid.
  await test('#1220 Live header is not ~200px of empty chrome on mobile (collapsed = ≤60px)', async () => {
    await page.setViewportSize({ width: 375, height: 800 });
    await page.goto(`${BASE}/#/live`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#liveHeader', { timeout: 10000 });
    await page.waitForTimeout(600);
    const m = await page.evaluate(() => {
      const header = document.getElementById('liveHeader');
      const body = document.getElementById('liveHeaderBody');
      const ctrlsBody = document.getElementById('liveControlsBody');
      const r = header.getBoundingClientRect();
      const bodyVisible = body && getComputedStyle(body).display !== 'none';
      const ctrlsVisible = ctrlsBody && getComputedStyle(ctrlsBody).display !== 'none';
      return { height: r.height, bodyVisible, ctrlsVisible };
    });
    // Cleanup viewport for downstream tests.
    await page.setViewportSize({ width: 1280, height: 720 });
    const anyBodyOpen = m.bodyVisible || m.ctrlsVisible;
    if (anyBodyOpen) {
      // Expanded state: chrome is justified by visible content.
      assert(m.height >= 60,
        `#1220: when a panel body is expanded the header must show content (got ${m.height}px)`);
    } else {
      // Collapsed state: must NOT be the empty-chrome middle state.
      assert(m.height <= 60,
        `#1220: collapsed mobile header must be ≤60px (got ${m.height}px of empty chrome)`);
    }
  });

  // Issue #1243: On mobile (≤640px), the QR code on the node detail page must
  // overlay the map semi-transparently (matching desktop behavior), not render
  // as its own ~250px-tall panel below the map.
  await test('#1243 Node detail mobile QR overlays map semi-transparently (desktop parity)', async () => {
    await page.setViewportSize({ width: 375, height: 800 });
    // Find a node with location data so the map renders.
    await page.goto(BASE + '#/nodes', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#nodesBody tr[data-key]', { timeout: 10000 });
    // Fetch nodes JSON to pick one with lat/lon.
    const pubkey = await page.evaluate(async () => {
      const r = await fetch('/api/nodes');
      const j = await r.json();
      const arr = Array.isArray(j) ? j : (j.nodes || []);
      const withLoc = arr.find(n => n.lat != null && n.lon != null && n.public_key);
      return withLoc ? withLoc.public_key : null;
    });
    assert(pubkey, '#1243: need at least one node with lat/lon in fixture/api');
    await page.goto(BASE + '#/nodes/' + encodeURIComponent(pubkey), { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.node-fullscreen', { timeout: 10000 });
    await page.waitForSelector('#nodeFullQrCode svg', { timeout: 10000 });
    await page.waitForTimeout(400); // let leaflet + qr settle
    const m = await page.evaluate(() => {
      const qrWrap = document.querySelector('.node-qr-wrap');
      const mapWrap = document.querySelector('.node-map-wrap');
      if (!qrWrap || !mapWrap) return { err: 'missing wrap elements' };
      const qrR = qrWrap.getBoundingClientRect();
      const mapR = mapWrap.getBoundingClientRect();
      const cs = getComputedStyle(qrWrap);
      // Parse bg-color alpha (rgba(r,g,b,a) or rgb(r,g,b))
      let alpha = 1;
      const bg = cs.backgroundColor || '';
      const m1 = bg.match(/rgba?\(([^)]+)\)/);
      if (m1) {
        const parts = m1[1].split(',').map(s => s.trim());
        if (parts.length === 4) alpha = parseFloat(parts[3]);
        else if (parts.length === 3) alpha = 1;
      }
      const overlaps = !(qrR.right <= mapR.left || qrR.left >= mapR.right ||
                        qrR.bottom <= mapR.top || qrR.top >= mapR.bottom);
      return {
        position: cs.position,
        bg, alpha,
        qr: { l: qrR.left, t: qrR.top, r: qrR.right, b: qrR.bottom, w: qrR.width, h: qrR.height },
        map: { l: mapR.left, t: mapR.top, r: mapR.right, b: mapR.bottom, w: mapR.width, h: mapR.height },
        overlaps,
      };
    });
    assert(!m.err, '#1243: ' + m.err);
    assert(m.position === 'absolute' || m.position === 'fixed',
      `#1243: QR wrap must be position:absolute|fixed on mobile (got ${m.position}); qr=${JSON.stringify(m.qr)} map=${JSON.stringify(m.map)}`);
    assert(m.overlaps,
      `#1243: QR must overlap map canvas on mobile; qr=${JSON.stringify(m.qr)} map=${JSON.stringify(m.map)}`);
    assert(m.alpha < 1,
      `#1243: QR background must be semi-transparent (alpha<1) on mobile; bg=${m.bg}`);
    await page.setViewportSize({ width: 1280, height: 800 });
  });

  // Issue #1270: The Prefix Tool's Network Overview must report
  // CONFIGURED-hash-size repeater counts (the operational truth) as the
  // primary number for each tier, agreeing with the Hash Stats tab's
  // "By Repeaters" panel. The math-only "unique slices of every pubkey"
  // number is allowed only as a secondary/educational stat. Before the
  // fix, Prefix Tool showed "168 / 65536" for 2-byte while Hash Stats
  // showed only 20 repeaters actually configured for 2-byte hashing.
  await test('#1270 Prefix Tool primary counts match Hash Stats By Repeaters', async () => {
    // 1) Read configured-by-hash-size counts straight from the API
    //    (this is what the Hash Stats tab renders).
    const distByRepeaters = await page.evaluate(async () => {
      const r = await fetch('/api/analytics/hash-sizes');
      const j = await r.json();
      return j.distributionByRepeaters || {};
    });
    const expected = {
      1: Number(distByRepeaters['1'] || 0),
      2: Number(distByRepeaters['2'] || 0),
      3: Number(distByRepeaters['3'] || 0),
    };

    // 2) Visit the Prefix Tool tab, open Network Overview, scrape
    //    the primary stat values for each tier.
    await page.goto(`${BASE}/#/analytics?tab=prefix-tool`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#ptOverview', { timeout: 15000 });
    // Open the overview accordion if collapsed.
    await page.evaluate(() => {
      const body = document.getElementById('ptOverviewBody');
      if (body && getComputedStyle(body).display === 'none') {
        document.getElementById('ptOverviewToggle').click();
      }
    });
    await page.waitForSelector('[data-pt-configured="1"]', { timeout: 5000 });
    const got = await page.evaluate(() => {
      const read = (b) => {
        const el = document.querySelector(`[data-pt-configured="${b}"]`);
        return el ? Number(el.getAttribute('data-value')) : null;
      };
      return { 1: read(1), 2: read(2), 3: read(3) };
    });

    assert(got[1] === expected[1],
      `#1270 1-byte: prefix-tool shows ${got[1]}, hash-sizes API shows ${expected[1]}`);
    assert(got[2] === expected[2],
      `#1270 2-byte: prefix-tool shows ${got[2]}, hash-sizes API shows ${expected[2]}`);
    assert(got[3] === expected[3],
      `#1270 3-byte: prefix-tool shows ${got[3]}, hash-sizes API shows ${expected[3]}`);
  });

  await test('Live page: Area dropdown items have transparent background to prevent unreadable text', async () => {
    // #1882: the fixture's config has no areas, so Live had no area filter
    // and this step checked nothing. It gets two.
    const areasUrl = (u) => u.pathname === '/api/config/areas';
    await page.route(areasUrl, (route) => route.fulfill({ json: [{ key: 'E2EA', label: 'E2E area A' }, { key: 'E2EB', label: 'E2E area B' }] }));
    await page.goto(`${BASE}/#/live`);
    await page.reload({ waitUntil: 'load' });
    await waitLiveReady(page);
    await page.waitForSelector('#liveAreaFilter .region-dropdown-trigger', { state: 'attached', timeout: 10000 });
    // Expand the cog menu first
    const cog = await page.$('#liveControlsToggle');
    assert(cog, 'no #liveControlsToggle');
    const expanded = await page.$eval('#liveControlsToggle', el => el.getAttribute('aria-expanded') === 'true');
    if (!expanded) await cog.click();
    await page.waitForTimeout(500);
    // Click the area filter dropdown trigger on the live page
    const trigger = await page.$('#liveAreaFilter .region-dropdown-trigger');
    assert(trigger, 'no area filter on Live: its items are not tested');
    await trigger.click();
    await page.waitForSelector('#liveAreaFilter .region-dropdown-item', { state: 'attached', timeout: 2000 });
    const bg = await page.evaluate(() => {
      const item = document.querySelector('#liveAreaFilter .region-dropdown-item');
      return item ? window.getComputedStyle(item).backgroundColor : null;
    });
    assert(bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent',
      `Expected dropdown item background to be transparent, got ${bg}`);
    await page.unroute(areasUrl);
  });

  // === Live page Fullscreen tests (#1532) ===
  await test('Live page: Fullscreen hides unpinned nav and live-header', async () => {
    await page.goto(`${BASE}/#/live`, { waitUntil: 'domcontentloaded' });
    await waitLiveReady(page);

    // Ensure we are not pinned
    await page.evaluate(() => localStorage.setItem('live-nav-pinned', 'false'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitLiveReady(page);

    const isFullscreen = await page.evaluate(() => document.body.classList.contains('live-fullscreen'));
    if (isFullscreen) {
      await page.click('#liveFullscreenToggle');
      await until(page, () => !document.body.classList.contains('live-fullscreen'));
    }

    // Enter fullscreen
    await page.click('#liveFullscreenToggle');
    await until(page, () => document.body.classList.contains('live-fullscreen'));

    // Verify fullscreen class is on body
    assert(await page.evaluate(() => document.body.classList.contains('live-fullscreen')), 'Body should have live-fullscreen class');

    // Verify top nav is hidden
    const navHidden = await page.evaluate(() => {
      const nav = document.querySelector('.top-nav');
      return window.getComputedStyle(nav).display === 'none';
    });
    assert(navHidden, 'Top nav should be hidden in fullscreen when unpinned');

    // Verify live header body is hidden
    const headerBodyHidden = await page.evaluate(() => {
      const headerBody = document.querySelector('.live-header-body');
      return !headerBody || window.getComputedStyle(headerBody).display === 'none';
    });
    assert(headerBodyHidden, 'Live header body should be hidden in fullscreen');

    // Verify stats row is visible
    const statsVisible = await page.evaluate(() => {
      const stats = document.querySelector('.live-stats-row');
      return stats && window.getComputedStyle(stats).display !== 'none';
    });
    assert(statsVisible, 'Live stats row should be visible in fullscreen');

    // Exit fullscreen
    await page.click('#liveFullscreenToggle');
    await until(page, () => !document.body.classList.contains('live-fullscreen'));

    const navVisible = await page.evaluate(() => {
      const nav = document.querySelector('.top-nav');
      return window.getComputedStyle(nav).display !== 'none';
    });
    assert(navVisible, 'Top nav should be visible again after exiting fullscreen');
  });

  // === Live page Controls Cog tests (#1532) ===
  await test('Live page: Controls cog persistence across reloads', async () => {
    // Clear state first
    await page.evaluate(() => localStorage.removeItem('live-controls-expanded'));
    await page.goto(`${BASE}/#/live`, { waitUntil: 'domcontentloaded' });
    await waitLiveReady(page);

    // Expand the cog menu
    const cog = await page.$('#liveControlsToggle');
    assert(cog, 'no #liveControlsToggle');
    let isExpanded = await page.$eval('#liveControls', el => el.classList.contains('is-expanded'));
    if (!isExpanded) {
      await cog.click();
      await until(page, () => document.getElementById('liveControls').classList.contains('is-expanded'));
    }

    // Verify it's expanded
    isExpanded = await page.$eval('#liveControls', el => el.classList.contains('is-expanded'));
    assert(isExpanded, 'Controls should have is-expanded class after clicking cog');

    // Reload page and verify persistence
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitLiveReady(page);

    // Should STILL be expanded
    isExpanded = await page.$eval('#liveControls', el => el.classList.contains('is-expanded'));
    assert(isExpanded, 'Controls should persist is-expanded class across reload');

    // Click it again, it should immediately close
    await page.click('#liveControlsToggle');
    await until(page, () => !document.getElementById('liveControls').classList.contains('is-expanded'));
    isExpanded = await page.$eval('#liveControls', el => el.classList.contains('is-expanded'));
    assert(!isExpanded, 'Controls should collapse on the first click after a reload');
  });

  await test('#1528 .vcr-scope-btn.active background tracks --accent-strong (token swap, not blue literal)', async () => {
    // M4 #1668 swapped this rule from --accent-bg → --accent-strong to clear an
    // AA contrast BLOCKER (2.98:1 on the wash). Both background and border now
    // consume --accent-strong, so the test overrides that single token and
    // asserts both properties follow it. Intent is unchanged: prove the rule
    // tracks a token, not a hardcoded rgba(59,130,246,...) literal.
    await page.goto(`${BASE}/#/live`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.vcr-scope-btn.active', { timeout: 8000 });
    const result = await page.evaluate(() => {
      const el = document.querySelector('.vcr-scope-btn.active');
      // Override --accent-strong with a clearly non-blue sentinel. Use !important
      // so we beat any customizer-injected :root override.
      document.documentElement.style.setProperty('--accent-strong', 'rgb(255, 0, 0)', 'important');
      const bg = window.getComputedStyle(el).backgroundColor;
      const border = window.getComputedStyle(el).borderColor;
      document.documentElement.style.removeProperty('--accent-strong');
      return { bg, border };
    });
    // Both background and border should reflect our sentinel red, not blue.
    assert(/^rgb\(255,\s*0,\s*0\)/.test(result.bg),
      `.vcr-scope-btn.active bg should track --accent-strong, got ${result.bg}`);
    assert(/^rgb\(255,\s*0,\s*0\)/.test(result.border),
      `.vcr-scope-btn.active border should track --accent-strong, got ${result.border}`);
  });

  await require('./tools/scope-audit-e2e')({page, BASE, assert, test});

  await browser.close();

  // Summary
  const passed = results.filter(r => r.pass).length;
  const failed = results.filter(r => !r.pass).length;
  console.log(`\n${passed}/${results.length} tests passed${failed ? `, ${failed} failed` : ''}`);
  process.exit(failed > 0 ? 1 : 0);
}

run().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
