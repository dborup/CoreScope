/**
 * E2E: Live's map keeps the size of its container, and a container resize
 * never moves the saved view (#1160).
 *
 * live.js sets .live-page's height from JS after the map exists, and told
 * the map in the same task. Under prefers-reduced-motion the global
 * `* { transition-duration: 0.01ms !important }` rule turns that height
 * write into a transition, so the map still read the old height and kept
 * it: at 1280x720 a 668 px map in a 720 px box, the bottom strip without
 * tiles. Without reduced motion the map did grow, but that pan:false
 * resize fired a moveend that saved a centre 26 px further south, so the
 * saved view drifted on every mount.
 *
 *   1. After a mount the map's size equals its container's: 1280x720,
 *      375x560 and a 1920x1080 kiosk, both motion preferences.
 *   2. 20 in-place remounts with a saved view: the saved view never changes
 *      and the map fits every time (both motion preferences). Kiosk
 *      remounts (its 6 h reload) fit too and leave the saved view alone.
 *   3. A burst of 30 container sizes in one task costs one refit
 *      (ResizeObserver coalesces per frame), and the map ends at the last.
 *   4. Leaving Live inside the resize debounce, or the orientationchange
 *      re-measures, leaves no inline height on the next page's #app.
 *   5. The viewer drags the map once per visit, 5 visits: the map reopens
 *      where it was left (under 1 px) at 1280x720 and 375x560, both motion
 *      preferences. The map is created in the CSS box and refitted to the
 *      JS height; a pan:false first refit showed the restored centre 26 px
 *      south at 1280x720, and the viewer's next move saved that.
 *   6. The map box collapsing to 0x0 through CSS alone and coming back
 *      throws nothing (leaflet.heat cannot draw a 0-wide canvas) and the
 *      map fits again.
 *   7. Cold start at #/ with no saved view, real clicks on the nav
 *      (Live -> Packets -> Live) and a small drag on each visit, at
 *      1280x720, 1440x900 and 1920x1080, both motion preferences: the
 *      map reopens where it was left (under 1 px) and the saved view is
 *      where it was left. The saved view is then less than a screen from
 *      the default centre at the default zoom, so Leaflet animated its
 *      restore; the mount's first refit landed inside that animation and
 *      the animation's moveend saved a centre 26 px off, on every visit.
 *      The pointer moves over the map before each nav click, as a real
 *      one does, so the click never waits on Live's 4 s nav auto-hide.
 *   8. Window resizes that change only the height while on Live, then
 *      leaving through the nav and coming back (1280x720) or an in-place
 *      remount (375x560 phone), both motion preferences: the map reopens
 *      where it was shown before leaving (under 1 px) and the saved view
 *      is the shown one. A pan:false refit kept the top-left corner, so
 *      the centre moved by half the height change without being saved
 *      (Leaflet's trackResize saves only width changes): 60 px for 120 px.
 *      Two resizes of 60 px each, because the old code kept the centre on a
 *      mount's first size-changing refit, and the phone's map is created
 *      at its final size.
 *
 * Real clock throughout: the fake clock first used to find this (#1159)
 * hid the cause.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1160-live-map-size-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname)) throw new Error('local server only');

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const SAVED = { lat: 55.6761, lng: 12.5683, zoom: 9 };

async function open(browser, o) {
  const ctx = await browser.newContext({ viewport: { width: o.w, height: o.h }, reducedMotion: o.motion });
  await ctx.routeWebSocket(/.*/, () => {});
  // No map tiles from the internet: page.goto waits for `load`, and one tile
  // that is never answered held it past its 30 s (#1575).
  await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1|\[::1\])/i, (route) => route.fulfill({ status: 204, body: '' }));
  if (o.saved) await ctx.addInitScript((v) => { try { localStorage.setItem('live-map-view', v); } catch (_) {} }, JSON.stringify(o.saved));
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message)));
  await page.goto(BASE + '/' + (o.hash || '#/live'));
  if (!o.noReady) await ready(page);
  return { ctx, page, errors };
}

// A mount is ready once its map and socket exist (a remount: a new map).
async function ready(page) {
  await page.waitForFunction(() => window._liveGetMap && window._liveGetMap() && window._liveGetMap() !== window.__oldMap &&
    window._liveWSHandler && window._liveWSHandler() && !!document.querySelector('.live-page'), null, { timeout: 30000 });
  await page.evaluate(() => { window.__oldMap = null; });
}

// The container is settled once live.js has written its height, the box
// renders at that height (any height transition has ended) and two more
// frames have run, so a ResizeObserver has had its frame to report it.
async function settle(page) {
  await page.waitForFunction(() => {
    const p = document.querySelector('.live-page');
    return !!p && !!p.style.height && Math.round(p.getBoundingClientRect().height) === Math.round(parseFloat(p.style.height)) &&
      !document.getAnimations().some((a) => a.transitionProperty === 'height');
  }, null, { timeout: 15000 });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

function sizes(page) {
  return page.evaluate(() => {
    const m = window._liveGetMap(), el = document.getElementById('liveMap'), s = m.getSize();
    return { map: s.x + 'x' + s.y, box: el.clientWidth + 'x' + el.clientHeight, saved: localStorage.getItem('live-map-view') };
  });
}

async function remount(page, hash) {
  await page.evaluate((x) => { window.__oldMap = window._liveGetMap(); location.hash = x; }, hash);
  await ready(page);
}

// How far the map's shown centre is from `ref`, in screen pixels at the
// map's zoom (dx, dy), and whether the zoom matches.
function offsetFrom(page, ref) {
  return page.evaluate((r) => {
    const m = window._liveGetMap(), z = m.getZoom();
    const a = m.project(m.getCenter(), z), b = m.project([r.lat, r.lng], z);
    return { dx: a.x - b.x, dy: a.y - b.y, zoom: z, refZoom: r.zoom };
  }, ref);
}
function assertShows(o, what) {
  assert(o.zoom === o.refZoom && Math.abs(o.dx) < 1 && Math.abs(o.dy) < 1,
    `${what}: shown centre off by dx ${o.dx.toFixed(2)} px, dy ${o.dy.toFixed(2)} px, zoom ${o.zoom} vs ${o.refZoom}`);
}

// A real pointer drag on the map, then wait until the map has stopped
// moving (inertia) and the saver has stored where it stopped.
async function dragMap(page, dx) {
  const pt = await page.evaluate(() => {
    const el = document.getElementById('liveMap'), r = el.getBoundingClientRect();
    for (const fy of [0.4, 0.3, 0.5, 0.6, 0.2]) for (const fx of [0.5, 0.35, 0.65]) {
      const x = Math.round(r.left + r.width * fx), y = Math.round(r.top + r.height * fy);
      const hit = document.elementFromPoint(x, y);
      if (hit && hit.closest('#liveMap') && !hit.closest('.leaflet-control, .leaflet-marker-icon')) return { x, y };
    }
    return null;
  });
  assert(pt, 'no free point on the map to drag');
  await page.mouse.move(pt.x, pt.y);
  await page.mouse.down();
  for (let i = 1; i <= 6; i++) await page.mouse.move(pt.x + dx * i / 6, pt.y);
  await page.mouse.up();
  for (const end = Date.now() + 10000; ;) {
    const still = await page.evaluate(() => new Promise((resolve) => {
      const m = window._liveGetMap(), c0 = m.getCenter();
      requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => {
        const c = m.getCenter(), v = JSON.parse(localStorage.getItem('live-map-view') || 'null');
        resolve(c.equals(c0) && !!v && Math.abs(v.lat - c.lat) < 1e-9 && Math.abs(v.lng - c.lng) < 1e-9);
      })));
    }));
    if (still) return;
    assert(Date.now() < end, 'the map did not come to rest with its view saved');
  }
}

// Wait until no Leaflet pan animation runs and the centre holds still
// for three frames (a restore may be animated, 250 ms).
async function mapAtRest(page) {
  for (const end = Date.now() + 10000; ;) {
    const still = await page.evaluate(() => new Promise((resolve) => {
      const m = window._liveGetMap(), c0 = m.getCenter();
      requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => {
        resolve(m.getCenter().equals(c0) && !(m._panAnim && m._panAnim._inProgress));
      })));
    }));
    if (still) return;
    assert(Date.now() < end, 'the map did not come to rest');
  }
}

// Move the pointer over the map, as a real one does on its way to the
// nav: Live hides the top nav 4 s after the last mousemove on the page.
async function pointerOverMap(page) {
  const r = await page.evaluate(() => { const b = document.getElementById('liveMap').getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; });
  await page.mouse.move(r.x, r.y - 3);
  await page.mouse.move(r.x, r.y);
}

function centreNow(page) {
  return page.evaluate(() => { const m = window._liveGetMap(), x = m.getCenter(); return { lat: x.lat, lng: x.lng, zoom: m.getZoom() }; });
}

function sameView(a, b) {
  return !!a && !!b && Math.abs(a.lat - b.lat) < 1e-9 && Math.abs(a.lng - b.lng) < 1e-9 && a.zoom === b.zoom;
}

(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  console.log('\n=== #1160 Live map size and saved view E2E ===');
  try {
    // ── 1. The map fits its container after a mount ─────────────────────
    const cases = [
      { name: '1280x720', w: 1280, h: 720 },
      { name: '375x560 phone', w: 375, h: 560 },
      { name: '1920x1080 kiosk', w: 1920, h: 1080, hash: '#/live?kiosk=1' },
    ];
    for (const c of cases) {
      for (const motion of ['reduce', 'no-preference']) {
        await step(`1 ${c.name}, ${motion} motion: the map's size equals its container's`, async () => {
          const t = await open(browser, Object.assign({ motion }, c));
          await settle(t.page);
          const s = await sizes(t.page);
          assert(s.map === s.box, `map ${s.map}, container ${s.box}`);
          assert(!t.errors.length, t.errors.join('; '));
          await t.ctx.close();
        });
      }
    }

    // ── 2. 20 remounts: the saved view does not drift ───────────────────
    for (const motion of ['no-preference', 'reduce']) {
      await step(`2 1280x720, ${motion} motion: 20 remounts keep the saved view and fit the map each time`, async () => {
        const t = await open(browser, { w: 1280, h: 720, motion, saved: SAVED });
        await settle(t.page);
        for (let i = 1; i <= 20; i++) {
          if (i > 1) { await remount(t.page, '#/live?r1160=' + i); await settle(t.page); }
          const s = await sizes(t.page);
          assert(s.map === s.box, `mount ${i}: map ${s.map}, container ${s.box}`);
          const v = JSON.parse(s.saved);
          assert(sameView(v, SAVED), `mount ${i}: the saved view moved to ${s.saved}`);
          // The map shows the saved view where it was restored.
          assertShows(await offsetFrom(t.page, SAVED), `mount ${i}`);
        }
        assert(!t.errors.length, t.errors.join('; '));
        await t.ctx.close();
      });
    }

    await step('2 kiosk 1920x1080, reduce motion: 5 in-place remounts fit the map and leave the saved view alone', async () => {
      const t = await open(browser, { w: 1920, h: 1080, motion: 'reduce', saved: SAVED, hash: '#/live?kiosk=1' });
      await settle(t.page);
      for (let i = 1; i <= 5; i++) {
        if (i > 1) { await remount(t.page, '#/live?kiosk=1&r1160=' + i); await settle(t.page); }
        const s = await sizes(t.page);
        assert(s.map === s.box, `mount ${i}: map ${s.map}, container ${s.box}`);
        assert(sameView(JSON.parse(s.saved), SAVED), `mount ${i}: kiosk wrote the saved view ${s.saved}`);
      }
      assert(!t.errors.length, t.errors.join('; '));
      await t.ctx.close();
    });

    // ── 3. A burst of container sizes costs one refit ───────────────────
    await step('3 30 container sizes in one task: one refit, at the last size', async () => {
      const t = await open(browser, { w: 1280, h: 720, motion: 'no-preference', saved: SAVED });
      await settle(t.page);
      const r = await t.page.evaluate(() => new Promise((resolve) => {
        const m = window._liveGetMap(), page = document.querySelector('.live-page');
        const orig = m.invalidateSize;
        let calls = 0, ms = 0;
        m.invalidateSize = function () { calls++; const t0 = performance.now(); const x = orig.apply(this, arguments); ms += performance.now() - t0; return x; };
        for (let i = 0; i < 30; i++) { page.style.height = (600 - i) + 'px'; page.getBoundingClientRect(); }
        requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => {
          m.invalidateSize = orig;
          const el = document.getElementById('liveMap'), s = m.getSize();
          resolve({ calls, ms, map: s.x + 'x' + s.y, box: el.clientWidth + 'x' + el.clientHeight });
        })));
      }));
      console.log(`    refits: ${r.calls}, time in invalidateSize: ${r.ms.toFixed(2)} ms`);
      assert(r.calls === 1, 'refits for 30 sizes in one task: ' + r.calls);
      assert(r.map === r.box && r.box === '1280x571', `map ${r.map}, container ${r.box}`);
      assert(sameView(JSON.parse(await t.page.evaluate(() => localStorage.getItem('live-map-view'))), SAVED), 'the refit saved a view');
      await t.ctx.close();
    });

    // ── 4. Leaving Live inside the resize timers ────────────────────────
    await step('4 leaving Live inside the resize debounce and orientation re-measures leaves #app without an inline height', async () => {
      const t = await open(browser, { w: 1280, h: 720, motion: 'no-preference' });
      await settle(t.page);
      await t.page.evaluate(() => {
        window.dispatchEvent(new Event('resize'));
        window.dispatchEvent(new Event('orientationchange'));
        location.hash = '#/packets';
      });
      await t.page.waitForFunction(() => !document.querySelector('.live-page'), null, { timeout: 15000 });
      // The last orientation re-measure is 2 s out.
      await t.page.waitForTimeout(2600);
      const h = await t.page.evaluate(() => document.getElementById('app').style.height);
      assert(h === '', 'Packets kept Live\'s #app height: ' + JSON.stringify(h));
      assert(!t.errors.length, t.errors.join('; '));
      await t.ctx.close();
    });

    // ── 5. The viewer moves the map on every visit ──────────────────────
    for (const c of [{ name: '1280x720', w: 1280, h: 720 }, { name: '375x560 phone', w: 375, h: 560 }]) {
      for (const motion of ['no-preference', 'reduce']) {
        await step(`5 ${c.name}, ${motion} motion: a drag on each of 5 visits, the map reopens where it was left`, async () => {
          const t = await open(browser, { w: c.w, h: c.h, motion, saved: SAVED });
          await settle(t.page);
          for (let i = 1; i <= 5; i++) {
            const before = await t.page.evaluate(() => { const m = window._liveGetMap(), x = m.getCenter(); return { lat: x.lat, lng: x.lng, zoom: m.getZoom() }; });
            await dragMap(t.page, 60);
            const moved = await offsetFrom(t.page, before);
            assert(Math.abs(moved.dx) >= 30, `visit ${i}: the drag moved the map only ${moved.dx.toFixed(1)} px`);
            const left = await t.page.evaluate(() => { const m = window._liveGetMap(), x = m.getCenter(); return { lat: x.lat, lng: x.lng, zoom: m.getZoom() }; });
            await remount(t.page, '#/live?r1160d=' + i);
            await settle(t.page);
            const s = await sizes(t.page);
            assert(s.map === s.box, `visit ${i}: map ${s.map}, container ${s.box}`);
            assertShows(await offsetFrom(t.page, left), `visit ${i}`);
          }
          assert(!t.errors.length, t.errors.join('; '));
          await t.ctx.close();
        });
      }
    }

    // ── 6. The box collapses to 0x0 and comes back ──────────────────────
    await step('6 the map box hidden by CSS and shown again: no error, the map fits again', async () => {
      const t = await open(browser, { w: 1280, h: 720, motion: 'no-preference', saved: SAVED });
      await settle(t.page);
      const frames = () => t.page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r)))));
      await t.page.evaluate(() => { document.getElementById('liveMap').style.display = 'none'; });
      await frames();
      await t.page.evaluate(() => { document.getElementById('liveMap').style.display = ''; });
      await frames();
      const s = await sizes(t.page);
      assert(s.map === s.box && s.box === '1280x720', `map ${s.map}, container ${s.box}`);
      assert(sameView(JSON.parse(s.saved), SAVED), 'the refit saved a view: ' + s.saved);
      assert(!t.errors.length, t.errors.join('; '));
      await t.ctx.close();
    });

    // ── 7. Cold start, nav clicks, a small pan near the default centre ──
    for (const c of [{ w: 1280, h: 720 }, { w: 1440, h: 900 }, { w: 1920, h: 1080 }]) {
      for (const motion of ['no-preference', 'reduce']) {
        await step(`7 ${c.w}x${c.h}, ${motion} motion: no saved view, nav clicks and a small drag per visit, the map reopens where it was left`, async () => {
          const t = await open(browser, { w: c.w, h: c.h, motion, hash: '#/', noReady: true });
          await t.page.click('.nav-link[data-route="live"]');
          await ready(t.page);
          await settle(t.page);
          await mapAtRest(t.page);
          for (let i = 1; i <= 4; i++) {
            await dragMap(t.page, 60);
            const left = await t.page.evaluate(() => { const m = window._liveGetMap(), x = m.getCenter(); return { lat: x.lat, lng: x.lng, zoom: m.getZoom() }; });
            await t.page.evaluate(() => { window.__oldMap = window._liveGetMap(); });
            await pointerOverMap(t.page);
            await t.page.click('.nav-link[data-route="packets"]');
            await t.page.waitForFunction(() => !document.querySelector('.live-page'), null, { timeout: 15000 });
            await t.page.click('.nav-link[data-route="live"]');
            await ready(t.page);
            await settle(t.page);
            await mapAtRest(t.page);
            const s = await sizes(t.page);
            assert(s.map === s.box, `visit ${i}: map ${s.map}, container ${s.box}`);
            assertShows(await offsetFrom(t.page, left), `visit ${i}, shown`);
            assertShows(await offsetFrom(t.page, JSON.parse(s.saved)), `visit ${i}, saved vs shown`);
          }
          assert(!t.errors.length, t.errors.join('; '));
          await t.ctx.close();
        });
      }
    }
    // ── 8. Height-only window resizes while on Live ────────────────────────
    for (const c of [{ name: '1280x720', w: 1280, h: 720, nav: true }, { name: '375x560 phone', w: 375, h: 560, nav: false }]) {
      for (const motion of ['no-preference', 'reduce']) {
        await step(`8 ${c.name}, ${motion} motion: two height-only window resizes on Live, then leave and come back, the map reopens where it was shown`, async () => {
          const t = await open(browser, { w: c.w, h: c.h, motion, saved: SAVED });
          await settle(t.page);
          await mapAtRest(t.page);
          // Two height-only resizes (-60 px each): a mount whose map was
          // created at its final size (the phone) has not refitted yet, and
          // the old code kept the centre on a mount's first refit only.
          for (const dh of [60, 120]) {
            const boxBefore = await t.page.evaluate(() => document.getElementById('liveMap').clientHeight);
            await t.page.setViewportSize({ width: c.w, height: c.h - dh });
            // Wait for live.js's resize debounce to write the new height and
            // the map to take it.
            await t.page.waitForFunction((b) => {
              const el = document.getElementById('liveMap'), s = window._liveGetMap().getSize();
              return el.clientHeight < b && s.x === el.clientWidth && s.y === el.clientHeight;
            }, boxBefore, { timeout: 15000 });
            await settle(t.page);
            await mapAtRest(t.page);
          }
          // Past trackResize's 200 ms debounced moveend, which saves a width
          // change only; nothing else should save now.
          await t.page.waitForTimeout(400);
          const left = await centreNow(t.page);
          const saved = await t.page.evaluate(() => JSON.parse(localStorage.getItem('live-map-view') || 'null'));
          assertShows(await offsetFrom(t.page, saved), 'after the resize, saved vs shown');
          if (c.nav) {
            await t.page.evaluate(() => { window.__oldMap = window._liveGetMap(); });
            await pointerOverMap(t.page);
            await t.page.click('.nav-link[data-route="packets"]');
            await t.page.waitForFunction(() => !document.querySelector('.live-page'), null, { timeout: 15000 });
            await t.page.click('.nav-link[data-route="live"]');
            await ready(t.page);
          } else {
            await remount(t.page, '#/live?r1160h=1');
          }
          await settle(t.page);
          await mapAtRest(t.page);
          const s = await sizes(t.page);
          assert(s.map === s.box, `map ${s.map}, container ${s.box}`);
          assertShows(await offsetFrom(t.page, left), 'reopened');
          assert(!t.errors.length, t.errors.join('; '));
          await t.ctx.close();
        });
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
