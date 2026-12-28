/** #1804 M3: Analytics › Bots, the airtime with all repeats and the share
 * of the senders listed per day. Synthetic answers only (no real names),
 * routed by Playwright, with /api/config/client patched to say the feature
 * is on; external requests are blocked.
 *
 * Covers, with real taps at 1280x800 and 375x560: the airtime tile with
 * repeats; the two share charts (messages, airtime with repeats) drawn
 * with their highest value, their numbers opened as a table by a tap; the
 * Airtime column and a sender's detail with repeats and its own
 * transmissions apart; the help text in the Airtime tab's words; no
 * sideways scroll. An older server (no repeat airtime) at 375x560: the
 * message share chart only, one transmission each, said in the help text.
 * PR 1856 N2: the Airtime column is called "Airtime with repeats" (the
 * header, and the label on a phone card), and a sender with no repeater
 * identified shows its own airtime, marked, never "0 s".
 */
'use strict';
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const path = require('node:path');
const BASE = process.env.BASE_URL || 'http://localhost:3000';
assert(['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname), 'local server required');

const hr = 3600e3;
const now = Date.now();
const T = hoursAgo => new Date(now - hoursAgo * hr).toISOString().replace(/\.\d+Z$/, 'Z');
const DAYS = Array.from({ length: 7 }, (_, i) => new Date(now - (6 - i) * 24 * hr).toISOString().slice(0, 10));
const hours = base => Array.from({ length: 24 }, (_, i) => base + (i % 6));
const answers = o => Object.assign({ askers: 6, askersCapped: false, commandShare: 0.9, medianSec: 10.2, p90Sec: 24.5,
  histogram: [5, 40, 30, 10, 5, 2, 1, 0, 0, 0, 0, 0], starts: [{ command: '/ping', count: 480 }] }, o);
function sender(o) {
  return Object.assign({ name: 'X', messages: 100, airtimeMs: 60000, relayAirtimeMs: 300000,
    channels: [{ hash: '7F', name: '#ping', messages: 100, shareOfChannel: 0.2 }],
    perDay: DAYS.map((date, i) => ({ date, listed: 10 + i, all: 100 + i })), perHour: hours(2), lastSeen: T(1), samplePackets: [] }, o);
}
// A newer server: the airtime with repeats on rows, totals and days.
const sample = {
  warmingUp: false, coverageFrom: T(190), generatedAt: T(0), truncated: false, coverageReduced: false,
  rule: { minPeriodSec: 60, maxPeriodSec: 3600, minPulses: 8, maxChance: 0.01, excludedHashes: ['81'] },
  entries: [],
  replyRule: { enabled: true, windowDays: 7, maxDelaySec: 60, minMessages: 10, minCommandShare: 0.5, minAskers: 4,
    commandPrefixes: ['/', '!'], commandWords: ['ping', 'test'], addressedByName: true },
  totals: { readableMessages: 8429, unreadableMessages: 7920, listedMessages: 1449, readableAirtimeMs: 4100000, listedAirtimeMs: 900000,
    readableRelayAirtimeMs: 20000000, listedRelayAirtimeMs: 5000000,
    perDay: DAYS.map((date, i) => ({ date, listed: 200 + i * 10, all: 1200, listedRelayAirtimeMs: 300000 + i * 50000, allRelayAirtimeMs: 2400000 })),
    perHour: hours(40) },
  senders: [
    sender({ name: 'Echo Harbour', messages: 504, airtimeMs: 289000, relayAirtimeMs: 1734000, answers: answers({ askers: 16, askersCapped: true }) }),
    sender({ name: 'Echo One', messages: 40, answers: answers({ askers: 5 }) }),
    sender({ name: 'Echo Quiet', messages: 30, airtimeMs: 31000, relayAirtimeMs: 0, answers: answers({ askers: 4 }) }),
  ],
};
// An older (M2) server: no repeat airtime anywhere.
const older = JSON.parse(JSON.stringify(sample));
delete older.totals.readableRelayAirtimeMs;
delete older.totals.listedRelayAirtimeMs;
older.totals.perDay.forEach(d => { delete d.listedRelayAirtimeMs; delete d.allRelayAirtimeMs; });
older.senders.forEach(s => { delete s.relayAirtimeMs; });
const flat = s => s.replace(/\s+/g, ' ');

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  let passed = 0;
  async function check(name, run, opts = {}) {
    const { width = 1280, height = 800 } = opts;
    // st.answer is what the route answers; a check may change it and refresh.
    const st = { answer: opts.answer || sample };
    const ctx = await browser.newContext({ viewport: { width, height }, hasTouch: true, isMobile: width <= 640, timezoneId: 'UTC' });
    const errors = [];
    await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1|\[::1\])/i, route => route.abort());
    await ctx.route(url => url.pathname === '/api/config/client', async route => {
      const res = await route.fetch();
      const body = await res.json();
      body.automaticSenders = true;
      await route.fulfill({ response: res, json: body });
    });
    await ctx.route(url => url.pathname === '/api/analytics/automatic-senders', route => route.fulfill({ json: st.answer }));
    await ctx.addInitScript(() => {
      ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
    });
    const page = await ctx.newPage();
    page.on('pageerror', e => errors.push(e.message));
    page.setDefaultTimeout(10000);
    try {
      await run(page, st);
      assert.deepEqual(errors, [], 'page errors');
      passed++;
      console.log('  ✓ ' + name);
    } finally { await ctx.close(); }
  }
  const tap = (page, selector) => page.locator(selector).first().tap();

  async function openTab(page) {
    await page.goto(BASE + '/#/analytics', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#analyticsTabs [data-tab="automatic-senders"]:not([hidden])');
    await tap(page, '#analyticsTabs [data-tab="automatic-senders"]');
    await page.waitForSelector('.as-table');
  }

  async function noSidewaysScroll(page) {
    const out = await page.evaluate(() => {
      const wrap = document.querySelector('.as-an');
      return {
        page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        outside: [...document.querySelectorAll('.as-an *')].filter(e => {
          if (e.closest('.sr-only')) return false;
          const r = e.getBoundingClientRect();
          return r.width && (r.right > Math.min(innerWidth, wrap.getBoundingClientRect().right) + 0.5 || r.left < -0.5);
        }).map(e => e.className || e.tagName).slice(0, 5),
      };
    });
    assert(out.page === 0 && out.outside.length === 0, 'sideways overflow ' + JSON.stringify(out));
  }

  try {
    for (const [width, height] of [[1280, 800], [375, 560]]) {
      await check(`${width}x${height}: airtime with repeats, the share per day, a detail with its own transmissions apart`, async (page) => {
        await openTab(page);
        const root = page.locator('.as-an');
        assert.equal(await root.locator('.as-kpi-airtime .as-kpi-value').innerText(), '25 %');
        assert(/with their repeats \(83 min of 5\.6 h\)/.test(await root.locator('.as-kpi-airtime .as-kpi-label').innerText()));
        assert.deepEqual(await root.locator('.as-overview figcaption').allInnerTexts(), ['Messages per day (UTC)',
          'Share of readable messages from the senders listed, per day (UTC)', 'Share of the airtime with repeats, per day (UTC)',
          'Messages of the senders listed, per hour of the day (UTC)']);
        const air = root.locator('.as-overview .as-chart-airshare');
        assert.equal(await air.locator('.as-scale').innerText(), 'Highest: 25 %');
        // The highest day fills its bar; the first (13 %) about half of it.
        const h = await air.locator('.as-col').evaluateAll(cols => cols.map(c => c.querySelector('.as-seg').getBoundingClientRect().height));
        assert(h[6] > 20 && Math.abs(h[0] / h[6] - 0.5) < 0.05, 'bar heights ' + h);
        await air.locator('summary').tap();
        await page.waitForFunction(() => document.querySelector('.as-chart-airshare .as-nums').open);
        const cells = await air.locator('.as-nums td').allInnerTexts();
        assert.deepEqual([cells[0], cells[6]], ['13 % (300 s of 40 min)', '25 % (10 min of 40 min)']);
        const msg = root.locator('.as-overview .as-chart-share');
        await msg.locator('summary').tap();
        await page.waitForFunction(() => document.querySelector('.as-chart-share .as-nums').open);
        assert.equal((await msg.locator('.as-nums td').allInnerTexts())[0], '17 % (200 of 1,200)');
        assert.equal(await root.locator('tr.as-row[data-key="n|Echo Harbour"] .as-air').evaluate(e => e.textContent), '29 min');
        const quiet = root.locator('tr.as-row[data-key="n|Echo Quiet"] .as-air');
        assert.deepEqual(await quiet.evaluate(td => [td.firstChild.textContent, td.querySelector('.as-sub').textContent]),
          ['31 s', '(own transmissions: no repeater identified)']);
        assert.equal(await quiet.getAttribute('data-label'), 'Airtime with repeats');
        if (width > 640) assert.equal(await root.locator('.as-table > thead th').nth(5).innerText(), 'Airtime with repeats');
        else assert.equal(await quiet.evaluate(e => getComputedStyle(e, '::before').content), '"Airtime with repeats: "');
        // The note wraps inside its cell, under the number on a desktop.
        const box = await quiet.evaluate(td => { const a = td.getBoundingClientRect(), b = td.querySelector('.as-sub').getBoundingClientRect();
          return { inside: b.left >= a.left - 0.5 && b.right <= a.right + 0.5, below: b.top >= a.top + 10 }; });
        assert(box.inside && (width <= 640 || box.below), 'the note in its cell ' + JSON.stringify(box));
        if (width <= 640) {
          const ws = await root.locator('.as-overview .as-chart').evaluateAll(cs => cs.map(c => Math.round(c.getBoundingClientRect().width)));
          assert(ws.every(w => w === ws[0] && w <= 375), 'one chart per line on a phone: ' + ws);
        }
        await noSidewaysScroll(page);
        if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.SCREENSHOT_DIR, `1804-m3-${width}-list.png`), fullPage: true });

        await tap(page, '.as-toggle[data-key="n|Echo Harbour"]');
        await page.waitForSelector('.as-detail .as-chart-hist');
        const det = flat(await root.locator('.as-detail').innerText());
        assert(det.includes('29 min of airtime with repeats (289 s for its own transmissions)'), det);
        const help = flat(await root.locator('.as-how-reply').evaluate(e => e.textContent));
        for (const t of ['multiplied by the number of different repeaters', 'own transmission is not counted', 'too high or too low',
          'repeaters still ahead in its path count, seen or not']) assert(help.includes(t), 'missing ' + t + ' in ' + help);
        await noSidewaysScroll(page);
        if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.SCREENSHOT_DIR, `1804-m3-${width}-detail.png`), fullPage: true });
      }, { width, height });
    }

    // PR 1846 N1 holds for the share charts too: they are updated in place,
    // so an open Numbers table stays open and its summary keeps the focus.
    await check('1280x800 a refresh keeps the share charts\' Numbers tables open and the focus on a summary', async (page, st) => {
      await openTab(page);
      for (const cls of ['as-chart-share', 'as-chart-airshare']) {
        await page.locator(`.as-overview .${cls} summary`).click();
        await page.waitForFunction(c => document.querySelector(`.as-overview .${c} .as-nums`).open, cls);
      }
      await page.locator('.as-overview .as-chart-airshare summary').focus();
      const changed = JSON.parse(JSON.stringify(sample));
      Object.assign(changed.totals.perDay[6], { listed: 380, listedRelayAirtimeMs: 1200000 });
      st.answer = changed;
      assert.equal(await page.evaluate(() => window.AnalyticsAutomaticSenders.refresh()), true);
      const after = await page.evaluate(() => {
        const q = c => document.querySelector(`.as-overview .${c}`);
        const td = c => [...q(c).querySelectorAll('.as-nums td')].map(e => e.textContent);
        return { open: [q('as-chart-share').querySelector('.as-nums').open, q('as-chart-airshare').querySelector('.as-nums').open],
          focused: document.activeElement === q('as-chart-airshare').querySelector('summary'),
          share: td('as-chart-share')[6], air: td('as-chart-airshare')[6] };
      });
      assert.deepEqual(after, { open: [true, true], focused: true, share: '32 % (380 of 1,200)', air: '50 % (20 min of 40 min)' });
    });

    await check('375x560 an older server: the message share only, one transmission each, said in the help text', async (page) => {
      await openTab(page);
      const root = page.locator('.as-an');
      assert.equal(await root.locator('.as-kpi-airtime .as-kpi-value').innerText(), '22 %');
      assert(!/repeats/.test(await root.locator('.as-kpi-airtime .as-kpi-label').innerText()));
      assert.equal(await root.locator('.as-overview .as-chart-share').count(), 1);
      assert.equal(await root.locator('.as-overview .as-chart-airshare').count(), 0);
      assert.equal(await root.locator('tr.as-row[data-key="n|Echo Harbour"] .as-air').evaluate(e => e.textContent), '289 s');
      assert.equal(await root.locator('tr.as-row[data-key="n|Echo Harbour"] .as-air').getAttribute('data-label'), 'Airtime');
      await tap(page, '.as-toggle[data-key="n|Echo Harbour"]');
      await page.waitForSelector('.as-detail .as-chart-hist');
      const det = flat(await root.locator('.as-detail').innerText());
      assert(det.includes('289 s of airtime') && !det.includes('repeats'), det);
      assert(/one transmission, not its repeats/.test(await root.locator('.as-how-reply').evaluate(e => e.textContent)));
      await noSidewaysScroll(page);
    }, { width: 375, height: 560, answer: older });
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed`);
})().catch(e => { console.error(e); process.exit(1); });
