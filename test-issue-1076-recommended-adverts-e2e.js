/**
 * E2E #1076 M1: the recommended advert settings check on the My Mesh card and
 * the health panel, against the CI fixture's #245 seed repeaters
 * (test-fixtures/seed-245-advert-intervals.sql) and a fixture room server:
 *   245e2e...01 "Advert Interval E2E": flood every 12 h, zero-hop every 2 h
 *   245e2e...02 "Flood Only Interval E2E": flood every 24 h, no zero-hop
 *   14531bd2... "SKCE_RS" (room): one flood advert, no regular interval
 * All three are claimed in My Mesh, so their health requests carry
 * advertIntervals (room servers too: same CommonCLI advert timers).
 *
 * The fixture server has no config.json, so the check is off there; the
 * on cases add nodes.recommendedAdverts to the real /api/config/client
 * response, exactly as the server ships it (cmd/server/recommended_adverts_config.go).
 * The fixture's route-mask backfill is "pending" (the read-only server never
 * completes it), so on real responses a deviation is only "may differ
 * (provisional)"; the certain cases set advertRouteBackfill.status to
 * "complete" on the real health responses.
 *   - meshguide.dk values (0 / 66), backfill complete: both repeater cards
 *     show "N differ" as ONE summary line (the card grows by one line), the
 *     details open on a tap of the summary without opening the health panel,
 *     with the CLI fix and the source link; Full health (a real tap) shows
 *     the same.
 *   - backfill pending (real): "2 may differ (provisional)", no certain
 *     warning anywhere.
 *   - room server: the check renders ("not enough data").
 *   - "+ Add to My Mesh" from an open panel fills the check in that panel.
 *   - floodIntervalHours 24: repeater 02 is "no deviation observed".
 *   - minObservations 20: repeater 02 is "not enough data".
 *   - off (the real response): no check on the card or the health panel,
 *     while the observed interval rows still render.
 * At 1280x900 and at 375x560 (touch); the block never widens the card.
 * The injected config lands 1.5 s late, after the health responses, so a
 * card that renders before /api/config/client resolves fails here.
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-issue-1076-recommended-adverts-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const K1 = '245e2e0000000000000000000000000000000000000000000000000000000001';
const K2 = '245e2e0000000000000000000000000000000000000000000000000000000002';
const ROOM = '14531bd262bd3ee2e50053b738e9bf1351246691bb0b8ab4f9dc428fc888581b'; // SKCE_RS
const ROOM2_NAME = 'MRR1-R'; // an unclaimed fixture room server, for the claim flow
const ROOM2_QUERY = 'MRR1';
const MESHGUIDE = { enabled: true, zeroHopIntervalMinutes: 0, floodIntervalHours: 66, minObservations: 3, tolerancePercent: 10, sourceName: 'meshguide.dk', sourceUrl: 'https://meshguide.dk/#/defaults' };
// One summary line on the card: the check may add at most this much height.
const ONE_LINE_PX = 32;

let failures = 0;
function check(c, m) { if (!c) { failures++; console.log('  ❌ ' + m); } else console.log('  ✅ ' + m); }
const squash = s => String(s || '').replace(/\s+/g, ' ').trim();
const phone = viewport => viewport.width < 500;

// opts.recAdverts: the nodes.recommendedAdverts block to add (null = the real, off, response).
// opts.backfillComplete: rewrite advertRouteBackfill.status to "complete" on real health responses.
async function open(browser, viewport, opts) {
  const ctx = await browser.newContext({ viewport, isMobile: phone(viewport), hasTouch: phone(viewport) });
  await ctx.addInitScript(([k1, k2, room]) => {
    localStorage.setItem('meshcore-user-level', 'experienced');
    localStorage.setItem('meshcore-my-nodes', JSON.stringify([
      { pubkey: k1, name: 'Advert Interval E2E', addedAt: '2026-12-01T00:00:00Z' },
      { pubkey: k2, name: 'Flood Only Interval E2E', addedAt: '2026-12-01T00:00:00Z' },
      { pubkey: room, name: 'SKCE_RS', addedAt: '2026-12-01T00:00:00Z' },
    ]));
    // Whether the first card that appears already carries the check: a card
    // rendered before the config lands would show it only after the next
    // re-render (a pop-in).
    window.__firstCardHadCheck = null;
    // The client config's theme fires theme-changed, and 300 ms later a
    // theme-refresh rebuilds the whole home page (search box, health panel
    // and cards). Interactions wait until that has settled, or a tap lands
    // on a page that is about to be replaced.
    window.__lastThemeChange = 0;
    window.addEventListener('theme-changed', () => { window.__lastThemeChange = performance.now(); });
    new MutationObserver((_, obs) => {
      const card = document.querySelector('.my-node-card');
      if (!card) return;
      window.__firstCardHadCheck = !!card.querySelector('.rec-adverts');
      obs.disconnect();
    }).observe(document, { childList: true, subtree: true });
  }, [K1, K2, ROOM]);
  if (opts.recAdverts) {
    await ctx.route('**/api/config/client', async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      body.nodes = { recommendedAdverts: opts.recAdverts };
      // Land after the health responses: the card must wait for the config,
      // not render without the check when it is late.
      await new Promise(r => setTimeout(r, 1500));
      await route.fulfill({ response: res, body: JSON.stringify(body) });
    });
  }
  if (opts.backfillComplete) {
    await ctx.route(/\/api\/nodes\/[0-9a-f]+\/health\?include=advertIntervals/, async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      if (body.advertRouteBackfill) body.advertRouteBackfill.status = 'complete';
      await route.fulfill({ response: res, body: JSON.stringify(body) });
    });
  }
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  // Cards rendered (after any theme-refresh rebuild) and no theme change
  // in the last second.
  await page.waitForFunction(() => performance.now() - window.__lastThemeChange > 1000 &&
    document.querySelectorAll('.my-node-card .mnc-advert-cadence').length === 2 &&
    document.querySelectorAll('.my-node-card').length === 3, null, { timeout: 20000, polling: 100 });
  // The check renders in the same pass as the cadence rows (both wait for
  // the client config), so nothing is left to settle.
  return { ctx, page, errors, card: k => page.locator(`.my-node-card[data-key="${k}"]`) };
}

async function lines(block) {
  return block.locator('.rec-adverts-line').evaluateAll(els => els.map(el => ({
    cls: el.dataset.class, level: el.dataset.level, text: el.querySelector('.rec-adverts-text').textContent,
    code: el.querySelector('code').textContent, href: (el.querySelector('a') || {}).href || null,
    visible: el.checkVisibility(),
  })));
}

async function noOverflow(page, sel) {
  return page.locator(sel).evaluateAll(els => els.every(el => el.scrollWidth <= el.clientWidth + 1));
}

async function tapOrClick(viewport, loc) {
  await loc.scrollIntoViewIfNeeded();
  if (phone(viewport)) await loc.tap(); else await loc.click();
}

const heights = {};

async function cardHeights(page, card) {
  return {
    card: (await card(K1).boundingBox()).height,
    summary: await card(K1).locator('.rec-adverts > summary').evaluate(el => el.getBoundingClientRect().height).catch(() => 0),
  };
}

async function deviations(browser, viewport) {
  console.log(`\n=== meshguide.dk values, backfill complete, at ${viewport.width}x${viewport.height} ===`);
  const { ctx, page, errors, card } = await open(browser, viewport, { recAdverts: MESHGUIDE, backfillComplete: true });
  check(await page.evaluate(() => window.__firstCardHadCheck) === true, 'the first card render already has the check (no pop-in after a late config)');
  const b1 = card(K1).locator('.rec-adverts');
  check(await b1.count() === 1 && await b1.isVisible(), 'repeater 01 card shows the check');
  check(await b1.getAttribute('data-status') === 'deviation', 'repeater 01: deviation');
  check(await b1.evaluate(el => el.tagName === 'DETAILS' && !el.open), 'the check is a closed disclosure');
  const sum1 = b1.locator('summary');
  check(squash(await sum1.innerText()) === 'Advert settings: 2 differ from recommended', `repeater 01 summary: "${squash(await sum1.innerText())}"`);
  const h = await cardHeights(page, card);
  heights[viewport.width] = Object.assign(heights[viewport.width] || {}, { on: h.card });
  check(h.summary > 0 && h.summary <= ONE_LINE_PX, `the summary is one line (${h.summary.toFixed(1)} px <= ${ONE_LINE_PX})`);
  check(h.summary >= 24, `the summary is a 24 px tap target (${h.summary.toFixed(1)} px)`);
  let l1 = await lines(b1);
  check(l1.length === 2 && l1.every(l => !l.visible), 'per-class lines hidden until opened');

  // A tap on the summary opens the details and must NOT open the health panel.
  await tapOrClick(viewport, sum1);
  await page.waitForFunction(k => document.querySelector(`.my-node-card[data-key="${k}"] .rec-adverts`).open, K1, { timeout: 5000 });
  await page.waitForTimeout(300);
  check(!(await page.locator('#homeHealth').evaluate(el => el.classList.contains('visible'))), 'tapping the summary does not open the health panel');
  l1 = await lines(b1);
  check(l1.every(l => l.visible), 'per-class lines visible once opened');
  check(l1.length === 2 && l1[0].cls === 'zero_hop' && l1[1].cls === 'flood', 'zero-hop line then flood line');
  check(l1[0].level === 'warn' && squash(l1[0].text) === 'Zero-hop adverts are on — heard about every 2 h (6 heard)', `zero-hop on: "${l1[0] && l1[0].text}"`);
  check(l1[0].code === 'set advert.interval 0', 'zero-hop fix command');
  check(l1[1].level === 'warn' && squash(l1[1].text) === 'Flood advert about every 12 h (observed) — more often than recommended', `flood shorter: "${l1[1] && l1[1].text}"`);
  check(l1[1].code === 'set flood.advert.interval 66', 'flood fix command');
  check(l1.every(l => l.href === 'https://meshguide.dk/#/defaults'), 'every line links meshguide.dk');
  check(await b1.locator('a[target="_blank"][rel~="noopener"]').count() === 2, 'source links open in a new tab, noopener');
  const fix = squash(await b1.locator('.rec-adverts-line').first().locator('.rec-adverts-fix').innerText());
  check(fix === 'Recommended by meshguide.dk: off · set advert.interval 0', `fix text: "${fix}"`);
  // A re-render of the page (theme-refresh rebuilds it after load) keeps it open.
  await b1.evaluate(el => { el.__beforeRerender = true; });
  await page.evaluate(() => window.dispatchEvent(new Event('theme-refresh')));
  await page.waitForFunction(k => { const d = document.querySelector(`.my-node-card[data-key="${k}"] .rec-adverts`); return d && !d.__beforeRerender; }, K1, { timeout: 10000 });
  check(await b1.evaluate(el => el.open), 'an opened check stays open across a page re-render');
  await tapOrClick(viewport, b1.locator('summary'));
  check(await b1.evaluate(el => !el.open), 'a second tap closes it again');

  if (!phone(viewport)) {
    // Keyboard: Enter on the focused summary toggles it; the card's own
    // Enter handler (open health) must leave it alone.
    await sum1.focus();
    await page.keyboard.press('Enter');
    await page.waitForTimeout(300);
    check(await b1.evaluate(el => el.open), 'Enter on the focused summary opens the check');
    check(!(await page.locator('#homeHealth').evaluate(el => el.classList.contains('visible'))), 'Enter on the summary does not open the health panel');
    await page.keyboard.press('Enter');
    check(await b1.evaluate(el => !el.open), 'Enter again closes it');
  }

  const b2 = card(K2).locator('.rec-adverts');
  const l2 = await lines(b2);
  check(await b2.getAttribute('data-status') === 'deviation', 'repeater 02: deviation');
  check(squash(await b2.locator('summary').innerText()) === 'Advert settings: 1 differs from recommended', 'repeater 02 summary counts one');
  check(l2[0].level === 'ok' && squash(l2[0].text) === 'No zero-hop adverts heard — not in conflict with the recommendation', 'repeater 02 zero-hop: not in conflict');
  check(l2[1].level === 'warn' && /about every 24 h \(observed\) — more often than recommended/.test(l2[1].text), 'repeater 02 flood every 24 h: more often');

  const br = card(ROOM).locator('.rec-adverts');
  check(await br.count() === 1, 'the room server card shows the check (room servers get advertIntervals)');
  check(await br.getAttribute('data-status') === 'insufficient' && squash(await br.locator('summary').innerText()) === 'Advert settings: not enough data', 'room server: not enough data (one flood advert)');
  check(await noOverflow(page, '.my-node-card') && await noOverflow(page, '.rec-adverts'), 'the check does not widen the card');

  // Full health → by a real tap / click on the card's own button.
  await tapOrClick(viewport, card(K1).locator('.mnc-btn[data-action="health"]'));
  const hb = page.locator('#homeHealth .rec-adverts');
  await hb.waitFor({ state: 'visible', timeout: 10000 });
  check(await hb.getAttribute('data-status') === 'deviation', 'health panel: deviation');
  await tapOrClick(viewport, hb.locator('summary'));
  const hl = await lines(hb);
  check(hl.length === 2 && hl.every(l => l.visible) && hl[0].level === 'warn' && hl[1].level === 'warn' && /every 12 h/.test(hl[1].text), 'health panel: same two deviations, open on tap');
  check(hl.every(l => l.href === 'https://meshguide.dk/#/defaults') && hl[1].code === 'set flood.advert.interval 66', 'health panel: fix and link');
  check(await noOverflow(page, '#homeHealth .rec-adverts'), 'health panel check fits');
  if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/1076-${viewport.width}.png`, fullPage: true });
  check(errors.length === 0, 'no page errors' + (errors.length ? ': ' + errors.join(' | ') : ''));
  await ctx.close();
}

async function provisional(browser) {
  console.log('\n=== backfill pending (the real fixture response): only "may differ" ===');
  const viewport = { width: 375, height: 560 };
  const { ctx, page, errors, card } = await open(browser, viewport, { recAdverts: MESHGUIDE });
  const b1 = card(K1).locator('.rec-adverts');
  check(await card(K1).locator('.mnc-advert-provisional').count() === 1, 'precondition: the card itself says "Route classes provisional"');
  check(await b1.getAttribute('data-status') === 'provisional', 'repeater 01: provisional, not deviation');
  check(squash(await b1.locator('summary').innerText()) === 'Advert settings: 2 may differ (provisional)', 'summary: "2 may differ (provisional)"');
  await tapOrClick(viewport, b1.locator('summary'));
  const l1 = await lines(b1);
  check(l1.every(l => l.level === 'maybe' && /not certain: route classes are provisional$/.test(squash(l.text))), 'both lines are possible deviations, saying why');
  check(await page.locator('.rec-adverts .status-warn').count() === 0, 'no certain warning anywhere while the route classes are provisional');
  check(await page.locator('.rec-adverts[data-status="deviation"]').count() === 0, 'no card claims a deviation');
  check(errors.length === 0, 'no page errors' + (errors.length ? ': ' + errors.join(' | ') : ''));
  await ctx.close();
}

async function claimFromPanel(browser) {
  console.log('\n=== "+ Add to My Mesh" from an open health panel fills the check ===');
  const viewport = { width: 375, height: 560 };
  const { ctx, page, errors } = await open(browser, viewport, { recAdverts: MESHGUIDE });
  const healthUrls = [];
  page.on('request', r => { if (/\/health(\?|$)/.test(r.url())) healthUrls.push(r.url()); });
  const input = page.locator('#homeSearch');
  await input.scrollIntoViewIfNeeded();
  await input.tap();
  await input.fill(ROOM2_QUERY);
  const item = page.locator('.suggest-item', { hasText: ROOM2_NAME }).first();
  await item.waitFor({ state: 'visible', timeout: 10000 });
  await item.locator('.suggest-name').tap();
  await page.locator('#homeHealth .health-claim').waitFor({ state: 'visible', timeout: 10000 });
  check(await page.locator('#homeHealth .rec-adverts').count() === 0, 'an unclaimed node\'s panel has no check (no advertIntervals opt-in)');
  check(healthUrls.length === 1 && !/include=advertIntervals/.test(healthUrls[0]), 'and was requested without the opt-in');
  await page.locator('#homeHealth .health-claim').tap();
  await page.locator('#homeHealth .rec-adverts').waitFor({ state: 'visible', timeout: 10000 });
  check(healthUrls.some(u => /include=advertIntervals/.test(u)), 'the claim requests the opt-in');
  check(await page.locator('#homeHealth .rec-adverts').getAttribute('data-status') === 'insufficient', 'the panel now shows the room server\'s check');
  check(errors.length === 0, 'no page errors' + (errors.length ? ': ' + errors.join(' | ') : ''));
  await ctx.close();
}

async function variant(browser, name, extra, assertFn) {
  console.log(`\n=== ${name} ===`);
  const { ctx, page, errors, card } = await open(browser, { width: 1280, height: 900 }, { recAdverts: Object.assign({}, MESHGUIDE, extra), backfillComplete: true });
  await assertFn(card(K2).locator('.rec-adverts'), page);
  check(errors.length === 0, 'no page errors' + (errors.length ? ': ' + errors.join(' | ') : ''));
  await ctx.close();
}

async function off(browser, viewport) {
  console.log(`\n=== off: the fixture server config, ${viewport.width}x${viewport.height} ===`);
  const res = await fetch(BASE + '/api/config/client');
  const body = await res.json();
  check(!('nodes' in body), '/api/config/client has no nodes block while the check is off');
  const { ctx, page, errors, card } = await open(browser, viewport, {});
  check(await card(K1).locator('.mnc-advert-row').count() === 2, 'the observed interval rows still render');
  check(await page.locator('.rec-adverts').count() === 0, 'no check on any card');
  heights[viewport.width] = Object.assign(heights[viewport.width] || {}, { off: (await card(K1).boundingBox()).height });
  await tapOrClick(viewport, card(K1).locator('.mnc-btn[data-action="health"]'));
  await page.locator('#homeHealth .health-body').waitFor({ state: 'visible', timeout: 10000 });
  check(await page.locator('#homeHealth .rec-adverts').count() === 0, 'no check in the health panel');
  check(errors.length === 0, 'no page errors' + (errors.length ? ': ' + errors.join(' | ') : ''));
  await ctx.close();
}

(async () => {
  console.log('E2E #1076 against ' + BASE);
  const pre = await (await fetch(`${BASE}/api/nodes/${K1}/health?include=advertIntervals`)).json();
  const ai = pre.advertIntervals || {};
  check(ai.flood && ai.flood.interval_s === 43200 && ai.zero_hop && ai.zero_hop.interval_s === 7200,
    'fixture precondition: the #245 seed estimates 12 h flood / 2 h zero-hop (seed-245-advert-intervals.sql applied)');
  const room = await (await fetch(`${BASE}/api/nodes/${ROOM}/health?include=advertIntervals`)).json();
  check(room.node && room.node.role === 'room' && room.advertIntervals && room.advertIntervals.flood, 'the server attaches advertIntervals for a room server');
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
  try {
    for (const viewport of [{ width: 1280, height: 900 }, { width: 375, height: 560 }]) {
      await off(browser, viewport);
      await deviations(browser, viewport);
      const { on, off: before } = heights[viewport.width];
      console.log(`  card height ${viewport.width}px: ${before.toFixed(1)} px off → ${on.toFixed(1)} px on (+${(on - before).toFixed(1)})`);
      check(on - before <= ONE_LINE_PX + 8, `the check adds one line to the card (+${(on - before).toFixed(1)} px <= ${ONE_LINE_PX + 8})`);
    }
    await provisional(browser);
    await claimFromPanel(browser);
    await variant(browser, 'floodIntervalHours 24: no deviation observed', { floodIntervalHours: 24 }, async (b) => {
      check(await b.getAttribute('data-status') === 'ok', 'repeater 02: ok');
      check(squash(await b.locator('summary').innerText()) === 'Advert settings: no deviation observed', 'ok summary never says "matches"');
      const l = await lines(b);
      check(l[1].level === 'ok' && /about every 24 h \(observed\) — not in conflict with the recommendation/.test(l[1].text), 'flood: not in conflict');
      check(l[1].code === 'set flood.advert.interval 24', 'the recommendation comes from the config');
    });
    await variant(browser, 'minObservations 20: not enough data', { minObservations: 20 }, async (b) => {
      check(await b.getAttribute('data-status') === 'insufficient', 'repeater 02: insufficient');
      check(squash(await b.locator('summary').innerText()) === 'Advert settings: not enough data', 'not-enough-data summary');
      const l = await lines(b);
      check(l[1].level === 'unknown' && /^Flood: not enough data \(\d+ adverts heard, 20 needed\)$/.test(squash(l[1].text)), `flood: not enough data ("${l[1] && l[1].text}")`);
    });
  } finally {
    await browser.close();
  }
  console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
