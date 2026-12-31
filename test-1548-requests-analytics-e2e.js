/** #1548: Analytics › Requests. Real taps from a cold start at 1280x800 and
 * 375x560, light and dark, against a contract-shaped answer routed by
 * Playwright (names, shared prefixes and a hostile name regardless of the
 * fixture's login history); then the real local endpoint as-is, deep links,
 * the keyboard, a partly counted period and leaving the tab. PR #1554
 * review: a 404 or 503 says so after one request (F3), a shared sender
 * prefix says so (N4), a phone drops a sort it cannot show from the URL
 * (N5) and no header runs into the next one at 375 px (N6). A node hidden
 * by its name is named as text without a link (owner decision on #1548).
 * External requests are blocked in Chromium.
 */
'use strict';
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { openFromNav } = require('./tests/e2e-nav');
const path = require('node:path');
const BASE = process.env.BASE_URL || 'http://localhost:3000';
assert(['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname), 'local server required');
const key = (prefix, fill) => prefix + fill.repeat(31);
const id = (pubkey, name, knownExit) => ({ pubkey, name, knownExit, matchedBy: 'login-prefix' });
const hostileName = '<img src=x onerror="window.__reqXss=1">';
const longName = 'A very long repeater name that must wrap inside its cell 🌳';
const node = (pubkey, name, role) => ({ pubkey, name, role });
const sample = {
  windowDays: 7, coverageHours: 168, incomplete: false, rowLimit: 50,
  senders: { total: 60, rows: [
    { prefix: 'ab', requests: 1400, requestsPerDay: 200, floodShare: 0.25, airtimeMsPerDay: 42000, receivers: 2, ambiguous: true,
      topReceivers: [
        { prefix: '11', requests: 700, nodes: [node(key('11', '20'), longName, 'repeater')], nodeCount: 1, ambiguous: false,
          sender: id(key('ab', '01'), hostileName, false) },
        { prefix: '12', requests: 700, nodes: [], nodeCount: 0, ambiguous: true,
          senderCandidates: [id(key('ab', '02'), 'Probable exit', true), id(key('ab', '03'), 'Other candidate', false)] },
      ] },
    { prefix: 'ef', requests: 1050, requestsPerDay: 150, floodShare: 1, airtimeMsPerDay: 9000, receivers: 3,
      topReceivers: [
        { prefix: '11', requests: 840, nodes: [node(key('11', '20'), longName, 'repeater')], nodeCount: 1, ambiguous: false,
          sender: id(key('ef', '05'), 'One sided', false) },
        { prefix: '14', requests: 150, nodes: [node(key('14', '23'), 'Share a', 'repeater'), node(key('14', '24'), 'Share b', 'room')], nodeCount: 2, ambiguous: true },
        { prefix: '13', requests: 60, nodes: [], nodeCount: 0, ambiguous: false },
      ],
      name: { ...id(key('ef', '05'), 'One sided', false), receivers: 1, requests: 840 } },
    { prefix: '20', requests: 70, requestsPerDay: 10, floodShare: 0.5, airtimeMsPerDay: 300, receivers: 1, topReceivers: [] },
  ] },
  receivers: { total: 3, rows: [
    { prefix: '11', requests: 1540, requestsPerDay: 220, floodShare: 0.5, airtimeMsPerDay: 90000, senders: 2,
      topSender: { prefix: 'ef', requests: 840, sender: id(key('ef', '05'), 'One sided', false) },
      nodes: [node(key('11', '20'), longName, 'repeater')], nodeCount: 1, ambiguous: false },
    { prefix: '14', requests: 546, requestsPerDay: 78, floodShare: 1, airtimeMsPerDay: 31000, senders: 12,
      topSender: { prefix: '2b', requests: 84 },
      nodes: [node(key('14', '23'), 'Share a', 'repeater'), node(key('14', '24'), 'Share b', 'room')], nodeCount: 7, ambiguous: true },
    { prefix: '13', requests: 350, requestsPerDay: 50, floodShare: 1, airtimeMsPerDay: 1000, senders: 1, nodes: [], nodeCount: 0, ambiguous: false },
  ] },
};
const flat = s => s.replace(/\s+/g, ' ');

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  let passed = 0;
  async function check(name, run, opts = {}) {
    const { width = 1280, height = 800, theme = 'light', answer = sample, real = false, status = 200 } = opts;
    const ctx = await browser.newContext({ viewport: { width, height }, hasTouch: true, isMobile: width <= 640 });
    const calls = [];
    const errors = [];
    await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1|\[::1\])/i, route => route.abort());
    await ctx.route(url => url.pathname === '/api/analytics/requests', route => {
      calls.push(route.request().url());
      if (real) return route.continue();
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
    await tap(page, '#analyticsTabs [data-tab="requests"]');
    await page.waitForSelector('.req-an-table');
  }

  async function noSidewaysScroll(page) {
    const out = await page.evaluate(() => {
      const t = document.querySelector('.req-an-table');
      const wrap = document.querySelector('.req-an');
      return {
        page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        table: t.getBoundingClientRect().right - wrap.getBoundingClientRect().right,
        outside: [...document.querySelectorAll('.req-an *')].filter(e => {
          const r = e.getBoundingClientRect();
          return r.width && (r.right > innerWidth + 0.5 || r.left < -0.5);
        }).length,
      };
    });
    assert(out.page === 0 && out.table <= 0.5 && out.outside === 0, 'sideways overflow ' + JSON.stringify(out));
  }

  // N6: no header label, sort arrow included, runs past its own button.
  async function noHeaderSpill(page) {
    const spill = await page.evaluate(() => [...document.querySelectorAll('.req-an thead th')].filter(th => th.getBoundingClientRect().width)
      .filter(th => [th, ...th.querySelectorAll('button')].some(x => x.scrollWidth > x.clientWidth + 0.5))
      .map(th => th.dataset.col));
    assert.deepEqual(spill, [], 'header labels spill');
  }

  try {
    for (const [width, height] of [[1280, 800], [375, 560]]) {
      for (const theme of ['light', 'dark']) {
        await check(`${width}x${height} ${theme}: cold taps, both tables, sort, one request`, async (page, calls) => {
          await coldOpen(page);
          assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
          const root = page.locator('.req-an');
          const text = flat(await root.innerText());
          for (const t of ['Requests over the mesh', 'A row is a prefix, not a proven node', 'Asking often can be fine', 'the time window above do not apply here',
            'The 3 busiest of 60 sender prefixes', 'probably One sided', 'for 1 of the 3 receiver prefixes it asks, 840 of 1,050 requests',
            'a name can appear here that no node page shows',
            'shared, possibly Probable exit (known exit) or Other candidate', hostileName]) {
            assert(text.includes(t), 'missing ' + t + ' in ' + text);
          }
          assert(!/abuse|worst|offender/i.test(text), 'neutral wording');
          // N4: two keys known on AB.
          assert.equal(await root.locator('tr[data-prefix="ab"] td[data-col="prefix"] .req-an-shared').innerText(), 'shared prefix');
          assert.equal(await root.locator('tr[data-prefix="ef"] td[data-col="prefix"] .req-an-shared').count(), 0);
          assert.equal(await root.locator('img').count(), 0, 'a name was parsed as HTML');
          assert.equal(await page.evaluate(() => window.__reqXss), undefined);
          assert.equal(await root.locator(`a[href="#/nodes/${key('11', '20')}?section=node-requests"]`).count(), 2);
          assert.equal(await root.locator(`a[href="#/observers/${key('AB', '02')}"]`).count(), 1);
          // Real headers, the sort on its header.
          assert.equal(await root.locator('thead th[scope="col"]').count(), 7);
          assert.equal(await root.locator('th[aria-sort="descending"] button[data-sort="requests"]').count(), 1);
          const wide = await root.locator('thead th.req-an-wide').evaluateAll(ths => ths.map(th => getComputedStyle(th).display));
          assert.deepEqual(wide, width <= 640 ? ['none', 'none', 'none'] : ['table-cell', 'table-cell', 'table-cell']);
          await noSidewaysScroll(page);
          await noHeaderSpill(page);
          if (width <= 640) {
            const small = await root.evaluate(e => [...e.querySelectorAll('button')].filter(b => b.getBoundingClientRect().height && b.getBoundingClientRect().height < 43.5).map(b => b.textContent));
            assert.deepEqual(small, [], 'touch targets under 44px');
          }
          if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.SCREENSHOT_DIR, `1548-${width}-${theme}-senders.png`), fullPage: true });

          await tap(page, '.req-an th button[data-sort="prefix"]');
          await page.waitForSelector('.req-an th[aria-sort="ascending"] button[data-sort="prefix"]');
          assert.deepEqual(await root.locator('tbody tr').evaluateAll(trs => trs.map(tr => tr.dataset.prefix)), ['20', 'ab', 'ef']);
          assert.equal((await hashParams(page)).rsort, 'prefix:asc');

          await tap(page, '.req-an-switch-btn[data-table="receivers"]');
          await page.waitForSelector('.req-an-table[data-table="receivers"]');
          // The longest label with its sort arrow.
          await tap(page, '.req-an th button[data-sort="prefix"]');
          await page.waitForSelector('.req-an th[aria-sort="ascending"] button[data-sort="prefix"]');
          await noHeaderSpill(page);
          await tap(page, '.req-an th button[data-sort="prefix"]');
          await page.waitForSelector('.req-an th[aria-sort="descending"] button[data-sort="prefix"]');
          await tap(page, '.req-an th button[data-sort="requests"]');
          await page.waitForSelector('.req-an th[aria-sort="descending"] button[data-sort="requests"]');
          await page.waitForFunction(() => !/rsort=/.test(location.hash));
          const params = await hashParams(page);
          assert.equal(params.tab, 'requests');
          assert.equal(params.rtable, 'receivers');
          assert.equal(params.rsort, undefined, 'a new table starts on its default order');
          assert.equal(await page.locator('.req-an-switch-btn[data-table="receivers"]').getAttribute('aria-pressed'), 'true');
          const rtext = flat(await root.innerText());
          for (const t of ['3 receiver prefixes', 'EF · 840', 'probably One sided', 'Share a, Share b and 5 more (shared prefix)', '2B · 84', 'no listed node']) {
            assert(rtext.includes(t), 'missing ' + t + ' in ' + rtext);
          }
          assert.equal(await root.locator(`a[href="#/nodes/${key('14', '24')}?section=node-requests"]`).count(), 1);
          await noSidewaysScroll(page);
          if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.SCREENSHOT_DIR, `1548-${width}-${theme}-receivers.png`), fullPage: true });
          // A node link opens the node page's requests section.
          await tap(page, `.req-an a[href="#/nodes/${key('14', '23')}?section=node-requests"]`);
          await page.waitForFunction(k => location.hash === `#/nodes/${k}?section=node-requests`, key('14', '23'));
          assert.equal(calls.length, 1, 'one request for the whole visit: ' + calls.join(', '));
        }, { width, height, theme });
      }
    }

    await check('deep link restores the table and its order; keyboard sorting keeps focus', async (page) => {
      await page.goto(BASE + '/#/analytics?tab=requests&rtable=receivers&rsort=senders:asc');
      await page.waitForSelector('.req-an-table[data-table="receivers"] th[aria-sort="ascending"] button[data-sort="senders"]');
      assert.deepEqual(await page.locator('.req-an tbody tr').evaluateAll(trs => trs.map(tr => tr.dataset.prefix)), ['13', '11', '14']);
      await page.locator('.req-an th button[data-sort="senders"]').focus();
      await page.keyboard.press('Enter');
      await page.waitForSelector('.req-an th[aria-sort="descending"] button[data-sort="senders"]');
      assert.equal(await page.evaluate(() => document.activeElement.dataset.sort), 'senders', 'focus stays on the header');
      await page.keyboard.press('Shift+Tab');
      assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Requests a day');
      assert.equal((await hashParams(page)).rsort, 'senders');
      // Another tab drops the Requests keys from the link.
      await page.locator('#analyticsTabs [data-tab="repeater-metrics"]').click();
      await page.waitForFunction(() => /tab=repeater-metrics/.test(location.hash));
      const p = await hashParams(page);
      assert.equal(p.rtable, undefined);
      assert.equal(p.rsort, undefined);
    });

    await check('375x560: a sort the phone cannot show leaves the URL', async (page) => {
      await page.goto(BASE + '/#/analytics?tab=requests&rtable=receivers&rsort=senders:asc');
      await page.waitForSelector('.req-an-table[data-table="receivers"] th[aria-sort="descending"] button[data-sort="requests"]');
      await page.waitForFunction(() => !/rsort=/.test(location.hash));
      const p = await hashParams(page);
      assert.equal(p.rtable, 'receivers');
      assert.equal(p.tab, 'requests');
    }, { width: 375, height: 560 });

    await check('an unknown sort leaves the URL', async (page) => {
      await page.goto(BASE + '/#/analytics?tab=requests&rsort=bogus');
      await page.waitForSelector('.req-an th[aria-sort="descending"] button[data-sort="requests"]');
      await page.waitForFunction(() => !/rsort=/.test(location.hash));
      assert.equal((await hashParams(page)).tab, 'requests');
    });

    for (const [status, words] of [[404, 'Request statistics are switched off on this server.'], [503, 'The request statistics are not ready yet. Try again in a minute.']]) {
      await check(`a ${status} says so after one request, without a warm-up banner`, async (page, calls) => {
        await page.goto(BASE + '/#/analytics?tab=requests');
        await page.waitForSelector('.req-an-error');
        // #2038: a failure that can be tried again carries the shared "Try again"; "switched off" is final.
        assert.equal(await page.locator(status === 404 ? '.req-an-error' : '.req-an-error .retry-notice-text').innerText(), words);
        assert.equal(await page.locator('.req-an-error .retry-notice-btn').count(), status === 404 ? 0 : 1);
        await page.waitForTimeout(2500);
        assert.equal(calls.length, 1, 'requests: ' + calls.join(', '));
        assert.equal(await page.locator('#cs-warmup-banner-1659:visible').count(), 0, 'warm-up banner shown');
      }, { status });
    }

    // Owner decision on #1548: a node hidden by its name is named in this
    // table, as text without a link, since its node page answers 404.
    const hiddenSample = JSON.parse(JSON.stringify(sample));
    hiddenSample.senders.rows[1].name.nameHidden = true;
    hiddenSample.senders.rows[1].topReceivers[0].sender.nameHidden = true;
    hiddenSample.receivers.rows[0].topSender.sender.nameHidden = true;
    hiddenSample.receivers.rows[1].nodes[1].nameHidden = true;
    for (const [width, height] of [[1280, 800], [375, 560]]) {
      await check(`${width}x${height}: a node hidden by its name is plain text`, async (page) => {
        await coldOpen(page);
        const root = page.locator('.req-an');
        assert(flat(await root.innerText()).includes('A node hidden elsewhere on this site by its name is still named here, as text without a link'));
        const ef = root.locator('tr[data-prefix="ef"] td[data-col="name"]');
        assert.equal(await ef.locator('.req-an-plain bdi').innerText(), 'One sided');
        assert.equal(await root.locator(`a[href="#/nodes/${key('ef', '05')}"]`).count(), 0, 'a link to a hidden node');
        await noSidewaysScroll(page);
        const before = await page.evaluate(() => location.hash);
        await ef.locator('.req-an-plain').tap();
        await page.waitForTimeout(300);
        assert.equal(await page.evaluate(() => location.hash), before, 'plain text navigated');
        await tap(page, '.req-an-switch-btn[data-table="receivers"]');
        await page.waitForSelector('.req-an-table[data-table="receivers"]');
        const r14 = root.locator('tr[data-prefix="14"] td[data-col="nodes"]');
        assert.equal(await r14.locator('.req-an-plain bdi').innerText(), 'Share b');
        assert.equal(await r14.locator(`a[href="#/nodes/${key('14', '23')}?section=node-requests"]`).count(), 1, 'a visible node keeps its link');
        assert.equal(await root.locator(`a[href="#/nodes/${key('14', '24')}?section=node-requests"]`).count(), 0);
        assert.equal(await root.locator('tr[data-prefix="11"] td[data-col="top"] .req-an-plain bdi').innerText(), 'One sided');
        await noSidewaysScroll(page);
        if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.SCREENSHOT_DIR, `1548-${width}-name-hidden.png`), fullPage: true });
      }, { width, height, answer: hiddenSample });
    }

    await check('a partly counted period says so and names nobody', async (page) => {
      await page.goto(BASE + '/#/analytics?tab=requests');
      await page.waitForSelector('.req-an-coverage');
      const text = flat(await page.locator('.req-an').innerText());
      assert(text.includes('Only 84 of the last 168 hours are fully counted'), text);
      assert(!text.includes('One sided'), 'a name on a partly counted period');
      assert(!text.includes('Probable exit'), 'a pair name on a partly counted period');
    }, { answer: { ...sample, coverageHours: 84 } });

    await check('the real local endpoint renders its own counts', async (page, calls) => {
      const res = await page.request.get(BASE + '/api/analytics/requests');
      assert(res.ok(), 'local endpoint: ' + res.status());
      const data = await res.json();
      assert(Array.isArray(data.senders.rows) && Array.isArray(data.receivers.rows), 'shape');
      await page.goto(BASE + '/#/analytics?tab=requests');
      await page.waitForSelector('.req-an-count');
      const rows = await page.locator('.req-an tbody tr').count();
      assert.equal(rows, data.senders.rows.length);
      if (rows) assert.equal(await page.locator('.req-an tbody tr').first().getAttribute('data-prefix'), data.senders.rows[0].prefix);
      assert.equal(calls.length, 1);
    }, { real: true });

    console.log(`\n${passed} passed`);
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exit(1); });
