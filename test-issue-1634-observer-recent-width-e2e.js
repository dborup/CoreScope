/**
 * E2E (#1634): the observer page does not scroll sideways on a phone, and
 * the Recent Packets table fits its card the way Direct Neighbors does
 * (.table-fluid-wrap + data-priority + TableResponsive). "Card" below is
 * the Recent Packets section (its heading and #obsRecentPackets).
 *
 * For 320x568, 360x640, 375x560 and 768x1024 (touch, real taps) and
 * 1280x800 (mouse), each in light and dark, from a cold start on Home:
 *   phones:  More -> Observers -> row -> slide-over "Open full detail"
 *   desktop: More ▾ -> Observers -> row
 * then on the observer page:
 *   - document.scrollingElement.scrollWidth <= the viewport width;
 *   - the Recent Packets wrapper sits inside its card and the screen;
 *   - from 360 px up the table fits the wrapper (no scroll inside the card);
 *     at 320 px the table may scroll inside the wrapper, never the page;
 *   - <= 768 px: RSSI and Hops are behind "+2 hidden", the pill is inside
 *     the card (at 320 px it starts inside it and the wrapper scrolls to
 *     the rest), and a real tap on it shows them with the page still not
 *     scrolling sideways; the last column (View path) is reachable inside
 *     the wrapper;
 *   - 1280 px: all seven columns, no pill.
 * At 320, 375 and 768 px also with a 76-character observer name in the title
 * and the "Compare with" picker: the page fits and the Compare button is
 * inside its group, not cut off by it.
 *
 * The fixture observer is the one #1634 was measured on.
 * SCREENSHOT_DIR=<dir> also writes a screenshot per size and theme.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1634-observer-recent-width-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
const path = require('path');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const SHOTS = process.env.SCREENSHOT_DIR || '';
const OBS = '1F445B75F5EB65EEC244A17A1E8660812A2529727A2329DDA37C44684D8841EA';

let failures = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
  } catch (err) {
    failures++;
    console.log(`  ❌ ${name}: ${err.message}`);
  }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'Assertion failed'); }

// A real tap (touch) or click (mouse) on what a reader would press. The
// target is centred first so the fixed bottom nav does not cover it, and
// elementFromPoint proves nothing else is on the tap point.
function presser(page, vw, vh, touch) {
  return async (sel) => {
    const el = page.locator(sel).first();
    let r;
    for (let i = 0; ; i++) {
      await el.waitFor({ state: 'visible', timeout: 15000 });
      r = await el.evaluate((e) => {
        e.scrollIntoView({ block: 'center', inline: 'nearest' });
        const q = e.getBoundingClientRect();
        const x = q.left + Math.min(q.width / 2, 60), y = q.top + q.height / 2;
        const t = document.elementFromPoint(x, y);
        return {
          replaced: !e.isConnected || !q.width, x, y, left: q.left, top: q.top, right: q.right, bottom: q.bottom,
          hit: t === e || e.contains(t) ? '' : (t ? t.tagName + '.' + String(t.className) : 'nothing'),
        };
      });
      if (!r.replaced) break;
      assert(i < 10, sel + ' keeps being replaced');
      await page.waitForTimeout(100);
    }
    assert(r.left >= 0 && r.right <= vw + 1 && r.top >= 0 && r.bottom <= vh + 1, sel + ' off screen ' + JSON.stringify(r));
    assert(!r.hit, sel + ' is covered at the press point by ' + r.hit);
    if (touch) await page.touchscreen.tap(r.x, r.y);
    else await page.mouse.click(r.x, r.y);
  };
}

async function measure(page) {
  return page.evaluate(() => {
    const t = document.querySelector('#obsRecentPackets table');
    const wrap = t && t.closest('.table-fluid-wrap');
    // The Recent Packets section: its heading and #obsRecentPackets.
    const region = document.getElementById('obsRecentPackets');
    const card = region && region.parentElement;
    const rect = (e) => { if (!e) return null; const q = e.getBoundingClientRect(); return { left: q.left, right: q.right }; };
    const ths = t ? Array.from(t.querySelectorAll('thead th')) : [];
    const label = (th) => Array.from(th.childNodes).filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim();
    const shown = ths.filter((th) => getComputedStyle(th).display !== 'none').map(label);
    const pill = t && t.querySelector('.col-hidden-pill');
    return {
      vw: window.innerWidth,
      pageW: document.scrollingElement.scrollWidth,
      bodyW: document.body.scrollWidth,
      wrapped: !!wrap,
      wrapScrollW: wrap ? wrap.scrollWidth : null,
      wrapClientW: wrap ? wrap.clientWidth : null,
      wrap: rect(wrap), card: rect(card),
      shown,
      pill: pill ? pill.textContent : null,
      pillRect: rect(pill),
      rows: t ? t.querySelectorAll('tbody tr').length : 0,
      theme: document.documentElement.getAttribute('data-theme'),
    };
  });
}

// The last column's View path button can be brought inside the wrapper by
// scrolling the wrapper (not the page), so every value stays reachable.
async function lastColumnReachable(page) {
  return page.evaluate(() => {
    const t = document.querySelector('#obsRecentPackets table');
    const wrap = t.closest('.table-fluid-wrap');
    wrap.scrollLeft = wrap.scrollWidth;
    const w = wrap.getBoundingClientRect();
    const btn = t.querySelector('tbody .obs-view-path');
    const b = btn.getBoundingClientRect();
    const out = { wrapLeft: w.left, wrapRight: w.right, btnLeft: b.left, btnRight: b.right, pageW: document.scrollingElement.scrollWidth };
    wrap.scrollLeft = 0;
    return out;
  });
}

const SIZES = [
  { w: 320, h: 568, touch: true },
  { w: 360, h: 640, touch: true },
  { w: 375, h: 560, touch: true },
  { w: 768, h: 1024, touch: true },
  { w: 1280, h: 800, touch: false },
];

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log('\n=== #1634 — observer page width on phones (E2E) ===');

  for (const s of SIZES) {
    for (const scheme of ['light', 'dark']) {
      const size = s.w + 'x' + s.h;
      await test(size + (s.touch ? ' touch' : ' mouse') + ', ' + scheme + ', cold start -> Observers -> observer page fits the screen', async () => {
        const ctx = await browser.newContext({
          viewport: { width: s.w, height: s.h }, hasTouch: s.touch, isMobile: s.touch,
          deviceScaleFactor: s.touch ? 2 : 1, colorScheme: scheme,
        });
        const page = await ctx.newPage();
        page.on('pageerror', (e) => console.log('    [pageerror] ' + e.message));
        await page.addInitScript((sc) => { try { localStorage.setItem('meshcore-theme', sc); } catch (_) {} }, scheme);
        try {
          await page.goto(BASE + '/?r=' + Date.now(), { waitUntil: 'domcontentloaded' });
          const press = presser(page, s.w, s.h, s.touch);
          if (await page.locator('#chooseExp').isVisible().catch(() => false)) await press('#chooseExp');
          if (s.touch) {
            await press('[data-bottom-nav-tab="more"]');
            await press('[data-bottom-nav-more-route="observers"]');
            await press('#obsTable tr[data-observer-id="' + OBS + '"] td[data-testid="obs-cell-name"]');
            await page.waitForSelector('.slide-over-panel a.btn-primary', { state: 'visible', timeout: 8000 });
            await page.waitForTimeout(400); // the slide-over's open transition
            await press('.slide-over-panel a.btn-primary');
          } else {
            await press('.nav-more-btn');
            await press('.nav-more-menu a[href="#/observers"], [role="menu"] a[href="#/observers"]');
            await press('#obsTable tr[data-observer-id="' + OBS + '"] td[data-testid="obs-cell-name"]');
          }
          await page.waitForSelector('#obsRecentPackets table tbody tr', { timeout: 20000 });
          await page.waitForFunction((id) => location.hash === '#/observers/' + id, OBS, { timeout: 5000 });
          await page.waitForTimeout(400); // TableResponsive fit
          const m = await measure(page);
          const j = JSON.stringify(m);
          assert(m.theme === scheme, 'theme not applied: ' + j);
          assert(m.vw === s.w, 'the layout viewport was zoomed out to ' + m.vw + ' px: ' + j);
          assert(m.pageW <= s.w && m.bodyW <= s.w, 'the page scrolls sideways: ' + j);
          assert(m.rows > 0, 'no Recent Packets rows on the fixture observer: ' + j);
          assert(m.wrapped, 'the table is not inside .table-fluid-wrap: ' + j);
          assert(m.wrap.left >= m.card.left - 0.5 && m.wrap.right <= m.card.right + 0.5, 'the wrapper is not inside its card: ' + j);
          assert(m.wrap.right <= s.w, 'the wrapper ends past the screen: ' + j);
          if (s.w >= 360) assert(m.wrapScrollW <= m.wrapClientW, 'the table is wider than its card: ' + j);

          if (s.w <= 768) {
            assert(m.shown.join('|') === 'Time|Type|Hash|SNR|', 'shown columns on a phone: ' + j);
            assert(m.pill === '+2 hidden', 'the "+2 hidden" pill is missing: ' + j);
            // From 360 px the whole pill is inside the card; at 320 px the
            // table is 26 px wider than the card, so the pill starts inside it
            // and the press below scrolls the wrapper (not the page) to it.
            if (s.w >= 360) assert(m.pillRect.left >= m.card.left && m.pillRect.right <= Math.min(m.card.right, s.w), 'the pill is not inside the card: ' + j);
            else assert(m.pillRect.left >= m.card.left && m.pillRect.left < m.card.right - 24, 'the pill does not start inside the card: ' + j);
            const reach = await lastColumnReachable(page);
            assert(reach.btnLeft >= reach.wrapLeft - 0.5 && reach.btnRight <= reach.wrapRight + 0.5 && reach.pageW <= s.w,
              'the View path button cannot be scrolled into the wrapper: ' + JSON.stringify(reach));
            if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '1634-' + size + '-' + scheme + '.png') });
            // A real tap on the pill shows RSSI and Hops; the wider table then
            // scrolls inside its wrapper, never the page.
            await press('#obsRecentPackets table .col-hidden-pill');
            await page.waitForFunction(() => !document.querySelector('#obsRecentPackets table .col-hidden'), null, { timeout: 3000 });
            const r = await measure(page);
            const jr = JSON.stringify(r);
            assert(r.shown.join('|') === 'Time|Type|Hash|SNR|RSSI|Hops|', 'revealed columns: ' + jr);
            assert(r.pageW <= s.w && r.bodyW <= s.w, 'revealing the columns widened the page: ' + jr);
            const reach2 = await lastColumnReachable(page);
            assert(reach2.btnLeft >= reach2.wrapLeft - 0.5 && reach2.btnRight <= reach2.wrapRight + 0.5 && reach2.pageW <= s.w,
              'after reveal the View path button cannot be scrolled into the wrapper: ' + JSON.stringify(reach2));
            const cells = await page.evaluate(() => Array.from(document.querySelectorAll('#obsRecentPackets table tbody tr:first-child td'))
              .map((td) => getComputedStyle(td).display !== 'none'));
            assert(cells.length === 7 && cells.every(Boolean), 'every cell of a row must be shown after reveal: ' + JSON.stringify(cells));
          } else {
            assert(m.shown.join('|') === 'Time|Type|Hash|SNR|RSSI|Hops|', 'all seven columns at 1280 px: ' + j);
            assert(m.pill === null, 'no "+N hidden" pill at 1280 px: ' + j);
            if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '1634-' + size + '-' + scheme + '.png') });
          }
        } finally {
          await ctx.close();
        }
      });
    }
  }

  for (const s of SIZES.filter((x) => [320, 375, 768].includes(x.w))) {
    await test(s.w + 'x' + s.h + ', a 76-character observer name: the page fits and Compare is on screen', async () => {
      const ctx = await browser.newContext({ viewport: { width: s.w, height: s.h }, hasTouch: true, isMobile: true });
      const page = await ctx.newPage();
      const LONG = 'X'.repeat(76);
      await page.route(/\/api\/observers(\/[0-9A-F]+)?(\?.*)?$/i, async (route) => {
        const res = await route.fetch();
        const body = await res.json();
        for (const o of body.observers || [body]) if (o && o.id) o.name = LONG;
        await route.fulfill({ response: res, json: body });
      });
      try {
        await page.goto(BASE + '/#/observers/' + OBS, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction((n) => {
          const sel = document.querySelector('.compare-with-group select');
          return sel && Array.from(sel.options).some((o) => o.textContent.includes(n));
        }, LONG, { timeout: 20000 });
        await page.waitForTimeout(300);
        const m = await page.evaluate(() => {
          const g = document.querySelector('.compare-with-group').getBoundingClientRect();
          const b = document.querySelector('[data-action="compare-with-go"]').getBoundingClientRect();
          return { vw: window.innerWidth, pageW: document.scrollingElement.scrollWidth, group: [g.left, g.right], btn: [b.left, b.right] };
        });
        const j = JSON.stringify(m);
        assert(m.vw === s.w && m.pageW <= s.w, 'the page is wider than the screen: ' + j);
        assert(m.btn[0] >= m.group[0] && m.btn[1] <= m.group[1] + 0.5 && m.btn[1] <= s.w, 'the Compare button is cut off: ' + j);
      } finally { await ctx.close(); }
    });
  }

  await browser.close();
  console.log(failures ? `\n${failures} failure(s)` : '\nAll #1634 E2E checks passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
