#!/usr/bin/env node
/**
 * E2E (#1030 M2): the DAGI area share card, on a real Go server with
 * share.areas.enabled on.
 *
 * The suite starts its own server (CORESCOPE_SERVER_BIN) on a migrated copy
 * of test-fixtures/e2e-fixture.db (or E2E_FIXTURE_DB, a copy already
 * prepared as in CI) with `share.areas.enabled: true`, so the area card is
 * served; a second server has it off. Nothing leaves the machine.
 *
 * Asserts:
 *   1. The raw /p?kommune=0665 HTML (crawler User-Agent) names the card as
 *      og:image (/api/dagi/kommune/0665/card.png?v=<12 hex>), 1200x630,
 *      with alt text naming Lemvig Kommune and the DAGI credit.
 *   2. That og:image loads in Chromium at 1440x900 and at 375x560 as a
 *      1200x630 image, as do the cards /p?landsdel=218546 and
 *      /p?dkregion=1082 name.
 *   3. Opened in a browser, /p?kommune=0665 still lands on
 *      #/map?kommune=0665 (the M1 handoff, unchanged).
 *   4. Invalid codes get the plain site document with their error status
 *      and no card: /p?kommune=9999 (404), /p?kommune=06a5 (400),
 *      /p?postnr=7620 (404, M4); their card URLs are 404/400.
 *   5. With share.areas off: the card is 404 and /p?kommune=0665 is the
 *      plain document with 200.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-issue-1030-m2-area-card-e2e.js
 * Optional: E2E_PORT_BASE (default 13900) is the first port tried;
 * E2E_FIXTURE_DB is the fixture to copy; SCREENSHOT_DIR writes the cards
 * and screenshots.
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn, execFileSync } = require('child_process');
const { chromium } = require('playwright');

const ROOT = __dirname;
const CRAWLER = 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)';
const SHOTS = process.env.SCREENSHOT_DIR || '';
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + e.message); }
}

function requiredFile(variable) {
  assert(process.env[variable], variable + ' is required; see the test header');
  const file = path.resolve(process.env[variable]);
  assert(fs.statSync(file).isFile(), file + ' must be a file');
  return file;
}

// freePort is the first port from E2E_PORT_BASE up that can be bound:
// other suites and servers may run on this machine.
async function freePort() {
  const base = Number(process.env.E2E_PORT_BASE || 13900);
  for (let port = base; port < base + 200; port++) {
    const ok = await new Promise(resolve => {
      const s = net.createServer();
      s.once('error', () => resolve(false));
      s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
    });
    if (ok) return port;
  }
  throw new Error('no free port from ' + base);
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const ended = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  await ended;
  clearTimeout(timer);
}

async function startServer(serverBin, dir, shareOn) {
  fs.mkdirSync(dir, { recursive: true });
  const db = path.join(dir, 'fixture.db');
  fs.copyFileSync(process.env.E2E_FIXTURE_DB || path.join(ROOT, 'test-fixtures/e2e-fixture.db'), db);
  execFileSync(requiredFile('CORESCOPE_MIGRATE_BIN'), ['-db', db], { stdio: 'pipe' });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    mqtt: { brokers: [] },
    share: { areas: { enabled: shareOn } },
  }));
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  let log = '';
  const child = spawn(serverBin, ['-config-dir', dir, '-db', db, '-public', path.join(ROOT, 'public'), '-port', String(port)],
    { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', c => { log = (log + c).slice(-60000); });
  child.stderr.on('data', c => { log = (log + c).slice(-60000); });
  for (let n = 0; n < 300; n++) {
    assert(child.exitCode === null && child.signalCode === null, 'server exited: ' + log);
    try {
      const r = await fetch(base + '/api/config/client', { signal: AbortSignal.timeout(2000) });
      if (r.ok) return { child, base, log: () => log };
    } catch (_) { /* not up yet */ }
    await delay(100);
  }
  throw new Error('server startup timed out: ' + log);
}

function meta(html, key) {
  const re = new RegExp('<meta (?:property|name)="' + key.replace(/[.:]/g, '\\$&') + '" content="([^"<>]*)">', 'g');
  const all = [...html.matchAll(re)];
  assert.equal(all.length, 1, 'exactly one ' + key + ' tag');
  return all[0][1].replace(/&amp;/g, '&');
}

async function crawl(url) {
  const r = await fetch(url, { headers: { 'User-Agent': CRAWLER } });
  return { status: r.status, html: await r.text() };
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1030-m2-'));
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  const servers = [];
  try {
    const on = await startServer(serverBin, path.join(scratch, 'on'), true);
    servers.push(on);
    const BASE = on.base;
    console.log('\n#1030 M2 — the DAGI area share card (' + BASE + ')\n');

    let lemvigCard = '';
    await step('/p?kommune=0665 names the card as og:image, 1200x630, with alt text', async () => {
      const { status, html } = await crawl(BASE + '/p?kommune=0665');
      assert.equal(status, 200);
      lemvigCard = meta(html, 'og:image');
      assert.match(lemvigCard, new RegExp('^' + BASE.replace(/[.]/g, '\\.') + '/api/dagi/kommune/0665/card\\.png\\?v=[0-9a-f]{12}$'));
      assert.equal(meta(html, 'og:image:width'), '1200');
      assert.equal(meta(html, 'og:image:height'), '630');
      const alt = meta(html, 'og:image:alt');
      assert(alt.startsWith('Map of Lemvig Kommune.'), 'alt ' + alt);
      assert(alt.includes('Klimadatastyrelsen'), 'alt has no DAGI credit: ' + alt);
      assert.equal(meta(html, 'og:title'), 'Lemvig Kommune on CoreScope');
    });

    for (const vp of [{ width: 1440, height: 900, name: '1440' }, { width: 375, height: 560, name: '375', phone: true }]) {
      await step('the card loads in Chromium at ' + vp.name + ' px as a 1200x630 image (kommune, landsdel, region)', async () => {
        const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, hasTouch: !!vp.phone, isMobile: !!vp.phone });
        try {
          const page = await ctx.newPage();
          const errors = [];
          page.on('pageerror', e => errors.push(String(e)));
          const cards = [['kommune-0665', lemvigCard]];
          for (const [name, q] of [['landsdel-218546', 'landsdel=218546'], ['region-1082', 'dkregion=1082']]) {
            cards.push([name, meta((await crawl(BASE + '/p?' + q)).html, 'og:image')]);
          }
          for (const [name, url] of cards) {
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
              if (vp.name === '1440') fs.writeFileSync(path.join(SHOTS, 'area-card-' + name + '.png'), await resp.body());
              await page.screenshot({ path: path.join(SHOTS, 'area-card-' + name + '-browser-' + vp.name + '.png') });
            }
          }
          assert.deepEqual(errors, []);
        } finally { await ctx.close(); }
      });
    }

    await step('opened in a browser, /p?kommune=0665 still lands on #/map?kommune=0665', async () => {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      try {
        await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/i, route => route.fulfill({ status: 204, body: '' }));
        const page = await ctx.newPage();
        await page.goto(BASE + '/p?kommune=0665');
        await page.waitForFunction(() => location.pathname === '/' && location.hash === '#/map?kommune=0665');
      } finally { await ctx.close(); }
    });

    await step('invalid codes: the plain site document with its error status, and no card', async () => {
      const site = (await crawl(BASE + '/')).html;
      for (const [q, code, card, cardCode] of [
        ['kommune=9999', 404, '/api/dagi/kommune/9999/card.png', 404],
        ['kommune=06a5', 400, '/api/dagi/kommune/06a5/card.png', 400],
        ['postnr=7620', 404, '/api/dagi/postnummer/7620/card.png', 404],
      ]) {
        const { status, html } = await crawl(BASE + '/p?' + q);
        assert.equal(status, code, q);
        assert.equal(html, site, q + ' is not the plain document');
        assert(!html.includes('card.png'), q + ' names a card');
        assert.equal((await fetch(BASE + card)).status, cardCode, card);
      }
    });

    // Stop the first server before the second starts: on macOS a probe bind
    // to 127.0.0.1 succeeds beside a wildcard listener, so freePort could
    // hand out the port still in use.
    await stop(on.child);
    const off = await startServer(serverBin, path.join(scratch, 'off'), false);
    servers.push(off);
    await step('share.areas off: the card is 404 and /p is the plain document', async () => {
      assert.equal((await fetch(off.base + '/api/dagi/kommune/0665/card.png')).status, 404);
      const { status, html } = await crawl(off.base + '/p?kommune=0665');
      assert.equal(status, 200);
      assert(!html.includes('card.png'), 'a card with sharing off');
    });
  } finally {
    for (const s of servers) await stop(s.child);
    await browser.close();
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
