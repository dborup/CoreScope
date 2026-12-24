#!/usr/bin/env node
/* Issue #740 M3d — the Danish areas (DAGI) filter's settings in the
 * customizer (Display tab, section "Danish Areas"), against the real Go
 * server (its real GET /api/config/dagi and /api/nodes; nothing is mocked).
 *
 * Run at 1440x900 (mouse) and 375x560 (touch, real taps), each from a cold
 * start in a fresh context:
 *   1. the section is there with both switches on (the defaults), and the
 *      Nodes page shows the control;
 *   2. "Show the Danish area filter" off: stored as dagi.showControl=false,
 *      the Display badge goes up by one, and the control leaves the open
 *      Nodes page at once;
 *   3. a deep link #/nodes?kommune=0860 in the same tab: the param leaves the
 *      URL (other params stay), no /api/nodes request carries it, the list is
 *      the unfiltered one and there is no control and no notice;
 *   4. the same link on a cold reload (before the customizer has booted):
 *      the same;
 *   5. on again: the control is back, and the link filters again (the
 *      request carries kommune=0860, the server's hidden-count notice shows);
 *   6. "Show the note about nodes with no position" off: the link still
 *      filters but no notice is shown;
 *   7. an import with a non-boolean dagi value is refused;
 *   8. phone only (#1236 F1): a cold #/home, "I'm new", Find your area 8000
 *      by taps, then the switch off: #/home?postnr=8000 and the card stay,
 *      also after a reload;
 *   9. phone only (#1236 F2): Analytics › Areas (DAGI) with the switch off
 *      says the filter is off in the customizer, its rows are plain and a
 *      tap picks nothing; turning the switch on and off with the tab open
 *      redraws the prompt live;
 *  10. no console errors;
 *  11. phone, a fresh context with no saved choice (#1236 N1/N2): cold
 *      Analytics › Areas, the switch off by taps redraws the prompt live
 *      (the tab's own dagi-settings-changed listener, as no selection
 *      change redraws it here), a tapped row keeps no hover tint and the
 *      map's shapes show no pointer; on again, both come back.
 * Screenshots of the section (light and dark, both sizes) go to
 * DAGI_SHOTS_DIR when set.
 *
 * Defaults to localhost:13581 — NEVER point at prod (AGENTS.md). CI sets BASE_URL.
 * Run: BASE_URL=http://localhost:13581 node test-issue-740-m3d-dagi-customizer-e2e.js
 */
'use strict';
const path = require('path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOTS = process.env.DAGI_SHOTS_DIR || '';
const WRITE_MS = 700; // the customizer's 300 ms debounced write, with room

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #740 M3d DAGI customizer settings against ${BASE} ===\n`);

  for (const size of [{ name: '1440x900', viewport: { width: 1440, height: 900 }, phone: false },
                      { name: '375x560', viewport: { width: 375, height: 560 }, phone: true }]) {
    const errors = [];
    const ctx = await browser.newContext({ viewport: size.viewport, hasTouch: size.phone, isMobile: size.phone });
    await ctx.addInitScript(() => {
      try {
        if (!sessionStorage.getItem('m3d-seeded')) {
          sessionStorage.setItem('m3d-seeded', '1');
          localStorage.setItem('meshcore-theme', 'light');
          ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
            .forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
        }
      } catch (_) {}
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(15000);
    page.on('console', (m) => { if (m.type() === 'error' && !/tile|net::ERR|Failed to load resource/i.test(m.text())) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    const nodeReqs = [];
    page.on('request', (r) => { if (/\/api\/nodes\?/.test(r.url())) nodeReqs.push(r.url()); });

    const press = (sel) => (size.phone ? page.tap(sel) : page.click(sel));
    const stored = () => page.evaluate(() => {
      try { return (JSON.parse(localStorage.getItem('cs-theme-overrides') || '{}') || {}).dagi || null; } catch (_) { return 'bad'; }
    });
    const listLoaded = () => page.waitForFunction(() => {
      const l = document.getElementById('nodesLeft');
      return l && l.getAttribute('data-loaded') === 'true';
    });
    const rows = () => page.evaluate(() => document.querySelectorAll('#nodesBody tr[data-key]').length);
    const controlShown = () => page.evaluate(() => {
      const t = document.querySelector('#nodesDagiFilter .dagi-trigger');
      return !!(t && t.getClientRects().length);
    });
    const noticeText = () => page.evaluate(() => {
      const n = document.getElementById('nodesDagiNotice');
      return n && !n.hidden ? n.textContent : '';
    });
    const ready = () => page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone);
    async function openDisplay() {
      if (!(await page.$('.cust-overlay:not(.hidden)'))) {
        if (size.phone) {
          await page.tap('[data-bottom-nav-tab="more"]');
          await page.waitForSelector('[data-mpa-mirror="customizeToggle"]', { state: 'visible', timeout: 5000 });
          await page.tap('[data-mpa-mirror="customizeToggle"]');
        } else {
          await page.click('#customizeToggle');
        }
        await page.waitForSelector('.cust-overlay:not(.hidden)', { timeout: 5000 });
      }
      await press('.cust-tab[data-tab="display"]');
      await page.waitForSelector('.cust-panel[data-panel="display"].active', { timeout: 4000 });
      await page.locator('.cust-section-title', { hasText: 'Danish Areas' }).scrollIntoViewIfNeeded();
    }
    async function closeCustomizer() {
      if (!(await page.$('.cust-overlay:not(.hidden)'))) return;
      await page.keyboard.press('Escape');
      await page.waitForSelector('.cust-overlay:not(.hidden)', { state: 'detached', timeout: 3000 }).catch(() => {});
      if (await page.$('.cust-overlay:not(.hidden)')) await page.evaluate(() => { const b = document.querySelector('.cust-close'); if (b) b.click(); });
    }
    async function toggle(key, want) {
      const box = `[data-cv2-dagi="${key}"]`;
      if ((await page.isChecked(box)) === want) return;
      const label = `label[for="cv2-dagi-${key}"]`;
      await page.locator(label).scrollIntoViewIfNeeded();
      const b = await page.locator(label).boundingBox();
      assert(b && b.height >= 44, key + ' row ' + (b && b.height) + ' px');
      assert(b.x >= 0 && b.x + b.width <= size.viewport.width + 1, key + ' row outside the screen: ' + JSON.stringify(b));
      await press(label);
      await page.waitForTimeout(WRITE_MS);
      assert((await page.isChecked(box)) === want, key + ' did not follow the ' + (size.phone ? 'tap' : 'click'));
    }
    const displayBadge = () => page.evaluate(() => {
      const b = document.querySelector('.cust-tab[data-tab="display"] .cv2-tab-badge');
      return b ? Number(b.textContent) : 0;
    });
    async function shot(name) {
      if (!SHOTS) return;
      await page.locator('.cust-section-title', { hasText: 'Danish Areas' }).scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(SHOTS, `740-m3d-${size.name}-${name}.png`) });
    }
    async function goHash(hash) {
      nodeReqs.length = 0;
      await page.evaluate((h) => { location.hash = h; }, hash);
      await listLoaded();
      await page.waitForTimeout(300);
    }
    const dagiReqs = () => nodeReqs.filter((u) => /[?&](kommune|landsdel|dkregion|postnr)=/.test(u));

    await step(`${size.name}: defaults: the section has both switches on and the Nodes page has the control`, async () => {
      await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
      await listLoaded();
      await ready();
      await page.waitForSelector('#nodesDagiFilter .dagi-trigger', { state: 'visible' });
      await openDisplay();
      assert(await page.isChecked('[data-cv2-dagi="showControl"]'), 'showControl off by default');
      assert(await page.isChecked('[data-cv2-dagi="showHiddenNotice"]'), 'showHiddenNotice off by default');
      assert((await stored()) === null, 'something stored: ' + JSON.stringify(await stored()));
      await shot('light-defaults');
    });

    await step(`${size.name}: control off: stored, badge +1, and the control leaves the open page at once`, async () => {
      const badge = await displayBadge();
      await toggle('showControl', false);
      const s = await stored();
      assert(s && s.showControl === false && !('showHiddenNotice' in s), 'stored ' + JSON.stringify(s));
      // The panel is not redrawn while focus is in it (customize-v2.js), so
      // the badge is read on the next open, as a viewer sees it.
      await closeCustomizer();
      await openDisplay();
      assert((await displayBadge()) === badge + 1, 'badge ' + badge + ' → ' + await displayBadge());
      await page.waitForFunction(() => {
        const c = document.getElementById('nodesDagiFilter');
        return c && !c.querySelector('.dagi-trigger') && getComputedStyle(c).display === 'none';
      }, null, { timeout: 3000 });
      await shot('light-off');
    });

    await step(`${size.name}: control off: a link's param leaves the URL and filters nothing`, async () => {
      await closeCustomizer();
      await goHash('#/nodes?kommune=0860&search=');
      const h = await page.evaluate(() => location.hash);
      assert(!/kommune=/.test(h), 'the param stayed: ' + h);
      assert(dagiReqs().length === 0, 'sent: ' + dagiReqs().join(' '));
      assert((await page.evaluate(() => window.DagiFilter.queryString())) === '', 'a filter is applied');
      assert((await rows()) > 1, 'the list is filtered: ' + await rows() + ' rows');
      assert(!(await controlShown()), 'the control is shown');
      assert((await noticeText()) === '', 'a notice: ' + await noticeText());
    });

    await step(`${size.name}: control off: the same link on a cold reload (before the customizer boots)`, async () => {
      nodeReqs.length = 0;
      await page.goto(BASE + '/#/nodes?kommune=0860', { waitUntil: 'domcontentloaded' });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await listLoaded();
      await ready();
      await page.waitForTimeout(300);
      const h = await page.evaluate(() => location.hash);
      assert(h === '#/nodes', 'hash ' + h);
      assert(dagiReqs().length === 0, 'sent: ' + dagiReqs().join(' '));
      assert((await rows()) > 1, 'the list is filtered');
      assert(!(await controlShown()), 'the control is shown');
      assert((await page.evaluate(() => localStorage.getItem('meshcore-dagi-filter'))) === null, 'the link was saved');
    });

    await step(`${size.name}: control on again: the control is back and a link filters again, with the notice`, async () => {
      await openDisplay();
      await toggle('showControl', true);
      assert((await stored()) === null, 'a default left an override: ' + JSON.stringify(await stored()));
      await closeCustomizer();
      await page.waitForSelector('#nodesDagiFilter .dagi-trigger', { state: 'visible', timeout: 3000 });
      await goHash('#/nodes?kommune=0860');
      assert(dagiReqs().some((u) => /kommune=0860/.test(u)), 'not sent: ' + nodeReqs.join(' '));
      assert(/kommune=0860/.test(await page.evaluate(() => location.hash)), 'the param left the URL');
      await page.waitForFunction(() => { const n = document.getElementById('nodesDagiNotice'); return n && !n.hidden; }, null, { timeout: 3000 });
      assert(/no position/.test(await noticeText()), 'notice: ' + await noticeText());
    });

    await step(`${size.name}: notice off: the link still filters, no notice`, async () => {
      await openDisplay();
      await toggle('showHiddenNotice', false);
      const s = await stored();
      assert(s && s.showHiddenNotice === false, 'stored ' + JSON.stringify(s));
      // The notice is drawn with the list, so the next load has none.
      nodeReqs.length = 0;
      await page.reload({ waitUntil: 'domcontentloaded' });
      await listLoaded();
      await page.waitForTimeout(300);
      assert(dagiReqs().some((u) => /kommune=0860/.test(u)), 'not sent: ' + nodeReqs.join(' '));
      assert((await rows()) === 0, 'not filtered: ' + await rows() + ' rows');
      assert((await noticeText()) === '', 'a notice: ' + await noticeText());
      assert(await controlShown(), 'the control went with the notice');
    });

    await step(`${size.name}: an import with a non-boolean dagi value is refused`, async () => {
      const r = await page.evaluate(() => {
        const C = window._customizerV2;
        return {
          bad: C.validateShape({ dagi: { showControl: 'false' } }),
          good: C.validateShape({ dagi: { showControl: false, showHiddenNotice: true } }),
        };
      });
      assert(r.bad.valid === false && /dagi\.showControl/.test(r.bad.errors.join(' ')), JSON.stringify(r.bad));
      assert(r.good.valid === true, JSON.stringify(r.good));
    });

    if (size.phone) {
      // #1236 F1: the switch turned off on Home keeps Home's own ?postnr=
      // (Find your area), live and after a reload.
      await step(`${size.name}: cold #/home, Find your area 8000, then the switch off: Home's postnr and its card stay`, async () => {
        await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
        await ready();
        await page.waitForSelector('#chooseNew', { state: 'visible' });
        await page.tap('#chooseNew');
        await page.waitForSelector('#homeAreaInput', { state: 'visible' });
        await page.tap('#homeAreaInput');
        await page.keyboard.type('8000');
        await page.waitForFunction(() => (document.getElementById('homeAreaHint') || {}).textContent === '8000 Aarhus C');
        await page.tap('.home-area-find');
        const card = () => page.evaluate(() => {
          const c = document.getElementById('homeAreaCard');
          return c && c.getClientRects().length ? c.textContent : '';
        });
        await page.waitForFunction(() => { const c = document.getElementById('homeAreaCard'); return c && /8000 Aarhus C/.test(c.textContent); });
        assert((await page.evaluate(() => location.hash)) === '#/home?postnr=8000', 'hash ' + await page.evaluate(() => location.hash));
        await openDisplay();
        await toggle('showControl', false);
        assert((await page.evaluate(() => location.hash)) === '#/home?postnr=8000', 'the switch stripped Home\'s postnr: ' + await page.evaluate(() => location.hash));
        await closeCustomizer();
        assert(/8000 Aarhus C/.test(await card()), 'the card went: ' + JSON.stringify(await card()));
        await page.reload({ waitUntil: 'domcontentloaded' });
        await ready();
        await page.waitForFunction(() => { const c = document.getElementById('homeAreaCard'); return c && /8000 Aarhus C/.test(c.textContent); });
        assert((await page.evaluate(() => location.hash)) === '#/home?postnr=8000', 'hash after reload');
      });

      // #1236 F2: Analytics › Areas (DAGI) with the switch off says where the
      // filter went, its rows pick nothing, and it follows the switch live.
      await step(`${size.name}: Analytics › Areas with the switch off: says so, a row tap picks nothing; follows the switch live`, async () => {
        const OFF_RE = /turned off in Customize › Display/;
        const prompt = () => page.evaluate(() => { const p = document.querySelector('.analytics-dagi-prompt'); return p ? p.textContent : ''; });
        const plain = () => page.evaluate(() => !!document.querySelector('.analytics-dagi-areas.analytics-dagi-nopick'));
        await page.evaluate(() => { location.hash = '#/analytics?tab=dagi-areas'; });
        await page.waitForSelector('.analytics-dagi-row', { state: 'visible' });
        await page.waitForFunction((re) => { const p = document.querySelector('.analytics-dagi-prompt'); return p && new RegExp(re).test(p.textContent); }, OFF_RE.source);
        assert(!/above/.test(await prompt()), 'prompt: ' + await prompt());
        assert(await plain(), 'the rows still look pickable');
        const cursor = await page.evaluate(() => getComputedStyle(document.querySelector('.analytics-dagi-row')).cursor);
        assert(cursor !== 'pointer', 'row cursor ' + cursor);
        const before = await page.evaluate(() => location.hash);
        await page.locator('.analytics-dagi-row .analytics-dagi-pick').first().scrollIntoViewIfNeeded();
        await page.tap('.analytics-dagi-row .analytics-dagi-pick');
        await page.waitForTimeout(400);
        assert((await page.evaluate(() => location.hash)) === before, 'a tap wrote the hash: ' + await page.evaluate(() => location.hash));
        assert((await page.evaluate(() => window.DagiFilter.getSelected())) === null, 'a tap picked');
        // On while the tab shows: the rows pick again (the saved choice is back).
        await openDisplay();
        await toggle('showControl', true);
        await closeCustomizer();
        await page.waitForFunction(() => !document.querySelector('.analytics-dagi-areas.analytics-dagi-nopick'), null, { timeout: 3000 });
        assert(!OFF_RE.test(await prompt()), 'the off prompt stayed: ' + await prompt());
        // Off again, live: the prompt follows without leaving the tab.
        await openDisplay();
        await toggle('showControl', false);
        await closeCustomizer();
        await page.waitForFunction((re) => { const p = document.querySelector('.analytics-dagi-prompt'); return p && new RegExp(re).test(p.textContent); }, OFF_RE.source, { timeout: 3000 });
        assert(await plain(), 'not plain after the live toggle');
        await openDisplay();
        await toggle('showControl', true);
        await closeCustomizer();
      });
    }

    if (SHOTS) {
      await step(`${size.name}: dark theme screenshot of the section`, async () => {
        await page.evaluate(() => { localStorage.setItem('meshcore-theme', 'dark'); });
        await page.reload({ waitUntil: 'domcontentloaded' });
        await listLoaded();
        await ready();
        await openDisplay();
        await shot('dark');
      });
    }

    await step(`${size.name}: no console errors`, async () => {
      assert(errors.length === 0, errors.join(' | '));
    });
    await ctx.close();
  }

  // #1236 N1/N2: a viewer with no saved choice (the default). Only the
  // tab's dagi-settings-changed listener redraws it when the switch moves.
  {
    const vp = { width: 375, height: 560 };
    const errors = [];
    const ctx = await browser.newContext({ viewport: vp, hasTouch: true, isMobile: true });
    await ctx.addInitScript(() => {
      try {
        if (!sessionStorage.getItem('m3d-seeded')) {
          sessionStorage.setItem('m3d-seeded', '1');
          localStorage.setItem('meshcore-theme', 'light');
          ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
            .forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
        }
      } catch (_) {}
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(15000);
    page.on('console', (m) => { if (m.type() === 'error' && !/tile|net::ERR|Failed to load resource/i.test(m.text())) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    async function setSwitch(want) {
      await page.tap('[data-bottom-nav-tab="more"]');
      await page.waitForSelector('[data-mpa-mirror="customizeToggle"]', { state: 'visible', timeout: 5000 });
      await page.tap('[data-mpa-mirror="customizeToggle"]');
      await page.waitForSelector('.cust-overlay:not(.hidden)', { timeout: 5000 });
      await page.tap('.cust-tab[data-tab="display"]');
      await page.waitForSelector('.cust-panel[data-panel="display"].active', { timeout: 4000 });
      const label = 'label[for="cv2-dagi-showControl"]';
      await page.locator(label).scrollIntoViewIfNeeded();
      if ((await page.isChecked('[data-cv2-dagi="showControl"]')) !== want) await page.tap(label);
      await page.waitForTimeout(WRITE_MS);
      assert((await page.isChecked('[data-cv2-dagi="showControl"]')) === want, 'the switch did not follow the tap');
      await page.keyboard.press('Escape');
      await page.waitForSelector('.cust-overlay:not(.hidden)', { state: 'detached', timeout: 3000 }).catch(() => {});
      if (await page.$('.cust-overlay:not(.hidden)')) await page.evaluate(() => { const b = document.querySelector('.cust-close'); if (b) b.click(); });
    }
    const OFF_RE = /turned off in Customize › Display/;
    const promptIs = (off) => page.waitForFunction((a) => {
      const p = document.querySelector('.analytics-dagi-prompt');
      return p && new RegExp(a[0]).test(p.textContent) === a[1];
    }, [OFF_RE.source, off], { timeout: 3000 });
    const plain = () => page.evaluate(() => !!document.querySelector('.analytics-dagi-areas.analytics-dagi-nopick'));
    const rowBg = () => page.evaluate(() => getComputedStyle(document.querySelector('.analytics-dagi-row')).backgroundColor);
    const shapeCursor = () => page.evaluate(() => {
      const s = document.querySelector('.analytics-dagi-map-canvas path.leaflet-interactive');
      return s ? getComputedStyle(s).cursor : 'none-drawn';
    });
    const hoverBg = () => page.evaluate(() => {
      const d = document.createElement('div');
      d.style.background = 'var(--row-hover)';
      document.body.appendChild(d);
      const c = getComputedStyle(d).backgroundColor;
      d.remove();
      return c;
    });

    await step('375x560 fresh context (no saved choice): Analytics › Areas follows the switch live; off leaves no row tint and no map pointer', async () => {
      await page.goto(BASE + '/#/analytics?tab=dagi-areas', { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone);
      await page.waitForSelector('.analytics-dagi-row', { state: 'visible' });
      assert((await page.evaluate(() => localStorage.getItem('meshcore-dagi-filter'))) === null, 'not a fresh state: a saved choice');
      await promptIs(false);
      await page.tap('.analytics-dagi-map-toggle');
      await page.waitForSelector('.analytics-dagi-map-canvas path.leaflet-interactive', { timeout: 10000 });
      assert((await shapeCursor()) === 'pointer', 'on: shape cursor ' + await shapeCursor());
      const tint = await hoverBg();
      // Off, by taps, with the tab open: only the live listener redraws it.
      await setSwitch(false);
      await promptIs(true);
      assert(await plain(), 'the rows still look pickable after the live toggle');
      assert((await shapeCursor()) !== 'pointer', 'off: shape cursor ' + await shapeCursor());
      const pick = page.locator('.analytics-dagi-row .analytics-dagi-pick').first();
      await pick.scrollIntoViewIfNeeded();
      const before = await page.evaluate(() => location.hash);
      await pick.tap();
      await page.waitForTimeout(400);
      assert((await page.evaluate(() => location.hash)) === before, 'a tap wrote the hash');
      assert((await rowBg()) !== tint, 'off: the tapped row keeps the hover tint ' + tint);
      // On again: the usual prompt, the pick affordances come back.
      await setSwitch(true);
      await promptIs(false);
      assert(!(await plain()), 'still plain after on');
      assert((await shapeCursor()) === 'pointer', 'on again: shape cursor ' + await shapeCursor());
      assert(errors.length === 0, errors.join(' | '));
    });
    await ctx.close();
  }

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
