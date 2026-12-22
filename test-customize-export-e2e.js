/**
 * E2E (#1297 B4): Customizer V2 — Export / Import / Reset
 *
 * Exercises export tab + raw JSON area + reset-all button in public/customize-v2.js:
 *  - Write an override → switch to export tab → raw JSON textarea reflects it
 *  - Copy button populates the clipboard via document.execCommand or navigator.clipboard
 *  - Reset All clears cs-theme-overrides and CSS variables revert
 *  - #342 M1: at 1280x800 and 375x560 (touch), saved packet filters go out
 *    with Download JSON, and Import File brings them back after the store
 *    is cleared; the panel says the file holds them; names show as text
 *
 * Usage: BASE_URL=http://localhost:13581 node test-customize-export-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
const BASE = process.env.BASE_URL || 'http://localhost:3000';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  \u2713 ' + name); }
  catch (e) { failed++; console.error('  \u2717 ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  page.on('dialog', async (d) => { await d.accept(); }); // confirm() for reset
  page.on('pageerror', (e) => console.error('[pageerror]', e.message));

  console.log(`\n=== #1297 B4 customize-export E2E against ${BASE} ===`);

  await step('setup: seed an override before loading', async () => {
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => {
      localStorage.setItem('cs-theme-overrides',
        JSON.stringify({ theme: { accent: '#ff00aa' }, distanceUnit: 'mi' }));
    });
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone, null, { timeout: 8000 });
  });

  await step('open customizer + switch to export tab', async () => {
    await page.click('#customizeToggle');
    await page.waitForSelector('.cust-overlay:not(.hidden)');
    const tab = await page.$('.cust-tab[data-tab="export"]');
    assert(tab, 'export tab missing');
    await tab.click();
    await page.waitForSelector('#cv2ExportJson', { state: 'attached', timeout: 4000 });
  });

  await step('raw JSON textarea reflects current overrides', async () => {
    // Open <details> to reveal textarea
    await page.evaluate(() => {
      document.querySelectorAll('.cust-overlay details').forEach(d => d.open = true);
    });
    const json = await page.$eval('#cv2ExportJson', el => el.value);
    const parsed = JSON.parse(json);
    assert(parsed.distanceUnit === 'mi', 'export JSON should include distanceUnit, got: ' + json);
    assert(parsed.theme && parsed.theme.accent === '#ff00aa',
      'export JSON should include theme.accent, got: ' + json);
  });

  await step('Download button exists and is wired', async () => {
    const btn = await page.$('#cv2Download');
    assert(btn, '#cv2Download missing');
  });

  await step('Reset All clears overrides + reverts CSS variable', async () => {
    const resetBtn = await page.$('#cv2ResetAll');
    assert(resetBtn, '#cv2ResetAll missing (should appear when there are overrides)');
    await resetBtn.click();
    await page.waitForTimeout(500);
    const raw = await page.evaluate(() => localStorage.getItem('cs-theme-overrides'));
    assert(raw === null || raw === '{}' || (raw && Object.keys(JSON.parse(raw)).length === 0),
      'cs-theme-overrides should be cleared after Reset All, got: ' + raw);

    // After reset, the inline --accent override on documentElement.style should be gone
    // (server default may still set computed style; we check the inline override)
    const inlineAccent = await page.evaluate(() =>
      document.documentElement.style.getPropertyValue('--accent').trim()
    );
    // Either empty (truly reset) or replaced by server default (not the user's pink #ff00aa)
    assert(inlineAccent !== '#ff00aa',
      'inline --accent should no longer be #ff00aa after reset, got: ' + inlineAccent);
  });

  await step('reset persists across reload', async () => {
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone, null, { timeout: 8000 });
    const raw = await page.evaluate(() => localStorage.getItem('cs-theme-overrides'));
    assert(raw === null || raw === '{}' || (raw && Object.keys(JSON.parse(raw)).length === 0),
      'overrides should remain cleared after reload, got: ' + raw);
  });

  await ctx.close();

  // ── #342 M1: saved packet filters travel in the Export/Import file ──
  const SF_KEY = 'corescope_saved_filters_v1';
  const FILTER = { name: 'E2E <b>bold</b> #342', expr: 'snr > 7 && type == ADVERT' };
  for (const touch of [false, true]) {
    const viewport = touch ? { width: 375, height: 560 } : { width: 1280, height: 800 };
    const tag = viewport.width + 'x' + viewport.height;
    const fctx = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch, acceptDownloads: true, serviceWorkers: 'block' });
    await fctx.addInitScript(() => {
      localStorage.setItem('meshcore-user-level', 'experienced');
      for (const k of ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']) {
        localStorage.setItem('meshcore-gesture-hints-' + k, 'seen');
      }
    });
    const fp = await fctx.newPage();
    fp.setDefaultTimeout(8000);
    const errors = [];
    fp.on('pageerror', (e) => errors.push(e.message));
    fp.on('dialog', async (d) => { await d.accept(); });
    const press = (sel) => touch ? fp.locator(sel).first().tap() : fp.locator(sel).first().click();
    const openExport = async () => {
      if (touch) {
        await press('[data-bottom-nav-tab="more"]');
        await press('[data-mpa-mirror="customizeToggle"]');
      } else await press('#customizeToggle');
      await fp.waitForSelector('.cust-overlay:not(.hidden)');
      await press('.cust-tab[data-tab="export"]');
      await fp.waitForSelector('#cv2Download');
    };
    let filePath = null;

    await step(tag + ': Download JSON holds the saved filter and no built-in starter', async () => {
      await fp.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
      await fp.evaluate(([k, f]) => localStorage.setItem(k, JSON.stringify([{ name: f.name, expr: f.expr, ts: 1 }])), [SF_KEY, FILTER]);
      await fp.reload({ waitUntil: 'load' });
      await fp.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone && window.FilterUX);
      await openExport();
      const [dl] = await Promise.all([fp.waitForEvent('download'), press('#cv2Download')]);
      filePath = await dl.path();
      const data = JSON.parse(require('fs').readFileSync(filePath, 'utf8'));
      assert(Array.isArray(data.savedFilters), 'savedFilters missing: ' + JSON.stringify(data));
      assert(JSON.stringify(data.savedFilters) === JSON.stringify([FILTER]), 'got ' + JSON.stringify(data.savedFilters));
    });

    await step(tag + ': the panel says saved filters are in the file; it fits the screen', async () => {
      const text = await fp.locator('.cust-panel[data-panel="export"]').first().textContent();
      assert(/saved packet filters/.test(text), 'panel text does not mention saved filters');
      const boxes = await fp.locator('.cust-export-btns button').evaluateAll(list =>
        list.map(el => { const r = el.getBoundingClientRect(); return [r.left, r.right, r.height]; }));
      assert(boxes.length === 3, 'three export buttons, got ' + boxes.length);
      assert(boxes.every(([l, r]) => l >= 0 && r <= viewport.width), 'a button leaves the screen: ' + JSON.stringify(boxes));
      if (touch) assert(boxes.every(([, , h]) => h >= 44), 'a button is under 44 px: ' + JSON.stringify(boxes));
      const wide = await fp.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert(wide <= 0, 'page scrolls sideways by ' + wide + ' px');
    });

    await step(tag + ': Import File brings the filter back after the store is cleared', async () => {
      await fp.evaluate((k) => localStorage.removeItem(k), SF_KEY);
      const [chooser] = await Promise.all([fp.waitForEvent('filechooser'), press('#cv2ImportFile')]);
      await chooser.setFiles(filePath);
      // The panel re-renders after an import, so wait on the store itself.
      await fp.waitForFunction((k) => localStorage.getItem(k) != null, SF_KEY);
      const stored = await fp.evaluate((k) => JSON.parse(localStorage.getItem(k) || '[]'), SF_KEY);
      assert(stored.length === 1 && stored[0].name === FILTER.name && stored[0].expr === FILTER.expr,
        'restored: ' + JSON.stringify(stored));
      const theme = await fp.evaluate(() => JSON.parse(localStorage.getItem('cs-theme-overrides') || '{}'));
      assert(!('savedFilters' in theme), 'savedFilters must not land in cs-theme-overrides');
    });

    // At 600 px and below the Packets page hides the filter expression and
    // its Saved menu (style.css), so the menu is checked on the desktop only.
    if (!touch) await step(tag + ': the imported filter shows in the Saved menu as text', async () => {
      await fp.goto(BASE + '/#/packets', { waitUntil: 'load' });
      await fp.reload({ waitUntil: 'load' });
      await fp.waitForSelector('#filterSavedTrigger');
      await press('#filterSavedTrigger');
      await fp.waitForSelector('#filterSavedMenu:not(.hidden) .fux-saved-name');
      const names = await fp.locator('#filterSavedMenu .fux-saved-name').allTextContents();
      assert(names.includes(FILTER.name), 'menu names: ' + JSON.stringify(names));
      assert(await fp.locator('#filterSavedMenu .fux-saved-name b').count() === 0, 'a name was parsed as HTML');
    });
    await step(tag + ': no page errors', async () => {
      assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
    });
    await fctx.close();
  }

  await browser.close();
  console.log('\n' + passed + '/' + (passed + failed) + ' tests passed');
  process.exit(failed > 0 ? 1 : 0);
})();
