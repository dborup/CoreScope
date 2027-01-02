/**
 * E2E (#2134, points 7, 8, 10, 11): small layout faults on computer and tablet.
 *
 *  7. Map with a route: the fit keeps the route in the part of the map that
 *     can be seen, clear of the Route panel. In route mode the map is
 *     shifted by the panel's width while flex still sizes it to the full
 *     row, so on master the route sat 144 px right of the free part's
 *     centre, and at 820 px wide hops lay off the screen. Checked at
 *     1280x800, 1600x900, 1180x820, 820x1180 and with the panel widened to
 *     480 px (over the map); at 375x560 (bottom sheet) nothing changes.
 *     Collapsing or expanding the Route panel fits the route again; if the
 *     reader has dragged or zoomed the map since the last fit, the map is left
 *     alone. Isolating one path and going back to all paths fit the same way.
 *  8. Nodes, computer: "All Regions", "Area: All" and "Denmark: All" share one
 *     row at 1280x800 and 1600x900; at 768x900 and 375x560 each keeps its own
 *     row. The region list (6 codes, so the dropdown) and the area list are
 *     answered by Playwright so the page has the shape the issue saw.
 * 10. Regions, 375x560: the status paragraph is not squeezed below its text
 *     and ends above the Snapshot line (checked at 1280x800 too).
 * 11. Analytics > Roles, 1280x800, light and dark: the severity colours and
 *     the bar come from CSS variables that exist (the customizer's
 *     --status-* and --accent reach them), the counts read at 4.5:1 or more
 *     on the cell, the bar track shows, and the row writes no hex colour.
 *
 * Point 9 (Tools > Node Owners card with accounts off) was already fixed on
 * master by #1170 and is covered by test-1170-tools-node-owners-off-e2e.js.
 *
 * Read-only: nothing is written to the server.
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-issue-2134-route-filters-roles-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
// A 22-hop route in test-fixtures/e2e-fixture.db with 14 hops on the map.
const ROUTE_HASH = process.env.ROUTE_HASH || '57224a4a01c9c682';
// A packet seen by several observers on 8 different paths (path picker).
const MULTI_HASH = process.env.MULTI_HASH || 'd2ee3614dfc0ac80';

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
  console.log(`\n=== #2134 route fit, Nodes filter row, Regions status, Roles colours against ${BASE} ===\n`);

  async function newPage(viewport, opts) {
    opts = opts || {};
    const mobile = viewport.width < 600;
    const ctx = await browser.newContext({ viewport, hasTouch: mobile, isMobile: mobile, colorScheme: opts.theme || 'light' });
    await ctx.addInitScript((o) => {
      try {
        localStorage.setItem('meshcore-user-level', 'experienced');
        for (const h of ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']) localStorage.setItem('meshcore-gesture-hints-' + h, 'seen');
        if (o.theme) localStorage.setItem('meshcore-theme', o.theme);
        if (o.sidebarWidth) localStorage.setItem('mc-rt-sidebar-width', String(o.sidebarWidth));
      } catch (_) {}
    }, { theme: opts.theme || null, sidebarWidth: opts.sidebarWidth || null });
    if (opts.filters) {
      const json = (body) => (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      await ctx.route((u) => new URL(u).pathname === '/api/config/regions',
        json({ CPH: 'Copenhagen', AAR: 'Aarhus', ODE: 'Odense', AAL: 'Aalborg', EBJ: 'Esbjerg', RNN: 'Bornholm' }));
      await ctx.route((u) => new URL(u).pathname === '/api/config/areas',
        json([{ key: 'north', label: 'North' }, { key: 'south', label: 'South' }]));
    }
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    return { ctx, page, errors };
  }

  // ── 7. Route fit ────────────────────────────────────────────────────────
  async function routeGeometry(page) {
    await page.goto(BASE + '/#/map?packet=' + ROUTE_HASH);
    await page.waitForSelector('.mc-rt-marker-icon', { timeout: 20000 });
    // The fit runs on a frame and again when the map's box settles.
    await page.waitForTimeout(1500);
    return page.evaluate(() => {
      const m = document.getElementById('leaflet-map').getBoundingClientRect();
      const wrap = document.getElementById('map-wrap').getBoundingClientRect();
      const sb = document.querySelector('.mc-rt-sidebar').getBoundingClientRect();
      const pts = [...document.querySelectorAll('.mc-rt-marker-icon')]
        .map((e) => e.getBoundingClientRect()).filter((r) => r.width)
        .map((r) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 }));
      const left = Math.max(m.left, wrap.left, 0), right = Math.min(m.right, wrap.right, innerWidth);
      return { m, wrap, sb: { left: sb.left, right: sb.right, top: sb.top, width: sb.width }, pts, left, right, top: Math.max(m.top, wrap.top), bottom: Math.min(m.bottom, wrap.bottom, innerHeight), iw: innerWidth };
    });
  }
  const desk = [
    { vp: { width: 1280, height: 800 } }, { vp: { width: 1600, height: 900 } },
    { vp: { width: 1180, height: 820 } }, { vp: { width: 820, height: 1180 } },
    { vp: { width: 1280, height: 800 }, sidebarWidth: 480 },
  ];
  for (const c of desk) {
    const label = c.vp.width + 'x' + c.vp.height + (c.sidebarWidth ? ', panel ' + c.sidebarWidth + ' px' : '');
    await step(`7: ${label}: the route lies inside the free part of the map, centred in it`, async () => {
      const { ctx, page, errors } = await newPage(c.vp, { sidebarWidth: c.sidebarWidth });
      try {
        const g = await routeGeometry(page);
        assert(g.pts.length >= 2, 'fewer than two route markers: ' + g.pts.length);
        // The free part: what can be seen of the map, right of the panel.
        const freeL = Math.max(g.left, g.sb.right), freeR = g.right;
        const out = g.pts.filter((p) => p.x < freeL || p.x > freeR || p.y < g.top || p.y > g.bottom);
        assert(!out.length, out.length + ' of ' + g.pts.length + ' markers outside the free part ' +
          Math.round(freeL) + '..' + Math.round(freeR) + ', e.g. x=' + (out[0] && Math.round(out[0].x)));
        const xs = g.pts.map((p) => p.x);
        const dcx = (Math.min(...xs) + Math.max(...xs)) / 2 - (freeL + freeR) / 2;
        assert(Math.abs(dcx) <= 10, 'route centre is ' + Math.round(dcx) + ' px off the free part\'s centre');
        assert(!errors.length, 'page errors: ' + errors.join(' | '));
      } finally { await ctx.close(); }
    });
  }
  await step('7: 375x560 (bottom sheet): the route stays centred across the width, as before', async () => {
    const { ctx, page, errors } = await newPage({ width: 375, height: 560 });
    try {
      const g = await routeGeometry(page);
      assert(g.pts.length >= 2, 'fewer than two route markers');
      const xs = g.pts.map((p) => p.x);
      const dcx = (Math.min(...xs) + Math.max(...xs)) / 2 - g.iw / 2;
      assert(Math.abs(dcx) <= 20, 'route centre moved ' + Math.round(dcx) + ' px on a phone');
      assert(g.pts.every((p) => p.x >= 0 && p.x <= g.iw), 'a marker lies off the phone screen');
      assert(!errors.length, 'page errors: ' + errors.join(' | '));
    } finally { await ctx.close(); }
  });


  // Where the route sits now: the hop markers' box against the free part of
  // the map (right of the Route panel, inside the window).
  async function routeBox(page, sel) {
    return page.evaluate((sel) => {
      const m = document.getElementById('leaflet-map').getBoundingClientRect();
      const sb = document.querySelector('.mc-rt-sidebar').getBoundingClientRect();
      const rs = [...document.querySelectorAll(sel)].map((e) => e.getBoundingClientRect()).filter((r) => r.width);
      const xs = rs.map((r) => r.left + r.width / 2), ys = rs.map((r) => r.top + r.height / 2);
      const fl = Math.max(m.left, sb.right, 0), fr = Math.min(m.right, innerWidth);
      return { mapLeft: m.left, n: xs.length, minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys), fl, fr, top: Math.max(m.top, 0), bottom: Math.min(m.bottom, innerHeight) };
    }, sel);
  }
  function assertCentred(b, what) {
    assert(b.n >= 2, what + ': fewer than two markers');
    assert(b.minX >= b.fl && b.maxX <= b.fr && b.minY >= b.top && b.maxY <= b.bottom,
      what + ': markers ' + Math.round(b.minX) + '..' + Math.round(b.maxX) + ' outside the free part ' + Math.round(b.fl) + '..' + Math.round(b.fr));
    const d = (b.minX + b.maxX) / 2 - (b.fl + b.fr) / 2;
    assert(Math.abs(d) <= 10, what + ': route centre is ' + Math.round(d) + ' px off the free part\'s centre');
  }
  async function openRoute(page, hash) {
    await page.goto(BASE + '/#/map?packet=' + hash);
    await page.waitForSelector('.mc-rt-marker-icon', { timeout: 20000 });
    await page.waitForTimeout(1500);
  }
  const vp1280 = { width: 1280, height: 800 };
  await step('7: 1280x800: collapsing and expanding the Route panel fits the route to the free part again', async () => {
    const { ctx, page, errors } = await newPage(vp1280);
    try {
      await openRoute(page, ROUTE_HASH);
      assertCentred(await routeBox(page, '.mc-rt-marker-icon'), 'open');
      await page.click('.mc-rt-collapse-btn');
      await page.waitForTimeout(1000);
      const c = await routeBox(page, '.mc-rt-marker-icon');
      assert(c.fl < 100, 'panel did not collapse: free part starts at ' + Math.round(c.fl));
      assertCentred(c, 'collapsed');
      await page.click('.mc-rt-collapsed-label');
      await page.waitForTimeout(1000);
      assertCentred(await routeBox(page, '.mc-rt-marker-icon'), 'expanded again');
      assert(!errors.length, 'page errors: ' + errors.join(' | '));
    } finally { await ctx.close(); }
  });
  for (const how of ['drag', 'zoom button']) {
    await step(`7: 1280x800: after the reader ${how === 'drag' ? 'dragged' : 'zoomed'} the map, collapsing the panel leaves the map alone`, async () => {
      const { ctx, page, errors } = await newPage(vp1280);
      try {
        await openRoute(page, ROUTE_HASH);
        const before = await routeBox(page, '.mc-rt-marker-icon');
        if (how === 'drag') {
          await page.mouse.move(1150, 400); await page.mouse.down();
          await page.mouse.move(1100, 430, { steps: 6 }); await page.mouse.up();
        } else {
          await page.click('.leaflet-control-zoom-out');
        }
        await page.waitForTimeout(800);
        const moved = await routeBox(page, '.mc-rt-marker-icon');
        assert(Math.abs(moved.minX - before.minX) > 20 || Math.abs(moved.maxX - before.maxX) > 20 || Math.abs(moved.minY - before.minY) > 20,
          'the reader\'s ' + how + ' did not move the map');
        await page.click('.mc-rt-collapse-btn');
        await page.waitForTimeout(1000);
        const after = await routeBox(page, '.mc-rt-marker-icon');
        // The map element itself slides left with the panel; compare the
        // markers' place inside the map.
        const dL = after.mapLeft - moved.mapLeft;
        assert(dL < -100, 'the map element did not slide left with the panel: ' + Math.round(dL));
        assert(Math.abs(after.minX - dL - moved.minX) <= 1 && Math.abs(after.maxX - dL - moved.maxX) <= 1 && Math.abs(after.minY - moved.minY) <= 1 && Math.abs(after.maxY - moved.maxY) <= 1,
          'the view changed on collapse: x in the map ' + Math.round(moved.minX - moved.mapLeft) + '..' + Math.round(moved.maxX - moved.mapLeft) + ' -> ' + Math.round(after.minX - after.mapLeft) + '..' + Math.round(after.maxX - after.mapLeft));
        assert(!errors.length, 'page errors: ' + errors.join(' | '));
      } finally { await ctx.close(); }
    });
  }
  await step('7: 1280x800: isolating one path, and going back to all paths, fit the route to the free part', async () => {
    const { ctx, page, errors } = await newPage(vp1280);
    try {
      await openRoute(page, MULTI_HASH);
      assert(await page.locator('.mc-rt-path-row').count() >= 2, 'the multi-path packet shows no path picker');
      await page.click('.mc-rt-path-row:nth-child(2)');
      await page.waitForTimeout(1200);
      assertCentred(await routeBox(page, '.mc-rt-iso-marker'), 'one path isolated');
      await page.click('.mc-rt-path-clear');
      await page.waitForTimeout(1200);
      assertCentred(await routeBox(page, '.mc-rt-marker-icon'), 'all paths again');
      assert(!errors.length, 'page errors: ' + errors.join(' | '));
    } finally { await ctx.close(); }
  });

  // ── 8. Nodes filter row ─────────────────────────────────────────────────
  async function filterBoxes(page) {
    await page.goto(BASE + '/#/nodes');
    await page.waitForSelector('#nodesRegionFilter .region-dropdown-trigger', { state: 'visible', timeout: 20000 });
    await page.waitForSelector('#nodesAreaFilter button', { state: 'visible', timeout: 20000 });
    await page.waitForSelector('#nodesDagiFilter .dagi-trigger', { state: 'visible', timeout: 20000 });
    return page.evaluate(() => ['#nodesRegionFilter', '#nodesAreaFilter', '#nodesDagiFilter'].map((s) => {
      const e = document.querySelector(s); const r = e.getBoundingClientRect();
      return { s, top: r.top, bottom: r.bottom, left: r.left, width: r.width, text: e.textContent.replace(/\s+/g, ' ').trim().slice(0, 24) };
    }));
  }
  for (const vp of [{ width: 1280, height: 800 }, { width: 1600, height: 900 }]) {
    await step(`8: ${vp.width}x${vp.height}: region, area and DAGI filters share one row`, async () => {
      const { ctx, page, errors } = await newPage(vp, { filters: true });
      try {
        const b = await filterBoxes(page);
        assert(/All Regions/.test(b[0].text) && /Area: All/.test(b[1].text) && /Denmark: All/.test(b[2].text),
          'unexpected filter labels: ' + b.map((x) => x.text).join(' | '));
        const mid = b.map((x) => (x.top + x.bottom) / 2);
        assert(Math.max(...mid) - Math.min(...mid) <= 6, 'filters on different rows: middles ' + mid.map(Math.round).join(', '));
        assert(b.every((x) => x.width < vp.width / 2), 'a filter still spans the row: widths ' + b.map((x) => Math.round(x.width)).join(', '));
        assert(!errors.length, 'page errors: ' + errors.join(' | '));
      } finally { await ctx.close(); }
    });
  }
  for (const vp of [{ width: 768, height: 900 }, { width: 375, height: 560 }]) {
    await step(`8: ${vp.width}x${vp.height}: each filter keeps its own row, as before`, async () => {
      const { ctx, page, errors } = await newPage(vp, { filters: true });
      try {
        const b = await filterBoxes(page);
        assert(b[0].bottom <= b[1].top + 1 && b[1].bottom <= b[2].top + 1, 'filters share a row: ' + b.map((x) => Math.round(x.top)).join(', '));
        assert(b.every((x) => Math.abs(x.width - vp.width) <= 1 && x.left === 0), 'a filter no longer spans the width: ' + b.map((x) => Math.round(x.width)).join(', '));
        assert(!errors.length, 'page errors: ' + errors.join(' | '));
      } finally { await ctx.close(); }
    });
  }

  // ── 10. Regions status vs Snapshot ──────────────────────────────────────
  for (const vp of [{ width: 375, height: 560 }, { width: 1280, height: 800 }]) {
    await step(`10: ${vp.width}x${vp.height}: the Regions status ends above the Snapshot line`, async () => {
      const { ctx, page, errors } = await newPage(vp);
      try {
        await page.goto(BASE + '/#/regions');
        await page.waitForFunction(() => {
          const s = document.querySelector('.regions-snapshot');
          return s && /Snapshot/.test(s.textContent);
        }, null, { timeout: 20000 });
        const g = await page.evaluate(() => {
          const st = document.querySelector('.regions-status'), sn = document.querySelector('.regions-snapshot');
          return { stBottom: st.getBoundingClientRect().bottom, snTop: sn.getBoundingClientRect().top, sh: st.scrollHeight, ch: st.clientHeight };
        });
        assert(g.sh <= g.ch + 1, 'status squeezed: text ' + g.sh + ' px in a ' + g.ch + ' px box');
        assert(g.stBottom <= g.snTop + 0.5, 'status ends at ' + Math.round(g.stBottom) + ', Snapshot starts at ' + Math.round(g.snTop));
        assert(!errors.length, 'page errors: ' + errors.join(' | '));
      } finally { await ctx.close(); }
    });
  }

  // ── 11. Roles colours ───────────────────────────────────────────────────
  for (const theme of ['light', 'dark']) {
    await step(`11: 1280x800 ${theme}: Roles severity and bar use existing variables, readable on the cell`, async () => {
      const { ctx, page, errors } = await newPage({ width: 1280, height: 800 }, { theme });
      try {
        await page.goto(BASE + '/#/analytics?tab=roles');
        await page.waitForSelector('#rolesTable tbody tr', { timeout: 20000 });
        const r = await page.evaluate(() => {
          const cv = document.createElement('canvas'); cv.width = cv.height = 1;
          const cx = cv.getContext('2d', { willReadFrequently: true });
          const rgb = (c) => { cx.clearRect(0, 0, 1, 1); cx.fillStyle = '#000'; cx.fillStyle = c; cx.fillRect(0, 0, 1, 1); return Array.from(cx.getImageData(0, 0, 1, 1).data).slice(0, 3); };
          const lum = (c) => { const a = c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }); return 0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2]; };
          const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
          const bgOf = (el) => { while (el) { const c = getComputedStyle(el).backgroundColor; if (c && c !== 'rgba(0, 0, 0, 0)' && c !== 'transparent') return c; el = el.parentElement; } return '#fff'; };
          const row = document.querySelector('#rolesTable tbody tr');
          const cell = row.querySelector('td:last-child');
          const bg = rgb(bgOf(cell));
          const spans = [...cell.querySelectorAll('span')];
          const contrasts = spans.slice(0, 4).map((s) => +ratio(rgb(getComputedStyle(s).color), bg).toFixed(2));
          const bar = row.querySelector('td:nth-child(4) > div'), fill = bar.firstElementChild;
          const track = ratio(rgb(getComputedStyle(bar).backgroundColor), rgb(bgOf(row.querySelector('td:nth-child(4)'))));
          // The customizer writes these variables on :root; the colours follow.
          const root = document.documentElement.style;
          const before = [getComputedStyle(spans[2]).color, getComputedStyle(fill).backgroundColor, getComputedStyle(spans[0]).color];
          root.setProperty('--status-red', 'rgb(0, 0, 255)');
          root.setProperty('--accent', 'rgb(0, 200, 0)');
          root.setProperty('--status-green', 'rgb(255, 0, 255)');
          const after = [getComputedStyle(spans[2]).color, getComputedStyle(fill).backgroundColor, getComputedStyle(spans[0]).color];
          root.removeProperty('--status-red'); root.removeProperty('--accent'); root.removeProperty('--status-green');
          return { contrasts, track: +track.toFixed(2), follows: before.map((b, i) => b !== after[i]), fillAccent: after[1], html: row.outerHTML, spans: spans.length };
        });
        assert(r.spans === 5, 'expected 5 severity counts, got ' + r.spans);
        assert(r.contrasts.every((c) => c >= 4.5), 'OK/Warning/Critical/Absurd contrast on the cell below 4.5:1: ' + r.contrasts.join(', '));
        assert(r.track >= 1.15, 'bar track does not show on the cell: ' + r.track + ':1');
        assert(r.follows.every(Boolean), 'colours do not follow --status-red / --accent / --status-green: ' + JSON.stringify(r.follows));
        assert(r.fillAccent === 'rgb(0, 200, 0)', 'bar fill is not --accent: ' + r.fillAccent);
        assert(!/--color-/.test(r.html), 'row still names a --color-* variable, which does not exist');
        assert(!/#[0-9a-fA-F]{3,8}\b/.test(r.html), 'row writes a hex colour');
        assert(!errors.length, 'page errors: ' + errors.join(' | '));
      } finally { await ctx.close(); }
    });
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
