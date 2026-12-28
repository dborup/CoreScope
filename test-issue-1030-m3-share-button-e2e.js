#!/usr/bin/env node
/* Issue #1030 M3 — the Share button in the DAGI area control, in a browser.
 *
 * Against the real Go server (its real /api/config/dagi and the real
 * dagi-filter.js / node-share.js). share.areas.enabled is off in CI, so the
 * steps that need it add `share.areas: true` to the real
 * /api/config/client answer, as a server with the switch on sends it; the
 * Go side of that flag is pinned by the M1 tests. The clipboard is the
 * browser's own (clipboard-read/write granted) and is read back.
 *
 *  1. Phone 375x560, touch, light and dark, without navigator.share, cold
 *     start on Home with real taps: Map tab, the controls, the DAGI
 *     trigger, search "lemvig", tap Lemvig, the gear again (a pick closes
 *     the phone's panel, #740 M3b F1); Share appears (a >= 44 px
 *     target, between the trigger and ✕, the trigger label still readable,
 *     no sideways scroll); a tap copies /p?kommune=0665, the icon turns
 *     into a check with "Link copied" and back after ~1.5 s. Then the
 *     postnummer 7620 (#1030 M4): the same tooltip, and a tap copies
 *     /p?postnr=7620. ✕ hides Share.
 *  2. Phone 375x560 with navigator.share (recorded): a tap opens the share
 *     sheet with the area's title and /p link, and copies nothing.
 *  3. 1440x900 on Nodes, Packets and Analytics (a cold area link each):
 *     a click copies /p?kommune=, /p?dkregion= and /p?landsdel=.
 *  4. 1440x900 with the real client config (share.areas off in CI): the
 *     plain #/map?kommune=0665 link.
 *  5. No console errors.
 *
 * Screenshots for the PR go to SCREENSHOT_DIR when set.
 * Defaults to localhost:13581 — NEVER point at prod (AGENTS.md). CI sets BASE_URL.
 * Run: BASE_URL=http://localhost:13581 node test-issue-1030-m3-share-button-e2e.js
 */
'use strict';
const path = require('path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOTS = process.env.SCREENSHOT_DIR || '';
const PHONE = { width: 375, height: 560 };
const DESK = { width: 1440, height: 900 };
const CHECK = '/icons/phosphor-sprite.svg#ph-check-circle';
const SHARE = '/icons/phosphor-sprite.svg#ph-share-network';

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
  console.log(`\n=== #1030 M3 the DAGI Share button against ${BASE} ===\n`);
  const errors = [];

  /* A cold context. opts.areas: share.areas on in the client config.
   * opts.webShare: undefined removes navigator.share (a touch browser
   * without Web Share), true records it. */
  async function cold(viewport, touch, theme, opts) {
    opts = opts || {};
    const ctx = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch });
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE });
    if (opts.areas) {
      await ctx.route((u) => new URL(u).pathname === '/api/config/client', async (route) => {
        const r = await route.fetch();
        const body = await r.json();
        body.share = Object.assign({ nodes: false, card: null }, body.share || {}, { areas: true });
        await route.fulfill({ response: r, json: body });
      });
    }
    await ctx.addInitScript(([t, webShare]) => {
      try {
        if (!sessionStorage.getItem('e2e-init')) {
          sessionStorage.setItem('e2e-init', '1');
          localStorage.setItem('meshcore-theme', t);
          ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
            .forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
        }
      } catch (_) {}
      window.__shared = [];
      const proto = Object.getPrototypeOf(navigator);
      if (webShare) {
        Object.defineProperty(proto, 'share', { configurable: true, value: (d) => { window.__shared.push({ title: d.title, url: d.url }); return Promise.resolve(); } });
      } else {
        try { delete proto.share; } catch (_) {}
      }
    }, [theme || 'light', !!opts.webShare]);
    const page = await ctx.newPage();
    page.setDefaultTimeout(15000);
    page.on('console', (m) => { if (m.type() === 'error' && !/tile|net::ERR|Failed to load resource/i.test(m.text())) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    return { ctx, page };
  }
  async function shot(page, name) { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '1030-m3-' + name + '.png') }); }
  const clip = (page) => page.evaluate(() => navigator.clipboard.readText());
  async function setClip(page, t) { await page.evaluate((x) => navigator.clipboard.writeText(x), t); }
  const iconOf = (page, sel) => page.evaluate((s) => {
    const u = document.querySelector(s + ' .dagi-share use');
    return u ? u.getAttribute('href') : null;
  }, sel);
  async function clipIs(page, want) {
    for (let i = 0; i < 40; i++) { if ((await clip(page)) === want) return; await page.waitForTimeout(50); }
    throw new Error('clipboard: ' + JSON.stringify(await clip(page)) + ', want ' + want);
  }
  async function tapHit(page, sel, text) {
    await page.waitForFunction(({ s, t }) => Array.from(document.querySelectorAll(s + ' .dagi-option')).some((o) => o.offsetParent && o.textContent === t), { s: sel, t: text });
    const h = await page.evaluateHandle(({ s, t }) => Array.from(document.querySelectorAll(s + ' .dagi-option'))
      .find((o) => !o.hidden && o.offsetParent && o.textContent === t), { s: sel, t: text });
    await h.evaluate((o) => o.setAttribute('data-e2e', 'hit'));
    await tapWhenSettled(page, '[data-e2e="hit"]');
    await page.evaluate(() => { const e = document.querySelector('[data-e2e="hit"]'); if (e) e.removeAttribute('data-e2e'); });
  }
  async function pickOnPhone(page, query, row) {
    await tapWhenSettled(page, '#mapDagiFilter .dagi-trigger');
    await page.waitForSelector('#mapDagiFilter .dagi-panel', { state: 'visible' });
    await tapWhenSettled(page, '#mapDagiFilter .dagi-search');
    await page.keyboard.type(query, { delay: 30 });
    await tapHit(page, '#mapDagiFilter', row);
    await page.waitForSelector('#mapDagiFilter .dagi-panel', { state: 'hidden' });
    // A pick closes the phone's controls panel so the area shows (#740
    // M3b F1); a finger opens it again with the gear to reach Share.
    await page.waitForTimeout(300);
    if (!(await page.locator('#mapDagiFilter .dagi-trigger').isVisible())) await tapWhenSettled(page, '#mapControlsToggle', { minHeight: 36 });
    await page.waitForSelector('#mapDagiFilter .dagi-trigger', { state: 'visible' });
  }
  /** From a cold Home, by real taps, to the Map's DAGI trigger. */
  async function mapFromHome(page) {
    await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-bottom-nav-tab="map"]', { state: 'visible' });
    await tapWhenSettled(page, '[data-bottom-nav-tab="map"]', { minHeight: 36 });
    await page.waitForFunction(() => { const l = document.getElementById('leaflet-map'); return l && l.getAttribute('data-loaded') === 'true'; });
    await page.waitForSelector('#mapDagiFilter .dagi-trigger', { state: 'attached' });
    if (!(await page.locator('#mapDagiFilter .dagi-trigger').isVisible())) await tapWhenSettled(page, '#mapControlsToggle', { minHeight: 36 });
    await page.waitForSelector('#mapDagiFilter .dagi-trigger', { state: 'visible' });
    assert(!(await page.locator('#mapDagiFilter .dagi-share').isVisible()), 'Share shown with nothing selected');
  }

  for (const theme of ['light', 'dark']) {
    await step(`375x560 touch ${theme}, cold from Home, real taps: Lemvig → Share copies /p?kommune=0665; 7620 → the map link`, async () => {
      const { ctx, page } = await cold(PHONE, true, theme, { areas: true });
      try {
        await mapFromHome(page);
        await pickOnPhone(page, 'lemvig', 'Lemvig');
        await page.waitForFunction(() => /[?&]kommune=0665(&|$)/.test(location.hash));
        await page.waitForSelector('#mapDagiFilter .dagi-share', { state: 'visible' });
        const lay = await page.evaluate(() => {
          const kids = Array.from(document.querySelectorAll('#mapDagiFilter .dagi-filter-wrap > button')).filter((e) => e.offsetParent).map((e) => e.className);
          const b = document.querySelector('#mapDagiFilter .dagi-share');
          const r = b.getBoundingClientRect();
          const l = document.querySelector('#mapDagiFilter .dagi-trigger-label').getBoundingClientRect();
          return { kids, w: r.width, h: r.height, right: r.right, label: l.width, sw: document.documentElement.scrollWidth,
            name: b.getAttribute('aria-label'), title: b.getAttribute('title') };
        });
        assert(lay.kids.join(' ').replace(/region-dropdown-trigger /, '') === 'dagi-trigger dagi-share dagi-clear', 'order: ' + lay.kids.join(' | '));
        assert(lay.w >= 44 && lay.h >= 44, 'Share target ' + lay.w + 'x' + lay.h);
        assert(lay.right <= PHONE.width && lay.sw <= PHONE.width, 'off the screen: ' + JSON.stringify(lay));
        assert(lay.label >= 60, 'the trigger label is squeezed to ' + lay.label + ' px');
        assert(lay.name === 'Share a link to this area on the map' && lay.title === 'Share a link to this area on the map', 'name/title: ' + JSON.stringify(lay));
        await shot(page, `375-${theme}-1-selected`);

        await setClip(page, 'before');
        await tapWhenSettled(page, '#mapDagiFilter .dagi-share');
        await clipIs(page, BASE + '/p?kommune=0665');
        assert((await iconOf(page, '#mapDagiFilter')) === CHECK, 'no check after the copy');
        assert((await page.textContent('#mapDagiFilter .dagi-share-status')) === 'Link copied', 'no "Link copied"');
        await shot(page, `375-${theme}-2-copied`);
        await page.waitForFunction((s) => document.querySelector('#mapDagiFilter .dagi-share use').getAttribute('href') === s, SHARE, { timeout: 3000 });
        assert(/[?&]kommune=0665(&|$)/.test(await page.evaluate(() => location.hash)), 'the tap changed the selection');

        await pickOnPhone(page, '7620', '7620 Lemvig');
        await page.waitForFunction(() => /[?&]postnr=7620(&|$)/.test(location.hash));
        const title = await page.getAttribute('#mapDagiFilter .dagi-share', 'title');
        assert(title === 'Share a link to this area on the map', 'postnummer tooltip: ' + title);
        await tapWhenSettled(page, '#mapDagiFilter .dagi-share');
        await clipIs(page, BASE + '/p?postnr=7620');

        await tapWhenSettled(page, '#mapDagiFilter .dagi-clear');
        await page.waitForSelector('#mapDagiFilter .dagi-share', { state: 'hidden' });
      } finally { await ctx.close(); }
    });
  }

  await step('375x560 touch with navigator.share: the share sheet gets the title and /p link, nothing is copied', async () => {
    const { ctx, page } = await cold(PHONE, true, 'light', { areas: true, webShare: true });
    try {
      await mapFromHome(page);
      await pickOnPhone(page, 'lemvig', 'Lemvig');
      await setClip(page, 'before');
      await tapWhenSettled(page, '#mapDagiFilter .dagi-share');
      await page.waitForFunction(() => window.__shared.length === 1);
      const shared = await page.evaluate(() => window.__shared);
      assert(shared[0].url === BASE + '/p?kommune=0665' && shared[0].title === 'Kommune: Lemvig', 'shared ' + JSON.stringify(shared));
      await page.waitForTimeout(300);
      assert((await clip(page)) === 'before', 'copied as well: ' + await clip(page));
    } finally { await ctx.close(); }
  });

  for (const [where, link, sel, want] of [
    ['Nodes', '/#/nodes?kommune=0665', '#nodesDagiFilter', '/p?kommune=0665'],
    ['Packets', '/#/packets?dkregion=1082', '#packetsDagiFilter', '/p?dkregion=1082'],
    ['Analytics', '/#/analytics?tab=rf&landsdel=218546', '#analyticsDagiFilter', '/p?landsdel=218546'],
  ]) {
    await step(`1440x900 ${where}: a click on Share copies ${want}`, async () => {
      const { ctx, page } = await cold(DESK, false, 'light', { areas: true, webShare: true });
      try {
        await page.goto(BASE + link, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector(sel + ' .dagi-share', { state: 'visible' });
        const r = await page.evaluate((s) => document.querySelector(s + ' .dagi-share').getBoundingClientRect().toJSON(), sel);
        await setClip(page, 'before');
        await page.click(sel + ' .dagi-share');
        await clipIs(page, BASE + want);
        assert((await page.evaluate(() => window.__shared.length)) === 0, 'the share sheet opened on desktop');
        assert((await iconOf(page, sel)) === CHECK, 'no check after the copy');
        assert(await page.locator(sel + ' .dagi-panel').count() === 0 || !(await page.locator(sel + ' .dagi-panel').isVisible()), 'the click opened the picker');
        await shot(page, `1440-${where.toLowerCase()}`);
        assert(r.width > 0, 'zero-size button');
      } finally { await ctx.close(); }
    });
  }

  await step('1440x900, the real client config (share.areas off here): the plain #/map link', async () => {
    const real = await (await fetch(BASE + '/api/config/client')).json();
    if (real.share && real.share.areas === true) { console.log('    (skipped: this server has share.areas on)'); return; }
    const { ctx, page } = await cold(DESK, false, 'dark');
    try {
      await page.goto(BASE + '/#/map?kommune=0665', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#mapDagiFilter .dagi-share', { state: 'visible' });
      await setClip(page, 'before');
      await page.click('#mapDagiFilter .dagi-share');
      await clipIs(page, BASE + '/#/map?kommune=0665');
      await shot(page, '1440-map-dark-off');
    } finally { await ctx.close(); }
  });

  await step('no console errors', async () => {
    assert(!errors.length, errors.slice(0, 5).join(' | '));
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
