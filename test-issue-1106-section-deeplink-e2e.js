#!/usr/bin/env node
/**
 * E2E (#1106): a node page deep link (?section=…) lands on its section, also
 * when the parts of the page that fill in after their own request (the
 * paths list, the neighbours, the scope card) arrive after the scroll.
 *
 * The bug: the page scrolled once, 300 ms after it rendered (and the scope
 * card once more when it filled). The paths list below or above the target
 * was still "Loading paths…" then, so the scroll was clamped to the short
 * page, or the target was pushed down once the list came in. A link to
 * #/nodes/<prefix>?section=node-scope-check showed the paths list, not the
 * card.
 *
 * The suite starts its own server (CORESCOPE_SERVER_BIN) on a migrated copy
 * of test-fixtures/e2e-fixture.db seeded with
 * test-fixtures/seed-1106-section-deeplink-node.sql (a busy fixture repeater
 * moved to Odense, so it has 50 paths, neighbours and the scope card)
 * through the #1055 harness (tests/e2e-1055-live.js). Every answer is the
 * server's own; /api/nodes/<pk>/paths is only held back for a moment
 * (PATHS_DELAY_MS), as a slow instance does, so the late content arrives
 * after the arrival scroll every time.
 *
 * Asserts, at 1280x768 and at 375x560 with touch:
 *   1. a cold ?section=node-neighbors link (the target above the late paths
 *      list) has the section at the top once the paths are in;
 *   2. a cold short-URL ?section=node-scope-check link (the card below the
 *      late list) shows the card at the top, or at the end of the page with
 *      the card on screen;
 *   3. the same links reached in the app (from the Nodes list) land too;
 *   4. a re-render of the same node during the hold (theme-refresh about
 *      1.6 s or more after the page rendered, the paths still out) does not
 *      end the hold: the section still lands once the paths are in (#1184
 *      review F2), also ?section=fullPathsSection, a part the re-render
 *      keeps (the same element) while the new page, still without the
 *      scope card, clamps the scrollTop it puts back (#1184 round 2 F3);
 *   5. a reader who scrolls (wheel on desktop, a real touch swipe on the
 *      phone) before the late content arrives keeps their place: nothing
 *      scrolls the page after their input, and the page calls no
 *      scrollIntoView after it (#1184 review F3).
 *
 * Needs: CORESCOPE_SERVER_BIN, CORESCOPE_MIGRATE_BIN; optional
 * CHROMIUM_PATH, E2E_PORT_BASE, E2E_FIXTURE_DB.
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { requiredFile, stop, startServer, delay } = require('./tests/e2e-1055-live');
const { touchSwipe } = require('./tests/e2e-touch-swipe');

const SEED = 'test-fixtures/seed-1106-section-deeplink-node.sql';
const PK = 'eeb75b1f886ef78a2986dd1948742819b74c3e3ab4f0911879aa484628bc20e4';
const SHORT = PK.slice(0, 8);
const PATHS_DELAY_MS = 2000;
const DESKTOP = { viewport: { width: 1280, height: 768 } };
const PHONE = { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}

// open loads the node page by a cold link, or (inApp) the Nodes list first
// and then the link by a hash change, as a link inside the app does. With
// gate (a promise), the paths answer waits for it too, so a reader's input
// comes before the paths, however long the page took to settle.
async function open(browser, base, ctxOpts, link, inApp, gate) {
  const ctx = await browser.newContext(ctxOpts);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  // Counts the page's own scrollIntoView calls, so a step can assert that
  // none came after the reader's input.
  await page.addInitScript(() => {
    window.__sivCalls = 0;
    const orig = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function () { window.__sivCalls++; return orig.apply(this, arguments); };
  });
  await page.route(/\/api\/nodes\/[^/]+\/paths/, async (route) => { await delay(PATHS_DELAY_MS); await gate; await route.continue(); });
  if (inApp) {
    await page.goto(base + '/#/nodes', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#nodesLeft tbody tr', { timeout: 15000 });
    await page.evaluate((h) => { location.hash = h; }, link);
  } else {
    await page.goto(base + '/' + link, { waitUntil: 'domcontentloaded' });
  }
  await page.waitForSelector('.node-full-card', { timeout: 15000 });
  return { ctx, page, errors };
}

const pathsIn = (page) => page.waitForFunction(() => {
  const el = document.getElementById('fullPathsContent');
  return el && !/Loading paths/.test(el.textContent) && el.querySelectorAll('a, .path-row, tr, li').length > 0;
}, null, { timeout: 15000 });

// Where the section sits in the node page's scroll box: its top relative to
// the box, the box's scroll position and how far it can scroll.
const where = (page, id) => page.evaluate((sid) => {
  const box = document.getElementById('nodeFullBody');
  const el = document.getElementById(sid);
  if (!box || !el || el.hidden) return null;
  return {
    top: Math.round(el.getBoundingClientRect().top - box.getBoundingClientRect().top),
    scrollTop: Math.round(box.scrollTop),
    max: box.scrollHeight - box.clientHeight,
    height: box.clientHeight,
  };
}, id);

// landed: the section's top is at the top of the box, or the box is at its
// end (the section is the last one) with the section's top on screen.
function landed(w) {
  if (!w) return false;
  if (Math.abs(w.top) <= 3) return true;
  return w.scrollTop >= w.max - 1 && w.top >= -3 && w.top < w.height - 40;
}

// assertLands waits for the late paths, then for the section to be in place,
// then checks it stays there (no scroll moving through it).
async function assertLands(page, id) {
  await pathsIn(page);
  const deadline = Date.now() + 4000;
  let w = await where(page, id);
  while (!landed(w) && Date.now() < deadline) { await delay(100); w = await where(page, id); }
  assert.ok(landed(w), id + ' did not land: ' + JSON.stringify(w));
  await delay(700);
  const again = await where(page, id);
  assert.ok(landed(again), id + ' moved away: ' + JSON.stringify(again));
}

// gated: a gate for open() and the function that opens it.
function gated() {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  return { gate, release };
}

// settled waits until the arrival scroll has moved the box and then left
// it still for 400 ms, so the reader's input comes after it.
async function settled(page) {
  await page.waitForFunction(() => document.getElementById('nodeFullBody').scrollTop > 0, null, { timeout: 5000 });
  return still(page);
}

// still waits until the box has not moved for 400 ms (a smooth scroll or a
// swipe's fling is over) and returns its scrollTop.
async function still(page) {
  let last = -1, same = 0;
  for (let i = 0; i < 60 && same < 4; i++) {
    const top = await page.$eval('#nodeFullBody', (b) => b.scrollTop);
    same = top === last ? same + 1 : 0;
    last = top;
    await delay(100);
  }
  return last;
}

// refreshed: a re-render of the node already shown (theme-refresh, as the
// customizer and the load-time config do), at least atMs after the page
// first rendered; resolves once the new body is in.
async function refreshed(page, renderedAt, atMs) {
  await delay(Math.max(0, renderedAt + atMs - Date.now()));
  await page.evaluate(() => { window.__oldCard = document.querySelector('.node-full-card'); window.dispatchEvent(new Event('theme-refresh')); });
  await page.waitForFunction(() => { const c = document.querySelector('.node-full-card'); return c && c !== window.__oldCard; }, null, { timeout: 5000 });
}

async function main() {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1106-'));
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  let server = null;
  try {
    server = await startServer(serverBin, path.join(scratch, 'srv'), {}, SEED);
    const BASE = server.base;
    console.log('\n#1106 — node page section deep links land on their section (' + BASE + ')\n');

    for (const [label, ctxOpts] of [['1280x768', DESKTOP], ['375x560 touch', PHONE]]) {
      await step(label + ' cold: ?section=node-neighbors lands above the late paths list', async () => {
        const { ctx, page, errors } = await open(browser, BASE, ctxOpts, '#/nodes/' + PK + '?section=node-neighbors');
        await assertLands(page, 'node-neighbors');
        assert.deepEqual(errors, []);
        await ctx.close();
      });

      await step(label + ' cold: short URL ?section=node-scope-check lands on the card', async () => {
        const { ctx, page, errors } = await open(browser, BASE, ctxOpts, '#/nodes/' + SHORT + '?section=node-scope-check');
        await page.waitForSelector('#node-scope-check:not([hidden]) .scope-check', { timeout: 10000 });
        await assertLands(page, 'node-scope-check');
        assert.deepEqual(errors, []);
        await ctx.close();
      });

      await step(label + ' in the app: ?section=node-scope-check and ?section=node-neighbors land', async () => {
        for (const [key, id] of [[PK, 'node-scope-check'], [SHORT, 'node-neighbors']]) {
          const { ctx, page, errors } = await open(browser, BASE, ctxOpts, '#/nodes/' + key + '?section=' + id, true);
          await assertLands(page, id);
          assert.deepEqual(errors, []);
          await ctx.close();
        }
      });

      // #1184 review F2: loadFullNode replaces the body and restores (or the
      // shorter page clamps) scrollTop. The hold read that as someone else's
      // scroll and let go before the paths came in. The paths wait until the
      // re-render is in, so it always falls inside the hold. #1184 round 2
      // F3: fullPathsSection is kept across the re-render (FULL_NODE_LATE_PARTS),
      // so a check on a new section element never saw that re-render.
      await step(label + ' cold: a re-render (theme-refresh) during the hold still lands', async () => {
        for (const id of ['node-neighbors', 'node-scope-check', 'fullPathsSection']) {
          const paths = gated();
          const { ctx, page, errors } = await open(browser, BASE, ctxOpts, '#/nodes/' + SHORT + '?section=' + id, false, paths.gate);
          const renderedAt = Date.now();
          await settled(page);
          await refreshed(page, renderedAt, 1600);
          await delay(300);
          paths.release();
          await assertLands(page, id);
          assert.deepEqual(errors, []);
          await ctx.close();
        }
      });
    }

    // The late content moves the page only for a reader who has not taken
    // over: after a wheel or a tap, nothing scrolls it back. The paths are
    // held back until the input, so it always comes first.
    await step('1280x768: a wheel before the paths arrive keeps the reader\'s place', async () => {
      const paths = gated();
      const { ctx, page } = await open(browser, BASE, DESKTOP, '#/nodes/' + PK + '?section=node-neighbors', false, paths.gate);
      await settled(page);
      const box = await page.$eval('#nodeFullBody', (b) => { const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
      await page.mouse.move(box.x, box.y);
      // The reader wheels up until the top. One wheel is not always enough:
      // when the hold's last correction lands a frame before it, Chromium
      // applies the wheel to the old offset and the box stops short of the
      // top (49 px in a run), with no scroll call from the page after it.
      for (let i = 0; i < 5 && await page.$eval('#nodeFullBody', (b) => b.scrollTop) !== 0; i++) {
        await page.mouse.wheel(0, -100000);
        await delay(200);
      }
      await page.waitForFunction(() => document.getElementById('nodeFullBody').scrollTop === 0, null, { timeout: 5000 });
      paths.release();
      await pathsIn(page);
      await delay(1500);
      assert.equal(await page.$eval('#nodeFullBody', (b) => b.scrollTop), 0, 'scrolled after the reader\'s wheel');
      await ctx.close();
    });

    // #1184 review F3: a real touch swipe (a tap does not move the box, so
    // nothing needed correcting and the step passed without any let-go).
    // Stepped CDP touches (touchSwipe), not Input.synthesizeScrollGesture:
    // a synthesized touch gesture scrolls nothing on Linux (#841, #1184
    // round 2 F2), so the step could not tell a broken hold from a working one.
    // The reader swipes 200 px up, away from the section; under the hold the
    // late paths would put the section back with a scrollIntoView, undoing
    // it. The browser's own scroll anchoring may still shift scrollTop by a
    // few px when the paths heading fills in above the reader's view (17 px
    // in a run, with no scroll call), so the step checks the page's scroll
    // calls and the section, not scrollTop.
    await step('375x560 touch: a swipe before the paths arrive keeps the reader\'s place', async () => {
      for (const id of ['node-neighbors', 'node-scope-check']) {
        const paths = gated();
        const { ctx, page } = await open(browser, BASE, PHONE, '#/nodes/' + PK + '?section=' + id, false, paths.gate);
        const before = await settled(page);
        const box = await page.$eval('#nodeFullBody', (b) => { const r = b.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height * 0.3) }; });
        const cdp = await ctx.newCDPSession(page);
        const calls = await page.evaluate(() => window.__sivCalls);
        await touchSwipe(page, cdp, box, -200, { scrollers: ['#nodeFullBody'] });
        const swiped = await still(page);
        assert.equal(await page.evaluate(() => window.__sivCalls), calls, id + ': scrollIntoView during the reader\'s swipe (' + before + ' → ' + swiped + ')');
        assert.ok(swiped < before - 50, id + ': the swipe did not scroll the page (' + before + ' → ' + swiped + ')');
        paths.release();
        await pathsIn(page);
        await delay(1500);
        assert.equal(await page.evaluate(() => window.__sivCalls), calls, id + ': scrollIntoView after the reader\'s swipe');
        const w = await where(page, id);
        assert.ok(w && w.top > 50, id + ': put back after the reader\'s swipe ' + JSON.stringify(w));
        await ctx.close();
      }
    });
  } finally {
    await browser.close();
    if (server) await stop(server.child);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  console.log('\n--- ' + passed + ' passed, ' + failed + ' failed ---\n');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
