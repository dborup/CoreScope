#!/usr/bin/env node
/**
 * E2E (#1037 M1, M3): resilience per kommune on a real Go server.
 *
 * The suite starts its own server (CORESCOPE_SERVER_BIN) with station
 * details on, on a migrated copy of test-fixtures/e2e-fixture.db (or
 * E2E_FIXTURE_DB) seeded with the #1036 seeds (seed-1036-dagi-links.sql,
 * seed-1036-dagi-cuts.sql: Guldborgsund's four repeaters hang on
 * Stubbekøbing S) and test-fixtures/seed-1037-dagi-power.sql (Stubbekøbing
 * S mains + battery, Nykøbing solar + battery).
 *
 * Asserts, at 375x560 (touch, real taps) and 1280x800, light and dark:
 *   1. The real GET /api/analytics/dagi-area?kommune=0376 carries power:
 *      2 of 4 repeaters, the two classes, not enough for shares; the cuts
 *      answer for 0376 gives Stubbekøbing S rides-through.
 *   2. From a cold #/analytics?tab=dagi-areas, a tap on Guldborgsund's row
 *      shows the overview with the "Power cut" block: "Power source known
 *      for 2 of 4 repeaters.", the classes in the Power cut tab's words, both
 *      stations linked (44 px), the solar caveat, no percentage and nothing
 *      that calls the kommune weak; no request for power of its own (one
 *      dagi-area request for the pick).
 *   3. "Depends on" gives Stubbekøbing S's power ("Rides through (mains and
 *      battery)") with "Power source known for 1 of 1 repeater listed."
 *   4. The account page, with the account answers stubbed (the server runs
 *      without accounts): the owner's row carries the hint when the link has
 *      powerHint; signed out there is no hint anywhere.
 *   5. No sideways scroll, no console errors.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-issue-1037-dagi-power-e2e.js
 * Optional: E2E_PORT_BASE is the first port tried; E2E_FIXTURE_DB is the
 * fixture to copy; SCREENSHOT_DIR writes screenshots.
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { tapWhenSettled } = require('./tests/e2e-tap');
const { requiredFile, stop, startServer } = require('./tests/e2e-1055-live');

const SHOTS = process.env.SCREENSHOT_DIR || '';
const SEEDS = ['test-fixtures/seed-1036-dagi-links.sql', 'test-fixtures/seed-1036-dagi-cuts.sql', 'test-fixtures/seed-1037-dagi-power.sql'];
const CONFIG = { apiKey: 'e2e-1037-admin-key-strong-enough', antennaClaims: { enabled: true, detailsEnabled: true } };
const STUBBE = 'e1036d0200000000000000000000000000000000000000000000000000000002';
const NYK = 'e1036d0300000000000000000000000000000000000000000000000000000003';
const GULD = '0376';
const WEAK = /weak|poor|vulnerab|fragile|at risk|\bwill\b/i;

let passed = 0;
async function step(name, fn) {
  await fn();
  passed++;
  console.log('  ✓ ' + name);
}

async function noSideways(page) {
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(over <= 0, `sideways scroll of ${over}px`);
}

function watchErrors(page) {
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() !== 'error' || /favicon|ERR_ABORTED|net::|status of 40[134]/.test(m.text())) return;
    errors.push(m.text() + ' @ ' + ((m.location() || {}).url || ''));
  });
  return errors;
}

async function shot(locator, name) {
  if (SHOTS) await locator.screenshot({ path: path.join(SHOTS, `1037-${name}.png`) });
}

async function api(base, url) {
  const r = await fetch(base + url);
  assert.equal(r.status, 200, url);
  return r.json();
}

async function apiShape(base) {
  await step('the overview carries Guldborgsund\'s power block; the cut its class', async () => {
    const o = await api(base, '/api/analytics/dagi-area?kommune=' + GULD);
    assert.equal(o.row.repeaters, 4);
    assert.deepEqual(o.power && [o.power.repeaters, o.power.withPower, o.power.enough], [4, 2, false]);
    assert.equal(o.power.classes.independent, 1);
    assert.equal(o.power.classes.ridesThrough, 1);
    assert.deepEqual(o.power.stations.map((s) => [s.pubkey, s.class]), [[NYK, 'independent'], [STUBBE, 'rides-through']]);
    // #1813: pending until the server has read every packet and walked them.
    let c = await api(base, '/api/analytics/dagi-links/cuts?layer=kommune&area=' + GULD);
    for (let i = 0; c.pending && i < 60; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      c = await api(base, '/api/analytics/dagi-links/cuts?layer=kommune&area=' + GULD);
    }
    assert.ok(!c.pending, 'the cuts are still pending after a minute');
    assert.equal(c.areas[0].cuts[0].repeater.pubkey, STUBBE);
    assert.equal(c.areas[0].cuts[0].power, 'rides-through');
  });
}

const json = (route, status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

async function run(browser, base, phone, theme) {
  const viewport = phone ? { width: 375, height: 560 } : { width: 1280, height: 800 };
  const ctx = await browser.newContext({ viewport, hasTouch: phone, isMobile: phone, baseURL: base, colorScheme: theme });
  await ctx.addInitScript((t) => {
    try {
      localStorage.setItem('meshcore-theme', t);
      ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
    } catch (e) { /* none */ }
  }, theme);
  const page = await ctx.newPage();
  const errors = watchErrors(page);
  const reqs = [];
  page.on('request', (r) => { const u = new URL(r.url()); if (u.pathname.startsWith('/api/')) reqs.push(u.pathname + u.search); });
  const label = `${phone ? '375x560' : '1280x800'} ${theme}`;
  const tag = `${phone ? 'phone' : 'desktop'}-${theme}`;
  const block = page.locator('[data-testid="dagi-power"]');

  await step(`${label}: a tap on Guldborgsund shows the power block`, async () => {
    await page.goto('/#/analytics?tab=dagi-areas');
    const pick = `.analytics-dagi-row[data-code="${GULD}"] .analytics-dagi-pick`;
    await page.waitForSelector(pick, { timeout: 20000 });
    reqs.length = 0;
    if (phone) await tapWhenSettled(page, pick);
    else await page.click(pick);
    await block.waitFor({ timeout: 20000 });
    assert.equal((await block.locator('h4').textContent()).trim(), 'Power cut');
    assert.equal((await block.locator('.analytics-dagi-power-known').textContent()).trim(), 'Power source known for 2 of 4 repeaters.');
    const classes = await block.locator('.analytics-dagi-power-classes li').allTextContents();
    assert.deepEqual(classes, ['Independent (solar and battery): 1', 'Rides through (mains and battery): 1']);
    const names = block.locator('.analytics-dagi-power-name');
    assert.deepEqual(await names.evaluateAll((as) => as.map((a) => a.getAttribute('href'))), ['#/nodes/' + NYK, '#/nodes/' + STUBBE]);
    const text = await block.textContent();
    assert.match(text, /Owners who fill this in often run solar/);
    assert.doesNotMatch(text, /%/);
    assert.doesNotMatch(text, WEAK);
    for (const box of await names.evaluateAll((as) => as.map((a) => { const r = a.getBoundingClientRect(); return [r.width, r.height]; }))) {
      assert.ok(box[1] >= 44, `a station link is ${box[1]} px high, not a 44 px tap target`);
    }
    // The block comes with the overview: no request of its own.
    assert.equal(reqs.filter((u) => /^\/api\/analytics\/dagi-area\?/.test(u)).length, 1, reqs.join(', '));
    assert.equal(reqs.filter((u) => /stations|power/.test(u)).length, 0, reqs.join(', '));
    await noSideways(page);
    await shot(block, `${tag}-power`);
  });

  await step(`${label}: Depends on gives the repeater's power source`, async () => {
    const dep = page.locator('[data-testid="dagi-links-card"] [data-testid="dagi-cuts"]');
    await dep.locator('.analytics-dagi-cuts-power-summary').waitFor({ timeout: 20000 });
    assert.deepEqual(await dep.locator('.analytics-dagi-cuts-power').allTextContents(), ['Power: Rides through (mains and battery).']);
    assert.equal((await dep.locator('.analytics-dagi-cuts-power-summary').textContent()).trim(), 'Power source known for 1 of 1 repeater listed.');
    assert.doesNotMatch(await dep.textContent(), /\bwill\b/i);
    await noSideways(page);
    await shot(page.locator('[data-testid="dagi-links-card"]'), `${tag}-depends`);
  });

  await step(`${label}: a tap on a station opens its node page`, async () => {
    const sel = `[data-testid="dagi-power"] a[href="#/nodes/${NYK}"]`;
    if (phone) await tapWhenSettled(page, sel);
    else await page.click(sel);
    await page.waitForFunction((pk) => location.hash.indexOf('#/nodes/' + pk) === 0, NYK, { timeout: 10000 });
  });

  assert.deepEqual(errors, [], 'console errors');
  await ctx.close();
}

// The account page with the account answers stubbed: the server runs with
// accounts off. signedIn false answers 401, as the real server does.
async function account(browser, base, phone, theme, signedIn) {
  const viewport = phone ? { width: 375, height: 560 } : { width: 1280, height: 800 };
  const ctx = await browser.newContext({ viewport, hasTouch: phone, isMobile: phone, baseURL: base, colorScheme: theme });
  await ctx.addInitScript((t) => { try { localStorage.setItem('meshcore-theme', t); } catch (e) { /* none */ } }, theme);
  const DAY = Date.UTC(2026, 11, 1);
  await ctx.route((u) => new URL(u).pathname.startsWith('/api/account'), (r) => {
    const p = new URL(r.request().url()).pathname;
    if (p === '/api/account/config') return json(r, 200, { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200 });
    if (p === '/api/account' && signedIn) {
      return json(r, 200, { identityPrefix: 'a1b2c3d4', identityName: 'E2E', signedInAt: DAY, myNodes: [], identities: [],
        limits: { maxMyNodes: 200, maxOwnersPerNode: 5, maxNodesPerCode: 20, maxLinkedNodes: 200, objectionDays: 30 },
        links: [{ pubkey: STUBBE, name: 'DK1036 Stubbekoebing', role: 'repeater', linkId: '1', tier: 'verified', method: 'manual', linkedAt: DAY,
          showPublic: false, showPublicConsent: 0, coOwners: [], powerHint: { cutOff: 3, hours: 168 } },
        { pubkey: NYK, name: 'DK1036 Nykoebing', role: 'repeater', linkId: '2', tier: 'verified', method: 'manual', linkedAt: DAY,
          showPublic: false, showPublicConsent: 0, coOwners: [] }],
        notices: [], unreadNotices: 0, sync: { favorites: false }, favorites: [] });
    }
    return json(r, 401, { error: 'not signed in' });
  });
  const page = await ctx.newPage();
  const errors = watchErrors(page);
  const label = `${phone ? '375x560' : '1280x800'} ${theme} ${signedIn ? 'owner' : 'signed out'}`;
  await step(`${label}: the account page ${signedIn ? 'asks the owner for the power source' : 'shows no hint'}`, async () => {
    await page.goto('/#/account?tab=links');
    if (signedIn) {
      const hint = page.locator(`[data-testid="account-owner-card"][data-pubkey="${STUBBE}"] [data-testid="account-power-hint"]`);
      await hint.waitFor({ timeout: 20000 });
      assert.equal((await hint.textContent()).trim(), 'In the last 7 days, every counted link from 3 other repeaters to the rest of the network went through this one. ' +
        'Add its power source under Edit station data, so the area page can show it.');
      assert.equal(await page.locator(`[data-testid="account-owner-card"][data-pubkey="${NYK}"] [data-testid="account-power-hint"]`).count(), 0);
      await noSideways(page);
      await shot(page.locator(`[data-testid="account-owner-card"][data-pubkey="${STUBBE}"]`), `${phone ? 'phone' : 'desktop'}-${theme}-owner-hint`);
    } else {
      await page.waitForSelector('#app *', { timeout: 20000 });
      await page.waitForTimeout(500);
      assert.equal(await page.locator('[data-testid="account-power-hint"]').count(), 0);
    }
  });
  assert.deepEqual(errors, [], 'console errors');
  await ctx.close();
}

(async () => {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1037-'));
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  let server = null;
  let browser = null;
  try {
    server = await startServer(serverBin, path.join(scratch, 'srv'), {}, SEEDS, CONFIG);
    await apiShape(server.base);
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
    for (const theme of ['light', 'dark']) {
      await run(browser, server.base, true, theme);
      await run(browser, server.base, false, theme);
    }
    await account(browser, server.base, true, 'light', true);
    await account(browser, server.base, true, 'dark', false);
    await account(browser, server.base, false, 'dark', true);
    console.log(`\n${passed} passed`);
  } catch (e) {
    console.error('  ✗ ' + (e && e.stack || e));
    if (server) console.error(server.log().slice(-3000));
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close();
    if (server) await stop(server.child);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
})();
