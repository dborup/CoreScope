#!/usr/bin/env node
/* Issue #1594 — the two icons that were missing from the Phosphor sprite
 * must draw something in a real browser, on the two surfaces that use them:
 *
 *   (a) /analytics?tab=my-repeaters: with a region filter active and a
 *       starred repeater the scoped fetch does not return, the notice
 *       "N favorite(s) not shown with the active region/area filter" shows
 *       the `ph-funnel` icon.
 *   (b) /packets: the GRP_DATA detail preview (getDetailPreview, the real
 *       function via window._packetsTestAPI) shows the `ph-database` icon.
 *       The e2e fixture has no GRP_DATA packet, so the preview HTML is put
 *       into a cell of a real packets row (the time window is pinned, so
 *       the table has rows however late in its shard the suite runs).
 *
 * "Draws something" = the <use> element's getBBox() has a non-zero size.
 * A <use> whose #id is missing from the sprite has a 0x0 box (the bug),
 * while the <svg class="ph-icon"> around it still takes 1em of space.
 *
 * Runs at 1280x800 (mouse) and 375x560 (touch), in light and dark theme.
 * CI gating: CHROMIUM_REQUIRE=1 makes a Chromium-launch failure a HARD FAIL.
 */
'use strict';

const { chromium } = require('playwright');
const { pinPacketsTimeWindow } = require('./tests/e2e-packets-window');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const FAKE_PK = 'ff'.repeat(32); // a starred key that no node list returns

let passes = 0, failures = 0;
function pass(msg) { console.log(`  ✓ ${msg}`); passes++; }
function fail(msg) { console.error(`  ✗ ${msg}`); failures++; }

const VIEWPORTS = [
  { name: '1280x800', viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false },
  { name: '375x560', viewport: { width: 375, height: 560 }, isMobile: true, hasTouch: true },
];
const THEMES = ['light', 'dark'];

// Installed in every page: measures the first <use> pointing at `#<id>`
// inside `root`. Each case finds (or builds) its root and measures it in the
// SAME evaluate call, so no re-render of the page can come in between.
function installMeasure() {
  window.__measure1594 = (root, id) => {
    if (!root) return { found: false, why: 'surface not found' };
    const use = root.querySelector('svg.ph-icon use[href$="#' + id + '"]');
    if (!use) return { found: false, why: 'no <use> for #' + id };
    const svg = use.ownerSVGElement;
    const bb = use.getBBox();
    const r = svg.getBoundingClientRect();
    return {
      found: true,
      bbW: bb.width, bbH: bb.height,
      svgW: r.width, svgH: r.height,
      color: getComputedStyle(svg).color,
      theme: document.documentElement.getAttribute('data-theme'),
    };
  };
}

function check(label, m, theme) {
  if (!m.found) { fail(`${label}: ${m.why}`); return; }
  if (m.theme !== theme) fail(`${label}: data-theme is ${m.theme}, expected ${theme}`);
  if (!(m.svgW > 0 && m.svgH > 0)) fail(`${label}: <svg> has no size (${m.svgW}x${m.svgH})`);
  if (m.bbW > 0 && m.bbH > 0) {
    pass(`${label}: icon draws (${m.bbW.toFixed(0)}x${m.bbH.toFixed(0)} in a ${m.svgW.toFixed(1)}px svg, color ${m.color})`);
  } else {
    fail(`${label}: icon draws nothing — <use> box is ${m.bbW}x${m.bbH} (symbol missing from sprite?)`);
  }
}

async function newPage(browser, vp, theme, extraStorage) {
  const ctx = await browser.newContext({
    viewport: vp.viewport, isMobile: vp.isMobile, hasTouch: vp.hasTouch,
  });
  await pinPacketsTimeWindow(ctx);
  const storage = Object.assign({ 'meshcore-theme': theme }, extraStorage || {});
  await ctx.addInitScript((s) => {
    for (const k of Object.keys(s)) localStorage.setItem(k, s[k]);
  }, storage);
  await ctx.addInitScript(installMeasure);
  const page = await ctx.newPage();
  return { ctx, page };
}

async function funnelCase(browser, vp, theme, repeaterPk) {
  const label = `ph-funnel @ ${vp.name} ${theme}`;
  const { ctx, page } = await newPage(browser, vp, theme, {
    'meshcore-favorites': JSON.stringify([repeaterPk, FAKE_PK]),
    'meshcore-region-filter': JSON.stringify(['SJC']),
  });
  try {
    await page.goto(`${BASE}/#/analytics?tab=my-repeaters`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => /not shown with the active region\/area filter/.test(document.body.textContent || ''),
      null, { timeout: 15000 });
    const m = await page.evaluate(() => window.__measure1594(
      Array.from(document.querySelectorAll('p.text-muted'))
        .find(el => /not shown with the active region/.test(el.textContent)),
      'ph-funnel'));
    check(label, m, theme);
  } catch (e) {
    fail(`${label}: ${e.message}`);
  } finally {
    await ctx.close();
  }
}

async function databaseCase(browser, vp, theme) {
  const label = `ph-database @ ${vp.name} ${theme}`;
  const { ctx, page } = await newPage(browser, vp, theme);
  try {
    await page.goto(`${BASE}/#/packets`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => window._packetsTestAPI && typeof window._packetsTestAPI.getDetailPreview === 'function'
        && document.querySelector('#pktBody tr[data-hash] td'),
      null, { timeout: 15000 });
    const m = await page.evaluate(() => {
      const html = window._packetsTestAPI.getDetailPreview({
        type: 'GRP_DATA', channelHash: 0x5a, channelHashHex: '5A', decryptionStatus: 'no_key',
      });
      // A visible cell of a real packets row (the Details column is hidden
      // on a phone, so fall back to the first visible cell of the row).
      const cells = Array.from(document.querySelectorAll('#pktBody tr[data-hash] td'))
        .filter(td => td.getBoundingClientRect().width > 40);
      const target = cells.find(td => td.classList.contains('col-details')) || cells[0];
      if (!target) return { found: false, why: 'no visible packets cell' };
      if (!/#ph-database"/.test(html)) return { found: false, why: 'preview has no #ph-database: ' + html };
      target.innerHTML = html;
      return window.__measure1594(target, 'ph-database');
    });
    check(label, m, theme);
  } catch (e) {
    fail(`${label}: ${e.message}`);
  } finally {
    await ctx.close();
  }
}

async function main() {
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    });
  } catch (e) {
    if (process.env.CHROMIUM_REQUIRE === '1') {
      console.error(`test-issue-1594-sprite-icons-e2e.js: Chromium required but failed to launch: ${e.message}`);
      process.exit(1);
    }
    console.log(`test-issue-1594-sprite-icons-e2e.js: SKIP (Chromium unavailable: ${e.message.split('\n')[0]})`);
    process.exit(0);
  }

  // A real repeater from the server, so the dashboard has a normal row too.
  const nodesResp = await (await fetch(`${BASE}/api/nodes?limit=50&role=repeater`)).json().catch(() => ({}));
  const nodes = Array.isArray(nodesResp) ? nodesResp : (nodesResp.nodes || []);
  const repeater = nodes.find(n => n.role === 'repeater');
  const repeaterPk = repeater ? repeater.public_key : 'ee'.repeat(32);

  console.log(`\n=== #1594 sprite icons draw (${BASE}) ===`);
  for (const vp of VIEWPORTS) {
    for (const theme of THEMES) {
      await funnelCase(browser, vp, theme, repeaterPk);
      await databaseCase(browser, vp, theme);
    }
  }
  await browser.close();
  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
