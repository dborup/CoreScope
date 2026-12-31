/** M2: Requests from the mesh. Use the real node list/detail UI and local API.
 * #2063: the section counts nothing; it says why, how many known nodes
 * share the prefix and links to Analytics › Requests. One real /requests
 * response is checked as-is; controlled contract-shaped answers exercise
 * visibility, errors, stale answers and shared prefixes regardless of the
 * fixture's login history. External requests are blocked in Chromium.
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
const WHY = 'We cannot count the requests to this node. A request names its receiver only by the first two characters of the key';
// Every digit in the section but the known-node count and the prefix is a
// number that is not certain for this node (#2063). Names are left out.
async function onlyCertainDigits(root, allowed) {
  const text = await root.evaluate(e => {
    const c = e.cloneNode(true);
    c.querySelectorAll('bdi').forEach(b => b.remove());
    return c.textContent.replace(/\s+/g, ' ');
  });
  let rest = text;
  for (const a of allowed) rest = rest.split(a).join(' ');
  assert(!/\d/.test(rest), 'a number that is not certain for this node: ' + text);
}
// The answer's other nodes moved onto the asked node's first byte, as the
// server lists only nodes with that byte.
const onPrefix = (answer, pk) => Array.isArray(answer.sharedPrefix)
  ? { ...answer, sharedPrefix: answer.sharedPrefix.map(p => ({ ...p, pubkey: pk.slice(0, 2).toLowerCase() + p.pubkey.slice(2) })) } : answer;
const otherReceiver = node => node.public_key.slice(0, 2).toLowerCase() + key('11', '2').slice(2);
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
  let nodes;
  try {
    const res = await client.get('/api/nodes?limit=2000');
    assert(res.ok());
    const data = await res.json();
    nodes = data.nodes || data;
  } finally { await client.dispose(); }
  const byRole = role => nodes.filter(n => n.role === role && /^[a-f\d]{64}$/i.test(n.public_key) && n.name);
  const repeaters = byRole('repeater');
  const repeater = repeaters.find(n => n.public_key === key('01', '1')) || repeaters[0];
  const room = byRole('room')[0];
  const companion = byRole('companion')[0];
  const located = repeaters.find(n => n !== repeater && n.lat && n.lon);
  assert(repeater && room && companion && located, 'fixture needs a repeater, room, companion and a second repeater with a position');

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
      return route.fulfill({ status, json: onPrefix(answer || sample, new URL(route.request().url()).pathname.split('/')[3]) });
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
  // The section as a reader finds it: the reason with the number of known
  // nodes (the node and Other receiver), the link to Analytics, the other
  // node folded away, and none of the counts of the answer. open: whether
  // the fold is already open (a redraw keeps it so).
  async function complete(page, calls, node, open = false) {
    const prefix = node.public_key.slice(0, 2).toUpperCase();
    await page.locator(section + ' .node-requests-text').waitFor();
    const root = page.locator(section);
    const contents = (await root.innerText()).replace(/\s+/g, ' ');
    for (const t of ['REQUESTS FROM THE MESH', 'Link to section',
      WHY + ', and 2 known nodes start with ' + prefix + '.', 'See the requests to all of them together: Analytics › Requests',
      'Other known nodes that start with ' + prefix]) {
      assert(contents.includes(t), 'missing ' + t + ' in ' + contents);
    }
    assert(!/Asked|a day|requests? in the|Logins|Airtime|flood|Who asks|Prefix 12|Probable exit|probably|How is this counted/.test(contents), 'a count or a guess: ' + contents);
    await onlyCertainDigits(root, ['2 known nodes', prefix]);
    assert.equal(await root.locator('img').count(), 0, 'untrusted name was parsed as HTML');
    assert.equal(await page.evaluate(() => window.__requestsXss), undefined);
    assert.equal(await root.locator('a[href="#/analytics?tab=requests&rtable=receivers&rprefix=' + prefix.toLowerCase() + '"]').count(), 1);
    assert.equal(await root.locator('a[href="#/nodes/' + otherReceiver(node) + '"]').count(), 1);
    const noOverflow = async () => assert.equal(await root.evaluate(e => e.scrollWidth - e.clientWidth), 0, 'section overflows sideways');
    await noOverflow();
    const fold = root.locator('details.node-requests-help');
    assert.equal(await fold.evaluate(d => d.open), open, open ? 'the open fold closed on a redraw' : 'the fold is open from the start');
    if (!open) {
      await root.locator('summary').tap();
      await root.getByRole('link', { name: 'Other receiver' }).waitFor({ state: 'visible' });
    }
    await noOverflow();
    const small = await root.evaluate(e => matchMedia('(pointer: coarse)').matches
      ? [...e.querySelectorAll('a, summary')].filter(x => x.getBoundingClientRect().height < 43.5).map(x => x.textContent) : []);
    assert.deepEqual(small, [], 'touch targets under 44px');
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
          // #2063: the fold opened before the redraw is still open.
          await complete(page, calls, node, true);
          if (process.env.SCREENSHOT_DIR) {
            await page.locator(section).evaluate(el => el.scrollIntoView({ block: 'start', behavior: 'instant' }));
            await page.screenshot({path: path.join(process.env.SCREENSHOT_DIR, `1335-${width}-${theme}.png`)});
          }
          if (width === 768) {
            // Tab stays in the sheet: the folded links are no stop, the unfolded are.
            const focused = () => page.evaluate(() => document.activeElement.textContent.trim() || document.activeElement.className);
            await tap(page, section + ' summary');
            await page.locator('.slide-over-close').focus();
            await page.keyboard.press('Shift+Tab');
            assert.equal(await focused(), 'Other known nodes that start with ' + node.public_key.slice(0, 2).toUpperCase());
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
            await waitText(page, '2 known nodes');
            assert.equal(calls.length, 2, 'reopened slide-over needs one request');
            await tap(page, section + ' a[href*="?section=node-requests"]');
            await page.waitForSelector('#nodeFullBody ' + section);
            await page.waitForSelector('.slide-over-panel', { state: 'detached', timeout: 5000 });
            await page.locator('#nodeFullBody ' + section).getByText('2 known nodes', { exact: false }).waitFor();
            assert.equal(await page.evaluate(() => location.hash), `#/nodes/${node.public_key}?section=node-requests`);
            assert.equal(calls.length, 3, 'new full view needs one request');
          }
        }, { width, height: heights[width] || 800, theme });
      }
    }
    await check('deep link: the actual local endpoint gives the number of known nodes', async (page, calls) => {
      const res = await page.request.get(BASE + `/api/nodes/${repeater.public_key}/requests`);
      assert(res.ok(), 'local /requests API: ' + res.status());
      const data = await res.json();
      await page.goto(BASE + `/#/nodes/${repeater.public_key}?section=node-requests`);
      await page.waitForSelector(section + ' .node-requests-text');
      const got = await page.locator(section + ' .node-requests-text').innerText();
      const prefix = repeater.public_key.slice(0, 2).toUpperCase();
      assert(Array.isArray(data.sharedPrefix), 'the endpoint lists the other known nodes');
      assert.equal(got, data.sharedPrefix.length
        ? `${WHY}, and ${data.sharedPrefix.length + 1} known nodes start with ${prefix}.`
        : `${WHY}, here ${prefix}. No other known node starts with ${prefix}, but a node that is not known here can.`);
      await onlyCertainDigits(page.locator(section), [prefix, data.sharedPrefix.length + 1 + ' known nodes']);
      await page.waitForFunction(() => {
        const el = document.getElementById('node-requests');
        const y = el.getBoundingClientRect().top;
        return y >= 0 && y < innerHeight;
      });
      assert.equal(calls.length, 1);
    }, { real: true });
    // #2063: what used to show a partly counted period, a capped list and
    // probable names now shows none of it.
    for (const [name, answer] of [['nothing confirmed and the list capped', { ...sample, coverageHours: 0, incomplete: true, sharedPrefix: [], requesters: [{ prefix: 'ab', requests: 7 }] }],
      ['a partly counted window, and a name that is markup', { ...sample, coverageHours: 30, sharedPrefix: [{ pubkey: key('11', '2'), name: hostileName, role: 'room' }] }]]) {
      await check(`${name}: no count, no coverage line and no name`, async (page, calls) => {
        await page.goto(BASE + `/#/nodes/${repeater.public_key}?section=node-requests`);
        await page.locator(section + ' .node-requests-text').waitFor();
        const text = (await page.locator(section).innerText()).replace(/\s+/g, ' ');
        assert(!/fully counted|could not confirm|too low|may be incomplete|Probable exit|probably/.test(text), text);
        if (!answer.sharedPrefix.length) {
          assert(text.includes('No other known node starts with'), text);
          assert.equal(await page.locator(section + ' details').count(), 0, 'a list of no visible nodes');
        }
        await onlyCertainDigits(page.locator(section), [repeater.public_key.slice(0, 2).toUpperCase(), '2 known nodes']);
        assert.equal(await page.locator(section + ' img').count(), 0, 'untrusted name was parsed as HTML');
        assert.equal(await page.evaluate(() => window.__requestsXss), undefined);
        assert.equal(calls.length, 1);
      }, { answer });
    }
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
    await check('404 unavailable; companion never fetches', async (page, calls) => {
      await page.goto(BASE + `/#/nodes/${repeater.public_key}`);
      await page.waitForFunction(() => document.getElementById('node-requests')?.hidden === true);
      await page.goto(BASE + `/#/nodes/${companion.public_key}`);
      await page.waitForSelector('#node-stats');
      assert.equal(await page.locator(section).count(), 0);
      assert.equal(calls.length, 1);
    }, { status: 404 });
    await check('503: what holds without the answer, no count of nodes and no automatic retry', async (page, calls) => {
      await page.goto(BASE + `/#/nodes/${room.public_key}`);
      const prefix = room.public_key.slice(0, 2).toUpperCase();
      await waitText(page, `${WHY}, here ${prefix}, and other nodes can start with ${prefix} too.`);
      await waitText(page, `See the requests to prefix ${prefix}: Analytics › Requests`);
      await onlyCertainDigits(page.locator(section), [prefix]);
      await page.waitForTimeout(300);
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
        await waitText(page, 'Loading…');
        await started;
        await page.evaluate(pk => { location.hash = '#/nodes/' + pk; }, room.public_key);
        await page.waitForSelector(section + `[data-node="${room.public_key}"]`);
        await waitText(page, '2 known nodes');
        await page.evaluate(pk => { location.hash = '#/nodes/' + pk; }, repeater.public_key);
        await page.waitForSelector(section + `[data-node="${repeater.public_key}"]`);
        await waitText(page, '2 known nodes');
        releaseFirst();
        await finished;
        // Wait until the browser has finished consuming the held response.
        await page.waitForLoadState('networkidle');
        assert(!(await page.locator(section).innerText()).includes('4 known nodes'), 'the late answer replaced the view');
        assert.equal(calls.length, 3);
      } finally { releaseFirst(); }
    }, { answer: (() => { let n = 0; return async route => {
      if (++n === 1) {
        firstStarted();
        await held;
        const pk = new URL(route.request().url()).pathname.split('/')[3];
        try { await route.fulfill({ json: onPrefix({ ...sample, sharedPrefix: [sample.sharedPrefix[0], { pubkey: key('11', '3'), name: 'Late' }, { pubkey: key('11', '4'), name: 'Later' }] }, pk) }); }
        finally { firstFinished(); }
      } else await route.fulfill({ json: onPrefix(sample, new URL(route.request().url()).pathname.split('/')[3]) });
    }; })() });
  } finally { await browser.close(); }
  console.log(`${passed} node-request E2E cases passed`);
})().catch(err => { console.error(err); process.exitCode = 1; });
