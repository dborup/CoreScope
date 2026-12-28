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
 * Review of PR #1572 and #1573, on a node with more than 10 paths, a link
 * that repeats in them and a clock-skew evidence list:
 *   F1  a repeated path link that is not the first comes back on the same
 *       occurrence, not on the first one (full page and side pane)
 *   F2  the clock-skew "Evidence" summary keeps the focus through the
 *       section's refill (full page and side pane)
 *   #1573  Enter on "Show all N paths" leaves the focus in the section, on
 *       the first newly shown control; the side pane's error line shows
 *       e.message as text
 * Each check compares the control's place in tab order, not only its text,
 * since repeated links look the same.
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
// `marker` (an element the redraw replaces) and, with `refill`, for the late
// refill of a kept section (an element the refill replaces). Report the
// focus before, after, and after one Tab, with the control that followed the
// focused one, and the focus's place in the view's tab order.
async function redrawAndTab(page, { root, selector, event, marker, refill }) {
  const before = await page.evaluate(({ root, selector, marker, refill }) => {
    const box = document.querySelector(root);
    const el = box && box.querySelector(selector);
    if (!el) return { missing: selector };
    el.focus();
    const list = window.SlideOver.focusables(box);
    const i = list.indexOf(el);
    document.querySelector(marker).setAttribute('data-e2e-old-1543', '1');
    if (refill) document.querySelector(refill).setAttribute('data-e2e-old-1543', '1');
    return {
      focused: window.__describe1543(document.activeElement),
      index: i,
      next: window.__describe1543(list[i + 1]),
    };
  }, { root, selector, marker, refill });
  if (before.missing) throw new Error('no control ' + before.missing);
  await page.evaluate((ev) => window.dispatchEvent(new CustomEvent(ev)), event);
  for (const m of [marker, refill].filter(Boolean)) {
    await page.waitForFunction((m) => {
      const el = document.querySelector(m);
      return el && !el.hasAttribute('data-e2e-old-1543');
    }, m, { timeout: 10000 });
  }
  // Let anything the redraw schedules (a frame, a microtask) run first.
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 50))));
  const after = await page.evaluate((root) => {
    const box = document.querySelector(root);
    return { after: window.__describe1543(document.activeElement),
      afterIndex: window.SlideOver.focusables(box).indexOf(document.activeElement) };
  }, root);
  await page.keyboard.press('Tab');
  const tabbed = await page.evaluate(() => window.__describe1543(document.activeElement));
  return { before, after: after.after, afterIndex: after.afterIndex, tabbed };
}

function check(r, label) {
  const info = JSON.stringify(r);
  assert(r.after === r.before.focused, `${label}: focus after the redraw should stay on the control: ${info}`);
  assert(r.afterIndex === r.before.index, `${label}: focus should be on the same place in tab order: ${info}`);
  // The last control of the view (the clock-skew summary) has no next one
  // inside it: Tab leaves the view, which the redraw does not change.
  if (r.before.next !== null) {
    assert(r.tabbed === r.before.next, `${label}: Tab should go on to the next control: ${info}`);
  }
}

// Mark the 2nd occurrence of a link that repeats (same text and href) at
// least 3 times in `content`, so a step focuses a repeated link that is
// neither the first nor the last: a hand-off to the first or to the last
// same link fails it (#1589, review N1 of PR #1572).
async function markRepeatedLink(page, content) {
  return page.evaluate((content) => {
    const links = [...document.querySelectorAll(content + ' a[href]')];
    const key = (a) => a.textContent + '|' + a.getAttribute('href');
    const count = {};
    links.forEach((a) => { count[key(a)] = (count[key(a)] || 0) + 1; });
    const first = links.find((a) => count[key(a)] >= 3);
    if (!first) return null;
    const target = links.filter((a) => key(a) === key(first))[1];
    document.querySelectorAll('[data-e2e-pick-1543]').forEach((x) => x.removeAttribute('data-e2e-pick-1543'));
    target.setAttribute('data-e2e-pick-1543', '1');
    return { occurrences: count[key(target)], text: target.textContent };
  }, content);
}

// Focus "Show all N paths" in `root`, press Enter, and report where the
// focus went: its place in tab order (the button's old place is the first
// newly shown control) and the path row it is in.
async function showAllAndCheck(page, { root, button, content }) {
  const before = await page.evaluate(({ root, button }) => {
    const box = document.querySelector(root);
    const btn = box.querySelector(button);
    if (!btn) return null;
    btn.focus();
    return { index: window.SlideOver.focusables(box).indexOf(btn), text: btn.textContent };
  }, { root, button });
  if (!before) throw new Error('no ' + button);
  await page.keyboard.press('Enter');
  await page.waitForFunction((b) => !document.querySelector(b), button, { timeout: 5000 });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 50))));
  const after = await page.evaluate(({ root, content }) => {
    const box = document.querySelector(root);
    const a = document.activeElement;
    const rows = [...document.querySelector(content).children];
    const row = rows.findIndex((r) => r.contains(a));
    return { focused: window.__describe1543(a), index: window.SlideOver.focusables(box).indexOf(a), row, rows: rows.length };
  }, { root, content });
  const info = JSON.stringify({ before, after });
  assert(after.row === 10, `focus should be in the 11th path row, the first newly shown: ${info}`);
  assert(after.index === before.index, `focus should take the button's place in tab order: ${info}`);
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

  // A node with more than 10 paths (a "Show all" button), a hop link that
  // repeats 3+ times among the first 10, and a clock-skew evidence list, for the
  // review's F1/F2 and #1573 steps.
  let rich = null;
  try {
    const list = await (await fetch(`${BASE}/api/nodes?limit=200`)).json();
    for (const n of (list.nodes || list || [])) {
      const k = encodeURIComponent(n.public_key);
      const p = await (await fetch(`${BASE}/api/nodes/${k}/paths`)).json();
      if (!p || !p.paths || p.paths.length <= 10) continue;
      const seen = {};
      const repeats = p.paths.slice(0, 10).some((x) => x.hops.some((h) => h.pubkey && (seen[h.pubkey] = (seen[h.pubkey] || 0) + 1) >= 3));
      if (!repeats) continue;
      const cs = await (await fetch(`${BASE}/api/nodes/${k}/clock-skew`)).json();
      if (cs && cs.severity && cs.recentHashEvidence && cs.recentHashEvidence.length) { rich = n.public_key; break; }
    }
  } catch (e) { console.error('  (could not look up a node with repeated path links and skew evidence: ' + e.message + ')'); }
  if (!rich) console.log('  - no node with >10 paths, a path link repeated 3+ times and skew evidence; F1/F2/#1573 steps not run');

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

    // ── Side pane @1280x800, review F1/F2 and #1573 ────────────────────
    if (rich) {
      const { ctx, page } = await newPage({ width: 1280, height: 800 });
      await page.goto(`${BASE}/#/nodes?node=${encodeURIComponent(rich)}`, { waitUntil: 'load', timeout: COLD_MS });
      await page.waitForSelector('#nodesRight #showAllPaths', { timeout: COLD_MS });
      await page.waitForSelector('#nodesRight #node-clock-skew summary', { timeout: COLD_MS });
      await waitColdLoad(page);
      await step('side pane@1280x800: theme-refresh keeps the focus on a repeated path link that is not the first (F1)', async () => {
        const picked = await markRepeatedLink(page, '#pathsContent');
        assert(picked, 'no repeated link in the side pane paths');
        check(await redrawAndTab(page, {
          root: '#nodesRight', selector: '[data-e2e-pick-1543]', event: 'theme-refresh',
          marker: '#nodesRight .node-detail-name', refill: '#pathsContent > *',
        }), `repeated path link "${picked.text}" (${picked.occurrences}x)`);
      });
      await step('side pane@1280x800: theme-refresh keeps the focus on the clock-skew Evidence summary (F2)', async () => {
        check(await redrawAndTab(page, {
          root: '#nodesRight', selector: '#node-clock-skew summary', event: 'theme-refresh',
          marker: '#nodesRight .node-detail-name', refill: '#node-clock-skew > *',
        }), 'clock-skew summary');
      });
      await step('side pane@1280x800: Enter on "Show all N paths" keeps the focus in the section (#1573)', async () => {
        await showAllAndCheck(page, { root: '#nodesRight', button: '#showAllPaths', content: '#pathsContent' });
      });
      await step('side pane@1280x800: a failed paths refill leaves the focus on the pane, focusable only until it moves on (F4)', async () => {
        const r = await page.evaluate(async () => {
          const real = window.api;
          window.api = (path, opts) => (/\/paths$/.test(path) ? Promise.reject(new Error('paths down')) : real(path, opts));
          const box = document.querySelector('#nodesRight');
          const head = () => box.querySelector('#pathsSection h4').textContent;
          const headBefore = head();
          box.querySelector('#pathsContent a[href^="#/nodes/"]').focus();
          window.dispatchEvent(new CustomEvent('theme-refresh'));
          const t0 = performance.now();
          while (!/Failed to load paths/.test(box.querySelector('#pathsContent').textContent) && performance.now() - t0 < 5000) {
            await new Promise((res) => setTimeout(res, 25));
          }
          window.api = real;
          const onPane = document.activeElement === box;
          const during = box.getAttribute('tabindex');
          box.querySelector('#panelCopyUrlBtn').focus();
          return { onPane, during, after: box.getAttribute('tabindex'), focused: window.__describe1543(document.activeElement), headBefore, headAfter: head() };
        });
        const info = JSON.stringify(r);
        // #1589, review N4a: the kept section must not go on showing the
        // counts of the answer it had before.
        assert(/\(\d+ unique paths?,/.test(r.headBefore), 'the heading should have shown counts before the refill: ' + info);
        assert(r.headAfter === 'Paths Through This Node', 'a failed refill should reset the heading\'s counts: ' + info);
        assert(r.onPane && r.during === '-1', 'the focus should fall back to the pane, not to body: ' + info);
        assert(r.after === null, 'the pane must lose tabindex once the focus moves on: ' + info);
      });
      await step('side pane@1280x800: a kept clock-skew section that a refill hides hands the focus on, not to body (N4b)', async () => {
        await page.waitForSelector('#nodesRight #node-clock-skew summary');
        const r = await page.evaluate(async () => {
          const real = window.api;
          window.api = (path, opts) => (/\/clock-skew(\?|$)/.test(path) ? Promise.resolve({}) : real(path, opts));
          const box = document.querySelector('#nodesRight');
          const skew = () => box.querySelector('#node-clock-skew');
          const summary = skew().querySelector('summary');
          summary.focus();
          const before = window.__describe1543(document.activeElement);
          window.dispatchEvent(new CustomEvent('theme-refresh'));
          const t0 = performance.now();
          while (skew().style.display !== 'none' && performance.now() - t0 < 5000) {
            await new Promise((res) => setTimeout(res, 25));
          }
          await new Promise((res) => requestAnimationFrame(() => setTimeout(res, 50)));
          window.api = real;
          const a = document.activeElement;
          return { before, hidden: skew().style.display === 'none', focused: window.__describe1543(a), inPane: a === box || box.contains(a) };
        });
        const info = JSON.stringify(r);
        assert(r.hidden, 'the answer without severity should hide the section: ' + info);
        assert(r.focused !== 'body' && r.inPane, 'the focus should stay in the pane, not fall to body: ' + info);
      });
      await step('side pane@1280x800: the error line shows e.message as text (#1573)', async () => {
        const other = await page.evaluate(() => {
          const row = [...document.querySelectorAll('#nodesBody tr[data-key]')].find((r) => !r.classList.contains('selected'));
          return row && row.getAttribute('data-key');
        });
        assert(other, 'no second row to select');
        await page.evaluate((other) => {
          const real = window.api;
          window.api = (path, opts) => (path.indexOf('/nodes/' + encodeURIComponent(other)) === 0
            ? Promise.reject(new Error('<img id="xss1573" src="data:,">boom'))
            : real(path, opts));
          document.querySelector('#nodesBody tr[data-key="' + CSS.escape(other) + '"]').click();
        }, other);
        await page.waitForFunction(() => /Error:/.test((document.querySelector('#nodesRight') || {}).textContent || ''), null, { timeout: 5000 });
        const r = await page.evaluate(() => ({
          img: !!document.querySelector('#nodesRight #xss1573'),
          text: document.querySelector('#nodesRight').textContent.trim(),
        }));
        assert(!r.img, 'e.message must not become markup: ' + JSON.stringify(r));
        assert(r.text.indexOf('<img id="xss1573"') >= 0, 'the message must show as text: ' + JSON.stringify(r));
      });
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
      if (rich) {
        await page.goto(`${BASE}/#/nodes/${encodeURIComponent(rich)}`, { waitUntil: 'load', timeout: COLD_MS });
        await page.waitForSelector('#nodeFullBody #showAllFullPaths', { timeout: COLD_MS });
        await page.waitForSelector('#nodeFullBody #node-clock-skew summary', { timeout: COLD_MS });
        await page.waitForTimeout(300);
        await step(`${tag}: theme-refresh keeps the focus on a repeated path link that is not the first (F1)`, async () => {
          const picked = await markRepeatedLink(page, '#fullPathsContent');
          assert(picked, 'no repeated link in the full page paths');
          check(await redrawAndTab(page, {
            root: '#nodeFullBody', selector: '[data-e2e-pick-1543]', event: 'theme-refresh',
            marker: '#nodeFullBody .node-full-card', refill: '#fullPathsContent > *',
          }), `repeated path link "${picked.text}" (${picked.occurrences}x)`);
        });
        await step(`${tag}: theme-refresh keeps the focus on the clock-skew Evidence summary (F2)`, async () => {
          check(await redrawAndTab(page, {
            root: '#nodeFullBody', selector: '#node-clock-skew summary', event: 'theme-refresh',
            marker: '#nodeFullBody .node-full-card', refill: '#node-clock-skew > *',
          }), 'clock-skew summary');
        });
        await step(`${tag}: Enter on "Show all N paths" keeps the focus in the section (#1573)`, async () => {
          await showAllAndCheck(page, { root: '#nodeFullBody', button: '#showAllFullPaths', content: '#fullPathsContent' });
        });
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
