#!/usr/bin/env node
/* #740 M1: the node's postnummer and kommune ("Place") on the side pane
 * and the node page.
 *
 * The CI fixture has no node in Denmark, so:
 *   0. with the real server answer, a fixture node has no Place row on the
 *      page or in the side pane (and the API sends no place for it);
 * then GET /api/nodes/{pk} is answered in the browser: the real answer for
 * a positioned fixture node with node.place added. At 1280x800 (mouse) and
 * 375x560 (touch), light and dark:
 *   1. 1280x800: the side pane (#/nodes?node=) shows
 *      "8600 Silkeborg · Silkeborg Kommune"; a real click on the postnummer
 *      sets #/nodes?postnr=8600 and the DAGI picker to postnummer 8600;
 *   2. both sizes: the node page (#/nodes/{pk}) shows the row; a real tap
 *      (or click) on the postnummer does the same;
 *   3. both sizes: with the longest real names (2665 Vallensbæk Strand,
 *      Ringkøbing-Skjern Kommune) the row wraps inside the page: no
 *      sideways scroll, the value inside the viewport;
 *   4. the theme is the one asked for, and the link is visible on it and
 *      has the theme's link colour (--link-color, so the customizer
 *      reaches it), on the pane and the page.
 * Screenshots go to $E2E_SHOTS when set. Nothing is written to the server.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-740-node-place-e2e.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13581';

// The link's colour and --link-color as the browser resolves them, through
// a probe element under the link's own parent (so a scoped override would
// count as well).
async function linkColours(page, sel) {
  return page.evaluate((s) => {
    const a = document.querySelector(s);
    const probe = document.createElement('span');
    probe.style.color = 'var(--link-color)';
    a.parentElement.appendChild(probe);
    const want = getComputedStyle(probe).color;
    probe.remove();
    return { got: getComputedStyle(a).color, want };
  }, sel);
}
const SHOTS = process.env.E2E_SHOTS || '';
const SILKEBORG = { postnummer: { code: '8600', name: 'Silkeborg' }, kommune: { code: '0740', name: 'Silkeborg' } };
const LONGEST = { postnummer: { code: '2665', name: 'Vallensbæk Strand' }, kommune: { code: '0760', name: 'Ringkøbing-Skjern' } };

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const VIEWPORTS = [
  { name: '1280x800', opts: { viewport: { width: 1280, height: 800 } }, touch: false },
  { name: '375x560 touch', opts: { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }, touch: true },
];

async function shot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, name + '.png') });
}

// Waits until the element sel matches has stayed the same, attached
// element for 600 ms: the pane and the page render again once after the
// first draw (the boot theme refresh), which replaces the row.
async function settled(page, sel) {
  await page.waitForFunction((s) => {
    const el = document.querySelector(s);
    if (!el) return false;
    if (!el.__settle740) { el.__settle740 = performance.now(); return false; }
    return performance.now() - el.__settle740 >= 600;
  }, sel, { polling: 100, timeout: 15000 });
}

// A real click (mouse) or finger tap (touch) on the middle of the link.
// The link is inline text in a table row, so it is not held to the 44 px
// height a button is.
async function press(page, sel, touch) {
  if (touch) {
    await tapWhenSettled(page, sel, { minHeight: 10 });
    return;
  }
  // Measured and clicked at once; a row swapped in between is measured
  // again.
  for (let i = 0; ; i++) {
    await settled(page, sel);
    const b = await page.evaluate((s) => {
      const el = document.querySelector(s);
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, hit: el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)) };
    }, sel);
    if (b.hit) { await page.mouse.click(b.x, b.y); return; }
    assert(i < 5, sel + ' is covered at its middle');
  }
}

async function expectFilterSet(page) {
  await page.waitForFunction(() => /^#\/nodes\?postnr=8600$/.test(location.hash), null, { timeout: 10000 });
  await page.waitForFunction(() => {
    const s = window.DagiFilter && window.DagiFilter.getSelected();
    return s && s.param === 'postnr' && s.code === '8600';
  }, null, { timeout: 10000 });
  await page.waitForSelector('#nodesDagiFilter', { state: 'visible', timeout: 10000 });
}

async function noSideways(page, sel) {
  const r = await page.evaluate((s) => {
    const el = document.querySelector(s);
    const b = el.getBoundingClientRect();
    return { sw: document.documentElement.scrollWidth, iw: innerWidth, left: b.left, right: b.right };
  }, sel);
  assert(r.sw <= r.iw, 'the page scrolls sideways: scrollWidth ' + r.sw + ' > ' + r.iw);
  assert(r.left >= 0 && r.right <= r.iw + 0.5, sel + ' box ' + r.left + '..' + r.right + ' outside ' + r.iw);
}

(async () => {
  let browser;
  try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  } catch (e) {
    if (process.env.CHROMIUM_REQUIRE === '1') { console.error('Chromium unavailable: ' + e.message); process.exit(1); }
    console.log('SKIP: Chromium unavailable: ' + e.message); process.exit(0);
  }
  console.log('\n=== #740 M1 node place against ' + BASE + ' ===\n');
  const nodes = (await (await fetch(BASE + '/api/nodes?limit=500')).json()).nodes || [];
  const PK = (nodes.find((n) => n.role === 'repeater' && n.lat && n.lon) || {}).public_key;
  assert(PK, 'the fixture needs a positioned repeater');
  const detailRe = new RegExp('/api/nodes/' + PK + '(\\?.*)?$');

  await step('real server: a fixture node (none is in Denmark) has no place and no Place row', async () => {
    const d = await (await fetch(BASE + '/api/nodes/' + PK)).json();
    assert(d.node && !('place' in d.node), 'the API sent place ' + JSON.stringify(d.node && d.node.place));
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    await page.goto(BASE + '/#/nodes/' + PK, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#nodeFullBody table', { timeout: 15000 });
    assert(await page.locator('#row-node-place').count() === 0, 'a Place row without a place');
    // #1493 review (J2): the side pane leaves its Place row out too.
    await page.goto(BASE + '/#/nodes?node=' + PK, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#nodesRight .detail-meta', { timeout: 15000 });
    assert(await page.locator('#pane-node-place').count() === 0, 'a pane Place value without a place');
    const dts = await page.locator('#nodesRight .detail-meta dt').allInnerTexts();
    assert(dts.length > 0 && !dts.some((t) => t.trim() === 'Place'), 'pane rows ' + JSON.stringify(dts));
    await ctx.close();
  });

  for (const theme of ['light', 'dark']) {
    for (const vp of VIEWPORTS) {
      const label = vp.name + ' ' + theme;
      const ctx = await browser.newContext(vp.opts);
      await ctx.addInitScript((t) => { try { localStorage.setItem('meshcore-theme', t); localStorage.removeItem('meshcore-dagi-filter'); } catch (_) {} }, theme);
      let place = SILKEBORG;
      await ctx.route((url) => detailRe.test(url.pathname + url.search), async (route) => {
        const res = await route.fetch();
        const body = await res.json();
        body.node = Object.assign({}, body.node, { place });
        await route.fulfill({ response: res, body: JSON.stringify(body), headers: Object.assign({}, res.headers(), { 'content-type': 'application/json' }) });
      });
      const page = await ctx.newPage();
      page.setDefaultTimeout(15000);
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e)));

      if (!vp.touch) {
        await step(label + ': side pane shows the place; a click sets the postnr filter', async () => {
          await page.goto(BASE + '/#/nodes?node=' + PK, { waitUntil: 'domcontentloaded' });
          await page.waitForSelector('#pane-node-place a.node-place-postnr');
          const text = (await page.locator('#pane-node-place').innerText()).trim();
          assert(text === '8600 Silkeborg · Silkeborg Kommune', 'pane text ' + JSON.stringify(text));
          const lc = await linkColours(page, '#pane-node-place a.node-place-postnr');
          assert(lc.got === lc.want, 'pane link colour ' + lc.got + ', want --link-color ' + lc.want);
          await settled(page, '#pane-node-place');
          await page.evaluate(() => document.querySelector('#pane-node-place').scrollIntoView({ block: 'center' }));
          await shot(page, '740-pane-' + vp.name.replace(/ .*/, '') + '-' + theme);
          await press(page, '#pane-node-place a.node-place-postnr', false);
          await expectFilterSet(page);
        });
      }

      await step(label + ': node page shows the place; a ' + (vp.touch ? 'tap' : 'click') + ' sets the postnr filter', async () => {
        await page.goto(BASE + '/#/nodes/' + PK, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#row-node-place a.node-place-postnr');
        const text = (await page.locator('#row-node-place td').nth(1).innerText()).trim();
        assert(text === '8600 Silkeborg · Silkeborg Kommune', 'row text ' + JSON.stringify(text));
        assert(await page.evaluate(() => document.documentElement.dataset.theme) === theme, 'theme not ' + theme);
        const c = await page.evaluate(() => {
          const a = document.querySelector('#row-node-place a.node-place-postnr');
          let el = a, bg = 'rgba(0, 0, 0, 0)';
          while (el && (bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent')) { bg = getComputedStyle(el).backgroundColor; el = el.parentElement; }
          return { fg: getComputedStyle(a).color, bg };
        });
        assert(c.fg !== c.bg, 'link colour ' + c.fg + ' on background ' + c.bg);
        const lc = await linkColours(page, '#row-node-place a.node-place-postnr');
        assert(lc.got === lc.want, 'page link colour ' + lc.got + ', want --link-color ' + lc.want);
        await settled(page, '#row-node-place');
        await page.evaluate(() => document.querySelector('#row-node-place').scrollIntoView({ block: 'center' }));
        await shot(page, '740-page-' + vp.name.replace(/ .*/, '') + '-' + theme);
        await press(page, '#row-node-place a.node-place-postnr', vp.touch);
        await expectFilterSet(page);
      });

      await step(label + ': the longest real names wrap inside the page', async () => {
        // A fresh page: a hash-only goto keeps the app's cached detail.
        place = LONGEST;
        const p2 = await ctx.newPage();
        p2.on('pageerror', (e) => errors.push(String(e)));
        await p2.goto(BASE + '/#/nodes/' + PK, { waitUntil: 'domcontentloaded' });
        await p2.waitForFunction(() => {
          const el = document.querySelector('#row-node-place');
          return el && /Vallensbæk Strand/.test(el.textContent);
        }, null, { timeout: 15000 });
        const text = (await p2.locator('#row-node-place td').nth(1).innerText()).replace(/\s+/g, ' ').trim();
        assert(text === '2665 Vallensbæk Strand · Ringkøbing-Skjern Kommune', 'row text ' + JSON.stringify(text));
        await noSideways(p2, '#row-node-place td:nth-child(2)');
        if (vp.touch) {
          await settled(p2, '#row-node-place');
          await p2.evaluate(() => document.querySelector('#row-node-place').scrollIntoView({ block: 'center' }));
          await shot(p2, '740-page-longest-' + vp.name.replace(/ .*/, '') + '-' + theme);
        }
        await p2.close();
      });

      await step(label + ': no uncaught page error', async () => { assert(!errors.length, errors.join(' | ')); });
      await ctx.close();
    }
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
