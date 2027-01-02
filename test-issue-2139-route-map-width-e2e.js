/**
 * E2E (#2139): with a route open on a computer or tablet, the map takes the
 * room the Route panel leaves instead of being pushed right past the window.
 *
 * On master route-view.css moved #leaflet-map right by the panel's 320 px
 * (left: 320px) while flex still sized it to the whole row, so at 1280x800
 * it reached x=1568: the attribution lay off screen and the map covered the
 * closed side pane's handle.
 *
 * Checks, each against the real layout and the real Leaflet map:
 *  1. at 768x1024, 820x1180, 1024x768, 1280x800 and 1600x900, with the panel
 *     at its usual 320 px and widened to 480 px (saved width): the map starts
 *     at the panel's right edge and ends at the side pane, inside the window;
 *     the attribution and the side pane's handle lie inside the window and
 *     are the topmost element at their centre; Leaflet's size is the box's;
 *  2. 1280x800, dragging the panel's handle by 160 px with the real mouse:
 *     the map follows the panel, Leaflet is told about the new size once
 *     (one 'resize' event for the whole drag, none while dragging), the
 *     width is saved and a reload opens with it;
 *  3. 1280x800, collapse and expand the panel: the map follows (36 px, then
 *     320 px) and Leaflet's size follows;
 *  4. 1280x800, a real click on the side pane's handle opens it beside the
 *     map, which shrinks to make room;
 *  5. 1280x800, a route marker placed so its tooltip ends 20 px inside the
 *     map's right edge (as Leaflet sees it) is on screen and its hover
 *     tooltip lies inside the window (route markers carry a tooltip, not a
 *     popup);
 *  6. leaving the route (Close, and a nav to plain #/map, and on to Live)
 *     puts the map back at full width and leaves no panel width behind;
 *  7. 375x560 (touch) and 767x1000, usual and saved width: the phone layout
 *     is unchanged (map full width from x=0 with no margin, the bottom sheet
 *     under it);
 *  8. (PR 2140 review, findings 1 and 2) 1280x800: after the reader moved
 *     the map, collapsing, expanding, dragging the panel and opening the
 *     side pane leave the reader's view alone (the route markers keep their
 *     x inside the map and the zoom stays, as PR 2138 asks for collapse); a
 *     window resize still fits the route again, as on master;
 *  9. (findings 3 and 6) 1280x800: a drag with a 500 ms pause in it: no
 *     Leaflet resize and no fit before mouseup; after mouseup one resize,
 *     within 100 ms of it (the observer waits 200 ms, so this one is the
 *     mouseup's own), and Leaflet's size is the box's;
 * 10. (finding 4) 1280x800: closing the route during a drag ends the drag:
 *     later moves and the mouseup set no panel width and save nothing;
 * 11. no page errors.
 *
 * Read-only: nothing is written to the server.
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-issue-2139-route-map-width-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)

const BASE = process.env.BASE_URL || 'http://localhost:13581';
// A 22-hop route in test-fixtures/e2e-fixture.db with 14 hops on the map.
const ROUTE_HASH = process.env.ROUTE_HASH || '57224a4a01c9c682';
const TOL = 1; // px

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.message || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

// GEOM runs in the page: the boxes this test compares, rounded to 0.1 px.
const GEOM = () => {
  const R = (s) => {
    const e = document.querySelector(s);
    if (!e) return null;
    const b = e.getBoundingClientRect();
    const r = (v) => Math.round(v * 10) / 10;
    return { left: r(b.left), top: r(b.top), right: r(b.right), bottom: r(b.bottom), width: r(b.width), height: r(b.height) };
  };
  const top = (s) => {
    const e = document.querySelector(s);
    if (!e) return false;
    const b = e.getBoundingClientRect();
    if (!b.width || !b.height) return false;
    const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
    return !!hit && (hit === e || e.contains(hit));
  };
  const map = window.__mc_map, el = document.getElementById('leaflet-map');
  const size = map && map.getSize ? map.getSize() : null;
  return {
    iw: innerWidth, ih: innerHeight,
    map: R('#leaflet-map'), wrap: R('#map-wrap'), sb: R('.mc-rt-sidebar'),
    attr: R('.leaflet-control-attribution'), pane: R('#mapSidePane'), toggle: R('#mapPaneToggle'),
    attrTop: top('.leaflet-control-attribution'), toggleTop: top('#mapPaneToggle'),
    leaflet: size ? { x: size.x, y: size.y } : null,
    client: el ? { x: el.clientWidth, y: el.clientHeight } : null,
    marginLeft: el ? getComputedStyle(el).marginLeft : null,
    routeActive: document.body.classList.contains('mc-route-active'),
    panelVar: document.body.style.getPropertyValue('--mc-rt-panel-w'),
  };
};

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #2139 the route map stays inside the window against ${BASE} ===\n`);

  async function newPage(viewport, opts) {
    opts = opts || {};
    const mobile = viewport.width < 600;
    const ctx = await browser.newContext({ viewport, hasTouch: mobile, isMobile: mobile });
    await ctx.addInitScript((o) => {
      try {
        localStorage.setItem('meshcore-user-level', 'experienced');
        for (const h of ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']) localStorage.setItem('meshcore-gesture-hints-' + h, 'seen');
        if (o.sidebarWidth && !sessionStorage.getItem('e2e-2139-seeded')) {
          localStorage.setItem('mc-rt-sidebar-width', String(o.sidebarWidth));
          sessionStorage.setItem('e2e-2139-seeded', '1');
        }
      } catch (_) {}
    }, { sidebarWidth: opts.sidebarWidth || null });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    return { ctx, page, errors };
  }
  async function openRoute(page) {
    await page.goto(BASE + '/#/map?packet=' + ROUTE_HASH);
    await page.waitForSelector('.mc-rt-marker-icon', { timeout: 20000 });
    await settle(page);
  }
  // The fit runs on a frame and again when the map's box settles (200 ms
  // debounce); the collapse and side pane invalidate after 220-280 ms.
  const settle = (page) => page.waitForTimeout(700);
  const geom = (page) => page.evaluate(GEOM);
  const near = (a, b) => Math.abs(a - b) <= TOL;

  // The map fills the row between the panel and the side pane, inside the
  // window, and Leaflet knows its size.
  function assertRoom(g, panelRight, label) {
    assert(g.routeActive, label + ': route mode is not active');
    assert(near(g.map.left, panelRight), label + ': map starts at ' + g.map.left + ', panel ends at ' + panelRight);
    assert(near(g.map.right, g.pane.left), label + ': map ends at ' + g.map.right + ', side pane starts at ' + g.pane.left);
    assert(g.map.right <= g.iw + TOL, label + ': map reaches x=' + g.map.right + ' in a ' + g.iw + ' px window');
    assert(g.attr.left >= 0 && g.attr.right <= g.iw + TOL && g.attr.bottom <= g.ih + TOL,
      label + ': attribution at ' + g.attr.left + '..' + g.attr.right + ' in a ' + g.iw + ' px window');
    assert(g.attr.right <= g.map.right + TOL, label + ': attribution ends past the map');
    assert(g.attrTop, label + ': the attribution is covered at its centre');
    assert(g.toggle.left >= 0 && g.toggle.right <= g.iw + TOL, label + ': side pane handle at ' + g.toggle.left + '..' + g.toggle.right);
    assert(g.toggleTop, label + ': the side pane handle is covered at its centre');
    assert(g.leaflet && near(g.leaflet.x, g.client.x) && near(g.leaflet.y, g.client.y),
      label + ': Leaflet size ' + JSON.stringify(g.leaflet) + ' is not the box ' + JSON.stringify(g.client));
  }

  // ── 1. Widths × panel widths ────────────────────────────────────────────
  const desk = [
    { width: 768, height: 1024 }, { width: 820, height: 1180 }, { width: 1024, height: 768 },
    { width: 1280, height: 800 }, { width: 1600, height: 900 },
  ];
  for (const vp of desk) {
    for (const sidebarWidth of [null, 480]) {
      const label = vp.width + 'x' + vp.height + ', panel ' + (sidebarWidth || 320) + ' px';
      await step(`1: ${label}: map beside the panel, attribution and side pane handle inside the window`, async () => {
        const { ctx, page, errors } = await newPage(vp, { sidebarWidth });
        try {
          await openRoute(page);
          const g = await geom(page);
          // #2141: the panel leaves the map 280 px beside the 32 px side pane.
          const want = Math.min(sidebarWidth || 320, vp.width - 32 - 280);
          assert(near(g.sb.width, want), 'panel is ' + g.sb.width + ' px wide (want ' + want + ')');
          assertRoom(g, g.sb.right, label);
          assert(!errors.length, 'page errors: ' + errors.join(' | '));
        } finally { await ctx.close(); }
      });
    }
  }

  // ── 2. Drag the panel wider ─────────────────────────────────────────────
  await step('2: 1280x800: dragging the panel 160 px wider moves the map with it, one Leaflet resize, width saved', async () => {
    const { ctx, page, errors } = await newPage({ width: 1280, height: 800 });
    try {
      await openRoute(page);
      await page.evaluate(() => {
        window.__e2e2139 = { resizes: 0, moves: 0 };
        window.__mc_map.on('resize', () => { window.__e2e2139.resizes++; });
        document.addEventListener('mousemove', () => { window.__e2e2139.moves++; }, true);
      });
      const h = await page.evaluate(() => {
        const b = document.querySelector('.mc-rt-resize-handle').getBoundingClientRect();
        return { x: b.left + b.width / 2, y: b.top + b.height / 3 };
      });
      await page.mouse.move(h.x, h.y);
      await page.mouse.down();
      await page.mouse.move(h.x + 160, h.y, { steps: 12 });
      const mid = await page.evaluate(() => Object.assign({}, window.__e2e2139, {
        sb: document.querySelector('.mc-rt-sidebar').getBoundingClientRect().right,
        map: document.getElementById('leaflet-map').getBoundingClientRect().left,
      }));
      await page.mouse.up();
      await settle(page);
      const g = await geom(page);
      const after = await page.evaluate(() => Object.assign({}, window.__e2e2139, { saved: localStorage.getItem('mc-rt-sidebar-width') }));
      assert(mid.moves >= 12, 'only ' + mid.moves + ' mouse moves reached the page');
      assert(near(mid.map, mid.sb), 'while dragging the map starts at ' + mid.map + ', the panel ends at ' + mid.sb);
      assert(mid.resizes === 0, 'Leaflet was told about the size ' + mid.resizes + ' times while dragging');
      assert(after.resizes === 1, 'Leaflet resize events for the drag: ' + after.resizes + ' (want 1)');
      assert(near(g.sb.width, 480), 'panel is ' + g.sb.width + ' px after the drag');
      assert(after.saved === '480', 'saved width is ' + after.saved);
      assertRoom(g, g.sb.right, 'after the drag');
      await page.reload();
      await page.waitForSelector('.mc-rt-marker-icon', { timeout: 20000 });
      await settle(page);
      const r = await geom(page);
      assert(near(r.sb.width, 480), 'panel is ' + r.sb.width + ' px after a reload');
      assertRoom(r, r.sb.right, 'after a reload');
      assert(!errors.length, 'page errors: ' + errors.join(' | '));
    } finally { await ctx.close(); }
  });

  // ── 3. Collapse and expand ──────────────────────────────────────────────
  await step('3: 1280x800: collapse and expand the panel, the map follows both ways', async () => {
    const { ctx, page, errors } = await newPage({ width: 1280, height: 800 });
    try {
      await openRoute(page);
      await page.click('.mc-rt-collapse-btn', { timeout: 5000 });
      await settle(page);
      const c = await geom(page);
      assert(near(c.sb.width, 36), 'collapsed panel is ' + c.sb.width + ' px');
      assertRoom(c, 36, 'collapsed');
      await page.click('.mc-rt-collapse-btn', { timeout: 5000 });
      await settle(page);
      const e = await geom(page);
      assert(near(e.sb.width, 320), 'expanded panel is ' + e.sb.width + ' px');
      assertRoom(e, 320, 'expanded again');
      assert(!errors.length, 'page errors: ' + errors.join(' | '));
    } finally { await ctx.close(); }
  });

  // ── 4. Side pane opens beside the map ───────────────────────────────────
  await step('4: 1280x800: a click on the side pane handle opens it beside the map', async () => {
    const { ctx, page, errors } = await newPage({ width: 1280, height: 800 });
    try {
      await openRoute(page);
      await page.click('#mapPaneToggle', { timeout: 5000 });
      await settle(page);
      const g = await geom(page);
      assert(near(g.pane.width, 320), 'side pane is ' + g.pane.width + ' px wide after the click');
      assert(near(g.pane.right, 1280), 'side pane ends at ' + g.pane.right);
      assertRoom(g, 320, 'side pane open');
      assert(near(g.map.width, 1280 - 320 - 320), 'map is ' + g.map.width + ' px wide between panel and side pane');
      assert(!errors.length, 'page errors: ' + errors.join(' | '));
    } finally { await ctx.close(); }
  });

  // ── 5. Tooltip near the right edge ──────────────────────────────────────
  // Route markers carry a hover tooltip (route-view.js; no popup). Put one
  // so that its tooltip ends 20 px inside the right edge Leaflet knows of:
  // the marker must be on screen, reached by a real hover, and its tooltip
  // inside the window and the map.
  await step('5: 1280x800: a route marker whose tooltip ends near the map\'s right edge is on screen, tooltip too', async () => {
    const { ctx, page, errors } = await newPage({ width: 1280, height: 800 });
    try {
      await openRoute(page);
      const at = await page.evaluate(() => {
        const map = window.__mc_map;
        let best = null, bestX = -Infinity;
        window.__mc_routeLayer.eachLayer((l) => {
          if (!l.getLatLng || !l.getTooltip || !l.getTooltip()) return;
          const x = map.latLngToContainerPoint(l.getLatLng()).x;
          if (x > bestX) { bestX = x; best = l; }
        });
        if (!best) return null;
        // The tooltip's width, read once with it open, then closed again.
        best.openTooltip();
        const w = best.getTooltip().getElement().getBoundingClientRect().width;
        best.closeTooltip();
        const size = map.getSize(), pt = map.latLngToContainerPoint(best.getLatLng());
        map.panBy([pt.x - (size.x - 20 - Math.ceil(w / 2)), 0], { animate: false });
        const c = map.getContainer().getBoundingClientRect(), q = map.latLngToContainerPoint(best.getLatLng());
        return { x: c.left + q.x, y: c.top + q.y };
      });
      assert(at, 'no route marker with a tooltip');
      await page.waitForTimeout(300);
      assert(at.x <= 1280 - 20, 'the marker sits at x=' + Math.round(at.x) + ', off the 1280 px window');
      await page.mouse.move(at.x, at.y);
      await page.waitForSelector('.leaflet-tooltip', { state: 'visible', timeout: 3000 });
      const t = await page.evaluate(() => {
        const b = document.querySelector('.leaflet-tooltip').getBoundingClientRect();
        return { left: b.left, right: b.right, pane: document.getElementById('mapSidePane').getBoundingClientRect().left };
      });
      assert(t.right <= t.pane + TOL, 'tooltip ends at ' + Math.round(t.right) + ', past the map (side pane at ' + t.pane + ')');
      assert(t.left >= 320 - TOL, 'tooltip starts at ' + Math.round(t.left) + ', under the panel');
      assert(!errors.length, 'page errors: ' + errors.join(' | '));
    } finally { await ctx.close(); }
  });

  // ── 6. Leaving the route ────────────────────────────────────────────────
  await step('6: 1280x800: Close, a nav to plain #/map and on to Live put the map back at full width', async () => {
    const { ctx, page, errors } = await newPage({ width: 1280, height: 800 }, { sidebarWidth: 480 });
    try {
      for (const how of ['close', 'nav']) {
        await openRoute(page);
        if (how === 'close') await page.click('.mc-rt-close');
        else await page.evaluate(() => { location.hash = '#/map'; });
        await page.waitForFunction(() => !document.body.classList.contains('mc-route-active'), null, { timeout: 5000 });
        await settle(page);
        const g = await geom(page);
        assert(!g.sb, how + ': the panel is still there');
        assert(g.marginLeft === '0px', how + ': map margin is ' + g.marginLeft);
        assert(near(g.map.left, g.wrap.left) && near(g.map.right, g.pane.left), how + ': map spans ' + g.map.left + '..' + g.map.right);
        assert(!g.panelVar, how + ': panel width left on the body: ' + g.panelVar);
        assert(g.leaflet && near(g.leaflet.x, g.client.x), how + ': Leaflet width ' + (g.leaflet && g.leaflet.x) + ' vs box ' + g.client.x);
        assert(g.attrTop && g.attr.right <= g.iw + TOL, how + ': attribution not in view');
      }
      await openRoute(page);
      await page.evaluate(() => { location.hash = '#/live'; });
      await page.waitForFunction(() => !document.body.classList.contains('mc-route-active'), null, { timeout: 5000 });
      const v = await page.evaluate(() => document.body.style.getPropertyValue('--mc-rt-panel-w'));
      assert(!v, 'panel width left on the body on Live: ' + v);
      assert(!errors.length, 'page errors: ' + errors.join(' | '));
    } finally { await ctx.close(); }
  });

  // ── 7. Phone unchanged ──────────────────────────────────────────────────
  for (const vp of [{ width: 375, height: 560 }, { width: 767, height: 1000 }]) for (const sidebarWidth of [null, 480]) {
    await step(`7: ${vp.width}x${vp.height}${vp.width < 600 ? ' (touch)' : ''}, ${sidebarWidth ? 'saved width ' + sidebarWidth : 'usual'}: the phone layout is unchanged`, async () => {
      const { ctx, page, errors } = await newPage(vp, { sidebarWidth });
      try {
        await openRoute(page);
        const g = await geom(page);
        assert(g.marginLeft === '0px', 'map margin on a phone is ' + g.marginLeft);
        assert(near(g.map.left, 0) && near(g.map.width, vp.width), 'map spans ' + g.map.left + '..' + g.map.right);
        assert(near(g.map.top, 52), 'map top is ' + g.map.top);
        assert(near(g.map.bottom, g.sb.top), 'map ends at ' + g.map.bottom + ', the sheet starts at ' + g.sb.top);
        assert(near(g.sb.left, 0), 'sheet starts at ' + g.sb.left);
        assert(g.leaflet && near(g.leaflet.x, g.client.x) && near(g.leaflet.y, g.client.y), 'Leaflet size is not the box');
        assert(!errors.length, 'page errors: ' + errors.join(' | '));
      } finally { await ctx.close(); }
    });
  }

  // ── 8. A map the reader moved is left alone ─────────────────────────────
  // The route markers' x inside the map (and their y) and the zoom, the same
  // measure as PR 2138's collapse case.
  const routeView = (page) => page.evaluate(() => {
    const m = document.getElementById('leaflet-map').getBoundingClientRect();
    const xs = [], ys = [];
    document.querySelectorAll('.mc-rt-marker-icon').forEach((e) => {
      const b = e.getBoundingClientRect();
      if (b.width) { xs.push(b.left + b.width / 2 - m.left); ys.push(b.top + b.height / 2 - m.top); }
    });
    return { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys), n: xs.length, zoom: window.__mc_map.getZoom(), mapLeft: m.left, mapWidth: m.width };
  });
  // The reader drags the map with the real mouse, low in the free part.
  async function readerDrag(page) {
    const m = await page.evaluate(() => { const b = document.getElementById('leaflet-map').getBoundingClientRect(); return { x: b.left + 80, y: b.bottom - 90 }; });
    await page.mouse.move(m.x, m.y);
    await page.mouse.down();
    await page.mouse.move(m.x + 60, m.y - 40, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(500);
  }
  function assertLeftAlone(a, b, what) {
    const same = Math.abs(a.minX - b.minX) <= 1.5 && Math.abs(a.maxX - b.maxX) <= 1.5 && Math.abs(a.minY - b.minY) <= 1.5 && Math.abs(a.maxY - b.maxY) <= 1.5;
    assert(a.n >= 2 && b.n === a.n, what + ': route markers ' + a.n + ' -> ' + b.n);
    assert(same && a.zoom === b.zoom, what + ': the reader\'s view changed: x in the map ' +
      Math.round(a.minX) + '..' + Math.round(a.maxX) + ' -> ' + Math.round(b.minX) + '..' + Math.round(b.maxX) + ', zoom ' + a.zoom + ' -> ' + b.zoom);
  }
  async function dragHandle(page, dx, opts) {
    const h = await page.evaluate(() => {
      const b = document.querySelector('.mc-rt-resize-handle').getBoundingClientRect();
      return { x: b.left + b.width / 2, y: b.top + b.height / 3 };
    });
    await page.mouse.move(h.x, h.y);
    await page.mouse.down();
    await page.mouse.move(h.x + dx / 2, h.y, { steps: 6 });
    if (opts && opts.pause) await page.waitForTimeout(opts.pause);
    if (opts && opts.beforeRest) await opts.beforeRest();
    await page.mouse.move(h.x + dx, h.y, { steps: 6 });
    if (opts && opts.beforeUp) await opts.beforeUp();
    await page.mouse.up();
  }
  const ACTIONS = [
    { name: 'collapsing the panel', run: (page) => page.click('.mc-rt-collapse-btn', { timeout: 5000 }) },
    { name: 'expanding the panel', before: (page) => page.click('.mc-rt-collapse-btn', { timeout: 5000 }), run: (page) => page.click('.mc-rt-collapse-btn', { timeout: 5000 }) },
    { name: 'dragging the panel 160 px wider', run: (page) => dragHandle(page, 160) },
    { name: 'opening the side pane', run: (page) => page.click('#mapPaneToggle', { timeout: 5000 }) },
  ];
  for (const a of ACTIONS) {
    await step(`8: 1280x800: after the reader moved the map, ${a.name} leaves the reader's view alone`, async () => {
      const { ctx, page, errors } = await newPage({ width: 1280, height: 800 });
      try {
        await openRoute(page);
        if (a.before) { await a.before(page); await page.waitForTimeout(1000); }
        const fitted = await routeView(page);
        await readerDrag(page);
        const moved = await routeView(page);
        assert(Math.abs(moved.minX - fitted.minX) > 20, 'the reader\'s drag did not move the map');
        await a.run(page);
        await page.waitForTimeout(1200);
        const after = await routeView(page);
        assert(Math.abs(after.mapWidth - moved.mapWidth) > 100, 'the map did not change size: ' + moved.mapWidth + ' -> ' + after.mapWidth);
        assertLeftAlone(moved, after, a.name);
        const g = await geom(page);
        assert(g.leaflet && near(g.leaflet.x, g.client.x), 'Leaflet width ' + (g.leaflet && g.leaflet.x) + ' is not the box ' + g.client.x);
        assert(!errors.length, 'page errors: ' + errors.join(' | '));
      } finally { await ctx.close(); }
    });
  }
  await step('8: 1280x800: after the reader moved the map, a window resize fits the route again (as on master)', async () => {
    const { ctx, page, errors } = await newPage({ width: 1280, height: 800 });
    try {
      await openRoute(page);
      await readerDrag(page);
      const moved = await routeView(page);
      await page.setViewportSize({ width: 1180, height: 800 });
      await page.waitForTimeout(1200);
      const after = await routeView(page);
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(1200);
      const back = await routeView(page);
      const freshCtx = await newPage({ width: 1280, height: 800 });
      let fresh;
      try { await openRoute(freshCtx.page); fresh = await routeView(freshCtx.page); } finally { await freshCtx.ctx.close(); }
      assert(Math.abs(after.minX - moved.minX) > 20 || Math.abs(after.maxX - moved.maxX) > 20, 'the window resize left the moved map as it was');
      assert(Math.abs(back.minX - fresh.minX) <= 2 && Math.abs(back.maxX - fresh.maxX) <= 2 && back.zoom === fresh.zoom,
        'back at 1280 the route is not fitted as on a fresh open: ' + Math.round(back.minX) + '..' + Math.round(back.maxX) + ' vs ' + Math.round(fresh.minX) + '..' + Math.round(fresh.maxX));
      assert(!errors.length, 'page errors: ' + errors.join(' | '));
    } finally { await ctx.close(); }
  });

  // ── 9. Nothing acts during a drag, even with a pause ────────────────────
  await step('9: 1280x800: a drag with a 500 ms pause: no Leaflet resize and no fit before mouseup, one resize from the mouseup itself', async () => {
    const { ctx, page, errors } = await newPage({ width: 1280, height: 800 });
    try {
      await openRoute(page);
      await page.evaluate(() => {
        const w = window.__e2e2139b = { resizes: [], fits: 0, up: null };
        const map = window.__mc_map;
        map.on('resize', () => { w.resizes.push(performance.now()); });
        for (const k of ['fitBounds', 'setView']) {
          const orig = map[k];
          map[k] = function () { w.fits++; return orig.apply(this, arguments); };
        }
        document.addEventListener('mouseup', () => { w.up = performance.now(); }, true);
      });
      let mid = null;
      await dragHandle(page, 160, {
        pause: 500,
        beforeUp: async () => { mid = await page.evaluate(() => ({ resizes: window.__e2e2139b.resizes.length, fits: window.__e2e2139b.fits })); },
      });
      await page.waitForTimeout(800);
      const w = await page.evaluate(() => window.__e2e2139b);
      const g = await geom(page);
      assert(mid.resizes === 0, 'Leaflet was told about the size ' + mid.resizes + ' times before mouseup');
      assert(mid.fits === 0, 'the route was fitted ' + mid.fits + ' times before mouseup');
      assert(w.resizes.length === 1, 'Leaflet resize events after the drag: ' + w.resizes.length + ' (want 1)');
      const lag = w.resizes[0] - w.up;
      assert(lag >= 0 && lag < 100, 'the resize came ' + Math.round(lag) + ' ms after mouseup, not from the mouseup itself');
      assert(g.leaflet && near(g.leaflet.x, g.client.x), 'Leaflet width ' + (g.leaflet && g.leaflet.x) + ' is not the box ' + g.client.x);
      assert(!errors.length, 'page errors: ' + errors.join(' | '));
    } finally { await ctx.close(); }
  });

  // ── 10. Closing the route ends a drag ───────────────────────────────────
  await step('10: 1280x800: closing the route during a drag ends it, later moves and the mouseup set and save nothing', async () => {
    const { ctx, page, errors } = await newPage({ width: 1280, height: 800 });
    try {
      await openRoute(page);
      await dragHandle(page, 200, {
        beforeRest: async () => {
          await page.evaluate(() => { location.hash = '#/map'; });
          await page.waitForFunction(() => !document.body.classList.contains('mc-route-active'), null, { timeout: 5000 });
        },
      });
      await page.waitForTimeout(500);
      const s = await page.evaluate(() => ({
        v: document.body.style.getPropertyValue('--mc-rt-panel-w'), saved: localStorage.getItem('mc-rt-sidebar-width'),
        sel: document.body.style.userSelect, active: document.body.classList.contains('mc-route-active'),
      }));
      assert(!s.active, 'route mode came back');
      assert(!s.v, 'panel width set on the body after the route closed: ' + s.v);
      assert(s.saved === null, 'a width was saved after the route closed: ' + s.saved);
      assert(!s.sel, 'text selection is still off: user-select ' + s.sel);
      assert(!errors.length, 'page errors: ' + errors.join(' | '));
    } finally { await ctx.close(); }
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
