/**
 * #1643 — Wardriving tab: passive wardriving (discovery) section.
 *
 * The real /api/analytics/wardriving answer must carry the discovery
 * section; the page then shows the active-only note above the cards and the
 * "Passive wardriving (discovery)" section. A second pass adds long lists
 * and a fixed station to the real answer (page.route) to check "Show all",
 * the fixed-station table and that nothing overflows the page at 1280x800,
 * 768x1024, 375x560 and 360x640, light and dark, that the two discovery
 * tables fit a phone without a sideways swipe, with axe color-contrast on the
 * section. The 1h window says it is too short to tell fixed stations apart.
 * Only the local test server is contacted.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1643-passive-wardriving-e2e.js
 * Optional: SCREENSHOT_DIR=<dir> saves one screenshot per viewport/theme.
 */
'use strict';
const path = require('path');
const { chromium } = require('playwright');
const { AxeBuilder } = require('@axe-core/playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOTS = process.env.SCREENSHOT_DIR || '';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

function richDiscovery(real) {
  const repeaters = [];
  for (let i = 0; i < 12; i++) {
    repeaters.push({ pubkey: ('0' + (i + 1).toString(16)).slice(-2).repeat(32), name: 'E2E-1643 hilltop repeater with a long name ' + i, answers: 50 - i });
  }
  return Object.assign({}, real, {
    requests: 42, answers: 130,
    timeSeries: [{ t: '2026-12-24T08:00:00Z', requests: 10, answers: 30 }, { t: '2026-12-24T09:00:00Z', requests: 32, answers: 100 }],
    observers: [{ observerId: 'e2e1', observerName: 'E2E-1643 observer', iata: 'CPH', requests: 40 }],
    observerCount: 1,
    repeaters, repeaterCount: 12, unnamedAnswers: 3,
    fixedStationsChecked: true,
    fixedStations: [{ observerId: 'e2e2', observerName: 'E2E-1643 roof', filter: 4, requests: 288, intervalSeconds: 300, firstSeen: '2026-12-23T10:00:00Z', lastSeen: '2026-12-24T09:55:00Z' }],
    fixedStationRequests: 288, fixedStationMinHours: 3,
  });
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log('\n=== #1643 passive wardriving E2E against ' + BASE + ' ===');

  const probe = await browser.newContext();
  let real = null;
  await step('API: the wardriving answer carries the discovery section', async () => {
    const r = await probe.request.get(BASE + '/api/analytics/wardriving?window=24h');
    assert(r.ok(), 'status ' + r.status());
    real = (await r.json()).discovery;
    assert(real && typeof real === 'object', 'no discovery object');
    for (const k of ['requests', 'answers', 'timeSeries', 'observers', 'observerCount', 'repeaters', 'repeaterCount', 'unnamedAnswers', 'fixedStationsChecked', 'fixedStations', 'fixedStationRequests']) {
      assert(k in real, 'missing ' + k);
    }
    assert(real.fixedStationsChecked === true, '24h should check fixed stations');
    const r1 = await probe.request.get(BASE + '/api/analytics/wardriving?window=1h');
    assert((await r1.json()).discovery.fixedStationsChecked === false, '1h should not check fixed stations');
  });
  await probe.close();

  const variants = [
    { name: 'light 1280x800', theme: 'light', viewport: { width: 1280, height: 800 } },
    { name: 'dark 1280x800', theme: 'dark', viewport: { width: 1280, height: 800 } },
    { name: 'light 768x1024', theme: 'light', viewport: { width: 768, height: 1024 } },
    { name: 'light 375x560', theme: 'light', viewport: { width: 375, height: 560 } },
    { name: 'dark 375x560', theme: 'dark', viewport: { width: 375, height: 560 } },
    { name: 'light 360x640', theme: 'light', viewport: { width: 360, height: 640 } },
  ];
  for (const v of variants) {
    const context = await browser.newContext({ viewport: v.viewport, colorScheme: v.theme });
    await context.addInitScript((theme) => {
      try { localStorage.setItem('meshcore-theme', theme); } catch (_) {}
      // The boot theme-refresh re-renders the tab ~300 ms after the theme
      // config arrives; count it so the steps act on the final render.
      window.__e2eThemeRefresh = 0;
      window.addEventListener('theme-refresh', () => { window.__e2eThemeRefresh++; });
    }, v.theme);
    const page = await context.newPage();
    await page.route('**/api/analytics/wardriving?*', async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      if (/window=24h/.test(route.request().url())) body.discovery = richDiscovery(body.discovery || {});
      await route.fulfill({ response: res, json: body });
    });

    await step(v.name + ': note above the cards, section with lists and fixed stations', async () => {
      await page.goto(BASE + '/#/analytics?tab=wardriving&wdwin=24h', { waitUntil: 'load' });
      const section = page.locator('#wardrivingDiscovery');
      await page.waitForFunction(() => window.__e2eThemeRefresh >= 1, null, { timeout: 15000 });
      await section.waitFor({ timeout: 15000 });
      const note = page.locator('#wardrivingActiveOnly');
      assert(/active wardriving only/.test(await note.textContent()), 'note text');
      const noteBox = await note.boundingBox();
      const cardsBox = await page.locator('#wardrivingCards').boundingBox();
      assert(noteBox && cardsBox && noteBox.y < cardsBox.y, 'note is not above the cards');
      assert(/cannot show who/.test(await section.textContent()), 'section does not say it cannot show who');
      const reps = page.locator('#wardrivingDiscoveryRepeaters tbody tr');
      assert(await reps.count() === 11, 'top 10 + not-named row, got ' + await reps.count());
      // A late re-render collapses the list again: click until it stays open.
      let open = false;
      for (let attempt = 0; attempt < 3 && !open; attempt++) {
        await page.locator('#wardrivingDiscoveryRepeaters [data-wd-toggle]').click();
        open = await page.waitForFunction(() => document.querySelectorAll('#wardrivingDiscoveryRepeaters tbody tr').length === 13, null, { timeout: 2000 }).then(() => true, () => false);
      }
      assert(open, 'show all: 12 + not-named row, got ' + await reps.count());
      assert(/E2E-1643 roof/.test(await page.locator('#wardrivingFixedStations').textContent()), 'fixed station row');
      // N3: every column of the two discovery tables is on screen without a
      // sideways swipe, and no count is cut off.
      for (const id of ['wardrivingDiscoveryObservers', 'wardrivingDiscoveryRepeaters']) {
        const fit = await page.evaluate((id) => {
          const tbl = document.querySelector('#' + id + ' table');
          const wrap = tbl.parentElement;
          const right = Math.min(wrap.getBoundingClientRect().right, window.innerWidth);
          const bad = Array.from(tbl.querySelectorAll('th, td')).filter((c) =>
            c.getBoundingClientRect().right > right + 0.5 || (c.tagName === 'TD' && c.scrollWidth > c.clientWidth + 1));
          return { overflow: wrap.scrollWidth - wrap.clientWidth, bad: bad.map((c) => c.textContent.trim().slice(0, 24)) };
        }, id);
        assert(fit.overflow <= 0 && fit.bad.length === 0, id + ': needs a sideways swipe (' + fit.overflow + ' px; cut or off screen: ' + fit.bad.join(' | ') + ')');
      }
      const overflow = await page.evaluate(() => document.scrollingElement.scrollWidth - window.innerWidth);
      assert(overflow <= 0, 'page overflows by ' + overflow + 'px');
      await section.scrollIntoViewIfNeeded();
      const r = await new AxeBuilder({ page }).include('#wardrivingDiscovery').withRules(['color-contrast']).analyze();
      const bad = r.violations.flatMap((x) => x.nodes.map((n) => n.failureSummary || n.html));
      assert(bad.length === 0, 'axe color-contrast: ' + bad.join(' | '));
      if (SHOTS) await section.screenshot({ path: path.join(SHOTS, '1643-' + v.name.replace(/\W+/g, '-') + '.png') });
    });

    if (v.name === 'light 375x560') {
      await step(v.name + ': 1h says the window is too short to tell fixed stations apart', async () => {
        await page.locator('button[data-wdwin="1h"]').click();
        await page.waitForFunction(() => /too short to tell fixed stations apart/.test((document.getElementById('wardrivingDiscovery') || {}).textContent || ''), null, { timeout: 15000 });
        assert(await page.locator('#wardrivingFixedStations').count() === 0, 'fixed station table on 1h');
      });
    }
    await context.close();
  }

  await browser.close();
  console.log(`\n=== ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
