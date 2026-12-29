#!/usr/bin/env node
/**
 * E2E (#1036 M1): Analytics › Areas (DAGI) › "Links between areas", on a
 * real Go server.
 *
 * The suite starts its own server (CORESCOPE_SERVER_BIN) on a migrated copy
 * of test-fixtures/e2e-fixture.db (or E2E_FIXTURE_DB), seeded with
 * test-fixtures/seed-1036-dagi-links.sql: six repeaters, three of them
 * observers, and zero-hop adverts that give the server's neighbour graph a
 * Nyborg ↔ Korsør link (Fyn ↔ Vest- og Sydsjælland), an Odense ↔ Nyborg link
 * inside Fyn, a Nexø ↔ Rønne link inside Bornholm and a Skagen ↔ Korsør link
 * of about 268 km. Every seeded time is relative to now.
 *
 * Asserts, at 375x560 (touch, real taps) and 1280x800, light and dark:
 *   1. The cold deep link #/analytics?tab=dagi-areas&view=links shows the
 *      links view: "Links between areas" pressed, the comparison hidden;
 *      exactly two /api/analytics/dagi-links requests (landsdel and region)
 *      and no /api/analytics/dagi-areas request; the Vest- og Sydsjælland ↔
 *      Fyn row says "1 link · heard 6 times"; the regioner line names
 *      Region Syddanmark ↔ Region Sjælland; Bornholm has the island wording
 *      (only "no counted radio link", never "no radio link");
 *      the heard help says it is not traffic; the 268 km link is folded
 *      under "Unlikely links (over 120 km), not counted (1)"; no sideways
 *      scroll.
 *   2. A tap on the row opens its top link, which links both repeaters'
 *      node pages and gives the distance (22.3 km); each repeater link is
 *      itself at least 44 px tall on the phone; the row's accessible name
 *      does not start with the "▸" marker.
 *   3. "Compare areas" removes view= and shows the comparison; "Links
 *      between areas" puts it back with no new request.
 *   4. A picked kommune (kommune=0450, Nyborg) gets "Links to neighbouring
 *      kommuner" with Slagelse and Odense, from one area= request.
 *   5. A picked Bornholm (landsdel=218534) says it has no counted link out.
 *   6. No console errors.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-issue-1036-dagi-links-e2e.js
 * Optional: E2E_PORT_BASE (default 13900) is the first port tried;
 * E2E_FIXTURE_DB is the fixture to copy; SCREENSHOT_DIR writes screenshots.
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
const SEED = 'test-fixtures/seed-1036-dagi-links.sql';
const NYBORG = 'e1036a0100000000000000000000000000000000000000000000000000000001';
const KORSOER = 'e1036a0200000000000000000000000000000000000000000000000000000002';

let passed = 0;
async function step(name, fn) {
  await fn();
  passed++;
  console.log('  ✓ ' + name);
}

const hashParams = (page) => page.evaluate(() => Object.fromEntries(new URLSearchParams(location.hash.split('?')[1] || '')));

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

// A shared link in a new visit. Going from one hash to another keeps the page,
// which can then ask for the new area before a reload starts: two requests.
async function openCold(page, url) {
  await page.goto('about:blank');
  await page.goto(url);
}

async function press(page, phone, sel) {
  if (phone) await tapWhenSettled(page, sel);
  else await page.click(sel);
}

async function shot(page, name) {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `1036-${name}.png`), fullPage: true });
}

async function run(browser, base, phone, theme) {
  const viewport = phone ? { width: 375, height: 560 } : { width: 1280, height: 800 };
  const ctx = await browser.newContext({ viewport, hasTouch: phone, isMobile: phone, baseURL: base, colorScheme: theme });
  await ctx.addInitScript((t) => { try { localStorage.setItem('meshcore-theme', t); } catch (e) { /* none */ } }, theme);
  const page = await ctx.newPage();
  const errors = watchErrors(page);
  const links = [], cmp = [];
  page.on('request', (r) => {
    if (/\/api\/analytics\/dagi-links\?/.test(r.url())) links.push(new URL(r.url()).search);
    if (/\/api\/analytics\/dagi-areas\?/.test(r.url())) cmp.push(r.url());
  });
  const label = `${phone ? '375x560' : '1280x800'} ${theme}`;
  const tag = `${phone ? 'phone' : 'desktop'}-${theme}`;

  await step(`${label}: the view=links deep link shows the links view`, async () => {
    await page.goto('/#/analytics?tab=dagi-areas&view=links');
    await page.waitForSelector('[data-testid="dagi-links"] .analytics-dagi-links-pair', { timeout: 20000 });
    assert.equal(await page.locator('.analytics-dagi-view[data-view="links"]').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('.analytics-dagi-view[data-view="compare"]').getAttribute('aria-pressed'), 'false');
    assert.ok(await page.locator('.analytics-dagi-compare-slot').evaluate((e) => e.hidden), 'the comparison is hidden');
    assert.deepEqual(links.slice().sort(), ['?layer=landsdel', '?layer=region']);
    assert.equal(cmp.length, 0, 'the comparison is not fetched in the links view');
    const rows = page.locator('[data-testid="dagi-links"] .analytics-dagi-links-pair');
    assert.equal(await rows.count(), 1);
    assert.equal((await rows.locator('.analytics-dagi-links-name').textContent()).trim(), 'Vest- og Sydsjælland ↔ Fyn');
    assert.equal((await rows.locator('summary .analytics-dagi-links-meta').textContent()).trim(), '1 link · heard 6 times');
    const text = await page.locator('[data-testid="dagi-links"]').textContent();
    assert.match(text, /Between regioner: Region Syddanmark ↔ Region Sjælland \(1 link\)\./);
    assert.match(text, /Bornholm: no counted radio link to other areas in .* \(2 repeaters with counted links\)\. A link may exist that we did not see or that the rules below leave out\. Packets from here can still reach this site through internet-connected observers\./);
    assert.doesNotMatch(text, /no radio link/);
    assert.match(text, /Not the amount of traffic carried\./);
    const doubt = page.locator('.analytics-dagi-links-doubtful');
    assert.equal(await doubt.evaluate((e) => e.open), false, 'unlikely links are folded');
    assert.equal((await doubt.locator('summary').textContent()).trim(), 'Unlikely links (over 120 km), not counted (1)');
    assert.equal(await doubt.locator('.analytics-dagi-links-link').isVisible(), false);
    await noSideways(page);
    await shot(page, `${tag}-view`);
  });

  await step(`${label}: a tap opens the row's top link to both repeaters`, async () => {
    await press(page, phone, '[data-testid="dagi-links"] .analytics-dagi-links-pair summary');
    const link = page.locator('[data-testid="dagi-links"] .analytics-dagi-links-pair .analytics-dagi-links-link').first();
    await link.waitFor({ state: 'visible' });
    const hrefs = await link.locator('a').evaluateAll((as) => as.map((a) => a.getAttribute('href')));
    assert.deepEqual(hrefs.sort(), ['#/nodes/' + KORSOER, '#/nodes/' + NYBORG].sort());
    assert.match(await link.textContent(), /22\.3 km · heard 6 times/);
    for (const box of await link.locator('a').evaluateAll((as) => as.map((a) => { const r = a.getBoundingClientRect(); return [r.width, r.height]; }))) {
      assert.ok(box[1] >= 44 && box[0] >= 44, `a repeater link is ${box[0]}x${box[1]} px, not a 44 px tap target`);
    }
    const aria = await page.locator('[data-testid="dagi-links"] .analytics-dagi-links-pair summary').first().ariaSnapshot();
    assert.ok(!aria.includes('▸'), 'the marker is read out: ' + aria);
    await noSideways(page);
    await shot(page, `${tag}-open`);
  });

  await step(`${label}: Compare areas and back, with no new links request`, async () => {
    const n = links.length;
    await press(page, phone, '.analytics-dagi-view[data-view="compare"]');
    await page.waitForSelector('.analytics-dagi-row', { state: 'attached', timeout: 20000 });
    assert.ok(!('view' in await hashParams(page)), 'view= is removed');
    assert.ok(await page.locator('.analytics-dagi-links-slot').evaluate((e) => e.hidden));
    await press(page, phone, '.analytics-dagi-view[data-view="links"]');
    await page.waitForFunction(() => !document.querySelector('.analytics-dagi-links-slot').hidden);
    assert.equal((await hashParams(page)).view, 'links');
    assert.ok(await page.locator('.analytics-dagi-compare-slot').evaluate((e) => e.hidden));
    assert.equal(links.length, n, 'switching back asks nothing');
  });

  await step(`${label}: a picked kommune lists its neighbouring kommuner`, async () => {
    const n = links.length;
    await openCold(page, '/#/analytics?tab=dagi-areas&kommune=0450');
    const card = page.locator('[data-testid="dagi-links-card"]');
    await card.locator('.analytics-dagi-links-pair').first().waitFor({ timeout: 20000 });
    assert.equal((await card.locator('h4').textContent()).trim(), 'Links to neighbouring kommuner');
    const names = await card.locator('.analytics-dagi-links-name').allTextContents();
    assert.deepEqual(names.map((s) => s.trim()).sort(), ['Odense', 'Slagelse']);
    assert.deepEqual(links.slice(n), ['?layer=kommune&area=0450']);
    await noSideways(page);
    await shot(page, `${tag}-kommune`);
  });

  await step(`${label}: Bornholm says it has no counted link out`, async () => {
    await openCold(page, '/#/analytics?tab=dagi-areas&landsdel=218534');
    const island = page.locator('[data-testid="dagi-links-card"] .analytics-dagi-links-island');
    await island.waitFor({ timeout: 20000 });
    assert.match(await island.textContent(), /^Bornholm: no counted radio link to other areas/);
    await noSideways(page);
  });

  assert.deepEqual(errors, [], 'console errors');
  await ctx.close();
}

(async () => {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1036-'));
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  let server = null;
  let browser = null;
  try {
    server = await startServer(serverBin, path.join(scratch, 'srv'), {}, SEED, {});
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
    for (const theme of ['light', 'dark']) {
      await run(browser, server.base, true, theme);
      await run(browser, server.base, false, theme);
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
