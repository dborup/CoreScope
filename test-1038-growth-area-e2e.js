#!/usr/bin/env node
/* #1038 M3 — E2E: the Growth tab's per-area table (public/analytics-growth.js).
 *
 * GET /api/analytics/growth (the charts) and GET /api/analytics/growth/areas
 * are answered by hand-made fixtures (page.route): every region and every
 * kommune of the embedded DAGI asset (internal/dagi), first-heard repeater
 * counts over the last 13 months, counted from the current UTC month, with
 * Region Nordjylland 14 in the last whole month. The names come from the
 * real server's /api/config/dagi (DagiFilter), as in production.
 *
 * Covered:
 *   1. 1280x800 light and dark, cold start on Home, clicks on Analytics and
 *      Growth: one chart and one areas request; the regions by growth with
 *      names (no raw code); picking All kommuner, then Aalborg in the
 *      selector makes no request and no api() call, writes areas= and
 *      highlights the row with "… got N new repeaters in <month>"; "Show
 *      the charts for Aalborg" is the one scope request and the scope row
 *      names Aalborg (#1351 F4); no sideways scroll; axe with the CI rules;
 *      the in-page time of the table for all kommuner x 13 months and of a
 *      pick, printed for the PR;
 *   2. 375x560 touch light and dark, cold start on Home with real taps
 *      (More → Analytics → Growth → the selector): the picked row scrolled
 *      into view clear of both bars (#1379 N3), a deep link not scrolled;
 *      the selector and the Show-the-charts button at least 44 px, gone at
 *      once when used (#1379 F1); the table scrolls sideways in its own box
 *      while the page does not, the area names stay in view; axe;
 *   3. deep links: areas=area:0851&range=1y from a cold start and after a
 *      reload; a crafted value dropped; an unknown kommune keeps its level;
 *      another tab clears the key.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-1038-growth-area-e2e.js
 * Screenshots go to $SHOT_DIR when set.
 */
'use strict';
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const SHOT_DIR = process.env.SHOT_DIR || '';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// The month keys of the last n UTC months, the current one last.
function lastMonths(n) {
  const d = new Date();
  const out = [];
  for (let i = n - 1; i >= 0; i--) out.push(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1)).toISOString().slice(0, 7));
  return out;
}
const M13 = lastMonths(13);
const PREV = M13[11]; // the last whole month
const fmtMonth = (k) => MONTHS[+k.slice(5, 7) - 1] + ' ' + k.slice(0, 4);

const codes = (layer) => JSON.parse(fs.readFileSync(path.join(__dirname, 'internal/dagi/dagi/dagi-' + layer + '.json'), 'utf8'))
  .features.map((f) => f.code).sort();
const REGIONS = codes('region');
const KOMMUNER = codes('kommune');
// Counts: Nordjylland 14 in the last whole month and the most in all; every
// kommune a few, Aalborg (0851) 5 in the last whole month.
const AREAS = {
  role: 'repeater', available: true,
  regions: REGIONS.map((c, k) => ({ code: c, months: M13.map((m, i) => ({ month: m, domestic: c === '1081' ? (m === PREV ? 14 : 3) : (k + i) % 3, foreign: 0 })) })),
  areas: KOMMUNER.map((c, k) => ({ code: c, months: M13.filter((m, i) => (k + i) % 4 !== 0 || c === '0851')
    .map((m, i) => ({ month: m, domestic: c === '0851' && m === PREV ? 5 : (k * 3 + i) % 5, foreign: 0 })) })),
  unplaced: [{ month: PREV, domestic: 7, foreign: 2 }],
};
const GROWTH = {
  scope: 'all', from: '2024-12-15', to: '2026-12-15', available: true, lastSnapshot: '',
  days: [], firstHeardByMonth: M13.map((m) => ({ month: m, roles: ['repeater', 'companion', 'room', 'sensor'].map((r) => ({ role: r, domestic: 4, foreign: 1 })) })),
};

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + '\n     ' + String(e && e.stack || e).split('\n').slice(0, 30).join('\n     ')); }
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  console.log('#1038 M3 growth per area E2E against ' + BASE);

  async function newCtx(o) {
    const touch = !!o.touch;
    const ctx = await browser.newContext({ viewport: o.viewport, hasTouch: touch, isMobile: touch, serviceWorkers: 'block' });
    await ctx.addInitScript((theme) => {
      try {
        if (!sessionStorage.getItem('e2e-init')) {
          sessionStorage.setItem('e2e-init', '1');
          localStorage.setItem('meshcore-theme', theme);
          localStorage.setItem('meshcore-user-level', 'experienced');
          ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
        }
      } catch (_) {}
      const apply = () => document.documentElement && document.documentElement.setAttribute('data-theme', theme);
      apply();
      document.addEventListener('DOMContentLoaded', apply);
    }, o.theme || 'light');
    const page = await ctx.newPage();
    const errors = [], charts = [], areas = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|tile/i.test(m.text())) errors.push(m.text()); });
    await page.route((u) => u.pathname === '/api/analytics/growth', (route) => {
      charts.push(new URL(route.request().url()).search);
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(GROWTH) });
    });
    await page.route((u) => u.pathname === '/api/analytics/growth/areas', (route) => {
      areas.push(new URL(route.request().url()).search);
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(AREAS) });
    });
    return { ctx, page, errors, charts, areas };
  }
  async function openAnalyticsFromNav(page) {
    await page.waitForSelector('#navMoreBtn', { timeout: 15000 });
    for (let i = 0; i < 10; i++) {
      try {
        if (await page.isVisible('.nav-links a[data-route="analytics"]')) await page.click('.nav-links a[data-route="analytics"]', { timeout: 1500 });
        else { await page.click('#navMoreBtn', { timeout: 1500 }); await page.click('#navMoreMenu a[href="#/analytics"]', { timeout: 1500 }); }
        await page.waitForFunction(() => location.hash.startsWith('#/analytics'), null, { timeout: 1500 });
        return;
      } catch (_) { await page.keyboard.press('Escape').catch(() => {}); }
    }
    throw new Error('could not open Analytics from the nav');
  }
  // The table is in, with names (DagiFilter's config loaded).
  const named = (page) => page.waitForFunction(() => {
    const th = document.querySelector('.growth-an-area-row th');
    return th && !/^(Region|Kommune) \d+$/.test(th.textContent) && !document.querySelector('.growth-an').hasAttribute('aria-busy');
  }, null, { timeout: 20000 });
  const sideways = (page) => page.evaluate(() => document.scrollingElement.scrollWidth - window.innerWidth);
  const params = (page) => page.evaluate(() => Object.fromEntries(new URLSearchParams(location.hash.split('?')[1] || '')));
  const rowCodes = (page) => page.$$eval('.growth-an-area-row', (rs) => rs.map((r) => r.getAttribute('data-code')));
  const selected = (page) => page.$$eval('.growth-an-area-row--sel', (rs) => rs.map((r) => r.getAttribute('data-code')));
  // The picked row: how deep it sits in the table, and whether it is on
  // screen clear of the sticky top bar and the phone's bottom nav.
  const selRow = (page) => page.evaluate(() => {
    const tr = document.querySelector('.growth-an-area-row--sel');
    const b = tr.getBoundingClientRect();
    const nav = document.querySelector('[data-bottom-nav]');
    const navTop = nav && nav.getBoundingClientRect().height ? nav.getBoundingClientRect().top : window.innerHeight;
    const top = document.querySelector('.top-nav');
    const topBottom = top ? Math.max(0, top.getBoundingClientRect().bottom) : 0;
    return { deep: tr.offsetTop - tr.closest('table').rows[0].offsetTop, top: b.top, bottom: b.bottom, navTop, topBottom, vh: window.innerHeight };
  });
  async function shot(page, name) {
    if (!SHOT_DIR) return;
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    await page.screenshot({ path: path.join(SHOT_DIR, name + '.png'), fullPage: true });
  }
  async function axe(page, mobile) {
    const { AxeBuilder } = require('@axe-core/playwright');
    const { RULES_DESKTOP, RULES_MOBILE } = require('./test-a11y-axe-1668.js');
    const r = await new AxeBuilder({ page }).include('.growth-an-areas-sec').withRules(mobile ? RULES_MOBILE : RULES_DESKTOP).analyze();
    assert.deepStrictEqual(r.violations.map((v) => v.id + ': ' + v.nodes.map((n) => n.target.join(' ')).join(', ')), []);
  }

  // ── 1. desktop ──
  for (const theme of ['light', 'dark']) {
    await step('1280x800 ' + theme + ': cold start, clicks, regions by growth with names, a pick makes no request', async () => {
      const { ctx, page, errors, charts, areas } = await newCtx({ viewport: { width: 1280, height: 800 }, theme });
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      await openAnalyticsFromNav(page);
      await page.waitForSelector('.tab-btn[data-tab="growth"]', { timeout: 15000 });
      await page.evaluate(() => {
        const orig = window.api;
        window.__growthCalls = [];
        window.api = function (p) { if (/^\/analytics\/growth/.test(String(p))) window.__growthCalls.push(String(p)); return orig.apply(this, arguments); };
      });
      await page.click('.tab-btn[data-tab="growth"]');
      await named(page);
      assert.deepStrictEqual([charts.length, areas], [1, ['?role=repeater']]);
      assert.deepStrictEqual((await rowCodes(page))[0], '1081');
      assert.strictEqual((await rowCodes(page)).length, REGIONS.length);
      assert.strictEqual(await page.textContent('.growth-an-area-row th'), 'Region Nordjylland');
      const sec = await page.textContent('.growth-an-areas-sec');
      ['New repeaters per area', 'first heard by MeshView', '7 repeaters first heard in this range are in no kommune'].forEach((t) => assert.ok(sec.includes(t), 'missing: ' + t));
      // Every column but the name is a month of the 90-day range, the last "so far".
      const head = await page.$$eval('.growth-an-area-month', (els) => els.map((e) => e.textContent));
      assert.ok(head.length >= 3 && head.length <= 4 && head[head.length - 1].endsWith('*'), head.join(','));
      assert.ok(await sideways(page) <= 0, 'sideways scroll');
      await shot(page, 'area-desktop-' + theme + '-regions');

      await page.selectOption('.growth-an-area-select', 'area');
      assert.strictEqual((await params(page)).areas, 'area');
      assert.strictEqual((await rowCodes(page)).length, KOMMUNER.length);
      const names = await page.$$eval('.growth-an-area-row th', (els) => els.map((e) => e.textContent));
      assert.ok(names.every((n) => !/^\d|^Kommune \d/.test(n)), 'a raw code in the table');
      const totals = await page.$$eval('.growth-an-area-row td.growth-an-area-total', (els) => els.map((e) => +e.textContent));
      for (let i = 1; i < totals.length; i++) assert.ok(totals[i - 1] >= totals[i], 'not sorted by growth at ' + i);
      const firstRow = await page.$('.growth-an-area-row');
      await page.selectOption('.growth-an-area-select', 'area:0851');
      assert.strictEqual((await params(page)).areas, 'area:0851');
      assert.deepStrictEqual(await selected(page), ['0851']);
      assert.ok(await firstRow.evaluate((r) => r.isConnected), 'a pick rebuilt the table');
      assert.strictEqual(await page.textContent('.growth-an-area-sentence'),
        'Aalborg got 5 new repeaters in ' + fmtMonth(PREV) + ' (first heard by MeshView); ' + AREAS.areas.find((a) => a.code === '0851').months
          .filter((m) => m.month === M13[12]).reduce((n, m) => n + m.domestic, 0) + ' so far in ' + fmtMonth(M13[12]) + '.');
      // The highlight is the --selected-bg token.
      const bg = await page.evaluate(() => [getComputedStyle(document.querySelector('.growth-an-area-row--sel')).backgroundColor,
        (() => { const p = document.createElement('div'); p.style.background = 'var(--selected-bg)'; document.body.appendChild(p); const c = getComputedStyle(p).backgroundColor; p.remove(); return c; })()]);
      assert.strictEqual(bg[0], bg[1]);
      await page.evaluate(() => new Promise((r) => setTimeout(r, 100)));
      assert.deepStrictEqual([charts.length, areas.length], [1, 1], 'a pick made a request');
      assert.strictEqual((await page.evaluate(() => window.__growthCalls)).length, 2, 'a pick called api()');
      await shot(page, 'area-desktop-' + theme + '-aalborg');
      await axe(page, false);

      // "Show the charts for Aalborg": the one scope request; the scope row names it.
      assert.strictEqual(await page.textContent('.growth-an-area-scope'), 'Show the charts for Aalborg');
      await page.click('.growth-an-area-scope');
      // A used button goes at once, while the charts load (#1379 review F1).
      assert.ok(await page.isHidden('.growth-an-area-scope'), 'the used button stays up while the charts load');
      await page.waitForFunction(() => document.querySelector('.growth-an-scope-text').textContent === 'Scope: Aalborg (kommune)');
      await page.waitForFunction(() => !document.querySelector('.growth-an').hasAttribute('aria-busy'));
      assert.deepStrictEqual([charts.length, areas.length], [2, 1]);
      assert.ok(/scope=area%3A0851$/.test(charts[1]), charts[1]);
      assert.strictEqual((await params(page)).scope, 'area:0851');
      assert.ok(await page.isHidden('.growth-an-area-scope'));
      assert.deepStrictEqual(errors, []);
      await ctx.close();
    });
  }

  // ── perf: all kommuner x 13 months in the page ──
  // Machine-independent: the table (model, rows, select and layout) against
  // a bare unstyled table of the same 99 x 15 cells laid out in the same
  // page; a pick (no rebuild) against the table.
  await step('perf: the table for every kommune x 13 months, and a pick, timed in the page', async () => {
    const { ctx, page } = await newCtx({ viewport: { width: 1280, height: 800 } });
    await page.goto(BASE + '/#/analytics?tab=growth&range=1y', { waitUntil: 'domcontentloaded' });
    await named(page);
    const r = await page.evaluate(() => {
      const sel = document.querySelector('.growth-an-area-select');
      const pick = (v) => { sel.value = v; sel.dispatchEvent(new Event('change')); };
      const codes = Array.from(sel.querySelectorAll('option')).map((o) => o.value).filter((v) => v.indexOf('area:') === 0);
      const build = [], move = [], bare = [];
      const host = document.createElement('div');
      host.style.cssText = 'position:absolute;left:0;top:0;width:1200px';
      document.body.appendChild(host);
      for (let i = 0; i < 15; i++) {
        const t = document.createElement('table');
        for (let r = 0; r < 99; r++) {
          const tr = document.createElement('tr');
          for (let c = 0; c < 15; c++) { const td = document.createElement(c ? 'td' : 'th'); td.textContent = c ? String((r * c) % 7) : 'Kommune ' + r; tr.appendChild(td); }
          t.appendChild(tr);
        }
        document.body.getBoundingClientRect();
        let b0 = performance.now();
        host.appendChild(t);
        document.body.getBoundingClientRect();
        bare.push(performance.now() - b0);
        t.remove();
      }
      host.remove();
      for (let i = 0; i < 15; i++) {
        pick('region');
        let t = performance.now();
        pick('area'); // a level switch: the model and the table again
        document.body.getBoundingClientRect();
        build.push(performance.now() - t);
        t = performance.now();
        pick(codes[i * 5]); // a pick: the highlight and the sentence only
        document.body.getBoundingClientRect();
        move.push(performance.now() - t);
      }
      const med = (a) => a.sort((x, y) => x - y)[a.length >> 1];
      return { build: med(build), move: med(move), bare: med(bare), rows: document.querySelectorAll('.growth-an-area-row').length,
        months: document.querySelectorAll('.growth-an-area-month').length };
    });
    console.log('    every kommune x ' + r.months + ' months: table built in ' + r.build.toFixed(1) + ' ms, a pick in ' + r.move.toFixed(1) +
      ' ms; a bare 99 x 15 table laid out in ' + r.bare.toFixed(1) + ' ms on this machine (medians of 15, layout included)');
    assert.deepStrictEqual([r.rows, r.months], [KOMMUNER.length, 13]);
    assert.ok(r.build < 3 * r.bare, 'the table costs over three bare tables: ' + r.build + ' vs ' + r.bare);
    assert.ok(r.move < r.build / 3, 'a pick costs as much as a rebuild: ' + r.move + ' vs ' + r.build);
    await ctx.close();
  });

  // ── 2. phone ──
  for (const theme of ['light', 'dark']) {
    await step('375x560 touch ' + theme + ': real taps, 44 px, the table scrolls in its box, not the page', async () => {
      const { ctx, page, errors, charts, areas } = await newCtx({ viewport: { width: 375, height: 560 }, touch: true, theme });
      const tap = (sel, minH) => tapWhenSettled(page, sel, { minHeight: minH });
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-bottom-nav-tab="more"]', { timeout: 15000 });
      await tap('[data-bottom-nav-tab="more"]');
      await tap('[data-bottom-nav-more-route="analytics"]');
      await page.waitForSelector('.tab-btn[data-tab="growth"]', { timeout: 15000 });
      await tap('.tab-btn[data-tab="growth"]', 24);
      await named(page);
      await page.$eval('.growth-an-area-select', (s) => s.scrollIntoView({ block: 'center' }));
      await tap('.growth-an-area-select');
      await page.selectOption('.growth-an-area-select', 'area:0851');
      await page.waitForSelector('.growth-an-area-scope:not([hidden])');
      // The pick scrolls the highlighted row into view, clear of the top bar
      // and the bottom nav (#1379 review N3); the row sits deeper in the
      // table than a screen, so it was off screen before.
      const row = await selRow(page);
      assert.ok(row.deep > row.vh, 'the row is not below the fold, so this proves nothing: ' + JSON.stringify(row));
      assert.ok(row.top >= row.topBottom && row.bottom <= row.navTop, 'the picked row is not in view: ' + JSON.stringify(row));
      console.log('    picked row on screen: ' + JSON.stringify(row));
      const sizes = await page.$$eval('.growth-an-area-select, .growth-an-area-scope', (els) => els.map((e) => {
        const b = e.getBoundingClientRect(); return [e.className, Math.round(b.height), Math.round(b.width)];
      }));
      assert.ok(sizes.every(([, hh, ww]) => hh >= 44 && ww >= 44), JSON.stringify(sizes));
      const wrap = await page.$eval('.growth-an-table-wrap', (w) => [w.scrollWidth, w.clientWidth]);
      assert.ok(wrap[0] > wrap[1], 'the table fits a phone without scrolling? ' + wrap);
      assert.ok(await sideways(page) <= 0, 'sideways page scroll');
      // Scrolled to the end, the area names stay in view (sticky column).
      await page.$eval('.growth-an-table-wrap', (w) => { w.scrollLeft = w.scrollWidth; });
      const stick = await page.evaluate(() => {
        const w = document.querySelector('.growth-an-table-wrap').getBoundingClientRect();
        const th = document.querySelector('.growth-an-area-row--sel th').getBoundingClientRect();
        return [Math.round(th.left - w.left), Math.round(th.width)];
      });
      assert.ok(stick[0] >= 0 && stick[0] <= 2 && stick[1] > 40, 'names scrolled away: ' + stick);
      await page.$eval('.growth-an-area-scope', (b) => b.scrollIntoView({ block: 'center' }));
      await tap('.growth-an-area-scope');
      assert.ok(await page.isHidden('.growth-an-area-scope'), 'the tapped button stays up while the charts load');
      await page.waitForFunction(() => document.querySelector('.growth-an-scope-text').textContent === 'Scope: Aalborg (kommune)');
      assert.deepStrictEqual([charts.length, areas.length], [2, 1]);
      await shot(page, 'area-phone-' + theme);
      await axe(page, true);
      assert.deepStrictEqual(errors, []);
      await ctx.close();
    });
  }

  // A deep link on a phone highlights the row but leaves the page at the
  // top: only a pick scrolls (#1379 review N3).
  await step('375x560 touch: an area deep link does not scroll the page to its row; a pick of the last row does', async () => {
    const { ctx, page, errors } = await newCtx({ viewport: { width: 375, height: 560 }, touch: true });
    await page.goto(BASE + '/#/analytics?tab=growth&areas=area:0851', { waitUntil: 'domcontentloaded' });
    await named(page);
    assert.deepStrictEqual(await selected(page), ['0851']);
    const row = await selRow(page);
    assert.ok(row.deep > row.vh, 'the row is not below the fold, so this proves nothing: ' + JSON.stringify(row));
    assert.ok(row.top > row.vh, 'a deep link scrolled to the row: ' + JSON.stringify(row));
    // The last row (scrollIntoView left the last rows under the bottom nav,
    // while a row mid-table was fine).
    const last = await page.$eval('.growth-an-area-row:last-child', (r) => r.getAttribute('data-code'));
    await page.selectOption('.growth-an-area-select', 'area:' + last);
    assert.deepStrictEqual(await selected(page), [last]);
    const end = await selRow(page);
    assert.ok(end.top >= end.topBottom && end.bottom <= end.navTop, 'the picked last row is not in view: ' + JSON.stringify(end));
    assert.deepStrictEqual(errors, []);
    await ctx.close();
  });

  // ── 3. deep links ──
  await step('deep links: an area restored cold and after reload; crafted and unknown values fall back; another tab clears it', async () => {
    const { ctx, page, errors, areas } = await newCtx({ viewport: { width: 1280, height: 800 } });
    await page.goto(BASE + '/#/analytics?tab=growth&areas=area:0851&range=1y', { waitUntil: 'domcontentloaded' });
    await named(page);
    const check = async () => {
      assert.deepStrictEqual(await params(page), { tab: 'growth', areas: 'area:0851', range: '1y' });
      assert.strictEqual(await page.$eval('.growth-an-area-select', (s) => s.value), 'area:0851');
      assert.deepStrictEqual(await selected(page), ['0851']);
      assert.ok((await page.textContent('.growth-an-area-sentence')).startsWith('Aalborg got 5 new repeaters in ' + fmtMonth(PREV)));
      assert.strictEqual(await page.$$eval('.growth-an-area-month', (e) => e.length), 13);
    };
    await check();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await named(page);
    await check();
    assert.strictEqual(areas.length, 2, 'one areas request per visit');

    await page.goto(BASE + '/#/analytics?tab=growth&areas=area:0851%3Cimg%3E', { waitUntil: 'domcontentloaded' });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await named(page);
    assert.strictEqual((await params(page)).areas, undefined);
    assert.strictEqual(await page.$eval('.growth-an-area-select', (s) => s.value), 'region');

    await page.goto(BASE + '/#/analytics?tab=growth&areas=area:0999', { waitUntil: 'domcontentloaded' });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await named(page);
    assert.strictEqual((await params(page)).areas, 'area', 'the unknown code goes, its level stays');
    assert.deepStrictEqual(await selected(page), []);

    await page.click('.tab-btn[data-tab="roles"]');
    assert.strictEqual((await params(page)).areas, undefined, 'areas survived a tab switch');
    assert.deepStrictEqual(errors, []);
    await ctx.close();
  });

  await browser.close();
  console.log('\n#1038 M3 growth per area E2E: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
