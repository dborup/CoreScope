#!/usr/bin/env node
/**
 * E2E (#1453, PR#1498 review F1–F4): the node page's ?section= hold
 * (public/deep-link-scroll.js) tells its own scroll apart from someone
 * else's with the browser's real scroll, clamp and scrollend behaviour.
 *
 * A synthetic page loads the real module: a scroll box (as #nodeFullBody)
 * with content above the section, the section and a tail below it. The
 * hold runs as nodes.js runs it (delayMs 300, checkMs 250). The page
 * changes at exact moments of the scroll, which the node page only does
 * by chance on a slow instance, so each case is deterministic:
 *
 *   1. #1453: a script scroll right after the hold's arrival (at its
 *      scrollend, the section at the top) is not undone;
 *   2. F1: the arrival ends clamped at the end of the short page, the tail
 *      then shrinks 11 px and the browser clamps scrollTop: the hold goes
 *      on and puts the section up once the late content comes in below;
 *   3. F2: content above the section shrinks 40 px during the smooth
 *      arrival, which runs on to its old target: the section still ends
 *      at the top;
 *   4. F3: the page left (reset) in the middle of the arrival leaves no
 *      scroll listener on the box;
 *   5. #1512: case 2 with the browser's scroll anchoring on, as on the node
 *      page: Chromium puts back the clamped px once the tail grows again,
 *      and the hold still puts the section up; the box has its scroll
 *      anchoring back once the hold is over;
 *   6. #1512: after the reader takes over (a wheel, a tap), content that
 *      grows above keeps their place (scroll anchoring is back on).
 *
 * At 1280x800 and 375x560 (touch). Runs Chromium (CHROMIUM_PATH;
 * CHROMIUM_REQUIRE=1 fails instead of skipping without it). E2E_BROWSER=
 * firefox runs the system Firefox through Playwright's moz-firefox
 * channel instead (a local check; CI has no Firefox).
 */
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { chromium, firefox } = require('playwright');

const SRC = fs.readFileSync(path.join(__dirname, 'public', 'deep-link-scroll.js'), 'utf8');
const VIEWS = [
  ['1280x800', { viewport: { width: 1280, height: 800 } }],
  ['375x560 touch', { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true }],
];

const PAGE = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>
html, body { margin: 0; height: 100%; }
#box { position: fixed; inset: 0; overflow-y: auto; }
#above, #target, #tail { margin: 0; }
#target { height: 300px; background: #ccc; }
</style></head><body><div id="box"><div id="above"></div><div id="target"></div><div id="tail"></div></div></body></html>`;

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + ((e && e.stack) || e)); }
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// open: the page with the given heights (px) for the content above the
// section and the tail, the real module, and helpers under window.__h:
// start() schedules the hold, log records the box's scroll and scrollend
// events, listeners counts the scroll listeners on the box.
async function open(browser, ctxOpts, above, tail) {
  const ctx = await browser.newContext(ctxOpts);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.setContent(PAGE, { waitUntil: 'load' });
  await page.addScriptTag({ content: SRC });
  await page.evaluate(([a, t]) => {
    const box = document.getElementById('box');
    document.getElementById('above').style.height = a + 'px';
    document.getElementById('tail').style.height = t + 'px';
    const h = window.__h = { log: [], listeners: 0, ends: 0 };
    const add = box.addEventListener, remove = box.removeEventListener;
    box.addEventListener = function (type) { if (/^scroll/.test(type)) h.listeners++; return add.apply(this, arguments); };
    box.removeEventListener = function (type) { if (/^scroll/.test(type)) h.listeners--; return remove.apply(this, arguments); };
    add.call(box, 'scroll', () => h.log.push(Math.round(box.scrollTop)));
    add.call(box, 'scrollend', () => { h.ends++; h.log.push('end'); });
    h.dls = window.DeepLinkScroll.create({ win: window, setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (x) => clearTimeout(x), delayMs: 300, holdMs: 4000, checkMs: 250 });
    h.start = () => h.dls.schedule('k', window.DeepLinkScroll.aligner(() => ({ box, el: document.getElementById('target') })));
    // off: the section's top relative to the box's top.
    h.off = () => Math.round(document.getElementById('target').getBoundingClientRect().top - box.getBoundingClientRect().top);
  }, [above, tail]);
  return { ctx, page, errors };
}

const state = (page) => page.evaluate(() => ({ off: window.__h.off(), top: Math.round(document.getElementById('box').scrollTop), log: window.__h.log.join(' ') }));

async function main() {
  const useFirefox = process.env.E2E_BROWSER === 'firefox';
  let browser;
  try {
    browser = useFirefox
      ? await firefox.launch({ channel: 'moz-firefox' })
      : await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  } catch (err) {
    if (process.env.CHROMIUM_REQUIRE === '1' || useFirefox) { console.error('browser unavailable: ' + err.message); process.exit(1); }
    console.log('test-issue-1453-deep-link-hold-e2e.js: SKIP (Chromium unavailable: ' + err.message.split('\n')[0] + ')');
    process.exit(0);
  }
  console.log('\n#1453 / PR#1498 — the ?section= hold and the browser\'s own scrolls (' + browser.browserType().name() + ' ' + browser.version() + ')\n');
  try {
    for (const [label, ctxOpts] of VIEWS) {
      await step(label + ' #1453: a script scroll right after the hold\'s arrival is not undone', async () => {
        const { ctx, page, errors } = await open(browser, ctxOpts, 1500, 2000);
        await page.evaluate(() => {
          const box = document.getElementById('box');
          // At the arrival's scrollend, a page script (the tap helper's
          // centring) scrolls the box 120 px further.
          box.addEventListener('scrollend', function once() { box.removeEventListener('scrollend', once); box.scrollTop += 120; });
          window.__h.start();
        });
        await page.waitForFunction(() => window.__h.ends >= 2, null, { timeout: 5000 });
        const after = await state(page);
        assert.equal(after.top, 1620, 'the script scroll did not land: ' + JSON.stringify(after));
        await delay(1200); // more than four hold runs
        const later = await state(page);
        assert.equal(later.top, 1620, 'the hold undid the script scroll: ' + JSON.stringify(later));
        assert.deepEqual(errors, []);
        await ctx.close();
      });

      await step(label + ' F1: a clamp by the page shrinking after the arrival keeps the hold', async () => {
        // The section sits 300 px from the end, so the arrival is clamped.
        const { ctx, page, errors } = await open(browser, ctxOpts, 1500, 100);
        // Without scroll anchoring, so the step checks the clamp alone:
        // with it, Chromium also puts back the clamped px once the tail
        // grows again (#1512, the next step).
        await page.evaluate(() => { document.getElementById('box').style.overflowAnchor = 'none'; window.__h.start(); });
        await page.waitForFunction(() => window.__h.ends >= 1, null, { timeout: 5000 });
        await delay(300); // a hold run sees the box still, at its end
        const clampedAt = await page.evaluate(() => {
          const top = Math.round(document.getElementById('box').scrollTop);
          document.getElementById('tail').style.height = '89px'; // the tail shrinks 11 px
          return top;
        });
        await delay(600);
        const mid = await state(page);
        assert.ok(mid.top < clampedAt, 'precondition: the browser did not clamp: ' + JSON.stringify(mid) + ' was ' + clampedAt);
        await page.evaluate(() => { document.getElementById('tail').style.height = '2000px'; }); // the late content
        await page.waitForFunction(() => Math.abs(window.__h.off()) <= 3, null, { timeout: 2000 }).catch(() => {});
        const end = await state(page);
        assert.ok(Math.abs(end.off) <= 3, 'the section was not put up after the clamp: ' + JSON.stringify(end));
        assert.deepEqual(errors, []);
        await ctx.close();
      });

      // #1512: the same clamp with scroll anchoring on, as on the node page.
      // Chromium's anchoring put back the 11 clamped px once the tail grew
      // again, a move of the box with the section in place: the hold let go
      // and left the section 400 px off the top (160 px at 375x560; 85 to
      // 443 px on the node page). The hold turns anchoring off on the box
      // while it runs.
      await step(label + ' #1512: the clamp put back by the browser\'s scroll anchoring keeps the hold', async () => {
        const { ctx, page, errors } = await open(browser, ctxOpts, 1500, 100);
        const anchoring = () => page.evaluate(() => getComputedStyle(document.getElementById('box')).overflowAnchor);
        assert.equal(await anchoring(), 'auto', 'precondition: scroll anchoring is off before the hold');
        await page.evaluate(() => window.__h.start());
        await page.waitForFunction(() => window.__h.ends >= 1, null, { timeout: 5000 });
        await delay(300);
        const clampedAt = await page.evaluate(() => {
          const top = Math.round(document.getElementById('box').scrollTop);
          document.getElementById('tail').style.height = '89px';
          return top;
        });
        await delay(600);
        const mid = await state(page);
        assert.ok(mid.top < clampedAt, 'precondition: the browser did not clamp: ' + JSON.stringify(mid) + ' was ' + clampedAt);
        await page.evaluate(() => { document.getElementById('tail').style.height = '2000px'; });
        await page.waitForFunction(() => Math.abs(window.__h.off()) <= 3, null, { timeout: 2000 }).catch(() => {});
        const end = await state(page);
        assert.ok(Math.abs(end.off) <= 3, 'the hold let go on the anchoring\'s put-back: ' + JSON.stringify(end));
        // The hold (holdMs 4000 from the first run) is over within 4.5 s of start().
        await page.waitForFunction(() => getComputedStyle(document.getElementById('box')).overflowAnchor === 'auto', null, { timeout: 5000 }).catch(() => {});
        assert.equal(await anchoring(), 'auto', 'scroll anchoring stayed off after the hold');
        assert.equal(await page.evaluate(() => document.getElementById('box').style.overflowAnchor), '', 'the box\'s own (empty) inline value was not given back');
        assert.deepEqual(errors, []);
        await ctx.close();
      });

      // #1512: a reader who took over must not be moved when late content
      // arrives above. Their input ends the hold, which gives the box its
      // scroll anchoring back: content that grows above then keeps what
      // they read in place.
      await step(label + ' #1512: after the reader takes over, content that grows above keeps their place', async () => {
        const { ctx, page, errors } = await open(browser, ctxOpts, 1500, 2000);
        await page.evaluate(() => window.__h.start());
        await page.waitForFunction(() => window.__h.ends >= 1, null, { timeout: 5000 });
        await delay(300);
        assert.equal(await page.evaluate(() => getComputedStyle(document.getElementById('box')).overflowAnchor), 'none', 'precondition: scroll anchoring on during the hold');
        const vp = ctxOpts.viewport;
        if (ctxOpts.hasTouch) {
          await page.touchscreen.tap(Math.round(vp.width / 2), Math.round(vp.height / 2));
        } else {
          await page.mouse.move(vp.width / 2, vp.height / 2);
          await page.mouse.wheel(0, 120);
          await page.waitForFunction(() => window.__h.off() < -60, null, { timeout: 3000 });
        }
        await delay(400); // the wheel's smooth scroll is over
        const before = await state(page);
        await page.evaluate(() => { document.getElementById('above').style.height = '1800px'; }); // late content above
        await delay(600);
        const after = await state(page);
        assert.ok(Math.abs(after.off - before.off) <= 3, 'the reader was moved: ' + JSON.stringify(before) + ' → ' + JSON.stringify(after));
        assert.deepEqual(errors, []);
        await ctx.close();
      });

      await step(label + ' F2: content above that shrinks during the smooth arrival still ends with the section at the top', async () => {
        const { ctx, page, errors } = await open(browser, ctxOpts, 1500, 2000);
        await page.evaluate(() => {
          const box = document.getElementById('box');
          box.addEventListener('scroll', function once() {
            if (box.scrollTop < 600) return;
            box.removeEventListener('scroll', once);
            document.getElementById('above').style.height = '1460px';
          });
          window.__h.start();
        });
        await page.waitForFunction(() => window.__h.ends >= 1, null, { timeout: 5000 });
        await delay(1000);
        const end = await state(page);
        assert.ok(Math.abs(end.off) <= 3, 'the section was left off the top: ' + JSON.stringify(end));
        assert.deepEqual(errors, []);
        await ctx.close();
      });

      await step(label + ' F3: leaving in the middle of the arrival leaves no scroll listener on the box', async () => {
        const { ctx, page, errors } = await open(browser, ctxOpts, 1500, 2000);
        await page.evaluate(() => {
          const box = document.getElementById('box');
          box.addEventListener('scroll', function once() { box.removeEventListener('scroll', once); window.__h.dls.reset(); });
          window.__h.start();
        });
        await page.waitForFunction(() => window.__h.ends >= 1, null, { timeout: 5000 });
        assert.equal(await page.evaluate(() => window.__h.listeners), 0, 'scroll listeners left on the box');
        assert.deepEqual(errors, []);
        await ctx.close();
      });
    }
  } finally {
    await browser.close();
  }
  console.log('\n--- ' + passed + ' passed, ' + failed + ' failed ---\n');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
