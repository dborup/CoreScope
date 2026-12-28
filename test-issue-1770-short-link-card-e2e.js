#!/usr/bin/env node
/**
 * E2E (#1770): short node links with a card, on a real Go server with
 * share.nodes.enabled on.
 *
 * The suite starts its own server through the #1055 harness
 * (tests/e2e-1055-live.js) on a migrated copy of the fixture seeded with
 * test-fixtures/seed-1770-short-link-twins.sql (two repeaters whose keys
 * share their first 8 characters). Nothing leaves the machine. Every flow
 * starts cold (a new browser context); the clipboard is the page's own
 * navigator.clipboard, replaced by a recorder.
 *
 * Asserts:
 *   1. 375x560 (touch) and 1280x800: a real tap (click) on Copy short URL on
 *      the node page and on the My Mesh card hands out /p?node=<8> for a
 *      repeater, one character shorter than the #/nodes/<8> link; each
 *      copied link, opened in a new page, ends on that repeater's node page
 *      with #/nodes/<8>, one document request and no page error; nothing
 *      overflows sideways at 375;
 *   2. 1280x800: from #/home, the /p?node=<8> link replaces itself (no
 *      history entry for /p): Back returns to #/home, Forward to the node
 *      page at / (the app boots once per document, never on /p);
 *   3. 1280x800, the viewer's switch off (stored, as the customizer stores
 *      it): both buttons hand out today's #/nodes/<8> link; a companion's
 *      node page does too with the switch on;
 *   4. a crawler's /p?node=<8> names the full key in og:url and og:image;
 *      an ambiguous and an unknown prefix get the same 404 site document;
 *   5. 1280x800: the ambiguous and the unknown prefix, opened in a browser,
 *      end on the node page's own message (its 409 "Failed to load node"
 *      for the ambiguous one, "Node not found" for the unknown one).
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-issue-1770-short-link-card-e2e.js
 * Optional: E2E_PORT_BASE (the harness default otherwise) is the first port
 * tried; E2E_FIXTURE_DB is the fixture to copy; SCREENSHOT_DIR writes
 * screenshots.
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { requiredFile, stop, startServer, delay } = require('./tests/e2e-1055-live');

const CRAWLER = 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)';
const REPEATER = '988396af0ff369c2178a8c2a303661bf26193257136ed4452b6eadd9547011e9'; // KN6PLV-BrkOxfLA-Yebes
const REPEATER_NAME = 'KN6PLV-BrkOxfLA-Yebes';
const COMPANION = '2e0de40ad148de6f86cb11c49eb19a138693b4568a184ab368b2db4e6769606a'; // Crayons
const TWINS = '17700a00'; // seed-1770-short-link-twins.sql: two repeaters
const UNKNOWN = '17700fff';
const SEED = 'test-fixtures/seed-1770-short-link-twins.sql';
const SHOTS = process.env.SCREENSHOT_DIR || '';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

function meta(html, key) {
  const re = new RegExp('<meta (?:property|name)="' + key.replace(/[.:]/g, '\\$&') + '" content="([^"<>]*)">', 'g');
  const all = [...html.matchAll(re)];
  assert.equal(all.length, 1, 'exactly one ' + key + ' tag');
  return all[0][1].replace(/&amp;/g, '&');
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1770-'));
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  let srv;
  try {
    srv = await startServer(serverBin, scratch, undefined, SEED, { share: { nodes: { enabled: true } } });
    const BASE = srv.base;
    const NEW = BASE + '/p?node=' + REPEATER.slice(0, 8);
    const OLD = BASE + '/#/nodes/' + REPEATER.slice(0, 8);
    console.log('\n#1770 — short node links with a card (' + BASE + ')\n');

    /* A cold context: My Mesh holds the repeater, tips seen, the clipboard
     * recorded; o.switchOff stores the viewer's switch off as the
     * customizer does. Page errors and document requests are recorded per
     * page. */
    async function cold(o) {
      const phone = !!o.phone;
      const ctx = await browser.newContext({
        viewport: phone ? { width: 375, height: 560 } : { width: 1280, height: 800 },
        hasTouch: phone, isMobile: phone, serviceWorkers: 'block',
      });
      await ctx.addInitScript(([pk, off]) => {
        try {
          if (!sessionStorage.getItem('e2e-1770')) {
            sessionStorage.setItem('e2e-1770', '1');
            localStorage.setItem('meshcore-my-nodes', JSON.stringify([{ pubkey: pk, name: '', addedAt: '2026-01-01T00:00:00Z' }]));
            localStorage.setItem('meshcore-user-level', 'experienced');
            ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
            if (off) localStorage.setItem('cs-theme-overrides', JSON.stringify({ terrain: { shareLinks: false } }));
          }
        } catch (_) {}
        window.__copied = [];
        try {
          Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
            writeText: (t) => { window.__copied.push(String(t)); return Promise.resolve(); },
          } });
        } catch (_) {}
      }, [REPEATER, !!o.switchOff]);
      return { ctx, phone };
    }
    async function newPage(ctx) {
      const page = await ctx.newPage();
      page._errors = [];
      page._documents = [];
      page.on('pageerror', e => page._errors.push(String(e)));
      page.on('request', r => { if (r.resourceType() === 'document' && r.frame() === page.mainFrame()) page._documents.push(r.url()); });
      return page;
    }
    async function press(page, sel, phone) {
      const loc = page.locator(sel).first();
      await loc.waitFor({ state: 'visible', timeout: 15000 });
      await loc.scrollIntoViewIfNeeded();
      if (phone) await loc.tap(); else await loc.click();
    }
    async function copyWith(page, sel, phone) {
      const before = await page.evaluate(() => window.__copied.length);
      await press(page, sel, phone);
      for (let i = 0; i < 60; i++) {
        const all = await page.evaluate(() => window.__copied.slice());
        if (all.length > before) return all[all.length - 1];
        await delay(50);
      }
      throw new Error('nothing was copied by ' + sel);
    }
    async function nodePageCopy(page, pk, phone) {
      await page.goto(BASE + '/#/nodes/' + pk);
      await page.waitForSelector('#copyShortUrlBtn', { timeout: 15000 });
      // The node page's own fetch has landed (Copy URL needs the role too).
      await page.waitForFunction(() => window.MC_SHARE_CFG !== undefined, null, { timeout: 15000 });
      return copyWith(page, '#copyShortUrlBtn', phone);
    }
    async function myMeshCopy(page, phone) {
      await page.goto(BASE + '/#/home');
      const card = '#myNodesGrid .my-node-card[data-key="' + REPEATER + '"]';
      if (phone) await press(page, card + ' .mm-compact-toggle', true);
      await page.waitForSelector(card + ' .mnc-reach > summary', { timeout: 20000 });
      await page.waitForFunction(() => window.MC_SHARE_CFG !== undefined, null, { timeout: 15000 });
      await press(page, card + ' .mnc-reach > summary', phone);
      const link = await copyWith(page, card + ' .mnc-short-url', phone);
      await page.waitForFunction(s => (document.querySelector(s) || {}).textContent === 'Copied!', card + ' .mnc-short-url-text', { timeout: 5000 });
      return link;
    }
    /* The copied link in a new page of the same context: ends on the
     * repeater's node page, one document, no error. */
    async function opensTheRepeater(ctx, link, label) {
      const page = await newPage(ctx);
      await page.goto(link);
      await page.waitForFunction(name => {
        const el = document.querySelector('.node-detail-name');
        return el && el.textContent.indexOf(name) >= 0;
      }, REPEATER_NAME, { timeout: 20000 });
      const where = await page.evaluate(() => ({ path: location.pathname, search: location.search, hash: location.hash }));
      assert.deepEqual(where, { path: '/', search: '', hash: '#/nodes/' + REPEATER.slice(0, 8) }, label);
      assert.equal(page._documents.length, 1, label + ' documents: ' + page._documents.join(', '));
      assert.deepEqual(page._errors, [], label);
      await page.close();
    }

    // ── 1. Both buttons, by taps and by clicks ───────────────────────────
    for (const phone of [true, false]) {
      const label = phone ? '375x560' : '1280x800';
      const { ctx } = await cold({ phone });
      const page = await newPage(ctx);
      let fromNode = '', fromMesh = '';
      await step(label + ': ' + (phone ? 'a tap' : 'a click') + ' on the node page’s Copy short URL hands out /p?node=<8>', async () => {
        fromNode = await nodePageCopy(page, REPEATER, phone);
        assert.equal(fromNode, NEW);
        assert(fromNode.length < OLD.length, 'not shorter than today’s link');
        if (phone) {
          const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
          assert(over <= 0, 'horizontal overflow ' + over + 'px');
          const box = await page.locator('#copyShortUrlBtn').boundingBox();
          assert(box && box.x >= 0 && box.x + box.width <= 375, 'Copy short URL off screen ' + JSON.stringify(box));
        }
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '1770-node-page-' + label + '.png') });
      });
      await step(label + ': ' + (phone ? 'a tap' : 'a click') + ' on the My Mesh card’s Copy short URL hands out the same link', async () => {
        fromMesh = await myMeshCopy(page, phone);
        assert.equal(fromMesh, NEW);
        if (phone) {
          const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
          assert(over <= 0, 'horizontal overflow ' + over + 'px');
        }
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '1770-my-mesh-' + label + '.png') });
      });
      await step(label + ': each copied link, opened in a new page, ends on the repeater', async () => {
        assert(fromNode && fromMesh, 'nothing copied above');
        await opensTheRepeater(ctx, fromNode, 'node page link');
        await opensTheRepeater(ctx, fromMesh, 'My Mesh link');
      });
      await step(label + ': no page error', async () => assert.deepEqual(page._errors, []));
      await ctx.close();
    }

    // ── 2. Back and forward ──────────────────────────────────────────────
    {
      const { ctx } = await cold({});
      const page = await newPage(ctx);
      await step('1280x800: /p?node=<8> leaves no history entry; Back to #/home, Forward to the node page', async () => {
        await page.goto(BASE + '/#/home');
        await page.waitForSelector('#myNodesGrid .my-node-card', { timeout: 20000 });
        page._documents.length = 0;
        const entries = await page.evaluate(() => history.length);
        await page.goto(NEW + '&utm_source=mesh');
        await page.waitForFunction(name => (document.querySelector('.node-detail-name') || {}).textContent?.indexOf(name) >= 0, REPEATER_NAME, { timeout: 20000 });
        assert.equal(page._documents.length, 1, 'documents: ' + page._documents.join(', '));
        // One new entry, the node page: /p replaced itself.
        assert.equal(await page.evaluate(() => history.length), entries + 1, 'history entries');
        await page.goBack({ waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => location.hash === '#/home', null, { timeout: 10000 });
        assert.equal(new URL(page.url()).pathname, '/');
        await page.goForward({ waitUntil: 'domcontentloaded' });
        await page.waitForFunction(name => (document.querySelector('.node-detail-name') || {}).textContent?.indexOf(name) >= 0, REPEATER_NAME, { timeout: 20000 });
        const u = new URL(page.url());
        assert.deepEqual([u.pathname, u.search, u.hash], ['/', '', '#/nodes/' + REPEATER.slice(0, 8)]);
        // /p was loaded once; Forward loads the replaced entry, at /.
        assert.equal(page._documents.filter(d => new URL(d).pathname === '/p').length, 1, 'documents: ' + page._documents.join(', '));
        assert.deepEqual(page._errors, []);
      });
      await ctx.close();
    }

    // ── 3. The switch off, and a companion ───────────────────────────────
    {
      const { ctx } = await cold({ switchOff: true });
      const page = await newPage(ctx);
      await step('1280x800, the viewer’s switch off: both buttons hand out today’s #/nodes/<8> link', async () => {
        assert.equal(await nodePageCopy(page, REPEATER, false), OLD, 'node page');
        assert.equal(await myMeshCopy(page, false), OLD, 'My Mesh');
        assert.deepEqual(page._errors, []);
      });
      await ctx.close();
    }
    {
      const { ctx } = await cold({});
      const page = await newPage(ctx);
      await step('1280x800: a companion’s Copy short URL is today’s link (no card)', async () => {
        assert.equal(await nodePageCopy(page, COMPANION, false), BASE + '/#/nodes/' + COMPANION.slice(0, 8));
      });
      await ctx.close();
    }

    // ── 4. What a crawler gets ───────────────────────────────────────────
    await step('a crawler’s /p?node=<8> names the full key in og:url and og:image', async () => {
      const r = await fetch(NEW, { headers: { 'User-Agent': CRAWLER } });
      assert.equal(r.status, 200);
      const html = await r.text();
      assert.equal(meta(html, 'og:url'), BASE + '/p?node=' + REPEATER);
      assert(meta(html, 'og:image').startsWith(BASE + '/api/nodes/' + REPEATER + '/card.png?v='), meta(html, 'og:image'));
    });
    await step('an ambiguous and an unknown prefix get the same 404 site document', async () => {
      const get = async (k) => {
        const r = await fetch(BASE + '/p?node=' + k, { headers: { 'User-Agent': CRAWLER } });
        const h = [...r.headers].filter(([n]) => n !== 'date');
        return [r.status, await r.text(), JSON.stringify(h)];
      };
      const [a, u] = [await get(TWINS), await get(UNKNOWN)];
      assert.equal(a[0], 404);
      assert.equal(u[0], 404);
      assert.equal(a[1], u[1], 'the bodies differ');
      assert.equal(a[2], u[2], 'the headers differ');
      assert(a[1].indexOf(TWINS) < 0 && a[1].indexOf('Twin') < 0, 'the prefix or a twin is echoed');
    });

    // ── 5. The node page's own message ───────────────────────────────────
    {
      const { ctx } = await cold({});
      for (const [k, re, what] of [[TWINS, /Failed to load node[\s\S]*API 409/, 'ambiguous'], [UNKNOWN, /Node not found/, 'unknown']]) {
        await step('1280x800: an ' + what + ' prefix opened in a browser ends on the node page’s own message', async () => {
          const page = await newPage(ctx);
          await page.goto(BASE + '/p?node=' + k);
          await page.waitForSelector('#nodeFullBody .node-load-error, #nodeFullBody .node-missing, #nodeFullBody .node-full-card', { timeout: 20000 });
          await page.waitForFunction(() => !/Loading/.test((document.querySelector('.node-full-title') || {}).textContent || ''), null, { timeout: 20000 });
          const text = await page.locator('#nodeFullBody').innerText();
          assert(re.test(text), what + ': ' + text.slice(0, 300));
          assert.equal(await page.evaluate(() => location.hash), '#/nodes/' + k);
          assert.deepEqual(page._errors, []);
          if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '1770-' + what + '-1280.png') });
          await page.close();
        });
      }
      await ctx.close();
    }
  } finally {
    await browser.close().catch(() => {});
    if (srv) await stop(srv.child);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed\n');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
