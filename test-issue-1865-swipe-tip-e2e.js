/**
 * E2E (#1865): the tip "swipe in from the left edge to open navigation"
 * shows only where that swipe opens the navigation drawer: on a touch
 * screen wider than 768 px (nav-drawer.js, Option A). At 768 px and below
 * the drawer is off and the bottom bar's More opens the same pages.
 *
 *   1. 375x560, 360x640 and 768x1024 with touch: no edge tip on any page.
 *      The other tips (row swipe on Packets, tab swipe on the Map) still
 *      show, and at 375x560 and 360x640 no tip covers the bottom bar.
 *   2. 820x1180 and 1180x820 with touch, light and dark, cold start, on
 *      the Network Digest, Account one-click, the Map and Analytics: the tip
 *      shows in its slot at the bottom, in room the page leaves for it
 *      (the map ends above it), covering no heading or control (it waits
 *      hidden while one is under it and shows once a scroll clears the
 *      spot), not under another tip; a polite status that never takes the
 *      focus, readable (contrast >= 4.5); nothing on the page moves at Got
 *      it; the touch swipe it describes really opens the drawer; after Got
 *      it a reload shows no tip, and no room is kept for it.
 *   2b. On Packets and Wire at the same sizes the edge lies in a sideways
 *      scroller, where the browser takes the swipe for a scroll and the
 *      drawer does not open (nav-drawer.js edgeSwipeOpens()): no tip, and a
 *      real swipe there indeed opens nothing.
 *   3. After the auto-fade the next page does not show it again.
 *   4. Turned from 1024x768 to 768x1024 while the tip is up: it goes, is
 *      not stored as seen, and shows again once the screen is wide.
 *   5. None with a mouse at 1280x800, in an embed (the drawer is hidden),
 *      nor on a wall display (kiosk=1).
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1865-swipe-tip-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const TIP = '[data-gesture-hint="edge-drawer"]';
const PHONES = [{ width: 375, height: 560 }, { width: 360, height: 640 }, { width: 768, height: 1024 }];
const TABLETS = [{ width: 820, height: 1180 }, { width: 1180, height: 820 }];
const THEMES = ['light', 'dark'];
const PK = '1a2b3c4d5e6f' + '77'.repeat(26);
// Ready selectors in the DOM ('attached'): some are laid out differently on a phone.
const WIRE = { name: 'Wire', hash: '#/wire', ready: '.wire-page .wire-scroll' };
const PACKETS = { name: 'Packets', hash: '#/packets', ready: '#app table tbody tr' };
// The numbers, not the heading: they come later and move the page under the tip.
const DIGEST = { name: 'Network Digest', hash: '#/tools/network-digest', ready: '#network-digest-content .stat-card' };
const ACCOUNT = { name: 'Account one-click', hash: '#/account?tab=links', ready: '[data-testid="account-restore"]' };
// settled: the page has all its content, for the layout Got it must not move.
// The map marks data-loaded once its nodes are in and its controls built (map.js
// loadNodes()); its zoom control is there before, and a control row moves after.
// Only the layout waits for it: with every API answer 2 s late the map settles
// at 8.3 s, and the tip that showed at 1.1 s fades at 9.1 s.
const MAP = { name: 'Map', hash: '#/map', ready: '.leaflet-container .leaflet-control-zoom', settled: '#leaflet-map[data-loaded="true"]' };
const ANALYTICS = { name: 'Analytics', hash: '#/analytics', ready: '#app .stat-card, #app .analytics-card' };
const PHONE_PAGES = [WIRE, DIGEST, PACKETS, ACCOUNT, MAP];
const TIP_PAGES = [DIGEST, ACCOUNT, MAP, ANALYTICS];
const NO_DRAWER_PAGES = [PACKETS, WIRE];

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

// A screen of `vp`: touch unless opts.mouse; phones (<= 768) as mobile.
async function screen(browser, vp, theme, opts) {
  opts = opts || {};
  const ctx = await browser.newContext(opts.mouse ? { viewport: vp }
    : { viewport: vp, hasTouch: true, isMobile: vp.width <= 768 });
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

// Routes still answering while the context closes can throw in the handlers:
// drop them first and let the ones in flight end.
async function closeScreen(ctx) {
  await ctx.unrouteAll({ behavior: 'ignoreErrors' });
  await ctx.close();
}

// A touch swipe across the middle of the page (CDP touch events, so the page
// gets pointerType "touch"), well away from the left edge and the tip. Returns
// once the page has stopped moving: a lift at speed can start a fling in
// Chrome, and a tap while one runs only stops it, with no click.
async function midSwipe(page, vp) {
  const cdp = await page.context().newCDPSession(page);
  const y = Math.round(vp.height * 0.4), x0 = Math.round(vp.width * 0.7);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x0, y }] });
  for (let i = 1; i <= 12; i++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x0 - i * 20, y }] });
    await page.waitForTimeout(16);
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
  // Stable position over 10 frames in a row (no fixed wait).
  await page.evaluate(() => new Promise((resolve) => {
    const pos = () => document.scrollingElement.scrollTop + ',' + document.scrollingElement.scrollLeft;
    let last = pos(), still = 0;
    (function frame() {
      const now = pos();
      still = now === last ? still + 1 : 0;
      last = now;
      if (still >= 10) resolve(); else requestAnimationFrame(frame);
    })();
  }));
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
      others: Array.from(document.querySelectorAll('[data-gesture-hint]:not(' + T + ') .gesture-hint-inner')).map(box),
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

// The shown tips: id and pill box.
async function hints(page) {
  return page.evaluate(() => Array.from(document.querySelectorAll('[data-gesture-hint]')).map(h => {
    const b = h.querySelector('.gesture-hint-inner').getBoundingClientRect();
    return { id: h.getAttribute('data-gesture-hint'), t: b.top, b: b.bottom, visible: getComputedStyle(h).visibility !== 'hidden' };
  }));
}

// A real touch swipe (CDP touch events, so the page gets pointerType
// "touch") from the left edge's trigger zone (24-44 px) to the right.
async function touchSwipe(page, vp) {
  const cdp = await page.context().newCDPSession(page);
  const y = Math.round(vp.height * 0.4);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 32, y }] });
  for (let i = 1; i <= 12; i++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 32 + i * 24, y }] });
    await page.waitForTimeout(16);
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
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
  console.log('\n=== #1865 the edge swipe tip only where the edge swipe works, against ' + BASE + ' ===\n');

  // 1. Phones and 768 px: no edge tip; the other tips still show, above the bottom bar.
  for (const vp of PHONES) {
    for (const pg of PHONE_PAGES) {
      await step(vp.width + 'x' + vp.height + ' ' + pg.name + ': no edge tip; the other tips keep off the bottom bar', async () => {
        const { ctx, page, errors } = await screen(browser, vp, 'light');
        await page.goto(BASE + '/' + pg.hash, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector(pg.ready, { state: 'attached', timeout: 15000 });
        await page.waitForTimeout(1800); // past the 800 ms show delay
        assert(await page.locator(TIP).count() === 0, 'the edge tip shows at ' + vp.width + ' px');
        assert(await page.evaluate(() => window.__navDrawer && window.__navDrawer.edgeSwipeOpens(innerHeight / 2) === false), 'the drawer opens at ' + vp.width + ' px');
        const shown = await hints(page);
        if (pg.name === 'Packets') assert(shown.some(h => h.id === 'row-swipe'), 'the row swipe tip is gone: ' + JSON.stringify(shown));
        if (pg.name === 'Map') assert(shown.some(h => h.id === 'tab-swipe'), 'the tab swipe tip is gone: ' + JSON.stringify(shown));
        if (vp.width < 768) {
          const nav = await page.locator('[data-bottom-nav]').boundingBox();
          assert(nav && nav.height > 0, 'no bottom bar');
          shown.forEach(h => assert(h.b <= nav.y + 0.5, h.id + ' covers the bottom bar: pill bottom ' + h.b + ', bar top ' + nav.y));
        }
        assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
        await closeScreen(ctx);
      });
    }
  }

  // 2. Tablets: the tip, covering nothing; the swipe opens the drawer; Got it holds.
  let waited = 0, shownFirst = 0;
  for (const vp of TABLETS) for (const theme of THEMES) for (const pg of TIP_PAGES) {
    const label = vp.width + 'x' + vp.height + ' ' + theme + ', ' + pg.name;
    await step(label + ': tip covers nothing, polite, the swipe opens the drawer, Got it holds', async () => {
      const { ctx, page, errors } = await screen(browser, vp, theme);
      await page.goto(BASE + '/' + pg.hash, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(pg.ready, { timeout: 15000 });
      const focusBefore = await page.evaluate(() => document.activeElement && (document.activeElement.id || document.activeElement.tagName));
      await waitTip(page);
      let s = await tipState(page);
      assert(s.role === 'status' && s.live === 'polite', 'not a polite status: ' + JSON.stringify(s));
      assert(!s.inTip && s.active === focusBefore, 'the tip moved the focus: ' + focusBefore + ' -> ' + s.active);
      assert(s.pill.l >= 0 && s.pill.r <= vp.width && s.pill.b <= vp.height, 'the tip leaves the screen: ' + JSON.stringify(s.pill));
      assert(s.pill.t > vp.height / 2, 'the tip is not in its bottom slot: ' + JSON.stringify(s.pill));
      s.others.forEach(o => assert(o.b <= s.pill.t || o.t >= s.pill.b, 'another tip overlaps it: ' + JSON.stringify(o) + ' / ' + JSON.stringify(s.pill)));
      if (s.map) assert(s.map.b <= s.pill.t + 0.5, 'the map runs under the tip: map ' + JSON.stringify(s.map) + ' pill ' + JSON.stringify(s.pill));
      if (!s.visible) {
        // Something is in the slot, so the tip waits; a scroll clears it.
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
      if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: process.env.SCREENSHOT_DIR + '/1865-' + vp.width + 'x' + vp.height + '-' + theme + '-' + pg.name.replace(/\W+/g, '-') + '.png' });
      // Got it holds, and nothing moves when the tip goes. Tapped before the
      // swipe below: that swipe lifts at full speed, which Chrome takes as a
      // fling, and a tap while it counts one as running only stops it, with no
      // click: tapped 0.4 s after it, 9 and 13 of 200 taps were lost (two busy
      // cores), as were 2 of 64 in a review run; none without the swipe.
      if (pg.settled) await page.waitForSelector(pg.settled, { state: 'attached', timeout: 15000 });
      const before = await layout(page);
      await page.locator(TIP + ' [data-gesture-hint-dismiss]').tap();
      await page.waitForSelector(TIP, { state: 'detached', timeout: 2000 });
      await page.waitForTimeout(400);
      const moved = sameLayout(before, await layout(page));
      assert(!moved, 'the page moved when the tip went: ' + moved);
      assert(await page.evaluate(() => localStorage.getItem('meshcore-gesture-hints-edge-drawer')) === 'seen', 'Got it was not stored');
      // What it says works here.
      assert(!(await page.evaluate(() => window.__navDrawer.isOpen())), 'the drawer is open already');
      await touchSwipe(page, vp);
      await page.waitForFunction(() => window.__navDrawer.isOpen(), null, { timeout: 2000 });
      await page.evaluate(() => window.__navDrawer.close());
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector(pg.ready, { timeout: 15000 });
      await page.waitForTimeout(1800);
      assert(await page.locator(TIP).count() === 0, 'the tip came back after Got it and a reload');
      assert(await page.evaluate(() => !document.documentElement.style.getPropertyValue('--gesture-tip-h')), 'room kept in the page for the tip');
      assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
      await closeScreen(ctx);
    });
  }

  // A swipe is not a dismissal. In a context of its own: after a swipe Chrome
  // swallows a tap for about 0.3 s whatever the page does (the lift can start a
  // fling), so Got it is not tapped on this page afterwards.
  for (const vp of TABLETS) {
    await step(vp.width + 'x' + vp.height + ': a swipe across the page with the edge tip up leaves it there, unseen', async () => {
      const { ctx, page, errors } = await screen(browser, vp, 'light');
      await page.goto(BASE + '/' + DIGEST.hash, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(DIGEST.ready, { timeout: 15000 });
      await waitTip(page);
      assert(await page.locator(TIP).count() === 1, 'no tip to swipe over');
      await midSwipe(page, vp);
      assert(await page.locator(TIP).count() === 1, 'the tip went with a swipe, before Got it was tapped');
      assert(await page.evaluate(() => localStorage.getItem('meshcore-gesture-hints-edge-drawer')) === null, 'a swipe stored the tip as seen');
      assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
      await closeScreen(ctx);
    });
  }

  for (const vp of TABLETS) for (const pg of NO_DRAWER_PAGES) {
    await step(vp.width + 'x' + vp.height + ' ' + pg.name + ': the edge swipe opens nothing there, and no edge tip', async () => {
      const { ctx, page, errors } = await screen(browser, vp, 'light');
      await page.goto(BASE + '/' + pg.hash, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(pg.ready, { state: 'attached', timeout: 15000 });
      await page.waitForTimeout(1800);
      assert(await page.locator(TIP).count() === 0, 'the edge tip shows on ' + pg.name);
      // #1889: the row swipe does nothing above 768 px, so no row tip on a tablet either.
      if (pg === PACKETS) assert(await page.locator('[data-gesture-hint="row-swipe"]').count() === 0, 'the row swipe tip shows at ' + vp.width + ' px, where the swipe does nothing');
      await page.evaluate(() => GestureHints.reset()); // the swipe must not land on a pill
      await touchSwipe(page, vp);
      await page.waitForTimeout(600);
      assert(!(await page.evaluate(() => window.__navDrawer.isOpen())), 'the drawer opened: then the tip should show on ' + pg.name);
      assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
      await closeScreen(ctx);
    });
  }

  await step('the tablet cases cover both a tip shown at once and one that waits for a scroll, or say which', async () => {
    console.log('    (shown at once: ' + shownFirst + ', waited for a scroll: ' + waited + ')');
    assert(shownFirst > 0, 'no case showed the tip at once');
  });

  // 3. Shown once per visit after the auto-fade.
  await step('820x1180: after the auto-fade the next page does not show the tip again', async () => {
    const { ctx, page, errors } = await screen(browser, TABLETS[0], 'light');
    await page.goto(BASE + '/#/tools/network-digest', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#app h1, #app h2', { timeout: 15000 });
    await waitTip(page);
    await page.waitForSelector(TIP, { state: 'detached', timeout: 12000 }); // 8 s auto-fade
    await page.evaluate(() => { location.hash = '#/analytics'; });
    await page.waitForTimeout(2000);
    assert(await page.locator(TIP).count() === 0, 'the tip showed again on the next page');
    assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
    await closeScreen(ctx);
  });

  // 4. A tablet turned narrow while the tip is up.
  await step('1024x768 turned to 768x1024 with the tip up: it goes, not seen, and comes back once wide', async () => {
    const { ctx, page, errors } = await screen(browser, { width: 1024, height: 768 }, 'dark');
    await page.goto(BASE + '/#/tools/network-digest', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#app h1, #app h2', { timeout: 15000 });
    await waitTip(page);
    await page.setViewportSize({ width: 768, height: 1024 });
    await page.waitForSelector(TIP, { state: 'detached', timeout: 1500 });
    assert(await page.evaluate(() => localStorage.getItem('meshcore-gesture-hints-edge-drawer')) === null, 'stored as seen');
    await page.waitForTimeout(8500); // past the fade it would have had
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.evaluate(() => { location.hash = '#/analytics'; });
    await page.waitForSelector(TIP, { state: 'attached', timeout: 5000 });
    assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
    await closeScreen(ctx);
  });

  // 5. A mouse, and a wall display.
  await step('1280x800 with a mouse: no edge tip, and the page keeps its space', async () => {
    const { ctx, page } = await screen(browser, { width: 1280, height: 800 }, 'light', { mouse: true });
    await page.goto(BASE + '/#/tools/network-digest', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#app h1, #app h2', { timeout: 15000 });
    await page.waitForTimeout(2000);
    assert(await page.locator('[data-gesture-hint]').count() === 0, 'a tip shows with a mouse');
    const r = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--bottom-nav-reserve').trim());
    assert(r === '0px', '--bottom-nav-reserve is ' + r);
    await closeScreen(ctx);
  });

  await step('1180x820 embed #/map?embed=1 (the drawer is hidden there): no edge tip', async () => {
    const { ctx, page } = await screen(browser, TABLETS[1], 'light');
    await page.goto(BASE + '/#/map?embed=1', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.leaflet-container', { timeout: 15000 });
    await page.waitForTimeout(2500);
    assert(await page.evaluate(() => document.body.classList.contains('embed')), 'not in embed mode');
    assert(await page.locator(TIP).count() === 0, 'the edge tip shows in an embed, where the drawer is hidden');
    await closeScreen(ctx);
  });

  for (const hash of ['#/map?kiosk=1', '#/live?kiosk=1']) {
    await step('1180x820 wall display ' + hash + ': no tip', async () => {
      const { ctx, page } = await screen(browser, TABLETS[1], 'dark');
      await page.goto(BASE + '/' + hash, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#app', { timeout: 15000 });
      await page.waitForTimeout(2500);
      assert(await page.locator('[data-gesture-hint]').count() === 0, 'a tip shows on a wall display');
      await closeScreen(ctx);
    });
  }

  await browser.close();
  console.log('\ntest-issue-1865-swipe-tip-e2e.js: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
