#!/usr/bin/env node
/* #1038 M2 — E2E: the Analytics Growth tab (public/analytics-growth.js).
 *
 * GET /api/analytics/growth is answered by hand-made fixtures (page.route):
 * LONG, 95 snapshotted days ending yesterday (UTC) with one day missing,
 * foreign counts on every role and 10 months of first-heard counts; SHORT,
 * 5 days (a fresh install, as staging has) and one month. The rest of the
 * app runs on the real server at BASE_URL.
 *
 * Covered:
 *   1. 1280x800 light and dark, cold start on Home, clicks on Analytics and
 *      Growth: exactly one growth request, every role line and no foreign
 *      line by default, the monthly bars, both notes and "first heard by
 *      MeshView"; switching range, role and foreign makes no request and no
 *      api() call, writes the hash and redraws (foreign lines dashed); no sideways scroll; axe
 *      with the CI ruleset;
 *   2. 375x560 touch light and dark, cold start on Home with real taps
 *      (More → Analytics → Growth → 1 year → Include foreign nodes → a role):
 *      one request, every tap target in the tab at least 44 px, no sideways
 *      scroll, a tap on the chart moving the readout; axe;
 *   3. deep links: every key restored from a cold start and after a reload,
 *      a crafted value dropped, the time-window select keeping Growth's
 *      range (a key RF Health shares), another tab clearing Growth's keys
 *      and RF Health not opening on Growth's range; a re-click of the shown
 *      tab (RF Health, Growth) keeping its keys, a shared one included;
 *   4. the short history: "History starts <date>" (the fixture's first day), only its 5 days drawn
 *      (no padded zeros), each of them labelled on the day axis, one month of bars;
 *   4b. 12 days (#1351 N2): at 1280x800 every day labelled, at 375x560 an
 *      even step that ends on the newest day; no two labels overlap and
 *      none leaves the chart, on the real glyph boxes;
 *   5. perf: render() for 90 days x 5 roles with foreign shown, timed in
 *      the page (median of 15), printed for the PR.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-1038-growth-tab-e2e.js
 * Screenshots go to $SHOT_DIR when set.
 */
'use strict';
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');
const { openFromNav } = require('./tests/e2e-nav');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const SHOT_DIR = process.env.SHOT_DIR || '';
const DAY = 86400000;
const ROLES = ['repeater', 'companion', 'room', 'sensor', 'observer'];
const key = (ms) => new Date(ms).toISOString().slice(0, 10);
const yesterday = Math.floor(Date.now() / DAY) * DAY - DAY;

function makeDays(n, skipIdx) {
  const out = [];
  for (let i = 0; i < n; i++) {
    if (i === skipIdx) continue;
    out.push({ day: key(yesterday - (n - 1 - i) * DAY), backfilled: i < 3, roles: ROLES.map((r, j) => ({
      role: r, active: 40 + j * 25 + i + (i % 7), activeForeign: 3 + j + (i % 5), newHeard: i % 3, newHeardForeign: i % 2,
    })) });
  }
  return out;
}
function makeMonths(n) {
  const out = [];
  const d = new Date(yesterday);
  for (let i = n - 1; i >= 0; i--) {
    const m = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1)).toISOString().slice(0, 7);
    out.push({ month: m, roles: ['repeater', 'companion', 'room', 'sensor'].map((r, j) => ({ role: r, domestic: 20 + i * 3 + j * 4, foreign: 2 + j })) });
  }
  return out;
}
function growth(days, months) {
  return { scope: 'all', from: key(yesterday - 730 * DAY), to: key(yesterday), available: true, lastSnapshot: days.length ? days[days.length - 1].day : undefined,
    days, firstHeardByMonth: months };
}
const LONG = growth(makeDays(95, 50), makeMonths(10));
const SHORT = growth(makeDays(5), makeMonths(1));
const TWELVE = growth(makeDays(12), makeMonths(1));

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + '\n     ' + String(e && e.stack || e).split('\n').slice(0, 30).join('\n     ')); }
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  console.log('#1038 M2 growth tab E2E against ' + BASE);

  async function newCtx(o) {
    const touch = !!o.touch;
    const ctx = await browser.newContext({ viewport: o.viewport, hasTouch: touch, isMobile: touch, serviceWorkers: 'block' });
    await ctx.addInitScript((theme) => {
      try {
        if (!sessionStorage.getItem('e2e-init')) {
          sessionStorage.setItem('e2e-init', '1');
          localStorage.setItem('meshcore-theme', theme);
          localStorage.setItem('meshcore-user-level', 'experienced');
          ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
        }
      } catch (_) {}
      const apply = () => document.documentElement && document.documentElement.setAttribute('data-theme', theme);
      apply();
      document.addEventListener('DOMContentLoaded', apply);
    }, o.theme || 'light');
    const page = await ctx.newPage();
    const errors = [], requests = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|tile/i.test(m.text())) errors.push(m.text()); });
    let answer = o.answer || LONG;
    // The charts' request only: #1038 M3's areas request (/growth/areas) is
    // test-1038-growth-area-e2e.js's and goes to the server.
    await page.route((u) => u.pathname === '/api/analytics/growth', (route) => {
      requests.push(new URL(route.request().url()).search);
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(answer) });
    });
    return { ctx, page, errors, requests, setAnswer: (a) => { answer = a; } };
  }
  const drawn = (page) => page.waitForFunction(() => {
    const w = document.querySelector('.growth-an');
    return w && !w.hasAttribute('aria-busy') && document.querySelector('.growth-an-svg-months');
  }, null, { timeout: 20000 });
  const sideways = (page) => page.evaluate(() => document.scrollingElement.scrollWidth - window.innerWidth);
  const params = (page) => page.evaluate(() => Object.fromEntries(new URLSearchParams(location.hash.split('?')[1] || '')));
  const count = (page, sel) => page.$$eval(sel, (els) => els.length);
  const pressed = (page, sel) => page.$eval(sel, (e) => e.getAttribute('aria-pressed'));
  async function shot(page, name) {
    if (!SHOT_DIR) return;
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    await page.screenshot({ path: path.join(SHOT_DIR, name + '.png'), fullPage: true });
  }
  async function axe(page, mobile) {
    const { AxeBuilder } = require('@axe-core/playwright');
    const { RULES_DESKTOP, RULES_MOBILE } = require('./test-a11y-axe-1668.js');
    const r = await new AxeBuilder({ page }).include('.growth-an').withRules(mobile ? RULES_MOBILE : RULES_DESKTOP).analyze();
    assert.deepStrictEqual(r.violations.map((v) => v.id + ': ' + v.nodes.map((n) => n.target.join(' ')).join(', ')), []);
  }

  await step('Desktop keyboard visits every marker and article in both directions', async () => {
    const { ctx, page } = await newCtx({ viewport: { width: 1280, height: 800 } });
    try {
      const first = key(yesterday - 70 * DAY), last = key(yesterday - 10 * DAY);
      const events = [[first, 'A'], [first, 'B'], [last, 'C'], [last, 'D']].map(([date, label]) => ({
        date, label, url: 'https://example.org/' + label,
      }));
      await page.route('**/api/config/client', async route => {
        const cfg = await (await route.fetch()).json();
        cfg.growth = { events };
        await route.fulfill({ json: cfg });
      });
      await page.goto(BASE + '/#/analytics?tab=growth', {waitUntil:'domcontentloaded'});
      await drawn(page);
      const box = page.locator('.growth-an-chart').first();
      const markers = box.locator('.growth-an-event-button');
      await markers.first().waitFor();
      assert.strictEqual(await markers.count(), 2);
      const targets = [markers.first(), box.locator('a').nth(0), box.locator('a').nth(1),
        markers.last(), box.locator('a').nth(2), box.locator('a').nth(3)];
      async function expectFocus(target) {
        assert.ok(await target.evaluate(node => node === document.activeElement), 'focus on ' + await target.evaluate(node => node.getAttribute('aria-label') || node.textContent));
        assert.ok(await target.isVisible());
        const rect = await target.boundingBox();
        assert.ok(rect && rect.width > 1 && rect.height > 1, 'focus target visible at full size');
      }
      await markers.first().focus();
      for (const target of targets.slice(1)) {
        await page.keyboard.press('Tab');
        await expectFocus(target);
      }
      await page.keyboard.press('Tab'); // leave the chart; re-enter in reverse
      for (const target of targets.slice().reverse()) {
        await page.keyboard.press('Shift+Tab');
        await expectFocus(target);
      }
      await page.keyboard.press('Tab');
      await ctx.route('https://example.org/**', route => route.fulfill({body:'Article fixture'}));
      const popup = page.waitForEvent('popup');
      await page.keyboard.press('Enter');
      const opened = await popup;
      await opened.waitForURL(events[0].url);
      assert.strictEqual(opened.url(), events[0].url);
      await opened.close();
    } finally { await ctx.close(); }
  });

  for (const touch of [false, true]) {
    await step('Media milestone markers, article links and calendar positions on ' + (touch ? 'phone' : 'desktop'), async () => {
      const viewport = touch ? { width: 375, height: 560 } : { width: 1280, height: 800 };
      const { ctx, page } = await newCtx({ viewport, touch });
      try {
        const date = key(yesterday - 44 * DAY);
        await page.route('**/api/config/client', async route => {
          const response = await route.fetch();
          const cfg = await response.json();
          cfg.growth = { events: [{ date, label: '<Article>', url: 'https://example.org/article' }] };
          await route.fulfill({ json: cfg });
        });
        await page.goto(BASE + '/#/analytics?tab=growth', {waitUntil:'domcontentloaded'});
        await drawn(page);
        const box = page.locator('.growth-an-chart').first();
        const button = box.getByRole('button', {name: /<Article>/});
        const link = box.getByRole('link', {name: '<Article>'});
        if (touch) {
          await link.waitFor({state:'visible'});
          await button.tap();
          assert.ok((await button.boundingBox()).width >= 44);
        } else {
          await button.waitFor();
          assert.ok(!await link.isVisible());
          await button.hover();
          await link.waitFor({state:'visible'});
          await button.focus();
        }
        assert.strictEqual(await link.getAttribute('href'), 'https://example.org/article');
        assert.strictEqual(await link.getAttribute('target'), '_blank');
        assert.ok(await sideways(page) <= 1);
        await shot(page, 'milestones-' + (touch ? 'phone' : 'desktop'));
      } finally { await ctx.close(); }
    });
  }

  // ── 1. desktop ──
  for (const theme of ['light', 'dark']) {
    await step('1280x800 ' + theme + ': cold start, clicks, one request, switching makes none', async () => {
      const { ctx, page, errors, requests } = await newCtx({ viewport: { width: 1280, height: 800 }, theme });
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      await openFromNav(page, 'analytics');
      await page.waitForSelector('.tab-btn[data-tab="growth"]', { timeout: 15000 });
      // Count the tab's api() calls too: api() caches for 5 min, so a
      // switch that refetched would make no second network request.
      await page.evaluate(() => {
        const orig = window.api;
        window.__growthCalls = 0;
        window.api = function (p) { if (/^\/analytics\/growth\?/.test(String(p))) window.__growthCalls++; return orig.apply(this, arguments); };
      });
      await page.click('.tab-btn[data-tab="growth"]');
      await drawn(page);
      assert.strictEqual(requests.length, 1, 'requests: ' + requests.join(' '));
      assert.ok(/^\?from=\d{4}-\d{2}-\d{2}&to=\d{4}-\d{2}-\d{2}$/.test(requests[0]), requests[0]);
      assert.strictEqual(await count(page, '.growth-an-line'), 5);
      assert.strictEqual(await count(page, '.growth-an-line-foreign'), 0);
      assert.ok(await count(page, '.growth-an-bar') > 0);
      const text = await page.textContent('.growth-an');
      ['Active nodes per day', 'New nodes per month', 'first heard by MeshView', 'More observers also mean more nodes heard',
        'Companions are only heard near an observer', '1 day without a snapshot'].forEach((t) => assert.ok(text.includes(t), 'missing: ' + t));
      assert.ok(!/History starts/.test(text), 'a 95-day history is not short for 90 days');
      // The line colour is the role token, the foreign line the same token dashed.
      const strokes = await page.evaluate(() => {
        const cs = getComputedStyle(document.documentElement);
        const line = getComputedStyle(document.querySelector('.growth-an-line--companion'));
        return [line.stroke, cs.getPropertyValue('--role-companion').trim()];
      });
      const hex = strokes[1].replace('#', '');
      assert.strictEqual(strokes[0], 'rgb(' + [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ') + ')');
      assert.ok(await sideways(page) <= 0, 'sideways scroll');
      await shot(page, 'desktop-' + theme + '-default');

      await page.click('.growth-an-range-btn[data-range="1y"]');
      assert.strictEqual((await params(page)).range, '1y');
      assert.strictEqual(await pressed(page, '.growth-an-range-btn[data-range="1y"]'), 'true');
      await page.click('.growth-an-foreign');
      assert.strictEqual((await params(page)).foreign, '1');
      assert.strictEqual(await count(page, '.growth-an-line-foreign'), 5);
      const dash = await page.$eval('.growth-an-line-foreign', (e) => getComputedStyle(e).strokeDasharray);
      assert.ok(dash && dash !== 'none', 'foreign line not dashed');
      assert.ok(await count(page, '.growth-an-bar-foreign') > 0);
      await page.click('.growth-an-role-btn[data-role="observer"]');
      assert.strictEqual((await params(page)).role, 'repeater,companion,room,sensor');
      assert.strictEqual(await count(page, '.growth-an-line'), 8);
      await page.click('.growth-an-range-btn[data-range="30d"]');
      assert.ok(/History starts|days\)/.test(await page.textContent('.growth-an-days-sec .growth-an-history')));
      await shot(page, 'desktop-' + theme + '-switched');
      await page.evaluate(() => new Promise((r) => setTimeout(r, 100)));
      assert.strictEqual(requests.length, 1, 'a switch made a request: ' + requests.join(' '));
      assert.strictEqual(await page.evaluate(() => window.__growthCalls), 1, 'a switch called api()');
      await axe(page, false);
      assert.deepStrictEqual(errors, []);
      await ctx.close();
    });
  }

  // ── 2. phone ──
  for (const theme of ['light', 'dark']) {
    await step('375x560 touch ' + theme + ': cold start, real taps, 44 px targets, no sideways scroll', async () => {
      const { ctx, page, errors, requests } = await newCtx({ viewport: { width: 375, height: 560 }, touch: true, theme });
      const tap = (sel, minH) => tapWhenSettled(page, sel, { minHeight: minH });
      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-bottom-nav-tab="more"]', { timeout: 15000 });
      await tap('[data-bottom-nav-tab="more"]');
      await tap('[data-bottom-nav-more-route="analytics"]');
      await page.waitForSelector('.tab-btn[data-tab="growth"]', { timeout: 15000 });
      await tap('.tab-btn[data-tab="growth"]', 24);
      await drawn(page);
      assert.strictEqual(requests.length, 1);
      assert.ok(await sideways(page) <= 0, 'sideways scroll');
      const small = await page.$$eval('.growth-an button', (els) => els.filter((e) => e.getClientRects().length)
        .map((e) => [e.className, Math.round(e.getBoundingClientRect().height), Math.round(e.getBoundingClientRect().width)]).filter(([, hh, ww]) => hh < 44 || ww < 44));
      assert.deepStrictEqual(small, []);
      // The chart is drawn at the phone's width: its viewBox is its own size.
      const vb = await page.$eval('.growth-an-svg-days', (s) => [s.viewBox.baseVal.width, Math.round(s.getBoundingClientRect().width)]);
      assert.ok(Math.abs(vb[0] - vb[1]) <= 1, 'stretched chart ' + vb);
      await shot(page, 'phone-' + theme + '-default');
      await tap('.growth-an-range-btn[data-range="1y"]');
      await tap('.growth-an-foreign');
      await tap('.growth-an-role-btn[data-role="sensor"]');
      assert.deepStrictEqual(await params(page), { tab: 'growth', role: 'repeater,companion,room,observer', range: '1y', foreign: '1' });
      assert.strictEqual(await count(page, '.growth-an-line-foreign'), 4);
      // A tap on the left of the daily chart moves the readout to the first day.
      const before = await page.textContent('.growth-an-days-sec .growth-an-readout');
      await page.$eval('.growth-an-svg-days', (s) => s.scrollIntoView({ block: 'center' }));
      // Tap only once the chart's box has held still between two frames.
      const box = await page.evaluate(() => new Promise((resolve) => {
        let prev = null;
        const tick = () => {
          const r = document.querySelector('.growth-an-svg-days').getBoundingClientRect();
          if (prev && prev.top === r.top && prev.left === r.left) return resolve({ x: r.left, y: r.top, h: r.height });
          prev = r; requestAnimationFrame(tick);
        };
        tick();
      }));
      await page.touchscreen.tap(box.x + 42, box.y + box.h / 2);
      const after = await page.textContent('.growth-an-days-sec .growth-an-readout');
      assert.notStrictEqual(after, before, 'the tap did not move the readout');
      assert.ok(/: \d+ repeaters/.test(after) || /no snapshot/.test(after), after);
      assert.ok(await sideways(page) <= 0, 'sideways scroll after switching');
      await shot(page, 'phone-' + theme + '-switched');
      assert.strictEqual(requests.length, 1, 'a switch made a request');
      await axe(page, true);
      assert.deepStrictEqual(errors, []);
      await ctx.close();
    });
  }

  // ── 3. deep links ──
  await step('deep links: cold start and reload restore every key; a crafted value is dropped', async () => {
    const { ctx, page, errors, requests } = await newCtx({ viewport: { width: 1280, height: 800 } });
    await page.goto(BASE + '/#/analytics?tab=growth&role=companion,repeater,bogus&range=30d&foreign=1&scope=nope', { waitUntil: 'domcontentloaded' });
    await drawn(page);
    const want = { tab: 'growth', role: 'repeater,companion', range: '30d', foreign: '1' };
    assert.deepStrictEqual(await params(page), want);
    assert.strictEqual(await pressed(page, '.growth-an-range-btn[data-range="30d"]'), 'true');
    assert.strictEqual(await pressed(page, '.growth-an-role-btn[data-role="room"]'), 'false');
    assert.strictEqual(await pressed(page, '.growth-an-foreign'), 'true');
    assert.strictEqual(await count(page, '.growth-an-line'), 4);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await drawn(page);
    assert.deepStrictEqual(await params(page), want);
    assert.strictEqual(await count(page, '.growth-an-line'), 4);
    // The time-window select keeps Growth's range (a key RF Health shares).
    await page.selectOption('#analyticsTimeWindow', '7d');
    const p = await params(page);
    assert.strictEqual(p.range, '30d');
    assert.strictEqual(p.role, 'repeater,companion');
    // Another tab clears Growth's keys, a key it shares included: RF Health
    // opens on its own default range, not Growth's 30d.
    await page.click('.tab-btn[data-tab="roles"]');
    const q = await params(page);
    ['role', 'range', 'foreign'].forEach((k) => assert.strictEqual(q[k], undefined, k + ' survived a tab switch'));
    await page.click('.tab-btn[data-tab="growth"]');
    await drawn(page);
    await page.click('.growth-an-range-btn[data-range="30d"]');
    await page.click('.tab-btn[data-tab="rf-health"]');
    await page.waitForFunction(() => /[?&]tab=rf-health/.test(location.hash));
    assert.notStrictEqual((await params(page)).range, '30d', 'Growth\'s range leaked into RF Health');
    // A scope deep link is one request with the scope, and says so.
    await page.goto(BASE + '/#/analytics?tab=growth&scope=area:0101', { waitUntil: 'domcontentloaded' });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await drawn(page);
    assert.ok(/scope=area%3A0101$/.test(requests[requests.length - 1]), requests[requests.length - 1]);
    // #1038 M3 (#1351 F4): the scope row names the kommune, not its code.
    await page.waitForFunction(() => document.querySelector('.growth-an-scope-text').textContent === 'Scope: København (kommune)');
    await page.click('.growth-an-scope-clear');
    await drawn(page);
    assert.ok(!/scope=/.test(requests[requests.length - 1]));
    assert.strictEqual((await params(page)).scope, undefined);
    assert.deepStrictEqual(errors, []);
    await ctx.close();
  });

  // Clicking the tab that is already shown is no switch: its keys stay, a
  // key it shares with another tab included (#1351 F1).
  await step('re-clicking the shown tab keeps its keys, a shared one included', async () => {
    const { ctx, page, errors } = await newCtx({ viewport: { width: 1280, height: 800 } });
    await page.goto(BASE + '/#/analytics?tab=rf-health&range=7d', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.tab-btn[data-tab="rf-health"].active', { timeout: 15000 });
    await page.click('.tab-btn[data-tab="rf-health"]');
    assert.strictEqual((await params(page)).range, '7d', 'RF Health lost its range');
    await page.goto(BASE + '/#/analytics?tab=growth&role=repeater,room&range=1y&foreign=1', { waitUntil: 'domcontentloaded' });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await drawn(page);
    await page.click('.tab-btn[data-tab="growth"]');
    await drawn(page);
    assert.deepStrictEqual(await params(page), { tab: 'growth', role: 'repeater,room', range: '1y', foreign: '1' });
    assert.strictEqual(await pressed(page, '.growth-an-range-btn[data-range="1y"]'), 'true');
    assert.deepStrictEqual(errors, []);
    await ctx.close();
  });

  // ── 4. short history ──
  for (const vp of [{ label: '1280x800', viewport: { width: 1280, height: 800 } }, { label: '375x560', viewport: { width: 375, height: 560 }, touch: true }]) {
    await step('short history (5 days) ' + vp.label + ': "History starts", only its days, no padded zeros', async () => {
      const { ctx, page, errors } = await newCtx(Object.assign({ answer: SHORT, theme: 'dark' }, vp));
      await page.goto(BASE + '/#/analytics?tab=growth&range=1y', { waitUntil: 'domcontentloaded' });
      await drawn(page);
      const hist = await page.textContent('.growth-an-days-sec .growth-an-history');
      const first = new Date(SHORT.days[0].day + 'T00:00:00Z'); // the fixture's own first day
      const firstText = first.getUTCDate() + ' ' + ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][first.getUTCMonth()] + ' ' + first.getUTCFullYear();
      assert.ok(hist.startsWith('History starts ' + firstText + ': 5 days so far'), hist);
      // Each line has exactly 5 points: one move and four line-tos.
      const pts = await page.$$eval('.growth-an-line', (els) => els.map((e) => (e.getAttribute('d').match(/[ML]/g) || []).length));
      assert.deepStrictEqual(pts, [5, 5, 5, 5, 5]);
      assert.strictEqual(await count(page, '.growth-an-bar'), 4);
      // Every one of the 5 days is labelled on the day axis, and the
      // labels do not overlap (#1351 F5).
      // The y-axis ticks share the class; the day labels are the last five
      // ("11 Dec", "12", …; the month again on a 1st).
      const ticks = await page.$$eval('.growth-an-svg-days .growth-an-tick', (els) => els.slice(-5)
        .map((e) => { const b = e.getBoundingClientRect(); return { t: e.textContent, l: b.left, r: b.right }; }));
      const mon = (d) => +d.slice(8, 10) + ' ' + ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][+d.slice(5, 7) - 1];
      assert.deepStrictEqual(ticks.map((t) => t.t), SHORT.days.map((d, i) => i === 0 || d.day.endsWith('-01') ? mon(d.day) : String(+d.day.slice(8, 10))));
      for (let i = 1; i < ticks.length; i++) assert.ok(ticks[i].l >= ticks[i - 1].r, 'labels overlap: ' + JSON.stringify(ticks));
      assert.ok((await page.textContent('.growth-an-months-sec .growth-an-history')).startsWith('First-heard counts start '));
      assert.ok(await sideways(page) <= 0);
      await shot(page, 'short-' + vp.label);
      assert.deepStrictEqual(errors, []);
      await ctx.close();
    });
  }

  // 12 days (review #1351 N2): every day where the labels fit, else an even
  // step back from the newest day; measured on the real glyphs.
  for (const vp of [{ label: '1280x800', viewport: { width: 1280, height: 800 }, every: true }, { label: '375x560', viewport: { width: 375, height: 560 }, touch: true }]) {
    await step('12-day history ' + vp.label + ': day labels evenly stepped, the newest labelled, no overlap', async () => {
      const { ctx, page, errors } = await newCtx(Object.assign({ answer: TWELVE }, vp));
      await page.goto(BASE + '/#/analytics?tab=growth&range=30d', { waitUntil: 'domcontentloaded' });
      await drawn(page);
      // The day labels are the ticks on the bottom row; the y labels end at the plot's left.
      const ticks = await page.$$eval('.growth-an-svg-days .growth-an-tick', (els) => {
        const svg = document.querySelector('.growth-an-svg-days').getBoundingClientRect();
        const rows = els.map((e) => ({ e, b: e.getBoundingClientRect() }));
        const bottom = Math.max(...rows.map((r) => r.b.bottom));
        return rows.filter((r) => r.b.bottom === bottom).map((r) => ({ t: r.e.textContent, x: +r.e.getAttribute('x'), l: r.b.left - svg.left, r: r.b.right - svg.left, w: svg.width }));
      });
      const last = TWELVE.days[TWELVE.days.length - 1].day;
      assert.ok(new RegExp('^' + +last.slice(8, 10) + '( [A-Z][a-z]{2})?$').test(ticks[ticks.length - 1].t), 'newest day ' + last + ' unlabelled: ' + JSON.stringify(ticks.map((t) => t.t)));
      if (vp.every) assert.strictEqual(ticks.length, 12, 'every day at 1280: ' + JSON.stringify(ticks.map((t) => t.t)));
      else assert.ok(ticks.length >= 2 && ticks.length < 12, JSON.stringify(ticks.map((t) => t.t)));
      const steps = new Set(ticks.slice(1).map((t, k) => Math.round(t.x - ticks[k].x)));
      assert.ok(steps.size === 1 || Math.max(...steps) - Math.min(...steps) <= 1, 'uneven steps: ' + [...steps]);
      for (let i = 1; i < ticks.length; i++) assert.ok(ticks[i].l >= ticks[i - 1].r, 'labels overlap: ' + JSON.stringify(ticks));
      assert.ok(ticks[0].l >= 0 && ticks[ticks.length - 1].r <= ticks[0].w, 'a label past the chart: ' + JSON.stringify(ticks));
      await shot(page, 'twelve-' + vp.label);
      assert.deepStrictEqual(errors, []);
      await ctx.close();
    });
  }

  // ── 5. perf ──
  await step('perf: render() of 90 days x 5 roles, foreign shown (median of 15)', async () => {
    const { ctx, page } = await newCtx({ viewport: { width: 1280, height: 800 } });
    await page.goto(BASE + '/#/analytics?tab=growth', { waitUntil: 'domcontentloaded' });
    await drawn(page);
    const data = growth(makeDays(90), makeMonths(24));
    const ms = await page.evaluate(async (d) => {
      const host = document.createElement('div');
      host.style.width = '1200px';
      document.body.appendChild(host);
      const times = [];
      for (let i = 0; i < 15; i++) {
        const t0 = performance.now();
        await window.AnalyticsGrowth.render(host, () => Promise.resolve(d), () => true, {
          getHash: () => '#/analytics?tab=growth&foreign=1&range=all', setHash: () => {}, urlState: { updateHashParams: (u, h) => h }, win: {} });
        host.getBoundingClientRect(); // force layout
        times.push(performance.now() - t0);
      }
      const paths = host.querySelectorAll('.growth-an-line').length;
      host.remove();
      times.sort((a, b) => a - b);
      return { median: times[7], max: times[14], paths };
    }, data);
    console.log('    render 90 days x 5 roles (+ foreign, 24 months of bars): median ' + ms.median.toFixed(1) + ' ms, max ' + ms.max.toFixed(1) + ' ms, ' + ms.paths + ' lines');
    assert.strictEqual(ms.paths, 10);
    assert.ok(ms.median < 50, 'render too slow: ' + ms.median);
    await ctx.close();
  });

  await browser.close();
  console.log('\n#1038 M2 growth tab E2E: ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
