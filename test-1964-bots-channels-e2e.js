/** #1964: Analytics › Bots, a sender's Channels cell names its two busiest
 * channels with their share, plus "+N more" that opens the row's More.
 * A channel with 25 % or more takes the second place. Synthetic answers
 * routed by Playwright (no real names), /api/config/client patched on;
 * external requests are blocked.
 *
 * Covers, at 1280x800 and 375x560, light and dark: the cell text, the
 * 25 % rule, one channel as before, a channel with no name (hash only), a
 * long name; no sideways scroll; at most three lines in the cell on a
 * phone; "+N more" opens the More with every channel listed (a real tap);
 * one request only (the answer carries no message text).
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
const hist = [5, 40, 30, 10, 5, 2, 1, 0, 0, 0, 0, 0];
const ch = (hash, name, messages, share) => ({ hash, name, messages, shareOfChannel: share });
function sender(o) {
  return Object.assign({ name: 'X', messages: 100, airtimeMs: 60000, channels: [ch('7F', '#ping', 100, 0.2)],
    perDay: DAYS.map((date, i) => ({ date, listed: 10 + i, all: 100 + i })), perHour: hours(2), lastSeen: T(1), samplePackets: ['c1d2e3f4a5b60718'] }, o);
}
const answers = { askers: 6, askersCapped: false, commandShare: 0.9, medianSec: 10.2, p90Sec: 24.5, histogram: hist,
  starts: [{ command: '/ping', count: 480 }] };
const LONG = '#' + 'k'.repeat(40);
const answer = {
  warmingUp: false, coverageFrom: T(190), generatedAt: T(0), truncated: false, coverageReduced: false,
  rule: { minPeriodSec: 60, maxPeriodSec: 3600, minPulses: 8, maxChance: 0.01, excludedHashes: ['81'] },
  entries: [],
  replyRule: { enabled: true, windowDays: 7, maxDelaySec: 60, minMessages: 10, minCommandShare: 0.5, minAskers: 4,
    commandPrefixes: ['/', '!'], commandWords: ['ping', 'test'], addressedByName: true },
  totals: { readableMessages: 8429, unreadableMessages: 7920, listedMessages: 1449, readableAirtimeMs: 4100000, listedAirtimeMs: 900000,
    perDay: DAYS.map((date, i) => ({ date, listed: 200 + i * 10, all: 1200 + i * 20 })), perHour: hours(40) },
  senders: [
    // Four channels: the two busiest, one of the others at 39 % takes the second place.
    sender({ name: 'Alpha', messages: 500, answers, channels: [ch('7F', '#test', 300, 0.12), ch('3A', '#a', 120, 0.1), ch('11', '#vestjylland', 60, 0.39), ch('12', '', 20, 0.01)] }),
    sender({ name: 'Beta', messages: 400, answers, channels: [ch('7F', '#ping', 400, 0.2)] }),
    // The longest cell: a hash-only channel and a name at the cap, with "+1 more".
    sender({ name: 'Gamma', messages: 300, answers, channels: [ch('5C', '', 150, 0.18), ch('6D', LONG, 100, 0.22), ch('7E', '#c', 50, 0.05)] }),
  ],
};

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  let passed = 0;
  async function check(name, run, opts) {
    const { width, height, theme } = opts;
    const ctx = await browser.newContext({ viewport: { width, height }, hasTouch: true, isMobile: width <= 640 });
    const calls = [];
    const errors = [];
    await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1|\[::1\])/i, route => route.abort());
    await ctx.route(url => url.pathname === '/api/config/client', async route => {
      const res = await route.fetch();
      const body = await res.json();
      body.automaticSenders = true;
      await route.fulfill({ response: res, json: body });
    });
    await ctx.route(url => url.pathname === '/api/analytics/automatic-senders', route => {
      calls.push(route.request().url());
      return route.fulfill({ json: answer });
    });
    await ctx.addInitScript(t => {
      localStorage.setItem('meshcore-theme', t);
      ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
    }, theme);
    const page = await ctx.newPage();
    page.on('pageerror', e => errors.push(e.message));
    page.setDefaultTimeout(10000);
    try {
      await run(page, calls);
      assert.deepEqual(errors, [], 'page errors');
      passed++;
      console.log('  ✓ ' + name);
    } finally { await ctx.close(); }
  }
  const flat = s => s.replace(/\s+/g, ' ').trim();
  const cellOf = (page, name) => page.locator(`tr.as-row[data-key="n|${name}"] .as-channel`);

  for (const [width, height] of [[1280, 800], [375, 560]]) {
    for (const theme of ['light', 'dark']) {
      await check(`${width}x${height} ${theme}: the cell names two channels and "+N more"; "+N more" opens the More`, async (page, calls) => {
        await page.goto(BASE + '/#/analytics?tab=automatic-senders');
        await page.waitForSelector('.as-table tr.as-row');
        // The issue's example: the 39 % channel takes the second place.
        assert.equal(flat(await cellOf(page, 'Alpha').innerText()).replace(/^Channels: /, ''), '#test 12 %, #vestjylland 39 %, +2 more');
        assert(/^#ping\s*20 % of the channel$/.test(flat(await cellOf(page, 'Beta').innerText()).replace(/^Channels: /, '')), 'one channel as before');
        const gamma = flat(await cellOf(page, 'Gamma').innerText()).replace(/^Channels: /, '');
        // Gamma: 18 % and 22 %, no share of 25 %: the two busiest; the name is cut at 32 characters.
        assert.equal(gamma, 'hash 5C 18 %, #' + 'k'.repeat(30) + '… 22 %, +1 more');
        // At most three lines on a phone; nothing sideways at either size.
        const lines = await cellOf(page, 'Gamma').evaluate(td => {
          const lh = parseFloat(getComputedStyle(td).lineHeight) || parseFloat(getComputedStyle(td).fontSize) * 1.4;
          return Math.round(td.getBoundingClientRect().height / lh);
        });
        if (width <= 640) assert(lines <= 3, 'lines in the cell: ' + lines);
        const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        assert(over <= 0, 'sideways scroll: ' + over);
        const outside = await page.evaluate(() => [...document.querySelectorAll('.as-table tr.as-row .as-channel *')]
          .filter(e => { const r = e.getBoundingClientRect(); return r.width && (r.right > innerWidth + 0.5 || r.left < -0.5); }).map(e => e.className || e.tagName));
        assert.deepEqual(outside, [], 'cut off');
        if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.SCREENSHOT_DIR, `1964-${width}-${theme}.png`), fullPage: true });
        // A real tap on "+2 more" opens that row's More with every channel.
        await page.locator('tr.as-row[data-key="n|Alpha"] .as-more-channels').tap();
        await page.waitForSelector('tr.as-detail .as-channels li');
        assert.equal(await page.locator('tr.as-detail .as-channels li').count(), 4);
        assert(/#vestjylland: 60 messages, 39 % of the channel's readable messages/.test(await page.locator('tr.as-detail .as-channels').innerText()));
        assert.equal(await page.locator('tr.as-row[data-key="n|Alpha"] .as-more-channels').getAttribute('aria-expanded'), 'true');
        assert.equal(calls.length, 1, 'one request: ' + calls.join(', '));
      }, { width, height, theme });
    }
  }
  await browser.close();
  console.log(`\n${passed} passed`);
})().catch(e => { console.error(e); process.exit(1); });
