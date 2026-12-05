/**
 * E2E (phone polish D2): on a 375x560 phone the Nodes list can be swiped to
 * its first and its last row, each fully above the bottom nav.
 *
 * On staging, #/nodes?search=Kunsthall at 375x560: the top bar, the region
 * filter with its quick picks, Area and DAGI took 468 px of #app's 452, so
 * the list's own scroll box (#nodesLeft) was 12 px tall, below #app's
 * bottom and under the bottom nav. The first row sat at y 811; scrolling
 * the box to its end left the row at 464-526 with the nav from 502.
 *
 * Fix: the #839 rule for short phones (the Nodes page scrolls as one, the
 * top bar scrolls away and the list follows it) now covers portrait phones
 * up to 720 px tall, not only landscape ones up to 500 px.
 *
 * The site here has staging's filter stack: the suite answers
 * /api/config/regions (17 codes), /api/config/regions/groups (5 quick
 * picks) and /api/config/areas (7 areas) with synthetic values of the same
 * shape. Flow from a cold start with touch: #/nodes?search=Hill (7 rows),
 * dismiss the gesture tips, swipe up with one finger until the first row is
 * fully above the bottom nav and uncovered at its centre; go on swiping to
 * the end of the list, where the last row is fully above the nav and
 * uncovered; tap it and its node page opens. 640x360 landscape (#839) and
 * 390x844 (a tall phone, the list keeps its own scroll box) are guards.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-phone-polish-d2-nodes-list-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
const { touchSwipe } = require('./tests/e2e-touch-swipe');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const SEARCH = 'Hill';
const SCROLLERS = ['.nodes-page', '.nodes-page .split-layout', '#nodesLeft'];
const TOP_BAR = 52;

const REGIONS = {};
'AAA BBB CCC DDD EEE FFF GGG HHH III JJJ KKK LLL MMM NNN OOO PPP QQQ'.split(' ')
  .forEach((c) => { REGIONS[c] = c + ' region'; });
const GROUPS = [
  { name: 'North group', codes: ['AAA', 'BBB', 'CCC'] },
  { name: 'Island group', codes: ['DDD', 'EEE'] },
  { name: 'East group & isles', codes: ['FFF', 'GGG', 'HHH'] },
  { name: 'Far island', codes: ['III'] },
  { name: 'Border group (X)', codes: ['JJJ', 'KKK'] },
];
const AREAS = [1, 2, 3, 4, 5, 6, 7].map((i) => ({ key: 'AREA_' + i, label: 'Area ' + i }));

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (err) { failed++; console.log('  ❌ ' + name + ': ' + err.message); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

let browser;

async function dismissTips(page) {
  for (let i = 0; i < 6; i++) {
    const btn = await page.$('[data-gesture-hint-dismiss]:visible');
    if (!btn) return;
    await btn.tap().catch(() => {});
    await page.waitForTimeout(250);
  }
}

// The row (first or last), the bottom nav, whether a finger at the row's
// middle lands on it, the scroll positions, and where a finger can swipe:
// the lowest point above the nav that lands on the page and not on a
// control.
function state(page, which) {
  return page.evaluate(({ which, scrollers, topBar }) => {
    const rows = document.querySelectorAll('#nodesTable tbody tr');
    const row = which === 'last' ? rows[rows.length - 1] : rows[0];
    const nav = document.querySelector('.bottom-nav');
    const navTop = nav && getComputedStyle(nav).display !== 'none' ? nav.getBoundingClientRect().top : innerHeight;
    const r = row && row.getBoundingClientRect();
    // A finger on the row's last shown cell (Last heard): the name cell
    // starts with the favourite star, which a tap would toggle.
    let hit = false, tap = null;
    if (r) {
      const cells = [...row.children].filter((td) => td.getBoundingClientRect().width > 0);
      const c = cells[cells.length - 1].getBoundingClientRect();
      tap = { x: Math.round((c.left + c.right) / 2), y: Math.round((r.top + r.bottom) / 2) };
      const el = document.elementFromPoint(tap.x, tap.y);
      hit = !!(el && row.contains(el));
    }
    let at = null;
    for (let y = Math.round(navTop - 16); y > topBar + 40 && !at; y -= 12) {
      const x = Math.round(innerWidth / 2);
      const el = document.elementFromPoint(x, y);
      if (el && el.closest('.nodes-page') && !el.closest('button, a, input, select, label, [role="button"]')) at = { x, y };
    }
    // What of the screen the row can show in: under the top bar, above the
    // nav, and inside every box that clips it (the list's own scroll box
    // on a tall phone).
    let clipTop = topBar, clipBottom = navTop;
    for (let e = row && row.parentElement; e && e !== document.body; e = e.parentElement) {
      if (getComputedStyle(e).overflowY === 'visible') continue;
      const b = e.getBoundingClientRect();
      clipTop = Math.max(clipTop, b.top); clipBottom = Math.min(clipBottom, b.bottom);
    }
    return {
      rows: rows.length,
      row: r && { top: Math.round(r.top), bottom: Math.round(r.bottom) },
      clip: { top: Math.round(clipTop), bottom: Math.round(clipBottom) },
      navTop: Math.round(navTop), hit, tap, at,
      scrolls: scrollers.map((s) => { const e = document.querySelector(s); return e ? e.scrollTop : 0; }).join(','),
      vw: innerWidth, docW: document.documentElement.scrollWidth,
    };
  }, { which, scrollers: SCROLLERS, topBar: TOP_BAR });
}

const fullyInView = (s) => !!s.row && s.row.top >= s.clip.top - 1 && s.row.bottom <= s.clip.bottom + 1
  && s.row.bottom <= s.navTop && s.hit;

async function open(ctx) {
  const page = await ctx.newPage();
  await page.route('**/api/config/regions/groups', (r) => r.fulfill({ json: GROUPS }));
  await page.route('**/api/config/regions', (r) => r.fulfill({ json: REGIONS }));
  await page.route('**/api/config/areas', (r) => r.fulfill({ json: AREAS }));
  await page.addInitScript(() => { try { localStorage.setItem('meshcore-user-level', 'experienced'); } catch (_) {} });
  await page.goto(`${BASE}/#/nodes?search=${SEARCH}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#nodesTable tbody tr[data-key]', { timeout: 15000 });
  await page.waitForSelector('.region-quick-picks', { timeout: 10000 });
  await page.waitForTimeout(1200); // gesture tips appear ~800 ms after settle
  await dismissTips(page);
  return page;
}

// Swipes up (content moves up) until `done` holds or nothing scrolls any
// more. Returns the last state.
async function swipeUntil(page, cdp, which, done, maxSwipes) {
  let s = await state(page, which);
  for (let i = 0; i < maxSwipes && !done(s); i++) {
    assert(s.at, 'no free spot on the page to swipe from');
    const before = s.scrolls;
    // No further than the row needs to clear the bottom of what shows it.
    const reach = Math.round((s.at.y - TOP_BAR) * 0.6);
    const need = s.row ? s.row.bottom - s.clip.bottom + 16 : reach;
    await touchSwipe(page, cdp, s.at, Math.max(40, Math.min(reach, need)), { scrollers: SCROLLERS });
    s = await state(page, which);
    if (s.scrolls === before) break; // the end
  }
  return s;
}

async function run(viewport) {
  const ctx = await browser.newContext({ viewport, hasTouch: true, isMobile: true });
  const errors = [];
  try {
    const page = await open(ctx);
    page.on('pageerror', (e) => errors.push(String(e)));
    const cdp = await ctx.newCDPSession(page);

    let s = await state(page, 'first');
    assert(s.rows >= 3, `search "${SEARCH}" shows ${s.rows} rows, expected several`);
    s = await swipeUntil(page, cdp, 'first', fullyInView, 10);
    assert(fullyInView(s), `the first row never came fully above the bottom nav: row ${JSON.stringify(s.row)}, nav top ${s.navTop}, uncovered ${s.hit}`);

    s = await swipeUntil(page, cdp, 'last', () => false, 20);
    assert(fullyInView(s), `at the end of the list the last row is not fully above the bottom nav: row ${JSON.stringify(s.row)}, nav top ${s.navTop}, uncovered ${s.hit}`);
    assert(s.docW <= s.vw, `horizontal page overflow: ${s.docW} > ${s.vw}`);

    const pk = await page.evaluate(() => { const rows = document.querySelectorAll('#nodesTable tbody tr'); return rows[rows.length - 1].getAttribute('data-key'); });
    await page.touchscreen.tap(s.tap.x, s.tap.y);
    await page.waitForFunction(() => /^#\/nodes\/[0-9a-f]+/i.test(location.hash), null, { timeout: 8000 });
    const hash = await page.evaluate(() => location.hash);
    assert(hash.indexOf(pk) >= 0, `opened ${hash}, expected the last row's node ${pk}`);
    assert(errors.length === 0, 'page errors: ' + errors[0]);
  } finally {
    await ctx.close();
  }
}

(async () => {
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== Phone polish D2: Nodes list rows clear the bottom nav, against ${BASE} ===`);

  await test('375x560 touch: swipe to the first row, then to the last, each fully above the bottom nav; tap opens it', () => run({ width: 375, height: 560 }));
  await test('640x360 landscape guard (#839): the same', () => run({ width: 640, height: 360 }));
  await test('390x844 tall phone guard: the same', () => run({ width: 390, height: 844 }));

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
