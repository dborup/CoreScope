#!/usr/bin/env node
/**
 * E2E (#1230): in Analytics › Areas (DAGI), a click on a card count lists
 * the nodes behind it in place of "Busiest repeaters", on a real Go server.
 *
 * The suite starts its own server (CORESCOPE_SERVER_BIN) on a migrated copy
 * of test-fixtures/e2e-fixture.db (or E2E_FIXTURE_DB, e.g. the freshened CI
 * fixture), seeded with test-fixtures/seed-1230-dagi-card-lists.sql (five
 * Aarhus nodes: an observer, a new one, a degraded and a silent one, a
 * room; plus a hidden-prefix observer and a blacklisted node). Every seeded
 * time is relative to now, and no assert reads a number from the fixture:
 * each list is checked against the card the page drew.
 *
 * Asserts:
 *   1. Phone 375x560, touch, cold start on #/analytics?tab=dagi-areas&
 *      kommune=0751, light and dark, real taps: Quiet, then New, then
 *      Observers each make one /api/analytics/dagi-area/nodes request with
 *      that kind, show "<Title>: Aarhus (N)" with N rows, N the card's
 *      number (and > 0); the card is aria-pressed; card= is in the hash; no
 *      sideways scroll; the back button brings the busiest repeaters back
 *      and removes card=; a second tap on the same card closes the list.
 *   2. The deep link #/...&card=observers reloaded restores the list, and
 *      the list is on screen (#1231 review F4; after a tap too).
 *   3. A row link opens the node: the URL is #/nodes/<key> and the node
 *      page's heading is the row's name; an observer row links to the
 *      observer (#/observers/<id>).
 *   4. Hidden nodes and observers are in no list and no card count.
 *   5. Phone and desktop 1280x800, light and dark: the same for Aarhus and
 *      for its landsdel (the landsdel row with Aarhus's nodes, read from
 *      /api/analytics/dagi-areas, never hardcoded).
 *   6. A list never needs a second request: one per click.
 *   7. Phone, cold start on Home (#1231 review F7), real taps: More,
 *      Analytics, Areas (DAGI), the Aarhus row, then Quiet: the list
 *      matches the card and is on screen.
 *   8. No console errors. One is known and allowed: the node page asks
 *      /api/nodes/<key>/clock-skew, which is 404 for a seeded node with no
 *      clock data (#1231 review F2); only that URL, for a seeded key.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-issue-1230-dagi-card-lists-e2e.js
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
const SEED = 'test-fixtures/seed-1230-dagi-card-lists.sql';
const HIDDEN_PK = 'e1230d0100000000000000000000000000000000000000000000000000000001';
const BLACK_PK = 'e1230d0200000000000000000000000000000000000000000000000000000002';
const OBSERVER_PK = 'e1230a0100000000000000000000000000000000000000000000000000000001';
const CONFIG = { hiddenNamePrefixes: ['🚫'], nodeBlacklist: [BLACK_PK] };
const TITLES = { quiet: 'Quiet nodes', new: 'New nodes (7 days)', observers: 'Observers', nodes: 'Nodes' };
// #1231 review F2: the node page's clock-skew request is 404 for a seeded
// node (no clock data); Chromium logs it as a console error. Only this.
const KNOWN_404 = /\/api\/nodes\/e1230[0-9a-f]{59}\/clock-skew(\?|$)/;

let passed = 0;
async function step(name, fn) {
  await fn();
  passed++;
  console.log('  ✓ ' + name);
}

const hashParams = (page) => page.evaluate(() => Object.fromEntries(new URLSearchParams(location.hash.split('?')[1] || '')));

async function cardValue(page, kind) {
  return Number((await page.locator(`.analytics-dagi-card [data-stat="${kind}"] .stat-value`).textContent()).replace(/[^0-9]/g, ''));
}

async function open(page, phone, sel) {
  if (phone) await tapWhenSettled(page, sel);
  else await page.click(sel);
}

// Clicks a card and checks the list against it; returns the rows' hrefs.
async function checkList(page, phone, kind, area, lists) {
  const before = lists.length;
  const want = await cardValue(page, kind);
  await open(page, phone, `.analytics-dagi-card [data-stat="${kind}"]`);
  await page.waitForSelector('.analytics-dagi-list-rows, .analytics-dagi-list p.text-muted:not(:has-text("Loading"))');
  await page.waitForFunction((t) => {
    const h = document.querySelector('.analytics-dagi-list-title');
    return h && /\(\d[\d,]*\)$/.test(h.textContent) && h.textContent.indexOf(t) === 0;
  }, TITLES[kind]);
  const title = await page.locator('.analytics-dagi-list-title').textContent();
  assert.equal(title, `${TITLES[kind]}: ${area} (${want})`, 'the heading names the card, the area and its count');
  const rows = await page.locator('.analytics-dagi-list-row').count();
  assert.equal(rows, want, `${kind}: ${rows} rows, the card says ${want}`);
  assert.equal(await page.locator(`.analytics-dagi-card [data-stat="${kind}"]`).getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('.analytics-dagi-busiest').count(), 0, 'the list replaces the busiest repeaters');
  assert.equal((await hashParams(page)).card, kind);
  assert.equal(lists.length, before + 1, `${kind}: one request per click`);
  const u = new URL(lists[lists.length - 1]);
  assert.equal(u.searchParams.get('kind'), kind);
  await listInView(page, `${kind} after a ${phone ? 'tap' : 'click'}`);
  return page.locator('.analytics-dagi-list-name').evaluateAll((as) => as.map((a) => a.getAttribute('href')));
}

// #1231 review F4: the list's heading is on screen and not under a bar.
async function listInView(page, what) {
  const ok = await page.waitForFunction(() => {
    const h = document.querySelector('.analytics-dagi-list-title');
    if (!h) return false;
    const r = h.getBoundingClientRect();
    if (r.top < 0 || r.bottom > innerHeight) return false;
    const hit = document.elementFromPoint(r.left + Math.min(20, r.width / 2), r.top + r.height / 2);
    return !!hit && h.contains(hit);
  }, null, { timeout: 5000 }).then(() => true, () => false);
  if (!ok) {
    const at = await page.evaluate(() => {
      const h = document.querySelector('.analytics-dagi-list-title');
      return { top: h && h.getBoundingClientRect().top, innerHeight, scrollY };
    });
    assert.fail(`${what}: the list is not on screen ${JSON.stringify(at)}`);
  }
}

// Console errors, but the known clock-skew 404 (KNOWN_404).
function watchErrors(page) {
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() !== 'error' || /favicon|ERR_ABORTED|net::/.test(m.text())) return;
    if (/status of 404/.test(m.text()) && KNOWN_404.test((m.location() || {}).url || '')) return;
    errors.push(m.text() + ' @ ' + ((m.location() || {}).url || ''));
  });
  return errors;
}

async function noSideways(page) {
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(over <= 0, `sideways scroll of ${over}px`);
}

async function run(browser, base, opts) {
  const { phone, theme, link, area, kinds } = opts;
  const viewport = phone ? { width: 375, height: 560 } : { width: 1280, height: 800 };
  const ctx = await browser.newContext({ viewport, hasTouch: phone, isMobile: phone, baseURL: base, colorScheme: theme });
  await ctx.addInitScript((t) => { try { localStorage.setItem('meshcore-theme', t); } catch (e) { /* none */ } }, theme);
  const page = await ctx.newPage();
  const errors = watchErrors(page);
  const lists = [];
  page.on('request', (r) => { if (/\/api\/analytics\/dagi-area\/nodes\?/.test(r.url())) lists.push(r.url()); });
  const label = `${phone ? '375x560' : '1280x800'} ${theme} ${area}`;

  await page.goto('/#/analytics?tab=dagi-areas&' + link);
  await page.waitForSelector('.analytics-dagi-card [data-stat="quiet"]', { timeout: 20000 });
  assert.equal(await page.locator('.analytics-dagi-card [data-stat="quiet"]').evaluate((e) => e.tagName), 'BUTTON');
  assert.equal(await page.locator('.analytics-dagi-card [data-stat="heard"]').evaluate((e) => e.tagName), 'DIV', 'packet cards stay plain');
  assert.equal(lists.length, 0, 'no list before a click');

  await step(`${label}: Quiet, New and Observers each list as many rows as the card says`, async () => {
    for (const k of kinds) {
      assert.ok(await cardValue(page, k) > 0, `${k} is 0: the parity check would be vacuous`);
      const hrefs = await checkList(page, phone, k, area, lists);
      for (const h of hrefs) assert.match(h, k === 'observers' ? /^#\/observers\/[0-9A-Fa-f]+$/ : /^#\/nodes\/[0-9a-f]+$/);
      await noSideways(page);
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `1230-${phone ? 'phone' : 'desktop'}-${theme}-${area.replace(/\W+/g, '_')}-${k}.png`), fullPage: false });
    }
  });

  await step(`${label}: hidden nodes and observers are in no list`, async () => {
    for (const k of ['nodes', 'observers']) {
      const r = await page.evaluate(async (q) => (await fetch('/api/analytics/dagi-area/nodes?' + q)).json(), `layer=${opts.layer}&key=${opts.key}&kind=${k}`);
      const text = JSON.stringify(r);
      assert.ok(!text.includes(HIDDEN_PK) && !text.toUpperCase().includes(HIDDEN_PK.toUpperCase()) && !text.includes(BLACK_PK) && !text.includes('🚫'), `${k} leaks a hidden node`);
      assert.equal(r.rows.length, r.total);
    }
    const body = await page.locator('.analytics-dagi-areas').textContent();
    assert.ok(!body.includes('Hidden observer') && !body.includes('Blacklisted'), 'the page names a hidden node');
  });

  await step(`${label}: the back button, and a second tap on the open card, close the list`, async () => {
    await open(page, phone, '.analytics-dagi-list-back');
    await page.waitForSelector('.analytics-dagi-busiest');
    assert.equal(await page.locator('.analytics-dagi-list').count(), 0);
    assert.ok(!('card' in await hashParams(page)), 'card= is removed');
    const n = lists.length;
    await open(page, phone, '.analytics-dagi-card [data-stat="quiet"]');
    await page.waitForSelector('.analytics-dagi-list-rows');
    await open(page, phone, '.analytics-dagi-card [data-stat="quiet"]');
    await page.waitForSelector('.analytics-dagi-busiest');
    assert.equal(await page.locator('.analytics-dagi-card [data-stat="quiet"]').getAttribute('aria-pressed'), 'false');
    assert.equal(lists.length, n + 1, 'closing asks nothing');
    assert.ok(!('card' in await hashParams(page)));
  });

  await step(`${label}: the deep link with card=observers restores the list after a reload`, async () => {
    await page.goto('/#/analytics?tab=dagi-areas&' + link + '&card=observers');
    await page.reload();
    await page.waitForSelector('.analytics-dagi-list-rows', { timeout: 20000 });
    const want = await cardValue(page, 'observers');
    assert.equal(await page.locator('.analytics-dagi-list-row').count(), want);
    await listInView(page, 'card=observers after a reload');
    assert.equal(await page.locator('.analytics-dagi-card [data-stat="observers"]').getAttribute('aria-pressed'), 'true');
    const obsHref = await page.locator('.analytics-dagi-list-name').first().getAttribute('href');
    assert.equal(obsHref, '#/observers/' + OBSERVER_PK.toUpperCase(), 'an observer row opens the observer');
  });

  await step(`${label}: a row link opens the node`, async () => {
    await open(page, phone, '.analytics-dagi-card [data-stat="nodes"]');
    await page.waitForFunction(() => {
      const h = document.querySelector('.analytics-dagi-list-title');
      return h && /^Nodes: .*\(\d+\)$/.test(h.textContent);
    });
    const link0 = page.locator('.analytics-dagi-list-name').first();
    const href = await link0.getAttribute('href');
    const name = await link0.textContent();
    assert.match(href, /^#\/nodes\/e1230a0/);
    await open(page, phone, '.analytics-dagi-list-row:first-child .analytics-dagi-list-name');
    // The navigation itself: the URL and the node page's heading.
    await page.waitForFunction((h) => location.hash === h, href);
    await page.waitForFunction((n) => {
      const t = document.querySelector('.node-full-title');
      return t && t.textContent.trim() === n;
    }, name.trim(), { timeout: 20000 });
  });

  assert.deepEqual(errors, [], 'console errors');
  await ctx.close();
}

// #1231 review F7: a phone from a cold start on Home, real taps only.
async function coldPath(browser, base, theme) {
  const label = `375x560 ${theme} cold start from Home`;
  const ctx = await browser.newContext({ viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, baseURL: base, colorScheme: theme });
  await ctx.addInitScript((t) => { try { localStorage.setItem('meshcore-theme', t); } catch (e) { /* none */ } }, theme);
  const page = await ctx.newPage();
  const errors = watchErrors(page);
  const lists = [];
  page.on('request', (r) => { if (/\/api\/analytics\/dagi-area\/nodes\?/.test(r.url())) lists.push(r.url()); });
  await step(`${label}: More, Analytics, Areas (DAGI), Aarhus, then Quiet`, async () => {
    await page.goto('/');
    await tapWhenSettled(page, '[data-bottom-nav-tab="more"]');
    await tapWhenSettled(page, '[data-bottom-nav-more-route="analytics"]');
    await page.waitForFunction(() => location.hash.indexOf('#/analytics') === 0);
    await page.waitForSelector('.tab-btn[data-tab="dagi-areas"]:not([hidden])', { state: 'attached', timeout: 20000 });
    await tapWhenSettled(page, '.tab-btn[data-tab="dagi-areas"]', { minHeight: 24 });
    await page.waitForSelector('.analytics-dagi-row[data-code="0751"]', { state: 'attached', timeout: 20000 });
    await page.locator('.analytics-dagi-row[data-code="0751"]').scrollIntoViewIfNeeded();
    await tapWhenSettled(page, '.analytics-dagi-row[data-code="0751"] .analytics-dagi-pick');
    await page.waitForSelector('.analytics-dagi-card [data-stat="quiet"]', { timeout: 20000 });
    assert.ok(await cardValue(page, 'quiet') > 0, 'Quiet is 0: the parity check would be vacuous');
    await checkList(page, true, 'quiet', 'Aarhus', lists);
    await noSideways(page);
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `1230-phone-${theme}-cold-quiet.png`), fullPage: false });
  });
  assert.deepEqual(errors, [], 'console errors');
  await ctx.close();
}

(async () => {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1230-'));
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  let server = null;
  let browser = null;
  try {
    server = await startServer(serverBin, path.join(scratch, 'srv'), {}, SEED, CONFIG);
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
    const ld = await (await fetch(server.base + '/api/analytics/dagi-areas?layer=landsdel')).json();
    const aarhusLd = ld.rows.filter((r) => r.nodes > 0).sort((a, b) => b.nodes - a.nodes)[0];
    assert.ok(aarhusLd, 'no landsdel with the seeded nodes');
    const kommune = { link: 'kommune=0751', area: 'Aarhus', layer: 'kommune', key: '0751', kinds: ['quiet', 'new', 'observers'] };
    const landsdel = { link: 'landsdel=' + encodeURIComponent(aarhusLd.code), area: aarhusLd.name, layer: 'landsdel', key: aarhusLd.code, kinds: ['quiet', 'new', 'observers'] };
    for (const theme of ['light', 'dark']) {
      await coldPath(browser, server.base, theme);
      await run(browser, server.base, Object.assign({ phone: true, theme }, kommune));
      await run(browser, server.base, Object.assign({ phone: true, theme }, landsdel));
      await run(browser, server.base, Object.assign({ phone: false, theme }, kommune));
      await run(browser, server.base, Object.assign({ phone: false, theme }, landsdel));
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
