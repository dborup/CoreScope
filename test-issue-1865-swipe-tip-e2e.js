/**
 * E2E (#1865): on a phone's first visit, the swipe tip ("swipe in from the
 * left edge to open navigation") never covers the page's heading or
 * controls. It docks in its own space above the bottom navigation.
 *
 * Cold start (nothing in localStorage) on a touch phone at 375x560 and
 * 360x640, light and dark, on MeshView Wire (with its filter rows), the
 * Network Digest, Account with the one-click "Check the name" result panel,
 * and the Map:
 *
 *   1. the tip shows, docked between the page and the bottom nav: no
 *      heading or control lies under it (a hit test over the pill with the
 *      pill out of the way), it does not overlap the nav, and on the map the
 *      map (its controls and docked sheet with it) ends above it; on a page
 *      that scrolls under the nav and has a control in that strip, the tip
 *      waits hidden, and shows, covering nothing, once the visitor scrolls
 *      to the end;
 *   2. it is a polite status (role=status, aria-live=polite) and it never
 *      takes the focus; its text is readable on its pill (contrast >= 4.5);
 *   3. no layout jump when it goes: every heading and control in the page
 *      keeps its box after Got it (and after the auto-fade, on the map);
 *   4. shown once: after Got it a reload shows no tip; after the auto-fade
 *      the next page does not show it again;
 *   5. not shown on a wall display (kiosk=1), nor on a computer (1280x800),
 *      where the page keeps the space it had.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1865-swipe-tip-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const TIP = '[data-gesture-hint="edge-drawer"]';
const PHONES = [{ width: 375, height: 560 }, { width: 360, height: 640 }];
const THEMES = ['light', 'dark'];
const PK = '1a2b3c4d5e6f' + '77'.repeat(26);
const PAGES = [
  { name: 'Wire', hash: '#/wire', ready: '.wire-page select, .wire-page input, #app select', heading: 'h1, h2' },
  { name: 'Network Digest', hash: '#/tools/network-digest', ready: '#app h1, #app h2', heading: 'h1, h2' },
  { name: 'Account one-click', hash: '#/account?tab=links', ready: '[data-testid="account-restore"]', heading: '[data-testid="account-restore"] strong' },
  { name: 'Map', hash: '#/map', ready: '.leaflet-container .leaflet-control-zoom', heading: '.leaflet-control-zoom' },
];

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

async function phone(browser, vp, theme) {
  const ctx = await browser.newContext({ viewport: vp, hasTouch: true, isMobile: true });
  await ctx.addInitScript(({ theme, pk }) => {
    try {
      localStorage.setItem('meshcore-theme', theme);
      localStorage.setItem('meshcore-oneclick-restore', JSON.stringify([{ pubkey: pk, originalName: 'Hilltop west', startedAt: 1 }]));
    } catch (_e) {}
  }, { theme, pk: PK });
  // Wire on, with its filter rows; the account API answered (the server runs with it off).
  await ctx.route(u => new URL(u).pathname === '/api/config/client', async r => {
    const res = await r.fetch();
    await r.fulfill({ response: res, body: JSON.stringify(Object.assign(await res.json(), { wireEnabled: true })) });
  });
  await ctx.route('**/api/wire?*', r => r.fulfill({ json: { enabled: true, window: '24h', asOf: Date.now(), truncated: false, events: [] } }));
  await ctx.route('**/api/account**', r => {
    const p = new URL(r.request().url()).pathname.slice(12);
    if (p === '/config') return r.fulfill({ json: { enabled: true, available: true, maxMyNodes: 200 } });
    if (p === '') return r.fulfill({ json: { identityPrefix: 'bbbbbbbb', identityName: 'Test', identities: [{ current: true, id: 'i' }],
      myNodes: [{ pubkey: PK, name: 'Hilltop', role: 'repeater' }], limits: { maxMyNodes: 200 }, links: [] } });
    return r.fulfill({ status: 404, json: {} });
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  return { ctx, page, errors };
}

// What lies under the tip: every heading or control a tap or a glance at a
// point of the pill would reach with the pill out of the way.
async function underTip(page) {
  return page.evaluate((T) => {
    const h = document.querySelector(T);
    const inner = h.querySelector('.gesture-hint-inner');
    const r = inner.getBoundingClientRect();
    const saved = h.style.visibility;
    h.style.visibility = 'hidden';
    const sel = 'a[href], button, input, select, textarea, summary, [role="button"], [role="tab"], [role="link"], ' +
      '[role="checkbox"], [role="switch"], tr[data-action], h1, h2, h3, h4, h5, h6, [role="heading"], .leaflet-control, .leaflet-popup';
    const out = new Set();
    for (let y = r.top + 1; y < r.bottom; y += 4) {
      for (let x = r.left + 1; x < r.right; x += 4) {
        const t = document.elementFromPoint(x, y);
        const c = t && t.closest(sel);
        if (c) out.add(c.tagName.toLowerCase() + (c.className && typeof c.className === 'string' ? '.' + c.className.trim().split(/\s+/).join('.') : '') +
          ' "' + (c.textContent || '').trim().slice(0, 24) + '"');
      }
    }
    h.style.visibility = saved;
    return Array.from(out);
  }, TIP);
}

async function tipState(page) {
  return page.evaluate((T) => {
    const h = document.querySelector(T);
    if (!h) return null;
    const box = (e) => { if (!e) return null; const b = e.getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom, w: b.width, h: b.height }; };
    const map = document.querySelector('.leaflet-container');
    return {
      visible: getComputedStyle(h).visibility !== 'hidden',
      pill: box(h.querySelector('.gesture-hint-inner')),
      nav: box(document.querySelector('[data-bottom-nav]')),
      map: box(map),
      role: h.getAttribute('role'), live: h.getAttribute('aria-live'),
      active: document.activeElement && (document.activeElement.id || document.activeElement.tagName),
      inTip: !!(document.activeElement && h.contains(document.activeElement)),
    };
  }, TIP);
}

// The boxes of the page's headings and controls in the viewport, and the
// map's size: what a layout jump would move.
async function layout(page) {
  return page.evaluate(() => {
    const els = document.querySelectorAll('#app h1, #app h2, #app h3, #app a[href], #app button, #app input, #app select, #app .leaflet-control, .leaflet-container');
    const out = [];
    els.forEach((e, i) => {
      const b = e.getBoundingClientRect();
      if (!b.width || !b.height || b.bottom < 0 || b.top > innerHeight) return;
      out.push(i + ':' + Math.round(b.left) + ',' + Math.round(b.top) + ',' + Math.round(b.width) + 'x' + Math.round(b.height));
    });
    return out;
  });
}

function sameLayout(a, b) {
  const diff = a.filter((x, i) => x !== b[i]).slice(0, 4);
  return a.length === b.length && diff.length === 0 ? '' : 'moved: ' + diff.join(' | ') + ' (before ' + a.length + ', after ' + b.length + ')';
}

async function contrast(page) {
  return page.evaluate((T) => {
    const inner = document.querySelector(T + ' .gesture-hint-inner');
    const parse = (c) => (c.match(/[\d.]+/g) || []).slice(0, 3).map(Number);
    const lum = (rgb) => { const [r, g, b] = rgb.map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
    const cs = getComputedStyle(inner);
    const a = lum(parse(cs.color)), b = lum(parse(cs.backgroundColor));
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  }, TIP);
}

async function waitTip(page) {
  await page.waitForSelector(TIP, { state: 'attached', timeout: 10000 });
  await page.waitForTimeout(400); // past the 240 ms slide-in and a placement poll
}

(async () => {
  let browser;
  try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  } catch (err) {
    if (process.env.CHROMIUM_REQUIRE === '1') { console.error(err); process.exit(1); }
    console.log('test-issue-1865-swipe-tip-e2e.js: SKIP (Chromium unavailable: ' + err.message.split('\n')[0] + ')');
    process.exit(0);
  }
  console.log('\n=== #1865 the swipe tip covers nothing, against ' + BASE + ' ===\n');

  let waited = 0, shownFirst = 0;
  for (const vp of PHONES) for (const theme of THEMES) for (const pg of PAGES) {
    const label = vp.width + 'x' + vp.height + ' ' + theme + ', ' + pg.name;
    await step(label + ': docked tip covers no heading or control, polite, no focus, no jump on Got it, shown once', async () => {
      const { ctx, page, errors } = await phone(browser, vp, theme);
      await page.goto(BASE + '/' + pg.hash, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(pg.ready, { timeout: 15000 });
      const focusBefore = await page.evaluate(() => document.activeElement && (document.activeElement.id || document.activeElement.tagName));
      await waitTip(page);
      let s = await tipState(page);
      assert(s.role === 'status' && s.live === 'polite', 'not a polite status: ' + JSON.stringify(s));
      assert(!s.inTip && s.active === focusBefore, 'the tip moved the focus: ' + focusBefore + ' -> ' + s.active);
      assert(s.pill.b <= s.nav.t + 0.5, 'the tip overlaps the bottom nav: pill ' + JSON.stringify(s.pill) + ' nav ' + JSON.stringify(s.nav));
      assert(s.pill.l >= 0 && s.pill.r <= vp.width, 'the tip leaves the screen: ' + JSON.stringify(s.pill));
      const heading = await page.locator(pg.heading).first().boundingBox();
      assert(heading && heading.y + heading.height <= s.pill.t, pg.name + ': the heading is not above the tip: ' + JSON.stringify(heading) + ' pill ' + JSON.stringify(s.pill));
      if (s.map) assert(s.map.b <= s.pill.t + 0.5, 'the map runs under the tip: map ' + JSON.stringify(s.map) + ' pill ' + JSON.stringify(s.pill));
      if (!s.visible) {
        // A page that scrolls under the nav: something is in the strip, so
        // the tip waits; at the page's end it has its own space.
        assert((await underTip(page)).length > 0, 'the tip hides with nothing under it');
        waited++;
        await page.evaluate(() => { const e = document.scrollingElement; e.scrollTop = e.scrollHeight; });
        await page.waitForTimeout(500);
        s = await tipState(page);
        assert(s.visible, 'the tip did not show at the end of the page');
      } else shownFirst++;
      const under = await underTip(page);
      assert(under.length === 0, 'the tip lies over: ' + under.join(', '));
      const c = await contrast(page);
      assert(c >= 4.5, 'the tip text contrast is ' + c.toFixed(2));
      if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: process.env.SCREENSHOT_DIR + '/1865-' + vp.width + '-' + theme + '-' + pg.name.replace(/\W+/g, '-') + '.png' });
      // No layout jump when it goes.
      const before = await layout(page);
      await page.locator(TIP + ' [data-gesture-hint-dismiss]').tap();
      await page.waitForSelector(TIP, { state: 'detached', timeout: 2000 });
      await page.waitForTimeout(400);
      const moved = sameLayout(before, await layout(page));
      assert(!moved, 'the page moved when the tip went: ' + moved);
      // Shown once.
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector(pg.ready, { timeout: 15000 });
      await page.waitForTimeout(1800);
      assert(await page.locator(TIP).count() === 0, 'the tip came back after Got it and a reload');
      assert(await page.evaluate(() => !document.documentElement.style.getPropertyValue('--gesture-tip-h')), 'room kept for a tip that does not show');
      assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
      await ctx.close();
    });
  }

  await step('the cases cover both a tip shown at once and one that waits for a scroll', async () => {
    assert(shownFirst > 0 && waited > 0, 'shown at once: ' + shownFirst + ', waited: ' + waited);
  });

  await step('375x560 Map: no layout jump at the auto-fade either, and the next page does not show the tip again', async () => {
    const { ctx, page, errors } = await phone(browser, PHONES[0], 'light');
    await page.goto(BASE + '/#/map', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.leaflet-control-zoom', { timeout: 15000 });
    await waitTip(page);
    const before = await layout(page);
    await page.waitForSelector(TIP, { state: 'detached', timeout: 12000 }); // 8 s auto-fade
    await page.waitForTimeout(400);
    const moved = sameLayout(before, await layout(page));
    assert(!moved, 'the page moved at the auto-fade: ' + moved);
    await page.evaluate(() => { location.hash = '#/packets'; });
    await page.waitForTimeout(2000);
    assert(await page.locator(TIP).count() === 0, 'the tip showed again on the next page');
    assert(await page.evaluate(() => !document.documentElement.style.getPropertyValue('--gesture-tip-h')), 'the next page did not get the room back');
    assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
    await ctx.close();
  });

  for (const hash of ['#/map?kiosk=1', '#/live?kiosk=1']) {
    await step('375x560 wall display ' + hash + ': no tip', async () => {
      const { ctx, page } = await phone(browser, PHONES[0], 'dark');
      await page.goto(BASE + '/' + hash, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#app', { timeout: 15000 });
      await page.waitForTimeout(2500);
      assert(await page.locator('[data-gesture-hint]').count() === 0, 'a tip shows on a wall display');
      await ctx.close();
    });
  }

  await step('1280x800 (touch): no swipe tip, and the page keeps its space', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, hasTouch: true });
    const page = await ctx.newPage();
    await page.goto(BASE + '/#/map', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.leaflet-control-zoom', { timeout: 15000 });
    await page.waitForTimeout(2000);
    assert(await page.locator(TIP).count() === 0, 'the swipe tip shows on a computer');
    const r = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--bottom-nav-reserve').trim());
    assert(r === '0px', '--bottom-nav-reserve is ' + r);
    await ctx.close();
  });

  await browser.close();
  console.log('\ntest-issue-1865-swipe-tip-e2e.js: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
