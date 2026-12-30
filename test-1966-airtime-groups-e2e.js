'use strict';
/* #1966 M1: Analytics › Airtime, "Where the airtime goes".
 *
 * Two Go servers of its own on migrated copies of the fixture with
 * test-fixtures/seed-1966-airtime-groups.sql (a pair that asks 60 times a
 * day, a node with four adverts that spread a day, a hidden node with five,
 * a pair touching the hidden node's first byte, readable and unreadable
 * channels, #wardriving, private messages, paths; see the seed's header):
 *   A  nodeBlacklist on the seed's hidden node (groups on, the default);
 *   B  analytics.airtimeGroups.enabled false.
 * Checks:
 *   - the endpoint's groups, pairs and nodes equal an independent count of
 *     A's rows (scripts/airtime-groups-check-1966.js);
 *   - 1280x800 and 375x560, light and dark, from a cold start (light: real
 *     clicks and taps from Home, the time window picked; dark: the deep
 *     link): the section first, in the sketch's order, each figure as the
 *     page's own answer gives it (AnalyticsAirtimeGroups.model), the often
 *     pair and the node beyond two a day found, one bar per UTC day filled
 *     end to end in the groups' colours, the legend and the chart hidden
 *     from screen readers and the sr-only table with every day's figures,
 *     How it is counted folded with a 44 px summary, no sideways scroll,
 *     one share request for the tab, no page error; a theme change recolours
 *     the bars without a new request; screenshots of the section when
 *     E2E_SCREENSHOT_DIR is set;
 *   - a 1 hour window: the short note, no pairs, adverts or days;
 *   - B: no groups in the answer, no section, the three parts of #1805.
 *
 *   CORESCOPE_SERVER_BIN=./corescope-server CORESCOPE_MIGRATE_BIN=./corescope-migrate \
 *     node test-1966-airtime-groups-e2e.js
 *
 * E2E_PORT_BASE (default 19660) is the first port tried; E2E_FIXTURE_DB is
 * the fixture to copy (a prepared one: scripts/prepare-e2e-fixture.sh).
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();
process.env.E2E_PORT_BASE = process.env.E2E_PORT_BASE || '19660';
const { requiredFile, stop, startServer } = require('./tests/e2e-1055-live');
const { openFromNav } = require('./tests/e2e-nav');
const { countGroups, compare } = require('./scripts/airtime-groups-check-1966');

const SEED = 'test-fixtures/seed-1966-airtime-groups.sql';
const HIDDEN_KEY = 'd21966e2e0000000000000000000000000000000000000000000000000000002';
const SHARE = '/api/analytics/relay-airtime-share';
// #1977: the figures first, then fetching by route, then the time span.
const ORDER = ['air-g-tiles', 'air-g-route', 'air-an-span', 'air-g-pairs', 'air-g-adverts-text', 'air-g-wardriving', 'air-g-unknown-text', 'air-g-days', 'air-g-hours', 'air-g-advice', 'air-an-how'];
const flat = s => s.replace(/\s+/g, ' ').trim();

(async () => {
  const serverBin = requiredFile('CORESCOPE_SERVER_BIN');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-1966-'));
  const shots = process.env.E2E_SCREENSHOT_DIR || '';
  let A, B, browser, passed = 0;
  const next = srv => { process.env.E2E_PORT_BASE = String(Number(new URL(srv.base).port) + 1); };
  try {
    A = await startServer(serverBin, path.join(scratch, 'a'), undefined, SEED, { nodeBlacklist: [HIDDEN_KEY] });
    next(A);
    B = await startServer(serverBin, path.join(scratch, 'b'), undefined, SEED, { analytics: { airtimeGroups: { enabled: false } } });
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });

    async function check(name, run, opts = {}) {
      const { width = 1280, height = 800, theme = 'light', base = A.base } = opts;
      const ctx = await browser.newContext({ viewport: { width, height }, hasTouch: width <= 640, isMobile: width <= 640 });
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

    const tap = (page, sel) => page.locator(sel).first().tap();
    const drawn = page => page.waitForFunction(() => document.querySelectorAll('.air-an-part').length >= 3 &&
      !document.querySelector('.air-an-loading') && !document.querySelector('.air-an-error'));

    async function openByInput(page, base, phone) {
      await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => window.MeshConfigReady !== undefined);
      await page.evaluate(() => window.MeshConfigReady);
      if (phone && await page.locator('[data-bottom-nav-tab="more"]').isVisible()) {
        await tap(page, '[data-bottom-nav-tab="more"]');
        await tap(page, '[data-bottom-nav-more-route="analytics"]');
      } else {
        await openFromNav(page, 'analytics');
      }
      const tab = page.locator('#analyticsTabs [data-tab="airtime"]');
      await tab.waitFor();
      await tab.scrollIntoViewIfNeeded();
      if (phone) await tab.tap(); else await tab.click();
      await drawn(page);
      await page.locator('#analyticsTimeWindow').selectOption('7d');
      await page.waitForFunction(() => /window=7d/.test(location.hash));
      await page.waitForSelector('[data-part="groups"] .air-g-tiles');
      await drawn(page);
    }

    // Everything the section shows, read from the DOM.
    const readSection = page => page.evaluate(() => {
      const sec = document.querySelector('[data-part="groups"]');
      const body = sec.querySelector('.air-g-tiles').parentNode;
      const text = sel => { const e = body.querySelector(sel); return e ? e.textContent : null; };
      return {
        parts: [...document.querySelectorAll('.air-an-part')].map(p => p.dataset.part),
        heading: sec.querySelector('h4').textContent,
        labelledBy: sec.getAttribute('aria-labelledby'),
        order: [...body.children].map(c => c.className.split(' ').find(k => /^air-(g|an)-/.test(k) && k !== 'air-an-h5')),
        tiles: [...body.querySelectorAll('.air-g-tile')].map(t => ({ group: t.dataset.group, value: t.querySelector('.air-g-tile-value').textContent, text: t.textContent })),
        pairsHeading: text('.air-g-pairs h5'), pairs: text('.air-g-pairs .air-g-text'),
        advertsHeading: text('.air-g-adverts-text h5'), adverts: text('.air-g-adverts-text .air-g-text'),
        unknown: text('.air-g-unknown-text .air-g-text'),
        wardrivingHeading: text('.air-g-wardriving h5'), wardriving: text('.air-g-wardriving .air-g-text'),
        wardrivingHref: body.querySelector('.air-g-wardriving a') && body.querySelector('.air-g-wardriving a').getAttribute('href'),
        requestsHref: body.querySelector('.air-g-pairs a') && body.querySelector('.air-g-pairs a').getAttribute('href'),
        chartHidden: body.querySelector('.air-g-chart').getAttribute('aria-hidden'),
        legendHidden: body.querySelector('.air-g-days .air-g-legend').getAttribute('aria-hidden'),
        legend: [...body.querySelectorAll('.air-g-days .air-g-legend .air-g-legend-item')].map(e => e.textContent),
        days: [...body.querySelectorAll('.air-g-day')].map(r => ({
          label: r.querySelector('.air-g-day-label').textContent,
          hours: r.querySelector('.air-g-day-hours').textContent,
          keys: [...r.querySelectorAll('.air-g-seg')].map(s => s.dataset.key),
        })),
        caption: body.querySelector('.air-g-days .sr-only table caption').textContent,
        head: [...body.querySelectorAll('.air-g-days .sr-only table thead th')].map(e => e.textContent),
        rows: [...body.querySelectorAll('.air-g-days .sr-only table tbody tr')].map(r => [...r.children].map(c => c.textContent)),
        rowScope: [...body.querySelectorAll('.air-g-days .sr-only table tbody th')].every(t => t.getAttribute('scope') === 'row'),
        howOpen: body.querySelector('.air-an-how').open,
      };
    });

    // The bars: each one filled from end to end, in the groups' colours.
    const readBars = page => page.evaluate(() => {
      const v = name => { const d = document.createElement('div'); d.style.color = 'var(' + name + ')'; document.body.appendChild(d); const c = getComputedStyle(d).color; d.remove(); return c; };
      const bars = [...document.querySelectorAll('.air-g-bar')].map(b => {
        const r = b.getBoundingClientRect();
        const segs = [...b.querySelectorAll('.air-g-seg')].map(s => s.getBoundingClientRect());
        return { left: segs.length ? segs[0].left - r.left : 0, right: segs.length ? r.right - segs[segs.length - 1].right : 0, width: r.width, n: segs.length };
      });
      const solid = document.querySelector('.air-g-seg.air-g-fetch-often');
      return { bars, solid: solid ? getComputedStyle(solid).backgroundColor : null, fetch: v('--air-fetch'), readable: v('--air-readable'),
        readableSeg: getComputedStyle(document.querySelector('.air-g-seg.air-g-readable')).backgroundColor };
    });

    async function noSidewaysScroll(page) {
      const out = await page.evaluate(() => ({
        page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        outside: [...document.querySelectorAll('[data-part="groups"] *')].filter(e => {
          const r = e.getBoundingClientRect();
          return r.width && !e.closest('.sr-only') && (r.right > innerWidth + 0.5 || r.left < -0.5);
        }).map(e => e.tagName + '.' + e.className).slice(0, 5),
      }));
      assert(out.page === 0 && out.outside.length === 0, 'sideways overflow ' + JSON.stringify(out));
    }

    await check('the endpoint agrees with an independent count of the rows', async (page, { base }) => {
      const answer = await (await fetch(base + SHARE + '?window=7d')).json();
      const mine = countGroups(path.join(scratch, 'a', 'fixture.db'), { window: '7d', blacklist: [HIDDEN_KEY] });
      assert.deepEqual(compare(mine, answer), []);
      assert.equal(answer.groups.state, 'ok');
      assert.equal(answer.groups.fetch.oftenPairs, 1, 'the seed\'s pair asks often; the pair on the hidden byte asks under 48 a day');
      assert.equal(answer.groups.adverts.nodesBeyond, 1, 'the seed\'s busy node; the hidden node is not counted');
      // Without the hidden node the count is not the server's: the check
      // sees it, and only in what counts nodes (PR#1990 review F1): the
      // node counts and the adverts' split within and beyond two a day.
      const blind = countGroups(path.join(scratch, 'a', 'fixture.db'), { window: '7d' });
      const diff = compare(blind, answer);
      assert.notDeepEqual(diff, []);
      assert.deepEqual(diff.filter(d => !/^(\d{4}-\d\d-\d\d )?(adverts|adverts_beyond|nodes|nodesBeyond):/.test(d)), [], 'only the node counts differ: ' + diff.join('; '));
    });

    let lightColours = null;
    for (const [width, height, theme] of [[1280, 800, 'light'], [1280, 800, 'dark'], [375, 560, 'light'], [375, 560, 'dark']]) {
      const byInput = theme === 'light';
      await check(`${width}x${height} ${theme}${byInput ? ', real input from Home' : ', deep link'}: the section as its answer gives it`, async (page, { base, shares }) => {
        if (byInput) await openByInput(page, base, width <= 640);
        else {
          await page.goto(base + '/#/analytics?tab=airtime&window=7d');
          await page.waitForSelector('[data-part="groups"] .air-g-tiles');
          await drawn(page);
        }
        const week = shares.filter(s => s.window === '7d');
        assert.equal(week.length, 1, 'one share request for the week: ' + JSON.stringify(shares.map(s => s.window)));
        const answer = week[0].json;
        const m = await page.evaluate(a => window.AnalyticsAirtimeGroups.model(a), answer);
        assert.equal(m.state, 'ok');
        const s = await readSection(page);
        assert.deepEqual(s.parts, ['groups', 'what', 'who', 'where'], 'the section comes first');
        assert.equal(s.heading, 'Where the airtime goes');
        assert.equal(s.labelledBy, 'air-an-groups');
        assert.deepEqual(s.order, ORDER, 'the sketch\'s order');
        assert.deepEqual(s.tiles.map(t => t.group), ['fetch', 'adverts', 'readable']);
        assert.deepEqual(s.tiles.map(t => t.value), m.tiles.map(t => t.text));
        s.tiles.forEach((t, i) => assert.match(t.text, new RegExp(m.tiles[i].label + '.*of airtime')));
        assert.equal(s.pairsHeading, 'A few pairs do much of the fetching');
        assert.equal(s.pairsHeading, m.pairs.heading);
        assert(s.pairs.startsWith(m.pairs.text), 'pairs text: ' + s.pairs);
        assert.match(s.pairs, new RegExp(': 1 of ' + answer.groups.fetch.pairs.toLocaleString('en-US') + ' pairs, '));
        assert.equal(s.requestsHref, '#/analytics?tab=requests&window=7d', 'the link keeps the window');
        assert.equal(s.advertsHeading, 'Adverts beyond two a day');
        assert.equal(s.adverts, m.adverts.text);
        assert.match(s.adverts, new RegExp('from 1 of ' + answer.groups.adverts.nodes.toLocaleString('en-US') + ' nodes that sent adverts that spread'));
        assert.equal(s.unknown, m.unknown.text);
        assert.equal(s.wardrivingHeading, 'Wardriving');
        assert.equal(s.wardriving, m.wardriving.text + ' See the Wardriving tab.');
        assert.match(s.wardriving, /^\d+\.\d% of airtime is messages in #wardriving, from people who measure coverage\. Other packets a wardriving app sends in other ways cannot be told apart/);
        assert.equal(s.wardrivingHref, '#/analytics?tab=wardriving&window=7d', 'the link keeps the window');
        assert(answer.groups.totals[answer.groups.keys.indexOf('wardriving')] > 0, 'the seed\'s #wardriving messages are in their own group');
        // One bar and one table row per UTC day: the first and the last
        // are parts of a day.
        assert.equal(s.days.length, 8);
        assert.deepEqual(s.days.map(d => d.label), m.days.map(d => d.label));
        assert.deepEqual(s.days.map(d => d.hours), m.days.map(d => d.hoursText));
        assert.match(s.days[0].label, /\(part of the day\)$/);
        assert.match(s.days[7].label, /\(so far\)$/);
        s.days.forEach((d, i) => assert.deepEqual(d.keys, m.parts.filter((p, k) => m.days[i].fracs[k] > 0).map(p => p.key)));
        assert(s.days.every(d => d.keys.includes('fetch_often')), 'the pair asks every day');
        assert.equal(s.chartHidden, 'true');
        assert.equal(s.legendHidden, 'true');
        assert.deepEqual(s.legend, m.parts.map(p => p.label));
        assert.equal(s.caption, 'Share of airtime per day and group, in percent');
        // The table splits the chart's last part: wardriving has a column of its own.
        assert.deepEqual(s.head, ['Day', 'Airtime in all'].concat(m.columns.map(p => p.label)));
        assert.deepEqual(m.columns.slice(-2).map(p => p.label), ['Wardriving', 'Paths and the rest']);
        assert.deepEqual(s.rows, m.days.map(d => [d.label, d.hoursText].concat(d.pcts)));
        assert(s.rowScope, 'row headers');
        s.rows.forEach(r => assert(Math.abs(r.slice(2).reduce((a, v) => a + Number(v), 0) - 100) < 1e-9, 'a day adds up to 100: ' + r));
        assert.equal(s.howOpen, false, 'How it is counted starts folded');
        const bars = await readBars(page);
        assert.equal(bars.bars.length, 8);
        bars.bars.forEach(b => assert(b.n > 0 && b.left < 1.5 && b.right < 1.5, 'bar filled end to end ' + JSON.stringify(b)));
        assert.equal(bars.solid, bars.fetch, 'pairs that ask often in --air-fetch');
        assert.equal(bars.readableSeg, bars.readable, 'readable channels in --air-readable');
        if (theme === 'light' && !lightColours) lightColours = bars;
        if (theme === 'dark') assert.notEqual(bars.fetch, lightColours.fetch, 'the colours follow the theme');
        await noSidewaysScroll(page);
        // How it is counted: a 44 px target that opens.
        const summary = page.locator('[data-part="groups"] .air-an-how summary');
        await summary.scrollIntoViewIfNeeded();
        assert((await summary.boundingBox()).height >= 44, 'summary is 44 px tall');
        if (width <= 640) await summary.tap(); else await summary.click();
        assert.equal(await page.locator('[data-part="groups"] .air-an-how').evaluate(d => d.open), true);
        assert.match(flat(await page.locator('[data-part="groups"] .air-an-how').innerText()), /Hidden nodes are in no count of nodes\. Their pairs and airtime are counted like any other, as a pair is two first bytes of keys and names no one\./);
        if (shots) {
          fs.mkdirSync(shots, { recursive: true });
          await page.evaluate(() => { const d = document.querySelector('[data-part="groups"] .air-an-how'); d.open = false; document.activeElement.blur(); });
          // The sticky header and the phone's bottom bar would cover part of
          // the section in the shot: every fixed or sticky element outside it
          // is hidden while the shot is taken.
          await page.evaluate(() => document.querySelectorAll('body *').forEach(e => {
            if (!e.closest('[data-part="groups"]') && /fixed|sticky/.test(getComputedStyle(e).position)) e.setAttribute('data-e2e-shot-hide', '');
          }));
          // The page scrolls in its own box; a viewport as tall as the page
          // (the same width, so the same layout) holds the whole section.
          const tall = await page.evaluate(() => Math.ceil(document.querySelector('[data-part="groups"]').getBoundingClientRect().bottom + scrollY + 40));
          await page.setViewportSize({ width, height: Math.max(height, tall) });
          await page.evaluate(() => scrollTo(0, 0));
          await page.locator('[data-part="groups"]').screenshot({ path: path.join(shots, `airtime-groups-${width}x${height}-${theme}.png`),
            style: '[data-e2e-shot-hide] { visibility: hidden !important; }' });
          await page.setViewportSize({ width, height });
          await page.evaluate(() => document.querySelectorAll('[data-e2e-shot-hide]').forEach(e => e.removeAttribute('data-e2e-shot-hide')));
        }
        if (width > 640 && theme === 'light') {
          // A theme change recolours the bars with no new request.
          const before = shares.length;
          await page.locator('#darkModeToggle').click();
          await page.waitForFunction(() => document.documentElement.getAttribute('data-theme') === 'dark');
          await page.waitForTimeout(500);
          const dark = await readBars(page);
          assert.notEqual(dark.solid, bars.solid, 'the bar changed colour');
          assert.equal(dark.solid, dark.fetch);
          assert.equal(shares.length, before, 'no new request');
        }
      }, { width, height, theme });
    }

    await check('1 hour: the short note, no pairs, adverts or days', async (page, { base }) => {
      await page.goto(base + '/#/analytics?tab=airtime&window=1h');
      await page.waitForSelector('[data-part="groups"] .air-g-tiles');
      await drawn(page);
      const order = await page.evaluate(() => [...document.querySelector('[data-part="groups"] .air-g-tiles').parentNode.children]
        .map(c => c.className.split(' ').find(k => /^air-(g|an)-/.test(k))));
      assert.deepEqual(order, ['air-g-tiles', 'air-g-route', 'air-an-span', 'air-an-note', 'air-g-wardriving', 'air-g-unknown-text', 'air-g-advice', 'air-an-how']);
      assert.equal(await page.locator('[data-part="groups"] .air-g-short').innerText(),
        'This time window is shorter than a day. Pick 24 hours or more to see how often pairs ask, adverts beyond two a day, the days and the hours of the day.');
      await noSidewaysScroll(page);
    }, { width: 375, height: 560 });

    await check('switched off: no groups in the answer, no section, the three parts', async (page, { base, shares }) => {
      await page.goto(base + '/#/analytics?tab=airtime&window=7d');
      await drawn(page);
      await page.waitForFunction(() => document.querySelector('[data-part="what"] table'));
      const week = shares.filter(s => s.window === '7d');
      assert.equal(week.length, 1);
      assert.equal('groups' in week[0].json, false, 'no groups in the answer');
      assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.air-an-part')].map(p => p.dataset.part)), ['what', 'who', 'where']);
      assert.equal(await page.locator('.air-g-tiles').count(), 0);
      // #1977: the warnings are in What's How it is counted, folded.
      assert.match(await page.locator('[data-part="what"] .air-an-how').first().textContent(), /The first part shows shares and averages/);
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
