#!/usr/bin/env node
/* #911 flake (Home > More > Nodes opened #/observers): the More sheet must be
 * complete the moment it is first shown, so no item moves under a finger.
 *
 * The sheet is built lazily on the first More tap. mobile-page-actions.js
 * used to add its mirrors (Favorites, Search, Customize) 50 ms later; the
 * bottom-anchored sheet then grew one row upward and every route moved
 * ~54 px, so a tap that landed after the box read hit the row above.
 *
 * Per case (cold page, real taps, 375x560 and 360x640, light and dark):
 *  1. A MutationObserver records the sheet when it first turns visible
 *     (the microtask right after the More tap's click handler, before any
 *     timer can run): the [data-mpa-mirror] items already exist and the box
 *     of Nodes is read there.
 *  2. 300 ms later the box of Nodes is read again: it must be equal.
 *  3. A tap at the first box's middle opens #/nodes. */
'use strict';
const assert = require('assert');
const { chromium } = require('playwright');
const BASE = process.env.BASE_URL || 'http://localhost:3000';

const VIEWPORTS = [{ width: 375, height: 560 }, { width: 360, height: 640 }];
const THEMES = ['light', 'dark'];

async function runCase(browser, vp, theme) {
  const label = vp.width + 'x' + vp.height + ' ' + theme;
  const ctx = await browser.newContext({ viewport: vp, hasTouch: true, isMobile: true });
  // Cold: only the theme is set, nothing else is pre-seeded.
  await ctx.addInitScript((t) => {
    try { localStorage.setItem('meshcore-theme', t); } catch (e) {}
    // Record the sheet's first visible state. A MutationObserver callback runs
    // at the microtask checkpoint right after the click handler that shows the
    // sheet, before any setTimeout, so this is what the first frame shows.
    document.addEventListener('DOMContentLoaded', () => {
      const box = (el) => { const r = el.getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; };
      const mo = new MutationObserver(() => {
        const sheet = document.querySelector('[data-bottom-nav-sheet]');
        if (!sheet || sheet.hidden || window.__t911First) return;
        const nodes = sheet.querySelector('[data-bottom-nav-more-route="nodes"]');
        window.__t911First = {
          mirrors: sheet.querySelectorAll('[data-mpa-mirror]').length,
          nodes: nodes ? box(nodes) : null,
        };
        mo.disconnect();
      });
      mo.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden'] });
    });
  }, theme);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  try {
    await page.goto(BASE + '/#/', { waitUntil: 'networkidle' });
    assert.strictEqual(await page.evaluate(() => document.documentElement.getAttribute('data-theme')), theme, label + ': theme applied');
    await page.locator('[data-bottom-nav-tab="more"]').tap();
    await page.waitForSelector('[data-bottom-nav-more-route="nodes"]', { state: 'visible' });
    const first = await page.evaluate(() => window.__t911First || null);
    assert.ok(first && first.nodes, label + ': the sheet was observed when first shown, with Nodes in it — got ' + JSON.stringify(first));
    assert.ok(first.mirrors > 0, label + ': [data-mpa-mirror] items exist when the sheet is first shown — got ' + first.mirrors);

    await page.waitForTimeout(300);
    const later = await page.evaluate(() => {
      const sheet = document.querySelector('[data-bottom-nav-sheet]');
      const r = sheet.querySelector('[data-bottom-nav-more-route="nodes"]').getBoundingClientRect();
      return { mirrors: sheet.querySelectorAll('[data-mpa-mirror]').length, nodes: [r.left, r.top, r.width, r.height] };
    });
    assert.deepStrictEqual(later.nodes, first.nodes, label + ': the box of Nodes did not move after the sheet was shown');
    assert.strictEqual(later.mirrors, first.mirrors, label + ': no mirrors were added after the sheet was shown');

    const [x, y, w, h] = first.nodes;
    // Fail clearly, not as a wrong route, if something (a gesture hint) covers the point.
    const hit = await page.evaluate(([px, py]) => {
      const el = document.elementFromPoint(px, py);
      const item = el && el.closest('[data-bottom-nav-more-route]');
      return item ? item.getAttribute('data-bottom-nav-more-route') : (el ? el.tagName + '.' + el.className : null);
    }, [x + w / 2, y + h / 2]);
    assert.strictEqual(hit, 'nodes', label + ': the middle of the first Nodes box hits Nodes before the tap');
    await page.touchscreen.tap(x + w / 2, y + h / 2);
    await page.waitForFunction(() => /^#\/nodes\b/.test(location.hash), null, { timeout: 5000 })
      .catch(async () => { throw new Error(label + ': the tap on Nodes opened ' + await page.evaluate(() => location.hash) + ', not #/nodes'); });
    assert.deepStrictEqual(errors, [], label + ': no page errors');
    console.log('  ✓ ' + label + ': sheet complete when shown (' + first.mirrors + ' mirrors), Nodes still, tap opens #/nodes');
  } finally {
    await ctx.close();
  }
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
  let failed = 0;
  try {
    for (const vp of VIEWPORTS) {
      for (const theme of THEMES) {
        try { await runCase(browser, vp, theme); } catch (e) { failed++; console.error('  ✗ ' + e.message); }
      }
    }
  } finally {
    await browser.close();
  }
  if (failed) { console.error(failed + ' case(s) failed'); process.exit(1); }
  console.log('All #911 More-sheet cases passed');
})().catch(e => { console.error(e); process.exit(1); });
