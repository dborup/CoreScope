/**
 * E2E (#2055): the colour a visitor picks for Request in the customizer is
 * the colour of a Request badge.
 *
 * The server sends the Request colour under REQ and the older name REQUEST.
 * The pick is stored under REQ; before the fix applyCSS mapped REQUEST onto
 * the same slot after it, so the server's colour overwrote the pick.
 *
 * Per viewport (1280x800, 375x560) and theme (light, dark):
 *  - pick a colour in the Colors tab: a Request badge on the packets page,
 *    --type-req and TYPE_COLORS.REQ take it
 *  - reload: the pick stays
 *  - Reset All: the server's colour is back
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-2055-request-colour-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
const BASE = process.env.BASE_URL || 'http://localhost:3000';
const PICK = '#0b5d1e';
// The packets page with one Request packet, whatever the fixture's age: a
// hash link ignores the time window (the page's 15 minutes would lose the
// fixture's packets once it is older than that). Set from the API below.
let PACKETS = null;

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return 'rgb(' + ((n >> 16) & 255) + ', ' + ((n >> 8) & 255) + ', ' + (n & 255) + ')';
}

// The Request colour as the page shows it: the first Request badge's
// background, the CSS variable and the global map. A badge shows a colour
// through its AA pair (roles.js aaBadgeStyle), which may lighten or darken it.
function readRequestColour(page) {
  return page.evaluate(() => {
    const badge = document.querySelector('.badge-req');
    return {
      badge: badge ? getComputedStyle(badge).backgroundColor : null,
      cssVar: getComputedStyle(document.documentElement).getPropertyValue('--type-req').trim().toLowerCase(),
      map: String((window.TYPE_COLORS && window.TYPE_COLORS.REQ) || '').toLowerCase(),
    };
  });
}

async function waitForRequestColour(page, hex, what) {
  let rgb = hexToRgb(hex);
  try {
    rgb = await page.evaluate((h) => {
      const probe = document.createElement('span');
      probe.style.cssText = window.aaBadgeStyle(h);
      document.body.appendChild(probe);
      const bg = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return bg;
    }, hex);
    await page.waitForFunction(({ hex, rgb }) => {
      const badge = document.querySelector('.badge-req');
      const v = getComputedStyle(document.documentElement).getPropertyValue('--type-req').trim().toLowerCase();
      return badge && getComputedStyle(badge).backgroundColor === rgb && v === hex &&
        String((window.TYPE_COLORS && window.TYPE_COLORS.REQ) || '').toLowerCase() === hex;
    }, { hex, rgb }, { timeout: 5000 });
  } catch (_) {
    const got = await readRequestColour(page);
    throw new Error(what + ': want ' + hex + ' (' + rgb + '), got badge=' + got.badge + ' --type-req=' + got.cssVar + ' TYPE_COLORS.REQ=' + got.map);
  }
}

// Desktop: the header's palette button. Phone: More in the bottom nav, then
// Customize in its sheet (mobile-page-actions.js), as a visitor would.
async function openPanel(page, tab) {
  if (!(await page.$('.cust-overlay:not(.hidden)'))) {
    if (await page.isVisible('#customizeToggle')) {
      await page.click('#customizeToggle');
    } else {
      await page.click('[data-bottom-nav-tab="more"]');
      await page.click('[data-mpa-mirror="customizeToggle"]');
    }
    await page.waitForSelector('.cust-overlay:not(.hidden)');
  }
  await page.click('.cust-tab[data-tab="' + tab + '"]');
}

async function loadPackets(page) {
  await page.goto(PACKETS, { waitUntil: 'load' });
  await page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone, null, { timeout: 10000 });
  await page.waitForSelector('.badge-req', { state: 'attached', timeout: 10000 });
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #2055 Request colour E2E against ${BASE} ===`);

  // type=0 is REQ; the API applies no time window unless one is asked for.
  const req = await (await fetch(BASE + '/api/packets?type=0&limit=1')).json();
  const reqHash = req.packets && req.packets[0] && req.packets[0].hash;
  if (!reqHash) throw new Error('the fixture has no Request packet: ' + JSON.stringify(req).slice(0, 200));
  PACKETS = BASE + '/#/packets?hash=' + encodeURIComponent(reqHash);

  const theme = await (await fetch(BASE + '/api/config/theme')).json();
  const serverReq = String(theme.typeColors.REQ).toLowerCase();
  await step('server sends the Request colour under REQ and REQUEST (the case this covers)', async () => {
    assert(theme.typeColors.REQUEST !== undefined, 'server no longer sends REQUEST: ' + JSON.stringify(theme.typeColors));
    assert(serverReq !== PICK, 'the server colour equals the pick');
  });

  for (const vp of [{ width: 1280, height: 800 }, { width: 375, height: 560 }]) {
    for (const mode of ['light', 'dark']) {
      const tag = vp.width + 'x' + vp.height + ' ' + mode;
      const ctx = await browser.newContext({ viewport: vp });
      await ctx.addInitScript((m) => {
        if (!sessionStorage.getItem('e2e-2055-init')) {
          localStorage.removeItem('cs-theme-overrides');
          localStorage.setItem('meshcore-theme', m);
          sessionStorage.setItem('e2e-2055-init', '1');
        }
      }, mode);
      const page = await ctx.newPage();
      page.setDefaultTimeout(8000);
      page.on('pageerror', (e) => console.error('[pageerror]', e.message));
      page.on('dialog', (d) => d.accept());

      await step(tag + ': server colour before the pick', async () => {
        await loadPackets(page);
        assert(await page.evaluate((m) => document.documentElement.getAttribute('data-theme') === m, mode), 'theme is not ' + mode);
        await waitForRequestColour(page, serverReq, 'before the pick');
      });

      await step(tag + ': the pick colours a Request badge', async () => {
        await openPanel(page, 'nodes');
        await page.$eval('input[data-cv2-field="typeColors.REQ"]', (el, v) => {
          el.value = v;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }, PICK);
        await waitForRequestColour(page, PICK, 'after the pick');
        const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('cs-theme-overrides') || '{}'));
        assert(stored.typeColors && stored.typeColors.REQ === PICK, 'stored override: ' + JSON.stringify(stored));
      });

      await step(tag + ': the pick survives a reload', async () => {
        await page.reload({ waitUntil: 'load' });
        await page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone, null, { timeout: 10000 });
        await page.waitForSelector('.badge-req', { state: 'attached', timeout: 10000 });
        await waitForRequestColour(page, PICK, 'after a reload');
      });

      await step(tag + ': Reset All brings the server colour back', async () => {
        await openPanel(page, 'export');
        await page.click('#cv2ResetAll');
        await waitForRequestColour(page, serverReq, 'after Reset All');
        await page.reload({ waitUntil: 'load' });
        await page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone, null, { timeout: 10000 });
        await page.waitForSelector('.badge-req', { state: 'attached', timeout: 10000 });
        await waitForRequestColour(page, serverReq, 'after Reset All and a reload');
      });
      await ctx.close();
    }
  }

  await browser.close();
  console.log('\n' + passed + '/' + (passed + failed) + ' tests passed');
  process.exit(failed > 0 ? 1 : 0);
})();
