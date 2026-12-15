#!/usr/bin/env node
/**
 * E2E (#1327): a Live kiosk shows no normal-Live chrome.
 *
 * In kiosk (#/live?kiosk=1) the kiosk's own cards (the step label, the
 * tiles, the exit button, the note, the start overlay), the map, its credit,
 * the large Moments and a node panel opened by a tap are the picture.
 * Everything else Live draws is chrome and must be display:none, not merely
 * covered by a card or made transparent: the empty MESH LIVE header showed as
 * a grey bar at the title card's left edge (its children were hidden, the
 * padded, backdrop-blurred box was not).
 *
 * "Rendered" is the issue's definition: a box with an area (display:none on
 * the element or an ancestor gives none) that reaches into the viewport.
 * Screen-reader-only text (.sr-only) is skipped.
 *
 * Asserts, against the CI fixture server (BASE_URL), every third-party
 * request answered in the browser:
 *   1. 1280x800 and 1920x1080, each with the area link (kommune=0751),
 *      no area, and the TV tour (two stubbed operator areas): no
 *      normal-Live chrome rendered once the kiosk runs.
 *   2. 1280x800 while the area's member nodes are still loading (the
 *      member request held): the loading chip under the header is not
 *      rendered either; the kiosk's own loading pill (role="status", in
 *      the tiles group) says so instead, and goes once the members are in
 *      (review F4).
 *   3. 375x667 touch, the area link: none rendered.
 *   4. Normal Live (no kiosk) at 1280x800 still renders the header and its
 *      stats row: the kiosk rule does not leak.
 *   5. Leaving the kiosk with "Exit kiosk" (a click at 1280x800, a tap at
 *      375x667 touch) brings the same normal chrome back: body.kiosk goes,
 *      the header has its box and background (review F1).
 *   6. No page errors.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1327-kiosk-chrome-e2e.js
 * Optional: SCREENSHOT_DIR writes one screenshot per kiosk case.
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname)) throw new Error('local server only');
const SHOTS = process.env.SCREENSHOT_DIR || '';

const AREAS = [
  { key: 'AAA', label: 'Kiosk Area A', latMin: 37.2, latMax: 37.45, lonMin: -122.05, lonMax: -121.75 },
  { key: 'BBB', label: 'Kiosk Area B', latMin: 37.70, latMax: 37.83, lonMin: -122.52, lonMax: -122.35 },
];
const LINKS = {
  area: '#/live?kiosk=1&kommune=0751',
  none: '#/live?kiosk=1',
  tour: '#/live?kiosk=1&tour=AAA,BBB&every=60',
};

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

// Every normal-Live element with a box in the viewport. The allowed set is
// the kiosk picture (see the header); a Leaflet corner holds the credit, so
// the corners themselves are skipped and their controls are checked.
function renderedChrome(page) {
  return page.evaluate(() => {
    const ALLOWED = [
      '[class^="live-kiosk-"]', '[class*=" live-kiosk-"]',
      '#liveMap .leaflet-pane', '#liveMap .leaflet-control-attribution',
      '.live-moments', '.live-node-detail', '.node-detail-backdrop', '.sr-only',
    ].join(',');
    const SCOPES = '.live-page, .top-nav, .bottom-nav';
    const out = [];
    for (const root of document.querySelectorAll(SCOPES)) {
      for (const el of [root, ...root.querySelectorAll('*')]) {
        if (el.closest(ALLOWED)) continue;
        if (el.matches('.live-page, #liveMap, #liveMap .leaflet-control-container, #liveMap .leaflet-top, #liveMap .leaflet-bottom')) continue;
        const r = el.getBoundingClientRect();
        if (!(r.width > 0 && r.height > 0)) continue;
        if (r.right <= 0 || r.bottom <= 0 || r.left >= innerWidth || r.top >= innerHeight) continue;
        const cls = typeof el.className === 'string' ? el.className : (el.className && el.className.baseVal) || '';
        out.push(el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (cls ? '.' + cls.trim().split(/\s+/).join('.') : '') +
          ' @' + [r.left, r.top, r.width, r.height].map(Math.round).join(','));
      }
    }
    return out;
  });
}

async function openKiosk(browser, viewport, link, opts) {
  opts = opts || {};
  const ctx = await browser.newContext(Object.assign({ viewport, reducedMotion: 'reduce' },
    opts.touch ? { hasTouch: true, isMobile: true } : {}));
  const errors = [];
  // Nothing leaves the machine: base-map tiles and any other third party.
  await ctx.route((u) => !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname), (r) => r.fulfill({ status: 204, body: '' }));
  await ctx.route(/\/api\/config\/areas\/polygons(\?|$)/, (r) => r.fulfill({ json: AREAS }));
  if (opts.holdMembers) {
    await ctx.route((u) => u.pathname === '/api/nodes' && u.searchParams.get('geoFilter') === '0', async (r) => {
      await opts.holdMembers;
      try { await r.continue(); } catch (_) { /* the context closed first */ }
    });
  }
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(String(e && e.message || e)));
  await page.goto(BASE + '/' + link, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window._liveGetMap && window._liveGetMap() && document.body.classList.contains('kiosk') === !!/kiosk=1/.test(location.hash),
    null, { timeout: 20000 });
  return { ctx, page, errors };
}

// The kiosk is running: its controller and tiles exist, the start overlay
// (a click or a key for the Fullscreen API) is closed with Enter.
async function kioskRunning(page, steps) {
  await page.waitForFunction((n) => {
    const k = window._liveKiosk && window._liveKiosk();
    return !!k && k.stats().steps >= n && !!document.querySelector('.live-kiosk-tiles');
  }, steps, { timeout: 20000 });
  if (await page.$('.live-kiosk-start')) {
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => !document.querySelector('.live-kiosk-overlay'), null, { timeout: 5000 });
  }
  await page.evaluate(() => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res))));
}

// Normal Live's header, stats row and critical strip are rendered, and the
// header keeps its background (the kiosk made it transparent once).
async function assertNormalChrome(page) {
  const st = await page.evaluate(() => ['#liveHeader', '.live-stats-row', '.live-header-critical'].map((s) => {
    const e = document.querySelector(s);
    return s + ':' + !!(e && e.getClientRects().length && getComputedStyle(e).display !== 'none');
  }));
  assert.deepEqual(st, ['#liveHeader:true', '.live-stats-row:true', '.live-header-critical:true']);
  assert.equal(await page.evaluate(() => getComputedStyle(document.getElementById('liveHeader')).backgroundColor !== 'rgba(0, 0, 0, 0)'), true,
    'the normal header lost its background');
}

// The kiosk's member-loading pill: its text when rendered, else ''.
function kioskLoading(page) {
  return page.evaluate(() => {
    const el = document.querySelector('.live-kiosk-loading');
    if (!el || el.getAttribute('role') !== 'status') return '';
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight ? el.textContent : '';
  });
}

async function shot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, '1327-' + name + '.png') });
}

(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  const errors = [];
  console.log('\n#1327 — no normal-Live chrome in kiosk (' + BASE + ')\n');
  try {
    for (const vp of [{ width: 1280, height: 800 }, { width: 1920, height: 1080 }]) {
      for (const [name, link] of Object.entries(LINKS)) {
        await step(vp.width + 'x' + vp.height + ' ' + name + ' (' + link + '): no normal-Live chrome rendered', async () => {
          const k = await openKiosk(browser, vp, link);
          try {
            await kioskRunning(k.page, name === 'none' ? 0 : 1);
            await shot(k.page, vp.width + 'x' + vp.height + '-' + name);
            assert.deepEqual(await renderedChrome(k.page), []);
          } finally { errors.push(...k.errors); await k.ctx.close(); }
        });
      }
    }

    await step('1280x800 area link while its member nodes load: the header chip is not rendered, the kiosk pill says so', async () => {
      let release;
      const held = new Promise((res) => { release = res; });
      const k = await openKiosk(browser, { width: 1280, height: 800 }, LINKS.area, { holdMembers: held });
      try {
        await k.page.waitForFunction(() => { const c = document.getElementById('liveMemberLoading'); return c && !c.hidden; }, null, { timeout: 20000 });
        await shot(k.page, '1280x800-area-loading');
        assert.deepEqual(await renderedChrome(k.page), []);
        assert.match(await kioskLoading(k.page), /^Loading the area.s member nodes/, 'the kiosk does not say it is loading');
        release();
        await k.page.waitForFunction(() => document.getElementById('liveMemberLoading').hidden, null, { timeout: 20000 });
        assert.equal(await kioskLoading(k.page), '', 'the loading pill stays once the members are in');
      } finally { release(); errors.push(...k.errors); await k.ctx.close(); }
    });

    await step('375x667 touch, area link: no normal-Live chrome rendered', async () => {
      const k = await openKiosk(browser, { width: 375, height: 667 }, LINKS.area, { touch: true });
      try {
        await kioskRunning(k.page, 1);
        await shot(k.page, '375x667-area');
        assert.deepEqual(await renderedChrome(k.page), []);
      } finally { errors.push(...k.errors); await k.ctx.close(); }
    });

    await step('normal Live (no kiosk) at 1280x800 still renders the header and its stats row', async () => {
      const k = await openKiosk(browser, { width: 1280, height: 800 }, '#/live');
      try {
        await assertNormalChrome(k.page);
      } finally { errors.push(...k.errors); await k.ctx.close(); }
    });

    for (const c of [{ vp: { width: 1280, height: 800 }, touch: false }, { vp: { width: 375, height: 667 }, touch: true }]) {
      await step(c.vp.width + 'x' + c.vp.height + (c.touch ? ' touch' : '') + ': Exit kiosk brings the normal Live chrome back', async () => {
        const k = await openKiosk(browser, c.vp, LINKS.area, { touch: c.touch });
        try {
          await kioskRunning(k.page, 1);
          // A key wakes the idle kiosk, so the exit button is on screen.
          await k.page.keyboard.press('Shift');
          if (c.touch) await k.page.tap('.live-kiosk-exit');
          else await k.page.click('.live-kiosk-exit');
          await k.page.waitForFunction(() => !/kiosk=1/.test(location.hash) && !document.querySelector('.live-kiosk-hud') &&
            document.getElementById('liveHeader') && window._liveGetMap && window._liveGetMap(), null, { timeout: 20000 });
          assert.equal(await k.page.evaluate(() => document.body.classList.contains('kiosk')), false, 'body.kiosk stayed');
          await assertNormalChrome(k.page);
        } finally { errors.push(...k.errors); await k.ctx.close(); }
      });
    }

    await step('no page errors', async () => { assert.deepEqual(errors, []); });
  } finally {
    await browser.close();
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
