/**
 * E2E (updates through MeshView): the operator's Scout updates section of
 * Tools → Node owners (#/tools/node-owners?view=updates, drawn by
 * public/gateway-update-admin.js), in a real browser against a running
 * server with the CI fixture.
 *
 * The CI server runs with accounts and the gateway off, so Playwright
 * answers /api/account/config, /api/account (signed out), the owners page's
 * default /api/admin/account-links and /api/admin/gateway/update* in the
 * shapes of cmd/server/gateway_update.go, checks X-API-Key on every admin
 * call, and plays the ingestor: a queued request is pending on the first
 * read back and published on the next; the Scout then answers started, its
 * next status shows a new build (unconfirmed) and the window ends
 * (updated), one step a read. Nothing is written anywhere and nothing goes
 * on air.
 *
 * Asserts, at 1280x800 light and 375x560 dark (real taps from a cold start):
 *   1. the Scouts: a row each with model, build, last heard and downlink
 *      state; a name with markup as text; Update on for the Scout that can
 *      be asked, off with its reason for the others (no update offered,
 *      the limit with when it may go again); the tab pressed and
 *      ?view=updates in the link;
 *   2. the log: "Back on the old build" for a rollback; "No new version
 *      seen" with when the Scout was last heard and "not heard since the
 *      update" when its last status is older than the start;
 *   3. asking: the first press arms the button, the second posts once for
 *      the Scout with the key; the result line goes from queued to "Sent to
 *      the Scout"; the request is in the hash, the key in no URL, storage
 *      or cookie; at 1280 the update's row then reads under way, "Updated,
 *      not confirmed (until HH:MM)" and "Updated", one GET per refresh, and
 *      the refresh stops once nothing is open;
 *   4. a refusal with a reason says why and keeps the key; updates off on
 *      the server says so and every button is off; leaving the page stops
 *      the refresh;
 *   5. 375x560 dark: each row a card of labelled cells, 44 px buttons,
 *      nothing scrolls sideways, the dark theme on; no page errors anywhere.
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-gateway-update-admin-e2e.js
 * Optional: SCREENSHOT_DIR=<dir> writes screenshots.
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const path = require('path');
const { tapWhenSettled } = require('./tests/e2e-tap');
const { closeDropsRoutes } = require('./tests/e2e-quiet-close');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname)) throw new Error('local server only');
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';
const ADMIN_KEY = 'e2e-admin-key-not-a-real-one';

// Made-up Scouts.
const HILL = 'A1'.repeat(32);
const VALLEY = 'B2'.repeat(32);
const RIDGE = 'C3'.repeat(32);
const REQ = 'd4'.repeat(16);

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }
const now = () => Math.floor(Date.now() / 1000);
const hm = (sec) => { const d = new Date(sec * 1000); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });

  // o: { viewport, theme, refuse (the POST's reason, with status 409),
  // updatesOff (the server's switch) }
  async function newCtx(o) {
    const mobile = o.viewport.width < 600;
    const ctx = closeDropsRoutes(await browser.newContext({ viewport: o.viewport, hasTouch: mobile, isMobile: mobile }));
    await ctx.addInitScript((t) => {
      try {
        if (!sessionStorage.getItem('e2e-init')) {
          sessionStorage.setItem('e2e-init', '1');
          localStorage.setItem('meshcore-theme', t);
          localStorage.setItem('meshcore-user-level', 'experienced');
          for (const h of ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']) localStorage.setItem('meshcore-gesture-hints-' + h, 'seen');
        }
      } catch (_) {}
    }, o.theme || 'light');
    await ctx.routeWebSocket(/.*/, () => {});
    const t0 = now();
    // The ingestor's state: polls of the request, and the update's stage
    // once published (1 published, 2 started, 3 unconfirmed, 4 updated).
    const rec = { t0: t0, gets: [], posts: [], keys: [], reqPolls: 0, stage: 0, startedAt: 0, unconfirmedAt: 0 };
    const json = (r, status, body) => r.fulfill({ status: status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    await ctx.route((u) => u.pathname === '/api/account/config', (r) => json(r, 200, { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200 }));
    await ctx.route((u) => u.pathname === '/api/account', (r) => json(r, 401, { error: 'not signed in' }));
    await ctx.route((u) => u.pathname === '/api/admin/account-links', (r) => json(r, 200, { links: [], next: null }));
    function body() {
      const n = now();
      const hill = { id: HILL, name: 'Hill <img src=x onerror="window.__xss=1">', iata: 'CPH', source: 'devauth', state: 'on', update: true,
        model: 'Heltec V3', firmwareVersion: 'scout-1.4.0 (b120)', at: n - 20, heardAt: n - 5, askable: true };
      if (rec.stage >= 1 && rec.stage < 4) Object.assign(hill, { askable: false, blocked: 'update_in_progress' });
      if (rec.stage >= 4) Object.assign(hill, { askable: false, blocked: 'update_limit', nextAt: rec.startedAt + 6 * 3600, firmwareVersion: 'scout-1.5.0 (b130)' });
      const log = [
        { id: 'e5'.repeat(16), createdAt: t0 - 9000, askedBy: 'operator', observer: VALLEY, name: 'Valley', source: 'devauth', status: 'started',
          publishedAt: t0 - 9000, resultAt: t0 - 8990, startedAt: t0 - 8990, outcome: 'rolled_back', outcomeAt: t0 - 8000,
          firmwareBefore: 'scout-1.3.0 (b110)', firmwareAfter: 'scout-1.4.0 (b120)', heardAt: t0 - 60 },
        { id: 'f6'.repeat(16), createdAt: t0 - 8000, askedBy: 'site_admin', accountId: 'acct-7', observer: RIDGE, name: 'Ridge', source: 'devauth',
          status: 'started', publishedAt: t0 - 8000, resultAt: t0 - 7990, startedAt: t0 - 7990, outcome: 'no_new_version', outcomeAt: t0 - 7990 + 1800,
          firmwareBefore: 'scout-1.4.0 (b120)', heardAt: t0 - 9500 },
      ];
      if (rec.stage >= 1) {
        const row = { id: REQ, createdAt: rec.postedAt, askedBy: 'operator', observer: HILL, name: 'Hill', source: 'devauth', status: 'published',
          publishedAt: rec.postedAt, resultAt: null, startedAt: null, outcomeAt: null, firmwareBefore: 'scout-1.4.0 (b120)', heardAt: n - 5 };
        if (rec.stage >= 2) Object.assign(row, { status: 'started', resultAt: rec.startedAt, startedAt: rec.startedAt });
        if (rec.stage >= 3) Object.assign(row, { outcome: 'unconfirmed', outcomeAt: rec.unconfirmedAt, firmwareAfter: 'scout-1.5.0 (b130)' });
        if (rec.stage >= 4) Object.assign(row, { outcome: 'updated', outcomeAt: rec.unconfirmedAt + 720 });
        log.unshift(row);
      }
      return {
        ready: true, enabled: !o.updatesOff, reason: o.updatesOff ? 'updates_disabled' : undefined, now: n,
        perScoutHours: 6, confirmMinutes: 12, noNewVersionMinutes: 30,
        scouts: [
          hill,
          { id: VALLEY, name: 'Valley', source: 'devauth', state: 'off', update: false, model: 'RAK4631', firmwareVersion: 'scout-1.4.0 (b120)',
            at: n - 40, heardAt: n - 60, askable: false, blocked: 'observer_no_update' },
          { id: RIDGE, name: 'Ridge', source: 'devauth', state: 'on', update: true, model: '', firmwareVersion: '', at: n - 50, heardAt: null,
            askable: false, blocked: 'update_limit', nextAt: t0 + 3600 },
        ],
        log: log,
      };
    }
    await ctx.route((u) => u.pathname.startsWith('/api/admin/gateway/'), async (r) => {
      const req = r.request();
      const u = new URL(req.url());
      const key = req.headers()['x-api-key'] || '';
      rec.keys.push(key);
      if (key !== ADMIN_KEY) return json(r, 401, { error: 'unauthorized' });
      if (u.pathname === '/api/admin/gateway/update' && req.method() === 'GET') {
        rec.gets.push(u.search);
        // The update moves on one step a read once published.
        if (rec.stage >= 1 && rec.stage < 4) {
          rec.stage++;
          if (rec.stage === 2) rec.startedAt = now();
          if (rec.stage === 3) rec.unconfirmedAt = now();
        }
        const b = body();
        const id = u.searchParams.get('request');
        if (id) {
          if (id !== REQ || !rec.postedAt) b.request = { id: id, status: 'unknown' };
          else if (rec.reqPolls++ === 0) b.request = { id: id, status: 'pending' };
          else {
            if (rec.stage === 0) { rec.stage = 1; Object.assign(b, body()); }
            b.request = { id: id, status: 'published' };
          }
        }
        return json(r, 200, b);
      }
      const m = /^\/api\/admin\/gateway\/update\/([0-9A-Fa-f]{64})$/.exec(u.pathname);
      if (m && req.method() === 'POST') {
        rec.posts.push(m[1]);
        if (o.refuse) return json(r, 409, { error: 'refused', reason: o.refuse });
        rec.postedAt = now();
        return json(r, 202, { id: REQ });
      }
      return json(r, 404, { error: 'not mocked' });
    });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e.message)));
    return { ctx, page, rec, errors, mobile };
  }

  async function shot(page, name) {
    if (!SHOT_DIR) return;
    const vp = page.viewportSize();
    await page.setViewportSize({ width: vp.width, height: 2000 });
    await page.waitForTimeout(300);
    await page.locator('[data-testid="owners-admin"]').screenshot({ path: path.join(SHOT_DIR, name + '.png') });
    await page.setViewportSize(vp);
  }
  async function noSideways(page) {
    const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert(over <= 1, 'the page scrolls sideways by ' + over + ' px');
  }
  async function bigEnough(page) {
    const small = await page.$$eval('[data-testid="owners-admin-updates"] button', (els) => els.filter((e) => {
      const r = e.getBoundingClientRect();
      return r.width && (r.height < 44 || r.width < 44);
    }).map((e) => e.textContent + ' ' + Math.round(e.getBoundingClientRect().height)));
    assert(!small.length, 'buttons under 44 px: ' + small.join(', '));
  }
  async function press(page, sel, mobile) {
    if (mobile) await tapWhenSettled(page, sel);
    else await page.click(sel);
  }
  // open: the section from a cold link, unlocked with the key.
  async function open(page, mobile) {
    await page.goto(BASE + '/#/tools/node-owners?view=updates', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="owners-admin-key"]', { timeout: 15000 });
    if (mobile) await tapWhenSettled(page, '[data-testid="owners-admin-key"]');
    await page.fill('[data-testid="owners-admin-key"]', ADMIN_KEY);
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-testid="gw-update-scout"]', { timeout: 10000 });
  }
  const scoutBtn = (id) => '[data-testid="gw-update-scout"][data-id="' + id + '"] [data-testid="gw-update-button"]';
  const outcomeOf = (page, id) => page.$eval('[data-testid="gw-update-log-row"][data-id="' + id + '"]', (tr) =>
    [tr.querySelector('[data-testid="gw-update-outcome"]').textContent, tr.querySelector('[data-testid="gw-update-detail"]').hidden ? '' :
      tr.querySelector('[data-testid="gw-update-detail"]').textContent]);

  const LAYOUTS = [
    { name: '1280x800 light', viewport: { width: 1280, height: 800 }, theme: 'light', follow: true },
    { name: '375x560 dark', viewport: { width: 375, height: 560 }, theme: 'dark', follow: false },
  ];
  for (const L of LAYOUTS) {
    console.log('-- ' + L.name + ' --');
    await step(L.name + ': the Scouts, the log and an update asked for', async () => {
      const { ctx, page, rec, errors, mobile } = await newCtx(L);
      try {
        await open(page, mobile);
        assert(await page.$eval('[data-testid="owners-admin-updates-tab"]', (b) => b.getAttribute('aria-pressed')) === 'true', 'the tab is not pressed');
        assert(/[?&]view=updates/.test(await page.evaluate(() => location.hash)), 'the view is not in the link');
        const rows = await page.$$eval('[data-testid="gw-update-scout"]', (els) => els.map((tr) => ({
          id: tr.getAttribute('data-id'), text: tr.textContent, off: tr.querySelector('button').disabled,
          why: tr.querySelector('[data-testid="gw-update-why"]').hidden ? '' : tr.querySelector('[data-testid="gw-update-why"]').textContent,
        })));
        assert(rows.map((r) => r.id).join() === [HILL, VALLEY, RIDGE].join(), 'rows ' + JSON.stringify(rows));
        assert(rows[0].text.includes('Hill <img') && rows[0].text.includes('Heltec V3') && rows[0].text.includes('scout-1.4.0 (b120)') && !rows[0].off && !rows[0].why,
          'Hill ' + JSON.stringify(rows[0]));
        assert(rows[1].off && rows[1].why === 'The Scout’s status does not offer updates' && rows[1].text.includes('Off (updates only)'), 'Valley ' + JSON.stringify(rows[1]));
        assert(rows[2].off && rows[2].why === 'Can be asked again at ' + hm(rec.t0 + 3600), 'Ridge ' + JSON.stringify(rows[2]));
        assert(await page.evaluate(() => window.__xss === undefined && !document.querySelector('[data-testid="owners-admin-updates"] img')), 'markup ran');
        const [rb] = await outcomeOf(page, 'e5'.repeat(16));
        assert(rb === 'Back on the old build', 'rollback reads ' + rb);
        const [nnv, nnvDetail] = await outcomeOf(page, 'f6'.repeat(16));
        assert(nnv === 'No new version seen' && /^Last heard .+ · not heard since the update$/.test(nnvDetail), 'no new version reads ' + nnv + ' / ' + nnvDetail);
        const shotName = 'gateway-update-admin-' + L.name.replace(/\W+/g, '-');
        await shot(page, shotName);
        if (mobile) {
          // Each row a card: no header row, every cell labelled.
          const card = await page.evaluate(() => {
            const t = document.querySelector('[data-testid="gw-update-scouts"]');
            const td = t.querySelector('tbody td');
            return { thead: getComputedStyle(t.querySelector('thead')).display, td: getComputedStyle(td).display,
              label: getComputedStyle(td, '::before').content, theme: document.documentElement.getAttribute('data-theme'),
              fg: getComputedStyle(td).color, bg: getComputedStyle(document.body).backgroundColor };
          });
          assert(card.thead === 'none' && card.td === 'block' && card.label === '"Scout"', 'not cards: ' + JSON.stringify(card));
          assert(card.theme === 'dark' && card.fg !== card.bg, 'not dark: ' + JSON.stringify(card));
        }
        await bigEnough(page);
        await noSideways(page);
        // Ask: armed by the first press, posted by the second.
        await press(page, scoutBtn(HILL), mobile);
        assert(await page.$eval(scoutBtn(HILL), (b) => b.textContent) === 'Confirm update' && rec.posts.length === 0, 'the first press posted or did not arm');
        await press(page, scoutBtn(HILL), mobile);
        await page.waitForFunction(() => /^Sent to the Scout/.test(document.querySelector('[data-testid="gw-update-result"]').textContent), null, { timeout: 15000 });
        assert(JSON.stringify(rec.posts) === JSON.stringify([HILL]), 'posts ' + JSON.stringify(rec.posts));
        assert(rec.keys.length > 0 && rec.keys.every((k) => k === ADMIN_KEY), 'a call without the key');
        assert(rec.gets.filter((g) => g === '?request=' + REQ).length === 2, 'read backs ' + JSON.stringify(rec.gets));
        assert((await page.evaluate(() => location.hash)).includes('view=updates&request=' + REQ), 'the request is not in the hash');
        const leaked = await page.evaluate((k) => location.href.includes(k) || JSON.stringify(localStorage).includes(k) ||
          JSON.stringify(sessionStorage).includes(k) || document.cookie.includes(k), ADMIN_KEY);
        assert(!leaked, 'the key is in the URL, storage or a cookie');
        await page.waitForSelector('[data-testid="gw-update-log-row"][data-id="' + REQ + '"][data-mine="yes"]', { timeout: 10000 });
        await shot(page, shotName + '-asked');
        if (L.follow) {
          await page.waitForFunction((id) => /^Updating since/.test(document.querySelector('[data-testid="gw-update-log-row"][data-id="' + id + '"] [data-testid="gw-update-outcome"]').textContent), REQ, { timeout: 15000 });
          await page.waitForFunction((id) => /^Updated, not confirmed \(until \d\d:\d\d\)$/.test(document.querySelector('[data-testid="gw-update-log-row"][data-id="' + id + '"] [data-testid="gw-update-outcome"]').textContent), REQ, { timeout: 15000 });
          const [unc] = await outcomeOf(page, REQ);
          assert(unc === 'Updated, not confirmed (until ' + hm(rec.unconfirmedAt + 720) + ')', 'unconfirmed reads ' + unc);
          await page.waitForFunction((id) => document.querySelector('[data-testid="gw-update-log-row"][data-id="' + id + '"] [data-testid="gw-update-outcome"]').textContent === 'Updated', REQ, { timeout: 15000 });
          assert(await page.$eval(scoutBtn(HILL), (b) => b.disabled), 'Update on again inside the limit');
          const n = rec.gets.length;
          await page.waitForTimeout(6500);
          assert(rec.gets.length === n, 'still refreshing with nothing open: ' + JSON.stringify(rec.gets.slice(n)));
          assert(rec.gets.every((g) => g === '' || g === '?request=' + REQ), 'a GET other than the list: ' + JSON.stringify(rec.gets));
          await shot(page, shotName + '-updated');
        }
        assert(!errors.length, 'page errors: ' + errors.join('; '));
      } finally { await ctx.close(); }
    });
  }

  console.log('-- refusals and edges (1280x800) --');
  const DESK = { width: 1280, height: 800 };
  await step('a refusal with a reason says why and keeps the key', async () => {
    const { ctx, page, rec, errors } = await newCtx({ viewport: DESK, refuse: 'update_in_progress' });
    try {
      await open(page, false);
      await page.click(scoutBtn(HILL));
      await page.click(scoutBtn(HILL));
      await page.waitForFunction(() => /^Not requested/.test(document.querySelector('[data-testid="gw-update-result"]').textContent), null, { timeout: 10000 });
      assert(await page.$eval('[data-testid="gw-update-result"]', (e) => e.textContent) === 'Not requested: an update of this Scout is under way.', 'the refusal text');
      assert(!(await page.$('[data-testid="owners-admin-key"]')), 'asked for the key again');
      assert(!(await page.evaluate(() => location.hash)).includes('request='), 'a refused request in the hash');
      assert(rec.posts.length === 1, 'posts ' + JSON.stringify(rec.posts));
      assert(!errors.length, 'page errors: ' + errors.join('; '));
    } finally { await ctx.close(); }
  });

  await step('updates off on the server: said, every button off, the log still reads', async () => {
    const { ctx, page, errors } = await newCtx({ viewport: DESK, updatesOff: true });
    try {
      await open(page, false);
      const off = await page.$eval('[data-testid="gw-update-off"]', (e) => [e.hidden, e.textContent]);
      assert(!off[0] && /gateway\.updates\.enabled/.test(off[1]), 'the note ' + JSON.stringify(off));
      assert(await page.$$eval('[data-testid="gw-update-button"]', (bs) => bs.every((b) => b.disabled)), 'a button is on');
      assert((await page.$$('[data-testid="gw-update-log-row"]')).length === 2, 'the log');
      await shot(page, 'gateway-update-admin-updates-off');
      assert(!errors.length, 'page errors: ' + errors.join('; '));
    } finally { await ctx.close(); }
  });

  await step('leaving the page stops the refresh', async () => {
    const { ctx, page, rec, errors } = await newCtx({ viewport: DESK });
    try {
      await open(page, false);
      await page.click(scoutBtn(HILL));
      await page.click(scoutBtn(HILL));
      await page.waitForFunction(() => /^Sent to the Scout/.test(document.querySelector('[data-testid="gw-update-result"]').textContent), null, { timeout: 15000 });
      await page.evaluate(() => { location.hash = '#/packets'; });
      await page.waitForFunction(() => !document.querySelector('[data-testid="owners-admin-updates"]'), null, { timeout: 10000 });
      const n = rec.gets.length;
      await page.waitForTimeout(6500);
      assert(rec.gets.length === n, 'GETs after leaving: ' + JSON.stringify(rec.gets.slice(n)));
      assert(!errors.length, 'page errors: ' + errors.join('; '));
    } finally { await ctx.close(); }
  });

  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
