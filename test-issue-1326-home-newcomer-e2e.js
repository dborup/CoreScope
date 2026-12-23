#!/usr/bin/env node
/**
 * E2E (#1326 M1): Home's "Find your area" on the cold start, on a real Go
 * server.
 *
 * The suite starts its own server (CORESCOPE_SERVER_BIN, tests/e2e-1055-live.js
 * harness) on a migrated copy of test-fixtures/e2e-fixture.db seeded with
 * test-fixtures/seed-1039-home-area-nodes.sql, with a long site name, a red
 * and green operator theme and the Live seasonal overlay on (the Christmas
 * setup). A second server has dagi.enabled false. Nothing leaves the
 * machine.
 *
 * Asserts:
 *   1. At 375x560 and 360x640 (touch) and 1280x800, cold start with no saved
 *      level: the block (#homeArea) mounts above the chooser; its field, Find
 *      and both chooser buttons are inside the viewport, below the top bar
 *      and above the bottom nav, with no scrolling and no sideways scroll;
 *      each is at least 44x44. On a phone the field's bottom edge is in the
 *      top half of the screen, so a keyboard over the lower half never hides
 *      it. Home has made no DAGI request; a tap on the field loads
 *      /api/config/dagi once and sends no area request. The block is still
 *      there after the boot theme-refresh.
 *   2. Phone, real taps: 8000 then Find shows the card with exactly one
 *      dagi-area request and #/home?postnr=8000; scrolled to the end, both
 *      chooser buttons clear the bottom nav; "I'm new" keeps the card (in
 *      the hero) with no second request.
 *   3. Phone, real taps: "I know what I'm doing" is one tap from a cold
 *      start straight to Home, with no DAGI request.
 *   4. A cold #/home?postnr=8000 still shows the card above the chooser
 *      with one request.
 *   5. The customizer's site name (the chooser title, a theme-refresh) is
 *      updated in place and keeps the block with its typed text.
 *   6. Light and dark at 375x560 and 1280x800: axe (wcag2a, wcag2aa) finds
 *      nothing in the block or the chooser; screenshots.
 *   7. dagi.enabled false: no block, the chooser as on master (full-size
 *      buttons on two rows), no DAGI request.
 *   8. No console errors.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-issue-1326-home-newcomer-e2e.js
 * Optional: E2E_PORT_BASE (default 13900) is the first port tried;
 * E2E_FIXTURE_DB is the fixture to copy; SCREENSHOT_DIR writes screenshots.
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { AxeBuilder } = require('@axe-core/playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');
const { requiredFile, stop, startServer } = require('./tests/e2e-1055-live');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const SEED = 'test-fixtures/seed-1039-home-area-nodes.sql';
const SITE = 'MeshCore Danmark Analyzer';
const CONFIG = {
  branding: { siteName: SITE },
  theme: { accent: '#b3152b', accentHover: '#d42a41' },
  themeDark: { accent: '#e8475c', accentHover: '#ff6b7d' },
  live: { seasonal: { enabled: true, snow: { enabled: true } } },
};
const PHONES = [{ width: 375, height: 560 }, { width: 360, height: 640 }];
const PHONE = PHONES[0];
const DESKTOP = { width: 1280, height: 800 };
const isPhone = (vp) => vp.width < 600;
const vpName = (vp) => vp.width + 'x' + vp.height;

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

function watch(page) {
  const t = { area: [], config: 0 };
  page.on('request', r => {
    const u = new URL(r.url());
    if (u.pathname === '/api/analytics/dagi-area') t.area.push(u.search);
    if (u.pathname === '/api/config/dagi') t.config++;
  });
  return t;
}

const hashParams = (page) => page.evaluate(() => Object.fromEntries(new URLSearchParams(location.hash.split('?')[1] || '')));
const settle = (page, ms) => page.waitForTimeout(ms);

async function context(browser, base, viewport, opts) {
  const o = opts || {};
  const ctx = await browser.newContext({ viewport, hasTouch: isPhone(viewport), isMobile: isPhone(viewport), baseURL: base });
  await ctx.addInitScript(([level, theme]) => {
    try {
      if (level) localStorage.setItem('meshcore-user-level', level);
      if (theme) localStorage.setItem('meshcore-theme', theme);
    } catch (_) { /* storage blocked */ }
  }, [o.level || '', o.theme || '']);
  return ctx;
}

async function waitCard(page, title) {
  await page.waitForFunction((t) => {
    const e = document.querySelector('#homeAreaCard:not([hidden]) .home-area-title');
    return e && e.textContent === t;
  }, title, { timeout: 15000 });
}

// Every finite animation (the page-enter fade) has ended.
async function animationsDone(page) {
  await page.evaluate(() => Promise.all(document.getAnimations()
    .filter(a => a.effect && a.effect.getComputedTiming().iterations !== Infinity)
    .map(a => a.finished.catch(() => {}))));
}

/** The cold-start screen's boxes: the controls, the top bar, the bottom
 *  nav (when it shows) and the scroll state. */
function coldBoxes(page) {
  return page.evaluate(() => {
    const box = (sel) => { const e = document.querySelector(sel); if (!e) return null; const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, w: r.width, h: r.height }; };
    const nav = document.querySelector('.bottom-nav');
    const navShown = !!nav && getComputedStyle(nav).display !== 'none' && nav.getBoundingClientRect().height > 0;
    const header = document.querySelector('.top-nav') || document.querySelector('header') || document.querySelector('nav');
    return {
      field: box('#homeAreaInput'), find: box('.home-area-find'), heading: box('#homeAreaTitle'),
      area: box('#homeArea'), chooser: box('.home-chooser'),
      neu: box('#chooseNew'), exp: box('#chooseExp'),
      headerBottom: header ? header.getBoundingClientRect().bottom : 0,
      navTop: navShown ? nav.getBoundingClientRect().top : innerHeight,
      scrollY: scrollY, innerHeight: innerHeight,
      scrollW: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
    };
  });
}

async function coldScreenFits(page, vp, label) {
  const b = await coldBoxes(page);
  assert.equal(b.scrollY, 0, label + ': the page is not scrolled');
  assert(b.scrollW <= vp.width, label + ': the page is ' + b.scrollW + ' px wide');
  assert(b.area && b.chooser, label + ': block and chooser shown');
  assert(b.area.bottom <= b.chooser.top + 0.5, label + ': the block is above the chooser ' + JSON.stringify([b.area, b.chooser]));
  for (const k of ['field', 'find', 'neu', 'exp']) {
    const r = b[k];
    assert(r, label + ': ' + k + ' missing');
    assert(r.top >= b.headerBottom - 0.5 && r.bottom <= b.navTop + 0.5 && r.left >= 0 && r.right <= vp.width,
      label + ': ' + k + ' is not fully on screen above the bottom nav ' + JSON.stringify({ r, headerBottom: b.headerBottom, navTop: b.navTop }));
    assert(r.w >= 44 && r.h >= 44, label + ': ' + k + ' is ' + r.w + 'x' + r.h);
  }
  if (isPhone(vp)) {
    // A phone keyboard covers about the lower half: the field stays above it.
    assert(b.field.bottom <= vp.height / 2, label + ': the field ends at ' + b.field.bottom + ', under a keyboard over the lower half');
  }
  return b;
}

async function axeClean(page, label) {
  await animationsDone(page);
  const r = await new AxeBuilder({ page }).include('#homeArea').include('.home-chooser').withTags(['wcag2a', 'wcag2aa']).analyze();
  const v = r.violations.map(x => x.id + ' (' + x.nodes.length + '): ' + x.nodes.map(n => n.target.join(' ')).slice(0, 3).join(', '));
  assert.deepEqual(v, [], label + ' axe violations');
  assert(r.passes.length > 0, label + ': axe saw nothing (false-clean)');
}

async function shot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, name + '.png') });
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1326-'));
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  const errors = [];
  const servers = [];
  const track = (page) => page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  try {
    const on = await startServer(serverBin, path.join(scratch, 'on'), {}, SEED, CONFIG);
    servers.push(on);
    const BASE = on.base;
    console.log('\n#1326 M1 — Home: Find your area on the cold start (' + BASE + ')\n');

    for (const vp of [...PHONES, DESKTOP]) {
      await step(vpName(vp) + ', cold #/home: the field, Find and both chooser buttons on screen, no DAGI request until the field is touched', async () => {
        const ctx = await context(browser, BASE, vp);
        const page = await ctx.newPage();
        track(page);
        const t = watch(page);
        await page.goto('/#/home');
        await page.waitForSelector('#chooseNew');
        await page.waitForSelector('#homeAreaInput', { timeout: 15000 });
        // Past the boot theme-refresh (~0.3-0.4 s): the block stays.
        await settle(page, 800);
        await animationsDone(page);
        assert.equal(await page.evaluate(() => document.querySelectorAll('#homeArea').length), 1, 'one block after the boot refresh');
        assert.equal(await page.inputValue('#homeAreaInput'), '', 'the field is empty');
        assert.equal(await page.evaluate(() => document.getElementById('homeAreaCard').hidden), true, 'no card');
        await coldScreenFits(page, vp, vpName(vp));
        await shot(page, 'cold-' + vpName(vp));
        assert.deepEqual([t.area.length, t.config], [0, 0], 'Home made a DAGI request before the field was touched');
        if (isPhone(vp)) await tapWhenSettled(page, '#homeAreaInput');
        else await page.click('#homeAreaInput');
        await page.waitForFunction(() => document.activeElement && document.activeElement.id === 'homeAreaInput');
        await settle(page, 300);
        assert.deepEqual([t.area.length, t.config], [0, 1], 'focus loads the config once and sends no area request');
        if (isPhone(vp)) {
          const fb = await page.evaluate(() => document.getElementById('homeAreaInput').getBoundingClientRect().bottom);
          assert(fb > 0 && fb <= vp.height / 2, 'the focused field ends at ' + fb);
        }
        assert.equal(await page.evaluate(() => localStorage.getItem('meshcore-user-level')), null, 'the chooser is still unanswered');
        await ctx.close();
      });
    }

    await step('phone, real taps: 8000 then Find shows the card with one request; "I’m new" keeps it', async () => {
      const ctx = await context(browser, BASE, PHONE);
      const page = await ctx.newPage();
      track(page);
      const t = watch(page);
      await page.goto('/#/home');
      await page.waitForSelector('#homeAreaInput', { timeout: 15000 });
      await tapWhenSettled(page, '#homeAreaInput');
      await page.keyboard.type('8000');
      await page.waitForFunction(() => document.getElementById('homeAreaHint').textContent === '8000 Aarhus C');
      assert.deepEqual(t.area, [], 'typing sends nothing');
      await tapWhenSettled(page, '.home-area-find');
      await waitCard(page, '8000 Aarhus C');
      assert.deepEqual(t.area, ['?postnr=8000']);
      assert.equal((await hashParams(page)).postnr, '8000');
      assert.equal(await page.evaluate(() => document.getElementById('homeAreaHint').textContent), 'Showing 8000 Aarhus C');
      assert(await page.evaluate(() => !!document.querySelector('.home-chooser')), 'the chooser stays below');
      await shot(page, 'card-on-chooser-375x560');
      // Below the card now: scrolled to the end, both buttons clear the
      // bottom nav.
      // The long site name comes after the first draw and wraps the title: the
      // page must have its final height before the scroll to its end.
      await page.waitForFunction((t) => document.querySelector('.home-chooser h1').textContent === t, 'Welcome to ' + SITE, { timeout: 10000 });
      await page.evaluate(() => window.scrollTo(0, document.scrollingElement.scrollHeight));
      await settle(page, 300);
      const end = await coldBoxes(page);
      assert(end.neu.bottom <= end.navTop && end.exp.bottom <= end.navTop,
        'at the end of the page a chooser button is under the bottom nav ' + JSON.stringify([end.neu, end.exp, end.navTop]));
      await tapWhenSettled(page, '#chooseNew');
      await page.waitForSelector('.home-hero #homeArea', { timeout: 15000 });
      await waitCard(page, '8000 Aarhus C');
      await settle(page, 300);
      assert.deepEqual(t.area, ['?postnr=8000'], 'the card comes back without a second request');
      assert.equal(await page.evaluate(() => localStorage.getItem('meshcore-user-level')), 'new');
      assert.equal(await page.inputValue('#homeAreaInput'), '8000');
      await ctx.close();
    });

    for (const vp of PHONES) {
      await step(vpName(vp) + ', real tap: "I know what I’m doing" is one tap to Home, no DAGI request', async () => {
        const ctx = await context(browser, BASE, vp);
        const page = await ctx.newPage();
        track(page);
        const t = watch(page);
        await page.goto('/#/home');
        await page.waitForSelector('#homeAreaInput', { timeout: 15000 });
        await tapWhenSettled(page, '#chooseExp');
        await page.waitForSelector('#homeSearch');
        assert.equal(await page.evaluate(() => localStorage.getItem('meshcore-user-level')), 'experienced');
        assert.equal(await page.evaluate(() => !!document.querySelector('.home-chooser')), false);
        await settle(page, 300);
        assert.deepEqual([t.area.length, t.config], [0, 0]);
        await ctx.close();
      });
    }

    await step('phone, cold #/home?postnr=8000: the card above the chooser, one request', async () => {
      const ctx = await context(browser, BASE, PHONE);
      const page = await ctx.newPage();
      track(page);
      const t = watch(page);
      await page.goto('/#/home?postnr=8000');
      await waitCard(page, '8000 Aarhus C');
      const pos = await page.evaluate(() => ({
        card: document.getElementById('homeAreaCard').getBoundingClientRect().bottom,
        chooser: document.querySelector('.home-chooser').getBoundingClientRect().top,
      }));
      assert(pos.card <= pos.chooser, JSON.stringify(pos));
      assert.deepEqual(t.area, ['?postnr=8000']);
      assert.equal(await page.inputValue('#homeAreaInput'), '8000');
      await ctx.close();
    });

    await step('the customizer’s site name changes the chooser title in place and keeps the block and its text', async () => {
      const ctx = await context(browser, BASE, PHONE);
      const page = await ctx.newPage();
      track(page);
      await page.goto('/#/home');
      await page.waitForSelector('#homeAreaInput', { timeout: 15000 });
      // The server's branding comes with the boot theme-refresh.
      await page.waitForFunction((t) => document.querySelector('.home-chooser h1').textContent === t, 'Welcome to ' + SITE, { timeout: 10000 });
      await tapWhenSettled(page, '#homeAreaInput');
      await page.keyboard.type('80');
      await page.evaluate(() => {
        window.__block1326 = document.getElementById('homeArea');
        window.SITE_CONFIG = window.SITE_CONFIG || {};
        window.SITE_CONFIG.branding = Object.assign({}, window.SITE_CONFIG.branding, { siteName: 'Mesh Test' });
        window.dispatchEvent(new Event('theme-refresh'));
      });
      await page.waitForFunction(() => document.querySelector('.home-chooser h1').textContent === 'Welcome to Mesh Test');
      assert.equal(await page.evaluate(() => document.getElementById('homeArea') === window.__block1326), true, 'the same block');
      assert.equal(await page.inputValue('#homeAreaInput'), '80');
      assert.equal(await page.evaluate(() => document.getElementById('homeAreaHint').textContent), 'Enter a postnummer (4 digits)');
      await ctx.close();
    });

    for (const theme of ['light', 'dark']) {
      for (const vp of [PHONE, DESKTOP]) {
        await step(vpName(vp) + ' ' + theme + ': axe finds nothing in the block or the chooser', async () => {
          const ctx = await context(browser, BASE, vp, { theme });
          const page = await ctx.newPage();
          track(page);
          await page.goto('/#/home');
          await page.waitForSelector('#homeAreaInput', { timeout: 15000 });
          await settle(page, 600);
          assert.equal(await page.evaluate(() => document.documentElement.getAttribute('data-theme')), theme);
          await axeClean(page, vpName(vp) + ' ' + theme);
          await shot(page, 'cold-' + vpName(vp) + '-' + theme);
          await ctx.close();
        });
      }
    }

    // One server at a time (see test-issue-1039-home-area-e2e.js).
    await stop(on.child);
    const off = await startServer(serverBin, path.join(scratch, 'off'), {}, SEED, Object.assign({}, CONFIG, { dagi: { enabled: false } }));
    servers.push(off);
    for (const vp of [PHONE, DESKTOP]) {
      await step(vpName(vp) + ', dagi.enabled false: no block, the chooser as on master, no DAGI request', async () => {
        const ctx = await context(browser, off.base, vp);
        const page = await ctx.newPage();
        track(page);
        const t = watch(page);
        await page.goto('/#/home');
        await page.waitForSelector('#chooseNew');
        await page.waitForFunction(() => window.MC_DAGI === false);
        await settle(page, 600);
        assert.equal(await page.evaluate(() => !!document.getElementById('homeArea')), false);
        const s = await page.evaluate(() => {
          const btn = getComputedStyle(document.getElementById('chooseNew'));
          const a = document.getElementById('chooseNew').getBoundingClientRect();
          const b = document.getElementById('chooseExp').getBoundingClientRect();
          return { padding: btn.paddingTop + ' ' + btn.paddingLeft, minWidth: btn.minWidth, stacked: b.top >= a.bottom, p: getComputedStyle(document.querySelector('.home-chooser p')).marginBottom };
        });
        // On master the two buttons wrap onto two rows at both widths.
        assert.deepEqual(s, { padding: '24px 28px', minWidth: '200px', stacked: true, p: '32px' }, 'the master chooser');
        assert.deepEqual([t.area.length, t.config], [0, 0]);
        await shot(page, 'dagi-off-' + vpName(vp));
        await ctx.close();
      });
    }

    await step('no console errors', async () => {
      assert.deepEqual(errors.filter(e => !/favicon|ERR_ABORTED/.test(e)), []);
    });
  } finally {
    await browser.close();
    for (const s of servers) await stop(s.child);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
