#!/usr/bin/env node
/* Issue #1030 M1 — /p share links for DAGI areas, in a browser.
 *
 * Against the real Go server (its real /p route, index.html handoff,
 * /api/config/dagi and /api/config/dagi/polygons). share.areas.enabled is
 * off in CI, so /p is the plain site document there; the handoff in
 * index.html does the same job either way. When the server under test has
 * it on, step 4 also checks the crawler tags.
 *
 *  1. Phone 375x560, touch, light and dark, cold start through
 *     /p?kommune=0665: the address becomes #/map?kommune=0665 in place (one
 *     document request, /p never in the address again), the DAGI control
 *     says "Kommune: Lemvig", one outline for Lemvig is drawn, from one
 *     polygon request; Back does not return to /p.
 *  2. 1440x900: /p?dkregion=1082&fbclid=x&v=1 lands on #/map?dkregion=1082
 *     only, "Region: Region Midtjylland" and its outline.
 *  3. A garbage code (/p?kommune=06a5) lands on #/map carrying nothing and
 *     draws no outline; /p?region=1082 never becomes a DAGI region.
 *  4. The raw /p HTML (crawler User-Agent) has the handoff script; with
 *     share.areas on it has the area's title and canonical og:url.
 *  5. No console errors.
 *
 * Screenshots for the PR go to SCREENSHOT_DIR when set.
 * Defaults to localhost:13581 — NEVER point at prod (AGENTS.md). CI sets BASE_URL.
 * Run: BASE_URL=http://localhost:13581 node test-issue-1030-m1-area-share-e2e.js
 */
'use strict';
const path = require('path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOTS = process.env.SCREENSHOT_DIR || '';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1030 M1 /p area links against ${BASE} ===\n`);
  const errors = [];

  async function cold(viewport, touch, theme) {
    const ctx = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch });
    await ctx.addInitScript((t) => {
      try {
        if (!sessionStorage.getItem('e2e-init')) {
          sessionStorage.setItem('e2e-init', '1');
          localStorage.setItem('meshcore-theme', t);
          ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
            .forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
        }
      } catch (_) {}
    }, theme || 'light');
    const page = await ctx.newPage();
    page.setDefaultTimeout(15000);
    page.on('console', (m) => { if (m.type() === 'error' && !/tile|net::ERR|Failed to load resource/i.test(m.text())) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    const reqs = { docs: [], polygons: [] };
    page.on('request', (r) => {
      const u = new URL(r.url());
      if (r.resourceType() === 'document') reqs.docs.push(u.pathname + u.search);
      if (u.pathname === '/api/config/dagi/polygons') reqs.polygons.push(u.search.slice(1));
    });
    return { ctx, page, reqs };
  }
  const label = (page) => page.evaluate(() => {
    const l = document.querySelector('#mapDagiFilter .dagi-trigger-label');
    return l ? l.textContent : null;
  });
  const outlines = (page) => page.locator('path.dagi-outline').count();
  async function mapLoaded(page) {
    await page.waitForFunction(() => { const l = document.getElementById('leaflet-map'); return l && l.getAttribute('data-loaded') === 'true'; });
  }
  async function shot(page, name) { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '1030-m1-' + name + '.png') }); }

  async function landsOn(page, reqs, target, hash, wantLabel, polygon) {
    await page.goto(BASE + '/');
    await page.waitForLoadState('domcontentloaded');
    reqs.docs.length = 0;
    await page.goto(BASE + target);
    await page.waitForFunction((h) => location.hash === h, hash);
    const where = await page.evaluate(() => location.pathname + location.search + location.hash);
    assert(where === '/' + hash, 'address ' + where);
    await mapLoaded(page);
    await page.waitForFunction((w) => {
      const l = document.querySelector('#mapDagiFilter .dagi-trigger-label');
      return l && l.textContent === w;
    }, wantLabel);
    await page.waitForSelector('path.dagi-outline', { state: 'attached' });
    await page.waitForTimeout(400);
    assert((await outlines(page)) === 1, 'outlines: ' + await outlines(page));
    assert(reqs.polygons.join(' ') === polygon, 'polygon requests: ' + reqs.polygons.join(' '));
    assert(reqs.docs.length === 1 && reqs.docs[0] === target, 'document requests: ' + reqs.docs.join(' '));
  }

  for (const theme of ['light', 'dark']) {
    await step(`375x560 touch ${theme}: cold /p?kommune=0665 opens the map with Lemvig selected`, async () => {
      const { ctx, page, reqs } = await cold({ width: 375, height: 560 }, true, theme);
      try {
        await landsOn(page, reqs, '/p?kommune=0665', '#/map?kommune=0665', 'Kommune: Lemvig', 'layer=kommune&code=0665');
        await shot(page, `375x560-${theme}`);
        await page.goBack();
        await page.waitForTimeout(500);
        const back = await page.evaluate(() => location.pathname);
        assert(back !== '/p', 'Back returned to /p');
      } finally { await ctx.close(); }
    });
  }

  await step('1440x900: /p?dkregion=1082 with tracking keys lands on the region only', async () => {
    const { ctx, page, reqs } = await cold({ width: 1440, height: 900 }, false, 'light');
    try {
      reqs.polygons.length = 0;
      await page.goto(BASE + '/p?dkregion=1082&fbclid=x&v=1');
      await page.waitForFunction(() => location.hash === '#/map?dkregion=1082');
      await mapLoaded(page);
      await page.waitForFunction(() => {
        const l = document.querySelector('#mapDagiFilter .dagi-trigger-label');
        return l && l.textContent === 'Region: Region Midtjylland';
      });
      await page.waitForSelector('path.dagi-outline', { state: 'attached' });
      assert(reqs.polygons.join(' ') === 'layer=region&code=1082', 'polygon requests: ' + reqs.polygons.join(' '));
      assert(!/fbclid|v=1/.test(await page.evaluate(() => location.href)), 'a tracking key was carried');
      await shot(page, '1440-region');
    } finally { await ctx.close(); }
  });

  await step('a garbage code and region= land on the plain map with no area', async () => {
    const { ctx, page, reqs } = await cold({ width: 375, height: 560 }, true, 'light');
    try {
      for (const target of ['/p?kommune=06a5', '/p?region=1082']) {
        await page.goto(BASE + target);
        await page.waitForFunction(() => location.hash === '#/map');
        await mapLoaded(page);
        await page.waitForTimeout(800);
        assert((await outlines(page)) === 0, target + ': an outline was drawn');
        assert(reqs.polygons.length === 0, target + ': polygon requests ' + reqs.polygons.join(' '));
        assert(!/kommune|dkregion/.test(await page.evaluate(() => location.hash)), target + ': a DAGI key in the hash');
      }
    } finally { await ctx.close(); }
  });

  await step('the raw /p HTML has the handoff; with share.areas on, the area tags', async () => {
    const ctx = await browser.newContext();
    try {
      const res = await ctx.request.get(BASE + '/p?kommune=0665', { headers: { 'User-Agent': 'facebookexternalhit/1.1' } });
      assert(res.status() === 200, 'status ' + res.status());
      const body = await res.text();
      assert(/<script data-share-handoff>/.test(body), 'no handoff script');
      const url = (body.match(/<meta property="og:url" content="([^"]*)">/) || [])[1];
      if (url) {
        assert(/\/p\?kommune=0665$/.test(url), 'og:url ' + url);
        assert(/<title>Lemvig Kommune on [^<]+<\/title>/.test(body), 'no area title');
        console.log('    (share.areas is on here: area tags checked)');
      } else {
        assert(!/Lemvig/.test(body), 'off, but the page names the area');
        console.log('    (share.areas is off here: plain site document)');
      }
      const bad = await ctx.request.get(BASE + '/p?kommune=%3Cscript%3Ex');
      assert(!(await bad.text()).includes('<script>x'), 'a refused value was echoed');
    } finally { await ctx.close(); }
  });

  await step('no console errors', async () => {
    assert(errors.length === 0, errors.join(' | '));
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
