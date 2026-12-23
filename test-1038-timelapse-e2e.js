#!/usr/bin/env node
/**
 * E2E (#1038 M6): Download timelapse in the map time machine and on the
 * Analytics Growth tab, and the GIF it hands out, on a real Go server with
 * share.growth.enabled on.
 *
 * The suite starts its own server (CORESCOPE_SERVER_BIN, the
 * tests/e2e-area-share-server.js harness) on a migrated copy of
 * test-fixtures/e2e-fixture.db (or E2E_FIXTURE_DB) with
 * `share.growth.enabled: true`; a second server has it off. Nothing leaves
 * the machine.
 *
 * Asserts, from a cold start on Home with real clicks (1280x800 mouse) and
 * real taps (375x560 touch), each in light and dark:
 *   1. Map, then the time machine button: the panel's Download timelapse
 *      link is in its header, names itself, and hands out
 *      /api/analytics/growth/timelapse.gif?step=month (the time machine
 *      opens by month); Week moves it to step=week, Day to step=day
 *      (#1460), the Foreign box adds foreign=1. On a phone it is a 44 px
 *      target and the page has no sideways scroll.
 *   2. Analytics, then Growth: Download timelapse beside Share hands out
 *      the default range's GIF, ?range=90d&step=day (#1460); the foreign
 *      toggle adds foreign=1; a scope deep link hands out that scope. 44 px
 *      target, no sideways scroll on a phone. (test-1460-timelapse-settings-
 *      e2e.js covers the node types and the other ranges.)
 *   3. A click or tap on either downloads the GIF under the server's file
 *      name, and the link answers 200 image/gif: a GIF89a, 1080x1080,
 *      looping, a cache hit the second time. The server's copy of the
 *      fixture gets test-fixtures/seed-1038-m6-timelapse-nodes.sql: two
 *      Danish nodes from May 2026 and a foreign one in Flensburg, inside
 *      the map frame. The fixture's own nodes are in California, first
 *      heard in March 2026, outside the frame: neither drawn nor counted
 *      (PR #1442 owner decision), so the GIF starts in May 2026 with
 *      foreign=1 too, one frame per month or week, and foreign=1 adds the
 *      Flensburg dot.
 *   4. With share.growth off, neither link is shown and the GIF is 404.
 *   5. No console errors.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-1038-timelapse-e2e.js
 * Optional: E2E_PORT_BASE (default 17960), E2E_FIXTURE_DB, SCREENSHOT_DIR.
 * Needs the sqlite3 CLI (the seed), as the #1055 suites.
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { requiredFile, stop, startServer } = require('./tests/e2e-area-share-server');
const { tapWhenSettled } = require('./tests/e2e-tap');
const { openFromNav } = require('./tests/e2e-nav');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const PORT_BASE = Number(process.env.E2E_PORT_BASE || 17960);
const GIF = '/api/analytics/growth/timelapse.gif';
const SEED = 'test-fixtures/seed-1038-m6-timelapse-nodes.sql';
// Months and ISO weeks from May 2026 (the seed's first heard inside the
// map frame, Monday 4 May) to now, UTC; at most 104 frames.
const NOW = new Date();
const MONTHS = (NOW.getUTCFullYear() - 2026) * 12 + NOW.getUTCMonth() - 4 + 1;
const DAY = 86400000;
const TODAY = Math.floor(NOW.getTime() / DAY);
const WEEKS = Math.min(104, Math.floor((TODAY - (TODAY + 3) % 7 - Date.UTC(2026, 4, 4) / DAY) / 7) + 1);

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

// gifInfo checks bytes are an animated GIF89a and returns its size and
// frame count (image descriptors, 0x2C after a block boundary, counted by
// walking the blocks).
function gifInfo(buf) {
  assert.equal(buf.slice(0, 6).toString('latin1'), 'GIF89a', 'not a GIF89a');
  const w = buf.readUInt16LE(6), h = buf.readUInt16LE(8);
  let i = 13 + (buf[10] & 0x80 ? 3 * (1 << ((buf[10] & 7) + 1)) : 0);
  let frames = 0, loops = false;
  const skipBlocks = () => { while (buf[i] !== 0) i += buf[i] + 1; i++; };
  for (;;) {
    const b = buf[i++];
    if (b === 0x3B) break;
    if (b === 0x21) {
      const label = buf[i++];
      if (label === 0xFF && buf.slice(i + 1, i + 12).toString('latin1') === 'NETSCAPE2.0') loops = true;
      skipBlocks();
    } else if (b === 0x2C) {
      frames++;
      const packed = buf[i + 8];
      i += 9 + (packed & 0x80 ? 3 * (1 << ((packed & 7) + 1)) : 0) + 1;
      skipBlocks();
    } else throw new Error('bad GIF block ' + b + ' at ' + (i - 1));
  }
  return { w, h, frames, loops };
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1038-m6-'));
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  const errors = [];
  let server = null;
  try {
    server = await startServer(serverBin, path.join(scratch, 'on'), false, PORT_BASE, { growth: { enabled: true } }, SEED);
    const BASE = server.base;
    console.log('\n#1038 M6 — Download timelapse (' + BASE + ')\n');

    async function cold(viewport, touch, theme, base) {
      const ctx = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch, colorScheme: theme, acceptDownloads: true, deviceScaleFactor: 1 });
      await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/i, (route) => route.fulfill({ status: 204, body: '' }));
      await ctx.addInitScript(() => {
        try {
          ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
            .forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
        } catch (_) {}
      });
      const page = await ctx.newPage();
      page.setDefaultTimeout(20000);
      page.on('console', (m) => { if (m.type() === 'error' && !/tile|net::ERR|Failed to load resource/i.test(m.text())) errors.push(m.text()); });
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.goto((base || BASE) + '/#/home', { waitUntil: 'domcontentloaded' });
      assert.equal(await page.evaluate(() => document.documentElement.getAttribute('data-theme')), theme, 'theme');
      return { ctx, page };
    }
    const press = (page, touch, sel) => (touch ? tapWhenSettled(page, sel) : page.click(sel));
    const href = (page, sel) => page.getAttribute(sel, 'href');
    const sideways = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    async function box44(page, sel) {
      const b = await page.locator(sel).boundingBox();
      assert(b && b.width >= 44 && b.height >= 44, sel + ' target ' + JSON.stringify(b));
    }
    // download clicks or taps sel and returns the saved file's name and bytes.
    async function download(page, touch, sel) {
      const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 30000 }), press(page, touch, sel)]);
      const file = await dl.path();
      return { name: dl.suggestedFilename(), bytes: fs.readFileSync(file) };
    }
    async function shot(page, name) {
      if (!SHOTS) return;
      fs.mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: path.join(SHOTS, name + '.png') });
    }

    async function openTimeMachine(page, touch) {
      if (touch) await tapWhenSettled(page, '.bottom-nav [data-route="map"]');
      else await page.click('.nav-link[data-route="map"]');
      await page.waitForSelector('[data-testid="tm-toggle"]', { state: 'visible' });
      await press(page, touch, '[data-testid="tm-toggle"]');
      await page.waitForSelector('[data-testid="tm-panel"]', { state: 'visible' });
      await page.waitForFunction(() => /\S/.test((document.querySelector('[data-testid="tm-date"]') || {}).textContent || ''));
    }
    async function openGrowth(page, touch) {
      if (touch) {
        await tapWhenSettled(page, '[data-bottom-nav-tab="more"]');
        await tapWhenSettled(page, '[data-bottom-nav-more-route="analytics"]');
        await page.waitForSelector('.tab-btn[data-tab="growth"]');
        await tapWhenSettled(page, '.tab-btn[data-tab="growth"]', { minHeight: 24 });
      } else {
        await openFromNav(page, 'analytics');
        await page.waitForSelector('.tab-btn[data-tab="growth"]');
        await page.click('.tab-btn[data-tab="growth"]');
      }
      await page.waitForSelector('.growth-an-timelapse', { state: 'visible' });
    }

    const TM = '[data-testid="tm-gif"]';
    const GT = '.growth-an-timelapse';
    let gifURL = '';
    for (const [w, h, touch] of [[1280, 800, false], [375, 560, true]]) {
      for (const theme of ['light', 'dark']) {
        const label = w + 'x' + h + ' ' + (touch ? 'touch' : 'mouse') + ' ' + theme;
        await step(label + ': the time machine hands out the GIF of its step and foreign toggle', async () => {
          const { ctx, page } = await cold({ width: w, height: h }, touch, theme);
          try {
            await openTimeMachine(page, touch);
            assert.equal(await page.getAttribute(TM, 'aria-label'), 'Download timelapse');
            assert(await page.$eval(TM, (a) => !!a.closest('.tm-head')), 'not in the panel header');
            assert.equal(await href(page, TM), BASE + GIF + '?step=month');
            await press(page, touch, '.tm-speed-btn[data-speed="week"]');
            assert.equal(await href(page, TM), BASE + GIF + '?step=week');
            await press(page, touch, '.tm-speed-btn[data-speed="day"]');
            assert.equal(await href(page, TM), BASE + GIF + '?step=day', 'a day step is a day GIF (#1460)');
            await press(page, touch, '.tm-foreign');
            assert.equal(await href(page, TM), BASE + GIF + '?step=day&foreign=1');
            await press(page, touch, '.tm-foreign');
            await press(page, touch, '.tm-speed-btn[data-speed="month"]');
            assert.equal(await href(page, TM), BASE + GIF + '?step=month');
            if (touch) await box44(page, TM);
            assert(await sideways(page) <= 0, 'sideways scroll');
            await shot(page, '1038-m6-timemachine-' + w + '-' + theme);
            // With Foreign on: the Flensburg node is drawn, the California
            // nodes (first heard in March) are outside the frame.
            await press(page, touch, '.tm-foreign');
            assert.equal(await href(page, TM), BASE + GIF + '?step=month&foreign=1');
            const { name, bytes } = await download(page, touch, TM);
            assert.equal(name, 'network-growth-month-foreign.gif');
            const info = gifInfo(bytes);
            assert.deepEqual([info.w, info.h, info.loops], [1080, 1080, true]);
            assert.equal(info.frames, MONTHS, 'one frame per month from May 2026, not from the California nodes\' March');
          } finally { await ctx.close(); }
        });

        await step(label + ': the Growth tab hands out the GIF of its scope and foreign toggle', async () => {
          const { ctx, page } = await cold({ width: w, height: h }, touch, theme);
          try {
            await openGrowth(page, touch);
            assert.equal((await page.textContent(GT)).trim(), 'Download timelapse');
            assert(await page.$eval(GT, (a) => !!a.parentElement.querySelector('.growth-an-share')), 'not beside Share');
            // #1460: the default range, 90 days, by day.
            assert.equal(await href(page, GT), BASE + GIF + '?range=90d&step=day');
            await press(page, touch, '.growth-an-foreign');
            assert.equal(await href(page, GT), BASE + GIF + '?range=90d&step=day&foreign=1');
            await press(page, touch, '.growth-an-foreign');
            assert.equal(await href(page, GT), BASE + GIF + '?range=90d&step=day');
            await page.locator(GT).scrollIntoViewIfNeeded();
            if (touch) await box44(page, GT);
            assert(await sideways(page) <= 0, 'sideways scroll');
            await shot(page, '1038-m6-growth-' + w + '-' + theme);
            const { name, bytes } = await download(page, touch, GT);
            assert.equal(name, 'network-growth-90d-day.gif');
            assert.equal(gifInfo(bytes).w, 1080);
            // The whole history by week (#1460: All is by week).
            await press(page, touch, '.growth-an-range-btn[data-range="all"]');
            gifURL = await href(page, GT);
            assert.equal(gifURL, BASE + GIF + '?step=week');
          } finally { await ctx.close(); }
        });
      }
    }

    await step('a scope deep link hands out the scope\'s GIF', async () => {
      const { ctx, page } = await cold({ width: 1280, height: 800 }, false, 'light');
      try {
        await page.goto(BASE + '/#/analytics?tab=growth&scope=region:1084&range=all', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector(GT, { state: 'visible' });
        assert.equal(await href(page, GT), BASE + GIF + '?scope=region%3A1084&step=week');
        const r = await fetch(await href(page, GT));
        assert.equal(r.status, 200);
        assert.equal(r.headers.get('content-disposition'), 'inline; filename="network-growth-region-1084-week.gif"');
        // PR #1442 review F4: with a scope, Include foreign nodes changes
        // nothing in the GIF, so the link and the server leave it out.
        await page.goto(BASE + '/#/analytics?tab=growth&scope=region:1084&range=all&foreign=1', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector(GT, { state: 'visible' });
        assert.equal(await page.getAttribute('.growth-an-foreign', 'aria-pressed'), 'true', 'the deep link did not turn foreign on');
        assert.equal(await href(page, GT), BASE + GIF + '?scope=region%3A1084&step=week');
        const f = await fetch(BASE + GIF + '?scope=region:1084&foreign=1');
        assert.equal(f.status, 200);
        assert.equal(f.headers.get('content-disposition'), 'inline; filename="network-growth-region-1084-week.gif"');
        assert.equal(f.headers.get('x-corescope-card'), 'hit', 'foreign=1 with a scope is the scope\'s own GIF');
      } finally { await ctx.close(); }
    });

    await step('the link answers 200 image/gif, a hit the second time; foreign nodes only with foreign=1, and only inside the frame', async () => {
      // The Growth tab's All link (#1460: its download above was the 90-day
      // GIF): rendered once a day, a hit the second time.
      await (await fetch(gifURL)).arrayBuffer();
      const r = await fetch(gifURL);
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('content-type'), 'image/gif');
      assert.equal(r.headers.get('x-corescope-card'), 'hit', 'rendered once a day');
      const plainBody = Buffer.from(await r.arrayBuffer());
      const plain = gifInfo(plainBody);
      assert.deepEqual([plain.w, plain.h, plain.loops], [1080, 1080, true]);
      assert.equal(plain.frames, WEEKS, 'one frame per week from the seed\'s first Danish node (4 May 2026)');
      const f = await fetch(BASE + GIF + '?step=week&foreign=1');
      assert.equal(f.status, 200);
      const body = Buffer.from(await f.arrayBuffer());
      const info = gifInfo(body);
      // The California nodes, first heard in March, are outside the frame:
      // the GIF still starts in May. The Flensburg node is drawn.
      assert.equal(info.frames, WEEKS, 'foreign=1 started at a node outside the frame');
      assert(!body.equals(plainBody), 'foreign=1 drew no foreign node');
      assert(body.length <= 4 << 20, 'size ' + body.length);
      if (SHOTS) fs.writeFileSync(path.join(SHOTS, '1038-m6-timelapse.gif'), body);
    });

    await stop(server.child);
    server = await startServer(serverBin, path.join(scratch, 'off'), false, PORT_BASE);
    await step('share.growth off: no link in either place, the GIF 404', async () => {
      const off = server.base;
      assert.equal((await fetch(off + GIF)).status, 404);
      const { ctx, page } = await cold({ width: 1280, height: 800 }, false, 'light', off);
      try {
        await openTimeMachine(page, false);
        assert.equal(await page.isVisible(TM), false, 'the time machine shows the link');
        await page.goto(off + '/#/analytics?tab=growth', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('.growth-an-share', { state: 'attached' });
        await page.waitForTimeout(300);
        assert.equal(await page.isVisible(GT), false, 'the Growth tab shows the link');
      } finally { await ctx.close(); }
    });

    await step('no console errors', async () => { assert.deepEqual(errors, []); });
  } finally {
    if (server) await stop(server.child);
    await browser.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  console.log('\n#1038 M6 timelapse E2E: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
