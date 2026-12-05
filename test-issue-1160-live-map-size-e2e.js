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
  if (o.saved) await ctx.addInitScript((v) => { try { localStorage.setItem('live-map-view', v); } catch (_) {} }, JSON.stringify(o.saved));
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message)));
  await page.goto(BASE + '/' + (o.hash || '#/live'));
  await ready(page);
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
          const c = await t.page.evaluate(() => { const m = window._liveGetMap(); return { zoom: m.getZoom() }; });
          assert(c.zoom === SAVED.zoom, `mount ${i}: zoom ${c.zoom}`);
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
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
