/** #1804 M2: Analytics › Bots, the page for senders that answer commands
 * and steady rhythms in one list. Synthetic answers only (no real names),
 * routed by Playwright, with /api/config/client patched to say the feature
 * is on; external requests are blocked.
 *
 * Covers: cold start with real taps at 1280x800 and 375x560, light and dark
 * (KPI tiles, the two charts, rows that say what was measured, a detail
 * with its reply-time chart, the view buttons in the URL, no sideways
 * scroll, 44 px touch targets on a phone, a series told apart by more than
 * colour); deep links (view, bot, as, asstate) and a tab switch that drops
 * them; the keyboard; a withheld (hidden) name absent; the Wardriving link
 * keeping window=; replyBots off, coverage reduced, an empty list and a
 * failed request; the wording (no row, detail, title or aria-label calls a
 * sender a bot); 500 rows drawn under 50 ms and a refresh that rebuilds
 * only the row that changed.
 */
'use strict';
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const path = require('node:path');
const BASE = process.env.BASE_URL || 'http://localhost:3000';
assert(['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname), 'local server required');

const ID = n => String(n).padStart(32, '0');
const hr = 3600e3;
const now = Date.now();
const T = hoursAgo => new Date(now - hoursAgo * hr).toISOString().replace(/\.\d+Z$/, 'Z');
const DAYS = Array.from({ length: 7 }, (_, i) => new Date(now - (6 - i) * 24 * hr).toISOString().slice(0, 10));
const hours = base => Array.from({ length: 24 }, (_, i) => base + (i % 6));
const hist = [5, 40, 30, 10, 5, 2, 1, 0, 0, 0, 0, 0];
function entry(o) {
  return Object.assign({ id: ID(1), channelHash: '22', heardDirectly: false, firstHop: '68CE', periodSec: 600, jitterSec: 1,
    messages: 40, typicalBytes: 99, since: T(100), lastSeen: T(90), running: false, breaks: 0, samplePackets: [] }, o);
}
function sender(o) {
  return Object.assign({ name: 'X', messages: 100, airtimeMs: 60000, channels: [{ hash: '7F', name: '#ping', messages: 100, shareOfChannel: 0.2 }],
    perDay: DAYS.map((date, i) => ({ date, listed: 10 + i, all: 100 + i })), perHour: hours(2), lastSeen: T(1), samplePackets: ['c1d2e3f4a5b60718'] }, o);
}
const answers = o => Object.assign({ askers: 6, askersCapped: false, commandShare: 0.9, medianSec: 10.2, p90Sec: 24.5, histogram: hist,
  starts: [{ command: '/ping', count: 480 }, { command: '@name', count: 12 }] }, o);
const replyRule = { enabled: true, windowDays: 7, maxDelaySec: 60, minMessages: 10, minCommandShare: 0.5, minAskers: 4,
  commandPrefixes: ['/', '!'], commandWords: ['ping', 'test'], addressedByName: true };
const base = {
  warmingUp: false, coverageFrom: T(190), generatedAt: T(0), truncated: false, coverageReduced: false,
  rule: { minPeriodSec: 60, maxPeriodSec: 3600, minPulses: 8, maxChance: 0.01, excludedHashes: ['81'] },
};
const sample = Object.assign({}, base, {
  entries: [
    entry({ id: ID(9), channelHash: '7F', channelName: '#weather', firstHop: '68CE', periodSec: 1800, messages: 312, since: T(180), lastSeen: T(2), running: true,
      senders: [{ name: 'WX-Station', messages: 312 }] }),
    entry({ id: ID(7), channelHash: '22', heardDirectly: true, firstHop: '', periodSec: 300, messages: 287, since: T(150), lastSeen: T(95), stoppedAt: T(94) }),
  ],
  replyRule,
  totals: { readableMessages: 8429, unreadableMessages: 7920, listedMessages: 1449, readableAirtimeMs: 4100000, listedAirtimeMs: 900000,
    perDay: DAYS.map((date, i) => ({ date, listed: 200 + i * 10, all: 1200 + i * 20 })), perHour: hours(40) },
  senders: [
    // "Bot" in a name: the page shows the name, and never says it of a sender.
    sender({ name: 'HarbourBot', messages: 504, airtimeMs: 289000, answers: answers({ askers: 16, askersCapped: true, commandShare: 0.97 }),
      channels: [{ hash: '7F', name: '#ping', messages: 504, shareOfChannel: 0.24 }] }),
    sender({ name: 'WX-Station', messages: 312, steadyEntryIds: [ID(9)], channels: [{ hash: '7F', name: '#weather', messages: 312, shareOfChannel: 0.9 }] }),
    sender({ name: 'Echo One', messages: 40, answers: answers({ askers: 5 }) }),
  ],
});
// 500 rows: 400 senders that answer commands, 100 steady streams.
function big(bump) {
  const d = JSON.parse(JSON.stringify(sample));
  d.senders = Array.from({ length: 400 }, (_, i) => sender({ name: 'Sender ' + String(i).padStart(3, '0'), messages: 5000 - i * 10 + (bump && i === 7 ? 9999 : 0),
    answers: answers({ askers: 4 + (i % 12) }) }));
  d.entries = Array.from({ length: 100 }, (_, i) => entry({ id: ID(1000 + i), groupId: ID(1000 + i), channelHash: (16 + i).toString(16).toUpperCase(),
    firstHop: 'AB' + String(i).padStart(2, '0'), messages: 20 + i, lastSeen: T(i / 10), running: i % 2 === 0 }));
  return d;
}
const flat = s => s.replace(/\s+/g, ' ');

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  let passed = 0;
  async function check(name, run, opts = {}) {
    const { width = 1280, height = 800, theme = 'light', status = 200 } = opts;
    const st = { answer: opts.answer || sample, calls: [] };
    const ctx = await browser.newContext({ viewport: { width, height }, hasTouch: true, isMobile: width <= 640 });
    const errors = [];
    await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1|\[::1\])/i, route => route.abort());
    await ctx.route(url => url.pathname === '/api/config/client', async route => {
      const res = await route.fetch();
      const body = await res.json();
      body.automaticSenders = true;
      await route.fulfill({ response: res, json: body });
    });
    await ctx.route(url => url.pathname === '/api/analytics/automatic-senders', route => {
      st.calls.push(route.request().url());
      return status === 200 ? route.fulfill({ json: st.answer }) : route.fulfill({ status, json: { error: 'x' } });
    });
    await ctx.addInitScript(theme => {
      localStorage.setItem('meshcore-theme', theme);
      ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
        .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
    }, theme);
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
  const hashParams = page => page.evaluate(() => Object.fromEntries(new URLSearchParams(location.hash.split('?')[1] || '')));

  // The desktop nav (Priority+) moves links between its strip and More as
  // it fills in; wait until the Analytics link stays put (PR 1698, F3).
  async function navSettled(page) {
    await page.waitForFunction(() => {
      const a = document.querySelector('.nav-links a[data-route="analytics"]');
      const where = a && a.getClientRects().length && getComputedStyle(a).visibility !== 'hidden' ? 'strip' : 'more';
      const s = window.__bpNavSettle || (window.__bpNavSettle = { where: '', since: 0 });
      const t = performance.now();
      if (s.where !== where) { s.where = where; s.since = t; return false; }
      return t - s.since >= 1000;
    }, null, { polling: 50, timeout: 15000 });
  }
  const ANALYTICS_LINK = '.nav-links a[data-route="analytics"]:visible, #navMoreMenu a[href="#/analytics"]:visible';
  async function openAnalytics(page) {
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.MeshConfigReady !== undefined);
    await page.evaluate(() => window.MeshConfigReady);
    if (await page.locator('[data-bottom-nav-tab="more"]').isVisible()) {
      await tap(page, '[data-bottom-nav-tab="more"]');
      await tap(page, '[data-bottom-nav-more-route="analytics"]');
    } else {
      await navSettled(page);
      const link = page.locator(ANALYTICS_LINK).first();
      if (!(await link.count())) await tap(page, '#navMoreBtn');
      await link.tap();
    }
    await page.waitForSelector('#analyticsTabs');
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

  // The wording rule: our own words never call a sender a bot. Names (bdi
  // .as-name, isolated parts of aria-labels) are left out; so is the
  // tab's own heading, "Bots".
  async function noBotWording(page) {
    const found = await page.evaluate(() => {
      const BOT = /\bbots?\b/i;
      const own = el => {
        const c = el.cloneNode(true);
        c.querySelectorAll('.as-name, .as-title').forEach(n => n.remove());
        // each element's text apart, so neighbours never join into one word
        return [...c.querySelectorAll('*')].map(n => [...n.childNodes].filter(x => x.nodeType === 3).map(x => x.textContent).join(' ')).join(' ');
      };
      const out = [];
      const root = document.querySelector('.as-an');
      if (BOT.test(own(root))) out.push('text: ' + own(root).match(/.{0,40}\bbots?\b.{0,40}/i)[0]);
      root.querySelectorAll('[aria-label], [title]').forEach(n => {
        const a = (n.getAttribute('aria-label') || '').replace(/⁨[^⁩]*⁩/g, '') + ' ' + (n.getAttribute('title') || '').replace(/HarbourBot/g, '');
        if (BOT.test(a)) out.push('attr: ' + a);
      });
      return out;
    });
    assert.deepEqual(found, [], 'the word for a sender');
  }

  try {
    for (const [width, height] of [[1280, 800], [375, 560]]) {
      for (const theme of ['light', 'dark']) {
        await check(`${width}x${height} ${theme}: cold taps, tiles, charts, one list, a detail, views in the URL`, async (page, st) => {
          await openAnalytics(page);
          await page.waitForSelector('#analyticsTabs [data-tab="automatic-senders"]:not([hidden])');
          await tap(page, '#analyticsTabs [data-tab="automatic-senders"]');
          await page.waitForSelector('.as-table');
          assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
          const root = page.locator('.as-an');
          assert.deepEqual(await root.locator('.as-kpi-value').allInnerTexts(), ['2', '17 %', '22 %', '7,920']);
          assert.equal(await root.locator('.as-overview .as-chart').count(), 2);
          // The bars are drawn (non-zero height) and the series differ by more than colour.
          const bars = await page.evaluate(() => {
            const main = document.querySelector('.as-overview .as-fill-main:not(.as-swatch)');
            const rest = [...document.querySelectorAll('.as-overview .as-seg.as-fill-rest')].find(e => e.getBoundingClientRect().height > 2);
            return { main: main.getBoundingClientRect().height, restBorder: getComputedStyle(rest).borderTopStyle,
              mainBg: getComputedStyle(main).backgroundColor, restBg: getComputedStyle(rest).backgroundColor };
          });
          assert(bars.main > 0, 'bars drawn');
          assert.equal(bars.restBorder, 'dashed', 'the other series is outlined');
          assert.notEqual(bars.mainBg, bars.restBg);
          assert.deepEqual(await root.locator('.as-overview .as-legend li').allInnerTexts(), ['From the senders listed', 'Other readable messages']);
          assert.deepEqual(await root.locator('tr.as-row').evaluateAll(trs => trs.map(tr => tr.dataset.key)),
            ['n|HarbourBot', 'n|WX-Station', 'g|22|direct|', 'n|Echo One']);
          const hb = flat(await root.locator('tr.as-row[data-key="n|HarbourBot"]').innerText());
          for (const t of ['HarbourBot', 'Answers commands from 16+ senders', '10 s', '504', '#ping', '24 % of the channel', '289 s']) assert(hb.includes(t), 'missing ' + t + ' in ' + hb);
          assert(flat(await root.locator('tr.as-row[data-key="n|WX-Station"]').innerText()).includes('Posts every 30 min'));
          await noSidewaysScroll(page);
          await noBotWording(page);
          if (width <= 640) {
            const small = await root.evaluate(e => [...e.querySelectorAll('button, summary')].filter(b => b.getBoundingClientRect().height && b.getBoundingClientRect().height < 43.5).map(b => b.textContent));
            assert.deepEqual(small, [], 'touch targets under 44px');
            // Two tiles per line on a phone.
            const tops = await root.locator('.as-kpi').evaluateAll(ts => ts.map(t => Math.round(t.getBoundingClientRect().top)));
            assert(tops[0] === tops[1] && tops[2] === tops[3] && tops[2] > tops[0], 'tiles 2x2: ' + tops);
          } else {
            const tops = await root.locator('.as-kpi').evaluateAll(ts => ts.map(t => Math.round(t.getBoundingClientRect().top)));
            assert(new Set(tops).size === 1, 'four tiles in one row: ' + tops);
          }
          if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.SCREENSHOT_DIR, `1804-${width}-${theme}-list.png`), fullPage: true });

          // More on HarbourBot: bot= in the URL, the detail with its charts.
          await tap(page, '.as-toggle[data-key="n|HarbourBot"]');
          await page.waitForSelector('.as-detail .as-chart-hist');
          assert.equal((await hashParams(page)).bot, 'HarbourBot');
          const det = flat(await root.locator('.as-detail').innerText());
          for (const t of ['97 % of its 504 messages came within 60 s', 'nine in ten within 25 s', '/ping (480)', 'addressed by name (12)',
            'Time from command to answer', 'Messages per day (UTC)', '#ping: 504 messages, 24 % of the channel\'s readable messages']) assert(det.includes(t), 'missing ' + t + ' in ' + det);
          assert.equal(await root.locator('.as-detail .as-chart-hist .as-col').count(), 12);
          await noSidewaysScroll(page);
          await noBotWording(page);
          if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.SCREENSHOT_DIR, `1804-${width}-${theme}-detail.png`), fullPage: true });

          // Answer commands: two rows, in the URL; the open row stays.
          await tap(page, '.as-view-btn[data-view="answers"]');
          await page.waitForFunction(() => document.querySelectorAll('tr.as-row').length === 2);
          assert.deepEqual(await hashParams(page), { tab: 'automatic-senders', view: 'answers', bot: 'HarbourBot' });
          // Steady rhythm: the open row is hidden there, so it closes.
          await tap(page, '.as-view-btn[data-view="steady"]');
          await page.waitForFunction(() => document.querySelectorAll('tr.as-row').length === 2 && !document.querySelector('.as-detail'));
          assert.deepEqual(await hashParams(page), { tab: 'automatic-senders', view: 'steady' });
          await tap(page, '.as-filter-btn[data-state="running"]');
          await page.waitForFunction(() => document.querySelectorAll('tr.as-row').length === 1);
          assert.equal((await hashParams(page)).asstate, 'running');
          assert.equal(st.calls.length, 1, 'one request: ' + st.calls.join(', '));
        }, { width, height, theme });
      }
    }

    await check('deep links: bot, an old as= link, a list that hides the row widens; another tab drops the keys', async (page) => {
      await page.goto(BASE + '/#/analytics?tab=automatic-senders&view=answers&bot=WX-Station');
      await page.waitForSelector('.as-detail[data-key="n|WX-Station"]');
      assert.deepEqual(await hashParams(page), { tab: 'automatic-senders', bot: 'WX-Station' }, 'Answer commands widened to All');
      assert.equal(await page.locator('.as-run[aria-current="true"]').getAttribute('data-id'), ID(9));
      await page.goto(BASE + '/#/analytics?tab=automatic-senders&as=' + ID(9) + '&asstate=running');
      await page.waitForSelector('.as-detail[data-key="n|WX-Station"]');
      const p = await hashParams(page);
      assert.equal(p.view, 'steady', 'an old Running link opens Steady rhythm');
      assert.equal(p.as, ID(9));
      await page.goto(BASE + '/#/analytics?tab=automatic-senders&view=steady&bot=Echo%20One');
      await page.waitForSelector('.as-detail[data-key="n|Echo One"]');
      assert.equal((await hashParams(page)).view, undefined, 'Steady rhythm widened to All for a row without a rhythm');
      await page.locator('#analyticsTabs [data-tab="wardriving"]').click();
      await page.waitForFunction(() => /tab=wardriving/.test(location.hash));
      const q = await hashParams(page);
      assert.equal(q.bot, undefined);
      assert.equal(q.view, undefined);
    });

    await check('keyboard: the list buttons and More work with Enter and Space, focus stays', async (page) => {
      await page.goto(BASE + '/#/analytics?tab=automatic-senders');
      await page.waitForSelector('.as-table');
      await page.locator('.as-view-btn[data-view="answers"]').focus();
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.querySelectorAll('tr.as-row').length === 2);
      assert.equal(await page.evaluate(() => document.activeElement.dataset.view), 'answers');
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press(' ');
      await page.waitForFunction(() => document.querySelectorAll('tr.as-row').length === 4);
      await page.locator('.as-toggle[data-key="n|Echo One"]').focus();
      await page.keyboard.press('Enter');
      await page.waitForSelector('.as-detail[data-key="n|Echo One"]');
      assert.deepEqual(await page.evaluate(() => [document.activeElement.dataset.key, document.activeElement.getAttribute('aria-expanded')]), ['n|Echo One', 'true']);
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => !document.querySelector('.as-detail'));
      assert.deepEqual(await page.evaluate(() => [document.activeElement.dataset.key, document.activeElement.getAttribute('aria-expanded')]), ['n|Echo One', 'false']);
      assert.equal((await hashParams(page)).bot, undefined);
    });

    await check('a withheld (hidden) name is absent: a link to it opens nothing and says nothing', async (page) => {
      await page.goto(BASE + '/#/analytics?tab=automatic-senders&bot=' + encodeURIComponent('Hidden Name'));
      await page.waitForSelector('.as-table');
      await page.waitForFunction(() => !/[?&]bot=/.test(location.hash));
      assert.equal(await page.locator('.as-detail').count(), 0);
      assert.equal(await page.locator('tr.as-row').count(), 4, 'the rows the server sent, no placeholder');
      const text = flat(await page.locator('.as-an').innerText());
      assert(!/hidden|withheld|blacklist|not shown/i.test(text), text);
    }, { width: 375, height: 560 });

    await check('the Wardriving link keeps window=', async (page) => {
      await page.goto(BASE + '/#/analytics?tab=automatic-senders&window=7d');
      await page.waitForSelector('.as-wardriving a');
      assert.equal(await page.locator('.as-wardriving a').getAttribute('href'), '#/analytics?tab=wardriving&window=7d');
      await page.locator('.as-wardriving a').click();
      await page.waitForSelector('#analyticsTabs [data-tab="wardriving"].active');
      assert.equal((await hashParams(page)).window, '7d');
    });

    await check('375x560: replyBots off says so; the steady list and its Running switch still work', async (page) => {
      await page.goto(BASE + '/#/analytics?tab=automatic-senders');
      await page.waitForSelector('.as-table');
      assert(/switched off on this site/.test(await page.locator('.as-warn').first().innerText()));
      assert.equal(await page.locator('.as-kpi').count(), 0);
      assert.equal(await page.locator('.as-views').isHidden(), true);
      assert.equal(await page.locator('tr.as-row').count(), 2);
      await tap(page, '.as-filter-btn[data-state="running"]');
      await page.waitForFunction(() => document.querySelectorAll('tr.as-row').length === 1);
      await noSidewaysScroll(page);
    }, { width: 375, height: 560, answer: Object.assign({}, sample, { replyRule: Object.assign({}, replyRule, { enabled: false }), senders: [], totals: { perDay: [] } }) });

    await check('coverage reduced says so', async (page) => {
      await page.goto(BASE + '/#/analytics?tab=automatic-senders');
      await page.waitForSelector('.as-table');
      assert(/capacity limit/.test(await page.locator('.as-warn').innerText()));
    }, { answer: Object.assign({}, sample, { coverageReduced: true }) });

    await check('an empty list says so in each view', async (page) => {
      await page.goto(BASE + '/#/analytics?tab=automatic-senders&view=answers');
      await page.waitForSelector('.as-empty');
      assert.equal(await page.locator('.as-empty').innerText(), 'No sender answered commands in the last 7 days.');
      assert.deepEqual(await page.locator('.as-kpi-value').allInnerTexts(), ['0', '17 %', '22 %', '7,920']);
    }, { answer: Object.assign({}, sample, { entries: [], senders: [] }) });

    await check('a failed request says so', async (page) => {
      await page.goto(BASE + '/#/analytics?tab=automatic-senders');
      await page.waitForSelector('.as-error');
      assert.equal(await page.locator('.as-error').innerText(), 'Could not load the list. Try again in a minute.');
    }, { status: 500 });

    await check('500 rows draw under 50 ms; a refresh rebuilds only the row that changed', async (page, st) => {
      await page.goto(BASE + '/#/analytics?tab=automatic-senders');
      await page.waitForSelector('.as-table');
      await page.waitForFunction(() => document.querySelectorAll('tr.as-row').length === 500);
      const first = await page.evaluate(() => window.AnalyticsAutomaticSenders.lastDrawMs);
      // Mark every row, then refresh with one sender moved to the top.
      await page.evaluate(() => document.querySelectorAll('tr.as-row').forEach(tr => { tr.__bpMark = true; }));
      st.answer = big(true);
      const t0 = Date.now();
      assert.equal(await page.evaluate(() => window.AnalyticsAutomaticSenders.refresh()), true);
      const refreshDraw = await page.evaluate(() => window.AnalyticsAutomaticSenders.lastDrawMs);
      const kept = await page.evaluate(() => {
        const rows = [...document.querySelectorAll('tr.as-row')];
        return { first: rows[0].dataset.key, rebuilt: rows.filter(tr => !tr.__bpMark).map(tr => tr.dataset.key), n: rows.length };
      });
      assert.deepEqual(kept, { first: 'n|Sender 007', rebuilt: ['n|Sender 007'], n: 500 });
      const limit = Number(process.env.BOTS_DRAW_LIMIT_MS || 50);
      console.log(`    500 rows: first draw ${first.toFixed(1)} ms, refresh draw ${refreshDraw.toFixed(1)} ms (limit ${limit} ms; refresh round trip ${Date.now() - t0} ms)`);
      assert(first < limit, 'first draw ' + first + ' ms');
      assert(refreshDraw < limit, 'refresh draw ' + refreshDraw + ' ms');
    }, { answer: big(false) });
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed`);
})().catch(e => { console.error(e); process.exit(1); });
