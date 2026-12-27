#!/usr/bin/env node
/* Issue #1782 — Area rankings count packets another repeater passed on.
 *
 * The suite starts its own Go server (CORESCOPE_SERVER_BIN) on a migrated
 * copy of the CI fixture with test-fixtures/seed-1042-m3-digest.sql applied:
 * in Aarhus kommune (0751) E2E Aarhus Busy One relays 4 packets, each passed
 * on by another hop, and E2E Aarhus Busy Two relays 4, of which 3 have a hop
 * after it (2-byte paths). Nothing is answered by Playwright except the
 * pending case.
 *
 *  1. The server's list, once the first traffic walk ran: Busy One 4/4
 *     before Busy Two 3/4 (passed on / relayed), the same in dagi-area and
 *     the digest.
 *  2. 1280x800 and 375x560: Analytics › Areas (DAGI) of 0751, Home's "Find
 *     your area" card for 0751 and the Network Digest for 0751 each show
 *     the heading, the sentence on what counts, and every row of the
 *     answer with passedOn as its number, in the answer's order; no
 *     sideways scroll at 375.
 *  3. The Live kiosk for 0751 at 375x560 and 360x640 (Moments on, as the
 *     records tile needs): the busiest record shows its whole name and
 *     "4 passed on" (review F3), and the tiles keep one row.
 *  4. Before the first walk (busiestPending, answered by Playwright) the
 *     Areas card and Home say the list is still counting, with no rows.
 *
 * Run (from the repo root):
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-issue-1782-busiest-passed-on-e2e.js
 * Optional: E2E_PORT_BASE (default 13900), E2E_FIXTURE_DB, SCREENSHOT_DIR.
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { requiredFile, stop, startServer, delay } = require('./tests/e2e-1055-live');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const SEED = 'test-fixtures/seed-1042-m3-digest.sql';
const KOMMUNE = '0751';
const TITLE = 'Repeaters by packets passed on (24 h)';
const NOTE = /^Only packets another repeater carried on count\. Only routes that reached an observer are seen\.$/;
const PENDING = /Still counting: this list fills once the server has loaded its data\./;
const VIEWPORTS = [{ width: 1280, height: 800 }, { width: 375, height: 560 }];

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e && e.stack || e)); }
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1782-'));
  const srv = await startServer(serverBin, dir, undefined, SEED, { hiddenNamePrefixes: ['🚫'] });
  const BASE = srv.base;
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== #1782 repeaters by packets passed on, at ${BASE} ===\n`);
  const errors = [];
  const getJSON = async (p) => (await fetch(BASE + p)).json();

  // The list fills after the first traffic walk (it retries every 10 s
  // until the resolver is up) and the DAGI pass that reads it.
  let overview;
  for (let n = 0; ; n++) {
    overview = await getJSON('/api/analytics/dagi-area?kommune=' + KOMMUNE);
    if (!overview.busiestPending && overview.busiestRepeaters.some((r) => r.name === 'E2E Aarhus Busy Two')) break;
    assert(n < 300, 'the list never filled: ' + JSON.stringify(overview.busiestRepeaters) + ' pending ' + overview.busiestPending);
    await delay(200);
  }
  const rows = overview.busiestRepeaters;
  const wantRows = rows.map((r, i) => ({ rank: (i + 1) + '.', name: r.name, count: r.passedOn }));

  // The kiosk's records tile only shows with Moments on.
  const momentsOn = (ctx) => ctx.route(/\/api\/config\/client(\?|$)/, async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: Object.assign(await res.json(), { moments: { enabled: true, historySize: 50 } }) });
  });

  async function open(viewport, hash, routes) {
    const ctx = await browser.newContext({ viewport, hasTouch: viewport.width < 600, isMobile: viewport.width < 600 });
    await ctx.addInitScript(() => {
      try {
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
          .forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      } catch (_) {}
    });
    if (routes) await routes(ctx);
    const page = await ctx.newPage();
    page.setDefaultTimeout(20000);
    page.on('console', (m) => { if (m.type() === 'error' && !/tile|net::ERR|Failed to load resource/i.test(m.text())) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(BASE + '/' + hash, { waitUntil: 'domcontentloaded' });
    return { ctx, page };
  }
  async function shot(page, name) {
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '1782-' + name + '.png'), fullPage: false });
  }
  const noSideways = (page, w) => page.evaluate((width) => document.documentElement.scrollWidth <= width, w);
  // A box's heading, its first note and its rows: rank, name, count.
  const readBox = (page, box, heading, note, row, name, count) => page.evaluate(([b, h, n, r, nm, c]) => {
    const el = document.querySelector(b);
    if (!el) return null;
    return {
      title: el.querySelector(h).textContent,
      note: el.querySelector(n) ? el.querySelector(n).textContent : '',
      text: el.textContent,
      rows: Array.from(el.querySelectorAll(r)).map((li, i) => ({
        rank: (i + 1) + '.', name: li.querySelector(nm).textContent, count: Number(li.querySelector(c).textContent.replace(/[^0-9]/g, '')),
      })),
    };
  }, [box, heading, note, row, name, count]);

  try {
    await step('the server ranks by passed on: Busy One 4/4 before Busy Two 3/4; dagi-area and the digest agree', async () => {
      const seed = rows.filter((r) => /^E2E /.test(r.name)).map((r) => r.name + ' ' + r.passedOn + '/' + r.relayed);
      assert.deepEqual(seed, ['E2E Aarhus Busy One 4/4', 'E2E Aarhus Busy Two 3/4']);
      for (let i = 1; i < rows.length; i++) assert(rows[i - 1].passedOn >= rows[i].passedOn, JSON.stringify(rows));
      assert(rows.every((r) => r.passedOn > 0), 'a repeater with 0 passed on is listed');
      for (const row of rows) {
        assert(row.passedOn <= row.relayed, 'passed-on count exceeds relays for ' + row.name);
        const detail = await getJSON('/api/nodes/' + row.publicKey);
        assert.deepEqual(detail.node.area_relay_24h, { relayed: row.relayed, passedOn: row.passedOn });
      }
      const d = await getJSON('/api/analytics/network-digest?kommune=' + KOMMUNE);
      assert.deepEqual(d.busiestRepeaters.repeaters, rows);
      assert.equal(!!d.busiestRepeaters.pending, false);
    });

    for (const vp of VIEWPORTS) {
      const tag = vp.width + 'x' + vp.height;
      await step(`${tag}: Areas (DAGI) card shows the passed-on list, heading and sentence`, async () => {
        const { ctx, page } = await open(vp, '#/analytics?tab=dagi-areas&kommune=' + KOMMUNE);
        await page.waitForSelector('.analytics-dagi-busiest-list li');
        const b = await readBox(page, '.analytics-dagi-busiest', 'h4', '.analytics-dagi-busiest-note', '.analytics-dagi-busiest-list li', '.analytics-dagi-busiest-name', '.analytics-dagi-busiest-count');
        assert.equal(b.title, TITLE);
        assert.match(b.note, NOTE);
        assert.deepEqual(b.rows, wantRows);
        assert(await noSideways(page, vp.width), 'sideways scroll');
        await page.evaluate(() => document.querySelector('.analytics-dagi-busiest').scrollIntoView({ block: 'center' }));
        await shot(page, tag + '-areas');
        await ctx.close();
      });

      await step(`${tag}: Home "Find your area" card shows the same list`, async () => {
        const { ctx, page } = await open(vp, '#/home?findKommune=' + KOMMUNE);
        await page.waitForSelector('.home-area-repeaters li');
        const b = await readBox(page, '.home-area-repeaters', 'h4', '.home-area-repeaters-note', 'li', '.home-area-repeater', '.home-area-relayed');
        assert.equal(b.title, TITLE);
        assert.match(b.note, NOTE);
        assert.deepEqual(b.rows, wantRows);
        assert(/ passed on$/.test(await page.evaluate(() => document.querySelector('.home-area-relayed').textContent)), 'the count is not labelled passed on');
        assert(await noSideways(page, vp.width), 'sideways scroll');
        await page.evaluate(() => document.querySelector('.home-area-repeaters').scrollIntoView({ block: 'center' }));
        await shot(page, tag + '-home');
        await ctx.close();
      });

      await step(`${tag}: Network Digest shows the same list`, async () => {
        const { ctx, page } = await open(vp, '#/tools/network-digest?window=7d&kommune=' + KOMMUNE);
        await page.waitForSelector('[data-section="busiest"] li');
        const b = await readBox(page, '[data-section="busiest"]', 'h3', '.network-digest-section-note', 'li', '.network-digest-name', '.network-digest-count');
        assert.equal(b.title, TITLE);
        assert(/another repeater carried on/.test(b.note), b.note);
        assert.deepEqual(b.rows, wantRows);
        assert(await noSideways(page, vp.width), 'sideways scroll');
        await page.evaluate(() => document.querySelector('[data-section="busiest"]').scrollIntoView({ block: 'center' }));
        await shot(page, tag + '-digest');
        await ctx.close();
      });
    }

    for (const vp of [VIEWPORTS[1], { width: 360, height: 640 }]) {
      await step(`${vp.width}x${vp.height}: the area kiosk record shows the whole name and "4 passed on"`, async () => {
        const { ctx, page } = await open(vp, '#/live?kiosk=1&theme=dark&kommune=' + KOMMUNE, momentsOn);
        const top = rows[0];
        await page.waitForFunction((name) => [...document.querySelectorAll('.live-kiosk-record-value')].some((e) => e.textContent === name), top.name);
        const rec = await page.evaluate((name) => {
          const r = [...document.querySelectorAll('.live-kiosk-record')].find((e) => e.querySelector('.live-kiosk-record-value').textContent === name);
          const v = r.querySelector('.live-kiosk-record-value'), d = r.querySelector('.live-kiosk-record-detail');
          const db = d.getBoundingClientRect(), tb = r.closest('.live-kiosk-tile').getBoundingClientRect();
          const tops = [...document.querySelectorAll('.live-kiosk-tile')].map((t) => Math.round(t.getBoundingClientRect().top));
          return { clipped: v.scrollHeight > v.clientHeight + 1 || v.scrollWidth > v.clientWidth + 1, detail: d.textContent,
            detailShown: db.width > 0 && db.height > 0 && db.bottom <= tb.bottom + 1 && d.scrollWidth <= d.clientWidth + 1,
            oneRow: new Set(tops).size === 1, sw: document.documentElement.scrollWidth };
        }, top.name);
        assert.equal(rec.clipped, false, 'the name is cut off');
        assert.equal(rec.detail, top.passedOn + ' passed on');
        assert(rec.detailShown, 'the "passed on" line is not shown inside the tile');
        assert(rec.oneRow, 'the tiles left one row');
        assert(rec.sw <= vp.width, 'sideways scroll');
        await shot(page, vp.width + '-kiosk');
        await ctx.close();
      });
    }

    await step('375x560: before the first walk the Areas card and Home say the list is still counting', async () => {
      const pending = Object.assign({}, overview, { busiestRepeaters: [], busiestPending: true });
      const routes = (ctx) => ctx.route(/\/api\/analytics\/dagi-area\?/, (route) => route.fulfill({ json: pending }));
      let { ctx, page } = await open(VIEWPORTS[1], '#/analytics?tab=dagi-areas&kommune=' + KOMMUNE, routes);
      await page.waitForSelector('.analytics-dagi-busiest-empty');
      const a = await readBox(page, '.analytics-dagi-busiest', 'h4', '.analytics-dagi-busiest-empty', 'li', 'a', 'span');
      assert.equal(a.title, TITLE);
      assert.match(a.note, PENDING);
      assert.equal(a.rows.length, 0);
      await shot(page, 'pending-areas');
      await ctx.close();
      ({ ctx, page } = await open(VIEWPORTS[1], '#/home?findKommune=' + KOMMUNE, routes));
      await page.waitForSelector('.home-area-repeaters');
      const h = await page.evaluate(() => document.querySelector('.home-area-repeaters').textContent);
      assert.match(h, PENDING);
      assert.equal(await page.evaluate(() => document.querySelectorAll('.home-area-repeaters li').length), 0);
      await ctx.close();
    });

    await step('no page errors', async () => {
      assert.deepEqual(errors, []);
    });
  } finally {
    await browser.close();
    await stop(srv.child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
