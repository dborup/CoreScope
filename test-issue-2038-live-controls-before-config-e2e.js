#!/usr/bin/env node
/* Issue #2038 point 1 — Live: the replay bar and the panel button work while
 * /api/config/map is still held.
 *
 * init() used to await /api/config/map before it made the map and bound the
 * replay bar, so Rewind, Pause, Live and Speed were drawn but did nothing, and
 * on a phone the panel had no button to fold it. The request is held by the
 * test, so every check runs while it is still open.
 *
 *   A. Config held: Pause/Play, Speed and Live work, and on a phone the
 *      settings button folds and opens the panel; all still holds once the
 *      answer is in.
 *   B. A late answer centres an untouched map and is not stored as the
 *      visitor's own view.
 *   C. A visitor who moved the map keeps their view when the answer comes.
 *   D. A prompt answer: the map starts at the configured view.
 *   F. Who chose the first view decides whether a late answer may move it:
 *      a saved view and a link with its own view keep theirs; kiosk never
 *      restores the saved view (#883), so kiosk takes the late answer even
 *      with a saved view. (A plain start is B.) The stubbed config differs
 *      from the built-in default, so a view that ignored it would show.
 *   R. A phone turned on its side (375x560 -> 560x375) while the config is
 *      held: the resize is not stored as the visitor's view, the late answer
 *      centres the map, turning back stores nothing, the next visit opens at
 *      the configured view, and a real drag is still stored.
 *
 * Runs at 1280x800 (mouse) and at 375x560 (touch, real taps).
 * Run: BASE_URL=http://localhost:18101 node test-issue-2038-live-controls-before-config-e2e.js
 */
'use strict';

const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SELF = 'test-issue-2038-live-controls-before-config-e2e.js';
const CFG = { center: [55.5, 10.5], zoom: 8 };

let passes = 0, failures = 0;
async function step(name, fn) {
  try { await fn(); passes++; console.log('  PASS: ' + name); }
  catch (e) { failures++; console.error('  FAIL: ' + name + ' — ' + e.message.split('\n')[0]); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

async function stubConfig(page, mode) {
  const held = [];
  let open = mode === 'pass';
  const body = JSON.stringify(CFG);
  await page.route((u) => new URL(u).pathname === '/api/config/map', (route) => {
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
  await page.addInitScript((saved) => {
    if (sessionStorage.getItem('t2038-seeded')) return;
    sessionStorage.setItem('t2038-seeded', '1');
    localStorage.clear();
    if (saved) localStorage.setItem('live-map-view', JSON.stringify(saved));
  }, opts.saved || null);
  const gate = await stubConfig(page, mode);
  await page.goto(`${BASE}/#/live${opts.query || ''}`, { waitUntil: 'domcontentloaded' });
  // Kiosk hides the replay bar, so wait for it to exist, not to show.
  await page.waitForSelector('#vcrPauseBtn', { state: 'attached' });
  return { ctx, page, gate, touch, errors };
}

const center = (page) => page.evaluate(() => {
  const m = window._liveGetMap && window._liveGetMap();
  if (!m) return null;
  const c = m.getCenter();
  return { lat: c.lat, lng: c.lng, zoom: m.getZoom() };
});
const near = (c, lat, lng, zoom) => c && Math.abs(c.lat - lat) < 0.05 && Math.abs(c.lng - lng) < 0.05 && c.zoom === zoom;
const label = (page, id) => page.getAttribute('#' + id, 'aria-label');

async function scenarioHeld(browser, vp) {
  console.log(`\n── ${vp.name}: config held`);
  const { ctx, page, gate, touch, errors } = await open(browser, vp, 'hold');
  await step(`${vp.name} A: the map is drawn while the config is held`, async () => {
    await page.waitForFunction(() => !!(window._liveGetMap && window._liveGetMap()), null, { timeout: 5000 });
    assert(gate.held.length >= 1, 'config request should still be held');
  });
  await step(`${vp.name} A: Pause and Play work while the config is held`, async () => {
    assert((await label(page, 'vcrPauseBtn')) === 'Pause', 'starts as Pause');
    await press(page, touch, '#vcrPauseBtn');
    await page.waitForFunction(() => document.getElementById('vcrPauseBtn').getAttribute('aria-label') === 'Play', null, { timeout: 3000 });
    await press(page, touch, '#vcrLiveBtn');
    await page.waitForFunction(() => document.getElementById('vcrPauseBtn').getAttribute('aria-label') === 'Pause', null, { timeout: 3000 });
  });
  await step(`${vp.name} A: Speed works while the config is held`, async () => {
    const before = await page.textContent('#vcrSpeedBtn');
    await press(page, touch, '#vcrSpeedBtn');
    await page.waitForFunction((b) => document.getElementById('vcrSpeedBtn').textContent !== b, before, { timeout: 3000 });
  });
  await step(`${vp.name} A: Rewind works while the config is held`, async () => {
    await press(page, touch, '#vcrRewindBtn');
    await page.waitForFunction(() => !/LIVE/.test(document.getElementById('vcrMode').textContent), null, { timeout: 5000 });
    await press(page, touch, '#vcrLiveBtn');
  });
  if (touch) {
    await step(`${vp.name} A: the settings button folds and opens the panel while the config is held`, async () => {
      await page.waitForSelector('#liveControlsToggle');
      const exp = () => page.getAttribute('#liveControlsToggle', 'aria-expanded');
      const start = await exp();
      await press(page, touch, '#liveControlsToggle');
      assert((await exp()) !== start, 'aria-expanded did not change after a tap');
      await press(page, touch, '#liveControlsToggle');
      assert((await exp()) === start, 'second tap did not return the panel');
    });
  }
  await step(`${vp.name} B: the late answer centres an untouched map and is not stored as the visitor's view`, async () => {
    await gate.release();
    await page.waitForFunction((c) => {
      const m = window._liveGetMap(); if (!m) return false;
      const p = m.getCenter();
      return Math.abs(p.lat - c[0]) < 0.05 && Math.abs(p.lng - c[1]) < 0.05;
    }, CFG.center, { timeout: 5000 });
    const c = await center(page);
    assert(near(c, CFG.center[0], CFG.center[1], CFG.zoom), 'centre ' + JSON.stringify(c));
    const saved = await page.evaluate(() => localStorage.getItem('live-map-view'));
    assert(saved === null, 'the configured view must not be stored as the visitor\'s own: ' + saved);
  });
  await step(`${vp.name}: no page errors`, async () => { assert(!errors.length, errors.join(' | ')); });
  await ctx.close();
}

async function scenarioMoved(browser, vp) {
  console.log(`\n── ${vp.name}: visitor moves the map before the config answers`);
  const { ctx, page, gate } = await open(browser, vp, 'hold');
  await page.waitForFunction(() => !!(window._liveGetMap && window._liveGetMap()), null, { timeout: 5000 });
  await step(`${vp.name} C: a late answer does not move a map the visitor moved`, async () => {
    await page.evaluate(() => { const m = window._liveGetMap(); m.setView([m.getCenter().lat + 0.7, m.getCenter().lng - 0.9], m.getZoom(), { animate: false }); });
    await page.waitForTimeout(300);
    const before = await center(page);
    await gate.release();
    await page.waitForTimeout(800);
    const after = await center(page);
    assert(before && after && Math.abs(before.lat - after.lat) < 1e-6 && Math.abs(before.lng - after.lng) < 1e-6 && before.zoom === after.zoom,
      `view moved ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
  });
  await ctx.close();
}

// A point on the map that no overlay covers (the feed and the bars sit over it).
const freeMapPoint = (page) => page.evaluate(() => {
  const c = window._liveGetMap().getContainer();
  const r = c.getBoundingClientRect();
  for (let fy = 0.5; fy < 1; fy += 0.07) for (let fx = 0.5; fx < 1; fx += 0.07) {
    const x = r.left + r.width * fx, y = r.top + r.height * fy;
    const ok = [[0, 0], [-35, 0], [35, 0]].every(([dx, dy]) => { const t = document.elementFromPoint(x + dx, y + dy); return t && c.contains(t) && !t.closest('.leaflet-control, button, a'); });
    if (ok) return { x, y };
  }
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
});

// The page is idle when five frames in a row come within 40 ms of each other.
const pageIdle = (page) => page.waitForFunction(() => new Promise((res) => {
  let last = performance.now(), calm = 0;
  const tick = (t) => { calm = (t - last) < 40 ? calm + 1 : 0; last = t; if (calm >= 5) res(true); else requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}), null, { timeout: 15000, polling: 'raf' });
// Leaflet's own end of a move: armed before, awaited after (false after 8 s).
const armMoveEnd = (page) => page.evaluate(() => {
  window.__t2038MoveEnd = new Promise((res) => window._liveGetMap().once('moveend', () => res(true)));
});
const awaitMoveEnd = (page) => page.evaluate(() => Promise.race([
  window.__t2038MoveEnd, new Promise((res) => setTimeout(() => res(false), 8000)),
]));

// A resize ends with Leaflet's own moveend, 200 ms after the last size
// change (debounceMoveend), and the page may refit first with one of its
// own. Settled: at least one moveend, then none for 400 ms.
const armResize = (page) => page.evaluate(() => {
  window.__t2038Resize = { n: 0, at: 0 };
  window._liveGetMap().on('moveend', () => { window.__t2038Resize.n++; window.__t2038Resize.at = performance.now(); });
});
const resizeSettled = (page) => page.waitForFunction(() => {
  const r = window.__t2038Resize; return r.n > 0 && performance.now() - r.at > 400;
}, null, { timeout: 8000 }).then(() => true, () => false);

// R: a phone turned on its side while the config is held. The resize makes
// Leaflet fire moveend, but nobody moved the map: the built-in view is not
// stored as live-map-view, the late answer centres the map, turning back
// stores nothing, the next visit opens at the configured view, and a real
// drag is still stored (the same rule as the Map, #2023).
async function scenarioResized(browser) {
  const vp = { name: '375x560 touch', viewport: { width: 375, height: 560 }, hasTouch: true };
  console.log(`\n── ${vp.name} -> 560x375: resized while the config is held`);
  const { ctx, page, gate, errors } = await open(browser, vp, 'hold');
  const stored = () => page.evaluate(() => localStorage.getItem('live-map-view'));
  const mapReady = () => page.waitForFunction(() => !!(window._liveGetMap && window._liveGetMap()), null, { timeout: 5000 });
  await step('R: a resize is neither stored nor counted as the visitor\'s move', async () => {
    await mapReady();
    await pageIdle(page);
    await armResize(page);
    await page.setViewportSize({ width: 560, height: 375 });
    assert(await resizeSettled(page), 'the resize never made Leaflet end a move (test setup)');
    assert((await stored()) === null, 'the built-in view was stored after a resize: ' + (await stored()));
    await gate.release();
    await page.waitForFunction((c) => {
      const p = window._liveGetMap().getCenter();
      return Math.abs(p.lat - c[0]) < 0.05 && Math.abs(p.lng - c[1]) < 0.05;
    }, CFG.center, { timeout: 5000 }).catch(() => {});
    const c = await center(page);
    assert(near(c, CFG.center[0], CFG.center[1], CFG.zoom), 'the late answer did not centre the map: ' + JSON.stringify(c));
    assert((await stored()) === null, 'a view was stored: ' + (await stored()));
    await armResize(page);
    await page.setViewportSize(vp.viewport);
    assert(await resizeSettled(page), 'the second resize never made Leaflet end a move (test setup)');
    assert((await stored()) === null, 'the configured view was stored after turning back: ' + (await stored()));
    const back = await center(page);
    assert(near(back, CFG.center[0], CFG.center[1], CFG.zoom), 'turning back moved the map: ' + JSON.stringify(back));
  });
  await step('R: the next visit opens at the configured view', async () => {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await mapReady();
    await pageIdle(page);
    const c = await center(page);
    assert(near(c, CFG.center[0], CFG.center[1], CFG.zoom), 'the next visit opened at ' + JSON.stringify(c));
    assert((await stored()) === null, 'a view was stored: ' + (await stored()));
  });
  await step('R: a real drag after the resize is still stored', async () => {
    const pt = await freeMapPoint(page);
    await armMoveEnd(page);
    await page.mouse.move(pt.x, pt.y); await page.mouse.down();
    await page.mouse.move(pt.x - 80, pt.y - 40, { steps: 6 }); await page.mouse.up();
    assert(await awaitMoveEnd(page), 'the drag never ended');
    await page.waitForFunction(() => {
      const s = JSON.parse(localStorage.getItem('live-map-view') || 'null'); const p = window._liveGetMap().getCenter();
      return s && Math.abs(s.lat - p.lat) < 1e-6 && Math.abs(s.lng - p.lng) < 1e-6;
    }, null, { timeout: 5000 }).catch(() => {});
    const s = JSON.parse((await stored()) || 'null');
    const c = await center(page);
    assert(s && c && Math.abs(s.lat - c.lat) < 1e-6 && Math.abs(s.lng - c.lng) < 1e-6 && s.zoom === c.zoom,
      `stored ${JSON.stringify(s)}, shown ${JSON.stringify(c)}`);
    assert(!near(c, CFG.center[0], CFG.center[1], CFG.zoom), 'the drag did not move the map: ' + JSON.stringify(c));
  });
  await step('R: no page errors', async () => { assert(!errors.length, errors.join(' | ')); });
  await ctx.close();
}

// A gesture that is under way when the late answer comes must not be moved
// out from under the visitor: before the map reports any move, a held mouse
// button, a finger, a held arrow key, the wheel and a pinch are all "moved".
async function scenarioGesture(browser, vp) {
  console.log(`\n── ${vp.name}: a gesture is under way when the config answers`);
  const kinds = [
    ['held mouse button (no movement yet)', async (page) => {
      const pt = await freeMapPoint(page);
      await page.mouse.move(pt.x, pt.y);
      await page.mouse.down();
      return async () => { await page.mouse.up(); };
    }],
    ['held arrow key', async (page) => {
      await page.evaluate(() => { const c = window._liveGetMap().getContainer(); c.tabIndex = 0; c.focus(); });
      await page.keyboard.down('ArrowLeft');
      return async () => { await page.keyboard.up('ArrowLeft'); };
    }],
    ['wheel', async (page) => {
      const pt = await freeMapPoint(page);
      await page.mouse.move(pt.x, pt.y);
      await page.mouse.wheel(0, -120);
      return async () => {};
    }],
  ];
  if (vp.hasTouch) {
    const touchKind = (name, points) => [name, async (page) => {
      const b = await freeMapPoint(page);
      const cdp = await page.context().newCDPSession(page);
      const pts = points.map(([dx, dy], i) => ({ x: b.x + dx, y: b.y + dy, id: i }));
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pts });
      return async () => { await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); };
    }];
    kinds.push(touchKind('finger down (no drag yet)', [[0, 0]]));
    kinds.push(touchKind('two fingers down (pinch)', [[-30, 0], [30, 0]]));
  }
  for (const [name, start] of kinds) {
    const { ctx, page, gate } = await open(browser, vp, 'hold');
    await page.waitForFunction(() => !!(window._liveGetMap && window._liveGetMap()), null, { timeout: 5000 });
    await step(`${vp.name} E: a late answer does not move the map under a ${name}`, async () => {
      const finish = await start(page);
      await page.waitForTimeout(400);
      const before = await center(page);
      await gate.release();
      await page.waitForTimeout(900);
      const during = await center(page);
      await finish();
      await page.waitForTimeout(300);
      assert(!near(during, CFG.center[0], CFG.center[1], CFG.zoom), 'the configured view was applied under the gesture: ' + JSON.stringify(during));
      assert(before.zoom === during.zoom || name === 'wheel', `view zoom changed ${JSON.stringify(before)} -> ${JSON.stringify(during)}`);
      assert(Math.abs(before.lat - during.lat) < 0.2 && Math.abs(before.lng - during.lng) < 0.2, `view jumped ${JSON.stringify(before)} -> ${JSON.stringify(during)}`);
    });
    await ctx.close();
  }
}

const SAVED = { lat: 50.2, lng: 4.3, zoom: 6 };
const LINK = { lat: 48, lng: 2, zoom: 5 };
async function scenarioViews(browser, vp) {
  console.log(`\n── ${vp.name}: who chose the first view, with a late config`);
  const cases = [
    ['a saved view keeps the saved view', { saved: SAVED }, SAVED],
    ['a link with its own view keeps the link view', { saved: SAVED, query: `?lat=${LINK.lat}&lon=${LINK.lng}&zoom=${LINK.zoom}` }, LINK],
    ['kiosk with a saved view takes the configured view', { saved: SAVED, query: '?kiosk=1' }, null],
    ['kiosk without a saved view takes the configured view', { query: '?kiosk=1' }, null],
  ];
  for (const [name, opts, want] of cases) {
    const { ctx, page, gate, errors } = await open(browser, vp, 'hold', opts);
    await step(`${vp.name} F: ${name}`, async () => {
      await page.waitForFunction(() => !!(window._liveGetMap && window._liveGetMap()), null, { timeout: 5000 });
      await page.waitForTimeout(500);
      assert(gate.held.length >= 1, 'config request should still be held');
      await gate.release();
      const exp = want || { lat: CFG.center[0], lng: CFG.center[1], zoom: CFG.zoom };
      await page.waitForFunction((e) => {
        const m = window._liveGetMap(); if (!m) return false;
        const p = m.getCenter();
        return Math.abs(p.lat - e.lat) < 0.05 && Math.abs(p.lng - e.lng) < 0.05 && m.getZoom() === e.zoom;
      }, exp, { timeout: 3000 }).catch(() => {});
      // Stays there: a late answer that moved it would land after the wait.
      await page.waitForTimeout(700);
      const c = await center(page);
      assert(near(c, exp.lat, exp.lng, exp.zoom), `centre ${JSON.stringify(c)}, want ${JSON.stringify(exp)}`);
      assert(!errors.length, errors.join(' | '));
    });
    await ctx.close();
  }
}

async function scenarioPrompt(browser, vp) {
  console.log(`\n── ${vp.name}: config answered at once`);
  const { ctx, page } = await open(browser, vp, 'pass');
  await step(`${vp.name} D: the first view is the configured one`, async () => {
    await page.waitForFunction(() => !!(window._liveGetMap && window._liveGetMap()), null, { timeout: 5000 });
    const c = await center(page);
    assert(near(c, CFG.center[0], CFG.center[1], CFG.zoom), 'centre ' + JSON.stringify(c));
  });
  await ctx.close();
}

(async () => {
  let browser;
  try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  } catch (err) {
    if (process.env.CHROMIUM_REQUIRE === '1') { console.error(`${SELF}: FAIL — Chromium required but unavailable: ${err.message}`); process.exit(1); }
    console.log(`${SELF}: SKIP (Chromium unavailable: ${err.message.split('\n')[0]})`);
    process.exit(0);
  }
  console.log(`=== #2038 Live controls before the map config, against ${BASE} ===`);
  const vps = [
    { name: '1280x800', viewport: { width: 1280, height: 800 } },
    { name: '375x560 touch', viewport: { width: 375, height: 560 }, hasTouch: true },
  ];
  try {
    for (const vp of vps) { await scenarioHeld(browser, vp); await scenarioMoved(browser, vp); await scenarioGesture(browser, vp); await scenarioViews(browser, vp); await scenarioPrompt(browser, vp); }
    await scenarioResized(browser);
  } catch (e) { failures++; console.error('  FAIL: ' + e.message.split('\n')[0]); }
  finally { await browser.close(); }
  console.log(`\n${SELF}: ${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
})();
