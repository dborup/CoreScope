#!/usr/bin/env node
/**
 * E2E (#2044): a slow server does not redraw a page a second time for the
 * same theme, and a real change still redraws.
 *
 * /api/config/theme is held 1.5 s. The page is ready (and the boot theme's
 * own refresh has passed) before the answer comes. Then, on Analytics,
 * Nodes, Packets and Home at 375x560 (touch, real taps) and 1280x800:
 *
 *  1. The server's answer changes nothing drawn (an empty one; one that
 *     restates the page's own accent and site name): no theme-changed and no
 *     theme-refresh follow it, every element marked before it is the same
 *     object after it, and what the reader opened (a node's pane or page) is still open. The Packets table follows
 *     the live feed, so its rows are left out of the comparison.
 *  2. A server theme that differs (another accent, another site name, and
 *     the fixture server's own palette, which is not the stylesheet's):
 *     the new colour and name are on the page, and the page redraws once.
 *  3. A theme answer that adds only the Home text (no colour, no name):
 *     Home still shows it, the other pages get no refresh.
 *  4. Home's logo box (home-hero--pending, kept empty while a custom logo is
 *     expected) is let go when the answer fails, is empty or changes nothing
 *     drawn.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-2044-one-theme-refresh-e2e.js
 */
'use strict';
const assert = require('assert');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();
const { tapWhenSettled } = require('./tests/e2e-tap');
const { waitThemeSettled } = require('./tests/e2e-theme-settled');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const HOLD_MS = 1500;

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + '\n     ' + String(e && e.stack || e).split('\n').slice(0, 10).join('\n     ')); }
}

const VIEWPORTS = [
  { label: '375x560', opts: { viewport: { width: 375, height: 560 }, isMobile: true, hasTouch: true }, phone: true },
  { label: '1280x800', opts: { viewport: { width: 1280, height: 800 } }, phone: false },
];

// Each page: where it is, what shows it is drawn, and what the reader opens.
const PAGES = [
  { name: 'Analytics', hash: '#/analytics', ready: '#analyticsContent .stats-grid, #analyticsContent table, #analyticsContent .analytics-card' },
  { name: 'Nodes', hash: '#/nodes', ready: '#nodesTable tbody tr[data-key]',
    open: { tap: '#nodesTable tbody tr[data-key]', shown: '.node-detail', shownPhone: '#nodeFullBody .node-full-card' } },
  { name: 'Packets', hash: '#/packets', ready: '.data-table thead' },
  { name: 'Home', hash: '#/home', ready: '.home-hero' },
];

async function themeAnswer(base, patch) {
  const t = await (await fetch(base + '/api/config/theme')).json();
  return patch ? patch(JSON.parse(JSON.stringify(t))) : t;
}

// Answers that change nothing drawn. The fixture server's own theme is not one
// of them: its palette differs from the stylesheet's, and that redraws.
const SAME = [
  { name: 'an answer with no theme settings', answer: async () => ({}) },
  { name: 'an answer that restates the page\'s accent and site name', answer: async (browser, vp) => {
    const ctx = await browser.newContext(vp.opts);
    try {
      const page = await ctx.newPage();
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      await waitThemeSettled(page);
      const css = await page.evaluate(() => {
        const cs = getComputedStyle(document.documentElement);
        return { accent: cs.getPropertyValue('--accent').trim(), accentHover: cs.getPropertyValue('--accent-hover').trim() };
      });
      return { theme: css, branding: { siteName: 'CoreScope' } };
    } finally { await ctx.close(); }
  } },
];

// how: 'abort' (the request fails), 500 (a server error) or undefined (answer
// with `answer`, or the server's own when that is null). brandLogo stamps
// <html data-brand-logo> as the server does when its config names a logo.
async function newPage(browser, vp, answer, how, brandLogo) {
  const ctx = await browser.newContext(vp.opts);
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  let answered = false;
  await page.route('**/api/config/theme*', async (route) => {
    await new Promise((r) => setTimeout(r, HOLD_MS));
    answered = true;
    if (how === 'abort') await route.abort('failed');
    else if (how === 500) await route.fulfill({ status: 500, body: 'boom' });
    else if (answer) await route.fulfill({ json: answer }); else await route.continue();
  });
  if (brandLogo) {
    // As cmd/server stampBrandLogo does to the served index.html.
    await page.route((u) => u.origin === new URL(BASE).origin && (u.pathname === '/' || u.pathname === '/index.html'), async (route) => {
      const res = await route.fetch();
      await route.fulfill({ response: res, body: (await res.text()).replace('<html', '<html data-brand-logo') });
    });
  }
  await page.addInitScript(() => {
    try { localStorage.setItem('meshcore-user-level', 'experienced'); localStorage.setItem('meshcore-time-window', '525600'); } catch (_) {}
    window.__ev = [];
    for (const n of ['theme-changed', 'theme-refresh']) window.addEventListener(n, () => window.__ev.push(n));
  });
  return { ctx, page, errors, answered: () => answered };
}

// Marks every element under #app but the rows of a table body (Packets'
// rows follow the live feed, not the theme), so a redraw shows as detached marks.
const markAll = (page) => page.evaluate(() => {
  const all = Array.from(document.querySelectorAll('#app *')).filter((el) => !el.closest('tbody') || el.tagName === 'TBODY');
  window.__marked = all;
  return all.length;
});
const detachedCount = (page) => page.evaluate(() => window.__marked.filter((el) => !el.isConnected).length);

const openSel = (pg, vp) => (vp.phone && pg.open.shownPhone) || pg.open.shown;

async function readyPage(page, pg, vp) {
  await page.goto(BASE + '/' + pg.hash, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(pg.ready.split(',')[0].trim() === '' ? 'body' : pg.ready);
  // The boot theme's own refresh passes first (it is before the page is ready).
  await page.waitForFunction(() => window.__ev.includes('theme-refresh'));
  if (pg.open) {
    if (vp.phone) await tapWhenSettled(page, pg.open.tap, { minHeight: 28 }); else await page.locator(pg.open.tap).first().click();
    await page.waitForSelector(openSel(pg, vp));
  }
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox', '--disable-gpu'] });
  console.log('#2044 one theme refresh E2E against ' + BASE);
  for (const vp of VIEWPORTS) {
    for (const pg of PAGES) {
      const tag = `${pg.name} @${vp.label}`;
      for (const variant of SAME) {
        await step(`${tag}: ${variant.name}: nothing redraws and what is open stays open`, async () => {
          const answer = await variant.answer(browser, vp);
          const { ctx, page, errors, answered } = await newPage(browser, vp, answer);
          try {
            await readyPage(page, pg, vp);
            assert.strictEqual(answered(), false, 'set-up: the page was ready before the theme answer');
            await markAll(page);
            const before = await page.evaluate(() => window.__ev.length);
            await page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone);
            await waitThemeSettled(page);
            const after = await page.evaluate(() => window.__ev.slice());
            assert.deepStrictEqual(after.slice(before), [], 'events after the answer: ' + after.slice(before).join(','));
            assert.strictEqual(await detachedCount(page), 0, 'elements on screen were replaced');
            if (pg.open) assert.ok(await page.locator(openSel(pg, vp)).first().isVisible(), 'the open part closed');
            assert.deepStrictEqual(errors, []);
          } finally { await ctx.close(); }
        });
      }
      await step(`${tag}: a theme that differs shows its colour and name`, async () => {
        const answer = await themeAnswer(BASE, (t) => { t.theme.accent = '#ff00aa'; t.branding.siteName = 'Differs 2044'; return t; });
        const { ctx, page, errors } = await newPage(browser, vp, answer);
        try {
          await readyPage(page, pg, vp);
          await page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone);
          await waitThemeSettled(page);
          const got = await page.evaluate(() => ({
            accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim().toLowerCase(),
            brand: document.title,
            ev: window.__ev.filter((n) => n === 'theme-changed').length,
          }));
          assert.strictEqual(got.accent, '#ff00aa');
          assert.ok(/Differs 2044/.test(got.brand), 'title: ' + got.brand);
          assert.ok(got.ev >= 2, 'theme-changed came for the boot theme and for the answer: ' + got.ev);
          assert.deepStrictEqual(errors, []);
        } finally { await ctx.close(); }
      });
    }
    // Review F1: Home keeps its logo box empty (home-hero--pending) while the
    // server's branding is not in and a custom logo is expected. An answer
    // that fails, is empty or changes nothing drawn sends no theme-changed,
    // so Home must be told by customizer-init-done that the wait is over.
    const NO_LOGO = [
      { name: 'the request fails', how: 'abort' },
      { name: 'the server answers 500', how: 500 },
      { name: 'the answer is empty', answer: async () => ({}) },
      { name: 'the answer restates the accent and site name', answer: SAME[1].answer },
    ];
    for (const v of NO_LOGO) {
      await step(`Home @${vp.label}: logo expected (data-brand-logo), ${v.name}: the logo is shown after the answer`, async () => {
        const answer = v.answer ? await v.answer(browser, vp) : null;
        const { ctx, page, errors } = await newPage(browser, vp, answer, v.how, true);
        try {
          await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
          await page.waitForSelector('.home-hero');
          assert.ok(await page.locator('.home-hero.home-hero--pending').count(), 'set-up: the logo box is empty while the answer is held');
          await page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone);
          await waitThemeSettled(page);
          const got = await page.evaluate(() => {
            const hero = document.querySelector('.home-hero');
            const svg = hero.querySelector('svg.home-hero-logo');
            const r = svg && svg.getBoundingClientRect();
            return { pending: hero.classList.contains('home-hero--pending'), vis: svg ? getComputedStyle(svg).visibility : 'no svg', h: r ? r.height : 0 };
          });
          assert.strictEqual(got.pending, false, 'home-hero--pending is still set');
          assert.strictEqual(got.vis, 'visible');
          assert.ok(got.h > 0, 'the logo has no height');
          assert.deepStrictEqual(errors, []);
        } finally { await ctx.close(); }
      });
    }
    // Review of PR 2051 (round 2): Live sets layout variables on <html> (its
    // rail, the VCR bar, the credit height) and a reader stars a node before
    // the held answer comes. Neither is drawn by the theme, so a quiet answer
    // costs Nodes nothing: the row the reader starred is the same element and
    // theme-changed has been sent once, for the boot theme.
    const LIVE_TO_NODES = async (answer) => {
      const { ctx, page, errors } = await newPage(browser, vp, answer);
      try {
        await page.goto(BASE + '/#/live', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('.live-page');
        await page.waitForFunction(() => window.__ev.includes('theme-refresh'));
        await page.evaluate(() => { location.hash = '#/nodes'; });
        await page.waitForSelector('#nodesTable tbody tr[data-key] .fav-star');
        const key = await page.locator('#nodesTable tbody tr[data-key]').first().getAttribute('data-key');
        const star = page.locator('#nodesTable tbody tr[data-key="' + key + '"] .fav-star');
        if (vp.phone) await tapWhenSettled(page, '#nodesTable tbody tr[data-key="' + key + '"] .fav-star', { minHeight: 20 }); else await star.click();
        await page.waitForFunction((k) => document.querySelector('#nodesTable tbody tr[data-key="' + k + '"] .fav-star.on') !== null, key);
        await page.evaluate((k) => { window.__row = document.querySelector('#nodesTable tbody tr[data-key="' + k + '"]'); }, key);
        const before = await page.evaluate(() => window.__ev.length);
        await page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone);
        await waitThemeSettled(page);
        return { page, errors, before, key, ctx };
      } catch (e) { await ctx.close(); throw e; }
    };
    await step(`Live to Nodes @${vp.label}: a quiet answer after a star keeps the row and sends one theme-changed`, async () => {
      const r = await LIVE_TO_NODES({});
      try {
        const got = await r.page.evaluate(() => ({ ev: window.__ev.slice(), same: window.__row.isConnected, on: window.__row.querySelector('.fav-star.on') !== null }));
        assert.deepStrictEqual(got.ev.slice(r.before), [], 'events after the answer: ' + got.ev.slice(r.before).join(','));
        assert.strictEqual(got.ev.filter((n) => n === 'theme-changed').length, 1, 'theme-changed: ' + got.ev.join(','));
        assert.ok(got.same, 'the starred row was replaced');
        assert.ok(got.on, 'the star is gone');
        assert.deepStrictEqual(r.errors, []);
      } finally { await r.ctx.close(); }
    });
    await step(`Live to Nodes @${vp.label}: a real accent change still redraws the list`, async () => {
      const answer = await themeAnswer(BASE, (t) => { t.theme.accent = '#ff00aa'; return t; });
      const r = await LIVE_TO_NODES(answer);
      try {
        await r.page.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim().toLowerCase() === '#ff00aa');
        const got = await r.page.evaluate(() => window.__ev.slice(0));
        assert.ok(got.slice(r.before).includes('theme-changed'), 'no theme-changed after the answer: ' + got.join(','));
        await r.page.waitForFunction(() => !window.__row.isConnected);
        assert.deepStrictEqual(r.errors, []);
      } finally { await r.ctx.close(); }
    });
    await step(`Home @${vp.label}: only the Home text differs: Home shows it, Analytics gets no refresh`, async () => {
      const answer = { home: { heroTitle: 'Hero 2044' } };
      const home = await newPage(browser, vp, answer);
      try {
        await readyPage(home.page, PAGES[3], vp);
        await home.page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone);
        await waitThemeSettled(home.page);
        await home.page.waitForFunction(() => /Hero 2044/.test(document.querySelector('.home-hero h1')?.textContent || ''));
      } finally { await home.ctx.close(); }
      const an = await newPage(browser, vp, answer);
      try {
        await readyPage(an.page, PAGES[0], vp);
        await markAll(an.page);
        const before = await an.page.evaluate(() => window.__ev.length);
        await an.page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone);
        await waitThemeSettled(an.page);
        assert.deepStrictEqual((await an.page.evaluate(() => window.__ev.slice())).slice(before), []);
        assert.strictEqual(await detachedCount(an.page), 0);
      } finally { await an.ctx.close(); }
    });
  }
  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
