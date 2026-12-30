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
 * redraw with the analytics API answering 1.5 s late. The pass is not vacuous
 * when the tab drew an .analytics-table, every table is inside its box at the
 * end, and RF's table is wider than the phone (the page would scroll without
 * its box).
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-issue-1989-analytics-first-paint-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
const { waitForAnalytics } = require('./tests/e2e-api-ready');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const W = 375, H = 560;
const TABS = ['rf', 'topology', 'channels', 'hashsizes', 'collisions', 'subpaths', 'nodes', 'scopes', 'advert-intervals'];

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
  window.__draws = 0;
  const t0 = performance.now();
  const check = (src) => {
    const el = document.getElementById('analyticsContent');
    if (!el || !document.documentElement) return;
    const over = document.documentElement.scrollWidth - width;
    if (over > 0) window.__wide.push({ src, at: Math.round(performance.now() - t0), over });
  };
  const loop = () => { check('frame'); requestAnimationFrame(loop); };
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
    wide: window.__wide, draws: window.__draws,
    tables: Array.from(document.querySelectorAll('#analyticsContent .analytics-table')).map(t => ({
      id: t.id, boxed: !!(t.parentElement && t.parentElement.classList.contains('analytics-table-scroll')), w: t.offsetWidth,
    })),
  }));
  const fmt = (w) => w.slice(0, 4).map(x => `${x.src}@${x.at}ms +${x.over}px`).join(', ') + (w.length > 4 ? ` (+${w.length - 4} more)` : '');

  async function redraw(page) {
    await page.evaluate(() => { window.__wide.length = 0; });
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
    await step(`${tab}: every .analytics-table is in its scroll box`, async () => {
      const bare = st.tables.filter(t => !t.boxed);
      assert(bare.length === 0, 'unboxed: ' + JSON.stringify(bare));
    });
    await redraw(page);
    st = await state(page);
    await step(`${tab}: a redraw (time window changed): no frame and no task is wider than the screen`, async () => {
      assert(st.wide.length === 0, 'the page was wider than the screen: ' + fmt(st.wide));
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
    });
    await redraw(page);
    await page.waitForTimeout(2500);
    st = await state(page);
    await step('rf, API 1.5 s late: redraw: no frame and no task is wider than the screen', async () => {
      assert(st.wide.length === 0, 'the page was wider than the screen: ' + fmt(st.wide));
    });
    await closeCtx(ctx);
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
