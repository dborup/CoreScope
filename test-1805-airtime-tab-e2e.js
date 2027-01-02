/** #1805: Analytics › Airtime. Real clicks and taps from a cold start on
 * Home at 1280x800 (light and dark), 375x560 and 360x640 (touch), against
 * the local server's own relay-airtime-share, nodes and observers answers
 * and a contract-shaped /api/analytics/requests answer routed by
 * Playwright (names, a node hidden by its name, a hostile and a long name,
 * whatever the fixture's login history). Checks: the tab sits right after
 * Requests, one request per source (What shares Overview's cached answer),
 * none of Overview's shared batch on a deep link,
 * the three parts and their time spans, no sideways scroll, 44 px targets,
 * the bars as a table with row headers, theme change and a tab round trip
 * with no new request, a failing source with Retry while the other parts
 * stand, request statistics off, empty answers, and the deep link cold and
 * after a reload. External requests are blocked in Chromium.
 */
'use strict';
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { openFromNav } = require('./tests/e2e-nav');
const path = require('node:path');
const BASE = process.env.BASE_URL || 'http://localhost:3000';
assert(['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname), 'local server required');

const key = (prefix, fill) => prefix + fill.repeat(31);
const hostileName = '<img src=x onerror="window.__airXss=1">';
const longName = 'A very long probable sender name that has to wrap inside its cell on a phone 🌳';
const requests = {
  windowDays: 7, coverageHours: 168, incomplete: false, rowLimit: 50,
  senders: { total: 14, rows: [
    { prefix: 'ab', requests: 1400, requestsPerDay: 200, floodShare: 0.25, airtimeMsPerDay: 42000, receivers: 2, ambiguous: true, topReceivers: [],
      name: { pubkey: key('ab', '01'), name: hostileName, knownExit: false, matchedBy: 'login-prefix', receivers: 2, requests: 1400 } },
    { prefix: 'ef', requests: 1050, requestsPerDay: 150, floodShare: 1, airtimeMsPerDay: 9000, receivers: 3, topReceivers: [],
      name: { pubkey: key('ef', '05'), name: 'Hidden sender', knownExit: false, matchedBy: 'login-prefix', receivers: 3, requests: 1050, nameHidden: true } },
    { prefix: 'cd', requests: 900, requestsPerDay: 128.6, floodShare: 0, airtimeMsPerDay: 600, receivers: 1, topReceivers: [],
      name: { pubkey: key('cd', '06'), name: longName, knownExit: false, matchedBy: 'login-prefix', receivers: 1, requests: 900 } },
  ].concat(Array.from({ length: 11 }, (_, i) => ({ prefix: (0x30 + i).toString(16), requests: 100 - i, requestsPerDay: (100 - i) / 7, floodShare: 0, airtimeMsPerDay: 500, receivers: 1, topReceivers: [] }))) },
  receivers: { total: 2, rows: [
    { prefix: '11', requests: 1540, requestsPerDay: 220, floodShare: 0.5, airtimeMsPerDay: 90000, senders: 2,
      topSender: { prefix: 'ef', requests: 840 }, nodes: [{ pubkey: key('11', '20'), name: 'Hill top', role: 'repeater' }], nodeCount: 1, ambiguous: false },
    { prefix: '13', requests: 350, requestsPerDay: 50, floodShare: 1, airtimeMsPerDay: 1000, senders: 1, nodes: [], nodeCount: 0, ambiguous: false },
  ] },
};
const flat = s => s.replace(/\s+/g, ' ');
// #1977: the tab's warnings, in the first How it is counted (folded).
const WARNINGS = ['under Who and Where is a lower bound', 'can be too high or too low', 'one path per request and the sender\'s own transmission', 'not a fault', 'serves others'];
async function warned(page, list = WARNINGS) {
  const text = flat(await page.locator('.air-an .air-an-how').first().textContent());
  for (const t of list) assert(text.includes(t), 'How it is counted: ' + t);
}
const SOURCES = {
  what: u => u.pathname === '/api/analytics/relay-airtime-share',
  who: u => u.pathname === '/api/analytics/requests',
  nodes: u => u.pathname === '/api/nodes',
  observers: u => u.pathname === '/api/observers',
  batch: u => ['/api/analytics/rf', '/api/analytics/topology', '/api/analytics/hash-sizes', '/api/analytics/channels', '/api/analytics/hash-collisions'].includes(u.pathname),
};

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  let passed = 0;
  async function check(name, run, opts = {}) {
    const { width = 1280, height = 800, theme = 'light', who = requests, whoStatus = 200, routes = {} } = opts;
    const ctx = await browser.newContext({ viewport: { width, height }, hasTouch: true, isMobile: width <= 640 });
    const calls = { what: [], who: [], nodes: [], observers: [], batch: [] };
    const errors = [];
    await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1|\[::1\])/i, route => route.abort());
    await ctx.route(() => true, route => {
      const u = new URL(route.request().url());
      const src = Object.keys(SOURCES).find(k => SOURCES[k](u));
      if (!src) return route.continue();
      calls[src].push(u.pathname + u.search);
      if (routes[src]) return routes[src](route, calls[src].length);
      if (src === 'who') return whoStatus === 200 ? route.fulfill({ json: who }) : route.fulfill({ status: whoStatus, json: { error: 'x' } });
      // #1977: Who takes its rows from the share answer's walk when it has
      // them (test-1977-airtime-e2e.js); without them it shows the Requests
      // rows, by airtime, which this suite checks with its routed answer.
      if (src === 'what') {
        return route.fetch().then(r => r.json().then(j => {
          if (j && j.groups && j.groups.fetch) { delete j.groups.fetch.senders; delete j.groups.fetch.receivers; }
          return route.fulfill({ response: r, json: j });
        }));
      }
      return route.continue();
    });
    await ctx.addInitScript(theme => {
      localStorage.setItem('meshcore-theme', theme);
      ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']
        .forEach(k => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
    }, theme);
    const page = await ctx.newPage();
    page.on('pageerror', e => errors.push(e.message));
    page.setDefaultTimeout(15000);
    try {
      await run(page, calls);
      assert.deepEqual(errors, [], 'page errors');
      passed++;
      console.log('  ✓ ' + name);
    } finally { await ctx.close(); }
  }
  const tap = (page, selector) => page.locator(selector).first().tap();
  // Three parts, and #1966's Where the airtime goes above them when the
  // share answer has groups (the local server's default).
  const drawn = page => page.waitForFunction(() => document.querySelectorAll('.air-an-part').length >= 3 &&
    !document.querySelector('.air-an-loading'));

  async function coldOpen(page) {
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.MeshConfigReady !== undefined);
    await page.evaluate(() => window.MeshConfigReady);
    if (await page.locator('[data-bottom-nav-tab="more"]').isVisible()) {
      await tap(page, '[data-bottom-nav-tab="more"]');
      await tap(page, '[data-bottom-nav-more-route="analytics"]');
    } else {
      // The strip or More: the bar can move the link when the stats land (#1861).
      await openFromNav(page, 'analytics');
    }
    await page.waitForSelector('#analyticsTabs [data-tab="airtime"]');
    await page.locator('#analyticsTabs [data-tab="airtime"]').scrollIntoViewIfNeeded();
    await tap(page, '#analyticsTabs [data-tab="airtime"]');
    await drawn(page);
  }

  async function noSidewaysScroll(page) {
    const out = await page.evaluate(() => ({
      page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      outside: [...document.querySelectorAll('.air-an *')].filter(e => {
        const r = e.getBoundingClientRect();
        return r.width && !e.closest('.sr-only') && (r.right > innerWidth + 0.5 || r.left < -0.5);
      }).map(e => e.tagName + '.' + e.className).slice(0, 5),
    }));
    assert(out.page === 0 && out.outside.length === 0, 'sideways overflow ' + JSON.stringify(out));
  }

  try {
    for (const [width, height, theme] of [[1280, 800, 'light'], [1280, 800, 'dark'], [375, 560, 'dark'], [375, 560, 'light'], [360, 640, 'light']]) {
      await check(`${width}x${height} ${theme}: cold taps, three parts, one request per source`, async (page, calls) => {
        await coldOpen(page);
        assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
        const order = await page.locator('#analyticsTabs .tab-btn').evaluateAll(bs => bs.map(b => b.dataset.tab));
        assert.equal(order[order.indexOf('requests') + 1], 'airtime', 'Airtime right after Requests');
        assert.match(await page.evaluate(() => location.hash), /tab=airtime/);
        const root = page.locator('.air-an');
        const text = flat(await root.innerText());
        // #1977: the warnings are in How it is counted, folded.
        await warned(page);
        for (const t of ['Channel messages', 'Requests and answers', 'Adverts that spread', 'Private messages', 'Paths',
          'Time span: every packet the server holds in memory', 'filters do not apply to this part',
          'Time span: the last 7 days', 'network-wide',
          'Time span: the last 24 hours', 'filters apply; the time window above does not',
          'One channel message costs about', 'of airtime in all, over every repeater counted for it',
          'The 10 senders with the most airtime, of 14 sender prefixes.', hostileName, longName, 'Hidden sender', 'Hill top']) {
          assert(text.includes(t), 'missing ' + t);
        }
        assert(!/NaN|undefined|Infinity/.test(text), 'no NaN');
        assert(!/abuse|worst|offender|culprit/i.test(text), 'neutral wording');
        assert.equal(await root.locator('img').count(), 0, 'a name was parsed as HTML');
        assert.equal(await page.evaluate(() => window.__airXss), undefined);
        // A node hidden by its name: text, no link (Requests tab rule).
        assert.equal(await root.locator('tr[data-prefix="ef"] .req-an-plain bdi').innerText(), 'Hidden sender');
        assert.equal(await root.locator(`a[href^="#/nodes/${key('ef', '05')}"]`).count(), 0);
        assert.equal(await root.locator(`a[href="#/nodes/${key('cd', '06')}"]`).count(), 1);
        assert.equal(await root.locator('table.air-an-who[data-table="senders"] tbody tr').count(), 10);
        // The bars are a table with a caption, row headers and the numbers.
        const what = root.locator('[data-part="what"] table');
        assert.equal(await what.locator('caption').count(), 1);
        assert(await what.locator('tbody th[scope="row"]').count() >= 5);
        assert.match(await what.locator('tbody tr').first().innerText(), /\d+\.\d%[\s\S]*\d+\.\d%[\s\S]*\d.* s/);
        // Where: ten rows, "≥", links to node analytics and the full table.
        const where = root.locator('[data-part="where"] tbody tr');
        assert.equal(await where.count(), 10);
        assert.match(await where.first().innerText(), /≥\d/);
        assert.equal(await root.locator('a[href="#/analytics?tab=repeater-metrics&bsort=peak"]').count(), 1);
        assert.equal(await root.locator('[data-part="who"] a[href="#/analytics?tab=requests"]').count(), 1);
        assert.equal(await root.locator('a[href="#/analytics?tab=requests&rtable=receivers"]').count(), 1);
        // The bar colour is the theme's --accent.
        const colours = await page.evaluate(() => ({
          bar: getComputedStyle(document.querySelector('.air-an-bar')).backgroundColor,
          accent: (() => { const d = document.createElement('div'); d.style.background = 'var(--accent)'; document.body.appendChild(d); const c = getComputedStyle(d).backgroundColor; d.remove(); return c; })(),
        }));
        assert.equal(colours.bar, colours.accent);
        await noSidewaysScroll(page);
        if (width <= 640) {
          const small = await root.evaluate(e => [...e.querySelectorAll('button, summary, a.air-an-more')]
            .filter(b => b.getBoundingClientRect().height && b.getBoundingClientRect().height < 43.5).map(b => b.textContent));
          assert.deepEqual(small, [], 'touch targets under 44px');
          await tap(page, '[data-part="what"] .air-an-how summary');
        } else {
          await page.locator('[data-part="what"] .air-an-how summary').click();
        }
        // #1966's Where the airtime goes has its own How it is counted.
        const how = flat(await root.locator('[data-part="what"] .air-an-how').innerText());
        for (const t of ['different repeaters we could identify in the paths the observers heard', 'still ahead in its path count too, seen or not', 'GRP_TXT and GRP_DATA', 'REQ, ANON_REQ and RESPONSE', 'TXT_MSG', 'PATH', 'Assumed radio preset']) assert(how.includes(t), 'How it is counted: ' + t);
        if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.SCREENSHOT_DIR, `1805-${width}x${height}-${theme}.png`), fullPage: true });
        assert.equal(calls.what.length, 1, 'what: ' + calls.what.join(', '));
        assert.equal(calls.who.length, 1, 'who: ' + calls.who.join(', '));
        assert.equal(calls.observers.length, 1, 'observers: ' + calls.observers.join(', '));
        assert(calls.nodes.length >= 1 && calls.nodes.every(u => /sortBy=lastSeen/.test(u)), 'nodes: ' + calls.nodes.join(', '));
        // Overview opened first (the default tab) and asked for the share;
        // Airtime reused that cached answer: still one request.
      }, { width, height, theme });
    }

    await check('1280x800: theme change and a tab round trip redraw without a new request', async (page, calls) => {
      await coldOpen(page);
      const before = JSON.stringify([calls.what.length, calls.who.length, calls.nodes.length, calls.observers.length]);
      // --accent is one colour in both themes; the packet bar (--text-muted)
      // and the part's background (--card-bg) change with the theme.
      const colours = () => page.evaluate(() => {
        const v = name => { const d = document.createElement('div'); d.style.background = 'var(' + name + ')'; document.body.appendChild(d); const c = getComputedStyle(d).backgroundColor; d.remove(); return c; };
        return {
          packets: getComputedStyle(document.querySelector('.air-an-bar-packets')).backgroundColor,
          part: getComputedStyle(document.querySelector('.air-an-part')).backgroundColor,
          muted: v('--text-muted'), card: v('--card-bg'),
        };
      });
      const light = await colours();
      assert.equal(light.packets, light.muted);
      assert.equal(light.part, light.card);
      await page.locator('#darkModeToggle').click();
      await page.waitForFunction(() => document.documentElement.getAttribute('data-theme') === 'dark');
      await page.waitForTimeout(700);
      assert.ok(await page.locator('.air-an-part').count() >= 3, 'still drawn');
      const dark = await colours();
      assert.equal(dark.packets, dark.muted, 'the packet bar follows the theme');
      assert.equal(dark.part, dark.card, 'the part follows the theme');
      assert.notEqual(dark.packets, light.packets, 'the packet bar changed colour');
      assert.notEqual(dark.part, light.part, 'the part changed colour');
      await page.locator('#analyticsTabs [data-tab="requests"]').click();
      await page.waitForSelector('.req-an-table');
      await page.locator('#analyticsTabs [data-tab="airtime"]').click();
      await drawn(page);
      assert.equal(JSON.stringify([calls.what.length, calls.who.length, calls.nodes.length, calls.observers.length]), before, 'cached answers reused');
    });

    // The share fails until the test lets it through: on a cold open
    // Overview asks first and keeps its own fallback, then Airtime asks.
    let whatFails = true;
    await check('375x560: a failing source shows Retry while the other parts stand', async (page, calls) => {
      await coldOpen(page);
      const failed = calls.what.length;
      assert(failed >= 1, 'the share was asked for');
      const what = page.locator('[data-part="what"]');
      assert.match(await what.locator('.air-an-error').innerText(), /Could not load the airtime share/);
      assert.equal(await page.locator('[data-part="who"] table').count(), 2, 'Who stands');
      assert.equal(await page.locator('[data-part="where"] table').count(), 1, 'Where stands');
      // Who and Where show figures, so their warnings stay under the error.
      await warned(page);
      whatFails = false;
      await tap(page, '[data-part="what"] .air-an-retry');
      await page.waitForSelector('[data-part="what"] table');
      await warned(page, ['under Who and Where is a lower bound', 'can be too high or too low', 'not a fault']);
      assert.equal(await page.locator('.air-an .air-an-how p', { hasText: 'under Who and Where is a lower bound' }).count(), 1, 'said once after Retry');
      assert.equal(calls.what.length, failed + 1, 'Retry asks once more');
      assert.equal(calls.who.length, 1, 'Retry asks only its own source');
    }, { width: 375, height: 560, routes: { what: route => whatFails ? route.fulfill({ status: 500, json: { error: 'x' } }) : route.continue() } });

    for (const [status, words] of [[404, 'Request statistics are switched off on this server.'], [503, 'The request statistics are not ready yet. Try again in a minute.']]) {
      await check(`request statistics ${status}: one plain line, the other parts stand`, async (page, calls) => {
        await page.goto(BASE + '/#/analytics?tab=airtime');
        await drawn(page);
        assert.equal(await page.locator('[data-part="who"] .air-an-error').innerText(), words);
        assert.equal(await page.locator('[data-part="who"] .air-an-retry').count(), status === 503 ? 1 : 0);
        assert.equal(await page.locator('[data-part="what"] table').count(), 1);
        assert.equal(await page.locator('[data-part="where"] table').count(), 1);
        await page.waitForTimeout(1500);
        assert.equal(calls.who.length, 1, 'no retry loop');
        assert.deepEqual(calls.batch, [], 'only the shown tab asks: none of Overview\'s batch');
      }, { whoStatus: status });
    }

    await check('empty answers: each part says so', async (page) => {
      await page.goto(BASE + '/#/analytics?tab=airtime');
      await drawn(page);
      assert.equal(await page.locator('[data-part="what"] .air-an-empty').innerText(), 'No packets in this time window.');
      assert.match(await page.locator('[data-part="who"]').innerText(), /No requests counted in the last 7 days\./);
      assert.equal(await page.locator('[data-part="where"] .air-an-empty').innerText(), 'No repeater in this view has a seen airtime for the last 24 hours.');
      await warned(page);
      await noSidewaysScroll(page);
    }, {
      who: { windowDays: 7, coverageHours: 168, senders: { total: 0, rows: [] }, receivers: { total: 0, rows: [] } },
      routes: {
        what: route => route.fulfill({ json: { rows: [], total_count: 0, total_score: 0, window: '' } }),
        nodes: route => route.fulfill({ json: { nodes: [], total: 0, counts: {}, limit: 500 } }),
      },
    });

    await check('deep link: cold and after a reload; the time window changes What only', async (page, calls) => {
      await page.goto(BASE + '/#/analytics?tab=airtime');
      await drawn(page);
      assert.equal(await page.locator('#analyticsTabs .tab-btn.active').getAttribute('data-tab'), 'airtime');
      await page.reload();
      await drawn(page);
      assert.equal(await page.locator('#analyticsTabs .tab-btn.active').getAttribute('data-tab'), 'airtime');
      const n = calls.what.length;
      await page.selectOption('#analyticsTimeWindow', '24h');
      await page.waitForFunction(() => /Time span: the time window above, last 24 hours\./.test(document.querySelector('[data-part="what"]').innerText));
      assert.equal(calls.what.length, n + 1);
      assert.match(calls.what[calls.what.length - 1], /window=24h/);
      assert.match(await page.evaluate(() => location.hash), /tab=airtime/);
      assert.deepEqual(calls.batch, []);
    });
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed`);
})().catch(e => { console.error(e); process.exit(1); });
