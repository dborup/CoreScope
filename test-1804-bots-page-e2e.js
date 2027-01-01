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
 *
 * PR 1846 review: a refresh keeps the focus (a changed row, an unchanged
 * row, a link in an open detail) and places only the changed row; a
 * chart's numbers open as a table on touch; packet and Wardriving links
 * at least 24 px tall on a phone; the hour chart in another time zone
 * (America/New_York, Europe/Copenhagen) with a fixed clock; the minute
 * timer on Playwright's clock (one request a minute, a failed refresh
 * said, none while hidden, stopped when the tab is left); the Wardriving
 * link after the time window changes.
 *
 * Second review round: a refresh keeps open Numbers tables open and the
 * focus on their summary or the Wardriving link, in the overview and in
 * an open detail (N1); a Numbers table in a detail stays a table at
 * 375x560, light and dark (N2); the timer check is counted before the
 * tab switch, with the Wardriving answer after BP_WD_DELAY_MS (N3).
 */
'use strict';
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const path = require('node:path');
const BASE = process.env.BASE_URL || 'http://localhost:3000';
assert(['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname), 'local server required');

const WD_DELAY_MS = Number(process.env.BP_WD_DELAY_MS || 0);
// BP_ONLY: run only the checks whose name matches this regular expression.
const ONLY = process.env.BP_ONLY ? new RegExp(process.env.BP_ONLY) : null;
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
    if (ONLY && !ONLY.test(name)) return;
    const { width = 1280, height = 800, theme = 'light', status = 200 } = opts;
    const st = { answer: opts.answer || sample, calls: [], status };
    const ctx = await browser.newContext(Object.assign({ viewport: { width, height }, hasTouch: true, isMobile: width <= 640 },
      opts.timezoneId ? { timezoneId: opts.timezoneId } : {}));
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
      return st.status === 200 ? route.fulfill({ json: st.answer }) : route.fulfill({ status: st.status, json: { error: 'x' } });
    });
    // The Wardriving tab's answer, after BP_WD_DELAY_MS (0 by default, the
    // fastest case): the minute-timer check must not depend on it (N3).
    // Without entry points the tab makes no second request (resolve-hops),
    // so this delay is the whole wait before it starts its own timer.
    await ctx.route(url => url.pathname === '/api/analytics/wardriving', async route => {
      const res = await route.fetch();
      const body = await res.json();
      body.entryPoints = [];
      await new Promise(r => setTimeout(r, WD_DELAY_MS));
      return route.fulfill({ response: res, json: body });
    });
    await ctx.addInitScript(theme => {
      localStorage.setItem('meshcore-theme', theme);
      ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
        .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
    }, theme);
    const page = await ctx.newPage();
    // A fixed December time (no clock change near) for the timer and offset cases.
    if (opts.clock) await page.clock.install({ time: opts.clock });
    page.on('pageerror', e => errors.push(e.message));
    page.setDefaultTimeout(10000);
    try {
      await run(page, st);
      assert.deepEqual(errors, [], 'page errors');
      passed++;
      console.log('  ✓ ' + name);
    } finally {
      // A route still in flight (the Wardriving answer) ends quietly.
      await ctx.unrouteAll({ behavior: 'ignoreErrors' });
      await ctx.close();
    }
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
          assert.equal(await root.locator('.as-overview .as-chart').count(), 3, 'messages per day, their share per day (#1804 M3), per hour');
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
      assert.equal(await page.locator('.as-empty').innerText(), 'No sender is listed as answering commands.');
      assert.deepEqual(await page.locator('.as-kpi-value').allInnerTexts(), ['0', '17 %', '22 %', '7,920']);
    }, { answer: Object.assign({}, sample, { entries: [], senders: [] }) });

    await check('a failed request says so', async (page) => {
      await page.goto(BASE + '/#/analytics?tab=automatic-senders');
      await page.waitForSelector('.as-error');
      assert.equal(await page.locator('.as-error').innerText(), 'Could not load the list. Try again in a minute.');
    }, { status: 500 });

    // ---- PR 1846 review ----
    await check('F1: a refresh keeps the focus on a changed row, an unchanged row and a link in an open detail; one row placed', async (page, st) => {
      await page.goto(BASE + '/#/analytics?tab=automatic-senders&bot=' + encodeURIComponent('Sender 020'));
      await page.waitForFunction(() => document.querySelectorAll('tr.as-row').length === 500 && document.querySelector('.as-detail'));
      // Count the rows put into the table during a refresh.
      await page.evaluate(() => {
        window.__bpPlaced = 0;
        new MutationObserver(ms => ms.forEach(m => { window.__bpPlaced += [...m.addedNodes].filter(n => n.matches && n.matches('tr.as-row')).length; }))
          .observe(document.querySelector('.as-table tbody'), { childList: true });
      });
      // An unchanged row below a changed one.
      await page.locator('.as-toggle[data-key="n|Sender 300"]').focus();
      await page.evaluate(() => { document.activeElement.__bpMark = true; });
      st.answer = big(true); // Sender 007 changes and moves to the top
      assert.equal(await page.evaluate(() => window.AnalyticsAutomaticSenders.refresh()), true);
      assert.deepEqual(await page.evaluate(() => [document.activeElement.dataset.key, document.activeElement.__bpMark === true]), ['n|Sender 300', true]);
      assert.equal(await page.evaluate(() => window.__bpPlaced), 1, 'only the changed row is placed');
      // The focused row changes itself: its new More button holds the focus.
      await page.locator('.as-toggle[data-key="n|Sender 007"]').focus();
      const b2 = big(true);
      b2.senders[7].answers.askers = 3;
      st.answer = b2;
      await page.evaluate(() => window.AnalyticsAutomaticSenders.refresh());
      assert.equal(await page.evaluate(() => document.activeElement.dataset.key), 'n|Sender 007');
      assert.match(await page.evaluate(() => document.activeElement.closest('tr').innerText), /from 3 senders/);
      // A link inside the open detail, kept while its detail is rebuilt.
      await page.locator('.as-detail a[href="#/packets/c1d2e3f4a5b60718"]').last().focus();
      const b3 = JSON.parse(JSON.stringify(b2));
      b3.senders[20].airtimeMs = 70000;
      st.answer = b3;
      await page.evaluate(() => window.AnalyticsAutomaticSenders.refresh());
      assert.deepEqual(await page.evaluate(() => [document.activeElement.getAttribute('href'), !!document.activeElement.closest('.as-detail')]),
        ['#/packets/c1d2e3f4a5b60718', true]);
      assert.match(await page.evaluate(() => document.querySelector('tr.as-row[data-key="n|Sender 020"]').innerText), /70 s/);
    }, { answer: big(false) });

    await check('375x560 F7: the numbers of a chart open as a table on touch; links are at least 24 px tall', async (page) => {
      await page.goto(BASE + '/#/analytics?tab=automatic-senders&window=7d&bot=HarbourBot');
      await page.waitForSelector('.as-detail .as-chart-hist');
      const hour = page.locator('.as-overview .as-chart-hour');
      assert.match(await hour.locator('.as-scale').innerText(), /^Highest: \d/);
      assert.equal(await hour.locator('.as-nums table').isVisible(), false, 'closed at first');
      await hour.locator('.as-nums summary').tap();
      await page.waitForFunction(() => document.querySelector('.as-overview .as-chart-hour .as-nums').open);
      assert.equal(await hour.locator('.as-nums table').isVisible(), true);
      const cells = await hour.locator('.as-nums tr').evaluateAll(trs => trs.slice(1, 3).map(tr => tr.innerText.replace(/\s+/g, ' ').trim()));
      assert.equal(cells.length, 2);
      assert.match(cells[0], /^00 \d+$/);
      await noSidewaysScroll(page);
      const small = await page.evaluate(() => [...document.querySelectorAll('.as-an button, .as-an summary')]
        .filter(b => b.getBoundingClientRect().height && b.getBoundingClientRect().height < 43.5).map(b => b.textContent));
      assert.deepEqual(small, [], 'touch targets under 44px');
      // Packet and Wardriving links: at least 24 px tall, the line height of the text unchanged.
      const links = await page.evaluate(() => [...document.querySelectorAll('.as-packets a, .as-wardriving a')].map(a => {
        const p = a.closest('p');
        return { h: a.getBoundingClientRect().height, lh: getComputedStyle(p).lineHeight, plh: getComputedStyle(a).lineHeight };
      }));
      assert(links.length >= 2, 'links found');
      links.forEach(l => assert(l.h >= 24, 'link height ' + JSON.stringify(l)));
      links.forEach(l => assert.equal(l.plh, l.lh, 'the text is not spread'));
    }, { width: 375, height: 560 });

    await check('the hour chart shifts by the viewer\'s offset (America/New_York, UTC−5)', async (page) => {
      await page.goto(BASE + '/#/analytics?tab=automatic-senders');
      await page.waitForSelector('.as-overview .as-chart-hour');
      const hour = page.locator('.as-overview .as-chart-hour');
      assert.equal(await hour.locator('figcaption').innerText(), 'Messages of the senders listed, per hour of the day (UTC−5)');
      const rows = await hour.locator('.as-nums tr').evaluateAll(trs => trs.slice(1).map(tr => [...tr.children].map(c => c.textContent)));
      // perHour[i] = 40 + i % 6: UTC 05 is 00 at UTC−5.
      assert.deepEqual(rows[0], ['00', String(40 + 5 % 6)]);
      assert.deepEqual(rows[1], ['01', String(40 + 6 % 6)]);
    }, { timezoneId: 'America/New_York', clock: new Date('2026-12-28T12:00:00Z') });

    await check('the hour chart says UTC+1 in Europe/Copenhagen, never "your time"', async (page) => {
      await page.goto(BASE + '/#/analytics?tab=automatic-senders');
      await page.waitForSelector('.as-overview .as-chart-hour');
      const cap = await page.locator('.as-overview .as-chart-hour figcaption').innerText();
      assert.equal(cap, 'Messages of the senders listed, per hour of the day (UTC+1)');
      const rows = await page.locator('.as-overview .as-chart-hour .as-nums tr').evaluateAll(trs => trs.slice(1).map(tr => [...tr.children].map(c => c.textContent)));
      assert.deepEqual(rows[0], ['00', String(40 + 23 % 6)], 'UTC 23 is 00 at UTC+1');
    }, { timezoneId: 'Europe/Copenhagen', clock: new Date('2026-12-28T12:00:00Z') });

    await check('the minute refresh: one request a minute, none while hidden, the timer stops when the tab is left', async (page, st) => {
      await page.goto(BASE + '/#/');
      await page.waitForFunction(() => window.MeshConfigReady !== undefined);
      await page.evaluate(() => window.MeshConfigReady);
      // Note the timers the tab starts and stops (wrapping the fake clock's).
      await page.evaluate(() => {
        const si = window.setInterval, ci = window.clearInterval;
        window.__bpMinute = [];
        window.__bpCleared = [];
        window.setInterval = function (f, ms) { const id = si.apply(this, arguments); if (ms === 60000) window.__bpMinute.push(id); return id; };
        window.clearInterval = function (id) { window.__bpCleared.push(id); return ci.apply(this, arguments); };
        location.hash = '#/analytics?tab=automatic-senders';
      });
      await page.waitForSelector('.as-table');
      assert.equal(st.calls.length, 1);
      await page.clock.runFor(60000);
      // "Updated" stands there since the first draw, so it says nothing about
      // the refresh: wait until its request has reached the route above.
      for (const end = Date.now() + 10000; st.calls.length < 2 && Date.now() < end;) await new Promise(r => setTimeout(r, 20));
      await page.waitForFunction(() => /Updated/.test(document.querySelector('.as-updated').textContent));
      assert.equal(st.calls.length, 2, 'one more request after a minute');
      // A failed refresh says so and keeps the list.
      st.status = 500;
      await page.clock.runFor(60000);
      await page.waitForFunction(() => /Could not refresh/.test(document.querySelector('.as-updated').textContent));
      assert.equal(st.calls.length, 3);
      assert.equal(await page.locator('tr.as-row').count(), 4);
      st.status = 200;
      // Hidden: no request.
      await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); });
      await page.clock.runFor(180000);
      assert.equal(st.calls.length, 3, 'none while hidden');
      await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' }); });
      await page.clock.runFor(60000);
      await page.waitForFunction(() => /Updated/.test(document.querySelector('.as-updated').textContent));
      assert.equal(st.calls.length, 4, 'again once shown');
      // Another tab: no more requests, and the minute timer is stopped.
      // The tab's own timer is counted before the switch: the Wardriving
      // tab starts a minute timer of its own once its answer is in (N3).
      const before = await page.evaluate(() => window.__bpMinute.slice());
      assert.equal(before.length, 1, 'one minute timer: ' + JSON.stringify(before));
      await page.locator('#analyticsTabs [data-tab="wardriving"]').click();
      await page.waitForFunction(() => /tab=wardriving/.test(location.hash));
      const n = st.calls.length;
      await page.clock.runFor(120000);
      assert.equal(st.calls.length, n, 'none after leaving the tab');
      const cleared = await page.evaluate(() => window.__bpCleared.slice());
      assert(cleared.includes(before[0]), 'the minute timer is stopped: ' + JSON.stringify({ before, cleared }));
    }, { clock: new Date('2026-12-28T12:00:00Z') });

    // N1: a refresh that changes the totals keeps an open Numbers table
    // open and the focus on its summary or on the Wardriving link.
    await check('N1: a refresh keeps an overview Numbers table open and the focus on its summary and on the Wardriving link', async (page, st) => {
      await page.goto(BASE + '/#/analytics?tab=automatic-senders');
      await page.waitForSelector('.as-overview .as-chart-hour');
      const sum = '.as-overview .as-chart-hour .as-nums summary';
      await page.locator(sum).click();
      await page.waitForFunction(() => document.querySelector('.as-overview .as-chart-hour .as-nums').open);
      await page.locator('.as-overview .as-chart-day .as-nums summary').click();
      await page.locator(sum).focus();
      const changed = JSON.parse(JSON.stringify(sample));
      changed.totals.perHour = hours(70);
      changed.totals.perDay[6].listed += 50;
      st.answer = changed;
      assert.equal(await page.evaluate(() => window.AnalyticsAutomaticSenders.refresh()), true);
      const after = await page.evaluate(() => {
        const hour = document.querySelector('.as-overview .as-chart-hour');
        return { open: hour.querySelector('.as-nums').open, dayOpen: document.querySelector('.as-overview .as-chart-day .as-nums').open,
          focused: document.activeElement === hour.querySelector('.as-nums summary'), first: hour.querySelectorAll('.as-nums tr')[1].innerText.replace(/\s+/g, ' ').trim() };
      });
      assert.deepEqual(after, { open: true, dayOpen: true, focused: true, first: after.first });
      assert.match(after.first, /^\d\d 7\d$/, 'the numbers are the new ones');
      // The Wardriving link keeps the focus too.
      await page.locator('.as-wardriving a').focus();
      const again = JSON.parse(JSON.stringify(changed));
      again.totals.perHour = hours(90);
      st.answer = again;
      assert.equal(await page.evaluate(() => window.AnalyticsAutomaticSenders.refresh()), true);
      assert.equal(await page.evaluate(() => document.activeElement === document.querySelector('.as-wardriving a')), true, 'focus on the Wardriving link');
      assert.equal(await page.evaluate(() => document.querySelector('.as-overview .as-chart-hour .as-nums').open), true);
    });

    await check('N1: a change in an open sender keeps the Numbers tables of its detail open and the focus on a summary', async (page, st) => {
      await page.goto(BASE + '/#/analytics?tab=automatic-senders&bot=HarbourBot');
      await page.waitForSelector('.as-detail .as-chart-hist');
      await page.locator('.as-detail .as-chart-hour .as-nums summary').click();
      await page.locator('.as-detail .as-chart-hist .as-nums summary').click();
      await page.waitForFunction(() => document.querySelector('.as-detail .as-chart-hist .as-nums').open);
      const changed = JSON.parse(JSON.stringify(sample));
      changed.senders[0].messages = 777;
      changed.senders[0].answers.histogram = [9].concat(hist.slice(1));
      changed.senders[0].perHour = hours(30);
      st.answer = changed;
      assert.equal(await page.evaluate(() => window.AnalyticsAutomaticSenders.refresh()), true);
      const after = await page.evaluate(() => {
        const det = document.querySelector('.as-detail');
        const hist = det.querySelector('.as-chart-hist');
        return { histOpen: hist.querySelector('.as-nums').open, hourOpen: det.querySelector('.as-chart-hour .as-nums').open,
          dayOpen: det.querySelector('.as-chart-day .as-nums').open,
          focused: document.activeElement === hist.querySelector('.as-nums summary'),
          first: hist.querySelectorAll('.as-nums tr')[1].innerText.replace(/\s+/g, ' ').trim(), facts: /777 messages/.test(det.innerText) };
      });
      assert.deepEqual(after, { histOpen: true, hourOpen: true, dayOpen: false, focused: true, first: '0–5 s 9', facts: true });
    });

    // N2: the phone card rules stay on the list's own cells: a Numbers
    // table inside a detail stays a table (one line per row).
    for (const theme of ['light', 'dark']) {
      await check('375x560 ' + theme + ' N2: a Numbers table inside an open detail stays a table', async (page) => {
        await page.goto(BASE + '/#/analytics?tab=automatic-senders&bot=HarbourBot');
        await page.waitForSelector('.as-detail .as-chart-hist');
        await page.locator('.as-detail .as-chart-hist .as-nums summary').tap();
        await page.waitForFunction(() => document.querySelector('.as-detail .as-chart-hist .as-nums').open);
        const m = await page.evaluate(() => {
          const t = document.querySelector('.as-detail .as-chart-hist .as-nums table');
          const trs = [...t.querySelectorAll('tr')];
          const td = t.querySelector('td');
          const cs = getComputedStyle(td);
          return { rows: trs.length, maxRow: Math.max(...trs.map(tr => tr.getBoundingClientRect().height)), h: t.getBoundingClientRect().height,
            display: cs.display, trDisplay: getComputedStyle(trs[1]).display, border: cs.borderTopWidth + ' ' + cs.borderBottomWidth,
            sameLine: Math.abs(trs[1].children[0].getBoundingClientRect().top - trs[1].children[1].getBoundingClientRect().top) < 1 };
        });
        assert.equal(m.rows, 13);
        assert.equal(m.display, 'table-cell');
        assert.equal(m.trDisplay, 'table-row');
        assert.equal(m.border, '0px 0px', 'no card border on its cells');
        assert.equal(m.sameLine, true, 'label and value on one line');
        assert(m.maxRow <= 24, 'row height ' + m.maxRow);
        assert(m.h <= 13 * 24, 'table height ' + m.h);
        await noSidewaysScroll(page);
      }, { width: 375, height: 560, theme });
    }

    await check('F6: the Wardriving link follows a changed time window', async (page) => {
      await page.goto(BASE + '/#/analytics?tab=automatic-senders&window=7d');
      await page.waitForSelector('.as-wardriving a');
      await page.selectOption('#analyticsTimeWindow', '24h');
      await page.waitForFunction(() => /window=24h/.test(location.hash));
      await page.locator('.as-wardriving a').hover();
      assert.equal(await page.locator('.as-wardriving a').getAttribute('href'), '#/analytics?tab=wardriving&window=24h');
      await page.locator('.as-wardriving a').click();
      await page.waitForSelector('#analyticsTabs [data-tab="wardriving"].active');
      assert.equal((await hashParams(page)).window, '24h');
    });

    // #2081 point 2: a named sender listed only for its steady rhythm, whose
    // messages are no longer stored (the server's sender count is 0), said
    // "Posts every 5 min" beside "Messages 0" and "Channels —" while its run
    // held 10 messages (seen on real data in the v0.2.15 walk). Its row now
    // says what a row without a sender name says: the messages of its runs
    // ("in 2 runs" for two) and the run's channel and first repeater.
    const gone = Object.assign({}, base, {
      replyRule,
      totals: sample.totals,
      entries: [
        entry({ id: ID(21), groupId: ID(21), channelHash: '12', channelName: '#pulse', firstHop: '49321F', periodSec: 299, messages: 10, since: T(160), lastSeen: T(159), stoppedAt: T(158),
          senders: [{ name: 'Pulse Sender', messages: 3 }], samplePackets: [] }),
        entry({ id: ID(31), groupId: ID(30), channelHash: '34', channelName: '#tick', firstHop: 'AB12', periodSec: 600, messages: 11, since: T(150), lastSeen: T(149), stoppedAt: T(148), senders: [{ name: 'Tick Sender', messages: 2 }] }),
        entry({ id: ID(32), groupId: ID(30), channelHash: '34', channelName: '#tick', firstHop: 'AB12', periodSec: 600, messages: 12, since: T(140), lastSeen: T(139), stoppedAt: T(138), senders: [{ name: 'Tick Sender', messages: 2 }] }),
        entry({ id: ID(41), groupId: ID(40), channelHash: 'EE', firstHop: 'F9EA5E', periodSec: 3540, messages: 11, since: T(130), lastSeen: T(129), stoppedAt: T(128) }),
        entry({ id: ID(42), groupId: ID(40), channelHash: 'EE', firstHop: 'F9EA5E', periodSec: 3540, messages: 12, since: T(120), lastSeen: T(119), stoppedAt: T(118) }),
        entry({ id: ID(51), groupId: ID(50), channelHash: '56', channelName: '#beat', firstHop: 'CD34', periodSec: 900, messages: 60, since: T(110), lastSeen: T(60), stoppedAt: T(59), senders: [{ name: 'Beat Sender', messages: 60 }] }),
        entry({ id: ID(52), groupId: ID(50), channelHash: '56', channelName: '#beat', firstHop: 'CD34', periodSec: 900, messages: 60, since: T(50), lastSeen: T(2), running: true, senders: [{ name: 'Beat Sender', messages: 60 }] }),
      ],
      senders: [
        sender({ name: 'HarbourBot', messages: 504, answers: answers({ askers: 16 }) }),
        sender({ name: 'Pulse Sender', messages: 0, airtimeMs: 0, relayAirtimeMs: 0, channels: [], perDay: DAYS.map(date => ({ date, listed: 0, all: 100 })), perHour: hours(0).map(() => 0),
          lastSeen: '', samplePackets: [], steadyEntryIds: [ID(21)] }),
        sender({ name: 'Tick Sender', messages: 0, airtimeMs: 0, relayAirtimeMs: 0, channels: [], lastSeen: '', samplePackets: [], steadyEntryIds: [ID(31), ID(32)] }),
        // Messages still stored: its own count, as before.
        sender({ name: 'Beat Sender', messages: 40, channels: [{ hash: '56', name: '#beat', messages: 40, shareOfChannel: 0.3 }], steadyEntryIds: [ID(51), ID(52)] }),
      ],
    });
    for (const [width, height, theme] of [[1280, 800, 'light'], [1280, 800, 'dark'], [375, 560, 'light'], [375, 560, 'dark']]) {
      await check(`${width}x${height} ${theme} #2081: a steady sender whose messages are gone counts its runs, as a row without a sender name`, async (page) => {
        await openAnalytics(page);
        await page.waitForSelector('#analyticsTabs [data-tab="automatic-senders"]:not([hidden])');
        await tap(page, '#analyticsTabs [data-tab="automatic-senders"]');
        await page.waitForSelector('tr.as-row[data-key="n|Pulse Sender"]');
        const cells = key => page.locator(`tr.as-row[data-key="${key}"]`).evaluate(tr => ({
          what: tr.querySelector('.as-what').textContent.replace(/\s+/g, ' ').trim(),
          messages: [...tr.querySelector('.as-msgs').childNodes].map(n => n.textContent.trim()).filter(Boolean),
          channel: tr.querySelector('.as-channel').textContent.replace(/\s+/g, ' ').trim(),
        }));
        const pulse = await cells('n|Pulse Sender');
        const tick = await cells('n|Tick Sender');
        const noName = await cells('g|g|' + ID(40));
        assert.match(pulse.what, /Posts every 5 min/);
        assert.deepEqual(pulse.messages, ['10'], 'one run of 10 messages');
        assert.equal(pulse.channel, '#pulsefirst repeater 49321F', 'the run\'s channel, then its first repeater on a line of its own');
        // Two runs: the words of the row without a sender name, the same counts.
        assert.deepEqual(noName.messages, ['23', 'in 2 runs']);
        assert.deepEqual(tick.messages, noName.messages);
        assert.equal(tick.channel, '#tickfirst repeater AB12');
        // A sender that answers commands, and a steady one whose messages are
        // still stored, keep their own count and channels.
        assert.deepEqual((await cells('n|HarbourBot')).messages, ['504']);
        const beat = await cells('n|Beat Sender');
        assert.deepEqual(beat.messages, ['40']);
        assert.match(beat.channel, /^#beat/);
        assert.match(beat.channel, /30 % of the channel/);
        // The detail keeps the count of the period, beside its (empty) charts.
        await tap(page, '.as-toggle[data-key="n|Pulse Sender"]');
        await page.waitForSelector('.as-detail[data-key="n|Pulse Sender"]');
        const facts = await page.locator('.as-detail[data-key="n|Pulse Sender"]').innerText();
        assert.match(facts, /\b0 messages\b/, 'the detail says 0 messages stored');
        assert.doesNotMatch(facts, /\b10 messages (in|since)\b/, 'not the runs\' count for the period');
        assert.match(facts, /10 messages/, 'the run still says its 10 messages');
        await noSidewaysScroll(page);
      }, { width, height, theme, answer: gone });
    }

    // #2099: a steady sender whose messages are gone, with runs on two
    // channels (11 messages on #pulse and 12 on #tick), counts both (23) and
    // now names both; its first repeater belongs to one of them, so it is not
    // shown. One group looks as before. Three channels: two and "+1 more".
    const twin = Object.assign({}, gone, {
      entries: [
        entry({ id: ID(61), groupId: ID(61), channelHash: '12', channelName: '#pulse', firstHop: '49321F', periodSec: 299, messages: 11, since: T(160), lastSeen: T(159), stoppedAt: T(158), senders: [{ name: 'Twin Sender', messages: 2 }] }),
        entry({ id: ID(62), groupId: ID(62), channelHash: '34', channelName: '#tick', firstHop: 'AB12', periodSec: 600, messages: 12, since: T(150), lastSeen: T(149), stoppedAt: T(148), senders: [{ name: 'Twin Sender', messages: 2 }] }),
        entry({ id: ID(63), groupId: ID(63), channelHash: '12', channelName: '#pulse', firstHop: '49321F', periodSec: 299, messages: 10, since: T(140), lastSeen: T(139), stoppedAt: T(138), senders: [{ name: 'Solo Sender', messages: 2 }] }),
        entry({ id: ID(64), groupId: ID(64), channelHash: '12', channelName: '#pulse', firstHop: '49321F', periodSec: 299, messages: 9, since: T(130), lastSeen: T(129), stoppedAt: T(128), senders: [{ name: 'Trio Sender', messages: 2 }] }),
        entry({ id: ID(65), groupId: ID(65), channelHash: '34', channelName: '#tick', firstHop: 'AB12', periodSec: 600, messages: 8, since: T(120), lastSeen: T(119), stoppedAt: T(118), senders: [{ name: 'Trio Sender', messages: 2 }] }),
        entry({ id: ID(66), groupId: ID(66), channelHash: '56', channelName: '#beat', firstHop: 'CD34', periodSec: 900, messages: 7, since: T(110), lastSeen: T(109), stoppedAt: T(108), senders: [{ name: 'Trio Sender', messages: 2 }] }),
      ],
      senders: [
        sender({ name: 'Twin Sender', messages: 0, airtimeMs: 0, relayAirtimeMs: 0, channels: [], lastSeen: '', samplePackets: [], steadyEntryIds: [ID(61), ID(62)] }),
        sender({ name: 'Solo Sender', messages: 0, airtimeMs: 0, relayAirtimeMs: 0, channels: [], lastSeen: '', samplePackets: [], steadyEntryIds: [ID(63)] }),
        sender({ name: 'Trio Sender', messages: 0, airtimeMs: 0, relayAirtimeMs: 0, channels: [], lastSeen: '', samplePackets: [], steadyEntryIds: [ID(64), ID(65), ID(66)] }),
      ],
    });
    for (const [width, height] of [[1280, 800], [375, 560]]) {
      await check(`${width}x${height} #2099: a steady sender on two channels names both, and the first repeater only for one channel`, async (page) => {
        await openAnalytics(page);
        await page.waitForSelector('#analyticsTabs [data-tab="automatic-senders"]:not([hidden])');
        await tap(page, '#analyticsTabs [data-tab="automatic-senders"]');
        await page.waitForSelector('tr.as-row[data-key="n|Twin Sender"]');
        const cell = key => page.locator(`tr.as-row[data-key="${key}"] .as-channel`).evaluate(td => ({
          text: td.textContent.replace(/\s+/g, ' ').trim(),
          names: [...td.querySelectorAll('bdi')].map(b => b.textContent),
          more: [...td.querySelectorAll('button.as-more-channels')].map(b => [b.textContent, b.getAttribute('aria-label')]),
          hop: !!td.querySelector('.as-hop') && td.querySelector('.as-hop').textContent.trim() !== '',
          inside: td.scrollWidth <= td.clientWidth + 1,
        }));
        const two = await cell('n|Twin Sender');
        assert.deepEqual(two.names, ['#tick', '#pulse'], 'both channels, the newest first');
        assert.equal(two.hop, false, 'no first repeater for two channels');
        assert.doesNotMatch(two.text, /49321F|AB12|first repeater/);
        assert.deepEqual(two.more, []);
        assert.equal(two.inside, true, 'the cell holds its content');
        const msgs = await page.locator('tr.as-row[data-key="n|Twin Sender"] .as-msgs').evaluate(td => [...td.childNodes].map(n => n.textContent.trim()).filter(Boolean));
        assert.deepEqual(msgs, ['23', 'in 2 runs'], 'the count of both');
        // One group: as before.
        const solo = await cell('n|Solo Sender');
        assert.equal(solo.text, '#pulsefirst repeater 49321F');
        // Three channels: two names and "+1 more", which is a button for the row.
        const trio = await cell('n|Trio Sender');
        assert.deepEqual(trio.names, ['#beat', '#tick']);
        assert.deepEqual(trio.more, [['+1 more', '+1 more channel: Show details of \u2068Trio Sender\u2069']]);
        assert.equal(trio.hop, false);
        await tap(page, 'tr.as-row[data-key="n|Twin Sender"] .as-toggle');
        await page.waitForSelector('.as-detail[data-key="n|Twin Sender"]');
        const det = await page.locator('.as-detail[data-key="n|Twin Sender"]').innerText();
        assert.ok(/#pulse/.test(det) && /#tick/.test(det) && /49321F/.test(det) && /AB12/.test(det), 'the detail names each channel with its first repeater');
        await noSidewaysScroll(page);
      }, { width, height, theme: 'light', answer: twin });
    }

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
