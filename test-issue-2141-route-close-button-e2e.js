/**
 * E2E (#2141): the map's own close button and the Route panel's width.
 *
 *  1. The Leaflet "Close route / Close path / Close view" button sat under
 *     the Map Controls gear, top right (only a 4 px edge showed), and in the
 *     path and estimated-nodes views the open Map Controls panel lay over
 *     that corner on a computer. For the route, path and estimated-nodes
 *     views at 1280x800, 820x1180 and 375x560 (touch): the button lies
 *     inside the window and the map, below the gear, is the topmost element
 *     at its centre and at four points near its corners, overlaps no other
 *     control, and a real click (tap on the phone) closes the view. In the
 *     route view that means the whole route view: the Route panel, route
 *     mode and the route link go, as with the panel's own close button.
 *  2. The Route panel could be dragged to 700 px at any window width, so at
 *     768 px the map was 36 px wide. At 768x1024: a saved 700 px leaves the
 *     map at least 280 px and the saved width stays 700 (also after a press
 *     on the drag handle that does not move); a real drag to the right stops
 *     with the map at 280 px; narrowing a 1280 px window with the route open
 *     keeps the map at 280 px and widening it again gives back the saved
 *     width; with the side pane open the map still keeps 280 px.
 *  3. At 375x560 (touch) a saved 480 px is not used: the bottom sheet is as
 *     wide as the phone, closed and expanded.
 *  4. No page errors.
 *
 * Read-only: nothing is written to the server.
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-issue-2141-route-close-button-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)

const BASE = process.env.BASE_URL || 'http://localhost:13581';
// A 22-hop route in test-fixtures/e2e-fixture.db with 14 hops on the map.
const ROUTE_HASH = process.env.ROUTE_HASH || '57224a4a01c9c682';
const GPS_TRAIL = { sender: 'e2e-2141', points: [{ lat: 56.15, lon: 10.2 }, { lat: 56.17, lon: 10.22 }, { lat: 56.2, lon: 10.25 }] };
const VIEWS = [
  { name: 'route', title: 'Close route', hash: '#/map?packet=' + ROUTE_HASH },
  { name: 'path', title: 'Close path', hash: '#/map', trail: GPS_TRAIL },
  { name: 'estimated nodes', title: 'Close view', hash: '#/map?estimatedNodes=1' },
];
const SIZES = [{ width: 1280, height: 800 }, { width: 820, height: 1180 }, { width: 375, height: 560 }];
const MAP_MIN = 280; // px the map keeps beside the Route panel
const TOL = 1;

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.message || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #2141 the map's close button and the Route panel width against ${BASE} ===\n`);

  async function newPage(viewport, opts) {
    opts = opts || {};
    const mobile = viewport.width < 600;
    const ctx = await browser.newContext({ viewport, hasTouch: mobile, isMobile: mobile });
    await ctx.addInitScript((o) => {
      try {
        localStorage.setItem('meshcore-user-level', 'experienced');
        for (const h of ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']) localStorage.setItem('meshcore-gesture-hints-' + h, 'seen');
        if (!sessionStorage.getItem('e2e-2141-seeded')) {
          if (o.sidebarWidth) localStorage.setItem('mc-rt-sidebar-width', String(o.sidebarWidth));
          if (o.trail) sessionStorage.setItem('map-gps-trail', JSON.stringify(o.trail));
          sessionStorage.setItem('e2e-2141-seeded', '1');
        }
      } catch (_) {}
    }, { sidebarWidth: opts.sidebarWidth || null, trail: opts.trail || null });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    return { ctx, page, errors, mobile };
  }
  const settle = (page) => page.waitForTimeout(700);

  // ── 1. The close button ─────────────────────────────────────────────────
  for (const v of VIEWS) {
    for (const vp of SIZES) {
      const label = v.name + ' view, ' + vp.width + 'x' + vp.height;
      await step(`1: ${label}: the close button is in full view below the gear, clear of other controls, and closes the view`, async () => {
        const { ctx, page, errors, mobile } = await newPage(vp, { trail: v.trail });
        try {
          await page.goto(BASE + '/' + v.hash);
          const sel = 'a[title="' + v.title + '"]';
          await page.waitForSelector(sel, { timeout: 20000 });
          if (v.name === 'route') await page.waitForSelector('.mc-rt-marker-icon', { timeout: 20000 });
          await settle(page);
          const g = await page.evaluate((sel) => {
            const btn = document.querySelector(sel);
            const b = btn.getBoundingClientRect();
            const r = (e) => { const x = e.getBoundingClientRect(); return { left: x.left, top: x.top, right: x.right, bottom: x.bottom, width: x.width, height: x.height }; };
            const pts = [[0.5, 0.5], [0.15, 0.15], [0.85, 0.15], [0.15, 0.85], [0.85, 0.85]].map(([fx, fy]) => {
              const hit = document.elementFromPoint(b.left + b.width * fx, b.top + b.height * fy);
              return !!hit && btn.contains(hit) || hit === btn;
            });
            // Every other control that is shown: overlaps are not allowed.
            const others = [...document.querySelectorAll(
              '.map-controls-toggle, .map-controls, .leaflet-control, .mc-rt-sidebar, #mapPaneToggle, .map-profile-toggle, .map-reach-toggle')]
              .filter((e) => !e.contains(btn) && getComputedStyle(e).display !== 'none' && getComputedStyle(e).visibility !== 'hidden')
              .map((e) => Object.assign(r(e), { name: (e.id || e.className).toString().slice(0, 40) }))
              .filter((x) => x.width && x.height);
            const gear = r(document.querySelector('.map-controls-toggle'));
            return { btn: r(btn), pts, others, gear, map: r(document.getElementById('leaflet-map')), iw: innerWidth, ih: innerHeight };
          }, sel);
          const b = g.btn;
          assert(b.width >= 30 && b.height >= 30, 'button is ' + b.width + 'x' + b.height);
          assert(b.left >= 0 && b.top >= 0 && b.right <= g.iw + TOL && b.bottom <= g.ih + TOL, 'button lies outside the window');
          assert(b.left >= g.map.left - TOL && b.right <= g.map.right + TOL && b.top >= g.map.top - TOL, 'button lies outside the map');
          assert(g.pts.every(Boolean), 'button covered at ' + g.pts.map((x) => x ? 'ok' : 'covered').join(', ') + ' (centre, then corners)');
          assert(b.top >= g.gear.bottom, 'button top ' + b.top + ' is not below the gear (bottom ' + g.gear.bottom + ')');
          // On touch the gear's hit area is grown to 44 px (style.css #1170).
          const grow = mobile ? Math.max(0, (44 - g.gear.height) / 2) : 0;
          const hits = g.others.filter((o) => {
            const d = /map-controls-toggle/.test(o.name) ? grow : 0;
            return b.left < o.right + d && b.right > o.left - d && b.top < o.bottom + d && b.bottom > o.top - d;
          });
          assert(!hits.length, 'button overlaps ' + hits.map((o) => o.name + ' ' + [o.left, o.top, o.right, o.bottom].map(Math.round)).join('; '));
          // A real click, or a real tap on the phone.
          const cx = b.left + b.width / 2, cy = b.top + b.height / 2;
          if (mobile) await page.touchscreen.tap(cx, cy); else await page.mouse.click(cx, cy);
          await settle(page);
          const after = await page.evaluate((sel) => ({
            btn: !!document.querySelector(sel), sidebar: !!document.querySelector('.mc-rt-sidebar'),
            active: document.body.classList.contains('mc-route-active'), hash: location.hash,
          }), sel);
          assert(!after.btn, 'the close button is still there after the ' + (mobile ? 'tap' : 'click'));
          if (v.name === 'route') {
            assert(!after.sidebar && !after.active, 'the route view is still open (panel ' + after.sidebar + ', route mode ' + after.active + ')');
            assert(!/[?&]packet=/.test(after.hash), 'the route link is still in the address: ' + after.hash);
          }
          assert(!errors.length, 'page errors: ' + errors.join(' | '));
        } finally { await ctx.close(); }
      });
    }
  }

  // ── 2. The panel's width on a narrow tablet ─────────────────────────────
  async function openRoute(page) {
    await page.goto(BASE + '/#/map?packet=' + ROUTE_HASH);
    await page.waitForSelector('.mc-rt-marker-icon', { timeout: 20000 });
    await settle(page);
  }
  const geom = (page) => page.evaluate(() => {
    const r = (s) => { const e = document.querySelector(s); const b = e.getBoundingClientRect(); return { left: b.left, right: b.right, width: b.width }; };
    const map = window.__mc_map, el = document.getElementById('leaflet-map');
    return { sb: r('.mc-rt-sidebar'), map: r('#leaflet-map'), pane: r('#mapSidePane'), saved: localStorage.getItem('mc-rt-sidebar-width'),
      leafletX: map.getSize().x, clientX: el.clientWidth };
  });
  function assertMapKept(g, label) {
    assert(g.map.width >= MAP_MIN - TOL, label + ': map is ' + Math.round(g.map.width) + ' px wide (want ' + MAP_MIN + ' or more)');
    assert(Math.abs(g.map.left - g.sb.right) <= TOL, label + ': map starts at ' + g.map.left + ', panel ends at ' + g.sb.right);
    assert(Math.abs(g.map.right - g.pane.left) <= TOL, label + ': map ends at ' + g.map.right + ', side pane at ' + g.pane.left);
    assert(Math.abs(g.leafletX - g.clientX) <= TOL, label + ': Leaflet width ' + g.leafletX + ' is not the box ' + g.clientX);
  }

  await step('2: 768x1024, saved 700 px: the map keeps 280 px, the saved width stays, also after a press on the handle', async () => {
    const { ctx, page, errors } = await newPage({ width: 768, height: 1024 }, { sidebarWidth: 700 });
    try {
      await openRoute(page);
      const g = await geom(page);
      assertMapKept(g, 'opened');
      assert(Math.abs(g.map.width - MAP_MIN) <= TOL, 'map is ' + g.map.width + ' px, the panel did not take the room up to the limit');
      assert(g.saved === '700', 'saved width is ' + g.saved + ' after opening');
      const h = await page.evaluate(() => { const b = document.querySelector('.mc-rt-resize-handle').getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + 200 }; });
      await page.mouse.move(h.x, h.y);
      await page.mouse.down();
      await page.mouse.up();
      await settle(page);
      const p = await geom(page);
      assert(p.saved === '700', 'saved width is ' + p.saved + ' after a press on the handle');
      assertMapKept(p, 'after a press');
      assert(!errors.length, 'page errors: ' + errors.join(' | '));
    } finally { await ctx.close(); }
  });

  await step('2: 768x1024: a real drag to the right stops with the map at 280 px', async () => {
    const { ctx, page, errors } = await newPage({ width: 768, height: 1024 });
    try {
      await openRoute(page);
      const h = await page.evaluate(() => { const b = document.querySelector('.mc-rt-resize-handle').getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + 200 }; });
      await page.mouse.move(h.x, h.y);
      await page.mouse.down();
      await page.mouse.move(h.x + 400, h.y, { steps: 10 });
      await page.mouse.up();
      await settle(page);
      const g = await geom(page);
      assertMapKept(g, 'after the drag');
      assert(Math.abs(g.map.width - MAP_MIN) <= TOL, 'map is ' + g.map.width + ' px after a drag to the limit');
      assert(Number(g.saved) === Math.round(g.sb.width), 'saved ' + g.saved + ' is not the panel width shown, ' + g.sb.width);
      assert(!errors.length, 'page errors: ' + errors.join(' | '));
    } finally { await ctx.close(); }
  });

  await step('2: 1280 → 768 → 1280 with a saved 700 px: the map keeps 280 px, widening gives the 700 px back', async () => {
    const { ctx, page, errors } = await newPage({ width: 1280, height: 800 }, { sidebarWidth: 700 });
    try {
      await openRoute(page);
      const w = await geom(page);
      assert(Math.abs(w.sb.width - 700) <= TOL, 'panel is ' + w.sb.width + ' px at 1280');
      await page.setViewportSize({ width: 768, height: 800 });
      await settle(page);
      const n = await geom(page);
      assertMapKept(n, 'narrowed to 768');
      assert(n.saved === '700', 'saved width is ' + n.saved + ' after narrowing');
      await page.setViewportSize({ width: 1280, height: 800 });
      await settle(page);
      const b = await geom(page);
      assert(Math.abs(b.sb.width - 700) <= TOL, 'panel is ' + b.sb.width + ' px after widening again');
      assertMapKept(b, 'widened to 1280');
      assert(!errors.length, 'page errors: ' + errors.join(' | '));
    } finally { await ctx.close(); }
  });

  await step('2: 768x1024, saved 700 px, side pane opened: the map still keeps 280 px', async () => {
    const { ctx, page, errors } = await newPage({ width: 768, height: 1024 }, { sidebarWidth: 700 });
    try {
      await openRoute(page);
      await page.click('#mapPaneToggle', { timeout: 5000 });
      await settle(page);
      const g = await geom(page);
      assert(g.pane.width > 300, 'side pane did not open: ' + g.pane.width);
      assertMapKept(g, 'side pane open');
      assert(!errors.length, 'page errors: ' + errors.join(' | '));
    } finally { await ctx.close(); }
  });

  // ── 3. The phone ignores the saved width ────────────────────────────────
  await step('3: 375x560 (touch), saved 480 px: the bottom sheet is as wide as the phone, closed and expanded', async () => {
    const { ctx, page, errors } = await newPage({ width: 375, height: 560 }, { sidebarWidth: 480 });
    try {
      await openRoute(page);
      const sheet = () => page.evaluate(() => { const b = document.querySelector('.mc-rt-sidebar').getBoundingClientRect(); return { left: b.left, right: b.right, width: b.width }; });
      const c = await sheet();
      assert(Math.abs(c.left) <= TOL && Math.abs(c.width - 375) <= TOL, 'closed sheet spans ' + c.left + '..' + c.right);
      await page.tap('.mc-rt-mobile-handle');
      await settle(page);
      const e = await sheet();
      assert(Math.abs(e.left) <= TOL && Math.abs(e.width - 375) <= TOL, 'expanded sheet spans ' + e.left + '..' + e.right);
      const saved = await page.evaluate(() => localStorage.getItem('mc-rt-sidebar-width'));
      assert(saved === '480', 'the phone changed the saved width to ' + saved);
      assert(!errors.length, 'page errors: ' + errors.join(' | '));
    } finally { await ctx.close(); }
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
