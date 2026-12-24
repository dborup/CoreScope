/**
 * E2E (#1055 follow-up): Live fullscreen keeps the map credit at the bottom.
 *
 * live.js publishes the VCR bar's height as --vcr-bar-height, and the map
 * credit (#liveMap .leaflet-bottom), the feed and the Moments sit on it.
 * Fullscreen hides the bar (display:none), so it measures 0, and the old
 * `|| 58` fallback published 58px: the credit floated 58px above the map's
 * bottom edge, where the bar used to be. A hidden bar must publish 0, and
 * leaving fullscreen must publish the bar's real height again.
 *
 * At 1440x900 (desktop) and 375x560 (touch):
 *   1. Normal Live: the credit's bottom edge sits on the VCR bar's top edge.
 *   2. Fullscreen (button): the credit's bottom edge is the map's bottom
 *      edge (±2 px), --vcr-bar-height is 0px, and the Moments bar and the
 *      feed (when shown) end above the credit's top edge.
 *   3. Leaving fullscreen: the credit sits right above the VCR bar again
 *      and --vcr-bar-height is the bar's height.
 *   4. A cold start with fullscreen saved: the credit is at the bottom.
 *   5. Without ResizeObserver, the toggle alone republishes the height
 *      (the explicit publish() call in setFullscreen).
 * Kiosk (#/live?kiosk=1, 1440x900): --vcr-bar-height stays 0px and the
 * credit stays inside the safe inset above the map's bottom edge.
 *
 * Moments come from the moments block added to /api/config/client by
 * interception, a stubbed /api/moments and a page.routeWebSocket socket, as
 * in test-881-live-moments-e2e.js.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-1055-live-credit-fullscreen-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)

const BASE = process.env.BASE_URL || 'http://localhost:13581';
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname)) throw new Error('local server only');

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.message || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
const near = (a, b, tol) => Math.abs(a - b) <= (tol == null ? 2 : tol);

const VIEW = 'lat=55.3&lon=9.6&zoom=9';
const PK = (c) => c.repeat(64);
const REST = [
  { id: 'rest-1', kind: 'back_online', at: new Date(Date.now() - 600000).toISOString(), silentHours: 37,
    node: { publicKey: PK('b'), name: 'E2E-1055 back', role: 'repeater', lat: 55.1, lon: 9.1 } },
];

async function open(browser, opts) {
  const ctx = await browser.newContext(Object.assign({ viewport: opts.viewport },
    opts.touch ? { hasTouch: true, isMobile: true } : {}));
  await ctx.route(/\/api\/config\/client(\?|$)/, async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    body.moments = { enabled: true, historySize: 50 };
    await route.fulfill({ response: res, json: body });
  });
  await ctx.route(/\/api\/moments(\?|$)/, (route) => route.fulfill({ json: { moments: REST } }));
  await ctx.routeWebSocket(/.*/, () => {});
  if (opts.noResizeObserver) await ctx.addInitScript(() => { window.ResizeObserver = undefined; });
  if (opts.fullscreenSaved) await ctx.addInitScript(() => { try { localStorage.setItem('live-fullscreen', 'true'); } catch (_) {} });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message)));
  return { ctx, page, errors };
}

async function gotoLive(page, hash, moments) {
  await page.goto(BASE + '/?r=' + Date.now() + '#/live?' + hash, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window._liveGetMap && window._liveGetMap() &&
    document.querySelector('#liveMap .leaflet-control-attribution'), null, { timeout: 20000 });
  if (moments) await page.waitForFunction(() => window._liveMoments && window._liveMoments(), null, { timeout: 10000 });
  await settle(page);
}

// settle: two frames, so a ResizeObserver callback and its layout land.
async function settle(page) {
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await page.waitForTimeout(150);
}

async function geometry(page) {
  return page.evaluate(() => {
    const rect = (el) => {
      if (!el || !el.getClientRects().length) return null;
      const r = el.getBoundingClientRect();
      return r.width && r.height ? { top: r.top, bottom: r.bottom, height: r.height } : null;
    };
    const page = document.querySelector('.live-page');
    return {
      fullscreen: document.body.classList.contains('live-fullscreen'),
      map: rect(document.getElementById('liveMap')),
      credit: rect(document.querySelector('#liveMap .leaflet-control-attribution')),
      vcr: rect(document.getElementById('vcrBar')),
      moments: rect(document.querySelector('.live-moments-bar')),
      feed: rect(document.getElementById('liveFeed')),
      published: page ? page.style.getPropertyValue('--vcr-bar-height') : null,
      safeInset: (() => {
        // --kiosk-safe-inset is a length like 3vmin; resolve it through a probe.
        const probe = document.createElement('div');
        probe.style.cssText = 'position:absolute;visibility:hidden;height:var(--kiosk-safe-inset, 0px)';
        document.body.appendChild(probe);
        const v = probe.getBoundingClientRect().height;
        probe.remove();
        return v;
      })(),
    };
  });
}

async function toggleFullscreen(page, touch) {
  if (touch) await page.tap('#liveFullscreenToggle');
  else await page.click('#liveFullscreenToggle');
  await settle(page);
}

function assertAboveBar(g, label) {
  assert(g.vcr, label + ': the VCR bar is shown');
  assert(g.credit, label + ': the credit is shown');
  assert(near(g.credit.bottom, g.vcr.top), label + ': credit bottom ' + g.credit.bottom + ' is not on the VCR bar top ' + g.vcr.top);
  assert(g.published === Math.ceil(g.vcr.height) + 'px', label + ': --vcr-bar-height ' + g.published + ' is not the bar height ' + g.vcr.height);
}

function assertAtBottom(g, label) {
  assert(g.fullscreen, label + ': body.live-fullscreen is set');
  assert(!g.vcr, label + ': the VCR bar is hidden');
  assert(g.credit && g.map, label + ': credit and map are shown');
  assert(near(g.credit.bottom, g.map.bottom), label + ': credit bottom ' + g.credit.bottom + ' is not the map bottom ' + g.map.bottom +
    ' (published ' + g.published + ')');
  assert(g.published === '0px', label + ': --vcr-bar-height is ' + g.published + ', not 0px');
}

function assertOverlaysClear(g, label) {
  assert(g.moments, label + ': the Moments bar is shown');
  assert(g.moments.bottom <= g.credit.top + 0.5, label + ': Moments bottom ' + g.moments.bottom + ' covers the credit top ' + g.credit.top);
  if (g.feed) assert(g.feed.bottom <= g.credit.top + 0.5, label + ': feed bottom ' + g.feed.bottom + ' covers the credit top ' + g.credit.top);
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log('\n=== #1055 Live fullscreen map credit E2E against ' + BASE + ' ===');

  const sizes = [
    { tag: '1440x900', viewport: { width: 1440, height: 900 } },
    { tag: '375x560', viewport: { width: 375, height: 560 }, touch: true },
  ];

  for (const s of sizes) {
    const h = await open(browser, s);
    await step('[' + s.tag + '] normal Live: credit sits right above the VCR bar', async () => {
      await gotoLive(h.page, VIEW, true);
      const g = await geometry(h.page);
      assert(!g.fullscreen, 'starts outside fullscreen');
      assertAboveBar(g, 'normal');
      assertOverlaysClear(g, 'normal');
    });
    await step('[' + s.tag + '] fullscreen: credit at the map bottom, Moments and feed clear it', async () => {
      await toggleFullscreen(h.page, s.touch);
      const g = await geometry(h.page);
      assertAtBottom(g, 'fullscreen');
      assertOverlaysClear(g, 'fullscreen');
    });
    await step('[' + s.tag + '] leaving fullscreen: credit right above the VCR bar again', async () => {
      await toggleFullscreen(h.page, s.touch);
      const g = await geometry(h.page);
      assert(!g.fullscreen, 'fullscreen is off');
      assertAboveBar(g, 'after fullscreen');
      assertOverlaysClear(g, 'after fullscreen');
    });
    await step('[' + s.tag + '] no page errors', async () => {
      assert(h.errors.length === 0, h.errors.join(' | '));
    });
    await h.ctx.close();

    const cold = await open(browser, Object.assign({ fullscreenSaved: true }, s));
    await step('[' + s.tag + '] cold start with fullscreen saved: credit at the map bottom', async () => {
      await gotoLive(cold.page, VIEW, true);
      const g = await geometry(cold.page);
      assertAtBottom(g, 'cold fullscreen');
      assertOverlaysClear(g, 'cold fullscreen');
    });
    await step('[' + s.tag + '] cold start, leaving fullscreen: credit above the VCR bar', async () => {
      await toggleFullscreen(cold.page, s.touch);
      assertAboveBar(await geometry(cold.page), 'cold exit');
    });
    await cold.ctx.close();
  }

  {
    const h = await open(browser, { viewport: { width: 1440, height: 900 }, noResizeObserver: true });
    await step('[1440x900, no ResizeObserver] the toggle itself republishes the height both ways', async () => {
      await gotoLive(h.page, VIEW, true);
      assertAboveBar(await geometry(h.page), 'no-RO normal');
      await toggleFullscreen(h.page, false);
      assertAtBottom(await geometry(h.page), 'no-RO fullscreen');
      await toggleFullscreen(h.page, false);
      assertAboveBar(await geometry(h.page), 'no-RO exit');
    });
    await h.ctx.close();
  }

  {
    const h = await open(browser, { viewport: { width: 1440, height: 900 } });
    await step('[1440x900] kiosk unchanged: 0px published, credit inside the safe inset', async () => {
      await gotoLive(h.page, 'kiosk=1&' + VIEW, false);
      const g = await geometry(h.page);
      assert(g.published === '0px', 'kiosk --vcr-bar-height is ' + g.published);
      assert(!g.vcr, 'kiosk hides the VCR bar');
      assert(g.credit && g.map, 'kiosk shows the credit');
      assert(g.safeInset > 0, 'kiosk safe inset resolved, got ' + g.safeInset);
      assert(near(g.credit.bottom, g.map.bottom - g.safeInset), 'kiosk credit bottom ' + g.credit.bottom +
        ' is not the map bottom ' + g.map.bottom + ' minus the safe inset ' + g.safeInset);
    });
    await h.ctx.close();
  }

  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
