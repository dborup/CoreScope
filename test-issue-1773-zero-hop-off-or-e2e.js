/**
 * E2E #1773: zero-hop "off or every 240 min" (nodes.recommendedAdverts
 * zeroHopAllowOff) with its own source (zeroHopSourceName / zeroHopSourceUrl),
 * on the My Mesh card and in Full health, against the CI fixture's #245 seed
 * repeaters (test-fixtures/seed-245-advert-intervals.sql):
 *   245e2e...01 "Advert Interval E2E": flood every 12 h, zero-hop every 2 h
 *   245e2e...02 "Flood Only Interval E2E": flood every 24 h, no zero-hop
 * The fixture server has no config.json, so the block is added to the real
 * /api/config/client response as the server ships it; the backfill status is
 * set to "complete" on the real responses, so a deviation is certain.
 *   - zeroHopAllowOff, 240 min, flood 12 h: repeater 02 (zero-hop off, flood
 *     in order) is "no deviation observed", its zero-hop line "No zero-hop
 *     adverts heard — not in conflict" with "off or every 240 min", credited
 *     to the zero-hop source and its link (markup in the name shown as text);
 *     the flood line credits the shared source. Repeater 01 (zero-hop every
 *     2 h) still differs, with the fix set advert.interval 240.
 *   - a zero-hop name without a URL is text only: no link on that line,
 *     never the shared one.
 *   - with the fold open (card and Full health) at 375x560 nothing scrolls
 *     sideways with the longer text.
 * At 1280x800 and at 375x560 (touch).
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-issue-1773-zero-hop-off-or-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
const { openMyMeshCards } = require('./tests/e2e-my-mesh-card');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const K1 = '245e2e0000000000000000000000000000000000000000000000000000000001';
const K2 = '245e2e0000000000000000000000000000000000000000000000000000000002';
const SOURCE_URL = 'https://guide.example/advert-defaults';
const ZERO_URL = 'https://zero.example/zero-hop';
const ZERO_NAME = 'Zero <b>guide</b> & co';
const REC = {
  enabled: true, zeroHopIntervalMinutes: 240, floodIntervalHours: 12, floodIntervalMinHours: 12, floodIntervalMaxHours: 12,
  minObservations: 3, tolerancePercent: 10, sourceName: 'Example guide', sourceUrl: SOURCE_URL,
  zeroHopAllowOff: true, zeroHopSourceName: ZERO_NAME, zeroHopSourceUrl: ZERO_URL,
};

let failures = 0;
function check(c, m) { if (!c) { failures++; console.log('  ❌ ' + m); } else console.log('  ✅ ' + m); }
const squash = s => String(s || '').replace(/\s+/g, ' ').trim();
const phone = viewport => viewport.width < 500;

async function open(browser, viewport, rec) {
  const ctx = await browser.newContext({ viewport, isMobile: phone(viewport), hasTouch: phone(viewport) });
  await ctx.route(/^https:\/\/(guide|zero)\.example\//, route => route.fulfill({ contentType: 'text/html', body: '<title>guide</title>' }));
  await ctx.addInitScript(([k1, k2]) => {
    localStorage.setItem('meshcore-user-level', 'experienced');
    localStorage.setItem('meshcore-my-nodes', JSON.stringify([
      { pubkey: k1, name: 'Advert Interval E2E', addedAt: '2026-12-01T00:00:00Z' },
      { pubkey: k2, name: 'Flood Only Interval E2E', addedAt: '2026-12-01T00:00:00Z' },
    ]));
    window.__lastThemeChange = 0;
    window.addEventListener('theme-changed', () => { window.__lastThemeChange = performance.now(); });
  }, [K1, K2]);
  await ctx.route('**/api/config/client', async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    body.nodes = { recommendedAdverts: rec };
    await route.fulfill({ response: res, body: JSON.stringify(body) });
  });
  const complete = async (route, each) => {
    const res = await route.fetch();
    const body = await res.json();
    each(body);
    await route.fulfill({ response: res, body: JSON.stringify(body) });
  };
  await ctx.route(/\/api\/nodes\/[0-9a-f]+\/health\?include=advertIntervals/, route => complete(route, b => { if (b.advertRouteBackfill) b.advertRouteBackfill.status = 'complete'; }));
  await ctx.route('**/api/my-mesh/summary', route => complete(route, b => (b.nodes || []).forEach(n => { if (n.advertRouteBackfill) n.advertRouteBackfill.status = 'complete'; })));
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => performance.now() - window.__lastThemeChange > 1000 &&
    document.querySelectorAll('.my-node-card .rec-adverts').length === 2, null, { timeout: 20000, polling: 100 });
  if (viewport.width <= 768) await openMyMeshCards(page);
  return { ctx, page, errors, card: k => page.locator(`.my-node-card[data-key="${k}"]`) };
}

async function lines(block) {
  return block.locator('.rec-adverts-line').evaluateAll(els => els.map(el => ({
    cls: el.dataset.class, level: el.dataset.level, text: el.querySelector('.rec-adverts-text').textContent,
    fix: el.querySelector('.rec-adverts-fix').textContent, code: el.querySelector('code').textContent,
    href: (el.querySelector('a') || {}).href || null, visible: el.checkVisibility(),
  })));
}

async function tapOrClick(viewport, loc) {
  await loc.scrollIntoViewIfNeeded();
  if (phone(viewport)) await loc.tap(); else await loc.click();
}

// Nothing on the page scrolls sideways, and no check line is wider than its box.
async function noSidewaysScroll(page) {
  return page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth &&
    [...document.querySelectorAll('.rec-adverts, .rec-adverts-line, .my-node-card')].every(el => el.scrollWidth <= el.clientWidth + 1));
}

async function offOrInterval(browser, viewport) {
  console.log(`\n=== off or every 240 min, own zero-hop source, at ${viewport.width}x${viewport.height} ===`);
  const { ctx, page, errors, card } = await open(browser, viewport, REC);
  const b2 = card(K2).locator('.rec-adverts');
  check(await b2.getAttribute('data-status') === 'ok', 'repeater 02 (zero-hop off, flood every 24 h, 12 h recommended): ok');
  check(squash(await b2.locator('summary').innerText()) === 'Advert settings: no deviation observed', `repeater 02 summary: "${squash(await b2.locator('summary').innerText())}"`);
  await tapOrClick(viewport, b2.locator('summary'));
  await page.waitForFunction(k => document.querySelector(`.my-node-card[data-key="${k}"] .rec-adverts`).open, K2, { timeout: 5000 });
  const l2 = await lines(b2);
  check(l2.length === 2 && l2.every(l => l.visible), 'both lines visible once opened');
  check(l2[0].cls === 'zero_hop' && l2[0].level === 'ok' && squash(l2[0].text) === 'No zero-hop adverts heard — not in conflict with the recommendation', `zero-hop line: "${l2[0] && l2[0].text}"`);
  check(squash(l2[0].fix) === `Recommended by ${ZERO_NAME}: off or every 240 min · set advert.interval 240`, `zero-hop fix: "${l2[0] && squash(l2[0].fix)}"`);
  check(l2[0].href === ZERO_URL, 'the zero-hop line links its own source');
  check(await b2.locator('.rec-adverts-line[data-class="zero_hop"] b').count() === 0, 'markup in the zero-hop name is text, not HTML');
  check(l2[1].cls === 'flood' && l2[1].level === 'ok' && l2[1].href === SOURCE_URL && /^Recommended by Example guide: every 12 h/.test(squash(l2[1].fix)), 'the flood line credits the shared source');
  check(await noSidewaysScroll(page), `no sideways scroll with the fold open at ${viewport.width}px`);

  const b1 = card(K1).locator('.rec-adverts');
  check(await b1.getAttribute('data-status') === 'deviation' && squash(await b1.locator('summary').innerText()) === 'Advert settings: 1 differs from recommended', 'repeater 01 (zero-hop every 2 h): 1 differs');
  await tapOrClick(viewport, b1.locator('summary'));
  const l1 = await lines(b1);
  check(l1[0].level === 'warn' && squash(l1[0].text) === 'Zero-hop advert about every 2 h (observed) — more often than recommended' && l1[0].code === 'set advert.interval 240', `repeater 01 zero-hop: "${l1[0] && l1[0].text}" · ${l1[0] && l1[0].code}`);
  check(await noSidewaysScroll(page), 'no sideways scroll with both folds open');

  // Full health uses the same check.
  await tapOrClick(viewport, card(K2).locator('.mnc-btn[data-action="health"]'));
  const hb = page.locator('#homeHealth .rec-adverts');
  await hb.waitFor({ state: 'visible', timeout: 10000 });
  check(await hb.getAttribute('data-status') === 'ok', 'Full health: no deviation observed');
  await tapOrClick(viewport, hb.locator('summary'));
  const hl = await lines(hb);
  check(hl[0].visible && hl[0].href === ZERO_URL && /off or every 240 min/.test(hl[0].fix), 'Full health: off or every 240 min, own source');
  check(await noSidewaysScroll(page), 'no sideways scroll with the Full health fold open');
  if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/1773-${viewport.width}.png`, fullPage: true });
  check(errors.length === 0, 'no page errors' + (errors.length ? ': ' + errors.join(' | ') : ''));
  await ctx.close();
}

async function nameWithoutUrl(browser, viewport) {
  console.log(`\n=== a zero-hop name without a URL, at ${viewport.width}x${viewport.height} ===`);
  const rec = Object.assign({}, REC, { zeroHopSourceName: 'Zero guide' });
  delete rec.zeroHopSourceUrl;
  const { ctx, page, errors, card } = await open(browser, viewport, rec);
  const b2 = card(K2).locator('.rec-adverts');
  await tapOrClick(viewport, b2.locator('summary'));
  const l = await lines(b2);
  check(l[0].href === null && squash(l[0].fix) === 'Recommended by Zero guide: off or every 240 min · set advert.interval 240', `zero-hop line has no link: "${l[0] && squash(l[0].fix)}"`);
  check(l[1].href === SOURCE_URL, 'the flood line keeps the shared link');
  check(errors.length === 0, 'no page errors' + (errors.length ? ': ' + errors.join(' | ') : ''));
  await ctx.close();
}

(async () => {
  console.log('E2E #1773 against ' + BASE);
  const pre = await (await fetch(`${BASE}/api/nodes/${K2}/health?include=advertIntervals`)).json();
  const ai = pre.advertIntervals || {};
  check(ai.flood && ai.flood.interval_s === 86400 && ai.zero_hop && !(ai.zero_hop.samples > 0),
    'fixture precondition: repeater 02 floods every 24 h and has no zero-hop advert (seed-245-advert-intervals.sql applied)');
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
  try {
    for (const viewport of [{ width: 1280, height: 800 }, { width: 375, height: 560 }]) {
      await offOrInterval(browser, viewport);
      await nameWithoutUrl(browser, viewport);
    }
  } finally {
    await browser.close();
  }
  console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
