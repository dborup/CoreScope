/**
 * E2E #1076 M1: the recommended advert settings check on the My Mesh card and
 * the health panel, against the CI fixture's #245 seed repeaters
 * (test-fixtures/seed-245-advert-intervals.sql):
 *   245e2e...01 "Advert Interval E2E": flood every 12 h, zero-hop every 2 h
 *   245e2e...02 "Flood Only Interval E2E": flood every 24 h, no zero-hop
 * Both are claimed in My Mesh, so their health requests carry advertIntervals.
 *
 * The fixture server has no config.json, so the check is off there; the
 * on cases add nodes.recommendedAdverts to the real /api/config/client
 * response, exactly as the server ships it (cmd/server/recommended_adverts_config.go).
 *   - meshguide.dk values (0 / 66): both cards show deviations with the CLI
 *     fix and the source link; Full health (a real tap) shows the same.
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
const MESHGUIDE = { enabled: true, zeroHopIntervalMinutes: 0, floodIntervalHours: 66, minObservations: 3, tolerancePercent: 10, sourceName: 'meshguide.dk', sourceUrl: 'https://meshguide.dk/#/defaults' };

let failures = 0;
function check(c, m) { if (!c) { failures++; console.log('  ❌ ' + m); } else console.log('  ✅ ' + m); }
const squash = s => String(s || '').replace(/\s+/g, ' ').trim();

async function open(browser, viewport, recAdverts) {
  const phone = viewport.width < 500;
  const ctx = await browser.newContext({ viewport, isMobile: phone, hasTouch: phone });
  await ctx.addInitScript(([k1, k2]) => {
    localStorage.setItem('meshcore-user-level', 'experienced');
    localStorage.setItem('meshcore-my-nodes', JSON.stringify([
      { pubkey: k1, name: 'Advert Interval E2E', addedAt: '2026-12-01T00:00:00Z' },
      { pubkey: k2, name: 'Flood Only Interval E2E', addedAt: '2026-12-01T00:00:00Z' },
    ]));
    // Whether the first card that appears already carries the check: a card
    // rendered before the config lands would show it only after the next
    // theme-refresh re-render (a pop-in).
    window.__firstCardHadCheck = null;
    new MutationObserver((_, obs) => {
      const card = document.querySelector('.my-node-card');
      if (!card) return;
      window.__firstCardHadCheck = !!card.querySelector('.rec-adverts');
      obs.disconnect();
    }).observe(document, { childList: true, subtree: true });
  }, [K1, K2]);
  if (recAdverts) {
    await ctx.route('**/api/config/client', async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      body.nodes = { recommendedAdverts: recAdverts };
      // Land after the health responses: the card must wait for the config,
      // not render without the check when it is late.
      await new Promise(r => setTimeout(r, 1500));
      await route.fulfill({ response: res, body: JSON.stringify(body) });
    });
  }
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelectorAll('.my-node-card .mnc-advert-cadence').length === 2, null, { timeout: 20000 });
  // The check renders in the same pass as the cadence rows (both wait for
  // the client config), so nothing is left to settle.
  return { ctx, page, errors, card: k => page.locator(`.my-node-card[data-key="${k}"]`) };
}

async function lines(block) {
  return block.locator('.rec-adverts-line').evaluateAll(els => els.map(el => ({
    cls: el.dataset.class, level: el.dataset.level, text: el.querySelector('.rec-adverts-text').textContent,
    code: el.querySelector('code').textContent, href: (el.querySelector('a') || {}).href || null,
  })));
}

async function noOverflow(page, sel) {
  return page.locator(sel).evaluateAll(els => els.every(el => el.scrollWidth <= el.clientWidth + 1));
}

async function deviations(browser, viewport) {
  console.log(`\n=== meshguide.dk values at ${viewport.width}x${viewport.height} ===`);
  const { ctx, page, errors, card } = await open(browser, viewport, MESHGUIDE);
  check(await page.evaluate(() => window.__firstCardHadCheck) === true, 'the first card render already has the check (no pop-in after a late config)');
  const b1 = card(K1).locator('.rec-adverts');
  check(await b1.count() === 1 && await b1.isVisible(), 'repeater 01 card shows the check');
  check(await b1.getAttribute('data-status') === 'deviation', 'repeater 01: deviation');
  check(/Differs from the recommended advert settings/.test(await b1.locator('.rec-adverts-summary').innerText()), 'repeater 01 summary');
  const l1 = await lines(b1);
  check(l1.length === 2 && l1[0].cls === 'zero_hop' && l1[1].cls === 'flood', 'zero-hop line then flood line');
  check(l1[0].level === 'warn' && squash(l1[0].text) === 'Zero-hop adverts are on — heard about every 2 h (6 heard)', `zero-hop on: "${l1[0] && l1[0].text}"`);
  check(l1[0].code === 'set advert.interval 0', 'zero-hop fix command');
  check(l1[1].level === 'warn' && squash(l1[1].text) === 'Flood advert about every 12 h (observed) — more often than recommended', `flood shorter: "${l1[1] && l1[1].text}"`);
  check(l1[1].code === 'set flood.advert.interval 66', 'flood fix command');
  check(l1.every(l => l.href === 'https://meshguide.dk/#/defaults'), 'every line links meshguide.dk');
  check(await b1.locator('a[target="_blank"][rel~="noopener"]').count() === 2, 'source links open in a new tab, noopener');
  const fix = squash(await b1.locator('.rec-adverts-line').first().locator('.rec-adverts-fix').innerText());
  check(fix === 'Recommended by meshguide.dk: off · set advert.interval 0', `fix text: "${fix}"`);

  const b2 = card(K2).locator('.rec-adverts');
  const l2 = await lines(b2);
  check(await b2.getAttribute('data-status') === 'deviation', 'repeater 02: deviation');
  check(l2[0].level === 'ok' && squash(l2[0].text) === 'No zero-hop adverts heard — not in conflict with the recommendation', 'repeater 02 zero-hop: not in conflict');
  check(l2[1].level === 'warn' && /about every 24 h \(observed\) — more often than recommended/.test(l2[1].text), 'repeater 02 flood every 24 h: more often');
  check(await noOverflow(page, '.my-node-card') && await noOverflow(page, '.rec-adverts'), 'the check does not widen the card');

  // Full health → by a real tap / click on the card's own button.
  const btn = card(K1).locator('.mnc-btn[data-action="health"]');
  await btn.scrollIntoViewIfNeeded();
  if (viewport.width < 500) await btn.tap(); else await btn.click();
  const hb = page.locator('#homeHealth .rec-adverts');
  await hb.waitFor({ state: 'visible', timeout: 10000 });
  check(await hb.getAttribute('data-status') === 'deviation', 'health panel: deviation');
  const hl = await lines(hb);
  check(hl.length === 2 && hl[0].level === 'warn' && hl[1].level === 'warn' && /every 12 h/.test(hl[1].text), 'health panel: same two deviations');
  check(hl.every(l => l.href === 'https://meshguide.dk/#/defaults') && hl[1].code === 'set flood.advert.interval 66', 'health panel: fix and link');
  check(await noOverflow(page, '#homeHealth .rec-adverts'), 'health panel check fits');
  if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/1076-${viewport.width}.png`, fullPage: true });
  check(errors.length === 0, 'no page errors' + (errors.length ? ': ' + errors.join(' | ') : ''));
  await ctx.close();
}

async function variant(browser, name, extra, assertFn) {
  console.log(`\n=== ${name} ===`);
  const { ctx, page, errors, card } = await open(browser, { width: 1280, height: 900 }, Object.assign({}, MESHGUIDE, extra));
  await assertFn(card(K2).locator('.rec-adverts'), page);
  check(errors.length === 0, 'no page errors' + (errors.length ? ': ' + errors.join(' | ') : ''));
  await ctx.close();
}

async function off(browser) {
  console.log('\n=== off: the fixture server config ===');
  const res = await fetch(BASE + '/api/config/client');
  const body = await res.json();
  check(!('nodes' in body), '/api/config/client has no nodes block while the check is off');
  const { ctx, page, errors, card } = await open(browser, { width: 375, height: 560 }, null);
  check(await card(K1).locator('.mnc-advert-row').count() === 2, 'the observed interval rows still render');
  check(await page.locator('.rec-adverts').count() === 0, 'no check on any card');
  const btn = card(K1).locator('.mnc-btn[data-action="health"]');
  await btn.scrollIntoViewIfNeeded();
  await btn.tap();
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
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
  try {
    await deviations(browser, { width: 1280, height: 900 });
    await deviations(browser, { width: 375, height: 560 });
    await variant(browser, 'floodIntervalHours 24: no deviation observed', { floodIntervalHours: 24 }, async (b) => {
      check(await b.getAttribute('data-status') === 'ok', 'repeater 02: ok');
      check(squash(await b.locator('.rec-adverts-summary').innerText()) === 'No deviation from the recommended advert settings observed', 'ok summary never says "matches"');
      const l = await lines(b);
      check(l[1].level === 'ok' && /about every 24 h \(observed\) — not in conflict with the recommendation/.test(l[1].text), 'flood: not in conflict');
      check(l[1].code === 'set flood.advert.interval 24', 'the recommendation comes from the config');
    });
    await variant(browser, 'minObservations 20: not enough data', { minObservations: 20 }, async (b) => {
      check(await b.getAttribute('data-status') === 'insufficient', 'repeater 02: insufficient');
      check(/Not enough data/.test(await b.locator('.rec-adverts-summary').innerText()), 'not-enough-data summary');
      const l = await lines(b);
      check(l[1].level === 'unknown' && /^Flood: not enough data \(\d+ adverts heard, 20 needed\)$/.test(squash(l[1].text)), `flood: not enough data ("${l[1] && l[1].text}")`);
    });
    await off(browser);
  } finally {
    await browser.close();
  }
  console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
