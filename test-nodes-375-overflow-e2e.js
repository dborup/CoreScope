/**
 * E2E: the Nodes toolbar must fit a phone. At 375x560 and 360x640 no element
 * of the Nodes page (role tabs, status/geo filters, "Last heard" select,
 * search, export) extends past the viewport width, the page has no
 * horizontal scroll, and nothing of the page's content sits under the bottom
 * nav. Light and dark, touch. 1280x800 is a guard: the toolbar keeps one row
 * of tabs that fits, nothing is clipped.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-nodes-375-overflow-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
const BASE = process.env.BASE_URL || 'http://localhost:3000';

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (err) { failed++; console.log('  ❌ ' + name + ': ' + err.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

async function measure(page) {
  return page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const out = [];
    const root = document.querySelector('.nodes-page');
    const tabs = document.getElementById('nodeTabs');
    // Elements of the toolbar: everything in the top bar and the tabs bar,
    // except children of a deliberately scrolling strip (their own box is
    // what must fit, not their scrolled content).
    const sel = '.nodes-topbar, .nodes-topbar *, .nodes-tabs-bar, .nodes-tabs-bar > *, #nodeStatusFilter, #nodeGeoFilter, #nodeLastHeard, .node-tab';
    root.querySelectorAll(sel).forEach((e) => {
      if (tabs && tabs !== e && tabs.contains(e) && tabs.scrollWidth > tabs.clientWidth) return;
      const cs = getComputedStyle(e);
      if (cs.display === 'none' || cs.visibility === 'hidden') return;
      const r = e.getBoundingClientRect();
      if (r.width === 0) return;
      if (r.right > vw + 0.5 || r.left < -0.5) out.push((e.id || e.className || e.tagName) + ' [' + Math.round(r.left) + ',' + Math.round(r.right) + ']');
    });
    const nav = document.querySelector('.bottom-nav');
    const navTop = nav && getComputedStyle(nav).display !== 'none' ? nav.getBoundingClientRect().top : null;
    const st = document.getElementById('nodeTabs');
    return {
      vw, offenders: out,
      docScroll: document.documentElement.scrollWidth - vw,
      bodyScroll: document.body.scrollWidth - vw,
      tabsClient: st.clientWidth, tabsScroll: st.scrollWidth,
      navTop, appBottom: document.getElementById('app').getBoundingClientRect().bottom,
      pageBottom: root.getBoundingClientRect().bottom,
    };
  });
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  const sizes = [[375, 560], [360, 640]];
  for (const theme of ['light', 'dark']) {
    for (const [w, h] of sizes) {
      const ctx = await browser.newContext({ viewport: { width: w, height: h }, hasTouch: true, isMobile: true, colorScheme: theme });
      const page = await ctx.newPage();
      await page.addInitScript((t) => { try { localStorage.setItem('meshcore-theme', t); localStorage.setItem('meshcore-gesture-hints-dismissed', '1'); } catch (e) {} }, theme);
      await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#nodeTabs .node-tab', { timeout: 15000 });
      await page.waitForTimeout(600);
      await test(`${w}x${h} ${theme}: no toolbar element past the viewport, no horizontal scroll`, async () => {
        const m = await measure(page);
        assert(m.offenders.length === 0, 'past viewport (' + m.vw + '): ' + m.offenders.join('; '));
        assert(m.docScroll <= 0 && m.bodyScroll <= 0, 'horizontal scroll doc=' + m.docScroll + ' body=' + m.bodyScroll);
      });
      await test(`${w}x${h} ${theme}: the page does not run under the bottom nav`, async () => {
        const m = await measure(page);
        if (m.navTop == null) return;
        assert(m.pageBottom <= m.navTop + 0.5, 'page bottom ' + m.pageBottom + ' > nav top ' + m.navTop);
      });
      await test(`${w}x${h} ${theme}: every role tab can be reached and tapped`, async () => {
        const keys = await page.$$eval('#nodeTabs .node-tab', (b) => b.map((x) => x.dataset.tab));
        for (const k of keys) {
          const b = page.locator('#nodeTabs .node-tab[data-tab="' + k + '"]');
          await b.scrollIntoViewIfNeeded();
          await b.tap();
          const act = await page.$eval('#nodeTabs .node-tab.active', (x) => x.dataset.tab);
          assert(act === k, 'tap on ' + k + ' activated ' + act);
        }
      });
      await ctx.close();
    }
  }
  // Desktop guard: all tabs visible, none clipped, one row.
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#nodeTabs .node-tab', { timeout: 15000 });
  await page.waitForTimeout(600);
  await test('1280x800: tabs fit in one row, nothing past the viewport', async () => {
    const m = await measure(page);
    assert(m.offenders.length === 0 && m.docScroll <= 0, JSON.stringify(m));
    assert(m.tabsScroll <= m.tabsClient, 'tab strip scrolls on desktop: ' + m.tabsScroll + ' > ' + m.tabsClient);
    const tops = await page.$$eval('#nodeTabs .node-tab', (b) => [...new Set(b.map((x) => Math.round(x.getBoundingClientRect().top)))]);
    assert(tops.length === 1, 'tabs on ' + tops.length + ' rows');
  });
  await ctx.close();
  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
