/** M2: Requests from the mesh. Use the real node list/detail UI and local API.
 * One real /requests response is checked as-is; controlled contract-shaped
 * answers exercise visibility, coverage, errors and shared prefixes regardless
 * of the fixture's login history. External requests are blocked in Chromium.
 */
'use strict';
const assert = require('node:assert/strict');
const { chromium, request } = require('playwright');
const path = require('node:path');
const BASE = process.env.BASE_URL || 'http://localhost:3000';
assert(['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname), 'local server required');
const section = '#node-requests';
const key = (prefix, suffix) => prefix + suffix.padStart(62, '0');
const exitKey = key('ab', '2');
const otherKey = key('ab', '3');
const identity = (pubkey, name, knownExit) => ({ pubkey, name, knownExit, matchedBy: 'login-prefix' });
const hostileName = '<img src=x onerror="window.__requestsXss=1">';
const turningName = 'Bob\u202E'; // turns all text after it, unless isolated
const sample = {
  prefix: '11', windowDays: 7, coverageHours: 168,
  requests: 840, requestsPerDay: 120, logins: 14, loginsPerDay: 2,
  responses: 700, responsesPerDay: 100, floodShare: 0.25, relays: 60,
  airtimeMsPerDay: 42000, percentile: 80, distinctRequesters: 3,
  ambiguous: true, sharedPrefix: [{ pubkey: key('11', '2'), name: 'Other receiver', role: 'room' }],
  incomplete: false,
  requesters: [
    { prefix: '12', requests: 700, requestsPerDay: 100, floodShare: 0.3,
      airtimeMsPerDay: 36000, ...identity(key('12', '1'), hostileName, false) },
    { prefix: 'cd', requests: 133 },
    { prefix: 'ab', requests: 7, requestsPerDay: 1, floodShare: 0,
      airtimeMsPerDay: 500, sharedPrefix: true,
      candidates: [identity(exitKey, 'Probable exit', true), identity(otherKey, 'Other candidate', false)] },
  ],
};

(async () => {
  const client = await request.newContext({ baseURL: BASE });
  let nodes, observer;
  try {
    const res = await client.get('/api/nodes?limit=2000');
    assert(res.ok());
    const data = await res.json();
    nodes = data.nodes || data;
    const observers = await client.get('/api/observers');
    assert(observers.ok());
    observer = (await observers.json()).observers.find(o => /^[a-f\d]{64}$/i.test(o.id));
  } finally { await client.dispose(); }
  const byRole = role => nodes.filter(n => n.role === role && /^[a-f\d]{64}$/i.test(n.public_key) && n.name);
  const repeaters = byRole('repeater');
  const repeater = repeaters.find(n => n.public_key === key('01', '1')) || repeaters[0];
  const room = byRole('room')[0];
  const companion = byRole('companion')[0];
  const located = repeaters.find(n => n !== repeater && n.lat && n.lon);
  assert(repeater && room && companion && located, 'fixture needs a repeater, room, companion and a second repeater with a position');
  assert(observer, 'fixture needs a full-key observer');

  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  let passed = 0;
  // #1534: what the page showed, for a failure message.
  async function pageState(page, calls) {
    const seen = await page.evaluate(() => {
      const short = t => (t || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      const sheet = document.querySelector('.slide-over-panel');
      const requests = document.getElementById('node-requests');
      return {
        hash: location.hash,
        sheet: sheet ? 'open ' + JSON.stringify(short(sheet.innerText)) : 'closed',
        rows: document.querySelectorAll('#nodesBody tr[data-key]').length,
        search: (document.getElementById('nodeSearch') || {}).value,
        section: !requests ? 'absent' : requests.hidden ? 'hidden' : JSON.stringify(short(requests.innerText)),
      };
    }).catch(e => ({ error: e.message }));
    if (seen.error) return 'page state unreadable: ' + seen.error;
    return `page state: hash ${JSON.stringify(seen.hash)}; slide-over ${seen.sheet}; rows ${seen.rows}; `
      + `search ${JSON.stringify(seen.search === undefined ? null : seen.search)}; requests asked ${JSON.stringify(calls)}; `
      + `section ${seen.section}`;
  }
  async function withState(page, calls, run) {
    try { return await run(); } catch (err) {
      throw new Error(err.message + '\n' + await pageState(page, calls), { cause: err });
    }
  }
  async function check(name, run, opts = {}) {
    const { width = 1280, height = 800, theme = 'light', answer, status = 200, real = false, touch = true } = opts;
    const ctx = await browser.newContext({ viewport: { width, height }, hasTouch: touch,
      isMobile: width <= 640 });
    const calls = [];
    const errors = [];
    await ctx.route(/^https?:\/\/(?!localhost|127\.0\.0\.1|\[::1\])/i, route => route.abort());
    await ctx.route(url => /^\/api\/nodes\/[^/]+\/requests$/.test(url.pathname), async route => {
      calls.push(new URL(route.request().url()).pathname);
      if (real) return route.continue();
      if (typeof answer === 'function') return answer(route);
      return route.fulfill({ status, json: answer || sample });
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
      await withState(page, calls, () => run(page, calls));
      assert.deepEqual(errors, [], 'page errors');
      passed++;
      console.log('  ✓ ' + name);
    } finally { await ctx.close(); }
  }

  const tap = (page, selector) => page.locator(selector).first().tap();
  async function coldRow(page, node, width) {
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.MeshConfigReady !== undefined);
    await page.evaluate(() => window.MeshConfigReady);
    if (!(await page.locator('.nav-link[data-route="nodes"]').isVisible())) {
      await tap(page, '[data-bottom-nav-tab="more"]');
      await tap(page, '[data-bottom-nav-more-route="nodes"]');
    } else await tap(page, '.nav-link[data-route="nodes"]');
    await page.locator('#nodeSearch').fill(node.public_key);
    // #1534: the search redraws the list 250 ms after the typing. A tap aimed
    // at the node's row in the list before the redraw lands on whatever the
    // redraw put at that spot: for the room (second row before, only row
    // after) that is empty table, and no slide-over opens.
    await page.waitForFunction(pk => {
      const rows = document.querySelectorAll('#nodesBody tr[data-key]');
      return location.hash.includes('search=') && rows.length === 1 && rows[0].dataset.key === pk;
    }, node.public_key);
    await tap(page, `tr[data-key="${node.public_key}"] td:visible`);
    if (width >= 1024) await tap(page, '#nodesRight .node-detail-btn');
  }
  async function waitText(page, text) {
    await page.locator(section).getByText(text, { exact: false }).first().waitFor();
  }
  async function complete(page, calls, node) {
    await waitText(page, 'Probable exit');
    const root = page.locator(section);
    const contents = await root.innerText();
    for (const t of ['REQUESTS FROM THE MESH', 'Asked 120 times a day', '(840 requests in the last 7 days)',
      'Logins and similar: 2 a day', 'Sent by flood: 25%', 'Airtime: about 42 s a day', 'more often than 80% of the repeaters here',
      'Other nodes share the prefix 11', 'Who asks', 'Prefix 12: probably ' + hostileName, 'Prefix CD', '133 requests',
      'Prefix AB: shared, possibly Probable exit (known exit) or Other candidate', '7 requests for the whole prefix']) {
      assert(contents.replace(/\s+/g, ' ').includes(t), 'missing ' + t + ' in ' + contents);
    }
    // Full coverage has nothing to report, and the explanation starts folded.
    assert(!/hours are fully counted|could not confirm/.test(contents), 'a coverage line with full coverage');
    assert(!contents.includes('best guess, never proof'), 'the explanation is open from the start');
    assert.equal(await root.locator('img').count(), 0, 'untrusted name was parsed as HTML');
    assert.equal(await page.evaluate(() => window.__requestsXss), undefined);
    assert.equal(await root.locator('a[href="#/observers/' + exitKey.toUpperCase() + '"]').count(), 1);
    assert.equal(await root.locator('a[href="#/nodes/' + otherKey + '"]').count(), 1);
    assert.equal(await root.locator('a[href="#/nodes/' + key('11', '2') + '"]').count(), 1);
    const noOverflow = async () => assert.equal(await root.evaluate(e => e.scrollWidth - e.clientWidth), 0, 'section overflows sideways');
    await noOverflow();
    // The numbers and the first requester come before any explanation.
    const above = await root.evaluate(e => e.querySelector('.node-requests-list li').getBoundingClientRect().top - e.getBoundingClientRect().top);
    assert(above < 290, 'the first requester starts ' + above + 'px down the section');
    await root.locator('summary').tap();
    await root.getByText('best guess, never proof').waitFor({ state: 'visible' });
    await root.getByRole('link', { name: 'Other receiver' }).waitFor({ state: 'visible' });
    await root.getByText('look the same from outside, so they are counted too').waitFor({ state: 'visible' }); // #1540
    await noOverflow();
    const small = await root.evaluate(e => matchMedia('(pointer: coarse)').matches
      ? [...e.querySelectorAll('a, summary')].filter(x => x.getBoundingClientRect().height < 43.5).map(x => x.textContent) : []);
    assert.deepEqual(small, [], 'touch targets under 44px');
    await root.locator('summary').tap();
    await root.getByText('best guess, never proof').waitFor({ state: 'hidden' });
    assert.deepEqual(calls, [`/api/nodes/${node.public_key}/requests`]);
  }

  try {
    // #1534: a timed-out wait says what the page showed, so a lost tap and a
    // slow answer can be told apart in a CI log.
    await check('a timed-out wait names the hash, sheet, rows, search and requests', async (page, calls) => {
      await page.goto(BASE + '/#/nodes');
      await page.locator('#nodesBody tr[data-key]').first().waitFor();
      const err = await withState(page, calls, () => page.locator('#no-such-thing').waitFor({ timeout: 300 }))
        .then(() => null, e => e);
      assert(err, 'the wait should time out');
      assert.match(err.message, /Timeout 300ms exceeded[\s\S]*page state: hash "#\/nodes"; slide-over closed; rows \d+; search ""; requests asked \[\]/);
    });
    const heights = { 375: 560, 360: 640 };
    for (const width of [1280, 375, 360, 768]) {
      for (const theme of ['light', 'dark']) {
        await check(`${width}x${heights[width] || 800} ${theme}: cold taps, real navigation and one request`, async (page, calls) => {
          const node = width === 768 ? room : repeater;
          await coldRow(page, node, width);
          await complete(page, calls, node);
          assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
          if (width === 768) assert.equal(await page.locator('.slide-over-content ' + section).count(), 1);
          else assert.equal(await page.locator('#nodeFullBody ' + section).count(), 1);
          // A real redraw of the same view keeps the already fetched section.
          const old = await page.locator(width === 768 ? '.slide-over-content > dl' : '#node-stats').elementHandle();
          await page.evaluate(() => {
            window.dispatchEvent(new CustomEvent('theme-refresh'));
            window.dispatchEvent(new CustomEvent('theme-refresh'));
          });
          await page.waitForFunction(old => !old.isConnected, old);
          await complete(page, calls, node);
          if (process.env.SCREENSHOT_DIR) {
            await page.locator(section).evaluate(el => el.scrollIntoView({ block: 'start', behavior: 'instant' }));
            await page.screenshot({path: path.join(process.env.SCREENSHOT_DIR, `1335-${width}-${theme}.png`)});
          }
          if (width === 768) {
            // Tab stays in the sheet: the folded links are no stop, the unfolded are.
            const focused = () => page.evaluate(() => document.activeElement.textContent.trim() || document.activeElement.className);
            await page.locator('.slide-over-close').focus();
            await page.keyboard.press('Shift+Tab');
            assert.equal(await focused(), 'How is this counted?');
            await page.keyboard.press('Tab');
            assert.equal(await focused(), 'slide-over-close');
            await tap(page, section + ' summary');
            await page.locator('.slide-over-close').focus();
            await page.keyboard.press('Shift+Tab');
            assert.equal(await focused(), 'Other receiver');
            await tap(page, section + ' summary');
            // Closing the actual slide-over ends the view, even for the same
            // node. Reopening must fetch once, not reuse the previous view.
            await tap(page, '.slide-over-close');
            await page.waitForSelector(section, { state: 'detached' });
            await tap(page, `tr[data-key="${node.public_key}"] td:visible`);
            await waitText(page, 'Probable exit');
            assert.equal(calls.length, 2, 'reopened slide-over needs one request');
            await tap(page, section + ' a[href*="?section=node-requests"]');
            await page.waitForSelector('#nodeFullBody ' + section);
            await page.waitForSelector('.slide-over-panel', { state: 'detached', timeout: 5000 });
            await page.locator('#nodeFullBody ' + section).getByText('Probable exit', { exact: true }).waitFor();
            assert.equal(await page.evaluate(() => location.hash), `#/nodes/${node.public_key}?section=node-requests`);
            assert.equal(calls.length, 3, 'new full view needs one request');
          }
        }, { width, height: heights[width] || 800, theme });
      }
    }
    await check('deep link: actual local endpoint renders its own counts', async (page, calls) => {
      const res = await page.request.get(BASE + `/api/nodes/${repeater.public_key}/requests`);
      assert(res.ok(), 'local /requests API: ' + res.status());
      const data = await res.json();
      await page.goto(BASE + `/#/nodes/${repeater.public_key}?section=node-requests`);
      await page.waitForSelector(section + ' .node-requests-headline');
      const got = await page.locator(section + ' .node-requests-headline').innerText();
      const total = new Intl.NumberFormat('en-US').format(data.requests);
      assert(data.requests === 0 ? got.startsWith('No requests counted')
        : new RegExp('^Asked .+ a day \\(' + total + ' requests? in the last ').test(got), 'real API count ' + total + ': ' + got);
      await page.waitForFunction(() => {
        const el = document.getElementById('node-requests');
        const y = el.getBoundingClientRect().top;
        return y >= 0 && y < innerHeight;
      });
      assert.equal(calls.length, 1);
    }, { real: true });
    await check('probable exit links to a real observer page by full key', async (page, calls) => {
      await coldRow(page, repeater, 768);
      await waitText(page, 'Probable exit');
      const request = page.waitForResponse(res => new URL(res.url()).pathname === '/api/observers/' + observer.id.toUpperCase());
      await tap(page, section + ' a[href="#/observers/' + observer.id.toUpperCase() + '"]');
      assert((await request).ok(), 'observer page lookup failed');
      await page.waitForSelector('.slide-over-panel', { state: 'detached' });
      assert.equal(await page.evaluate(() => location.hash), '#/observers/' + observer.id.toUpperCase());
      assert.equal(calls.length, 1);
    }, { width: 768, height: 800, answer: { ...sample, requesters: [{
      prefix: observer.id.slice(0, 2), requests: 700, ...identity(observer.id, 'Probable exit', true),
    }] } });
    await check('partial coverage and partial ranking are explicit; no identity guess', async (page, calls) => {
      await page.goto(BASE + `/#/nodes/${repeater.public_key}?section=node-requests`);
      await waitText(page, 'could not confirm how much of the last 7 days');
      const text = await page.locator(section).innerText();
      assert(text.includes('This list may be incomplete'));
      assert(text.includes('Other nodes share the prefix 11'));
      assert(!text.includes('Nodes that share the prefix'), 'a list of no visible nodes');
      assert(!text.includes('Probable exit'));
      assert.equal(calls.length, 1);
    }, { answer: { ...sample, coverageHours: 0, incomplete: true, sharedPrefix: [], requesters: [{prefix:'ab', requests: 7}] } });
    await check('partly counted window: the reader is told the numbers are too low, and no name is guessed', async (page) => {
      await page.goto(BASE + `/#/nodes/${repeater.public_key}?section=node-requests`);
      await waitText(page, 'Only 30 of the last 168 hours are fully counted');
      const text = await page.locator(section).innerText();
      assert(text.includes('probably too low'));
      assert(!text.includes('Probable exit') && !text.includes('probably <'), 'a guessed name');
    }, { answer: { ...sample, coverageHours: 30 } });
    for (const close of ['Escape', '.slide-over-close']) await check(`800x800: closing a stale slide-over (${close}) keeps the full node page and its URL under it`, async (page, calls) => {
      const full = '#/nodes/' + located.public_key;
      await page.goto(BASE + '/' + full);
      await page.waitForSelector('#nodeFullBody ' + section);
      await tap(page, '.nav-link[data-route="nodes"]');
      await page.locator('#nodeSearch').fill(repeater.public_key);
      await page.waitForFunction(() => location.hash.includes('search=')); // written after a pause in the typing
      await tap(page, `tr[data-key="${repeater.public_key}"] td:visible`);
      await page.waitForSelector('.slide-over-content ' + section);
      await page.goBack();
      while ((await page.evaluate(() => location.hash)) !== full) await page.goBack();
      await page.waitForSelector('#nodeFullBody ' + section);
      await page.locator('.slide-over-panel').waitFor({ state: 'visible' });
      await page.locator('#nodeFullMap .leaflet-map-pane').waitFor({ state: 'attached' });
      const asked = calls.length;
      if (close === 'Escape') await page.keyboard.press(close);
      else await tap(page, close);
      await page.waitForSelector('.slide-over-panel', { state: 'detached' });
      await page.evaluate(() => new Promise(done => setTimeout(done, 300))); // a wrong route change would run by now
      assert.equal(await page.evaluate(() => location.hash), full);
      assert.equal(await page.locator('#nodeFullMap .leaflet-map-pane').count(), 1, 'the map of the full page');
      // A theme change redraws the page only while its view is still owned.
      const old = await page.locator('#node-stats').elementHandle();
      await page.evaluate(() => window.dispatchEvent(new CustomEvent('theme-refresh')));
      await page.waitForFunction(old => !old.isConnected, old);
      await page.waitForSelector('#nodeFullBody ' + section);
      assert.equal(calls.length, asked, 'the page under the sheet asked again');
      // With the sheet gone, Escape goes back to the list as before.
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => location.hash === '#/nodes');
    }, { width: 800, height: 800 });
    // N1: X, the full page under the sheet, is still loading when the sheet closes.
    await check('800x800: a full page that is still loading under a closed slide-over still arrives', async (page) => {
      const full = '#/nodes/' + located.public_key;
      let release;
      const held = new Promise(resolve => { release = resolve; });
      await page.route(url => url.pathname === '/api/nodes/' + located.public_key, async route => { await held; await route.continue(); });
      try {
        await page.goto(BASE + '/' + full);
        await page.waitForSelector('#nodeFullBody');
        await tap(page, '.nav-link[data-route="nodes"]');
        await page.locator('#nodeSearch').fill(repeater.public_key);
        await page.waitForFunction(() => location.hash.includes('search='));
        await tap(page, `tr[data-key="${repeater.public_key}"] td:visible`);
        await page.waitForSelector('.slide-over-content ' + section);
        await page.goBack();
        while ((await page.evaluate(() => location.hash)) !== full) await page.goBack();
        await page.waitForSelector('#nodeFullBody');
        await page.mouse.click(20, 400); // the backdrop, left of the panel
        await page.waitForSelector('.slide-over-panel', { state: 'detached' });
        assert.equal(await page.locator('#nodeFullBody ' + section).count(), 0, 'X was not loading any more');
      } finally { release(); }
      await page.waitForSelector('#nodeFullBody ' + section);
      assert.equal(await page.evaluate(() => location.hash), full);
    }, { width: 800, height: 800 });
    await check('768x800: Tab stays in the slide-over when the section is hidden (404)', async (page) => {
      await coldRow(page, repeater, 768);
      await page.waitForFunction(() => document.querySelector('.slide-over-content #node-requests')?.hidden === true);
      const inSheet = () => page.evaluate(() => !!document.activeElement.closest('.slide-over-panel'));
      await page.locator('.slide-over-close').focus();
      await page.keyboard.press('Shift+Tab');
      assert(await inSheet() && !(await page.locator('.slide-over-close').evaluate(e => e === document.activeElement)), 'Shift+Tab from the close button found no last stop');
      await page.keyboard.press('Tab');
      assert(await page.locator('.slide-over-close').evaluate(e => e === document.activeElement), 'Tab from the last visible stop left the sheet');
    }, { width: 768, height: 800, status: 404 });
    let refuse;
    const refused = new Promise(resolve => { refuse = resolve; });
    await check('768x800: a 404 that arrives while the section has the focus leaves it in the slide-over', async (page) => {
      try {
        await coldRow(page, repeater, 768);
        await page.locator('.slide-over-content ' + section + ' a').focus();
      } finally { refuse(); }
      await page.waitForFunction(() => document.querySelector('.slide-over-content #node-requests')?.hidden === true);
      const inSheet = () => page.evaluate(() => !!document.activeElement.closest('.slide-over-panel'));
      assert(await inSheet(), 'the focus went to the page underneath');
      await page.keyboard.press('Tab');
      assert(await inSheet(), 'Tab left the sheet');
    }, { width: 768, height: 800, answer: async route => { await refused; await route.fulfill({ status: 404, json: {} }); } });
    // With a mouse: on a touch screen the links are blocks of their own.
    await check('a name with a right-to-left override does not turn the words around it', async (page) => {
      await page.goto(BASE + `/#/nodes/${repeater.public_key}?section=node-requests`);
      await waitText(page, 'Carol');
      const right = await page.locator(section + ' .node-requests-list li').first().evaluate(li => {
        const row = li.firstElementChild, at = text => {
          const n = [...row.childNodes].find(x => x.nodeType === 3 && x.data.includes(text));
          const range = document.createRange(), i = n.data.indexOf(text);
          range.setStart(n, i); range.setEnd(n, i + 1); const a = range.getBoundingClientRect();
          range.setStart(n, i + 1); range.setEnd(n, i + 2); return range.getBoundingClientRect().left > a.left;
        };
        return at('known exit');
      });
      assert(right, 'the words after the name run right to left');
    }, { touch: false, answer: { ...sample, requesters: [{ prefix: 'ab', requests: 700, sharedPrefix: true,
      candidates: [identity(exitKey, turningName, true), identity(otherKey, 'Carol', false)] }] } });
    await check('404 unavailable; companion never fetches', async (page, calls) => {
      await page.goto(BASE + `/#/nodes/${repeater.public_key}`);
      await page.waitForFunction(() => document.getElementById('node-requests')?.hidden === true);
      await page.goto(BASE + `/#/nodes/${companion.public_key}`);
      await page.waitForSelector('#node-stats');
      assert.equal(await page.locator(section).count(), 0);
      assert.equal(calls.length, 1);
    }, { status: 404 });
    await check('503 unavailable, not zero traffic and no automatic retry', async (page, calls) => {
      await page.goto(BASE + `/#/nodes/${room.public_key}`);
      await waitText(page, 'Request statistics are unavailable');
      assert.equal(await page.locator(section + ' .node-requests-headline').count(), 0);
      assert.equal(calls.length, 1);
    }, { status: 503 });
    let releaseFirst, firstStarted;
    const started = new Promise(resolve => { firstStarted = resolve; });
    let firstFinished;
    const held = new Promise(resolve => { releaseFirst = resolve; });
    const finished = new Promise(resolve => { firstFinished = resolve; });
    await check('late response on A cannot replace B or a new view of A', async (page, calls) => {
      try {
        await page.goto(BASE + `/#/nodes/${repeater.public_key}`);
        await waitText(page, 'Loading request statistics');
        await started;
        await page.evaluate(pk => { location.hash = '#/nodes/' + pk; }, room.public_key);
        await page.waitForSelector(section + `[data-node="${room.public_key}"]`);
        await waitText(page, 'Probable exit');
        await page.evaluate(pk => { location.hash = '#/nodes/' + pk; }, repeater.public_key);
        await page.waitForSelector(section + `[data-node="${repeater.public_key}"]`);
        await waitText(page, 'Probable exit');
        releaseFirst();
        await finished;
        // Wait until the browser has finished consuming the held response.
        await page.waitForLoadState('networkidle');
        assert(!(await page.locator(section).innerText()).includes('999 requests'));
        assert.equal(calls.length, 3);
      } finally { releaseFirst(); }
    }, { answer: (() => { let n = 0; return async route => {
      if (++n === 1) {
        firstStarted();
        await held;
        try { await route.fulfill({ json: { ...sample, requesters: [{prefix:'ab', requests:999}] } }); }
        finally { firstFinished(); }
      } else await route.fulfill({ json: sample });
    }; })() });
  } finally { await browser.close(); }
  console.log(`${passed} node-request E2E cases passed`);
})().catch(err => { console.error(err); process.exitCode = 1; });
