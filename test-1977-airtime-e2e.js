'use strict';
/* #1977: Analytics › Airtime, to everyone or along a known route.
 *
 * Two Go servers of its own on migrated copies of the fixture with
 * test-fixtures/seed-1966-airtime-groups.sql and
 * test-fixtures/seed-1977-airtime-route.sql (a prefix that asks most often
 * along a known route with little airtime, beside the #1966 seed's prefix
 * that asks by flood):
 *   A  nodeBlacklist on the #1966 seed's hidden node (groups on);
 *   B  analytics.airtimeGroups.enabled false.
 * Checks:
 *   - the endpoint's fetching by route and its senders and receivers equal
 *     an independent count of A's rows (scripts/airtime-groups-check-1966.js);
 *   - 1280x800 and 375x560, light and dark: the intro is one sentence and a
 *     figure is on the first screen, above the bottom bar, without
 *     scrolling; the route block as the page's own model gives it, with the
 *     undercount and no share of airtime by route; the advice; Requests and
 *     answers with two figures per packet; Who by airtime from the walk
 *     (the flood asker first, the busier known-route asker after it, the
 *     number of requests in each row); the warnings in How it is counted;
 *     no sideways scroll; one share request; no page error; screenshots
 *     when E2E_SCREENSHOT_DIR is set;
 *   - part 3, the hours of the day: in each case's time zone (UTC+1, a
 *     half-hour zone, UTC−5 and UTC), the heading names the offset, the
 *     words say how the hours are shifted (summer time only where the zone
 *     has it), the sentences on which parts follow the time of day (over
 *     seven days, read by screen readers), the scale line, an axis without
 *     "24", 24 columns, and the table for screen readers equal the page's
 *     own model of the answer; Asia/Tokyo over 24 hours: no summer-time
 *     sentence and, too thin, no sentence on the parts;
 *   - B: the tab without groups, Who from the Requests answer by airtime.
 *
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-1977-airtime-e2e.js
 *
 * E2E_PORT_BASE (default 19770) is the first port tried; E2E_FIXTURE_DB is
 * the fixture to copy.
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();
process.env.E2E_PORT_BASE = process.env.E2E_PORT_BASE || '19770';
const { requiredFile, stop, startServer } = require('./tests/e2e-1055-live');
const { countGroups, compare } = require('./scripts/airtime-groups-check-1966');

const sql = (db, q) => execFileSync('sqlite3', ['-cmd', '.timeout 5000', db, q]).toString().trim();
const SEEDS = ['test-fixtures/seed-1966-airtime-groups.sql', 'test-fixtures/seed-1977-airtime-route.sql'];
const HIDDEN_KEY = 'd21966e2e0000000000000000000000000000000000000000000000000000002';
const SHARE = '/api/analytics/relay-airtime-share';
const INTRO = 'What uses the airtime in the mesh, who asks for it, and which repeaters spend the most of it passing packets on for others.';

(async () => {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1977-'));
  const shots = process.env.E2E_SCREENSHOT_DIR || '';
  let A, B, browser, passed = 0;
  const next = srv => { process.env.E2E_PORT_BASE = String(Number(new URL(srv.base).port) + 1); };
  try {
    A = await startServer(serverBin, path.join(scratch, 'a'), undefined, SEEDS, { nodeBlacklist: [HIDDEN_KEY] });
    next(A);
    B = await startServer(serverBin, path.join(scratch, 'b'), undefined, SEEDS, { analytics: { airtimeGroups: { enabled: false } } });
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });

    async function check(name, run, opts = {}) {
      const { width = 1280, height = 800, theme = 'light', base = A.base, timezoneId } = opts;
      const ctx = await browser.newContext({ viewport: { width, height }, hasTouch: width <= 640, isMobile: width <= 640, timezoneId });
      await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1|\[::1\])/i, route => route.abort());
      await ctx.addInitScript(t => {
        localStorage.setItem('meshcore-theme', t);
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
          .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      }, theme);
      const page = await ctx.newPage();
      const errors = [];
      const shares = [];
      page.on('pageerror', e => errors.push(e.message));
      page.on('response', async r => {
        const u = new URL(r.url());
        if (u.pathname !== SHARE) return;
        const entry = { window: u.searchParams.get('window') || '', status: r.status() };
        shares.push(entry);
        try { entry.json = await r.json(); } catch (_) { /* aborted */ }
      });
      page.setDefaultTimeout(20000);
      try {
        await run(page, { base, shares, width, height, theme });
        assert.deepEqual(errors, [], 'page errors');
        passed++;
        console.log('  ✓ ' + name);
      } finally { await ctx.close(); }
    }

    // The hours box as drawn, beside the page's own model of the answer in
    // this browser's zone (offset and summer time from the Bots tab's
    // helpers, as the page reads them); the shared checks: the zone words,
    // the sentence on the parts, the scale line, the axis, 24 columns, the
    // table for screen readers and the fit.
    async function hoursOf(page, answer) {
      const hours = await page.evaluate(() => {
        const box = document.querySelector('.air-g-hours');
        const pattern = box.querySelector('.air-g-hour-pattern');
        return {
          heading: box.querySelector('h5').textContent,
          zone: box.querySelector('.air-g-hour-zone').textContent,
          pattern: pattern ? pattern.textContent : null,
          patternHidden: pattern ? !!pattern.closest('[aria-hidden="true"]') : null,
          scale: box.querySelector('.air-g-hour-scale').textContent,
          axis: [...box.querySelectorAll('.air-g-hour-axis span')].map(t => t.textContent),
          columns: box.querySelectorAll('.air-g-hour').length,
          rows: [...box.querySelectorAll('.air-g-sr tbody tr')].map(r => [...r.children].map(c => c.textContent)),
          width: box.getBoundingClientRect().right <= innerWidth,
        };
      });
      const hm = await page.evaluate(a => {
        const AS = window.AnalyticsAutomaticSenders;
        return window.AnalyticsAirtimeGroups.hoursModel(a.groups, AS.offsetMinutes(), AS.summerTime());
      }, answer);
      assert.equal(hours.zone, hm.zone);
      assert.equal(hours.pattern, hm.pattern || null, 'the sentence on the parts is the model\'s');
      if (hours.pattern) assert.equal(hours.patternHidden, false, 'screen readers read it');
      assert.equal(hours.scale, hm.scale);
      assert.match(hours.scale, /^Column height: the airtime in that hour on a day with data; the tallest column is .+\.$/);
      assert.deepEqual(hours.axis.filter(Boolean), ['00', '06', '12', '18'], 'no 24 on the axis');
      assert.equal(hours.axis.length, 24);
      assert.equal(hours.columns, 24);
      assert.deepEqual(hours.rows, hm.columns.map(c => [c.hour + ':00', c.text].concat(c.texts)), 'the table is the model');
      assert(hours.width, 'the chart fits');
      return { hours, hm };
    }

    const drawn = page => page.waitForFunction(() => document.querySelectorAll('.air-an-part').length >= 3 &&
      !document.querySelector('.air-an-loading') && !document.querySelector('.air-an-error'));

    await check('the endpoint\'s route split, senders and receivers agree with an independent count', async () => {
      const answer = await (await fetch(A.base + SHARE + '?window=7d')).json();
      const db = path.join(scratch, 'a', 'fixture.db');
      const mine = countGroups(db, { window: '7d', blacklist: [HIDDEN_KEY] });
      assert.deepEqual(compare(mine, answer), []);
      const f = answer.groups.fetch;
      // The rest, counted: the same count on a copy without this suite's
      // seed. The fixture's own fetching is in it when CI's preparation
      // (scripts/prepare-e2e-fixture.sh) has moved it into the week, and
      // not on the raw fixture; nothing about it is written down here.
      const rest = path.join(scratch, 'a-without-1977.db');
      fs.copyFileSync(db, rest);
      sql(rest, 'DELETE FROM observations WHERE transmission_id BETWEEN 1977000 AND 1977999; DELETE FROM transmissions WHERE id BETWEEN 1977000 AND 1977999;');
      const without = countGroups(rest, { window: '7d', blacklist: [HIDDEN_KEY] });
      const seeded = Number(sql(db, 'SELECT COUNT(*) FROM transmissions WHERE id BETWEEN 1977000 AND 1977999 AND payload_type IN (0, 1)'));
      const seededReqs = Number(sql(db, 'SELECT COUNT(*) FROM transmissions WHERE id BETWEEN 1977000 AND 1977999 AND payload_type = 0'));
      assert(seeded === 770 && seededReqs === 700, `the seed's rows: ${seeded}, ${seededReqs} REQ`);
      assert(f.flood.packets > 0 && f.direct.packets === without.direct.packets + seeded,
        `every seeded packet along a known route, beside the rest's ${without.direct.packets}: ` + JSON.stringify(f.direct));
      assert.equal(f.flood.packets, without.flood.packets, 'the seed adds nothing by flood');
      assert.equal(f.flood.packets + f.direct.packets, answer.rows.filter(r => [0, 1, 7].includes(r.type)).reduce((a, r) => a + r.count, 0), 'every fetching packet in one part');
      const asked = p => without.allSenders.find(a => a.prefix === p) || { requests: 0, score: 0 };
      const flood = f.senders.find(s => s.prefix === '19');
      const k = f.senders.find(s => s.prefix === '2b');
      assert(k && k.requests === asked('2b').requests + seededReqs, `0x2b: the seed's ${seededReqs} requests and the rest's ${asked('2b').requests}: ` + JSON.stringify(k));
      assert(flood && flood.score > k.score && f.senders.indexOf(flood) < f.senders.indexOf(k), 'the flood asker has more airtime and comes first');
      assert(k.requests > flood.requests, 'the known-route asker asks more, with less airtime');
      assert(f.receivers.some(r => r.prefix === 'd2'), 'a byte shared with a hidden node is listed like any other');
    });

    // Time zones in December: UTC+1, UTC+5:30 (not whole hours), UTC−5, UTC.
    const ZONES = { '1280light': ['Europe/Berlin', 'UTC+1'], '1280dark': ['Asia/Kolkata', 'UTC'], '375light': ['America/New_York', 'UTC−5'], '375dark': ['UTC', 'UTC'] };
    for (const [width, height, theme] of [[1280, 800, 'light'], [1280, 800, 'dark'], [375, 560, 'light'], [375, 560, 'dark']]) {
      const [timezoneId, zoneLabel] = ZONES[width + theme];
      await check(`${width}x${height} ${theme}: figures first, the route, Who by airtime`, async (page, { base, shares }) => {
        await page.goto(base + '/#/analytics?tab=airtime&window=7d');
        await page.waitForSelector('[data-part="groups"] .air-g-tiles');
        await drawn(page);
        await page.waitForFunction(() => document.querySelector('[data-part="who"] table'));
        const week = shares.filter(s => s.window === '7d');
        assert.equal(week.length, 1, 'one share request: ' + JSON.stringify(shares.map(s => s.window)));
        const answer = week[0].json;
        const m = await page.evaluate(a => window.AnalyticsAirtimeGroups.model(a), answer);
        const s = await page.evaluate(() => {
          const value = document.querySelector('[data-part="groups"] .air-g-tile-value').getBoundingClientRect();
          // The phone's bottom bar covers the foot of the screen.
          const tab = document.querySelector('[data-bottom-nav-tab="more"]');
          const visible = tab && tab.getBoundingClientRect().height > 0;
          const barTop = visible ? tab.getBoundingClientRect().top : innerHeight;
          const reqRow = document.querySelector('[data-part="what"] tr[data-group="requests"]');
          return {
            scrollY, value: { top: value.top, bottom: value.bottom }, barTop,
            intro: [...document.querySelectorAll('.air-an-intro p')].map(p => p.textContent),
            route: document.querySelector('.air-g-route .air-g-text').textContent,
            advice: document.querySelector('.air-g-advice').textContent,
            how: document.querySelector('[data-part="groups"] .air-an-how').textContent,
            per: [...reqRow.lastChild.children].map(c => c.textContent),
            senders: [...document.querySelectorAll('[data-part="who"] table[data-table="senders"] tbody tr')].map(r => ({
              prefix: r.dataset.prefix, requests: r.querySelector('[data-col="requests"]').textContent })),
            receivers: [...document.querySelectorAll('[data-part="who"] table[data-table="receivers"] tbody tr')].map(r => r.dataset.prefix),
            who: document.querySelector('[data-part="who"]').textContent,
            sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        });
        assert.equal(s.scrollY, 0);
        assert.deepEqual(s.intro, [INTRO], 'one sentence');
        // At least 8 px above the bar, so other fonts' metrics keep it there
        // (PR#1990 review: it was 3 px at 375x560).
        assert(s.value.top >= 0 && s.value.bottom + 8 <= s.barTop, 'a figure on the first screen, 8 px or more above the bar: ' + JSON.stringify({ value: s.value, barTop: s.barTop }));
        if (width <= 640) assert(s.barTop < height, 'the bottom bar is there on a phone');
        assert.equal(s.route, m.route.text);
        assert.match(s.route, /The count and the airtime along a known route are both too low: observers hear few packets along a known route\./);
        assert.doesNotMatch(s.route, /%|one in |half/, 'no share by route, of airtime or of packets');
        assert.match(s.advice, /let it use the known route, and ask less often/);
        assert.match(s.how, /The airtime under Who and Where is a lower bound/);
        assert.match(s.how, /Who is counted by the same rule as the first two parts/);
        assert.equal(s.per.length, 4, 'two figures, each with its label: ' + JSON.stringify(s.per));
        assert.equal(s.per[1], 'to the whole mesh');
        assert.equal(s.per[3], 'along a known route, too low');
        assert.deepEqual(s.senders.map(r => r.prefix), answer.groups.fetch.senders.map(a => a.prefix), 'the walk\'s order, by airtime');
        assert.deepEqual(s.receivers, answer.groups.fetch.receivers.map(a => a.prefix));
        const at = p => s.senders.findIndex(r => r.prefix === p);
        assert(at('19') >= 0 && at('19') < at('2b'), 'the flood asker before the busier known-route asker');
        // The Requests tab's cell: requests per 24 hours with data,
        // then the total (the answer's: the seed's 700 and any of the
        // fixture's own); the days follow the answer's hours.
        const k = answer.groups.fetch.senders.find(a => a.prefix === '2b');
        const perDay = Math.round(k.requests * 24 / answer.groups.coveredHours);
        assert.equal(s.senders[at('2b')].requests, perDay.toLocaleString('en-US') + k.requests.toLocaleString('en-US') + ' requests', 'the number still shown');
        assert.match(s.who, /Airtime is counted as in the first part/);
        // Part 3: the hours of the day, in this case's time zone.
        const { hours, hm } = await hoursOf(page, answer);
        assert.equal(hours.heading, 'Airtime per hour of the day (' + zoneLabel + ')');
        assert.equal(hm.label, zoneLabel);
        assert.match(hours.zone, zoneLabel === 'UTC+1' || zoneLabel === 'UTC−5' ? /summer time/ : timezoneId === 'Asia/Kolkata' ? /not a whole number of hours/ : /^The hours are in UTC\.$/);
        // Seven days: every hour has three days of data or more, so the
        // page says which parts follow the time of day (#1992 review F3).
        assert(answer.groups.hours.days.every(n => n >= 3), 'days per hour ' + answer.groups.hours.days.join());
        assert(hours.pattern && /follow the time of day|run day and night/.test(hours.pattern), 'the sentences on the parts: ' + hours.pattern);
        assert.equal(s.sideways, 0, 'no sideways scroll');
        if (shots) {
          await page.screenshot({ path: path.join(shots, `1977-airtime-${width}-${theme}-first.png`) });
          await page.locator('[data-part="groups"]').screenshot({ path: path.join(shots, `1977-airtime-${width}-${theme}-groups.png`) });
          await page.locator('[data-part="who"]').screenshot({ path: path.join(shots, `1977-airtime-${width}-${theme}-who.png`) });
          await page.locator('.air-g-hours').screenshot({ path: path.join(shots, `1977-airtime-${width}-${theme}-hours.png`) });
        }
      }, { width, height, theme, timezoneId });
    }

    // #1992 review F6, F3: a zone without summer time (Asia/Tokyo, UTC+9
    // all year) gets no summer-time sentence; 24 hours are too thin to
    // say which part follows the time of day, so nothing is said.
    await check('Asia/Tokyo, 24 hours: no summer time, too thin for the parts', async (page, { base, shares }) => {
      await page.goto(base + '/#/analytics?tab=airtime&window=24h');
      await page.waitForSelector('.air-g-hours');
      await drawn(page);
      const day = shares.filter(x => x.window === '24h' && x.json);
      assert.equal(day.length, 1, 'one share request: ' + JSON.stringify(shares.map(x => x.window)));
      const answer = day[0].json;
      const { hours, hm } = await hoursOf(page, answer);
      assert.equal(hours.heading, 'Airtime per hour of the day (UTC+9)');
      assert.equal(hours.zone, 'The hours are shifted to UTC+9, the offset of this device today.');
      assert(answer.groups.hours.days.some(n => n < 3), 'thin: days per hour ' + answer.groups.hours.days.join());
      assert.equal(hours.pattern, null, 'no sentence on the parts');
      assert.equal(hm.pattern, '');
    }, { timezoneId: 'Asia/Tokyo' });

    await check('switched off: Who from the Requests answer, by airtime; the warnings in What\'s How it is counted', async (page, { base }) => {
      await page.goto(base + '/#/analytics?tab=airtime&window=7d');
      await drawn(page);
      await page.waitForFunction(() => document.querySelector('[data-part="what"] table'));
      assert.equal(await page.locator('.air-g-tiles').count(), 0);
      assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.air-an-intro p')].map(p => p.textContent)), [INTRO]);
      assert.match(await page.locator('[data-part="what"] .air-an-how').textContent(), /one path per request and the sender's own transmission/);
      assert.equal(await page.locator('[data-part="what"] tr[data-group="requests"] .air-an-per').count(), 0, 'one figure per packet without the split');
    }, { base: B.base });

    console.log(`\n${passed} passed, 0 failed`);
  } catch (e) {
    console.error(e);
    if (A) console.error('server A log tail:\n' + A.log().slice(-3000));
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close();
    if (A) await stop(A.child);
    if (B) await stop(B.child);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
})();
