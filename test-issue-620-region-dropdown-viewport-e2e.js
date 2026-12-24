// test-issue-620-region-dropdown-viewport-e2e.js
//
// #620 — the region dropdown menu must stay inside the viewport on every page
// that hosts a region filter, the quick-picks row must fit its container, and
// the open menu must not cover the quick picks. Shared code, no per-page cases.
//
// Regions and groups are injected by answering the config endpoints in the
// browser (six regions forces dropdown mode), so the fixture stays untouched.
//
// Usage: BASE_URL=http://localhost:13581 node test-issue-620-region-dropdown-viewport-e2e.js
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
// The fixture is freshened once per shard: pin the packets window so the
// rows do not depend on when this suite runs in it (#787).
const { pinPacketsTimeWindow } = require('./tests/e2e-packets-window');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const REGIONS = {
  SJC: 'San Jose, California, United States', SFO: 'San Francisco, California, United States',
  OAK: 'Oakland, California, United States', MRY: 'Monterey, California, United States',
  SMF: 'Sacramento, California, United States', LAX: 'Los Angeles International Airport Metropolitan Area, California, United States',
};
const GROUPS = [
  { name: 'Denmark', codes: ['SJC', 'SFO'] }, { name: 'Sweden', codes: ['OAK'] },
  { name: 'Norway and Finland', codes: ['MRY'] }, { name: 'Baltics', codes: ['SMF', 'LAX'] },
  { name: 'Whole of Northern Europe', codes: ['SJC', 'OAK'] },
];
// page route -> container id of the region filter on that page
const PAGES = [
  ['#/channels', '#chRegionFilter'], ['#/nodes', '#nodesRegionFilter'],
  ['#/packets', '#packetsRegionFilter'], ['#/observers', '#obsRegionFilter'],
  ['#/analytics', '#analyticsRegionFilter'], ['#/live', '#liveRegionFilter'],
];
const VIEWPORTS = [[320, 700], [375, 812], [768, 900], [1280, 800]];
// Optional narrowing for quick local mutant runs: ONLY_PAGES=#/channels,#/nodes
const ONLY = process.env.ONLY_PAGES ? process.env.ONLY_PAGES.split(',') : null;

let passed = 0, failed = 0;
async function newCtx(browser, w, h) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h } });
  await pinPacketsTimeWindow(ctx);
  await ctx.route((u) => u.pathname === '/api/config/regions', (r) =>
    r.fulfill({ contentType: 'application/json', body: JSON.stringify(REGIONS) }));
  await ctx.route((u) => u.pathname === '/api/config/regions/groups', (r) =>
    r.fulfill({ contentType: 'application/json', body: JSON.stringify(GROUPS) }));
  return ctx;
}
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
// Settled = the region filter is rendered and, on Packets, the list has rows:
// packet rows, as an empty list also has one row, "No packets found" (#787).
async function settle(page, route, sel) {
  await page.locator(sel + ' .region-quick-pick').first().waitFor({ state: 'attached' });
  if (route === '#/packets') await page.locator('#pktBody tr[data-hash]').first().waitFor({ state: 'attached' });
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

(async () => {
  // Static guard: no host may re-anchor the shared menu to its right edge
  // (the Channels header used to, which pushed it 160+ px off-screen).
  await step('no stylesheet rule pins .region-dropdown-menu with right: 0', async () => {
    const css = await (await fetch(BASE + '/style.css')).text();
    const bad = [];
    css.replace(/([^{}]*region-dropdown-menu[^{}]*)\{([^}]*)\}/g, (m, sel, body) => {
      if (/(^|[;\s])right\s*:\s*0(px)?\s*(;|$)/.test(body)) bad.push(sel.trim());
    });
    assert(bad.length === 0, 'right: 0 on ' + bad.join(' | '));
  });
  // The gutter is a layout token, not a z-index: it must not sit inside the
  // --z-* block of :root (it used to, between --z-base and --z-dropdown).
  await step('--region-menu-gutter is declared outside the --z-* block of :root', async () => {
    const css = await (await fetch(BASE + '/style.css')).text();
    const lines = css.split('\n');
    const g = lines.findIndex((l) => /^\s*--region-menu-gutter\s*:/.test(l));
    assert(g >= 0, '--region-menu-gutter is not declared');
    const z = lines.map((l, i) => (/^\s*--z-[a-z-]+\s*:/.test(l) ? i : -1)).filter((i) => i >= 0);
    assert(!(g > Math.min(...z) && g < Math.max(...z)), 'declared at line ' + (g + 1) + ' inside the --z-* block (lines ' +
      (Math.min(...z) + 1) + '-' + (Math.max(...z) + 1) + ')');
  });
  const browser = await chromium.launch({
    headless: true, executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });
  for (const [w, h] of VIEWPORTS) {
    for (const [route, sel] of PAGES) {
      if (ONLY && !ONLY.includes(route)) continue;
      const ctx = await browser.newContext({ viewport: { width: w, height: h } });
      await pinPacketsTimeWindow(ctx);
      await ctx.route((u) => u.pathname === '/api/config/regions', (r) =>
        r.fulfill({ contentType: 'application/json', body: JSON.stringify(REGIONS) }));
      await ctx.route((u) => u.pathname === '/api/config/regions/groups', (r) =>
        r.fulfill({ contentType: 'application/json', body: JSON.stringify(GROUPS) }));
      const page = await ctx.newPage();
      page.setDefaultTimeout(20000);
      await page.goto(BASE + '/' + route, { waitUntil: 'domcontentloaded' });
      await step(`${w}px ${route}: menu inside viewport, picks fit, menu does not cover picks`, async () => {
        // Wait for the page to settle before touching anything: the region
        // filter has rendered (its quick picks exist) and, on Packets, the
        // list has loaded. Every action below goes through a locator, which
        // re-resolves the element, so a re-render cannot leave a stale handle
        // behind (#652).
        await settle(page, route, sel);
        // Packets and Live collapse their filters behind a toggle on a phone.
        const trigger = page.locator(sel + ' .region-dropdown-trigger');
        for (const t of ['.filter-toggle-btn-mirror', '#filterToggleBtn', '#liveControlsToggle']) {
          const tog = page.locator(t);
          if (await tog.count() && await tog.first().isVisible() && !(await trigger.first().isVisible())) {
            await tog.first().click();
          }
        }
        await trigger.first().waitFor({ state: 'visible' });
        const base = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        await trigger.first().click();
        await page.locator(sel + ' .region-dropdown-menu:not([hidden])').waitFor();
        const r = await page.evaluate((s) => {
                    const vw = document.documentElement.clientWidth;
          const c = document.querySelector(s);
          const box = (el) => { const b = el.getBoundingClientRect(); return { l: b.left, r: b.right, t: b.top, b: b.bottom }; };
          const menu = box(c.querySelector('.region-dropdown-menu'));
          const picks = c.querySelector('.region-quick-picks');
          const pb = box(picks);
          const chips = [...picks.querySelectorAll('.region-quick-pick')].map(box);
          const cb = box(c);
          return {
            vw, menu, pb, cb, chips,
            overflow: document.documentElement.scrollWidth - vw,
          };
        }, sel);
        const e = 0.5;
        assert(r.menu.l >= -e && r.menu.r <= r.vw + e, `menu ${r.menu.l.toFixed(0)}..${r.menu.r.toFixed(0)} outside 0..${r.vw}`);
        assert(r.pb.r <= r.vw + e && r.pb.l >= -e, `quick-picks row ${r.pb.l.toFixed(0)}..${r.pb.r.toFixed(0)} outside viewport ${r.vw}`);
        assert(r.cb.r <= r.vw + e, `filter container right edge ${r.cb.r.toFixed(0)} > viewport ${r.vw}`);
        const bad = r.chips.filter((c) => c.l < r.pb.l - e || c.r > r.pb.r + e || c.r > r.vw + e);
        assert(bad.length === 0, bad.length + ' quick-pick chip(s) outside their row/viewport');
        const overlap = !(r.menu.r <= r.pb.l || r.menu.l >= r.pb.r || r.menu.b <= r.pb.t || r.menu.t >= r.pb.b);
        assert(!overlap, 'open menu covers the quick-picks row');
        // The Analytics tab strip overflows a phone on its own (not a region
        // control); the region UI must not add to whatever the page already has.
        assert(r.overflow <= Math.max(base, 0), 'open menu / quick picks add horizontal page overflow ' + r.overflow + 'px (page baseline ' + base + 'px)');
        if (route !== '#/analytics') assert(r.overflow <= 0, 'horizontal page overflow ' + r.overflow + 'px');
      });
      await ctx.close();
    }
  }

  // ---- Desktop layout is unchanged (1280 px): picks sit right of the control,
  // on its row, behind a left hairline; the container is not width-capped.
  for (const [route, sel] of PAGES.filter(([r]) => ['#/nodes', '#/packets', '#/channels'].includes(r))) {
    if (ONLY && !ONLY.includes(route)) continue;
    const ctx = await newCtx(browser, 1280, 800);
    const page = await ctx.newPage();
    page.setDefaultTimeout(20000);
    await page.goto(BASE + '/' + route, { waitUntil: 'domcontentloaded' });
    await step(`1280px ${route}: desktop layout unchanged (picks right of trigger, one row, left hairline)`, async () => {
      await page.waitForSelector(sel + ' .region-quick-pick');
      const r = await page.evaluate((s) => {
        const c = document.querySelector(s);
        const b = (el) => el.getBoundingClientRect();
        const picks = c.querySelector('.region-quick-picks');
        const ps = getComputedStyle(picks);
        return {
          trigger: b(c.querySelector('.region-dropdown-trigger')), picks: b(picks), cont: b(c),
          order: ps.order, bl: ps.borderLeftWidth, br: ps.borderRightWidth, ml: ps.marginLeft, mr: ps.marginRight,
          maxW: getComputedStyle(c).maxWidth,
        };
      }, sel);
      assert(r.picks.left >= r.trigger.right - 0.5, `picks (x=${r.picks.left.toFixed(1)}) are not right of the trigger (right=${r.trigger.right.toFixed(1)})`);
      assert(Math.abs(r.picks.top + r.picks.height / 2 - (r.trigger.top + r.trigger.height / 2)) < 12, 'picks are not on the trigger row');
      assert(r.cont.height < 45, 'container wrapped to ' + r.cont.height.toFixed(0) + 'px');
      assert(r.order === '0', 'picks order=' + r.order);
      assert(r.bl === '1px' && r.br === '0px', `hairline border-left=${r.bl} border-right=${r.br}`);
      assert(r.ml === '8px' && r.mr === '0px', `margin-left=${r.ml} margin-right=${r.mr}`);
      assert(r.maxW === 'none', 'desktop container max-width=' + r.maxW);
    });
    await ctx.close();
  }

  // ---- The placement honours --region-menu-gutter (no second hardcoded copy).
  {
    const ctx = await newCtx(browser, 320, 700);
    const page = await ctx.newPage();
    page.setDefaultTimeout(20000);
    await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
    await step('placeMenu reads --region-menu-gutter (24px keeps the menu 24px from the edges)', async () => {
      await page.waitForSelector('#nodesRegionFilter .region-dropdown-trigger');
      await page.evaluate(() => document.documentElement.style.setProperty('--region-menu-gutter', '24px'));
      await page.click('#nodesRegionFilter .region-dropdown-trigger');
      const m = await page.$eval('#nodesRegionFilter .region-dropdown-menu', (el) => { const b = el.getBoundingClientRect(); return { l: b.left, r: b.right, vw: document.documentElement.clientWidth }; });
      assert(m.l >= 24 - 0.5 && m.r <= m.vw - 24 + 0.5, `menu ${m.l.toFixed(0)}..${m.r.toFixed(0)} not inside 24..${m.vw - 24}`);
    });
    await ctx.close();
  }

  // ---- Placement is recomputed while the menu is open.
  {
    const ctx = await newCtx(browser, 1280, 800);
    const page = await ctx.newPage();
    page.setDefaultTimeout(20000);
    await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
    const open = async () => {
      await page.waitForSelector('#nodesRegionFilter .region-dropdown-trigger');
      await page.click('#nodesRegionFilter .region-dropdown-trigger');
      await page.waitForSelector('#nodesRegionFilter .region-dropdown-menu:not([hidden])');
    };
    const inside = () => page.$eval('#nodesRegionFilter .region-dropdown-menu', (el) => { const b = el.getBoundingClientRect(); return { l: b.left, r: b.right, w: b.width, vw: document.documentElement.clientWidth }; });
    await step('an open menu is re-placed inside the viewport after a resize', async () => {
      await open();
      // Leave a stale placement behind, then let a real resize happen.
      await page.$eval('#nodesRegionFilter .region-dropdown-menu', (el) => { el.style.left = '4000px'; });
      await page.setViewportSize({ width: 320, height: 700 });
      await page.waitForTimeout(400);
      const m = await inside();
      assert(m.w > 0, 'the menu closed or was re-rendered on resize');
      assert(m.l >= -0.5 && m.r <= m.vw + 0.5, `menu ${m.l.toFixed(0)}..${m.r.toFixed(0)} outside 0..${m.vw} after resize`);
    });
    await step('an open menu is re-placed after an orientationchange', async () => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(400);
      // Simulate a stale placement, as left behind by a rotation whose resize
      // event the browser coalesced or reported before layout settled.
      await page.$eval('#nodesRegionFilter .region-dropdown-menu', (el) => { el.style.left = '4000px'; });
      await page.evaluate(() => window.dispatchEvent(new Event('orientationchange')));
      await page.waitForTimeout(400);
      const m = await inside();
      assert(m.w > 0, 'the menu closed or was re-rendered on orientationchange');
      assert(m.r <= m.vw + 0.5 && m.l >= -0.5, `menu ${m.l.toFixed(0)}..${m.r.toFixed(0)} outside 0..${m.vw} after orientationchange`);
    });
    await step('no re-placement work once the menu is closed', async () => {
      await page.click('#nodesRegionFilter .region-dropdown-trigger');
      await page.$eval('#nodesRegionFilter .region-dropdown-menu', (el) => { el.style.left = '123px'; });
      await page.setViewportSize({ width: 900, height: 800 });
      await page.waitForTimeout(400);
      const left = await page.$eval('#nodesRegionFilter .region-dropdown-menu', (el) => el.style.left);
      assert(left === '123px', 'closed menu was repositioned: left=' + left);
    });
    await ctx.close();
  }
  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
