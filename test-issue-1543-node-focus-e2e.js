/**
 * E2E #1543: a theme or admin redraw of the Nodes side pane, or of the full
 * node page, keeps the keyboard focus.
 *
 * The side pane (#nodesRight, renderDetail) and the full node page
 * (#nodeFullBody, loadFullNode) redraw on theme-refresh and
 * site-admin-changed by replacing their markup. A focused control was
 * removed, the focus fell to <body> and the next Tab started from the top
 * of the page. Each step focuses a control in the middle of the view, fires
 * the redraw, waits until the markup is new, and checks that the focus is
 * on the same control (or its replacement) and that Tab goes on to the
 * control that came after it.
 *
 *   side pane @1280x800: Copy URL, Analytics (theme-refresh), Reach
 *                        (site-admin-changed)
 *   full page @1280x800 and @375x560 (touch): Analytics in the action row;
 *                        a path link in a section the redraw keeps
 *
 * Usage:  BASE_URL=http://localhost:13581 node test-issue-1543-node-focus-e2e.js
 */
'use strict';
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const COLD_MS = 30000;

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

// In the page: a short description of an element, so a failure says what
// had the focus.
const DESCRIBE = `window.__describe1543 = (el) => {
  if (!el) return null;
  if (el === document.body) return 'body';
  const text = (el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 40);
  return el.tagName.toLowerCase() + (el.id ? '#' + el.id : '')
    + (el.getAttribute('href') ? '[href=' + el.getAttribute('href') + ']' : '') + ' "' + text + '"';
};`;

// Focus `selector` inside `root`, fire `event`, wait for the redraw of
// `marker` (an element the redraw replaces), and report the focus before,
// after, and after one Tab, with the control that followed the focused one.
async function redrawAndTab(page, { root, selector, event, marker }) {
  const before = await page.evaluate(({ root, selector, marker }) => {
    const box = document.querySelector(root);
    const el = box && box.querySelector(selector);
    if (!el) return { missing: selector };
    el.focus();
    const list = window.SlideOver.focusables(box);
    const i = list.indexOf(el);
    document.querySelector(marker).setAttribute('data-e2e-old-1543', '1');
    return {
      focused: window.__describe1543(document.activeElement),
      next: window.__describe1543(list[i + 1]),
    };
  }, { root, selector, marker });
  if (before.missing) throw new Error('no control ' + before.missing);
  await page.evaluate((ev) => window.dispatchEvent(new CustomEvent(ev)), event);
  await page.waitForFunction((m) => {
    const el = document.querySelector(m);
    return el && !el.hasAttribute('data-e2e-old-1543');
  }, marker, { timeout: 10000 });
  // Let anything the redraw schedules (a frame, a microtask) run first.
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 50))));
  const after = await page.evaluate(() => window.__describe1543(document.activeElement));
  await page.keyboard.press('Tab');
  const tabbed = await page.evaluate(() => window.__describe1543(document.activeElement));
  return { before, after, tabbed };
}

function check(r, label) {
  const info = JSON.stringify(r);
  assert(r.after === r.before.focused, `${label}: focus after the redraw should stay on the control: ${info}`);
  assert(r.tabbed === r.before.next, `${label}: Tab should go on to the next control: ${info}`);
}

async function waitColdLoad(page) {
  // Every cold load sends one theme-refresh (#1390): let it pass first, so
  // the step's own event is the only redraw in flight.
  await page.waitForFunction(() => window.__themeRefreshes >= 1, null, { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(400);
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1543 Nodes side pane / full page keep the focus against ${BASE} ===\n`);
  const errors = [];

  async function newPage(viewport, touch) {
    const ctx = await browser.newContext({ viewport, hasTouch: !!touch });
    await ctx.addInitScript(DESCRIBE);
    await ctx.addInitScript(() => {
      window.__themeRefreshes = 0;
      window.addEventListener('theme-refresh', () => { window.__themeRefreshes++; });
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(10000);
    page.on('pageerror', (e) => errors.push(String(e)));
    return { ctx, page };
  }

  // A node whose full page has a path link, for the kept-section case.
  let withPaths = null;
  try {
    const list = await (await fetch(`${BASE}/api/nodes?limit=60`)).json();
    for (const n of (list.nodes || list || [])) {
      const p = await (await fetch(`${BASE}/api/nodes/${encodeURIComponent(n.public_key)}/paths`)).json();
      if (p && p.paths && p.paths.some((x) => x.hops.some((h) => h.pubkey))) { withPaths = n.public_key; break; }
    }
  } catch (e) { console.error('  (could not look up a node with paths: ' + e.message + ')'); }

  try {
    // ── Side pane @1280x800 ────────────────────────────────────────────
    {
      const { ctx, page } = await newPage({ width: 1280, height: 800 });
      await page.goto(`${BASE}/#/nodes`, { waitUntil: 'load', timeout: COLD_MS });
      await page.waitForSelector('#nodesBody tr[data-key]', { timeout: COLD_MS });
      await waitColdLoad(page);
      await page.click('#nodesBody tr[data-key]');
      await page.waitForSelector('#nodesRight .node-detail');
      const cases = [
        ['Copy URL', '#panelCopyUrlBtn', 'theme-refresh'],
        ['Analytics', 'a[href$="/analytics"]', 'theme-refresh'],
        ['Reach', 'a[href$="/reach"]', 'site-admin-changed'],
      ];
      for (const [label, selector, event] of cases) {
        await step(`side pane@1280x800: ${event} keeps the focus on ${label} and Tab goes on`, async () => {
          check(await redrawAndTab(page, { root: '#nodesRight', selector, event, marker: '#nodesRight .node-detail' }), label);
        });
      }
      await ctx.close();
    }

    // ── Full node page @1280x800 and @375x560 ──────────────────────────
    for (const [w, h, touch] of [[1280, 800, false], [375, 560, true]]) {
      const { ctx, page } = await newPage({ width: w, height: h }, touch);
      const tag = `full page@${w}x${h}`;
      const key = withPaths || (await (await fetch(`${BASE}/api/nodes?limit=1`)).json()).nodes[0].public_key;
      await page.goto(`${BASE}/#/nodes/${encodeURIComponent(key)}`, { waitUntil: 'load', timeout: COLD_MS });
      await page.waitForSelector('#nodeFullBody .node-full-actions', { timeout: COLD_MS });
      await waitColdLoad(page);
      await step(`${tag}: theme-refresh keeps the focus on Analytics and Tab goes on`, async () => {
        check(await redrawAndTab(page, {
          root: '#nodeFullBody', selector: '.node-full-actions a[href$="/analytics"]',
          event: 'theme-refresh', marker: '#nodeFullBody .node-full-card',
        }), 'Analytics');
      });
      await step(`${tag}: site-admin-changed keeps the focus on Copy URL and Tab goes on`, async () => {
        check(await redrawAndTab(page, {
          root: '#nodeFullBody', selector: '#copyUrlBtn',
          event: 'site-admin-changed', marker: '#nodeFullBody .node-full-card',
        }), 'Copy URL');
      });
      if (withPaths) {
        await page.waitForSelector('#fullPathsContent a[href^="#/nodes/"]');
        await step(`${tag}: theme-refresh keeps the focus on a path link in the kept section`, async () => {
          check(await redrawAndTab(page, {
            root: '#nodeFullBody', selector: '#fullPathsContent a[href^="#/nodes/"]',
            event: 'theme-refresh', marker: '#nodeFullBody .node-full-card',
          }), 'path link');
        });
      } else {
        console.log(`  - ${tag}: no node with a path link in this data; kept-section case not run`);
      }
      await ctx.close();
    }

    await step('no page errors', async () => {
      assert(errors.length === 0, errors.join(' | '));
    });
  } catch (e) {
    failed++;
    console.error('  ✗ setup: ' + e.message);
  } finally {
    await browser.close();
  }
  console.log(`\n=== #1543 node focus E2E: ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
})();
