#!/usr/bin/env node
/**
 * E2E (#1038 M4): the Growth tab's Share button and the growth share card,
 * on a real Go server with share.growth.enabled on.
 *
 * The suite starts its own server (CORESCOPE_SERVER_BIN, the
 * tests/e2e-area-share-server.js harness) on a migrated copy of
 * test-fixtures/e2e-fixture.db (or E2E_FIXTURE_DB) with
 * `share.growth.enabled: true`; a second server has it off. Nothing leaves
 * the machine. The clipboard is the browser's own (permissions granted) and
 * is read back.
 *
 * Asserts:
 *   1. At 1280x800, a cold #/analytics?tab=growth&range=all shows Share
 *      <newest month>; a click copies <origin>/p?growth=<YYYY-MM> to the
 *      clipboard and says "Link copied". A click on an older month's band
 *      moves the button, and Share copies that month.
 *   2. The copied link's raw HTML (crawler User-Agent) has the card as
 *      og:image (/api/analytics/growth/<month>/card.png?v=<12 hex>),
 *      1200x630 with alt text, og:url the link itself and the growth title.
 *   3. That og:image loads in Chromium as a 1200x630 PNG.
 *   4. At 375x560 touch (no navigator.share), a real tap on Share copies the
 *      same link; the button is a 44 px target; with navigator.share the tap
 *      opens the share sheet with that link and copies nothing.
 *   5. Opened in a browser, the link lands on #/analytics?tab=growth.
 *   6. With share.growth off: the card is 404, /p?growth= the plain
 *      document, and Share copies the plain #/analytics?tab=growth link.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-1038-growth-card-e2e.js
 * Optional: E2E_PORT_BASE (default 13960), E2E_FIXTURE_DB, SCREENSHOT_DIR.
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { requiredFile, stop, startServer, meta, crawl } = require('./tests/e2e-area-share-server');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const MONTH_RE = /^Share ([A-Z][a-z]{2}) ([0-9]{4})$/;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}

// monthOf is the YYYY-MM a "Share Mon YYYY" label names.
function monthOf(label) {
  const m = MONTH_RE.exec(label);
  assert(m, 'label ' + JSON.stringify(label));
  return m[2] + '-' + String(MONTHS.indexOf(m[1]) + 1).padStart(2, '0');
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1038-m4-'));
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  const errors = [];
  let server = null;
  try {
    server = await startServer(serverBin, path.join(scratch, 'on'), false, 13960, { growth: { enabled: true } });
    const BASE = server.base;
    console.log('\n#1038 M4 — the growth share card (' + BASE + ')\n');

    async function cold(viewport, touch, opts) {
      opts = opts || {};
      const ctx = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch });
      await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE });
      await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/i, (route) => route.fulfill({ status: 204, body: '' }));
      await ctx.addInitScript((webShare) => {
        try {
          ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
            .forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
        } catch (_) {}
        window.__shared = [];
        const proto = Object.getPrototypeOf(navigator);
        if (webShare) {
          Object.defineProperty(proto, 'share', { configurable: true, value: (d) => { window.__shared.push({ title: d.title, url: d.url }); return Promise.resolve(); } });
        } else {
          try { delete proto.share; } catch (_) {}
        }
      }, !!opts.webShare);
      const page = await ctx.newPage();
      page.setDefaultTimeout(15000);
      page.on('console', (m) => { if (m.type() === 'error' && !/tile|net::ERR|Failed to load resource/i.test(m.text())) errors.push(m.text()); });
      page.on('pageerror', (e) => errors.push(String(e)));
      return { ctx, page };
    }
    const clip = (page) => page.evaluate(() => navigator.clipboard.readText());
    async function clipIs(page, want) {
      for (let i = 0; i < 40; i++) { if ((await clip(page)) === want) return; await page.waitForTimeout(50); }
      throw new Error('clipboard: ' + JSON.stringify(await clip(page)) + ', want ' + want);
    }
    async function openGrowth(page, base) {
      await page.goto((base || BASE) + '/#/analytics?tab=growth&range=all');
      await page.waitForSelector('.growth-an-share', { state: 'visible' });
      return page.locator('.growth-an-share');
    }

    let link = '';
    let month = '';
    await step('1280x800: Share copies /p?growth=<newest month>, then an older month after a click on its band', async () => {
      const { ctx, page } = await cold({ width: 1280, height: 800 }, false);
      try {
        const share = await openGrowth(page);
        month = monthOf((await share.textContent()).trim());
        assert.equal(month, new Date().toISOString().slice(0, 7), 'the newest month is the current one');
        await page.evaluate(() => navigator.clipboard.writeText('before'));
        await share.click();
        link = BASE + '/p?growth=' + month;
        await clipIs(page, link);
        await page.waitForFunction(() => document.querySelector('.growth-an-share').textContent === 'Link copied');
        if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, '1038-m4-share-1280.png'), fullPage: true }); }
        // The first band of the monthly chart: the oldest month.
        const svg = page.locator('.growth-an-svg-months');
        const box = await svg.boundingBox();
        const bars = await page.locator('.growth-an-svg-months .growth-an-band').count();
        assert.equal(bars, 1);
        await page.mouse.click(box.x + 45, box.y + box.height / 2);
        await page.waitForFunction(() => /^Share /.test(document.querySelector('.growth-an-share').textContent) &&
          document.querySelector('.growth-an-share').textContent !== 'Link copied', null, { timeout: 4000 });
        const older = monthOf((await share.textContent()).trim());
        assert(older < month, 'older ' + older + ' vs ' + month);
        await share.click();
        await clipIs(page, BASE + '/p?growth=' + older);
      } finally { await ctx.close(); }
    });

    let card = '';
    await step('the link previews with the card as og:image, 1200x630, og:url the link', async () => {
      const { status, html } = await crawl(link);
      assert.equal(status, 200);
      card = meta(html, 'og:image');
      assert.match(card, new RegExp('^' + BASE.replace(/[.]/g, '\\.') + '/api/analytics/growth/' + month + '/card\\.png\\?v=[0-9a-f]{12}$'));
      assert.equal(meta(html, 'og:image:width'), '1200');
      assert.equal(meta(html, 'og:image:height'), '630');
      assert.equal(meta(html, 'og:url'), link);
      assert.match(meta(html, 'og:title'), /^Network growth in Denmark, [A-Z][a-z]+ [0-9]{4} on /);
      assert.match(meta(html, 'og:image:alt'), /^Network growth in Denmark, .* new nodes first heard by MeshView so far/);
      assert.match(meta(html, 'og:description'), /first heard by MeshView so far: .* · Foreign nodes not counted/);
    });

    await step('the card loads in Chromium as a 1200x630 PNG, a hit the second time', async () => {
      const { ctx, page } = await cold({ width: 1280, height: 800 }, false);
      try {
        const resp = await page.goto(card);
        assert.equal(resp.status(), 200);
        assert.equal(resp.headers()['content-type'], 'image/png');
        const dims = await page.evaluate(() => { const i = document.querySelector('img'); return i && i.complete ? [i.naturalWidth, i.naturalHeight] : null; });
        assert.deepEqual(dims, [1200, 630]);
        if (SHOTS) fs.writeFileSync(path.join(SHOTS, '1038-m4-card.png'), await resp.body());
        const again = await fetch(card);
        assert.equal(again.headers.get('x-corescope-card'), 'hit');
      } finally { await ctx.close(); }
    });

    await step('375x560 touch: a tap copies the same link; a 44 px target; Web Share opens the sheet instead', async () => {
      let { ctx, page } = await cold({ width: 375, height: 560 }, true);
      try {
        const share = await openGrowth(page);
        await share.scrollIntoViewIfNeeded();
        const box = await share.boundingBox();
        assert(box.width >= 44 && box.height >= 44, 'target ' + box.width + 'x' + box.height);
        const sw = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        assert(sw <= 0, 'sideways scroll ' + sw);
        await page.evaluate(() => navigator.clipboard.writeText('before'));
        await share.tap();
        await clipIs(page, link);
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '1038-m4-share-375.png') });
      } finally { await ctx.close(); }
      ({ ctx, page } = await cold({ width: 375, height: 560 }, true, { webShare: true }));
      try {
        const share = await openGrowth(page);
        await page.evaluate(() => navigator.clipboard.writeText('before'));
        await share.tap();
        await page.waitForFunction(() => window.__shared.length === 1);
        const shared = await page.evaluate(() => window.__shared[0]);
        assert.equal(shared.url, link);
        assert.match(shared.title, /^Network growth, [A-Z][a-z]{2} [0-9]{4}$/);
        assert.equal(await clip(page), 'before', 'the share sheet also copied');
      } finally { await ctx.close(); }
    });

    await step('opened in a browser, the link lands on the Growth tab', async () => {
      const { ctx, page } = await cold({ width: 1280, height: 800 }, false);
      try {
        await page.goto(link);
        await page.waitForFunction(() => location.pathname === '/' && /^#\/analytics\?tab=growth/.test(location.hash));
        await page.waitForSelector('[data-growth-tab]');
      } finally { await ctx.close(); }
    });

    await stop(server.child);
    server = await startServer(serverBin, path.join(scratch, 'off'), false, 13960);
    await step('share.growth off: card 404, /p the plain document, Share copies the plain tab link', async () => {
      const off = server.base;
      assert.equal((await fetch(off + '/api/analytics/growth/' + month + '/card.png')).status, 404);
      const { status, html } = await crawl(off + '/p?growth=' + month);
      assert.equal(status, 200);
      assert(!html.includes('/api/analytics/growth/'), 'a card with sharing off');
      const { ctx, page } = await cold({ width: 1280, height: 800 }, false);
      try {
        await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: off });
        const share = await openGrowth(page, off);
        await page.evaluate(() => navigator.clipboard.writeText('before'));
        await share.click();
        await clipIs(page, off + '/#/analytics?tab=growth');
      } finally { await ctx.close(); }
    });

    await step('no console errors', async () => { assert.deepEqual(errors, []); });
  } finally {
    if (server) await stop(server.child);
    await browser.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  console.log('\n#1038 M4 growth card E2E: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
