/** #1645 M2: Analytics › Automatic senders. Real taps from a cold start at
 * 1280x800 and 375x560, light and dark, with /api/config/client patched to
 * say the feature is on and a contract-shaped answer routed by Playwright
 * (a sender with five runs on one channel and first repeater, a hostile
 * name); then the real local server as-is, where the feature is off by
 * default: no tab, no request, and a deep link says so without asking.
 * Also deep links (as, asstate), the keyboard, warming up (a link keeps its
 * run), truncated and a 404; a flood and a scoped sender behind one
 * repeater as two rows; a detail opened near the bottom of a phone screen
 * scrolled into view. #1735: a mixed route labelled, direction marks out of
 * the More button's name, a joined emoji kept whole at the cap, and a
 * link kept while warming up says to reload. #1794: How it is found says
 * a decrypted channel has one row per sender name. External requests are
 * blocked in Chromium.
 */
'use strict';
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const path = require('node:path');
const BASE = process.env.BASE_URL || 'http://localhost:3000';
assert(['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname), 'local server required');

const key = (prefix, fill) => prefix + fill.repeat(31);
const ID = n => String(n).padStart(32, '0');
const hostileName = '<img src=x onerror="window.__asXss=1">';
const hr = 3600e3;
const now = Date.now();
const T = hoursAgo => new Date(now - hoursAgo * hr).toISOString().replace(/\.\d+Z$/, 'Z');
function entry(o) {
  return Object.assign({ id: ID(1), channelHash: '22', heardDirectly: false, firstHop: '68CE', periodSec: 600, jitterSec: 1,
    messages: 40, typicalBytes: 99, since: T(100), lastSeen: T(90), running: false, breaks: 0, samplePackets: [] }, o);
}
const sample = {
  warmingUp: false, coverageFrom: T(190), generatedAt: T(0), truncated: false, coverageReduced: false,
  rule: { minPeriodSec: 60, maxPeriodSec: 3600, minPulses: 8, maxChance: 0.01, excludedHashes: ['81'] },
  entries: [
    entry({ id: ID(5), channelHash: 'EE', firstHop: 'F9EA5E', periodSec: 3540, messages: 30, since: T(40), lastSeen: T(1), running: true, breaks: 1,
      senders: [{ name: hostileName, messages: 12 }, { name: 'A very long sender name that the page must cut short', messages: 9 }],
      samplePackets: ['a1b2c3d4e5f60718', 'b2c3d4e5f6071829'] }),
    entry({ id: ID(9), channelHash: '7F', channelName: '#weather', firstHop: '68CE', firstHopNode: { publicKey: key('68', 'ce'), name: 'RPT-Hill' },
      periodSec: 1800, messages: 312, since: T(180), lastSeen: T(2), running: true, senders: [{ name: 'WX-Station', messages: 312 }] }),
    entry({ id: ID(4), channelHash: 'EE', firstHop: 'F9EA5E', periodSec: 3560, messages: 12, since: T(80), lastSeen: T(60), stoppedAt: T(59) }),
    entry({ id: ID(3), channelHash: 'EE', firstHop: 'F9EA5E', periodSec: 3540, messages: 14, since: T(110), lastSeen: T(90), stoppedAt: T(89) }),
    entry({ id: ID(7), channelHash: '22', heardDirectly: true, firstHop: '', periodSec: 300, messages: 287, since: T(150), lastSeen: T(95), stoppedAt: T(94) }),
    entry({ id: ID(2), channelHash: 'EE', firstHop: 'F9EA5E', periodSec: 3540, messages: 10, since: T(140), lastSeen: T(120), stoppedAt: T(119) }),
    entry({ id: ID(1), channelHash: 'EE', firstHop: 'F9EA5E', periodSec: 3540, messages: 9, since: T(175), lastSeen: T(155), stoppedAt: T(154) }),
    entry({ id: ID(8), channelHash: '22', firstHop: '0284', periodSec: 600, messages: 46, since: T(170), lastSeen: T(169), stoppedAt: T(168) }),
  ],
};
const flat = s => s.replace(/\s+/g, ' ');

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  let passed = 0;
  async function check(name, run, opts = {}) {
    const { width = 1280, height = 800, theme = 'light', answer = sample, on = true, status = 200 } = opts;
    const ctx = await browser.newContext({ viewport: { width, height }, hasTouch: true, isMobile: width <= 640 });
    const calls = [];
    const errors = [];
    await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1|\[::1\])/i, route => route.abort());
    if (on) {
      // The real client config, with the feature switched on.
      await ctx.route(url => url.pathname === '/api/config/client', async route => {
        const res = await route.fetch();
        const body = await res.json();
        body.automaticSenders = true;
        await route.fulfill({ response: res, json: body });
      });
    }
    await ctx.route(url => url.pathname === '/api/analytics/automatic-senders', route => {
      calls.push(route.request().url());
      if (!on) return route.continue();
      return status === 200 ? route.fulfill({ json: answer }) : route.fulfill({ status, json: { error: 'x' } });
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
      await run(page, calls);
      assert.deepEqual(errors, [], 'page errors');
      passed++;
      console.log('  ✓ ' + name);
    } finally { await ctx.close(); }
  }
  const tap = (page, selector) => page.locator(selector).first().tap();
  const hashParams = page => page.evaluate(() => Object.fromEntries(new URLSearchParams(location.hash.split('?')[1] || '')));

  // The desktop nav (Priority+) moves links between its strip and More as
  // it fills in, shortly after MeshConfigReady, so a branch picked from one
  // instant isVisible() could tap a link that was just moved (review of PR
  // 1698, F3). Wait until the link has stayed where it is for a second.
  async function navSettled(page) {
    await page.waitForFunction(() => {
      const a = document.querySelector('.nav-links a[data-route="analytics"]');
      const where = a && a.getClientRects().length && getComputedStyle(a).visibility !== 'hidden' ? 'strip' : 'more';
      const s = window.__asNavSettle || (window.__asNavSettle = { where: '', since: 0 });
      const t = performance.now();
      if (s.where !== where) { s.where = where; s.since = t; return false; }
      return t - s.since >= 1000;
    }, null, { polling: 50, timeout: 15000 });
  }
  // One locator for both places: the strip link, or its copy in More.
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
          const r = e.getBoundingClientRect();
          return r.width && (r.right > Math.min(innerWidth, wrap.getBoundingClientRect().right) + 0.5 || r.left < -0.5);
        }).map(e => e.className || e.tagName).slice(0, 5),
      };
    });
    assert(out.page === 0 && out.outside.length === 0, 'sideways overflow ' + JSON.stringify(out));
  }

  try {
    for (const [width, height] of [[1280, 800], [375, 560]]) {
      for (const theme of ['light', 'dark']) {
        await check(`${width}x${height} ${theme}: cold taps, one row per sender or channel and first repeater, runs, one request`, async (page, calls) => {
          await openAnalytics(page);
          await page.waitForSelector('#analyticsTabs [data-tab="automatic-senders"]:not([hidden])');
          await tap(page, '#analyticsTabs [data-tab="automatic-senders"]');
          await page.waitForSelector('.as-table');
          assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
          const root = page.locator('.as-an');
          assert.equal(await page.locator('#analyticsTabs [data-tab="automatic-senders"]').innerText(), 'Bots');
          assert.equal(await root.locator('.as-title').innerText(), 'Bots');
          const text = flat(await root.innerText());
          // #1804 M2: this answer has no replyRule (an older server): the
          // steady list as before, with a note that says why.
          for (const t of ['Senders that answer commands, and channel messages that arrive at a steady rhythm', 'what was measured, not who sends',
            'This server does not report senders that answer commands yet', 'Seen since', 'a restart rebuilds it from the packets the server holds',
            'the time window above do not apply here', 'Running (2)', 'All (4)']) {
            assert(text.includes(t), 'missing ' + t + ' in ' + text);
          }
          // All is the default: four rows, the five runs of EE/F9EA5E are one.
          assert.deepEqual(await root.locator('tr.as-row').evaluateAll(trs => trs.map(tr => tr.dataset.id)),
            [ID(5), ID(9), ID(7), ID(8)]);
          const ee = flat(await root.locator(`tr.as-row[data-id="${ID(5)}"]`).innerText());
          for (const t of ['hash EE', 'F9EA5E', '59 min', '75', 'in 5 runs', 'running, 1 break']) assert(ee.includes(t), 'missing ' + t + ' in ' + ee);
          const wx = flat(await root.locator(`tr.as-row[data-id="${ID(9)}"]`).innerText());
          for (const t of ['#weather', 'WX-Station', 'RPT-Hill', '(68CE)', '30 min']) assert(wx.includes(t), 'missing ' + t + ' in ' + wx);
          assert(flat(await root.locator(`tr.as-row[data-id="${ID(7)}"]`).innerText()).includes('heard directly'));
          assert.equal(await root.locator(`a[href="#/nodes/${key('68', 'ce')}"]`).count(), 1);
          assert(!/\bbot\b/i.test(flat(await root.locator('table').innerText())), 'a row calls its sender a bot');
          // #1794: How it is found says what a row stands for on a decrypted channel.
          await tap(page, '.as-how > summary');
          const how = flat(await root.locator('.as-how').innerText());
          for (const t of ['On a channel decrypted here, a row is one sender name on that channel', 'the one that relayed most of its messages first',
            'On a channel not decrypted here, two senders behind the same repeater may not be found']) {
            assert(how.includes(t), 'missing ' + t + ' in ' + how);
          }
          await noSidewaysScroll(page);
          await tap(page, '.as-how > summary');
          if (width <= 640) {
            const small = await root.evaluate(e => [...e.querySelectorAll('button, summary')].filter(b => b.getBoundingClientRect().height && b.getBoundingClientRect().height < 31.5).map(b => b.textContent));
            assert.deepEqual(small, [], 'touch targets too small');
            const toggles = await root.evaluate(e => [...e.querySelectorAll('.as-toggle')].map(b => b.getBoundingClientRect().height));
            assert(toggles.every(hh => hh >= 43.5), 'More under 44px: ' + toggles);
          }
          if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.SCREENSHOT_DIR, `1645-${width}-${theme}-list.png`), fullPage: true });

          // Running: two rows, in the URL.
          await tap(page, '.as-filter-btn[data-state="running"]');
          await page.waitForFunction(() => document.querySelectorAll('tr.as-row').length === 2);
          assert.equal((await hashParams(page)).asstate, 'running');
          assert.equal(await page.locator('.as-filter-btn[data-state="running"]').getAttribute('aria-pressed'), 'true');

          // More on the 59-minute sender: its runs, its senders as text.
          await tap(page, `.as-toggle[data-id="${ID(5)}"]`);
          await page.waitForSelector('.as-detail');
          assert.equal((await hashParams(page)).as, ID(5));
          assert.deepEqual(await root.locator('.as-run').evaluateAll(lis => lis.map(li => li.dataset.id)), [ID(5), ID(4), ID(3), ID(2), ID(1)]);
          const det = flat(await root.locator('.as-detail').innerText());
          // Names are cut at 32 characters (31 and an ellipsis).
          for (const t of ['5 runs, newest first', 'give or take 1 s', 'mostly 99 bytes', hostileName.slice(0, 31) + '…', 'A very long sender name that th…']) {
            assert(det.includes(t), 'missing ' + t + ' in ' + det);
          }
          assert.equal(await root.locator('img').count(), 0, 'a name was parsed as HTML');
          assert.equal(await page.evaluate(() => window.__asXss), undefined);
          assert.equal(await root.locator('a[href="#/packets/a1b2c3d4e5f60718"]').count(), 1);
          await noSidewaysScroll(page);
          if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.SCREENSHOT_DIR, `1645-${width}-${theme}-runs.png`), fullPage: true });

          // An earlier run: selected, in the URL, its own facts.
          await tap(page, `.as-run[data-id="${ID(3)}"] .as-run-btn`);
          await page.waitForSelector(`.as-run[data-id="${ID(3)}"][aria-current="true"]`);
          assert.equal((await hashParams(page)).as, ID(3));
          // A run without a sender name: one neutral text (PR 1846 F2).
          assert.equal(await root.locator('.as-detail .as-senders').innerText(), 'No sender name.');
          // A packet link opens the packet.
          await tap(page, `.as-run[data-id="${ID(5)}"] .as-run-btn`);
          await tap(page, '.as-detail a[href="#/packets/a1b2c3d4e5f60718"]');
          await page.waitForFunction(() => location.hash.indexOf('#/packets/a1b2c3d4e5f60718') === 0);
          assert.equal(calls.length, 1, 'one request for the whole visit: ' + calls.join(', '));
          // The line on #wardriving leads to the Wardriving tab.
          await page.goBack();
          await tap(page, '.as-wardriving a');
          await page.waitForSelector('#analyticsTabs [data-tab="wardriving"].active');
          await page.waitForFunction(() => /Wardriving \(#wardriving\)/.test(document.querySelector('#analyticsContent').innerText));
        }, { width, height, theme });
      }
    }

    await check('deep link opens a stopped run under All; keyboard keeps focus; another tab drops the keys', async (page) => {
      await page.goto(BASE + `/#/analytics?tab=automatic-senders&asstate=running&as=${ID(8)}`);
      await page.waitForSelector(`.as-run[data-id="${ID(8)}"][aria-current="true"]`);
      const p = await hashParams(page);
      assert.equal(p.asstate, undefined, 'a stopped selection widens Running to All');
      assert.equal(p.as, ID(8));
      await page.locator(`.as-toggle[data-id="${ID(8)}"]`).focus();
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => !document.querySelector('.as-detail'));
      assert.equal(await page.evaluate(() => document.activeElement.dataset.id), ID(8), 'focus stays on the toggle');
      assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-expanded')), 'false');
      assert.equal((await hashParams(page)).as, undefined);
      await page.locator('#analyticsTabs [data-tab="wardriving"]').click();
      await page.waitForFunction(() => /tab=wardriving/.test(location.hash));
      await page.goto(BASE + `/#/analytics?tab=automatic-senders&as=${ID(9)}&asstate=running`);
      await page.waitForSelector(`.as-run[data-id="${ID(9)}"][aria-current="true"]`);
      await page.locator('#analyticsTabs [data-tab="wardriving"]').click();
      await page.waitForFunction(() => /tab=wardriving/.test(location.hash));
      const q = await hashParams(page);
      assert.equal(q.as, undefined);
      assert.equal(q.asstate, undefined);
    });

    // F1: the reviewer's probe, two running senders on 22/68CE, every 600 s
    // unscoped and every 420 s scoped.
    const twoSenders = Object.assign({}, sample, { entries: [
      entry({ id: ID(21), routeClass: 'flood', periodSec: 600, messages: 1200, since: T(30), lastSeen: T(0.1), running: true }),
      entry({ id: ID(22), routeClass: 'tflood', periodSec: 420, messages: 300, since: T(20), lastSeen: T(0.2), running: true }),
    ] });
    for (const [width, height] of [[1280, 800], [375, 560]]) {
      await check(`${width}x${height}: a scoped and an unscoped sender behind one repeater are two rows`, async (page) => {
        await page.goto(BASE + '/#/analytics?tab=automatic-senders');
        await page.waitForSelector('.as-table');
        const rows = page.locator('tr.as-row');
        assert.deepEqual(await rows.evaluateAll(trs => trs.map(tr => tr.dataset.id)), [ID(21), ID(22)]);
        const a = flat(await rows.nth(0).innerText());
        const b = flat(await rows.nth(1).innerText());
        assert(a.includes('10 min') && !/scoped/.test(a), a);
        assert(b.includes('7 min') && b.includes('scoped'), b);
        assert(flat(await page.locator('.as-states').innerText()).includes('Running (2)'));
        assert(/, scoped$/.test(await page.locator(`.as-toggle[data-id="${ID(22)}"]`).getAttribute('aria-label')));
        await noSidewaysScroll(page);
        if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.SCREENSHOT_DIR, `1645-${width}-scoped.png`), fullPage: true });
      }, { width, height, answer: twoSenders });
    }

    // #1735 R1-R3: a mixed route is labelled; direction marks leave the
    // More button's name; a long name keeps its joined emoji whole.
    const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';
    const leftovers = Object.assign({}, sample, { entries: [
      entry({ id: ID(31), routeClass: 'tflood', periodSec: 600, since: T(30), lastSeen: T(0.1), running: true, channelName: '#x\u2069\u202Eafter-pdi' }),
      entry({ id: ID(32), routeClass: 'mixed', periodSec: 1200, since: T(30), lastSeen: T(0.2), running: true, channelName: '#' + 'a'.repeat(29) + family + 'tail' }),
    ] });
    for (const [width, height] of [[1280, 800], [375, 560]]) {
      await check(`${width}x${height}: #1735 a mixed route says route unclear, marks leave the label, a joined emoji stays whole`, async (page) => {
        await page.goto(BASE + '/#/analytics?tab=automatic-senders');
        await page.waitForSelector('.as-table');
        const mixed = page.locator(`tr.as-row[data-id="${ID(32)}"]`);
        const cellText = await mixed.locator('.as-channel').innerText();
        assert(/route unclear/.test(await mixed.locator('.as-sender').innerText()), await mixed.innerText());
        assert(cellText.includes('#' + 'a'.repeat(29) + family + '…'), JSON.stringify(cellText));
        const mixedLabel = await mixed.locator('.as-toggle').getAttribute('aria-label');
        assert(mixedLabel.includes('\u2068#' + 'a'.repeat(29) + family + '…\u2069, route unclear'), JSON.stringify(mixedLabel));
        const scopedLabel = await page.locator(`.as-toggle[data-id="${ID(31)}"]`).getAttribute('aria-label');
        assert.equal(scopedLabel, 'Show details and runs of \u2068#xafter-pdi\u2069, scoped');
        await noSidewaysScroll(page);
        if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.SCREENSHOT_DIR, `1735-${width}-leftovers.png`), fullPage: true });
      }, { width, height, answer: leftovers });
    }

    await check('375x560: More on the last card shows the start of its detail above the bottom nav', async (page) => {
      await page.goto(BASE + '/#/analytics?tab=automatic-senders');
      await page.waitForSelector('.as-table');
      await tap(page, `.as-toggle[data-id="${ID(8)}"]`);
      await page.waitForSelector('.as-detail');
      await page.waitForFunction(() => {
        const d = document.querySelector('.as-detail').getBoundingClientRect();
        const nav = document.querySelector('[data-bottom-nav]');
        const bottom = nav && nav.getClientRects().length ? nav.getBoundingClientRect().top : innerHeight;
        return d.top >= 0 && d.top + 40 <= bottom;
      }, null, { timeout: 3000 });
    }, { width: 375, height: 560 });

    await check('an unknown id leaves the URL', async (page) => {
      await page.goto(BASE + '/#/analytics?tab=automatic-senders&as=' + 'f'.repeat(32));
      await page.waitForSelector('.as-table');
      await page.waitForFunction(() => !/[?&]as=/.test(location.hash));
      assert.equal(await page.locator('.as-detail').count(), 0);
    });

    await check('375x560: warming up, truncated and coverage reduced say so; a link to a run not rebuilt yet keeps it', async (page) => {
      await page.goto(BASE + '/#/analytics?tab=automatic-senders&as=' + 'f'.repeat(32));
      await page.waitForSelector('.as-table');
      assert.equal((await hashParams(page)).as, 'f'.repeat(32), 'as dropped while warming up');
      assert.equal(await page.locator('.as-detail').count(), 0);
      const notes = await page.locator('.as-warn').allInnerTexts();
      assert.equal(notes.length, 5, JSON.stringify(notes));
      // #1735 R4: the kept link says how to open it. #1804: an older server first.
      assert(/does not report senders that answer commands/.test(notes[0]) && /rebuilding/.test(notes[1]) && /Reload in a minute to open the linked run/.test(notes[2]) && /full/.test(notes[3]) && /limit/.test(notes[4]), JSON.stringify(notes));
      await noSidewaysScroll(page);
    }, { width: 375, height: 560, answer: Object.assign({}, sample, { warmingUp: true, truncated: true, coverageReduced: true }) });

    await check('an empty list says how far back it looked', async (page) => {
      await page.goto(BASE + '/#/analytics?tab=automatic-senders');
      await page.waitForSelector('.as-empty');
      assert(/No channel messages at a steady rhythm seen since/.test(await page.locator('.as-empty').innerText()));
    }, { answer: Object.assign({}, sample, { entries: [] }) });

    await check('a 404 says so after one request', async (page, calls) => {
      await page.goto(BASE + '/#/analytics?tab=automatic-senders');
      await page.waitForSelector('.as-error');
      assert.equal(await page.locator('.as-error').innerText(), 'The Bots tab is switched off on this server.');
      await page.waitForTimeout(1500);
      assert.equal(calls.length, 1, 'requests: ' + calls.join(', '));
    }, { status: 404 });

    // The real local server: off by default.
    for (const [width, height] of [[1280, 800], [375, 560]]) {
      await check(`${width}x${height} real server, off: no tab, no request; a deep link says so`, async (page, calls) => {
        await openAnalytics(page);
        assert.equal(await page.evaluate(() => window.MC_AUTOMATIC_SENDERS), false);
        assert.equal(await page.locator('#analyticsTabs [data-tab="automatic-senders"]').isHidden(), true, 'tab shown while off');
        await page.goto(BASE + '/#/analytics?tab=automatic-senders');
        await page.waitForSelector('.as-off');
        assert.equal(await page.locator('.as-off').innerText(), 'The Bots tab is not switched on for this site.');
        await page.waitForTimeout(1000);
        assert.equal(calls.length, 0, 'requests while off: ' + calls.join(', '));
      }, { width, height, on: false });
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed`);
})().catch(e => { console.error(e); process.exit(1); });
