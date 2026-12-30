/**
 * E2E (#1989): on a phone no frame of the Analytics page is wider than the
 * screen, at a cold load or at a redraw.
 *
 * Several tabs draw their tables without the .analytics-table-scroll box
 * (RF, Topology, Channels, Hash Stats, Hash Issues, Route Patterns, Nodes,
 * Scopes, Advert Intervals) and renderTab used to add the box one animation
 * frame after the draw. For that frame the whole page was as wide as the
 * widest table (409 px on RF in the fixture, at 375): a fixed sheet opened at
 * that moment was too wide, and a phone browser could jump the page sideways.
 *
 * The page is watched from before its scripts run, at 375x560 (touch):
 *   - a requestAnimationFrame loop checks every frame;
 *   - a MutationObserver on the document checks again in the next task after
 *     every change (setTimeout 0), where a frame can be drawn, so a box that
 *     arrives only in a later frame cannot hide behind the loop's order.
 * "Wide" is document.documentElement.scrollWidth above the viewport width,
 * while #analyticsContent exists. Per tab: a cold load of the tab, then a
 * redraw (the time window changed), then, for RF, the same cold load and
 * redraw with the analytics API answering 1.5 s late.
 *
 * Wide is not enough as the only check: in the fixture only four of the nine
 * tabs have a table wider than the phone, so a box that comes late in one of
 * the other five would pass. Each tab is therefore also checked on what does
 * not depend on the data:
 *   - "unboxed": in the task after every change (setTimeout 0) no
 *     .analytics-table of #analyticsContent is outside an
 *     .analytics-table-scroll box (nor in any frame);
 *   - "order": makeColumnsResizable is wrapped as soon as the page defines
 *     it and notes whether the table was in its box when its columns were
 *     measured. The columns are measured with the table not yet boxed, as
 *     they were before #1989 (the shares of the columns depend on it), so at
 *     least one table of every tab must be measured unboxed;
 *   - "ids": at the end every .analytics-table has its id: Scopes draws its
 *     stats tables a few ms after the render and they get their ids and
 *     resizing from the frame callback of renderTab.
 * Hash Issues draws a table without a box only for a node with inconsistent
 * hash sizes, which the fixture has none of: the test adds one to the answer
 * of /api/analytics/hash-collisions.
 * The pass is not vacuous when the tab drew an .analytics-table, and RF's
 * table is wider than the phone (the page would scroll without its box).
 *
 * TABS=rf,nodes limits the run to those tabs (a quick check of a mutant).
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-issue-1989-analytics-first-paint-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
const { waitForAnalytics } = require('./tests/e2e-api-ready');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const W = 375, H = 560;
const ALL_TABS = ['rf', 'topology', 'channels', 'hashsizes', 'collisions', 'subpaths', 'nodes', 'scopes', 'advert-intervals'];
const TABS = process.env.TABS ? process.env.TABS.split(',').filter(t => ALL_TABS.includes(t)) : ALL_TABS;

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

// Runs before the page's scripts: records every moment the page is wider
// than the screen while the Analytics content exists.
function watcher(width) {
  window.__wide = [];
  window.__unboxed = [];
  window.__measured = [];
  window.__draws = 0;
  const t0 = performance.now();
  const boxed = (t) => !!(t.parentElement && t.parentElement.classList.contains('analytics-table-scroll'));
  const check = (src) => {
    const el = document.getElementById('analyticsContent');
    if (!el || !document.documentElement) return;
    const over = document.documentElement.scrollWidth - width;
    if (over > 0) window.__wide.push({ src, at: Math.round(performance.now() - t0), over });
    // A table nested in a cell of another table (a drill-down) is no concern of the page.
    el.querySelectorAll('.analytics-table').forEach(t => {
      if (!boxed(t) && !t.parentElement.closest('.analytics-table')) {
        window.__unboxed.push({ src, at: Math.round(performance.now() - t0), id: t.id || '(no id)' });
      }
    });
  };
  // The page defines makeColumnsResizable in app.js: wrap it once it exists
  // (before any tab has data to draw) and note the box state at each call.
  const wrapResizer = () => {
    const f = window.makeColumnsResizable;
    if (typeof f !== 'function' || f.__noted) return;
    const noted = function (sel) {
      let t = null;
      try { t = document.querySelector(sel); } catch (_) {}
      if (t && t.closest('#analyticsContent')) window.__measured.push({ sel, boxed: boxed(t) });
      return f.apply(this, arguments);
    };
    noted.__noted = true;
    window.makeColumnsResizable = noted;
  };
  wrapResizer();
  document.addEventListener('DOMContentLoaded', wrapResizer);
  const loop = () => { wrapResizer(); check('frame'); requestAnimationFrame(loop); };
  requestAnimationFrame(loop);
  const start = () => {
    new MutationObserver(() => { window.__draws++; setTimeout(() => check('task'), 0); })
      .observe(document.documentElement, { childList: true, subtree: true });
  };
  if (document.documentElement) start(); else document.addEventListener('DOMContentLoaded', start);
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1989 Analytics first paint at ${W}x${H} against ${BASE} ===\n`);
  await waitForAnalytics(BASE);

  async function open(tab, lateMs) {
    const ctx = await browser.newContext({ viewport: { width: W, height: H }, hasTouch: true, deviceScaleFactor: 2 });
    await ctx.addInitScript(watcher, W);
    await ctx.addInitScript(() => {
      try {
        localStorage.setItem('meshcore-theme', 'light');
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
          .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      } catch (_) {}
    });
    if (lateMs) {
      await ctx.route(u => /^\/api\/analytics\//.test(new URL(u).pathname), async (route) => {
        await new Promise(r => setTimeout(r, lateMs));
        await route.continue().catch(() => {});
      });
    }
    if (tab === 'collisions' && !lateMs) {
      // The fixture has no node with inconsistent hash sizes, and only that
      // list is drawn without a box in its markup: give it one node.
      await ctx.route(u => new URL(u).pathname === '/api/analytics/hash-collisions', async (route) => {
        const res = await route.fetch();
        const body = await res.json();
        body.inconsistent_nodes = [{ public_key: 'ab'.repeat(32), name: 'Inconsistent node', role: 'repeater', hash_size: 2, hash_sizes_seen: [1, 2] }];
        await route.fulfill({ response: res, json: body });
      });
    }
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(String(e)));
    await page.goto(`${BASE}/#/analytics?tab=${tab}`, { waitUntil: 'domcontentloaded' });
    return { ctx, page, errors };
  }
  const closeCtx = async (ctx) => { await ctx.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {}); await ctx.close(); };
  async function settle(page, ms) {
    await page.waitForSelector('#analyticsContent', { timeout: 20000 });
    await page.waitForFunction(() => {
      const el = document.getElementById('analyticsContent');
      return el && el.textContent && !/Loading/.test(el.textContent) && el.children.length > 0;
    }, null, { timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(ms || 1200);
  }
  const state = (page) => page.evaluate(() => ({
    wide: window.__wide, unboxed: window.__unboxed, measured: window.__measured, draws: window.__draws,
    tables: Array.from(document.querySelectorAll('#analyticsContent .analytics-table')).map(t => ({
      id: t.id, boxed: !!(t.parentElement && t.parentElement.classList.contains('analytics-table-scroll')), w: t.offsetWidth,
    })),
  }));
  const fmtU = (u) => u.slice(0, 3).map(x => `${x.id} ${x.src}@${x.at}ms`).join(', ') + (u.length > 3 ? ` (+${u.length - 3} more)` : '');
  const fmt = (w) => w.slice(0, 4).map(x => `${x.src}@${x.at}ms +${x.over}px`).join(', ') + (w.length > 4 ? ` (+${w.length - 4} more)` : '');

  async function redraw(page) {
    await page.evaluate(() => { window.__wide.length = 0; window.__unboxed.length = 0; window.__measured.length = 0; });
    await page.selectOption('#analyticsTimeWindow', { index: 2 }).catch(async () => {
      await page.evaluate(() => {
        const s = document.getElementById('analyticsTimeWindow');
        s.selectedIndex = (s.selectedIndex + 1) % s.options.length;
        s.dispatchEvent(new Event('change', { bubbles: true }));
      });
    });
    await settle(page, 1500);
  }

  for (const tab of TABS) {
    const { ctx, page, errors } = await open(tab);
    await settle(page);
    let st = await state(page);
    await step(`${tab}: cold load at ${W}x${H}: no frame and no task is wider than the screen`, async () => {
      assert(st.wide.length === 0, 'the page was wider than the screen: ' + fmt(st.wide));
    });
    if (tab === 'rf') {
      await step('rf: not vacuous: its table is wider than the phone and sits in its scroll box', async () => {
        assert(st.tables.length >= 1, 'no .analytics-table drawn');
        assert(st.tables.some(t => t.w > W), 'no table wider than ' + W + ': ' + JSON.stringify(st.tables));
      });
    }
    await step(`${tab}: cold load: every table is in its box in the task that drew it, whatever its width`, async () => {
      assert(st.tables.length >= 1, 'no .analytics-table drawn');
      assert(st.unboxed.length === 0, 'a table outside its scroll box: ' + fmtU(st.unboxed));
      const bare = st.tables.filter(t => !t.boxed);
      assert(bare.length === 0, 'unboxed at the end: ' + JSON.stringify(bare));
    });
    await step(`${tab}: cold load: the columns are measured before the table is boxed, and every table has its id`, async () => {
      assert(st.measured.some(m => !m.boxed), 'every table was measured inside its box: ' + JSON.stringify(st.measured));
      const noId = st.tables.filter(t => !t.id);
      assert(noId.length === 0, 'tables without an id (the frame callback did not run for them): ' + noId.length);
    });
    await redraw(page);
    st = await state(page);
    await step(`${tab}: a redraw (time window changed): no frame and no task is wider than the screen`, async () => {
      assert(st.wide.length === 0, 'the page was wider than the screen: ' + fmt(st.wide));
      assert(st.unboxed.length === 0, 'a table outside its scroll box: ' + fmtU(st.unboxed));
      assert(st.tables.every(t => t.boxed), 'unboxed after the redraw: ' + JSON.stringify(st.tables.filter(t => !t.boxed)));
    });
    await step(`${tab}: no page errors`, async () => assert(errors.length === 0, errors.join(' | ')));
    await closeCtx(ctx);
  }

  {
    const { ctx, page } = await open('rf', 1500);
    await settle(page, 2500);
    let st = await state(page);
    await step('rf, API 1.5 s late: cold load: no frame and no task is wider than the screen', async () => {
      assert(st.tables.length >= 1, 'no table drawn');
      assert(st.wide.length === 0, 'the page was wider than the screen: ' + fmt(st.wide));
      assert(st.unboxed.length === 0, 'a table outside its scroll box: ' + fmtU(st.unboxed));
    });
    await redraw(page);
    await page.waitForTimeout(2500);
    st = await state(page);
    await step('rf, API 1.5 s late: redraw: no frame and no task is wider than the screen', async () => {
      assert(st.wide.length === 0, 'the page was wider than the screen: ' + fmt(st.wide));
      assert(st.unboxed.length === 0, 'a table outside its scroll box: ' + fmtU(st.unboxed));
    });
    await closeCtx(ctx);
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
