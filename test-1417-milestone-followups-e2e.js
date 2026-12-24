#!/usr/bin/env node
/* #1417 — E2E: growth milestones, follow-ups to #1403's review.
 *
 * Point 1, the map time machine: at 1280x800 (mouse) and 375x560 (touch,
 * real tap on Play), Day speed plays across a milestone. Every header text
 * is logged with its time: the milestone stays in the header for at least
 * HOLD_MS (2 s), which is 14 day steps, the playback never stalls on it,
 * and the header fits the screen while it shows the label. A milestone in
 * the last days stays as long, also after play has stopped at the end.
 *
 * Point 6, the Growth tab: at 1280x800 and 375x560 (touch), on the daily
 * chart and the monthly chart, the point just inside the plot's top edge at
 * a milestone's date is the chart itself, not its 44 px marker; a real tap
 * (click on desktop) there moves the readout to that day or month. The
 * marker keeps its 44x44 px target, ends above the plot, and a tap on it
 * still selects its milestone. No sideways scroll.
 *
 * /api/nodes/timeline, /api/analytics/growth and growth.events in
 * /api/config/client are answered in the browser; the rest of the app runs
 * on the real server at BASE_URL.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-1417-milestone-followups-e2e.js
 * Screenshots go to $SHOT_DIR when set.
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const SHOT_DIR = process.env.SHOT_DIR || '';
const DAY = 86400000;
const HOLD_MS = 2000;
const PLAY_DAY_MS = 150;
const PAD_TOP = 10; // analytics-growth.js PAD.t: the SVG's padding above the plot

// The time machine's history: a few nodes from June to today (2026-12-15),
// in the columnar shape of cmd/server/node_timeline.go.
const dayNo = (s) => Math.floor(Date.parse(s + 'T00:00:00Z') / DAY);
const HISTORY = (() => {
  const rows = [
    ['aaaaaaaa', 'Repeater A', 'repeater', 37.45, -122.30, '2026-06-10', '2026-12-15'],
    ['bbbbbbbb', 'Repeater B', 'repeater', 37.60, -122.10, '2026-09-02', '2026-12-14'],
    ['cccccccc', 'Companion C', 'companion', 37.30, -121.90, '2026-09-20', '2026-12-15'],
  ];
  const c = { k: [], n: [], r: [], la: [], lo: [], f: [], l: [], x: [] };
  rows.forEach((r) => {
    c.k.push(r[0]); c.n.push(r[1]); c.r.push(r[2]); c.la.push(r[3]); c.lo.push(r[4]);
    c.f.push(dayNo(r[5])); c.l.push(dayNo(r[6])); c.x.push(0);
  });
  return Object.assign({ today: dayNo('2026-12-15'), generatedAt: '2026-12-15T12:00:00Z' }, c);
})();
const TM_EVENT = { date: '2026-09-15', label: '<Press coverage>' };
const TM_LABEL = TM_EVENT.label;

// The Growth tab's answer: 95 days ending yesterday (UTC), 10 months.
const key = (ms) => new Date(ms).toISOString().slice(0, 10);
const yesterday = Math.floor(Date.now() / DAY) * DAY - DAY;
const ROLES = ['repeater', 'companion', 'room', 'sensor', 'observer'];
const GROWTH = {
  scope: 'all', from: key(yesterday - 730 * DAY), to: key(yesterday), available: true, lastSnapshot: key(yesterday),
  days: Array.from({ length: 95 }, (_, i) => ({ day: key(yesterday - (94 - i) * DAY), backfilled: false,
    roles: ROLES.map((r, j) => ({ role: r, active: 60 + j * 20 + i, activeForeign: 2, newHeard: i % 3, newHeardForeign: 0 })) })),
  firstHeardByMonth: Array.from({ length: 10 }, (_, i) => {
    const d = new Date(yesterday);
    const month = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 9 + i, 1)).toISOString().slice(0, 7);
    return { month, roles: ['repeater', 'companion', 'room', 'sensor'].map((r, j) => ({ role: r, domestic: 20 + i * 3 + j * 4, foreign: 1 })) };
  }),
};
const GROWTH_EVENT = { date: key(yesterday - 44 * DAY), label: '<Article>', url: 'https://example.org/article' };

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + '\n     ' + String(e && e.stack || e).split('\n').slice(0, 20).join('\n     ')); }
}

async function newPage(browser, viewport, touch, events) {
  const ctx = await browser.newContext({ viewport, isMobile: touch, hasTouch: touch, deviceScaleFactor: 1, serviceWorkers: 'block' });
  await ctx.addInitScript(() => {
    try {
      localStorage.setItem('meshcore-user-level', 'experienced');
      ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
    } catch (_) {}
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.route('**/api/config/client', async (route) => {
    const cfg = await (await route.fetch()).json();
    cfg.growth = { events };
    await route.fulfill({ json: cfg });
  });
  await page.route('**/api/nodes/timeline', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(HISTORY) }));
  await page.route((u) => u.pathname === '/api/analytics/growth', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(GROWTH) }));
  return { ctx, page, errors };
}
async function shot(page, name) {
  if (!SHOT_DIR) return;
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOT_DIR, name + '.png') });
}

async function timeMachine(browser, viewport, touch) {
  const label = viewport.width + 'x' + viewport.height;
  await step(label + ': playing by day, the milestone stays in the header for 2 s; play keeps its pace', async () => {
    const { ctx, page, errors } = await newPage(browser, viewport, touch, [TM_EVENT]);
    try {
      await page.goto(BASE + '/#/map?time=2026-09-10', { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => {
        const d = document.querySelector('[data-testid="tm-date"]');
        return d && d.textContent === '10 Sep 2026' && typeof window.MC_GROWTH_EVENTS !== 'undefined';
      }, null, { timeout: 20000 });
      await page.evaluate(() => {
        const el = document.querySelector('[data-testid="tm-date"]');
        window.__tmLog = [];
        new MutationObserver(() => {
          const r = el.getBoundingClientRect();
          const fits = r.left >= 0 && r.right <= window.innerWidth + 0.5 && r.bottom <= window.innerHeight && el.scrollWidth <= el.clientWidth + 1;
          window.__tmLog.push({ t: performance.now(), text: el.textContent, fits });
        }).observe(el, { childList: true, characterData: true, subtree: true });
      });
      if (touch) await tapWhenSettled(page, '[data-testid="tm-play"]');
      else await page.click('[data-testid="tm-play"]');
      await page.waitForFunction(() => (window.__tmLog || []).some((e) => e.text.startsWith('6 Oct 2026')), null, { timeout: 20000 });
      if (touch) await tapWhenSettled(page, '[data-testid="tm-play"]');
      else await page.click('[data-testid="tm-play"]');
      const log = await page.evaluate(() => window.__tmLog);
      const shown = log.map((e, i) => ({ ...e, i })).filter((e) => e.text.endsWith(' · ' + TM_LABEL));
      assert.ok(shown.length, 'the milestone never showed: ' + log.slice(0, 10).map((e) => e.text).join(' | '));
      assert.strictEqual(shown[0].text, '15 Sep 2026 · ' + TM_LABEL, 'first shown on its date');
      const after = log[shown[shown.length - 1].i + 1];
      assert.ok(after && !after.text.includes(TM_LABEL), 'still shown at the end of the log');
      const ms = after.t - shown[0].t;
      const days = new Set(shown.map((e) => e.text.split(' · ')[0])).size;
      assert.strictEqual(days, Math.ceil(HOLD_MS / PLAY_DAY_MS), days + ' day steps with the label');
      assert.ok(ms >= HOLD_MS, 'shown for ' + Math.round(ms) + ' ms');
      assert.ok(shown.every((e) => e.fits), 'the header does not fit while the label shows: ' + JSON.stringify(shown.find((e) => !e.fits)));
      const gaps = log.slice(1).map((e, i) => e.t - log[i].t);
      assert.ok(Math.max(...gaps) < 1000, 'playback stalled ' + Math.round(Math.max(...gaps)) + ' ms');
      console.log('     ' + label + ': label shown ' + Math.round(ms) + ' ms over ' + days + ' steps; longest step ' + Math.round(Math.max(...gaps)) + ' ms');
      assert.deepStrictEqual(errors, []);
    } finally { await ctx.close(); }
  });
}
async function endOfHistory(browser, viewport, touch) {
  const label = viewport.width + 'x' + viewport.height;
  await step(label + ': a milestone a week before today stays for 2 s after play has stopped at the end', async () => {
    const late = { date: '2026-12-08', label: '<Newest story>' };
    const { ctx, page, errors } = await newPage(browser, viewport, touch, [late]);
    try {
      await page.goto(BASE + '/#/map?time=2026-12-05', { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => {
        const d = document.querySelector('[data-testid="tm-date"]');
        return d && d.textContent === '5 Dec 2026' && typeof window.MC_GROWTH_EVENTS !== 'undefined';
      }, null, { timeout: 20000 });
      await page.evaluate(() => {
        const el = document.querySelector('[data-testid="tm-date"]'), play = document.querySelector('[data-testid="tm-play"]');
        window.__tmLog = [];
        new MutationObserver(() => window.__tmLog.push({ t: performance.now(), text: el.textContent }))
          .observe(el, { childList: true, characterData: true, subtree: true });
        new MutationObserver(() => { if (play.getAttribute('aria-pressed') === 'false') window.__tmStop = performance.now(); })
          .observe(play, { attributes: true, attributeFilter: ['aria-pressed'] });
      });
      if (touch) await tapWhenSettled(page, '[data-testid="tm-play"]');
      else await page.click('[data-testid="tm-play"]');
      await page.waitForFunction(() => window.__tmStop && window.__tmLog.some((e) => e.t > window.__tmStop + 500 && e.text === '15 Dec 2026'), null, { timeout: 20000 });
      const { log, stop } = await page.evaluate(() => ({ log: window.__tmLog, stop: window.__tmStop }));
      const last = log[log.length - 1];
      const held = log.filter((e) => e.t < last.t);
      assert.ok(held[held.length - 1].text === '15 Dec 2026 · ' + late.label, 'before it left: ' + held[held.length - 1].text);
      assert.ok(last.t - stop >= HOLD_MS - 20 && last.t - stop < HOLD_MS + 1000, 'left ' + Math.round(last.t - stop) + ' ms after the stop');
      assert.deepStrictEqual(errors, []);
    } finally { await ctx.close(); }
  });
}
async function growthTab(browser, viewport, touch) {
  const label = viewport.width + 'x' + viewport.height;
  await step(label + ': a ' + (touch ? 'tap' : 'click') + ' under a milestone marker picks its day and its month; the 44 px marker still works', async () => {
    const { ctx, page, errors } = await newPage(browser, viewport, touch, [GROWTH_EVENT]);
    try {
      await page.goto(BASE + '/#/analytics?tab=growth', { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => {
        const w = document.querySelector('.growth-an');
        return w && !w.hasAttribute('aria-busy') && document.querySelectorAll('.growth-an-event-button').length === 2;
      }, null, { timeout: 20000 });
      const expected = await page.evaluate((d) => [window.AnalyticsGrowth.fmtDay(d), window.AnalyticsGrowth.fmtMonth(d.slice(0, 7))], GROWTH_EVENT.date);
      for (const i of [0, 1]) {
        const what = i ? 'month chart' : 'day chart';
        // Measured once the chart has held still between two frames (it is
        // scrolled to the middle first, as a finger would).
        const geo = await page.evaluate((i) => new Promise((resolve) => {
          const box = document.querySelectorAll('.growth-an-chart')[i];
          box.scrollIntoView({ block: 'center' });
          let prev = null;
          const tick = () => {
            const s = box.querySelector('svg.growth-an-svg').getBoundingClientRect();
            if (!prev || prev.top !== s.top || prev.left !== s.left) { prev = s; requestAnimationFrame(tick); return; }
            const l = box.querySelector('.growth-an-event-line').getBoundingClientRect();
            const b = box.querySelector('.growth-an-event-button').getBoundingClientRect();
            resolve({ svgTop: s.top, x: l.left + l.width / 2, btn: { w: b.width, h: b.height, bottom: b.bottom, align: getComputedStyle(box.querySelector('.growth-an-event-button')).alignContent } });
          };
          tick();
        }), i);
        assert.ok(geo.btn.w >= 44 && geo.btn.h >= 44, what + ': marker ' + geo.btn.w + 'x' + geo.btn.h);
        assert.strictEqual(geo.btn.align, 'end', what + ': the diamond sits at the bottom of its button, on its line');
        assert.ok(geo.btn.bottom <= geo.svgTop + PAD_TOP + 0.5, what + ': the marker reaches ' + (geo.btn.bottom - geo.svgTop - PAD_TOP) + ' px into the plot');
        const y = geo.svgTop + PAD_TOP + 6;
        const hit = await page.evaluate(([x, y]) => {
          const e = document.elementFromPoint(x, y);
          return e ? (e.closest('svg.growth-an-svg') ? 'svg' : e.className && String(e.className.baseVal != null ? e.className.baseVal : e.className)) : null;
        }, [geo.x, y]);
        assert.strictEqual(hit, 'svg', what + ': the point under the marker is ' + hit);
        const readout = page.locator('.growth-an-readout').nth(i);
        assert.ok(!(await readout.textContent()).startsWith(expected[i] + ':'), what + ': readout already on the date');
        if (touch) await page.touchscreen.tap(geo.x, y); else await page.mouse.click(geo.x, y);
        await page.waitForFunction(([i, want]) => document.querySelectorAll('.growth-an-readout')[i].textContent.startsWith(want), [i, expected[i] + ':'], { timeout: 5000 })
          .catch(async () => { throw new Error(what + ': readout ' + JSON.stringify(await readout.textContent())); });
        await shot(page, '1417-' + (touch ? 'phone' : 'desktop') + '-' + (i ? 'months' : 'days'));
        // The marker itself is still a 44 px target that selects its milestone.
        const marker = page.locator('.growth-an-chart').nth(i).locator('.growth-an-event-button');
        if (touch) await marker.tap(); else await marker.click();
        assert.strictEqual(await page.locator('.growth-an-chart').nth(i).locator('.growth-an-event-selected').count(), 1, what + ': the marker selects its milestone');
      }
      assert.ok(await page.evaluate(() => document.scrollingElement.scrollWidth - window.innerWidth) <= 1, 'sideways scroll');
      assert.deepStrictEqual(errors, []);
    } finally { await ctx.close(); }
  });
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  console.log('#1417 growth milestone follow-ups E2E against ' + BASE);
  try {
    for (const [viewport, touch] of [[{ width: 1280, height: 800 }, false], [{ width: 375, height: 560 }, true]]) {
      await timeMachine(browser, viewport, touch);
      await endOfHistory(browser, viewport, touch);
      await growthTab(browser, viewport, touch);
    }
  } finally { await browser.close(); }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
