/**
 * E2E (#1033 C): the Live feed holds still while a mouse is over it.
 *
 * The app WebSocket is replaced with page.routeWebSocket and fed packets.
 *
 *  - 1440x900, light and dark: with the mouse over the feed, new packets and
 *    an extra observation of a shown packet leave the rows where they are
 *    (same rows, same order, the row under the pointer unchanged, a click
 *    opens the aimed packet); an "N new" counter in the header counts the
 *    new rows in the theme's --accent. When the pointer leaves, every held
 *    packet is shown in the order it would have been without the hover and
 *    the counter goes away.
 *  - Bounded: 205 new packets under the mouse keep the counter at "200+ new";
 *    on leave the feed shows the 25 newest.
 *  - Touch: a finger held on a feed row (CDP touchStart, no touchEnd) does
 *    not freeze the feed; at 375x560 (touch, real taps) packets keep landing.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-1033-live-feed-hover-e2e.js
 * SHOT_DIR=<dir> also saves a screenshot of the counter per theme.
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const path = require('path');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname)) throw new Error('local server only');

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const T0 = Date.now() - 60000;
function hashOf(i) { return ('1033' + String(i).padStart(4, '0')).padEnd(16, 'c'); }
function pkt(i, observer) {
  return { type: 'packet', data: {
    id: 1033000 + i * 10 + (observer ? 1 : 0), hash: hashOf(i),
    observer_id: observer || 'obs1033', observer_name: observer || 'E2E-1033', snr: 5, rssi: -90,
    raw_hex: '15000102030405060708090a0b0c0d0e0f',
    timestamp: new Date(T0 + i * 100 + (observer ? 50 : 0)).toISOString(),
    decoded: { header: { payloadTypeName: 'GRP_TXT' }, payload: { channel: '#e2e1033', text: 'E2E-1033 message number ' + i }, path: { hops: [] } },
  } };
}

async function open(browser, opts, theme) {
  const ctx = await browser.newContext(opts);
  if (theme) await ctx.addInitScript((t) => { try { localStorage.setItem('meshcore-theme', t); } catch (_) {} }, theme);
  const sockets = [];
  await ctx.routeWebSocket(/.*/, (ws) => { sockets.push(ws); });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message)));
  await page.goto(BASE + '/?r=' + Date.now() + '#/live?lat=55.3&lon=9.6&zoom=9', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window._liveWSHandler && window._liveWSHandler(), null, { timeout: 20000 });
  const send = (m) => sockets[sockets.length - 1].send(JSON.stringify(m));
  return { ctx, page, errors, send };
}

const rows = () => [...document.querySelectorAll('#liveFeed .live-feed-item')].map((el) => el.getAttribute('data-hash'));
const counter = () => {
  const el = document.getElementById('liveFeedHeld');
  if (!el) return { exists: false };
  const probe = document.createElement('span');
  probe.style.color = 'var(--accent)';
  document.body.appendChild(probe);
  const accent = getComputedStyle(probe).color;
  probe.remove();
  return { exists: true, hidden: el.hidden || getComputedStyle(el).display === 'none', text: el.textContent, color: getComputedStyle(el).color, accent };
};

// One packet at a time: the feed renders each WS message on its own pass
// (GRP_TXT may wait on channel decryption), so a burst can land out of order.
// `ready` is the page condition that shows this packet was taken.
async function sendOne(page, send, m, ready, arg) {
  send(m);
  await page.waitForFunction(ready, arg, { timeout: 10000 });
}
const rowCount = (n) => document.querySelectorAll('#liveFeed .live-feed-item').length >= n;
async function seed(page, send, n) {
  for (let i = 0; i < n; i++) await sendOne(page, send, pkt(i), rowCount, i + 1);
  await page.waitForTimeout(600); // enter transition
}

async function centre(page, sel) {
  const b = await page.locator(sel).first().boundingBox();
  assert(b, 'no box for ' + sel);
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });

  for (const theme of ['light', 'dark']) {
    await step('1440x900 ' + theme + ': rows hold still under the mouse, "N new" counts, leave shows all in order', async () => {
      const h = await open(browser, { viewport: { width: 1440, height: 900 } }, theme);
      try {
        const { page, send } = h;
        await seed(page, send, 3);
        const before = await page.evaluate(rows);
        assert(JSON.stringify(before) === JSON.stringify([hashOf(2), hashOf(1), hashOf(0)]), 'start rows ' + JSON.stringify(before));
        const c0 = await page.evaluate(counter);
        assert(!c0.exists || c0.hidden, 'counter hidden before hover: ' + JSON.stringify(c0));

        const p = await centre(page, '#liveFeed .live-feed-item');
        await page.mouse.move(p.x, p.y);
        // Taken = counted as held, or (without the hold) shown as a row.
        const taken = (a) => ((document.getElementById('liveFeedHeld') || {}).textContent || '') === a.t ||
          document.querySelectorAll('#liveFeed .live-feed-item[data-hash="' + a.h + '"]').length > 0;
        for (let i = 3; i < 8; i++) await sendOne(page, send, pkt(i), taken, { t: (i - 2) + ' new', h: hashOf(i) });
        send(pkt(1, 'obs1033b')); // another observation of a shown row
        await page.waitForTimeout(1000);

        const during = await page.evaluate(rows);
        assert(JSON.stringify(during) === JSON.stringify(before), 'rows moved under the mouse: ' + JSON.stringify(during));
        const under = await page.evaluate(({ x, y }) => {
          const el = document.elementFromPoint(x, y);
          const row = el && el.closest('.live-feed-item');
          return row && row.getAttribute('data-hash');
        }, p);
        assert(under === hashOf(2), 'row under the pointer is ' + under);
        const c1 = await page.evaluate(counter);
        assert(!c1.hidden && c1.text === '5 new', 'counter while held: ' + JSON.stringify(c1));
        assert(c1.color === c1.accent, 'counter uses --accent: ' + c1.color + ' vs ' + c1.accent);
        if (process.env.SHOT_DIR) await page.locator('#liveFeed').screenshot({ path: path.join(process.env.SHOT_DIR, '1033-feed-held-' + theme + '.png') });

        await page.mouse.click(p.x, p.y);
        const card = await page.locator('.feed-detail-card').first().textContent({ timeout: 5000 });
        assert(/message number 2\b/.test(card), 'the click opened the aimed packet: ' + card.slice(0, 120));
        await page.evaluate(() => document.querySelectorAll('.feed-detail-card').forEach((c) => c.remove()));

        await page.mouse.move(720, 120); // off the feed, onto the map
        await page.waitForTimeout(800);
        const after = await page.evaluate(rows);
        const want = [1, 7, 6, 5, 4, 3, 2, 0].map(hashOf);
        assert(JSON.stringify(after) === JSON.stringify(want), 'rows after leave ' + JSON.stringify(after) + ' want ' + JSON.stringify(want));
        const obs = await page.evaluate((hh) => {
          const b = document.querySelector('#liveFeed .live-feed-item[data-hash="' + hh + '"] .badge-obs');
          return b ? b.textContent.trim() : '';
        }, hashOf(1));
        assert(obs === '2', 'held observation counted on its row, badge "' + obs + '"');
        const c2 = await page.evaluate(counter);
        assert(c2.hidden && c2.text === '', 'counter gone after leave: ' + JSON.stringify(c2));
        assert(h.errors.length === 0, 'page errors: ' + h.errors.join(' | '));
      } finally { await h.ctx.close(); }
    });
  }

  await step('1440x900: the hold is bounded (205 held → "200+ new", leave shows the 25 newest)', async () => {
    const h = await open(browser, { viewport: { width: 1440, height: 900 } });
    try {
      const { page, send } = h;
      await seed(page, send, 3);
      const before = await page.evaluate(rows);
      const p = await centre(page, '#liveFeed .live-feed-item');
      await page.mouse.move(p.x, p.y);
      for (let i = 100; i < 305; i++) send(pkt(i));
      await page.waitForFunction(() => (document.getElementById('liveFeedHeld') || {}).textContent === '200+ new', null, { timeout: 15000 });
      assert(JSON.stringify(await page.evaluate(rows)) === JSON.stringify(before), 'rows moved under the mouse');
      await page.mouse.move(720, 120);
      await page.waitForTimeout(800);
      const after = await page.evaluate(rows);
      assert(after.length === 25, '25 rows after leave, got ' + after.length);
      assert(after[0] === hashOf(304) && after[24] === hashOf(280), 'the 25 newest, got ' + after[0] + ' … ' + after[24]);
      assert((await page.evaluate(counter)).hidden, 'counter gone');
      assert(h.errors.length === 0, 'page errors: ' + h.errors.join(' | '));
    } finally { await h.ctx.close(); }
  });

  await step('1440x900 touch: a finger held on a row does not freeze the feed', async () => {
    const h = await open(browser, { viewport: { width: 1440, height: 900 }, hasTouch: true });
    try {
      const { page, send } = h;
      await seed(page, send, 2);
      const p = await centre(page, '#liveFeed .live-feed-item');
      const cdp = await h.ctx.newCDPSession(page);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: p.x, y: p.y }] });
      await page.waitForTimeout(150);
      for (let i = 2; i < 5; i++) await sendOne(page, send, pkt(i), rowCount, i + 1);
      const during = await page.evaluate(rows);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      assert(during.length === 5 && during[0] === hashOf(4), 'packets land under a finger: ' + JSON.stringify(during));
      const ct = await page.evaluate(counter);
      assert(!ct.exists || ct.hidden, 'no counter for touch');
    } finally { await h.ctx.close(); }
  });

  await step('375x560 touch, real taps: packets keep landing, nothing held', async () => {
    const h = await open(browser, { viewport: { width: 375, height: 560 }, hasTouch: true, isMobile: true });
    try {
      const { page, send } = h;
      await seed(page, send, 1);
      await page.touchscreen.tap(187, 300); // the map
      const show = page.locator('#feedShowBtn');
      if (await show.isVisible()) await show.tap();
      const feedVisible = await page.locator('#liveFeed').isVisible();
      if (feedVisible) {
        const p = await centre(page, '#liveFeed .live-feed-item');
        await page.touchscreen.tap(p.x, p.y);
      }
      for (let i = 1; i < 4; i++) await sendOne(page, send, pkt(i), rowCount, i + 1);
      const r = await page.evaluate(rows);
      assert(r.length === 4 && r[0] === hashOf(3), 'packets land after taps (feed visible: ' + feedVisible + '): ' + JSON.stringify(r));
      const cp = await page.evaluate(counter);
      assert(!cp.exists || cp.hidden, 'no counter on the phone');
      const ow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert(ow <= 0, 'no horizontal overflow, ' + ow + 'px');
      assert(h.errors.length === 0, 'page errors: ' + h.errors.join(' | '));
    } finally { await h.ctx.close(); }
  });

  await browser.close();
  console.log(passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
