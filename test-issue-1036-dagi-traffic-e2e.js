#!/usr/bin/env node
/**
 * E2E (#1036 M3): Analytics › Areas (DAGI) › "Links between areas" with the
 * real traffic across the borders, on a real Go server.
 *
 * The suite starts its own server (CORESCOPE_SERVER_BIN) on a migrated copy
 * of test-fixtures/e2e-fixture.db (or E2E_FIXTURE_DB), seeded with
 * test-fixtures/seed-1036-dagi-links.sql (the M1 links: Nyborg ↔ Korsør is
 * the one counted landsdel link, Fyn ↔ Vest- og Sydsjælland) and then
 * test-fixtures/seed-1036-dagi-traffic.sql: 4 flood packets that went from
 * a Næstved repeater straight to a København repeater (Vest- og
 * Sydsjælland → Byen København, no link there), each heard by two
 * observers, and 2 floods with 1-byte hops. Every seeded time is relative
 * to now. The server walks the traffic in the background; the suite waits
 * for the API to have it before it opens a page.
 *
 * Asserts, at 375x560 (touch, real taps) and 1280x800, light and dark:
 *   1. The real API shape: landsdel traffic (crossingPackets 4, the 1-byte
 *      hops counted and never placed), the linked pair with 0 packets, the
 *      traffic-only pair with links 0, 4 packets, 0/4 by direction (in path
 *      order) and the Næstved repeater as busiest; four copies of four
 *      packets counted as four.
 *   2. The cold view=links deep link shows both pairs: the linked one says
 *      "no packets seen" beside its unchanged links summary, the other "no
 *      counted link" and "4 packets"; the traffic line gives 4 packets and
 *      the share placed; the filter counts 2/1/1, its three buttons on one
 *      line (also at 360 px), with no empty cell. One request per layer.
 *   3. A tap on the traffic-only row says how many went each way and links
 *      the busiest repeater (44 px to hit) inside its sentence, with no
 *      line taller than text.
 *   4. A tap on "Traffic only" writes pairs=traffic-only and leaves one
 *      row, with no new request; a reload of that link keeps it; "All
 *      pairs" ("All") removes pairs=. A bad value (pairs=TRAFFIC-ONLY) shows all
 *      pairs and leaves the address.
 *   5. A picked kommune (kommune=0370, Næstved) lists København with its
 *      packets on the card.
 *   6. No sideways scroll, no console errors.
 *
 * Usage:
 *   (cd cmd/server && go build -o ../../corescope-server .)
 *   (cd cmd/migrate && go build -o ../../corescope-migrate .)
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-issue-1036-dagi-traffic-e2e.js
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
const SEEDS = ['test-fixtures/seed-1036-dagi-links.sql', 'test-fixtures/seed-1036-dagi-traffic.sql'];
const NAESTVED = 'f1036a0100000000000000000000000000000000000000000000000000000001';
const VSJ = '218538', KBH = '218528', FYN = '218540';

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

async function press(page, phone, sel) {
  if (phone) await tapWhenSettled(page, sel);
  else await page.click(sel);
}

async function shot(page, name) {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `1036-m3-${name}.png`), fullPage: true });
}

/** The landsdel answer once the traffic walk has run (it retries every
 *  10 s until the node snapshot is up). */
async function trafficAnswer(base) {
  for (let i = 0; i < 120; i++) {
    const r = await fetch(base + '/api/analytics/dagi-links?layer=landsdel');
    if (r.ok) {
      const body = await r.json();
      if (body.traffic) return body;
    }
    await new Promise((res) => setTimeout(res, 500));
  }
  throw new Error('no traffic in /api/analytics/dagi-links after 60 s');
}

/** Review F3: the filter's buttons share one line and fill the bar, so
 *  there is no empty bordered cell. */
async function filterOnOneLine(page, panel) {
  const m = await page.locator(panel + ' .analytics-dagi-links-filter').evaluate((bar) => {
    const bs = Array.from(bar.querySelectorAll('button')).map((b) => b.getBoundingClientRect());
    const r = bar.getBoundingClientRect();
    return { tops: bs.map((b) => Math.round(b.top)), lastRight: bs[bs.length - 1].right, barRight: r.right, barLeft: r.left, firstLeft: bs[0].left, width: window.innerWidth };
  });
  assert.equal(new Set(m.tops).size, 1, `the filter wraps at ${m.width} px: ${JSON.stringify(m)}`);
  assert.ok(m.barRight - m.lastRight <= 1.5 && m.firstLeft - m.barLeft <= 1.5, `an empty cell in the filter at ${m.width} px: ${JSON.stringify(m)}`);
}

/** The touch area around an element's centre: how far a tap still hits it
 *  (as test-issue-1730-touch-targets-e2e.js measures). */
async function hitArea(page, sel) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    el.scrollIntoView({ block: 'center' });
    const r = el.getClientRects()[0];
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const on = (x, y) => { const h = document.elementFromPoint(x, y); return !!h && (h === el || el.contains(h)); };
    const reach = (dx, dy) => { let n = 0; while (n < 80 && on(cx + dx * (n + 1), cy + dy * (n + 1))) n++; return n; };
    return { h: reach(0, -1) + reach(0, 1) + 1, w: reach(-1, 0) + reach(1, 0) + 1 };
  }, sel);
}

/** Review F4: whether the text right after the busiest repeater's link
 *  (its ':') is on the link's line, and how tall the sentence is for its
 *  lines of text. */
async function sentenceFlow(page, sel) {
  return page.evaluate((sel) => {
    const p = document.querySelector(sel);
    const a = p.querySelector('a');
    const after = a.nextSibling;
    const range = document.createRange();
    range.setStart(after, 0);
    range.setEnd(after, 1);
    const colon = range.getBoundingClientRect();
    const links = Array.from(a.getClientRects());
    const last = links[links.length - 1];
    const mid = (colon.top + colon.bottom) / 2;
    range.selectNodeContents(p);
    const tops = new Set(Array.from(range.getClientRects()).filter((r) => r.width > 0).map((r) => Math.round((r.top + r.bottom) / 2)));
    // Rects of one line can differ by a pixel or two: count lines a text line apart.
    const fontSize = parseFloat(getComputedStyle(p).fontSize);
    const sorted = Array.from(tops).sort((x, y) => x - y);
    let lines = 0, prev = -1e9;
    for (const t of sorted) { if (t - prev > fontSize * 0.6) { lines++; prev = t; } }
    return { colonOnLinkLine: mid > last.top && mid < last.bottom, height: p.getBoundingClientRect().height, lines, fontSize };
  }, sel);
}

// The window in words: the suite's server keeps every packet it loads.
const WIN = '(?:the last \\d+ days?|the packets this server holds)';

const findPair = (resp, a, b) => resp.pairs.find((p) => (p.a.code === a && p.b.code === b) || (p.a.code === b && p.b.code === a));

async function checkAPI(base) {
  const land = await trafficAnswer(base);
  await step('the API counts the traffic across the borders', async () => {
    const t = land.traffic;
    assert.equal(t.crossingPackets, 4, 'crossingPackets');
    assert.ok(t.oneByte >= 2, 'the two 1-byte floods are counted: ' + JSON.stringify(t));
    assert.ok(t.placed >= 8 && t.placedShare > 0 && t.placedShare < 1, JSON.stringify(t));
    assert.equal(t.pairsLinksOnly, 1);
    assert.equal(t.pairsTrafficOnly, 1);
    const linked = findPair(land, VSJ, FYN);
    assert.equal(linked.links, 1);
    assert.equal(linked.traffic.packets, 0);
    const only = findPair(land, KBH, VSJ);
    assert.equal(only.links, 0);
    assert.equal(only.a.code, KBH, 'a is the lower code');
    assert.deepEqual([only.traffic.packets, only.traffic.aToB, only.traffic.bToA, only.traffic.repeaters], [4, 0, 4, 2]);
    assert.equal(only.traffic.busiest.pubkey, NAESTVED);
    assert.equal(only.traffic.busiestShare, 1);
    assert.equal(land.pairs[0], linked, 'the linked pair comes first');
    const region = await (await fetch(base + '/api/analytics/dagi-links?layer=region')).json();
    assert.equal(region.traffic.crossingPackets, 4, 'Sjælland → Hovedstaden');
  });
}

async function run(browser, base, phone, theme) {
  const viewport = phone ? { width: 375, height: 560 } : { width: 1280, height: 800 };
  const ctx = await browser.newContext({ viewport, hasTouch: phone, isMobile: phone, baseURL: base, colorScheme: theme });
  await ctx.addInitScript((t) => { try { localStorage.setItem('meshcore-theme', t); } catch (e) { /* none */ } }, theme);
  const page = await ctx.newPage();
  const errors = watchErrors(page);
  const links = [];
  page.on('request', (r) => {
    if (/\/api\/analytics\/dagi-links\?/.test(r.url())) links.push(new URL(r.url()).search);
  });
  const label = `${phone ? '375x560' : '1280x800'} ${theme}`;
  const tag = `${phone ? 'phone' : 'desktop'}-${theme}`;
  const panel = '[data-testid="dagi-links"]';
  const rows = page.locator(panel + ' .analytics-dagi-links-pair');

  await step(`${label}: the links view shows packets beside the links, and the pair with traffic and no link`, async () => {
    await page.goto('/#/analytics?tab=dagi-areas&view=links');
    await page.waitForSelector(panel + ' .analytics-dagi-links-packets', { timeout: 20000 });
    assert.deepEqual(links.slice().sort(), ['?layer=landsdel', '?layer=region']);
    assert.equal(await rows.count(), 2);
    const names = (await rows.locator('.analytics-dagi-links-name').allTextContents()).map((s) => s.trim());
    assert.deepEqual(names, ['Vest- og Sydsjælland ↔ Fyn', 'Byen København ↔ Vest- og Sydsjælland']);
    const metas = (await rows.locator('summary .analytics-dagi-links-meta').allTextContents()).map((s) => s.trim());
    assert.deepEqual(metas, ['1 link · heard 6 times', 'no counted link']);
    const packets = (await rows.locator('summary .analytics-dagi-links-packets').allTextContents()).map((s) => s.trim());
    assert.deepEqual(packets, ['no packets seen', '4 packets']);
    const intro = (await page.locator(panel + ' .analytics-dagi-links-traffic-intro').textContent()).trim();
    assert.match(intro, new RegExp('^4 packets crossed a landsdel border in ' + WIN + '\\. [\\d,]+ of the [\\d,]+ hops on flood paths could be placed \\((?:\\d+|under 1|over 99) %\\): '));
    assert.match(intro, /at most 120 km apart\./);
    assert.match(intro, /with a 1-byte hash, which we never place/);
    // The regioner line names links only: Sjælland → Hovedstaden has packets, no link.
    assert.equal((await page.locator(panel + ' .analytics-dagi-links-region').textContent()).trim(), 'Between regioner: Region Syddanmark ↔ Region Sjælland (1 link).');
    const btns = (await page.locator(panel + ' .analytics-dagi-links-filter button').allTextContents()).map((s) => s.trim());
    assert.deepEqual(btns, ['All (2)', 'Links only (1)', 'Traffic only (1)']);
    assert.equal(await page.locator(panel + ' button[data-pairs="all"]').getAttribute('aria-pressed'), 'true');
    for (const box of await page.locator(panel + ' .analytics-dagi-links-filter button').evaluateAll((bs) => bs.map((b) => b.getBoundingClientRect().height))) {
      assert.ok(box >= 44, `a filter button is ${box} px tall`);
    }
    // Review F3: the three filters stay on one line, also on a 360 px phone.
    await filterOnOneLine(page, panel);
    if (phone) {
      await page.setViewportSize({ width: 360, height: 640 });
      await filterOnOneLine(page, panel);
      await page.setViewportSize({ width: 375, height: 560 });
    }
    await noSideways(page);
    await shot(page, `${tag}-view`);
  });

  await step(`${label}: a tap on the traffic-only row says each way and links the busiest repeater`, async () => {
    await press(page, phone, panel + ' .analytics-dagi-links-pair:nth-child(2) summary');
    const box = rows.nth(1).locator('.analytics-dagi-links-traffic');
    await box.waitFor({ state: 'visible' });
    const text = (await box.textContent()).replace(/\s+/g, ' ');
    assert.match(text, new RegExp('4 packets crossed in ' + WIN + ': Byen København → Vest- og Sydsjælland 0, Vest- og Sydsjælland → Byen København 4\\.'));
    assert.match(text, /No link between them is counted/);
    assert.match(text, /Most packets carried by DK1036 Naestved: 100 % of them; it was the only way across for 100 %\. 2 repeaters carried packets across, counting the repeaters on both sides of the border\./);
    const a = box.locator('.analytics-dagi-links-busiest a');
    assert.equal(await a.getAttribute('href'), '#/nodes/' + NAESTVED);
    // Review F4: the name flows in its sentence, with a 44 px touch area.
    const hit = await hitArea(page, panel + ' .analytics-dagi-links-busiest a');
    assert.ok(hit.w >= 44 && hit.h >= 44, `the busiest link is ${hit.w}x${hit.h} px to hit`);
    const flow = await sentenceFlow(page, panel + ' .analytics-dagi-links-busiest');
    assert.ok(flow.colonOnLinkLine, 'the text after the name starts a line of its own: ' + JSON.stringify(flow));
    assert.ok(flow.height <= flow.lines * flow.fontSize * 1.6, 'a line of the sentence is taller than text: ' + JSON.stringify(flow));
    await noSideways(page);
    await shot(page, `${tag}-open`);
  });

  await step(`${label}: "Traffic only" filters from the same answer, into the address; a reload keeps it`, async () => {
    const n = links.length;
    await press(page, phone, panel + ' button[data-pairs="traffic-only"]');
    await page.waitForFunction((sel) => document.querySelectorAll(sel).length === 1, panel + ' .analytics-dagi-links-pair');
    assert.equal((await hashParams(page)).pairs, 'traffic-only');
    assert.equal((await hashParams(page)).view, 'links');
    assert.equal((await rows.locator('.analytics-dagi-links-name').textContent()).trim(), 'Byen København ↔ Vest- og Sydsjælland');
    assert.equal(await page.locator(panel + ' button[data-pairs="traffic-only"]').getAttribute('aria-pressed'), 'true');
    assert.equal(links.length, n, 'a filter tap asked the server');
    await page.reload();
    await page.waitForSelector(panel + ' .analytics-dagi-links-pair', { timeout: 20000 });
    assert.equal(await rows.count(), 1);
    assert.equal(await page.locator(panel + ' button[data-pairs="traffic-only"]').getAttribute('aria-pressed'), 'true');
    await press(page, phone, panel + ' button[data-pairs="links-only"]');
    await page.waitForFunction((sel) => /Fyn/.test((document.querySelector(sel) || {}).textContent || ''), panel + ' .analytics-dagi-links-pair .analytics-dagi-links-name');
    assert.equal((await hashParams(page)).pairs, 'links-only');
    await press(page, phone, panel + ' button[data-pairs="all"]');
    await page.waitForFunction((sel) => document.querySelectorAll(sel).length === 2, panel + ' .analytics-dagi-links-pair');
    assert.ok(!('pairs' in await hashParams(page)), 'all pairs removes pairs=');
    await noSideways(page);
    await shot(page, `${tag}-filter`);
  });

  await step(`${label}: a bad pairs= value shows all pairs and leaves the address`, async () => {
    await page.goto('/#/analytics?tab=dagi-areas&view=links&pairs=TRAFFIC-ONLY');
    await page.reload();
    await page.waitForSelector(panel + ' .analytics-dagi-links-pair', { timeout: 20000 });
    await page.waitForFunction(() => !/[?&]pairs=/.test(location.hash), null, { timeout: 5000 });
    assert.equal(await rows.count(), 2);
    assert.equal((await hashParams(page)).view, 'links');
    assert.equal(await page.locator(panel + ' button[data-pairs="all"]').getAttribute('aria-pressed'), 'true');
  });

  await step(`${label}: a picked Næstved lists København with its packets on the card`, async () => {
    await page.goto('/#/analytics?tab=dagi-areas&kommune=0370');
    await page.reload();
    const card = page.locator('[data-testid="dagi-links-card"]');
    await card.locator('.analytics-dagi-links-pair').first().waitFor({ timeout: 20000 });
    const names = (await card.locator('.analytics-dagi-links-name').allTextContents()).map((s) => s.trim());
    assert.deepEqual(names, ['København']);
    assert.equal((await card.locator('.analytics-dagi-links-packets').first().textContent()).trim(), '4 packets');
    assert.equal((await card.locator('summary .analytics-dagi-links-meta').first().textContent()).trim(), 'no counted link');
    await noSideways(page);
    await shot(page, `${tag}-kommune`);
  });

  assert.deepEqual(errors, [], 'console errors');
  await ctx.close();
}

(async () => {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1036-m3-'));
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  let server = null;
  let browser = null;
  try {
    server = await startServer(serverBin, path.join(scratch, 'srv'), {}, SEEDS, {});
    await checkAPI(server.base);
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
