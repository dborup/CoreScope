#!/usr/bin/env node
/**
 * E2E (#1111 M3): the "Lifted conditions now" badge on the Map and Live
 * pages (public/propagation-badge.js), against a running server with
 * GET /api/analytics/propagation/now stubbed (the fixture has no live
 * ingest, so the real answer is always "unknown") and the WebSocket muted.
 *
 * Asserts:
 *   1. Map and Live at 1280x800 and 375x560 (touch), light and dark, with
 *      the endpoint answering "lifted": the badge shows "Lifted conditions
 *      · N long links" (phone Map: "Lifted · N links", not cut off), is one
 *      link of at least 44 px to #/analytics?tab=propagation&pwin=24h, lies
 *      inside the viewport, is the topmost element at its centre, and
 *      overlaps no visible control: Leaflet controls, map buttons, the
 *      settings panel, the Live header, the VCR bar, the bottom nav, the
 *      top nav. Also with the Map's time machine open, the path profile
 *      open, and Live in fullscreen. While the path profile's hint holds
 *      the same spot, and while a map popup is open, the badge steps aside;
 *      on a phone it hides while Live's controls panel is open.
 *   2. "normal", "unknown" and a failing request: no badge on either page.
 *   3. Request budget, with Playwright's clock: one request on the first
 *      mount, the next 10 minutes later, none when Map hands over to Live
 *      in between (one answer for both), none while the page is hidden
 *      (30 minutes), one when it becomes visible again, then every 10
 *      minutes. Leaving the pages stops polling.
 *   4. Tapping the badge opens the Propagation tab's last 24 hours.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-1111-lifted-badge-e2e.js
 *   E2E_SHOTS=/some/dir also writes screenshots.
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const fs = require('fs');
const path = require('path');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname)) throw new Error('local server only');
const SHOTS = process.env.E2E_SHOTS || '';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const NOW = /\/api\/analytics\/propagation\/now(\?|$)/;
const HREF = '#/analytics?tab=propagation&pwin=24h';
const THRESHOLDS = { minPackets: 10, minHubEdges: 5, hubDrop: 2, slotMinutes: 10, staleMinutes: 15 };
function answer(state, hubEdges) {
  return { lifted: state === 'lifted', state, windowMinutes: 60, packets: state === 'lifted' ? 42 : 3,
    hubEdges: hubEdges == null ? 12 : hubEdges, thresholds: THRESHOLDS, evaluatedAt: '2026-12-22T12:00:00Z' };
}

// open makes a context with the endpoint stubbed (h.state: 'lifted',
// 'normal', 'unknown' or 'error'), requests counted, a controllable
// document.hidden and optionally Playwright's clock.
async function open(browser, o) {
  const touch = !!o.touch;
  const ctx = await browser.newContext({ viewport: { width: o.w, height: o.h }, isMobile: touch, hasTouch: touch,
    colorScheme: o.theme || 'light', deviceScaleFactor: 1, reducedMotion: 'reduce' });
  await ctx.routeWebSocket(/.*/, () => {});
  const h = { ctx, state: o.state || 'lifted', requests: 0, errors: [] };
  await ctx.route(NOW, async (route) => {
    h.requests++;
    if (h.state === 'hang') return; // never answered
    if (h.state === 'error') return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"x"}' });
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(answer(h.state, o.edges)) });
  });
  if (o.tools) {
    // The Map's path profile and predicted reach, as their suites offer them.
    await ctx.route('**/api/config/client', async (route) => {
      const response = await route.fetch();
      const config = await response.json();
      config.dhm = { enabled: true, url: '/api/map/dhm/wms', layer: 'dhm_terraen_skyggekort', minZoom: 7, maxZoom: 19, profile: true };
      config.coverage = { enabled: true };
      await route.fulfill({ response, json: config });
    });
    await ctx.route((u) => new URL(u).pathname === '/api/terrain/profile', (route) => route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'path too long', maxPathKm: 80 }) }));
    await ctx.route((u) => new URL(u).pathname === '/api/map/dhm/wms', (route) => route.abort());
  }
  await ctx.addInitScript(() => {
    window.__hidden1111 = false;
    // The first-visit tips lie over the map for a while; they are not controls.
    ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.__hidden1111 });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (window.__hidden1111 ? 'hidden' : 'visible') });
  });
  const page = await ctx.newPage();
  h.page = page;
  page.on('pageerror', (e) => h.errors.push(String(e.message)));
  if (o.clock) await page.clock.install();
  h.setHidden = (x) => page.evaluate((v) => { window.__hidden1111 = v; document.dispatchEvent(new Event('visibilitychange')); }, x);
  h.settle = async () => { for (let i = 0; i < 8; i++) await page.waitForTimeout(50); };
  return h;
}

async function gotoPage(h, hash) {
  await h.page.goto(BASE + '/' + hash, { waitUntil: 'domcontentloaded' });
  if (hash.startsWith('#/map')) await h.page.waitForSelector('#map-wrap .leaflet-control-zoom', { timeout: 20000 });
  else await h.page.waitForSelector('.live-page #liveHeader', { timeout: 20000 });
  await h.page.waitForTimeout(600);
  // Dismiss first-visit hints so they are not counted as controls.
  await h.page.evaluate(() => document.querySelectorAll('.gesture-hint-dismiss, .gesture-hint button').forEach((b) => b.click()));
  await h.page.waitForTimeout(200);
}

const shown = (page) => page.evaluate(() => {
  const b = document.querySelector('.prop-badge');
  if (!b || b.hidden) return false;
  const cs = getComputedStyle(b), r = b.getBoundingClientRect();
  return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
});

// geometry checks the badge against every visible control. Map content
// (markers, popups, tiles) inside Leaflet's panes is not a control.
const geometry = (page) => page.evaluate(() => {
  const b = document.querySelector('.prop-badge');
  const r = b.getBoundingClientRect();
  const vis = (e) => {
    const x = e.getBoundingClientRect();
    if (x.width < 1 || x.height < 1) return false;
    for (let n = e; n && n.nodeType === 1; n = n.parentElement) {
      const cs = getComputedStyle(n);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
    }
    return x.right > 0 && x.bottom > 0 && x.left < innerWidth && x.top < innerHeight;
  };
  const sel = 'a, button, input, select, textarea, [role="button"], [role="tab"], .leaflet-control, .vcr-bar, .bottom-nav, .top-nav, ' +
    '#liveHeader, .map-controls, .tm-panel, .tp-panel, .reach-panel, .live-feed, .live-legend, .map-profile-hint, .live-node-detail';
  const hits = [];
  document.querySelectorAll(sel).forEach((e) => {
    if (e === b || b.contains(e) || (e.contains(b) && e.id !== 'liveHeader') || e.closest('.leaflet-pane') || !vis(e)) return;
    const x = e.getBoundingClientRect();
    const ix = Math.min(r.right, x.right) - Math.max(r.left, x.left), iy = Math.min(r.bottom, x.bottom) - Math.max(r.top, x.top);
    if (ix > 0.5 && iy > 0.5) hits.push((e.id ? '#' + e.id : e.tagName.toLowerCase() + '.' + String(e.className).split(' ').join('.')) + ' ' + Math.round(ix) + 'x' + Math.round(iy));
  });
  const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  const short = b.querySelector('.prop-badge-short'), text = b.querySelector('.prop-badge-text');
  const label = getComputedStyle(short).display !== 'none' ? short : text;
  return {
    rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, height: r.height, width: r.width },
    inView: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
    topmost: !!top && (top === b || b.contains(top)),
    tag: b.tagName, href: b.getAttribute('href'), aria: b.getAttribute('aria-label'),
    label: label.textContent, cut: label.scrollWidth > label.clientWidth + 1, hits,
  };
});

async function checkBadge(h, where, wantLabel, links = 12) {
  assert(await shown(h.page), where + ': badge not shown');
  const g = await geometry(h.page);
  assert(g.tag === 'A' && g.href === HREF, where + ': not a link to the tab: ' + g.tag + ' ' + g.href);
  assert(g.rect.height >= 44, where + ': badge is ' + g.rect.height + ' px tall');
  assert(g.inView, where + ': badge outside the viewport ' + JSON.stringify(g.rect));
  assert(g.topmost, where + ': badge is covered at its centre');
  assert(g.label === wantLabel && !g.cut, where + ': label "' + g.label + '"' + (g.cut ? ' is cut off' : ''));
  assert(g.aria.includes(' ' + links + ' long links'), where + ': aria-label ' + g.aria);
  assert(g.hits.length === 0, where + ': badge overlaps ' + g.hits.join(', ') + ' at ' + JSON.stringify(g.rect));
  if (SHOTS) await h.page.screenshot({ path: path.join(SHOTS, where.replace(/[^a-z0-9]+/gi, '-') + '.png') });
}

const SIZES = [
  { name: '1280x800', w: 1280, h: 800, touch: false, mapLabel: 'Lifted conditions · 12 long links' },
  { name: '375x560', w: 375, h: 560, touch: true, mapLabel: 'Lifted · 12 links' },
];

async function tapOrClick(h, touch, selector) {
  if (touch) await h.page.tap(selector); else await h.page.click(selector);
}

(async () => {
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  console.log('\n=== #1111 M3 lifted conditions badge E2E ===');
  try {
    for (const sz of SIZES) {
      for (const theme of ['light', 'dark']) {
        await step(`Map ${sz.name} ${theme}: shown, 44 px link, clear of every control, also with the time machine and the path profile open`, async () => {
          const h = await open(browser, { w: sz.w, h: sz.h, touch: sz.touch, theme, tools: true });
          await gotoPage(h, '#/map');
          await h.page.waitForSelector('.prop-badge:not([hidden])', { timeout: 10000 });
          await checkBadge(h, `map ${sz.name} ${theme}`, sz.mapLabel);
          // the time machine
          await h.page.waitForSelector('[data-testid="tm-toggle"]', { state: 'visible', timeout: 10000 });
          await tapOrClick(h, sz.touch, '[data-testid="tm-toggle"]');
          await h.page.waitForSelector('[data-testid="tm-panel"]', { state: 'visible', timeout: 10000 });
          await h.page.waitForTimeout(300);
          await checkBadge(h, `map ${sz.name} ${theme} time machine`, sz.mapLabel);
          await tapOrClick(h, sz.touch, '[data-testid="tm-toggle"]');
          // the path profile: its hint takes the badge's spot, so the badge steps aside
          await h.page.waitForSelector('[data-testid="map-profile-toggle"]', { state: 'visible', timeout: 10000 });
          await tapOrClick(h, sz.touch, '[data-testid="map-profile-toggle"]');
          await h.page.waitForSelector('[data-testid="map-profile-hint"]:not([hidden])', { timeout: 10000 });
          await h.page.waitForTimeout(100);
          assert(!(await shown(h.page)), 'the badge steps aside for the path profile hint: ' + await h.page.evaluate(() =>
            JSON.stringify({ vis: getComputedStyle(document.querySelector('.prop-badge')).visibility, hidden: document.querySelector('.prop-badge').hidden })));
          await tapOrClick(h, sz.touch, '[data-testid="map-profile-toggle"]');
          await h.page.waitForFunction(() => !(document.querySelector('.prop-badge') || {}).hidden &&
            getComputedStyle(document.querySelector('.prop-badge')).visibility !== 'hidden', null, { timeout: 5000 });
          // the profile panel open (from a link)
          await gotoPage(h, '#/map?profile=55.70000,12.50000,55.60000,12.60000');
          await h.page.waitForSelector('.tp-panel.is-open', { timeout: 10000 });
          await h.page.waitForSelector('.prop-badge:not([hidden])', { timeout: 10000 });
          await h.page.waitForTimeout(300);
          await checkBadge(h, `map ${sz.name} ${theme} profile panel`, sz.mapLabel);
          assert(h.errors.length === 0, 'page errors: ' + h.errors.join('; '));
          await h.ctx.close();
        });
        await step(`Live ${sz.name} ${theme}: shown under the header, clear of every control, also in fullscreen`, async () => {
          const h = await open(browser, { w: sz.w, h: sz.h, touch: sz.touch, theme });
          await gotoPage(h, '#/live');
          await h.page.waitForSelector('.prop-badge:not([hidden])', { timeout: 10000 });
          await checkBadge(h, `live ${sz.name} ${theme}`, 'Lifted conditions · 12 long links');
          const hb = await h.page.evaluate(() => [document.getElementById('liveHeader').getBoundingClientRect().bottom,
            document.querySelector('.prop-badge').getBoundingClientRect().top]);
          assert(hb[1] > hb[0], 'badge below the header: ' + hb);
          await h.page.click('#liveFullscreenToggle');
          await h.page.waitForFunction(() => document.body.classList.contains('live-fullscreen'), null, { timeout: 5000 });
          await h.page.waitForTimeout(300);
          await checkBadge(h, `live ${sz.name} ${theme} fullscreen`, 'Lifted conditions · 12 long links');
          await h.page.click('#liveFullscreenToggle');
          if (sz.touch) {
            // the controls panel open: the badge hides rather than sit on the map below it
            await h.page.tap('.live-controls-toggle');
            await h.page.waitForSelector('.live-controls.is-expanded', { timeout: 5000 });
            assert(!(await shown(h.page)), 'hidden while the controls panel is open');
            await h.page.tap('.live-controls-toggle');
            await h.page.waitForFunction(() => getComputedStyle(document.querySelector('.prop-badge')).display !== 'none', null, { timeout: 5000 });
          }
          assert(h.errors.length === 0, 'page errors: ' + h.errors.join('; '));
          await h.ctx.close();
        });
      }
    }

    for (const w of [360, 375]) {
      for (const edges of [134, 1234]) {
        await step(`Map ${w} px: a count of ${edges} is not cut off, also with the time machine open`, async () => {
          const h = await open(browser, { w, h: 640, touch: true, tools: true, edges });
          await gotoPage(h, '#/map');
          await h.page.waitForSelector('.prop-badge:not([hidden])', { timeout: 10000 });
          await h.page.waitForSelector('[data-testid="tm-toggle"]', { state: 'visible', timeout: 10000 });
          await h.page.waitForSelector('[data-testid="map-profile-toggle"]', { state: 'visible', timeout: 10000 });
          await checkBadge(h, `map ${w} ${edges} links`, `Lifted · ${edges} links`, edges);
          await h.page.tap('[data-testid="tm-toggle"]');
          await h.page.waitForSelector('[data-testid="tm-panel"]', { state: 'visible', timeout: 10000 });
          await h.page.waitForTimeout(300);
          await checkBadge(h, `map ${w} ${edges} links time machine`, `Lifted · ${edges} links`, edges);
          await h.ctx.close();
        });
      }
    }

    await step('a request that never answers hides the badge, and the next poll brings it back', async () => {
      const h = await open(browser, { w: 375, h: 560, touch: true, clock: true });
      await gotoPage(h, '#/map');
      await h.settle();
      assert(await shown(h.page), 'lifted at first');
      // The route answers in real time and the page's clock is a fake one, so
      // wait for each request before moving the clock past its time limit.
      const sent = async (n) => { for (let i = 0; i < 100 && h.requests < n; i++) await h.page.waitForTimeout(50); };
      h.state = 'hang';
      await h.page.clock.runFor(10 * 60000);
      await sent(2);
      assert(h.requests === 2, 'the second request went out, saw ' + h.requests);
      await h.page.clock.runFor(31000);
      await h.settle();
      assert(!(await shown(h.page)), 'still lifted from the old answer');
      h.state = 'lifted';
      await h.page.clock.runFor(10 * 60000 - 30000);
      await sent(3);
      for (let i = 0; i < 100 && !(await shown(h.page)); i++) await h.page.waitForTimeout(50);
      assert(h.requests === 3 && await shown(h.page), 'polling went on, requests ' + h.requests);
      await h.ctx.close();
    });

    await step('normal, unknown and a failing request: no badge on Map or Live', async () => {
      for (const state of ['normal', 'unknown', 'error']) {
        const h = await open(browser, { w: 1280, h: 800, state });
        for (const hash of ['#/map', '#/live']) {
          await gotoPage(h, hash);
          for (let i = 0; i < 40 && h.requests === 0; i++) await h.page.waitForTimeout(50);
          await h.settle();
          assert(h.requests >= 1, state + ' ' + hash + ': no request');
          assert(!(await shown(h.page)), state + ' ' + hash + ': badge shown');
          assert(await h.page.evaluate(() => document.querySelectorAll('.prop-badge').length) === 1, hash + ': one badge element');
        }
        await h.ctx.close();
      }
    });

    await step('request budget: one per 10 minutes for Map and Live together, none while hidden, one on return, none after leaving', async () => {
      const h = await open(browser, { w: 375, h: 560, touch: true, clock: true });
      await gotoPage(h, '#/map');
      await h.settle();
      assert(h.requests === 1, 'first mount: one request, saw ' + h.requests);
      await h.page.clock.runFor(5 * 60000);
      await h.settle();
      assert(h.requests === 1, 'no second request within 10 minutes, saw ' + h.requests);
      // Map hands over to Live within the 10 minutes: the same answer
      await h.page.evaluate(() => { location.hash = '#/live'; });
      await h.page.waitForSelector('.live-page .prop-badge:not([hidden])', { timeout: 10000 });
      await h.settle();
      assert(h.requests === 1, 'Live reuses the answer, saw ' + h.requests);
      await h.page.clock.runFor(5 * 60000);
      await h.settle();
      assert(h.requests === 2, 'the next request 10 minutes after the first, saw ' + h.requests);
      await h.setHidden(true);
      await h.page.clock.runFor(30 * 60000);
      await h.settle();
      assert(h.requests === 2, 'none while hidden, saw ' + h.requests);
      await h.setHidden(false);
      await h.settle();
      assert(h.requests === 3, 'one on becoming visible with an old answer, saw ' + h.requests);
      await h.page.clock.runFor(10 * 60000 - 1000);
      await h.settle();
      assert(h.requests === 3, 'none before 10 minutes, saw ' + h.requests);
      await h.page.clock.runFor(1000);
      await h.settle();
      assert(h.requests === 4, 'the next at 10 minutes, saw ' + h.requests);
      // leaving the pages stops polling
      await h.page.evaluate(() => { location.hash = '#/packets'; });
      await h.page.waitForTimeout(500);
      await h.page.clock.runFor(30 * 60000);
      await h.settle();
      assert(h.requests === 4, 'no request after leaving Live, saw ' + h.requests);
      assert(h.errors.length === 0, 'page errors: ' + h.errors.join('; '));
      await h.ctx.close();
    });

    await step('tapping the badge opens the Propagation tab for the last 24 hours', async () => {
      const h = await open(browser, { w: 375, h: 560, touch: true });
      await gotoPage(h, '#/live');
      await h.page.waitForSelector('.prop-badge:not([hidden])', { timeout: 10000 });
      await h.page.tap('.prop-badge');
      await h.page.waitForFunction(() => location.hash.indexOf('tab=propagation') >= 0, null, { timeout: 10000 });
      assert(await h.page.evaluate(() => location.hash) === HREF, 'hash after the tap');
      await h.page.waitForSelector('[data-tab="propagation"].active, .tab-btn.active[data-tab="propagation"]', { timeout: 10000 });
      assert(await h.page.evaluate(() => document.querySelectorAll('.prop-badge').length) === 0, 'no badge on Analytics');
      await h.ctx.close();
    });
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
