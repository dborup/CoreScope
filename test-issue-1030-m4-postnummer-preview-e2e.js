#!/usr/bin/env node
/**
 * E2E (#1030 M4): postnummer share links, /p?postnr=<code>, on a real Go
 * server with share.areas.enabled on.
 *
 * The suite starts its own server (CORESCOPE_SERVER_BIN) on a migrated copy
 * of test-fixtures/e2e-fixture.db (or E2E_FIXTURE_DB), as the M2 suite does
 * (tests/e2e-area-share-server.js). Nothing leaves the machine.
 *
 * Asserts:
 *   1. The raw /p?postnr=7620 HTML (crawler User-Agent) is "7620 Lemvig on
 *      <site>", with og:url /p?postnr=7620 and the postnummer card as
 *      og:image (/api/dagi/postnummer/7620/card.png?v=<12 hex>), 1200x630,
 *      alt text "Map of 7620 Lemvig." with the DAGI credit.
 *   2. A street-postcode member, /p?postnr=1051, is its whole group: title
 *      "1050–1473 København K on <site>", og:url /p?postnr=1050, and the
 *      same card as /p?postnr=1473.
 *   3. Both cards load in Chromium at 1440x900 and 375x560 as 1200x630
 *      PNGs.
 *   4. Opened in a browser, /p?postnr=7620 lands on #/map?postnr=7620 with
 *      the postnummer selected in the area control.
 *   5. With the server's real client config (share.areas on), the DAGI
 *      control's Share button on #/map?postnr=7620 copies /p?postnr=7620
 *      at 1440x900, and at 375x560 touch (no navigator.share) too, with
 *      the one "Share a link to this area on the map" tooltip.
 *   6. An unknown postnummer is the plain document with 404 and no card.
 *   7. No console errors.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-issue-1030-m4-postnummer-preview-e2e.js
 * Optional: E2E_PORT_BASE (default 13950) is the first port tried;
 * E2E_FIXTURE_DB is the fixture to copy; SCREENSHOT_DIR writes the cards
 * and screenshots.
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { requiredFile, stop, startServer, meta, crawl } = require('./tests/e2e-area-share-server');
const { tapWhenSettled } = require('./tests/e2e-tap');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const LABEL = 'Share a link to this area on the map';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1030-m4-'));
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  const errors = [];
  let server = null;
  try {
    server = await startServer(serverBin, path.join(scratch, 'on'), true, 13950);
    const BASE = server.base;
    const site = 'CoreScope'; // the fixture server's default branding.siteName
    console.log('\n#1030 M4 — postnummer share links (' + BASE + ')\n');

    const cardRe = (code) => new RegExp('^' + BASE.replace(/[.]/g, '\\.') + '/api/dagi/postnummer/' + code + '/card\\.png\\?v=[0-9a-f]{12}$');
    let lemvigCard = '', groupCard = '';

    await step('/p?postnr=7620: "7620 Lemvig", its og:url and the postnummer card', async () => {
      const { status, html } = await crawl(BASE + '/p?postnr=7620');
      assert.equal(status, 200);
      assert.equal(meta(html, 'og:title'), '7620 Lemvig on ' + site);
      assert.equal(meta(html, 'og:url'), BASE + '/p?postnr=7620');
      assert(meta(html, 'og:description').startsWith('Postnummer in Denmark · '), meta(html, 'og:description'));
      lemvigCard = meta(html, 'og:image');
      assert.match(lemvigCard, cardRe('7620'));
      assert.equal(meta(html, 'og:image:width'), '1200');
      assert.equal(meta(html, 'og:image:height'), '630');
      const alt = meta(html, 'og:image:alt');
      assert(alt.startsWith('Map of 7620 Lemvig.') && alt.includes('Klimadatastyrelsen'), 'alt ' + alt);
    });

    await step('/p?postnr=1051 is its street-postcode group, one card for every member', async () => {
      const { status, html } = await crawl(BASE + '/p?postnr=1051');
      assert.equal(status, 200);
      assert.equal(meta(html, 'og:title'), '1050–1473 København K on ' + site);
      assert.equal(meta(html, 'og:url'), BASE + '/p?postnr=1050');
      assert(meta(html, 'og:description').startsWith('Postnummer group in Denmark · '), meta(html, 'og:description'));
      groupCard = meta(html, 'og:image');
      assert.match(groupCard, cardRe('1050'));
      assert.equal(meta((await crawl(BASE + '/p?postnr=1473')).html, 'og:image'), groupCard, '1473 names another card');
    });

    for (const vp of [{ width: 1440, height: 900, name: '1440' }, { width: 375, height: 560, name: '375', phone: true }]) {
      await step('the postnummer cards load in Chromium at ' + vp.name + ' px as 1200x630 images', async () => {
        const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, hasTouch: !!vp.phone, isMobile: !!vp.phone });
        try {
          const page = await ctx.newPage();
          page.on('pageerror', e => errors.push(String(e)));
          for (const [name, url] of [['7620', lemvigCard], ['1050-group', groupCard]]) {
            const resp = await page.goto(url);
            assert.equal(resp.status(), 200, name + ' status');
            assert.equal(resp.headers()['content-type'], 'image/png', name + ' type');
            const dims = await page.evaluate(() => {
              const img = document.querySelector('img');
              return img && img.complete ? [img.naturalWidth, img.naturalHeight] : null;
            });
            assert.deepEqual(dims, [1200, 630], name + ' dims');
            if (SHOTS) {
              fs.mkdirSync(SHOTS, { recursive: true });
              if (vp.name === '1440') fs.writeFileSync(path.join(SHOTS, 'postnummer-card-' + name + '.png'), await resp.body());
              await page.screenshot({ path: path.join(SHOTS, 'postnummer-card-' + name + '-browser-' + vp.name + '.png') });
            }
          }
        } finally { await ctx.close(); }
      });
    }

    async function cold(viewport, touch) {
      const ctx = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch });
      await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE });
      await ctx.addInitScript(() => {
        try {
          ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
            .forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
        } catch (_) {}
        try { delete Object.getPrototypeOf(navigator).share; } catch (_) {}
      });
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

    await step('opened in a browser, /p?postnr=7620 lands on #/map?postnr=7620 with 7620 Lemvig selected', async () => {
      const { ctx, page } = await cold({ width: 1440, height: 900 }, false);
      try {
        await page.goto(BASE + '/p?postnr=7620');
        await page.waitForFunction(() => location.pathname === '/' && location.hash === '#/map?postnr=7620');
        await page.waitForFunction(() => {
          const l = document.querySelector('#mapDagiFilter .dagi-trigger-label');
          return l && /7620 Lemvig/.test(l.textContent);
        });
      } finally { await ctx.close(); }
    });

    for (const vp of [{ width: 1440, height: 900, name: '1440' }, { width: 375, height: 560, name: '375', phone: true }]) {
      await step('the real client config (share.areas on), ' + vp.name + ' px: Share on #/map?postnr=7620 copies /p?postnr=7620', async () => {
        const cfg = await (await fetch(BASE + '/api/config/client')).json();
        assert(cfg.share && cfg.share.areas === true, 'the server does not offer share.areas: ' + JSON.stringify(cfg.share));
        const { ctx, page } = await cold({ width: vp.width, height: vp.height }, !!vp.phone);
        try {
          await page.goto(BASE + '/#/map?postnr=7620', { waitUntil: 'domcontentloaded' });
          await page.waitForFunction(() => { const l = document.getElementById('leaflet-map'); return l && l.getAttribute('data-loaded') === 'true'; });
          if (vp.phone && !(await page.locator('#mapDagiFilter .dagi-share').isVisible())) {
            await tapWhenSettled(page, '#mapControlsToggle', { minHeight: 36 });
          }
          await page.waitForSelector('#mapDagiFilter .dagi-share', { state: 'visible' });
          assert.equal(await page.getAttribute('#mapDagiFilter .dagi-share', 'title'), LABEL);
          await page.evaluate(() => navigator.clipboard.writeText('before'));
          if (vp.phone) await tapWhenSettled(page, '#mapDagiFilter .dagi-share');
          else await page.click('#mapDagiFilter .dagi-share');
          await clipIs(page, BASE + '/p?postnr=7620');
          if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '1030-m4-share-' + vp.name + '.png') });
        } finally { await ctx.close(); }
      });
    }

    await step('an unknown postnummer: the plain site document with 404, and no card', async () => {
      const plain = (await crawl(BASE + '/')).html;
      const { status, html } = await crawl(BASE + '/p?postnr=9999');
      assert.equal(status, 404);
      assert.equal(html, plain);
      assert.equal((await fetch(BASE + '/api/dagi/postnummer/9999/card.png')).status, 404);
    });

    await step('no console errors', async () => {
      assert.deepEqual(errors, []);
    });
  } finally {
    if (server) await stop(server.child);
    await browser.close();
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
