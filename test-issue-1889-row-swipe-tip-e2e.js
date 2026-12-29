/**
 * E2E (#1889): the tip "swipe a row left for quick actions" shows on the
 * Packets list and nowhere else, because the quick actions (Trace, Filter,
 * Copy hash) are packet actions: touch-gestures.js findRow() takes only the
 * rows packets.js builds (tr[data-hash] / tr[data-id]). Node rows carry
 * data-key and observer rows data-observer-id, and a swipe there opens nothing.
 *
 *   1. 375x560 and 768x1024 with touch, cold start: on #/packets (also with
 *      a query) the tip shows and a left swipe on a row opens the quick
 *      actions.
 *   1b. 820x1180 and 1180x820 with touch: no row tip on Packets either (the
 *      swipe does nothing above 768 px, touch-gestures.js canSwipeRows()), and
 *      indeed opens nothing there.
 *   1c. A window turned from 768x1024 to 1024x768 with the tip up: it goes,
 *      is not stored as seen, and shows again at the next visit once narrow.
 *   2. 375x560 and 768x1024 on #/nodes, #/observers and
 *      #/channels (Nodes and Observers also at 820x1180):
 *      no row tip after the show delay, and on the Nodes and
 *      Observers rows a left swipe opens nothing (no overlay, no row moved).
 *   3. A person who tapped Got it on Packets never sees it again there (the
 *      stored key is the old one), after a reload.
 *   4. 1280x800 with a mouse: no row tip anywhere.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1889-row-swipe-tip-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { pinPacketsTimeWindow } = require('./tests/e2e-packets-window');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const TIP = '[data-gesture-hint="row-swipe"]';
const KEY = 'meshcore-gesture-hints-row-swipe';
// touch-gestures.js works at 768 px and below (canSwipeRows()): the row swipe and its tip there.
const SCREENS = [{ width: 375, height: 560, mobile: true }, { width: 768, height: 1024, mobile: true }];
// Above it the swipe does nothing, so no tip: not on Packets either.
const WIDE = [{ width: 820, height: 1180, mobile: false }, { width: 1180, height: 820, mobile: false }];
const PACKETS = { name: 'Packets', hash: '#/packets', row: '#pktBody tr[data-hash]' };
const PACKETS_Q = { name: 'Packets with a query', hash: '#/packets?observer=none-such-1889&timeWindow=180', row: null };
const NODES = { name: 'Nodes', hash: '#/nodes', row: '#nodesTable tbody tr[data-key]' };
const OBSERVERS = { name: 'Observers', hash: '#/observers', row: '#obsTable tbody tr[data-observer-id]' };
const CHANNELS = { name: 'Channels', hash: '#/channels', row: null, ready: '#app' };

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

async function screen(browser, vp) {
  const ctx = await browser.newContext(vp.mouse ? { viewport: vp }
    : { viewport: { width: vp.width, height: vp.height }, hasTouch: true, isMobile: vp.mobile });
  await pinPacketsTimeWindow(ctx);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  return { ctx, page, errors };
}
async function closeScreen(ctx) {
  await ctx.unrouteAll({ behavior: 'ignoreErrors' });
  await ctx.close();
}

async function open(page, pg) {
  await page.goto(BASE + '/' + pg.hash, { waitUntil: 'domcontentloaded' });
  if (pg.row) await page.waitForSelector(pg.row, { timeout: 20000 });
  else await page.waitForSelector(pg.ready || '#app table tbody, #app', { state: 'attached', timeout: 15000 });
  await page.waitForTimeout(1800); // past the 800 ms show delay
}

// A left swipe of 200 px over the middle of a row, as pointer events of a
// finger (pointerType "touch"), the way the other gesture suites drive
// touch-gestures.js: a real touch drag over a row is taken by the browser for a
// scroll (pointercancel on the first move; touch-action is auto there), so it
// never reaches the handler, on Packets either. Packets (<= 768 px) is the
// positive control that proves this driver works where Nodes and Observers get
// the same swipe.
async function swipeRow(page, sel) {
  await page.locator(sel).first().scrollIntoViewIfNeeded();
  const b = await page.locator(sel).first().boundingBox();
  assert(b && b.width > 0 && b.height > 0, 'the row is not on the screen: ' + sel);
  const cy = b.y + b.height / 2, cx = b.x + b.width / 2;
  await page.evaluate(({ fromX, toX, y }) => {
    const ev = (type, x) => new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, pointerId: 1,
      pointerType: 'touch', isPrimary: true, clientX: x, clientY: y, button: 0, buttons: type === 'pointerup' ? 0 : 1 });
    const target = document.elementFromPoint(fromX, y);
    target.dispatchEvent(ev('pointerdown', fromX));
    for (let i = 1; i <= 12; i++) {
      const x = fromX + (toX - fromX) * (i / 12);
      (document.elementFromPoint(x, y) || target).dispatchEvent(ev('pointermove', x));
    }
    (document.elementFromPoint(toX, y) || target).dispatchEvent(ev('pointerup', toX));
  }, { fromX: cx + 100, toX: cx - 100, y: cy });
}

const rowState = (page, sel) => page.evaluate((s) => {
  const r = document.querySelector(s);
  return {
    overlayOpen: !!document.querySelector('.row-action-overlay-open'),
    overlay: !!document.querySelector('.row-action-overlay'),
    moved: !!(r && (r.style.transform || r.classList.contains('row-swiping'))),
  };
}, sel);

(async () => {
  let browser;
  try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  } catch (err) {
    if (process.env.CHROMIUM_REQUIRE === '1') { console.error(err); process.exit(1); }
    console.log('test-issue-1889-row-swipe-tip-e2e.js: SKIP (Chromium unavailable: ' + err.message.split('\n')[0] + ')');
    process.exit(0);
  }
  console.log('\n=== #1889 the row swipe tip on Packets only, against ' + BASE + ' ===\n');

  for (const vp of SCREENS) {
    const tag = vp.width + 'x' + vp.height;

    for (const pg of [PACKETS, PACKETS_Q]) {
      await step(tag + ' ' + pg.name + ': the tip shows' + (pg.row ? ', and a left swipe on a row opens the quick actions' : ''), async () => {
        const { ctx, page, errors } = await screen(browser, vp);
        await open(page, pg);
        assert(await page.locator(TIP).count() === 1, 'no row swipe tip on ' + pg.name);
        if (pg.row) {
          await swipeRow(page, pg.row);
          await page.waitForSelector('.row-action-overlay-open', { timeout: 3000 })
            .catch(() => { throw new Error('the swipe on a Packets row opened no quick actions'); });
          const labels = await page.$$eval('.row-action-overlay-open .row-action-btn', (b) => b.map((x) => x.textContent.trim()));
          assert(labels.join('|') === 'Trace|Filter|Copy hash', 'the actions are ' + labels.join('|'));
        }
        assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
        await closeScreen(ctx);
      });
    }

    for (const pg of [NODES, OBSERVERS, CHANNELS]) {
      await step(tag + ' ' + pg.name + ': no row tip' + (pg.row ? ', and a left swipe on a row opens nothing' : ''), async () => {
        const { ctx, page, errors } = await screen(browser, vp);
        await open(page, pg);
        assert(await page.locator(TIP).count() === 0, 'the row swipe tip shows on ' + pg.name);
        assert(await page.evaluate((k) => localStorage.getItem(k), KEY) === null, 'the tip was stored as seen');
        if (pg.row) {
          const hash = await page.evaluate(() => location.hash);
          await swipeRow(page, pg.row);
          await page.waitForTimeout(600);
          const st = await rowState(page, pg.row);
          assert(!st.overlay && !st.overlayOpen, 'a swipe on a ' + pg.name + ' row opened quick actions');
          assert(!st.moved, 'a swipe on a ' + pg.name + ' row moved the row');
          assert(await page.evaluate(() => location.hash) === hash, 'the swipe changed the route');
        }
        assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
        await closeScreen(ctx);
      });
    }
  }

  for (const vp of WIDE) {
    const tag = vp.width + 'x' + vp.height;
    await step(tag + ' Packets: no row tip (the swipe does nothing above 768 px), and a swipe on a row opens nothing', async () => {
      const { ctx, page, errors } = await screen(browser, vp);
      await open(page, PACKETS);
      assert(await page.locator(TIP).count() === 0, 'the row swipe tip shows at ' + vp.width + ' px, where the swipe does nothing');
      assert(await page.evaluate((k) => localStorage.getItem(k), KEY) === null, 'the tip was stored as seen');
      await swipeRow(page, PACKETS.row);
      await page.waitForTimeout(600);
      assert(!(await rowState(page, PACKETS.row)).overlay, 'a swipe at ' + vp.width + ' px opened quick actions: then the tip should show');
      assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
      await closeScreen(ctx);
    });
  }
  for (const pg of [NODES, OBSERVERS]) {
    await step('820x1180 ' + pg.name + ': no row tip, and a left swipe on a row opens nothing', async () => {
      const { ctx, page, errors } = await screen(browser, WIDE[0]);
      await open(page, pg);
      assert(await page.locator(TIP).count() === 0, 'the row swipe tip shows on ' + pg.name);
      await swipeRow(page, pg.row);
      await page.waitForTimeout(600);
      const st = await rowState(page, pg.row);
      assert(!st.overlay && !st.moved, 'a swipe on a ' + pg.name + ' row did something');
      assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
      await closeScreen(ctx);
    });
  }

  await step('768x1024 turned to 1024x768 with the tip up: it goes, not seen, and shows again at the next visit once narrow', async () => {
    const { ctx, page, errors } = await screen(browser, SCREENS[1]);
    await open(page, PACKETS);
    assert(await page.locator(TIP).count() === 1, 'no tip to turn');
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.waitForSelector(TIP, { state: 'detached', timeout: 2000 })
      .catch(() => { throw new Error('the tip stayed up when the window went wide'); });
    assert(await page.evaluate((k) => localStorage.getItem(k), KEY) === null, 'the tip was stored as seen');
    await page.setViewportSize({ width: 768, height: 1024 });
    await page.evaluate(() => { location.hash = '#/analytics'; });
    await page.waitForTimeout(300);
    await page.evaluate(() => { location.hash = '#/packets'; });
    await page.waitForSelector(TIP, { state: 'attached', timeout: 5000 })
      .catch(() => { throw new Error('the tip did not come back once the window was narrow again'); });
    assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
    await closeScreen(ctx);
  });

  await step('375x560 Got it on Packets: the same screen never shows the tip there again, and the key is the old one', async () => {
    const { ctx, page, errors } = await screen(browser, SCREENS[0]);
    await open(page, PACKETS);
    await page.locator(TIP + ' [data-gesture-hint-dismiss]').tap();
    await page.waitForSelector(TIP, { state: 'detached', timeout: 2000 });
    assert(await page.evaluate((k) => localStorage.getItem(k), KEY) === 'seen', 'Got it was not stored under ' + KEY);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector(PACKETS.row, { timeout: 20000 });
    await page.waitForTimeout(1800);
    assert(await page.locator(TIP).count() === 0, 'the tip came back after Got it and a reload');
    assert(errors.length === 0, 'page errors: ' + errors.join(' | '));
    await closeScreen(ctx);
  });

  for (const pg of [PACKETS, NODES, OBSERVERS]) {
    await step('1280x800 with a mouse, ' + pg.name + ': no row tip', async () => {
      const { ctx, page } = await screen(browser, { width: 1280, height: 800, mouse: true });
      await open(page, pg);
      assert(await page.locator(TIP).count() === 0, 'the row swipe tip shows with a mouse');
      await closeScreen(ctx);
    });
  }

  await browser.close();
  console.log('\ntest-issue-1889-row-swipe-tip-e2e.js: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
