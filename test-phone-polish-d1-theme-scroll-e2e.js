/**
 * E2E (phone polish D1): a theme switch through the phone's More sheet keeps
 * the reader's place on a node page.
 *
 * At 375x560, scrolled down #nodeFullBody on #/nodes/<pk>, More → Dark mode
 * left scrollTop 100 px further down than the reader had it (700 → 800 on a
 * staging node; 700 → 750 on the fixture). Desktop kept its place.
 *
 * Root cause: the theme switch fires theme-refresh, which re-renders the
 * node page (loadFullNode). The re-render puts the reader's scrollTop back
 * at its end (#1153), but the config actions in the action row (Terrain
 * profile, Predicted reach, Skråfoto) were appended a microtask later by
 * mountConfigAction (roles.js), even though the client config had long
 * loaded. On a phone those chips wrap the action row onto a new line, so the
 * page above the reader grew after the restore and Chromium's scroll
 * anchoring moved scrollTop with it. On desktop they fit on the row.
 * mountConfigAction now appends at once once the config has settled.
 *
 * The site here offers Terrain profile and Predicted reach (as the staging
 * site does): the suite adds dhm.profile and coverage to the server's own
 * /api/config/client answer.
 *
 * Flow, phone 375x560 with touch, light → dark → light: cold start on a
 * node page, wait for the load-time re-render, scroll #nodeFullBody past
 * 700 px with real finger swipes, tap More, tap the theme toggle, wait for
 * the re-render, and assert scrollTop and the position of the text at the
 * middle of the screen are unchanged. Desktop 1280x800 is a guard.
 *
 * #1396: the same jump, from the header's "Is this your node? Claim it"
 * line (owner-claim-line) on a repeater or room without an owner while
 * owner accounts are on. The page renders it hidden and showOwnerClaim
 * (nodes.js) showed it only after Account.boot() resolved, a microtask
 * after the re-render's scrollTop restore, so the page under the reader
 * moved by the line's height on every re-render, including the load-time
 * one: a phone tap aimed just before it landed 48 px below its control
 * (test-issue-1300-1302-battery-e2e.js, the owner's Edit). Once boot has
 * settled, the line is set in the render's own task. The third case turns
 * accounts on (signed out) and opens such a node.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-phone-polish-d1-theme-scroll-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { touchSwipe } = require('./tests/e2e-touch-swipe');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const BODY = '#nodeFullBody';
const TARGET_SCROLL = 700;
const MAP_CLEAR_PX = 32;

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (err) { failed++; console.log('  ❌ ' + name + ': ' + err.message); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

let browser;

// The config actions on offer, added to the server's own client config.
async function offerConfigActions(page) {
  await page.route('**/api/config/client', async (route) => {
    const res = await route.fetch();
    const cfg = await res.json();
    cfg.dhm = Object.assign({}, cfg.dhm || {}, { enabled: true, profile: true });
    cfg.coverage = Object.assign({}, cfg.coverage || {}, { enabled: true });
    await route.fulfill({ response: res, json: cfg });
  });
}

// #1396: owner accounts on, the reader signed out (the shapes of
// cmd/server/accounts.go), so the header offers the claim line.
async function accountsOn(page) {
  await page.route('**/api/account/config', (route) => route.fulfill({ json: { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200 } }));
  await page.route(/\/api\/account(\?.*)?$/, (route) => route.fulfill({ status: 401, json: { error: 'not signed in' } }));
}

// Counts theme-refresh events in window.__themeRefreshes.
function countRefreshes() {
  window.__themeRefreshes = 0;
  window.addEventListener('theme-refresh', () => { window.__themeRefreshes++; });
  localStorage.setItem('meshcore-user-level', 'experienced');
  localStorage.setItem('meshcore-theme', 'light');
}

// Waits until the node page is in with its config actions and has held
// still (height and scrollTop) for 500 ms.
async function pageSettled(page) {
  await page.waitForSelector(`${BODY} [data-testid="node-predicted-reach"]`, { timeout: 15000 });
  let last = '', since = Date.now();
  for (const end = Date.now() + 10000; Date.now() < end;) {
    const now = await page.evaluate((sel) => { const b = document.querySelector(sel); return b.scrollHeight + ',' + b.scrollTop; }, BODY);
    if (now !== last) { last = now; since = Date.now(); }
    else if (Date.now() - since >= 500) return;
    await page.waitForTimeout(100);
  }
  throw new Error('node page never held still');
}

// The reader's place: scrollTop and where the line at the screen's middle is.
function place(page) {
  return page.evaluate((sel) => {
    const b = document.querySelector(sel);
    const y = Math.round(innerHeight / 2);
    const el = document.elementFromPoint(Math.round(innerWidth / 2), y);
    const top = el && b.contains(el) ? el.getBoundingClientRect().top : null;
    return { scrollTop: b.scrollTop, max: b.scrollHeight - b.clientHeight, text: el ? (el.textContent || '').trim().slice(0, 40) : '', top };
  }, BODY);
}

// A node with a position (so the config actions apply) whose page can
// scroll past TARGET_SCROLL on this screen. Returns its pubkey or null.
// claimable: a repeater or room (the roles the claim line is offered on).
async function openLongNode(page, claimable) {
  const res = await page.request.get(`${BASE}/api/nodes?limit=60`);
  const nodes = ((await res.json()).nodes || []).filter((n) => n.lat && n.lon && (!claimable || n.role === 'repeater' || n.role === 'room'));
  for (const n of nodes.slice(0, 12)) {
    await page.goto(`${BASE}/#/nodes/${n.public_key}`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__themeRefreshes > 0, null, { timeout: 15000 });
    await pageSettled(page);
    if ((await place(page)).max >= TARGET_SCROLL + 150) return n.public_key;
  }
  return null;
}

// A point on the node page to swipe (or wheel) from: off the detail map,
// which takes the drag (or the wheel) for itself, and clear of the top bar
// and the bottom nav. Searched from the lower part of the screen up. A
// finger within a few px of the map is snapped onto it by Chromium's touch
// adjustment (touch-action: none, nothing scrolls), so the spot keeps
// MAP_CLEAR_PX from every map.
function freeSpot(page, viewport) {
  return page.evaluate(({ sel, w, h, clear }) => {
    const b = document.querySelector(sel);
    const maps = [...b.querySelectorAll('.leaflet-container')].map((m) => m.getBoundingClientRect());
    const nearMap = (x, y) => maps.some((r) => x > r.left - clear && x < r.right + clear && y > r.top - clear && y < r.bottom + clear);
    for (let y = Math.round(h * 0.75); y > 120; y -= 20) {
      for (const x of [Math.round(w / 2), 24, w - 24]) {
        const el = document.elementFromPoint(x, y);
        if (el && b.contains(el) && !nearMap(x, y) && !el.closest('a, button, input, select')) return { x, y };
      }
    }
    throw new Error('no free spot to swipe from');
  }, { sel: BODY, w: viewport.width, h: viewport.height, clear: MAP_CLEAR_PX });
}

async function tapCentre(page, selector) {
  const loc = page.locator(selector);
  await loc.waitFor({ state: 'visible', timeout: 5000 });
  const b = await loc.boundingBox();
  await page.touchscreen.tap(Math.round(b.x + b.width / 2), Math.round(b.y + b.height / 2));
}

async function switchTheme(page, phone) {
  const before = await page.evaluate(() => ({ theme: document.documentElement.getAttribute('data-theme'), n: window.__themeRefreshes }));
  if (phone) {
    await tapCentre(page, '[data-bottom-nav-tab="more"]');
    await page.waitForSelector('[data-bottom-nav-sheet]:not([hidden])', { timeout: 5000 });
    await page.waitForTimeout(350); // the sheet's slide-in
    await tapCentre(page, '[data-bottom-nav-dark-toggle]');
    await page.waitForSelector('[data-bottom-nav-sheet]', { state: 'hidden', timeout: 5000 });
  } else {
    await page.click('#darkModeToggle');
  }
  await page.waitForFunction((b) => document.documentElement.getAttribute('data-theme') !== b.theme && window.__themeRefreshes > b.n,
    before, { timeout: 10000 });
  await pageSettled(page);
  return page.evaluate(() => document.documentElement.getAttribute('data-theme'));
}

async function run(viewport, phone, o) {
  o = o || {};
  const ctx = await browser.newContext(phone
    ? { viewport, hasTouch: true, isMobile: true }
    : { viewport });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  try {
    await offerConfigActions(page);
    if (o.claimLine) await accountsOn(page);
    await page.addInitScript(countRefreshes);
    const pk = await openLongNode(page, o.claimLine);
    assert(pk, 'no fixture node with a position has a page long enough to scroll past ' + TARGET_SCROLL + ' px');
    if (o.claimLine) {
      // The jump is the claim line's height: without the line shown, this
      // case could not tell the fix from the bug.
      const h = await page.evaluate(() => {
        const l = document.querySelector('#nodeFullBody .owner-claim-line');
        return l && !l.hidden ? l.getBoundingClientRect().height : 0;
      });
      assert(h > 0, 'no claim line in the header of ' + pk + ', so this case cannot see the bug');
    }
    // The bug needs the config chips to make the action row taller (on a
    // phone they wrap it). If they did not (other font metrics), this
    // suite could not tell the fix from the bug, so it says so.
    const grow = await page.evaluate(() => {
      const row = document.querySelector('#nodeFullBody .node-full-actions');
      const chips = [...row.querySelectorAll('[data-testid="node-terrain-profile"], [data-testid="node-predicted-reach"]')];
      const h = row.offsetHeight;
      chips.forEach((c) => { c.style.display = 'none'; });
      const without = row.offsetHeight;
      chips.forEach((c) => { c.style.display = ''; });
      return h - without;
    });
    if (phone) assert(grow > 0, 'the config chips do not make the phone action row taller here, so this suite cannot see the bug');

    if (phone) {
      const cdp = await ctx.newCDPSession(page);
      for (let i = 0; i < 8 && (await place(page)).scrollTop < TARGET_SCROLL; i++) {
        const at = await freeSpot(page, viewport);
        await touchSwipe(page, cdp, at, 200, { scrollers: [BODY] });
      }
    } else {
      for (let i = 0; i < 16 && (await place(page)).scrollTop < TARGET_SCROLL; i++) {
        const at = await freeSpot(page, viewport);
        await page.mouse.move(at.x, at.y);
        await page.mouse.wheel(0, 100);
        await page.waitForTimeout(120);
      }
    }
    await pageSettled(page);
    const start = await place(page);
    assert(start.scrollTop >= TARGET_SCROLL, `scrolled only to ${start.scrollTop}`);
    assert(start.top != null, 'nothing of the node page at the middle of the screen');

    for (const want of ['dark', 'light']) {
      const theme = await switchTheme(page, phone);
      assert(theme === want, `theme ${theme}, expected ${want}`);
      const now = await place(page);
      assert(Math.abs(now.scrollTop - start.scrollTop) <= 1,
        `→ ${want}: scrollTop ${start.scrollTop} → ${now.scrollTop} (page moved under the reader)`);
      assert(now.text === start.text && Math.abs(now.top - start.top) <= 1,
        `→ ${want}: the line at mid-screen moved: "${start.text}" at ${start.top} → "${now.text}" at ${now.top}`);
    }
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
  console.log(`\n=== Phone polish D1: theme switch keeps the node page's place, against ${BASE} ===`);

  await test('375x560 touch: More → theme toggle (light → dark → light) keeps scrollTop and the line at mid-screen', () => run({ width: 375, height: 560 }, true));
  await test('1280x800 desktop guard: the top-nav toggle keeps the place too', () => run({ width: 1280, height: 800 }, false));
  await test('#1396 375x560 touch, owner accounts on: the header\'s claim line does not move the page on the re-render', () => run({ width: 375, height: 560 }, true, { claimLine: true }));

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
