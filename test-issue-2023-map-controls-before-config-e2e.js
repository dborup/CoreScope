#!/usr/bin/env node
/* Issue #2023 — the Map's controls work while /api/config/map is still held.
 *
 * init() used to await /api/config/map before it made the map and bound the
 * controls panel, so on a slow server the gear button, the byte-size and the
 * status buttons were drawn but did nothing. The request is held by the test,
 * so every check runs while it is still open, with no fixed wait. Then the
 * answer is let through and the test checks what the visitor did still holds.
 *
 *   A. Config held: the map exists, the gear button opens/closes the panel and
 *      the byte-size and status buttons filter; all still holds once the
 *      answer is in.
 *   B. Untouched map: the configured centre and zoom are applied when the
 *      late answer comes, and are not stored as the visitor's own view.
 *   C. A visitor who moves the map keeps their view when the answer comes, also
 *      when the answer comes while the move is still going on: a finished drag,
 *      a held mouse drag, a held finger drag, a pinch, a held arrow key and a
 *      wheel inside Leaflet's delay. The test waits for Leaflet's own moveend.
 *   D. A prompt answer: the very first view is the configured one, no jump.
 *   E. A saved view and a ?lat=&lon=&zoom= link are not replaced by a late answer.
 *   F. A phone turned on its side (375x560 -> 560x375) while the config is
 *      held: the resize is neither stored nor the visitor's move, the late
 *      answer centres the map, turning back stores nothing, the next visit
 *      opens at the configured view, and a real drag is still stored.
 *   G. The page left right after a resize, and opened again at once: the
 *      moveend Leaflet still fires for the removed map throws nothing and
 *      stores nothing.
 *
 * Runs at 1280x800 and at 375x560 with touch.
 * Run: BASE_URL=http://localhost:13581 node test-issue-2023-map-controls-before-config-e2e.js
 */
'use strict';

const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SELF = 'test-issue-2023-map-controls-before-config-e2e.js';
const CFG = { center: [55.5, 10.5], zoom: 8 };

let passes = 0, failures = 0;
async function step(name, fn) {
  try { await fn(); passes++; console.log('  PASS: ' + name); }
  catch (e) { failures++; console.error('  FAIL: ' + name + ' — ' + e.message.split('\n')[0]); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const isMapCfg = (u) => new URL(u).pathname === '/api/config/map';

// mode 'hold': every /api/config/map request waits for release(); 'pass': answered at once.
async function stubConfig(page, mode) {
  const held = [];
  let open = mode === 'pass';
  const body = JSON.stringify(CFG);
  await page.route(isMapCfg, (route) => {
    if (open) return route.fulfill({ status: 200, contentType: 'application/json', body });
    held.push(route);
  });
  return {
    held,
    async release() {
      open = true;
      for (const r of held.splice(0)) await r.fulfill({ status: 200, contentType: 'application/json', body }).catch(() => {});
    },
  };
}

async function press(page, touch, selector) {
  const loc = page.locator(selector).first();
  if (touch) await loc.tap(); else await loc.click();
}

async function open(browser, vp, mode, opts = {}) {
  const touch = !!vp.hasTouch;
  const ctx = await browser.newContext({ viewport: vp.viewport, hasTouch: touch, isMobile: touch });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript((storedView) => {
    // Leaflet's setView is logged, so a test can tell the very first view.
    let _L;
    Object.defineProperty(window, 'L', {
      configurable: true,
      get() { return _L; },
      set(v) {
        _L = v;
        if (v && v.Map && !v.Map.prototype.__t2023) {
          const sv = v.Map.prototype.setView;
          v.Map.prototype.setView = function (c, z, o) {
            const cc = Array.isArray(c) ? c : [c.lat, c.lng];
            (window.__t2023Views = window.__t2023Views || []).push({ lat: cc[0], lng: cc[1], zoom: z });
            return sv.call(this, c, z, o);
          };
          v.Map.prototype.__t2023 = true;
        }
      },
    });
    if (sessionStorage.getItem('t2023-seeded')) return;
    sessionStorage.setItem('t2023-seeded', '1');
    localStorage.clear();
    if (storedView) localStorage.setItem('map-view', JSON.stringify(storedView));
  }, opts.storedView || null);
  const gate = await stubConfig(page, mode);
  await page.goto(`${BASE}/${opts.hash || '#/map'}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#mapControlsToggle');
  return { ctx, page, gate, touch, errors };
}

const center = (page) => page.evaluate(() => {
  const m = window.__mc_map;
  if (!m) return null;
  const c = m.getCenter();
  return { lat: c.lat, lng: c.lng, zoom: m.getZoom() };
});
const near = (c, lat, lng, zoom) => c && Math.abs(c.lat - lat) < 0.05 && Math.abs(c.lng - lng) < 0.05 && c.zoom === zoom;

async function scenarioHeld(browser, vp) {
  console.log(`\n── ${vp.name}: config held`);
  const { ctx, page, gate, touch, errors } = await open(browser, vp, 'hold');
  await step(`${vp.name} A: the map is drawn while the config is held`, async () => {
    await page.waitForFunction(() => !!window.__mc_map, null, { timeout: 5000 });
    assert(gate.held.length >= 1, 'config request should still be held');
  });
  const expanded = () => page.getAttribute('#mapControlsToggle', 'aria-expanded');
  await step(`${vp.name} A: the gear button opens and closes the panel while the config is held`, async () => {
    const start = await expanded();
    await press(page, touch, '#mapControlsToggle');
    const after = await expanded();
    assert(after !== start, `aria-expanded ${start} -> ${after} after a ${touch ? 'tap' : 'click'}`);
    await press(page, touch, '#mapControlsToggle');
    assert((await expanded()) === start, 'second press did not return the panel');
    if (start === 'false') await press(page, touch, '#mapControlsToggle'); // leave it open for the next steps
    assert((await expanded()) === 'true', 'panel should be open for the next steps');
  });
  await step(`${vp.name} A: byte-size and status buttons work while the config is held`, async () => {
    // On a phone the panel is an accordion: open the section a button is in.
    const inSection = async (sel) => {
      const legend = page.locator('fieldset.mc-section', { has: page.locator(sel) }).locator('legend.mc-label').first();
      if ((await legend.getAttribute('aria-expanded')) === 'false') await press(page, touch, 'fieldset.mc-section:has(' + sel + ') > legend.mc-label');
    };
    await inSection('#mcByteFilter');
    await press(page, touch, '#mcByteFilter .btn[data-byte="2"]');
    await inSection('#mcStatusFilter');
    await press(page, touch, '#mcStatusFilter .btn[data-status="active"]');
    const s = await page.evaluate(() => ({
      byte: document.querySelector('#mcByteFilter .btn.active')?.dataset.byte,
      status: document.querySelector('#mcStatusFilter .btn.active')?.dataset.status,
      savedByte: localStorage.getItem('meshcore-map-byte-filter'),
    }));
    assert(s.byte === '2' && s.status === 'active' && s.savedByte === '2', JSON.stringify(s));
  });
  await step(`${vp.name} B: the late answer centres an untouched map and keeps what the visitor did`, async () => {
    await gate.release();
    await page.waitForFunction((c) => {
      const m = window.__mc_map; if (!m) return false;
      const p = m.getCenter();
      return Math.abs(p.lat - c[0]) < 0.05 && Math.abs(p.lng - c[1]) < 0.05;
    }, CFG.center, { timeout: 5000 });
    const c = await center(page);
    assert(near(c, CFG.center[0], CFG.center[1], CFG.zoom), 'centre ' + JSON.stringify(c));
    const s = await page.evaluate(() => ({
      byte: document.querySelector('#mcByteFilter .btn.active')?.dataset.byte,
      status: document.querySelector('#mcStatusFilter .btn.active')?.dataset.status,
      open: document.getElementById('mapControlsToggle').getAttribute('aria-expanded'),
      savedView: localStorage.getItem('map-view'),
    }));
    assert(s.byte === '2' && s.status === 'active' && s.open === 'true', JSON.stringify(s));
    assert(s.savedView === null, 'the configured view must not be stored as the visitor\'s own: ' + s.savedView);
  });
  await step(`${vp.name}: no page errors`, async () => { assert(!errors.length, errors.join(' | ')); });
  await ctx.close();
}

// The page is idle when five frames in a row come within 40 ms of each other.
// A synthetic touch sent while the page is still drawing is not always
// delivered to Leaflet; this waits for the real condition, not for a time.
const pageIdle = (page) => page.waitForFunction(() => new Promise((res) => {
  let last = performance.now(), calm = 0;
  const tick = (t) => { calm = (t - last) < 40 ? calm + 1 : 0; last = t; if (calm >= 5) res(true); else requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}), null, { timeout: 15000, polling: 'raf' });

// Leaflet's own end of a move: armed before the gesture, awaited after it.
const armMoveEnd = (page) => page.evaluate(() => {
  window.__t2023Started = false;
  window.__mc_map.once('movestart', () => { window.__t2023Started = true; });
  window.__t2023MoveEnd = new Promise((res) => window.__mc_map.once('moveend', () => res(true)));
});
const awaitMoveEnd = (page) => page.evaluate(() => Promise.race([
  window.__t2023MoveEnd,
  new Promise((res) => setTimeout(() => res(false), 8000)),
]));

// DEFAULT_VIEW is what the page uses with no config answer: 37.6, -122.1 at 9.
const farFromDefault = (c) => !c || Math.abs(c.lat - 37.6) > 3 || Math.abs(c.lng + 122.1) > 3;

// Each gesture starts, lets the late answer through at the point it names,
// and ends. expectZoom is the zoom the visitor's own gesture leaves (null: any).
const touchSend = async (page, cdp, type, touchPoints) => {
  await cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
  await page.waitForTimeout(20); // one frame, so Leaflet sees each step
};

// A finger gesture must really be under way before the answer is let through
// (Chromium's synthetic touch now and then does not start Leaflet's drag at
// all, about 1 in 40). If it did not start, the case is run again on a fresh
// page; it is never counted as passed without the held gesture.
class NotHeld extends Error {}
const requireHeld = async (page, what) => {
  if (!(await page.evaluate(() => window.__t2023Started))) throw new NotHeld(`${what} did not start`);
};

function gestures(touch) {
  const g = [
    { name: 'a finished mouse drag', expectZoom: 9, run: async (page, gate, x, y) => {
      await page.mouse.move(x, y); await page.mouse.down();
      await page.mouse.move(x - 80, y - 40, { steps: 6 }); await page.mouse.up();
      await gate.release();
    } },
    { name: 'a mouse drag still held when the answer comes', expectZoom: 9, run: async (page, gate, x, y) => {
      await page.mouse.move(x, y); await page.mouse.down();
      await page.mouse.move(x - 40, y - 20, { steps: 4 });
      await gate.release();
      await page.waitForTimeout(100); // the answer has been applied (or not) by now
      await page.mouse.move(x - 90, y - 45, { steps: 4 }); await page.mouse.up();
    } },
    { name: 'a held arrow key', expectZoom: 9, run: async (page, gate) => {
      await page.focus('#leaflet-map');
      await page.keyboard.down('ArrowRight');
      await gate.release();
      await page.waitForTimeout(100);
      await page.keyboard.up('ArrowRight');
    } },
    { name: 'an animated move the page makes itself (a node link, a popup)', expectZoom: 9, run: async (page, gate) => {
      await page.evaluate(() => window.__mc_map.panBy([160, 80], { animate: true, duration: 0.6 }));
      await gate.release(); // while the pan is still going: moveend is 600 ms away
    } },
    // One wheel notch is one zoom level in Chromium on Windows and two on
    // Linux and macOS (Leaflet scales the wheel delta per platform), so the
    // zoom it leaves is measured on a map with no late answer (wheelZoomStep).
    { name: 'a wheel inside Leaflet\'s delay', expectZoom: 'wheel', run: async (page, gate, x, y) => {
      await page.mouse.move(x, y);
      await page.mouse.wheel(0, -120);
      await gate.release(); // well inside the 40 ms wheel debounce
    } },
  ];
  if (touch) {
    g.push(
      { name: 'a finger drag still held when the answer comes', expectZoom: 9, run: async (page, gate, x, y, cdp) => {
        const pt = (dx, dy) => [{ x: x + dx, y: y + dy, id: 0 }];
        await touchSend(page, cdp, 'touchStart', pt(0, 0));
        for (let i = 1; i <= 4; i++) await touchSend(page, cdp, 'touchMove', pt(-10 * i, -5 * i));
        await requireHeld(page, 'the finger drag');
        await gate.release();
        await page.waitForTimeout(100);
        for (let i = 5; i <= 8; i++) await touchSend(page, cdp, 'touchMove', pt(-10 * i, -5 * i));
        await touchSend(page, cdp, 'touchEnd', []);
      } },
      { name: 'a pinch still held when the answer comes', expectZoom: null, run: async (page, gate, x, y, cdp) => {
        const pts = (d) => [{ x: x - d, y, id: 0 }, { x: x + d, y, id: 1 }];
        await touchSend(page, cdp, 'touchStart', pts(20));
        for (let d = 30; d <= 60; d += 10) await touchSend(page, cdp, 'touchMove', pts(d));
        await requireHeld(page, 'the pinch');
        await gate.release();
        await page.waitForTimeout(100);
        for (let d = 70; d <= 100; d += 10) await touchSend(page, cdp, 'touchMove', pts(d));
        await touchSend(page, cdp, 'touchEnd', []);
      } },
    );
  }
  return g;
}

// How many zoom levels one wheel notch adds here, on a map whose config
// answered at once (nothing late can move it).
async function wheelZoomStep(browser, vp) {
  const { ctx, page } = await open(browser, vp, 'pass');
  try {
    await page.waitForFunction(() => !!window.__mc_map, null, { timeout: 5000 });
    await pageIdle(page);
    const box = await page.locator('#leaflet-map').boundingBox();
    const before = (await center(page)).zoom;
    await armMoveEnd(page);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -120);
    assert(await awaitMoveEnd(page), 'the wheel never zoomed (test setup)');
    const step = (await center(page)).zoom - before;
    assert(step >= 1, 'one wheel notch zoomed ' + step + ' levels (test setup)');
    return step;
  } finally { await ctx.close(); }
}

async function scenarioMoved(browser, vp) {
  console.log(`\n── ${vp.name}: visitor moves the map around the time the config answers`);
  const wheelStep = await wheelZoomStep(browser, vp);
  for (const g of gestures(!!vp.hasTouch)) {
    await step(`${vp.name} C: ${g.name}: the answer does not move the map`, async () => {
      for (let attempt = 1; ; attempt++) {
        const { ctx, page, gate } = await open(browser, vp, 'hold');
        try {
          await page.waitForFunction(() => !!window.__mc_map, null, { timeout: 5000 });
          const cdp = await ctx.newCDPSession(page);
          const box = await page.locator('#leaflet-map').boundingBox();
          const x = box.x + box.width / 2, y = box.y + box.height / 2;
          await pageIdle(page);
          await armMoveEnd(page);
          await g.run(page, gate, x, y, cdp);
          const ended = await awaitMoveEnd(page);
          assert(await page.evaluate(() => window.__t2023Started), 'the gesture never moved the map (test setup)');
          assert(ended, 'the move never ended');
          await gate.release(); // a gesture that did not release it
          await page.waitForTimeout(150); // let a (wrong) late view show; the checks below do not depend on this
          const after = await center(page);
          assert(farFromDefault(after) === false, `the view left the visitor's place: ${JSON.stringify(after)}`);
          assert(!near(after, CFG.center[0], CFG.center[1], CFG.zoom), 'view jumped to the configured one: ' + JSON.stringify(after));
          const want = g.expectZoom === 'wheel' ? 9 + wheelStep : g.expectZoom;
          if (want != null) assert(after.zoom === want, `zoom ${after.zoom}, want ${want}`);
          return;
        } catch (e) {
          if (!(e instanceof NotHeld) || attempt >= 4) throw e;
          console.log(`  (retry ${attempt}: ${e.message})`);
        } finally {
          await ctx.close();
        }
      }
    });
  }
}

async function scenarioKept(browser, vp) {
  console.log(`\n── ${vp.name}: a saved view or a link, config held`);
  const cases = [
    { name: 'a saved view', opts: { storedView: { lat: 41.3, lng: -100.2, zoom: 7 } }, want: { lat: 41.3, lng: -100.2, zoom: 7 } },
    { name: 'a ?lat=&lon=&zoom= link', opts: { hash: '#/map?lat=44.1&lon=-96.4&zoom=10' }, want: { lat: 44.1, lng: -96.4, zoom: 10 } },
  ];
  for (const c of cases) {
    const { ctx, page, gate } = await open(browser, vp, 'hold', c.opts);
    await step(`${vp.name} E: ${c.name} is not replaced by the late answer`, async () => {
      await page.waitForFunction(() => !!window.__mc_map, null, { timeout: 5000 });
      assert(near(await center(page), c.want.lat, c.want.lng, c.want.zoom), 'start view ' + JSON.stringify(await center(page)));
      await gate.release();
      await page.waitForTimeout(500); // the answer is applied at once when it is going to be
      const after = await center(page);
      assert(near(after, c.want.lat, c.want.lng, c.want.zoom), `view replaced: ${JSON.stringify(after)}`);
    });
    await ctx.close();
  }
}

// A resize ends with Leaflet's own moveend, 200 ms after the last size
// change (debounceMoveend), and the page may refit first with one of its
// own. Settled: at least one moveend, then none for 400 ms.
const armResize = (page) => page.evaluate(() => {
  window.__t2023Resize = { n: 0, at: 0 };
  window.__mc_map.on('moveend', () => { window.__t2023Resize.n++; window.__t2023Resize.at = performance.now(); });
});
const resizeSettled = (page) => page.waitForFunction(() => {
  const r = window.__t2023Resize; return r.n > 0 && performance.now() - r.at > 400;
}, null, { timeout: 8000 }).then(() => true, () => false);

// F: a phone turned on its side while the config is held. The resize makes
// Leaflet fire move and moveend, but nobody moved the map: the built-in view
// must not be stored as the visitor's own, the late answer must still centre
// the map, and the next visit must open at the configured view. A real drag
// afterwards is still stored.
async function scenarioResized(browser) {
  const vp = { name: '375x560 touch', viewport: { width: 375, height: 560 }, hasTouch: true };
  console.log(`\n── ${vp.name} -> 560x375: resized while the config is held`);
  const { ctx, page, gate, errors } = await open(browser, vp, 'hold');
  const stored = () => page.evaluate(() => localStorage.getItem('map-view'));
  await step('F: a resize is neither stored nor counted as the visitor\'s move', async () => {
    await page.waitForFunction(() => !!window.__mc_map, null, { timeout: 5000 });
    await pageIdle(page);
    await armResize(page);
    await page.setViewportSize({ width: 560, height: 375 });
    assert(await resizeSettled(page), 'the resize never made Leaflet end a move (test setup)');
    assert((await stored()) === null, 'the built-in view was stored after a resize: ' + (await stored()));
    await gate.release();
    await page.waitForFunction((c) => {
      const p = window.__mc_map.getCenter();
      return Math.abs(p.lat - c[0]) < 0.05 && Math.abs(p.lng - c[1]) < 0.05;
    }, CFG.center, { timeout: 5000 }).catch(() => {});
    const c = await center(page);
    assert(near(c, CFG.center[0], CFG.center[1], CFG.zoom), 'the late answer did not centre the map: ' + JSON.stringify(c));
    assert((await stored()) === null, 'a view was stored: ' + (await stored()));
    // Turned back after the answer: the configured view is not stored either.
    await armResize(page);
    await page.setViewportSize(vp.viewport);
    assert(await resizeSettled(page), 'the second resize never made Leaflet end a move (test setup)');
    assert((await stored()) === null, 'the configured view was stored after turning back: ' + (await stored()));
    const back = await center(page);
    assert(near(back, CFG.center[0], CFG.center[1], CFG.zoom), 'turning back moved the map: ' + JSON.stringify(back));
  });
  await step('F: the next visit opens at the configured view', async () => {
    await page.evaluate(() => { window.__t2023Views = []; });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!window.__mc_map, null, { timeout: 5000 });
    const first = await page.evaluate(() => (window.__t2023Views || [])[0]);
    assert(first && near(first, CFG.center[0], CFG.center[1], CFG.zoom), 'the next visit opened at ' + JSON.stringify(first));
    assert((await stored()) === null, 'a view was stored: ' + (await stored()));
  });
  await step('F: a real drag after the resize is still stored', async () => {
    await pageIdle(page);
    const box = await page.locator('#leaflet-map').boundingBox();
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    await armMoveEnd(page);
    await page.mouse.move(x, y); await page.mouse.down();
    await page.mouse.move(x - 80, y - 40, { steps: 6 }); await page.mouse.up();
    assert(await awaitMoveEnd(page), 'the drag never ended');
    await page.waitForFunction(() => {
      const s = JSON.parse(localStorage.getItem('map-view') || 'null'); const p = window.__mc_map.getCenter();
      return s && Math.abs(s.lat - p.lat) < 1e-6 && Math.abs(s.lng - p.lng) < 1e-6;
    }, null, { timeout: 5000 }).catch(() => {});
    const s = JSON.parse((await stored()) || 'null');
    const c = await center(page);
    assert(s && c && Math.abs(s.lat - c.lat) < 1e-6 && Math.abs(s.lng - c.lng) < 1e-6 && s.zoom === c.zoom,
      `stored ${JSON.stringify(s)}, shown ${JSON.stringify(c)}`);
    assert(!near(c, CFG.center[0], CFG.center[1], CFG.zoom), 'the drag did not move the map: ' + JSON.stringify(c));
  });
  await step('F: no page errors', async () => { assert(!errors.length, errors.join(' | ')); });
  await ctx.close();
}

// G: the page is left right after a resize, with and without coming straight
// back. Leaflet's remove() leaves the resize's moveend timer armed; that late
// moveend must neither throw nor store a view (for the old or the new map).
async function scenarioLeftAfterResize(browser) {
  const vp = { name: '375x560 touch', viewport: { width: 375, height: 560 }, hasTouch: true };
  for (const back of [false, true]) {
    const { ctx, page, errors } = await open(browser, vp, 'pass');
    await step(`G: left right after a resize${back ? ' and opened again at once' : ''}: no page error, nothing stored`, async () => {
      await page.waitForFunction(() => !!window.__mc_map, null, { timeout: 5000 });
      await pageIdle(page);
      // Leaflet fires resize when it takes the new size; its moveend is 200 ms away.
      await page.evaluate(() => { window.__t2023Sized = false; window.__t2023Old = window.__mc_map; window.__mc_map.once('resize', () => { window.__t2023Sized = true; }); });
      await page.setViewportSize({ width: 560, height: 375 });
      await page.waitForFunction(() => window.__t2023Sized, null, { timeout: 5000 });
      await page.evaluate((b) => { location.hash = '#/packets'; if (b) location.hash = '#/map'; }, back);
      if (back) await page.waitForFunction(() => window.__mc_map && window.__mc_map !== window.__t2023Old, null, { timeout: 5000 });
      await page.waitForTimeout(600); // the armed moveend (200 ms) has fired by now
      assert(!errors.length, errors.join(' | '));
      const s = await page.evaluate(() => localStorage.getItem('map-view'));
      assert(s === null, 'a view was stored: ' + s);
    });
    await ctx.close();
  }
}

async function scenarioPrompt(browser, vp) {
  console.log(`\n── ${vp.name}: config answered at once`);
  const { ctx, page } = await open(browser, vp, 'pass');
  await step(`${vp.name} D: the very first view is the configured one`, async () => {
    await page.waitForFunction(() => !!window.__mc_map, null, { timeout: 5000 });
    const c = await center(page);
    assert(near(c, CFG.center[0], CFG.center[1], CFG.zoom), 'centre ' + JSON.stringify(c));
    const first = await page.evaluate(() => (window.__t2023Views || [])[0]);
    assert(first && near({ lat: first.lat, lng: first.lng, zoom: first.zoom }, CFG.center[0], CFG.center[1], CFG.zoom),
      'the first view was ' + JSON.stringify(first) + ', the map jumped to the configured one afterwards');
  });
  await ctx.close();
}

(async () => {
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    });
  } catch (err) {
    if (process.env.CHROMIUM_REQUIRE === '1') {
      console.error(`${SELF}: FAIL — Chromium required but unavailable: ${err.message}`);
      process.exit(1);
    }
    console.log(`${SELF}: SKIP (Chromium unavailable: ${err.message.split('\n')[0]})`);
    process.exit(0);
  }
  console.log(`=== #2023 Map controls before the map config, against ${BASE} ===`);
  const vps = [
    { name: '1280x800', viewport: { width: 1280, height: 800 } },
    { name: '375x560 touch', viewport: { width: 375, height: 560 }, hasTouch: true },
  ];
  try {
    for (const vp of vps) {
      await scenarioHeld(browser, vp);
      await scenarioMoved(browser, vp);
      await scenarioKept(browser, vp);
      await scenarioPrompt(browser, vp);
    }
    await scenarioResized(browser);
    await scenarioLeftAfterResize(browser);
  } catch (e) {
    failures++;
    console.error('  FAIL: ' + e.message.split('\n')[0]);
  } finally {
    await browser.close();
  }
  console.log(`\n${SELF}: ${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
})();
