/**
 * E2E: the observer page's Telemetry section, the
 * Scout's list, in a real browser against a running server with the CI
 * fixture. Playwright answers /api/gateway/telemetry/observer/{key} (the
 * list, the key in any case, as cmd/server/gateway_telemetry_observer.go
 * does), today's and the period answers of the repeater the cold start opens
 * (tests/node-telemetry-e2e-mock.js), and adds gatewayTelemetry: true to
 * /api/config/client. Nothing is written anywhere.
 *
 * Asserts:
 *   1. opened at a lower-case observer id (an observers row whose MQTT topic
 *      spells its key so; Playwright serves the fixture observer under it):
 *      one request, with that id as the page has it; a row a repeater, its
 *      name linked to #/nodes/{pk}/telemetry and when its last reading came
 *      ("No reading through this observer yet" before the first through it);
 *      a hostile name stays text; the
 *      section right after Direct Neighbors; a new time range draws it
 *      again with no second request; 1280x800, light;
 *   2. dark at 1280x800: the names in the theme's link colour, the times
 *      muted, nothing scrolls sideways;
 *   3. an empty list, and a list that fails: no section, the region empty;
 *   4. the client config says telemetry is off: no request to
 *      /api/gateway/telemetry at all, and no section;
 *   5. real taps at 375x560 from a cold start: Home, More, Observers, the
 *      Scout's row, Open full detail, then a repeater's name, which opens
 *      its Telemetry view (drawn from the mocks); every name 44 px tall to
 *      tap; nothing scrolls sideways; light and dark;
 *   6. a row asked through a repeater in between: "via <M>"
 *      between its name and its time, M a 44 px link to its node page in
 *      the link colour ("via" muted), a hostile name as text, or its prefix
 *      as text when the site knows no one repeater by it; a real tap on M
 *      opens its page; 375x560, light and dark.
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-observer-telemetry-e2e.js
 * Optional: SCREENSHOT_DIR=<dir> writes screenshots.
 */
'use strict';
const { chromium } = require('playwright');
const path = require('path');
const { tapWhenSettled } = require('./tests/e2e-tap');
const { contextMaker } = require('./tests/node-telemetry-e2e-mock');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname)) throw new Error('local server only');
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';
const HOSTILE = '<img src=x onerror="window.__xss=1">';
const SECTION = '[data-testid="observer-telemetry"]';
const LINK = '[data-testid="observer-telemetry-link"]';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== The Scout's list on the observer page against ${BASE} ===\n`);

  const reps = ((await (await fetch(BASE + '/api/nodes?role=repeater&limit=2')).json()).nodes || []);
  const FIX = (reps[0] || {}).public_key, FIX2 = (reps[1] || {}).public_key;
  if (!/^[0-9a-f]{64}$/.test(FIX || '') || !/^[0-9a-f]{64}$/.test(FIX2 || '') || FIX === FIX2) throw new Error('the fixture has no two repeaters');
  const FIX_NAME = reps[0].name || FIX.slice(0, 8);
  const observers = ((await (await fetch(BASE + '/api/observers')).json()).observers || []);
  const OBS = observers.find((o) => /^[0-9A-F]{64}$/.test(o.id));
  const OBS2 = observers.find((o) => /^[0-9A-F]{64}$/.test(o.id) && o !== OBS);
  if (!OBS || !OBS2) throw new Error('the fixture has no two observers with a key in upper case');
  const LOW = OBS.id.toLowerCase();
  const now = Math.floor(Date.now() / 1000);
  // The Scout's list as the server sends it: by name, the second never read
  // yet and backed off. The times ahead are off the hour: a time ahead read
  // in the same second shows rounded up (timeAgo floors the negative seconds).
  const LIST = [
    { pubkey: FIX, name: FIX_NAME, lastOkAt: now - 300, intervalMinutes: 60, backedOff: false, lastTryAt: now - 300, nextAt: now + 3300 },
    { pubkey: FIX2, name: HOSTILE, lastOkAt: null, intervalMinutes: 360, backedOff: true, lastTryAt: now - 7200, nextAt: now + 12600 },
  ].sort((a, b) => a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1);
  const SCOUT = { [OBS.id]: LIST };
  const newCtx = contextMaker(browser, FIX, OBS);

  const scoutGets = (rec) => rec.gets.filter((g) => g.startsWith('/api/gateway/telemetry/observer/'));
  async function shot(page, name) {
    if (!SHOT_DIR) return;
    await page.screenshot({ path: path.join(SHOT_DIR, name + '.png') });
  }
  // The observer under its key in lower case: Playwright serves the fixture
  // observer's answers (upper-case id) for it, its own row's id spelled so.
  async function lowerCaseObserver(ctx) {
    await ctx.route((u) => u.pathname.startsWith('/api/observers/' + LOW), async (r) => {
      const u = new URL(r.request().url());
      u.pathname = u.pathname.replace(LOW, OBS.id);
      const real = await r.fetch({ url: u.toString() });
      if (u.pathname !== '/api/observers/' + OBS.id || real.status() !== 200) return r.fulfill({ response: real });
      const o = await real.json();
      o.id = LOW;
      return r.fulfill({ response: real, body: JSON.stringify(o) });
    });
  }
  // The page has drawn everything it draws on open: the observer, its
  // Direct Neighbors, and the charts; then a moment for anything late.
  async function opened(page) {
    await page.waitForFunction(() => {
      const t = document.getElementById('obsTitle');
      const nb = document.getElementById('obsNeighborsRegion');
      return t && t.textContent !== 'Observer Detail' && nb && !/Loading/.test(nb.textContent);
    }, null, { timeout: 20000 });
    await page.waitForTimeout(500);
  }
  async function noSideways(page) {
    const m = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth, body: document.body.scrollWidth, vw: window.innerWidth }));
    assert(m.doc <= m.vw && m.body <= m.vw, 'scrolls sideways: ' + JSON.stringify(m));
  }
  // The rows as drawn: each name, its link, how often, its time, its box.
  const rowsOf = (page) => page.$$eval('[data-testid="observer-telemetry-row"]', (rows) => rows.map((li) => {
    const a = li.querySelector('a');
    const r = a.getBoundingClientRect();
    const often = li.querySelector('.nt-scout-often');
    return { name: a.textContent, href: a.getAttribute('href'), often: often ? often.textContent : '', when: li.querySelector('.nt-scout-when').textContent,
      h: r.height, right: r.right };
  }));
  // A colour as the page resolves a CSS variable, for comparing with a computed colour.
  const varColour = (page, v) => page.evaluate((name) => {
    const p = document.createElement('span');
    p.style.color = 'var(' + name + ')';
    document.body.appendChild(p);
    const c = getComputedStyle(p).color;
    p.remove();
    return c;
  }, v);
  async function sectionInView(page) {
    await page.$eval(SECTION, (e) => e.scrollIntoView({ block: 'start' }));
    await page.evaluate(() => window.scrollBy(0, -60));
    await page.waitForTimeout(300);
  }

  // ── 1. The list at a lower-case observer id ───────────────────────────
  await step('a lower-case observer id: one request, a row a repeater with its link and its last reading, a hostile name as text, after Direct Neighbors; 1280x800 light', async () => {
    const { ctx, page, rec, errors } = await newCtx({ viewport: { width: 1280, height: 800 }, scout: SCOUT });
    await lowerCaseObserver(ctx);
    await page.goto(BASE + '/#/observers/' + LOW, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(SECTION, { timeout: 20000 });
    await opened(page);
    assert(JSON.stringify(scoutGets(rec)) === JSON.stringify(['/api/gateway/telemetry/observer/' + LOW]), 'requests: ' + scoutGets(rec));
    const rows = await rowsOf(page);
    assert(rows.length === 2, 'rows: ' + JSON.stringify(rows));
    for (const [i, r] of LIST.entries()) {
      assert(rows[i].name === r.name && rows[i].href === '#/nodes/' + r.pubkey + '/telemetry', 'row ' + i + ': ' + JSON.stringify(rows[i]));
      assert(r.lastOkAt ? /^Last reading .*ago$/.test(rows[i].when) : rows[i].when === 'No reading through this observer yet', 'row ' + i + ' time: ' + rows[i].when);
      assert((r.backedOff ? /^Asked every 6 hours: no answer lately, last 2h ago, next in 3h$/ : /^Asked every hour, last 5m ago, next in 5\dm$/).test(rows[i].often),
        'row ' + i + ' how often: ' + rows[i].often);
    }
    const sec = await page.$eval(SECTION, (s) => ({
      heading: s.querySelector('h4').textContent.trim(), imgs: s.querySelectorAll('img').length, xss: window.__xss,
      // In document order: Direct Neighbors, this section, the charts. Other
      // sections may stand between them (#951's relays).
      after: s.parentNode.id === 'obsTelemetryRegion' &&
        !!(document.getElementById('obsNeighborsHeading').compareDocumentPosition(s) & Node.DOCUMENT_POSITION_FOLLOWING) &&
        !!(s.compareDocumentPosition(document.getElementById('obsChartsRegion')) & Node.DOCUMENT_POSITION_FOLLOWING),
      text: s.textContent,
    }));
    assert(sec.heading === 'Telemetry' && sec.after, 'the section: ' + JSON.stringify(sec));
    assert(sec.imgs === 0 && sec.xss === undefined, 'the hostile name made an element: ' + JSON.stringify(sec));
    // Nothing but the heading, the first line, the observer's load against
    // its limits and the rows: no word, and no number, of the repeaters the
    // server left out.
    const only = ' Telemetry' + 'MeshView asks these repeaters for their readings through this observer, at their owners’ request.' +
      'In the last hour MeshView sent 7 requests through this observer, of at most 20 an hour. They go 3 s apart or more, and MeshView looks for the ones due every 30 s.' + rows.map((r) => r.name + r.often + r.when).join('');
    assert(sec.text === only, 'the section says more: ' + JSON.stringify(sec.text));
    await shot(page, 'observer-telemetry-1280-light');
    // A new time range draws the page again: the section again, from the same answer.
    await page.selectOption('#obsDaysSelect', '30');
    await page.waitForFunction(() => !document.querySelector('[data-testid="observer-telemetry"]'), null, { timeout: 10000 }).catch(() => {});
    await page.waitForSelector(SECTION, { timeout: 20000 });
    await opened(page);
    assert(scoutGets(rec).length === 1 && (await rowsOf(page)).length === 2, 'after a new range: ' + scoutGets(rec));
    assert(errors.length === 0, 'page errors: ' + errors);
    await ctx.close();
  });

  // ── 2. Dark ───────────────────────────────────────────────────────────
  await step('dark at 1280x800: names in the link colour, how often and times muted, nothing sideways', async () => {
    const { ctx, page, errors } = await newCtx({ viewport: { width: 1280, height: 800 }, theme: 'dark', scout: SCOUT });
    await page.goto(BASE + '/#/observers/' + OBS.id, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(SECTION, { timeout: 20000 });
    await opened(page);
    assert(await page.evaluate(() => document.documentElement.getAttribute('data-theme')) === 'dark', 'not dark');
    const link = await varColour(page, '--link-color');
    const muted = await varColour(page, '--text-muted');
    const got = await page.$$eval('[data-testid="observer-telemetry-row"]', (rows) => rows.map((li) => [
      getComputedStyle(li.querySelector('a')).color, getComputedStyle(li.querySelector('.nt-scout-when')).color,
      getComputedStyle(li.querySelector('.nt-scout-often')).color]));
    assert(got.length === 2 && got.every(([a, w, o]) => a === link && w === muted && o === muted), 'colours ' + JSON.stringify(got) + ', want ' + link + ' / ' + muted);
    await noSideways(page);
    await sectionInView(page);
    await shot(page, 'observer-telemetry-1280-dark');
    assert(errors.length === 0, 'page errors: ' + errors);
    await ctx.close();
  });

  // ── 3. Nothing to show ────────────────────────────────────────────────
  for (const [name, o] of [['an empty list', { scout: SCOUT }], ['a list that fails (500)', { scout: SCOUT, scoutStatus: 500 }]]) {
    await step(name + ': no section, the region empty', async () => {
      const id = o.scoutStatus ? OBS.id : OBS2.id;
      const { ctx, page, rec, errors } = await newCtx(Object.assign({ viewport: { width: 1280, height: 800 } }, o));
      await page.goto(BASE + '/#/observers/' + id, { waitUntil: 'domcontentloaded' });
      await opened(page);
      assert(JSON.stringify(scoutGets(rec)) === JSON.stringify(['/api/gateway/telemetry/observer/' + id]), 'requests: ' + scoutGets(rec));
      const region = await page.$eval('#obsTelemetryRegion', (r) => ({ kids: r.children.length, text: r.textContent, h: r.getBoundingClientRect().height }));
      assert(region.kids === 0 && region.text === '' && region.h === 0 && !(await page.$(SECTION)), 'region: ' + JSON.stringify(region));
      assert(errors.length === 0, 'page errors: ' + errors);
      await ctx.close();
    });
  }

  // ── 4. The gate off ───────────────────────────────────────────────────
  await step('the client config says telemetry is off: no request to /api/gateway/telemetry, no section', async () => {
    const { ctx, page, rec, errors } = await newCtx({ viewport: { width: 1280, height: 800 }, off: true, scout: SCOUT });
    await page.goto(BASE + '/#/observers/' + OBS.id, { waitUntil: 'domcontentloaded' });
    await opened(page);
    await page.waitForTimeout(500);
    const asked = rec.requests.filter((u) => new URL(u).pathname.startsWith('/api/gateway/'));
    assert(asked.length === 0 && rec.gets.length === 0, 'asked: ' + asked);
    assert(rec.requests.some((u) => new URL(u).pathname === '/api/config/client'), 'the client config was not read');
    assert(!(await page.$(SECTION)), 'a section');
    assert(errors.length === 0, 'page errors: ' + errors);
    await ctx.close();
  });

  // ── 5. Phone: a cold start by real taps, light and dark ───────────────
  for (const theme of ['light', 'dark']) {
    await step('375x560 ' + theme + ' from a cold start: Home, More, Observers, the Scout, Open full detail, a repeater, its Telemetry view; real taps, 44 px names, nothing sideways', async () => {
      const { ctx, page, rec, errors } = await newCtx({ viewport: { width: 375, height: 560 }, theme: theme, scout: SCOUT });
      await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
      await tapWhenSettled(page, '[data-bottom-nav-tab="more"]');
      await tapWhenSettled(page, '[data-bottom-nav-more-route="observers"]');
      await page.waitForFunction(() => location.hash.indexOf('#/observers') === 0, null, { timeout: 10000 });
      const row = '#obsTable tr[data-observer-id="' + OBS.id + '"] td[data-testid="obs-cell-name"]';
      await page.waitForSelector(row, { timeout: 30000 });
      await tapWhenSettled(page, row, { minHeight: 20 });
      await page.waitForSelector('.slide-over-panel a.btn-primary[href^="#/observers/"]', { state: 'visible', timeout: 10000 });
      await page.waitForTimeout(400); // the slide-over's open transition
      await tapWhenSettled(page, '.slide-over-panel a.btn-primary[href^="#/observers/"]', { minHeight: 20 });
      await page.waitForFunction((id) => location.hash === '#/observers/' + encodeURIComponent(id), OBS.id, { timeout: 10000 });
      await page.waitForSelector(SECTION, { timeout: 20000 });
      await opened(page);
      assert(scoutGets(rec).length === 1, 'requests: ' + scoutGets(rec));
      await noSideways(page);
      const rows = await rowsOf(page);
      assert(rows.length === 2 && rows.every((r) => r.h >= 44 && r.right <= 375), 'rows at 375 px: ' + JSON.stringify(rows));
      await sectionInView(page);
      await shot(page, 'observer-telemetry-375-' + theme);
      const fix = LINK + '[href="#/nodes/' + FIX + '/telemetry"]';
      await tapWhenSettled(page, fix);
      await page.waitForFunction((pk) => location.hash === '#/nodes/' + pk + '/telemetry', FIX, { timeout: 10000 });
      await page.waitForFunction(() => window.__ntv.drawn >= 1, null, { timeout: 20000 });
      await page.waitForSelector('[data-testid="node-telemetry-tile"]', { timeout: 10000 });
      await noSideways(page);
      assert(errors.length === 0, 'page errors: ' + errors);
      await ctx.close();
    });
  }

  // ── 6. Through a repeater in between ────────────────────
  const HOP_LIST = [
    { pubkey: FIX, name: FIX_NAME, lastOkAt: now - 300, hops: [{ prefix: FIX2.slice(0, 4), pubkey: FIX2, name: HOSTILE }] },
    { pubkey: FIX2, name: 'Valley', lastOkAt: null, hops: [{ prefix: 'e5e5', pubkey: '', name: '' }] },
  ];
  for (const theme of ['light', 'dark']) {
    await step('375x560 ' + theme + ': a row through a repeater in between says via it, a 44 px link to its page or its prefix as text; a real tap opens it', async () => {
      const { ctx, page, errors } = await newCtx({ viewport: { width: 375, height: 560 }, theme: theme, scout: { [OBS.id]: HOP_LIST } });
      await page.goto(BASE + '/#/observers/' + encodeURIComponent(OBS.id), { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(SECTION, { timeout: 20000 });
      await opened(page);
      const hops = await page.$$eval('[data-testid="observer-telemetry-row"]', (rows) => rows.map((li) => {
        const v = li.querySelector('.nt-scout-hop');
        const h = v && v.querySelector('[data-testid="observer-telemetry-hop"]');
        if (!h) return null;
        const r = h.getBoundingClientRect();
        return { text: v.textContent, tag: h.tagName, href: h.getAttribute('href'), h: r.height, right: r.right, colour: getComputedStyle(h).color, via: getComputedStyle(v).color,
          order: Array.from(li.children).map((c) => c.className) };
      }));
      const link = await varColour(page, '--link-color'), muted = await varColour(page, '--text-muted');
      assert(hops.length === 2 && hops[0] && hops[0].text === 'via ' + HOSTILE && hops[0].tag === 'A' && hops[0].href === '#/nodes/' + FIX2 &&
        hops[0].h >= 44 && hops[0].right <= 375 && hops[0].colour === link && hops[0].via === muted, 'the hop: ' + JSON.stringify(hops) + ' ' + link + ' ' + muted);
      assert(JSON.stringify(hops[0].order) === JSON.stringify(['nt-scout-name', 'nt-scout-hop', 'nt-scout-when']), 'order ' + JSON.stringify(hops[0].order));
      assert(hops[1] && hops[1].text === 'via e5e5' && hops[1].tag === 'SPAN' && hops[1].href === null, 'an unknown hop: ' + JSON.stringify(hops[1]));
      const rows = await rowsOf(page);
      assert(/^Last reading .*ago$/.test(rows[0].when) && rows[1].when === 'No reading through this observer yet', 'times ' + JSON.stringify(rows));
      const xss = await page.$eval(SECTION, (s) => [s.querySelectorAll('img').length, window.__xss]);
      assert(xss[0] === 0 && xss[1] === undefined, 'the hostile hop made an element: ' + JSON.stringify(xss));
      await noSideways(page);
      await sectionInView(page);
      await shot(page, 'observer-telemetry-hop-375-' + theme);
      await tapWhenSettled(page, SECTION + ' a[data-testid="observer-telemetry-hop"]');
      await page.waitForFunction((pk) => location.hash === '#/nodes/' + pk, FIX2, { timeout: 10000 });
      assert(errors.length === 0, 'page errors: ' + errors);
      await ctx.close();
    });
  }

  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
