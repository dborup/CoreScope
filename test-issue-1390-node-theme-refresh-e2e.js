#!/usr/bin/env node
/* #1390: a theme-refresh on a node's full page must not swallow a tap.
 *
 * Every cold load emits theme-changed, and app.js turns it into
 * theme-refresh 300 ms later. The node page rebuilt itself on it, also when
 * it had been drawn after the change, and a press that was down at that
 * moment gave no click. The page's theme-refresh events are held back here
 * (an init script registers first on window) and let go by the step, so the
 * press is always down when the refresh runs, on any machine.
 *
 * At 375x560 (touch) and 1280x800 (mouse), on the station card's thumbnail:
 *   1. drawn with the server config in place: the boot refresh leaves the
 *      page's elements alone, and the press opens the gallery;
 *   2. the server config arrives after the page was drawn: the page renders
 *      again, but only after the press is released; the press opens the
 *      gallery, which stays open over the re-render;
 *   3. a press that is never released holds the re-render for a second only.
 * At 1280x800 also:
 *   4. a real customizer colour change re-colours the page, and a
 *      timestamp-mode change re-renders it.
 *
 * The claim config, /station, /antenna and the photo are answered by
 * Playwright (the CI server runs with antenna claims off). Nothing is
 * written to the server.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1390-node-theme-refresh-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const THUMB = '[data-testid="station-card-thumb"]';
const GALLERY = '[data-testid="station-card-gallery"]';
const PHOTOS = ['000000000000a001', '000000000000a002'];

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
const json = (body) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });

const VIEWPORTS = [
  { name: '375x560 touch', viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true },
  { name: '1280x800', viewport: { width: 1280, height: 800 }, hasTouch: false, isMobile: false },
];

// Holds every theme-refresh until letRefreshGo(); the last one held is let
// go, with its detail, as the app would have sent it.
function holdRefreshes() {
  window.__held1390 = null;
  let through = false;
  window.addEventListener('theme-refresh', (e) => {
    if (through) return;
    e.stopImmediatePropagation();
    window.__held1390 = { detail: e.detail, configured: !!(window._customizerV2 && window._customizerV2.initDone) };
  });
  window.__letGo1390 = () => {
    const h = window.__held1390;
    window.__held1390 = null;
    through = true;
    window.dispatchEvent(new CustomEvent('theme-refresh', { detail: h.detail }));
    through = false;
  };
}

(async () => {
  let browser;
  try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  } catch (e) {
    if (process.env.CHROMIUM_REQUIRE === '1') { console.error('Chromium unavailable: ' + e.message); process.exit(1); }
    console.log('SKIP: Chromium unavailable: ' + e.message); process.exit(0);
  }
  const nodes = (await (await fetch(BASE + '/api/nodes?limit=500')).json()).nodes || [];
  const PK = (nodes.find((n) => n.role === 'repeater' && n.lat && n.lon) || {}).public_key;
  assert(PK, 'the fixture needs a positioned repeater');

  // openNode cold loads the node page. themeLate: the theme config is
  // answered only after the page is drawn; else the node only after it.
  async function openNode(vp, { themeLate } = {}) {
    const ctx = await browser.newContext({ viewport: vp.viewport, hasTouch: vp.hasTouch, isMobile: vp.isMobile });
    const page = await ctx.newPage();
    page.setDefaultTimeout(15000);
    page.on('pageerror', (e) => console.error('[pageerror]', e.message));
    await page.addInitScript(holdRefreshes);
    let drawn, configured;
    const isDrawn = new Promise((r) => { drawn = r; }), isConfigured = new Promise((r) => { configured = r; });
    await page.route((u) => u.pathname.startsWith('/api/'), async (r) => {
      const p = new URL(r.request().url()).pathname;
      try {
        if (p === '/api/antenna-claims/config') return await r.fulfill(json({ enabled: true, detailsEnabled: true, photosEnabled: true }));
        if (p === '/api/account/config') return await r.fulfill(json({ enabled: false, available: false }));
        if (p === '/api/nodes/' + PK + '/station') return await r.fulfill(json({ details: { antennaType: 'omni' }, approvedAt: 1,
          photos: PHOTOS.map((id) => ({ id, width: 1600, height: 1200, approvedAt: 1 })), coverPhotoId: PHOTOS[0] }));
        if (p === '/api/nodes/' + PK + '/antenna') return await r.fulfill(json({ antennaM: 12, antennaSource: 'owner', assumed: false }));
        if (p.includes('/photo/')) return await r.fulfill({ status: 200, contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="12"/>' });
        if (p === '/api/config/theme' && themeLate) await isDrawn;
        if (p === '/api/nodes/' + PK && !themeLate) await isConfigured;
        await r.continue();
      } catch (_) { /* the context closed while this was held */ }
    });
    await page.goto(BASE + '/#/nodes/' + PK, { waitUntil: 'domcontentloaded' });
    if (!themeLate) {
      await page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone);
      configured();
    }
    await page.waitForSelector(THUMB);
    await page.waitForFunction((s) => document.querySelector(s + ' img').complete, THUMB);
    // The elements on screen: a re-render replaces them.
    await page.evaluate(() => { window.__btn1390 = document.getElementById('copyUrlBtn'); });
    drawn();
    await page.waitForFunction(() => window.__held1390 && window.__held1390.configured);
    return { ctx, page };
  }
  const rerendered = (page) => page.evaluate(() => document.getElementById('copyUrlBtn') !== window.__btn1390);
  const galleryOpen = (page) => page.locator(GALLERY + '[open]').count().then((n) => n === 1);

  // press puts a finger (or the mouse button) down on the thumbnail and
  // answers the function that lifts it.
  async function press(ctx, page, vp) {
    const thumb = page.locator(THUMB);
    await thumb.evaluate((e) => e.scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(100);
    const b = await thumb.boundingBox();
    const x = b.x + b.width / 2, y = b.y + b.height / 2;
    await page.evaluate(() => { window.__down1390 = false; window.addEventListener('pointerdown', () => { window.__down1390 = true; }, { once: true, capture: true }); });
    let lift;
    if (vp.hasTouch) {
      const cdp = await ctx.newCDPSession(page);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      lift = () => cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } else {
      await page.mouse.move(x, y);
      await page.mouse.down();
      lift = () => page.mouse.up();
    }
    await page.waitForFunction(() => window.__down1390);
    return lift;
  }

  console.log('\n=== #1390 theme-refresh on the node page against ' + BASE + ' ===\n');

  for (const vp of VIEWPORTS) {
    await step(vp.name + ': drawn after the theme was applied: the boot refresh leaves the page alone, and a press over it opens the gallery', async () => {
      const { ctx, page } = await openNode(vp);
      const lift = await press(ctx, page, vp);
      await page.evaluate(() => window.__letGo1390());
      await page.waitForTimeout(250);
      await lift();
      await page.waitForSelector(GALLERY + '[open]', { timeout: 3000 }).catch(() => {});
      assert(await galleryOpen(page), 'the press gave no click');
      await page.waitForTimeout(1200); // past the longest wait for a press
      assert(!(await rerendered(page)), 'the boot refresh rendered the page again');
      await ctx.close();
    });

    await step(vp.name + ': the server config after the page was drawn: the re-render waits for the press, which opens the gallery', async () => {
      const { ctx, page } = await openNode(vp, { themeLate: true });
      const lift = await press(ctx, page, vp);
      await page.evaluate(() => window.__letGo1390());
      await page.waitForTimeout(250);
      const during = await rerendered(page);
      await lift();
      await page.waitForSelector(GALLERY + '[open]', { timeout: 3000 }).catch(() => {});
      assert(await galleryOpen(page), 'the press gave no click');
      assert(!during, 'the page rendered again under the press');
      await page.waitForFunction(() => document.getElementById('copyUrlBtn') !== window.__btn1390, null, { timeout: 5000 })
        .catch(() => { throw new Error('the late config never reached the page'); });
      assert(await galleryOpen(page), 'the re-render closed the gallery');
      await ctx.close();
    });

    await step(vp.name + ': a press that is not released holds the re-render for a second only', async () => {
      const { ctx, page } = await openNode(vp, { themeLate: true });
      await press(ctx, page, vp);
      await page.evaluate(() => window.__letGo1390());
      await page.waitForFunction(() => document.getElementById('copyUrlBtn') !== window.__btn1390, null, { timeout: 5000 })
        .catch(() => { throw new Error('the page never rendered again'); });
      await ctx.close();
    });
  }

  await step('1280x800: a customizer colour change re-colours the page; a timestamp-mode change renders it again', async () => {
    const { ctx, page } = await openNode(VIEWPORTS[1]);
    await page.evaluate(() => { window.__letGo1390(); window._customizerV2.setOverride('nodeColors', 'repeater', '#123456'); });
    await page.waitForFunction(() => window.__held1390);
    assert(!(await rerendered(page)), 'rendered again before the refresh');
    await page.evaluate(() => window.__letGo1390());
    await page.waitForFunction(() => document.getElementById('copyUrlBtn') !== window.__btn1390, null, { timeout: 5000 })
      .catch(() => { throw new Error('the colour change did not render the page again'); });
    assert(await page.evaluate(() => /#123456|rgb\(18, 52, 86\)/.test(document.querySelector('#nodeFullBody .node-full-card').innerHTML)), 'the role badge kept the old colour');
    await page.evaluate(() => { window.__btn1390 = document.getElementById('copyUrlBtn'); window.dispatchEvent(new CustomEvent('timestamp-mode-changed')); window.__letGo1390(); });
    await page.waitForFunction(() => document.getElementById('copyUrlBtn') !== window.__btn1390, null, { timeout: 5000 })
      .catch(() => { throw new Error('the timestamp mode did not render the page again'); });
    await ctx.close();
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
