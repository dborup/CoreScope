#!/usr/bin/env node
/**
 * E2E (#1035 M3): the "Location" view of Scope Audit, on a real Go server.
 *
 * The suite starts its own server (CORESCOPE_SERVER_BIN) on a migrated copy
 * of test-fixtures/e2e-fixture.db (or E2E_FIXTURE_DB), seeded with
 * test-fixtures/seed-1035-m3-location-nodes.sql through the #1055 harness
 * (tests/e2e-1055-live.js; ports from E2E_PORT_BASE, default 13900). Every
 * answer is the server's own GET /api/scope-check; nothing is routed.
 *
 * Asserts:
 *   1. Desktop 1280x900, light and dark: the cold deep link
 *      #/analytics?tab=scopes&sub=audit&sav=location makes one /api/scope-check
 *      request and lists the six Danish repeaters and rooms (not the
 *      companion, Malmö or the positionless one, which the summary counts),
 *      with the recommended chips, the default scope wording and the
 *      observer list; no time window; names with markup stay text; the
 *      muted chip colour is the theme's --text-muted; no judging words.
 *   2. Filters and sort are client-side and deep-linked: "Configured list
 *      without dk" writes slf= and keeps one row, a reload restores it;
 *      Name sort writes sls=; search narrows to Frederiksberg; no request.
 *   3. The Location button from the Declarations view writes sav=location.
 *   4. 375x560 with touch, light and dark: from the Declarations view a
 *      real tap on Location, the rows as cards inside the screen, no
 *      sideways scroll, the filter usable.
 *
 * Needs: CORESCOPE_SERVER_BIN, CORESCOPE_MIGRATE_BIN; optional
 * CHROMIUM_PATH, E2E_PORT_BASE, E2E_FIXTURE_DB, SCREENSHOT_DIR.
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { requiredFile, stop, startServer, tapInPlace } = require('./tests/e2e-1055-live');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const SEED = 'test-fixtures/seed-1035-m3-location-nodes.sql';
const LISTED = [1, 2, 3, 4, 5, 6].map((n) => 'e1035' + '3' + String(n).padStart(2, '0') + '0'.repeat(55) + String(n));
const LOCATION = '/#/analytics?tab=scopes&sub=audit&sav=location';
const AUDIT = '/#/analytics?tab=scopes&sub=audit';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

async function open(browser, base, opts) {
  const ctx = await browser.newContext(Object.assign({ viewport: { width: 1280, height: 900 } }, opts.ctx || {}));
  await ctx.addInitScript((theme) => { try { localStorage.setItem('meshcore-theme', theme); } catch (_) {} }, opts.theme || 'light');
  const page = await ctx.newPage();
  const errors = [], requests = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('request', (r) => { if (new URL(r.url()).pathname === '/api/scope-check') requests.push(r.url()); });
  await page.goto(base + opts.hash, { waitUntil: 'domcontentloaded' });
  return { ctx, page, errors, requests };
}

const rowsLoaded = (page, n) => page.waitForFunction((n) => {
  const m = document.getElementById('scope-audit-message');
  return m && m.dataset.loaded && document.querySelectorAll('#scope-audit-rows tr').length === n;
}, n, { timeout: 15000 });
const rowKeys = (page) => page.$$eval('#scope-audit-rows tr', (els) => els.map((e) => e.dataset.publicKey));
const hashParams = (page) => page.evaluate(() => Object.fromEntries(new URLSearchParams(location.hash.split('?')[1] || '')));
async function shot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, '1035-m3-' + name + '.png'), fullPage: false });
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1035-m3-'));
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  let server = null;
  try {
    server = await startServer(serverBin, path.join(scratch, 'srv'), {}, SEED);
    const BASE = server.base;
    console.log('\n#1035 M3 — Scope Audit Location view (' + BASE + ')\n');

    for (const theme of ['light', 'dark']) {
      await step('desktop ' + theme + ': the cold deep link lists the Danish repeaters and rooms', async () => {
        const { ctx, page, errors, requests } = await open(browser, BASE, { hash: LOCATION, theme });
        await rowsLoaded(page, 6);
        await page.waitForTimeout(800);
        assert.equal(requests.length, 1, 'one bulk request: ' + requests);
        assert.deepEqual((await rowKeys(page)).sort(), LISTED.slice().sort());
        const summary = await page.textContent('#scope-audit-summary');
        assert.match(summary, /^6 repeaters and rooms with a position in Denmark/);
        assert.match(summary, /1 cannot be decoded/);
        assert.match(summary, /configured list reported for 2 \(1 without dk\)/);
        // The fixture's own repeaters stand outside Denmark: the counts are the API's.
        const api = await (await page.request.get(BASE + '/api/scope-check')).json();
        assert.equal(api.summary.total, 6);
        assert.ok(api.summary.outside >= 1 && api.summary.unpositioned >= 1, JSON.stringify(api.summary));
        const pop = await page.textContent('#scope-audit-population');
        assert.ok(pop.includes(api.summary.outside + ' with a position outside Denmark, ' + api.summary.unpositioned + ' without an advertised position'), pop);
        assert.ok(api.rows.every((r) => r.role === 'repeater' || r.role === 'room'), 'companions are never listed');
        assert.match(pop, /rules at commit [0-9a-f]{7}/);
        const href = await page.getAttribute('#scope-audit-population a', 'href');
        assert.match(href, /^https:\/\/meshguide\.dk\//);
        // Location button active, no window buttons.
        assert.equal(await page.getAttribute('[data-audit-view="location"]', 'class'), 'tab-btn active');
        assert.equal(await page.isVisible('#scopes-panel-audit [data-audit-window]'), false, 'no time window');
        assert.equal(await page.isVisible('#scope-audit-location-filter'), true);
        // Odense: recommendation with region + postal scopes, its default, the list.
        const odense = page.locator('#scope-audit-rows tr[data-public-key="' + LISTED[0] + '"]');
        const rec = await odense.locator('[data-testid="scope-location-recommended"] .badge-scope').allTextContents();
        for (const s of ['dk', 'dk-fyn-odense', 'dk-fyn', 'dk5', 'dk5000']) assert.ok(rec.includes(s), s + ' in ' + rec);
        assert.match(await odense.textContent(), /5000 Odense C/);
        assert.match(await odense.locator('[data-testid="scope-location-default"]').textContent(), /^dk\s*the recommended default scope \(from an earlier scoped advert\)$/);
        const list = await odense.locator('[data-testid="scope-location-list"]').textContent();
        assert.match(list, /Has 2 of \d+ recommended · also \*/);
        assert.deepEqual(await odense.locator('[data-testid="scope-location-unknown"] .badge-scope').allTextContents(), ['dk-kb']);
        assert.match(list, /Observer report, 2026-12-01/);
        // Frederiksberg: no postal scopes, dk2100 not a meshguide scope.
        const frb = await page.textContent('#scope-audit-rows tr[data-public-key="' + LISTED[1] + '"]');
        assert.match(frb, /2000 Frederiksberg/);
        assert.match(frb, /No postal scopes here/);
        assert.match(frb, /dk2100\s*not among meshguide\.dk’s scopes/);
        assert.match(await page.textContent('#scope-audit-rows tr[data-public-key="' + LISTED[4] + '"]'), /cannot be decoded\s*the newest flood advert \(\d{4}-\d\d-\d\d\) was scoped with a region this instance has no name for/);
        // Markup in a name stays text.
        assert.match(await page.textContent('#scope-audit-rows tr[data-public-key="' + LISTED[5] + '"] a'), /<img src=x/);
        assert.equal(await page.evaluate(() => window.__xss1035), undefined);
        // Neutral words only.
        const all = await page.textContent('#scopes-panel-audit');
        assert.doesNotMatch(all, /\b(misconfigured|wrong|incorrect|fault|error)\b/i);
        // The muted chip takes the theme's colour.
        const c = await page.evaluate(() => {
          const chip = document.querySelector('#scope-audit-rows .scope-check-chip-muted');
          const probe = document.createElement('span'); probe.style.color = 'var(--text-muted)'; document.body.appendChild(probe);
          const want = getComputedStyle(probe).color; probe.remove();
          return { got: chip && getComputedStyle(chip).color, want };
        });
        assert.equal(c.got, c.want, 'muted chip colour');
        await shot(page, 'desktop-' + theme);
        assert.deepEqual(errors, []);
        await ctx.close();
      });
    }

    await step('filters, sort and search: client-side and deep-linked', async () => {
      const { ctx, page, errors, requests } = await open(browser, BASE, { hash: LOCATION, theme: 'light' });
      await rowsLoaded(page, 6);
      await page.selectOption('#scope-audit-location-filter', 'list-without-dk');
      await rowsLoaded(page, 1);
      assert.deepEqual(await rowKeys(page), [LISTED[3]]);
      const not = await page.locator('[data-testid="scope-location-not-listed"] .badge-scope').allTextContents();
      assert.ok(not.includes('dk'), 'dk is among the recommended scopes not in the list: ' + not);
      assert.deepEqual(await page.locator('[data-testid="scope-location-unknown"] .badge-scope').allTextContents(), ['europa']);
      let p = await hashParams(page);
      assert.equal(p.sav, 'location'); assert.equal(p.slf, 'list-without-dk');
      await page.selectOption('#scope-audit-location-filter', 'default-elsewhere');
      await rowsLoaded(page, 2);
      assert.deepEqual((await rowKeys(page)).sort(), [LISTED[1], LISTED[2]].sort());
      await page.selectOption('#scope-audit-location-filter', '');
      await page.selectOption('#scope-audit-location-sort', 'name');
      await rowsLoaded(page, 6);
      const names = await page.$$eval('#scope-audit-rows tr td:first-child a', (els) => els.map((e) => e.textContent));
      assert.deepEqual(names, names.slice().sort((a, b) => a.localeCompare(b, 'da')), 'sorted by name: ' + names);
      p = await hashParams(page);
      assert.equal(p.sls, 'name'); assert.equal(p.slf, undefined);
      await page.fill('#scope-audit-search', 'frederiksberg');
      await rowsLoaded(page, 1);
      assert.deepEqual(await rowKeys(page), [LISTED[1]]);
      assert.equal(requests.length, 1, 'filtering, sorting and search make no request');
      // A reload restores the filter from the URL.
      await page.goto(BASE + LOCATION + '&slf=list-without-dk', { waitUntil: 'domcontentloaded' });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await rowsLoaded(page, 1);
      assert.equal(await page.inputValue('#scope-audit-location-filter'), 'list-without-dk');
      assert.deepEqual(errors, []);
      await ctx.close();
    });

    await step('the Location button from Declarations writes sav=location', async () => {
      const { ctx, page, errors, requests } = await open(browser, BASE, { hash: AUDIT, theme: 'light' });
      await page.waitForSelector('[data-audit-view="location"]', { state: 'visible', timeout: 15000 });
      assert.equal(requests.length, 0, 'the declared view does not ask for the list');
      await page.click('[data-audit-view="location"]');
      await rowsLoaded(page, 6);
      assert.equal((await hashParams(page)).sav, 'location');
      await page.click('[data-audit-view="declared"]');
      await page.waitForFunction(() => !/sav=/.test(location.hash));
      assert.deepEqual(errors, []);
      await ctx.close();
    });

    for (const theme of ['light', 'dark']) {
      await step('375x560 touch ' + theme + ': a real tap opens Location, cards inside the screen', async () => {
        const { ctx, page, errors } = await open(browser, BASE, {
          hash: AUDIT, theme, ctx: { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
        });
        await page.waitForSelector('[data-audit-view="location"]', { state: 'visible', timeout: 15000 });
        // The fixed bottom nav covers the screen's last 48 px; a user scrolls the button above it.
        await page.$eval('[data-audit-view="location"]', (e) => e.scrollIntoView({ block: 'center' }));
        await tapInPlace(page, '[data-audit-view="location"]', 24);
        await rowsLoaded(page, 6);
        await page.selectOption('#scope-audit-location-filter', 'list-reported');
        await rowsLoaded(page, 2);
        const r = await page.evaluate(() => {
          const bad = [];
          document.querySelectorAll('#scopes-panel-audit, #scopes-panel-audit *').forEach((e) => {
            if (e.closest('datalist, option, thead')) return;
            const b = e.getBoundingClientRect();
            if (b.width && (b.left < -0.5 || b.right > 375.5)) bad.push((e.id || e.className || e.tagName) + ' ' + Math.round(b.left) + '..' + Math.round(b.right));
          });
          const td = document.querySelector('#scope-audit-rows td');
          return { bad, scrollWidth: document.documentElement.scrollWidth, display: td && getComputedStyle(td).display };
        });
        assert.deepEqual(r.bad, [], 'boxes outside the screen');
        assert.equal(r.scrollWidth, 375, 'sideways scroll');
        assert.equal(r.display, 'block', 'rows are cards on a phone');
        await page.$eval('#scope-audit-rows', (e) => e.scrollIntoView({ block: 'start' }));
        await shot(page, 'mobile-' + theme);
        assert.deepEqual(errors, []);
        await ctx.close();
      });
    }
  } finally {
    await browser.close().catch(() => {});
    if (server) await stop(server.child);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
