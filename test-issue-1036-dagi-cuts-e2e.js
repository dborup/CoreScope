#!/usr/bin/env node
/**
 * E2E (#1036 M2): Analytics › Areas (DAGI), the picked area's "Depends on",
 * on a real Go server.
 *
 * The suite starts its own server (CORESCOPE_SERVER_BIN) on a migrated copy
 * of test-fixtures/e2e-fixture.db (or E2E_FIXTURE_DB), seeded with the M1
 * seed (test-fixtures/seed-1036-dagi-links.sql) and then
 * test-fixtures/seed-1036-dagi-cuts.sql: a chain Odense → Nyborg → Korsør →
 * Vordingborg → Stubbekøbing S, three more Guldborgsund repeaters that only
 * Stubbekøbing S hears, and Bornholm (Rønne, Nexø, Aakirkeby) with no link
 * out. Every seeded time is relative to now.
 *
 * Asserts, at 375x560 (touch, real taps) and 1280x800, light and dark:
 *   1. The real GET /api/analytics/dagi-links/cuts?layer=kommune lists
 *      Guldborgsund (0376) with the one cut Stubbekøbing S (3 of 4 cut off)
 *      and Bornholm as a separate network of 3; nothing else.
 *   2. A cold deep link to kommune=0376 shows "Depends on" in the area card:
 *      one item, linked to Stubbekøbing S's node page, saying every counted
 *      link from 3 of the 4 repeaters in Guldborgsund went through it, and
 *      the few-observers caveat; never "will" fail; exactly one cuts request
 *      for the pick; the repeater link is at least 44x44 px; no sideways
 *      scroll. A tap on it opens the node page.
 *   3. Bornholm (kommune=0400) says "separate radio network" and lists no
 *      repeater.
 *   4. Nyborg (kommune=0450) says no single relay carried every counted
 *      link from 3 or more of its repeaters.
 *   5. No console errors.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-issue-1036-dagi-cuts-e2e.js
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
const SEEDS = ['test-fixtures/seed-1036-dagi-links.sql', 'test-fixtures/seed-1036-dagi-cuts.sql'];
const STUBBE = 'e1036d0200000000000000000000000000000000000000000000000000000002';
const ROOM = 'e1767a' + STUBBE.slice(6);
const GULD = '0376';
const BORNHOLM = '0400';
const NYBORG = '0450';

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
    if (m.type() !== 'error' || /favicon|ERR_ABORTED|net::/.test(m.text())) return;
    errors.push(m.text() + ' @ ' + ((m.location() || {}).url || ''));
  });
  return errors;
}

// The area card only: the tab under it is long (the whole comparison).
async function shot(page, name) {
  if (SHOTS) await page.locator('[data-testid="dagi-links-card"]').screenshot({ path: path.join(SHOTS, `1036-m2-${name}.png`) });
}

async function api(base, url) {
  const r = await fetch(base + url);
  assert.equal(r.status, 200, url);
  return r.json();
}

async function apiShape(base, room) {
  await step('the cuts endpoint lists Guldborgsund\'s bridge and Bornholm as a separate network', async () => {
    // #1813: pending until the server has read every packet and walked them.
    let k = await api(base, '/api/analytics/dagi-links/cuts?layer=kommune');
    for (let i = 0; k.pending && i < 60; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      k = await api(base, '/api/analytics/dagi-links/cuts?layer=kommune');
    }
    assert.ok(!k.pending, 'the cuts are still pending after a minute');
    assert.equal(k.layer, 'kommune');
    assert.deepEqual(k.areas.map((a) => a.area.code), [GULD]);
    const g = k.areas[0];
    assert.equal(g.repeaters, room ? 3 : 4);
    assert.deepEqual(k.rules.roles, ['repeater', 'room']);
    assert.equal(g.rooms || 0, room ? 1 : 0);
    if (!room) assert.equal(g.cuts.length, 1);
    const bridge = g.cuts.find((c) => c.repeater.pubkey === (room ? ROOM : STUBBE));
    assert.ok(bridge, JSON.stringify(g.cuts));
    assert.equal(!!bridge.repeater.room, room);
    assert.equal(bridge.repeater.pubkey, room ? ROOM : STUBBE);
    assert.equal(bridge.cutOffHere, 3);
    assert.equal(bridge.cutOff, 3);
    assert.equal(k.mainRepeaters, room ? 7 : 8);
    assert.equal(k.networks.length, 1);
    assert.equal(k.networks[0].repeaters, 3);
    assert.deepEqual(k.networks[0].areas.map((a) => [a.area.code, a.count]), [[BORNHOLM, 3]]);
    assert.equal(k.rules.minCutOff, 3);
  });
}

async function run(browser, base, phone, theme, room) {
  const key = room ? ROOM : STUBBE;
  const viewport = phone ? { width: 375, height: 560 } : { width: 1280, height: 800 };
  const ctx = await browser.newContext({ viewport, hasTouch: true, isMobile: phone, baseURL: base, colorScheme: theme });
  await ctx.addInitScript((t) => { try { localStorage.setItem('meshcore-theme', t); } catch (e) { /* none */ } }, theme);
  const page = await ctx.newPage();
  const errors = watchErrors(page);
  const cuts = [];
  page.on('request', (r) => { if (/\/api\/analytics\/dagi-links\/cuts\?/.test(r.url())) cuts.push(new URL(r.url()).search); });
  const label = `${phone ? '375x560' : '1280x800'} ${theme}`;
  const tag = `${room ? 'room-' : ''}${phone ? 'phone' : 'desktop'}-${theme}`;
  const dep = page.locator('[data-testid="dagi-links-card"] [data-testid="dagi-cuts"]');

  await step(`${label}: Guldborgsund depends on Stubbekøbing S`, async () => {
    await page.goto(`/#/analytics?tab=dagi-areas&kommune=${GULD}`);
    await dep.locator('.analytics-dagi-cuts-caveat').waitFor({ timeout: 20000 });
    assert.equal((await dep.locator('h5').textContent()).trim(), 'Depends on');
    const items = dep.locator('.analytics-dagi-cuts-item').filter({ hasText: 'DK1036 Stubbekoebing' });
    assert.equal(await items.count(), 1);
    const link = items.locator('a');
    assert.equal(await link.getAttribute('href'), '#/nodes/' + key);
    assert.equal((await link.textContent()).trim(), room ? 'DK1036 Stubbekoebing (room server)' : 'DK1036 Stubbekoebing');
    if (room) {
      assert.match(await dep.textContent(), /3 repeaters and 1 relaying room server/);
      assert.match(await page.locator('[data-testid="dagi-links-card"]').textContent(), /room servers seen relaying in a flood path/);
    }
    const text = await dep.textContent();
    assert.match(await items.locator('.analytics-dagi-cuts-text').textContent(), room ? /^Every counted link from all 3 repeaters in Guldborgsund/ : /^Every counted link from 3 of the 4 repeaters in Guldborgsund to the rest of the network went through it in .*\.$/);
    assert.match(text, /A relay can look critical only because we have few observers there/);
    assert.doesNotMatch(text, /\bwill\b/i);
    assert.deepEqual(cuts, ['?layer=kommune&area=' + GULD]);
    const box = await link.evaluate((a) => { const r = a.getBoundingClientRect(); return [r.width, r.height]; });
    assert.ok(box[0] >= 44 && box[1] >= 44, `the repeater link is ${box[0]}x${box[1]} px, not a 44 px tap target`);
    await noSideways(page);
    await shot(page, `${tag}-guldborgsund`);
  });

  await step(`${label}: a tap on the relay opens its node page`, async () => {
    const sel = '[data-testid="dagi-cuts"] .analytics-dagi-cuts-item a[href="#/nodes/' + key + '"]';
    await tapWhenSettled(page, sel);
    await page.waitForFunction((pk) => location.hash.indexOf('#/nodes/' + pk) === 0, key, { timeout: 10000 });
  });

  await step(`${label}: Bornholm is a separate radio network`, async () => {
    await page.goto(`/#/analytics?tab=dagi-areas&kommune=${BORNHOLM}`);
    await page.reload();
    const sep = dep.locator('.analytics-dagi-cuts-separate');
    await sep.waitFor({ timeout: 20000 });
    assert.match(await sep.textContent(), /^The 3 repeaters with counted links in Bornholm are a separate radio network with no counted link to the main network in /);
    assert.equal(await dep.locator('.analytics-dagi-cuts-item').count(), 0);
    assert.equal(await dep.locator('.analytics-dagi-cuts-none').count(), 0);
    assert.match(await dep.textContent(), /With few observers there, a link may exist that no observer heard\./);
    await noSideways(page);
    await shot(page, `${tag}-bornholm`);
  });

  await step(`${label}: Nyborg depends on no single relay`, async () => {
    await page.goto(`/#/analytics?tab=dagi-areas&kommune=${NYBORG}`);
    await page.reload();
    const none = dep.locator('.analytics-dagi-cuts-none');
    await none.waitFor({ timeout: 20000 });
    assert.match(await none.textContent(), /no single relay carried every counted link from 3 or more of the repeaters in Nyborg to the rest of the network\./);
    await noSideways(page);
  });

  assert.deepEqual(errors, [], 'console errors');
  await ctx.close();
}

(async () => {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1036-m2-'));
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  let server = null;
  let browser = null;
  try {
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
    for (const room of [false, true]) {
      const seeds = room ? SEEDS.concat('test-fixtures/seed-1767-dagi-rooms.sql') : SEEDS;
      server = await startServer(serverBin, path.join(scratch, room ? 'room' : 'srv'), {}, seeds, {});
      await apiShape(server.base, room);
      for (const theme of ['light', 'dark']) {
        await run(browser, server.base, true, theme, room);
        await run(browser, server.base, false, theme, room);
      }
      await stop(server.child);
      server = null;
    }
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
