/**
 * E2E (updates through MeshView): a site admin's Update the Scout block on
 * a node's full page (public/node-scout-update.js), in a real browser
 * against a running server with the CI fixture.
 *
 * The CI server runs with accounts and the gateway off, so Playwright
 * answers /api/account* and /api/gateway/* in the shapes of
 * cmd/server/gateway_update.go: a fixture repeater is the Scout, and GET
 * /api/gateway/update/{observer} answers scout: null for every other node.
 * Once a request is posted the read back is pending once, then published,
 * and the account's own request (mine) moves on one step a read: published,
 * started, unconfirmed, updated. Nothing is written anywhere and nothing
 * goes on air.
 *
 * Asserts:
 *   1. at 1280x800 light and 375x560 dark (real taps): a site admin opening
 *      the Scout's page with ?section=node-scout-update gets the block,
 *      scrolled to, with the build, model, last heard and downlink state;
 *      a markup name stays text; Update, then Confirm update, posts once,
 *      same-origin JSON with the session and no key; the result line says
 *      the answer shows below, the request goes into the link, and the
 *      account's last request reads in the operator's words, at 1280 on to
 *      Updating since, Updated, not confirmed (until HH:MM) and Updated,
 *      after which the refresh stops; 44 px buttons, nothing sideways,
 *      dark is dark, no page errors;
 *   2. the link with ?scout-update= reads that request back first;
 *   3. a refusal with a reason says why and puts nothing in the link;
 *   4. an owner of the node who is no site admin: no block and no update
 *      read at all; a site admin with updates off (no gatewayUpdates in the
 *      client config): no update read either; a site admin on a node that
 *      is no Scout: one read, no block, no refresh;
 *   5. leaving the page stops the refresh.
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-node-scout-update-e2e.js
 * Optional: SCREENSHOT_DIR=<dir> writes screenshots.
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const path = require('path');
const { tapWhenSettled: tapCentred } = require('./tests/e2e-tap');
const { recordReRenders, readerScrolls } = require('./tests/node-page-settled');
const { closeDropsRoutes } = require('./tests/e2e-quiet-close');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname)) throw new Error('local server only');
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';
const REQ = 'd4'.repeat(16);
const ACCOUNT = '9a'.repeat(16);
const ODD_NAME = 'Hill <img src=x onerror="window.__xss=1">';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }
const now = () => Math.floor(Date.now() / 1000);
const hm = (sec) => { const d = new Date(sec * 1000); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
// Every coordinate tap comes after the reader's own scroll to the control.
async function tapWhenSettled(page, sel) {
  await readerScrolls(page);
  return tapCentred(page, sel);
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  console.log(`\n=== Update the Scout on the node page against ${BASE} ===\n`);

  const res = await fetch(BASE + '/api/nodes?role=repeater&limit=1');
  const fixture = ((await res.json()).nodes || [])[0];
  if (!fixture || !/^[0-9a-f]{64}$/.test(fixture.public_key)) throw new Error('the fixture has no repeater');
  const SCOUT = fixture.public_key;
  const UP = SCOUT.toUpperCase();
  const cres = await fetch(BASE + '/api/nodes?role=companion&limit=1');
  const companion = ((await cres.json()).nodes || [])[0];
  if (!companion || !/^[0-9a-f]{64}$/.test(companion.public_key)) throw new Error('the fixture has no companion');
  const OTHER = companion.public_key;

  // o: { viewport, theme, owner (a verified owner of the Scout, no site
  // admin), refuse ({status, reason} for the POST) }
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
    await recordReRenders(ctx);
    await ctx.routeWebSocket(/.*/, () => {});
    // The server's client config, with updates through MeshView on unless
    // the step turns them off (gatewayUpdates; the CI server has no gateway).
    await ctx.route((u) => u.pathname === '/api/config/client', async (r) => {
      const res = await r.fetch();
      const body = await res.json();
      if (o.updates === false) delete body.gatewayUpdates;
      else body.gatewayUpdates = true;
      return r.fulfill({ response: res, json: body });
    });
    const t0 = now();
    // The server's side: reads, posts, and the request's stage once
    // posted (1 published, 2 started, 3 unconfirmed, 4 updated).
    const rec = { t0: t0, gets: [], posts: [], postHeaders: [], reqPolls: 0, stage: 0, startedAt: 0, unconfirmedAt: 0, postedAt: 0 };
    const json = (r, status, body, headers) => r.fulfill({ status: status, headers: Object.assign({ 'content-type': 'application/json' }, headers || {}), body: JSON.stringify(body) });
    function scoutBody() {
      const n = now();
      const scout = { id: UP, name: ODD_NAME, iata: 'CPH', state: 'on', update: true, model: 'Heltec V3', firmwareVersion: 'scout-1.4.0 (b120)',
        at: n - 20, heardAt: n - 5, askable: true };
      if (rec.stage >= 1 && rec.stage < 4) Object.assign(scout, { askable: false, blocked: 'update_in_progress' });
      if (rec.stage >= 4) Object.assign(scout, { askable: false, blocked: 'update_limit', nextAt: rec.startedAt + 6 * 3600, firmwareVersion: 'scout-1.5.0 (b130)' });
      let mine = null;
      if (rec.stage >= 1) {
        mine = { id: REQ, createdAt: rec.postedAt, status: 'published', publishedAt: rec.postedAt, resultAt: null, startedAt: null, outcomeAt: null,
          firmwareBefore: 'scout-1.4.0 (b120)', heardAt: n - 5 };
        if (rec.stage >= 2) Object.assign(mine, { status: 'started', resultAt: rec.startedAt, startedAt: rec.startedAt });
        if (rec.stage >= 3) Object.assign(mine, { outcome: 'unconfirmed', outcomeAt: rec.unconfirmedAt, firmwareAfter: 'scout-1.5.0 (b130)' });
        if (rec.stage >= 4) Object.assign(mine, { outcome: 'updated', outcomeAt: rec.unconfirmedAt + 720 });
      }
      return { ready: true, enabled: true, now: n, perScoutHours: 6, confirmMinutes: 12, noNewVersionMinutes: 30, scout: scout, mine: mine };
    }
    await ctx.route((u) => u.pathname.startsWith('/api/account') || u.pathname.startsWith('/api/gateway/'), async (r) => {
      const req = r.request();
      const u = new URL(req.url());
      const p = u.pathname;
      if (p === '/api/account/config') return json(r, 200, { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200 });
      if (p === '/api/account' && req.method() === 'GET') {
        const body = { accountId: ACCOUNT, identityPrefix: 'a1b2c3d4', identityName: 'E2E', signedInAt: Date.now(), myNodes: [],
          limits: { maxMyNodes: 200, maxOwnersPerNode: 5, maxNodesPerCode: 20, maxLinkedNodes: 200, objectionDays: 30 },
          links: [], notices: [], unreadNotices: 0 };
        if (o.owner) {
          body.links = [{ pubkey: SCOUT, name: fixture.name || 'Repeater', role: 'repeater', linkId: '0'.repeat(31) + '1', tier: 'verified',
            method: 'manual', linkedAt: Date.UTC(2026, 10, 1), showPublic: false, showPublicConsent: 0, objectionOpen: false, coOwners: [] }];
        } else body.gatewaySiteAdmin = true;
        return json(r, 200, body);
      }
      const m = /^\/api\/gateway\/update\/([0-9A-Fa-f]{64})$/.exec(p);
      if (m && req.method() === 'GET') {
        rec.gets.push(m[1] + u.search);
        if (m[1].toUpperCase() !== UP) return json(r, 200, { ready: true, enabled: true, now: now(), perScoutHours: 6, confirmMinutes: 12, noNewVersionMinutes: 30, scout: null, mine: null });
        // The update moves on one step a read once published.
        if (rec.stage >= 1 && rec.stage < 4) {
          rec.stage++;
          if (rec.stage === 2) rec.startedAt = now();
          if (rec.stage === 3) rec.unconfirmedAt = now();
        }
        const b = scoutBody();
        const id = u.searchParams.get('request');
        if (id) {
          if (id !== REQ) b.request = { id: id, status: 'unknown' };
          else if (!rec.postedAt) b.request = { id: id, status: 'published' }; // an earlier request, from the link
          else if (rec.reqPolls++ === 0) b.request = { id: id, status: 'pending' };
          else {
            if (rec.stage === 0) { rec.stage = 1; Object.assign(b, scoutBody()); }
            b.request = { id: id, status: 'published' };
          }
        }
        return json(r, 200, b);
      }
      if (m && req.method() === 'POST') {
        rec.posts.push(m[1]);
        rec.postHeaders.push({ type: req.headers()['content-type'] || '', key: req.headers()['x-api-key'] || '', body: req.postData() });
        if (o.refuse) return json(r, o.refuse.status, { error: 'refused', reason: o.refuse.reason }, o.refuse.status === 429 ? { 'retry-after': '3600' } : null);
        rec.postedAt = now();
        return json(r, 202, { id: REQ });
      }
      // The rest of the gateway (Remote access, telemetry): off for this suite.
      return json(r, 404, { error: 'not found' });
    });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e.message)));
    return { ctx, page, rec, errors, mobile };
  }

  async function shot(page, name) {
    if (!SHOT_DIR) return;
    await page.locator('#node-scout-update').screenshot({ path: path.join(SHOT_DIR, name + '.png') });
  }
  async function noSideways(page) {
    const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert(over <= 1, 'the page scrolls sideways by ' + over + ' px');
  }
  // The layout box: right after a tap a button is still :active, whose
  // scale(0.97) press feedback the bounding box would count.
  async function bigEnough(page) {
    const small = await page.$$eval('#node-scout-update button', (els) => els.filter((e) =>
      e.offsetWidth && (e.offsetHeight < 44 || e.offsetWidth < 44)).map((e) => e.textContent + ' ' + e.offsetHeight));
    assert(!small.length, 'buttons under 44 px: ' + small.join(', '));
  }
  async function press(page, sel, mobile) {
    if (mobile) await tapWhenSettled(page, sel);
    else await page.click(sel);
  }
  const BTN = '[data-testid="node-scout-update-button"]';
  const text = (page, id) => page.$eval('[data-testid="' + id + '"]', (e) => e.textContent);
  async function openScout(page, suffix) {
    await page.goto(BASE + '/#/nodes/' + SCOUT + (suffix || ''), { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#node-scout-update:not([hidden]) ' + BTN, { timeout: 20000 });
  }

  const LAYOUTS = [
    { name: '1280x800 light', viewport: { width: 1280, height: 800 }, theme: 'light', follow: true },
    { name: '375x560 dark', viewport: { width: 375, height: 560 }, theme: 'dark', follow: false },
  ];
  for (const L of LAYOUTS) {
    console.log('-- ' + L.name + ' --');
    await step(L.name + ': a site admin asks the Scout to update from its node page', async () => {
      const { ctx, page, rec, errors, mobile } = await newCtx(L);
      try {
        await openScout(page, '?section=node-scout-update');
        assert(JSON.stringify(rec.gets) === JSON.stringify([UP]), 'reads ' + JSON.stringify(rec.gets));
        await page.waitForFunction(() => {
          const r = document.getElementById('node-scout-update').getBoundingClientRect();
          return r.top >= -2 && r.top < innerHeight / 2;
        }, null, { timeout: 15000 });
        const facts = await page.evaluate(() => ['build', 'model', 'heard', 'state'].map((k) =>
          document.querySelector('[data-testid="node-scout-update-' + k + '"]').textContent));
        assert(facts[0] === 'scout-1.4.0 (b120)' && facts[1] === 'Heltec V3' && facts[2] !== '—' && facts[3] === 'On', 'facts ' + JSON.stringify(facts));
        assert(await page.$eval(BTN, (b) => b.getAttribute('aria-label')) === 'Update ' + ODD_NAME, 'the button’s name');
        assert(await page.evaluate(() => window.__xss === undefined && !document.querySelector('#node-scout-update img')), 'markup ran');
        assert(await page.$eval('[data-testid="node-scout-update-mine"]', (e) => e.hidden), 'a last request before any');
        const shotName = 'node-scout-update-' + L.name.replace(/\W+/g, '-');
        if (mobile) {
          const look = await page.evaluate(() => {
            const sec = document.getElementById('node-scout-update');
            const cs = getComputedStyle(sec);
            return { theme: document.documentElement.getAttribute('data-theme'), fg: cs.color, bg: getComputedStyle(document.body).backgroundColor,
              inner: sec.getBoundingClientRect().width - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight),
              btn: document.querySelector('[data-testid="node-scout-update-button"]').getBoundingClientRect().width };
          });
          assert(look.theme === 'dark' && look.fg !== look.bg, 'not dark: ' + JSON.stringify(look));
          assert(look.btn >= look.inner - 2, 'the button is not full width at 375: ' + JSON.stringify(look));
        }
        await shot(page, shotName);
        await bigEnough(page);
        await noSideways(page);
        await press(page, BTN, mobile);
        assert(await page.$eval(BTN, (b) => b.textContent) === 'Confirm update' && rec.posts.length === 0, 'the first press posted or did not arm');
        await bigEnough(page);
        await press(page, BTN, mobile);
        await page.waitForFunction(() => /^Sent to the Scout/.test(document.querySelector('[data-testid="node-scout-update-result"]').textContent), null, { timeout: 15000 });
        assert(await text(page, 'node-scout-update-result') === 'Sent to the Scout. Its answer shows below.', 'the result line');
        assert(JSON.stringify(rec.posts) === JSON.stringify([UP]), 'posts ' + JSON.stringify(rec.posts));
        const h = rec.postHeaders[0];
        assert(/^application\/json/.test(h.type) && h.body === '{}' && !h.key, 'the POST ' + JSON.stringify(h));
        assert(rec.gets.filter((g) => g === UP + '?request=' + REQ).length === 2, 'read backs ' + JSON.stringify(rec.gets));
        assert((await page.evaluate(() => location.hash)).includes('scout-update=' + REQ), 'the request is not in the link');
        await page.waitForSelector('[data-testid="node-scout-update-mine"]:not([hidden])', { timeout: 10000 });
        assert(/^Your last request, .+:$/.test(await page.$eval('[data-testid="node-scout-update-mine"] .nsu-meta', (e) => e.textContent)), 'when it was asked');
        await shot(page, shotName + '-asked');
        if (L.follow) {
          const outcome = () => page.$eval('[data-testid="node-scout-update-outcome"]', (e) => e.textContent);
          await page.waitForFunction(() => /^Updating since/.test(document.querySelector('[data-testid="node-scout-update-outcome"]').textContent), null, { timeout: 15000 });
          assert(await text(page, 'node-scout-update-why') === 'An update of this Scout is under way', 'the button’s reason while it runs');
          await page.waitForFunction(() => /^Updated, not confirmed \(until \d\d:\d\d\)$/.test(document.querySelector('[data-testid="node-scout-update-outcome"]').textContent), null, { timeout: 15000 });
          const unc = await outcome();
          assert(unc === 'Updated, not confirmed (until ' + hm(rec.unconfirmedAt + 720) + ')', 'unconfirmed reads ' + unc);
          await page.waitForFunction(() => document.querySelector('[data-testid="node-scout-update-outcome"]').textContent === 'Updated', null, { timeout: 15000 });
          assert(await text(page, 'node-scout-update-builds') === 'scout-1.4.0 (b120) → scout-1.5.0 (b130)', 'the builds');
          assert(await text(page, 'node-scout-update-build') === 'scout-1.5.0 (b130)', 'the new build');
          assert(await page.$eval(BTN, (b) => b.disabled) && (await text(page, 'node-scout-update-why')).startsWith('Can be asked again at '), 'Update on again inside the limit');
          const n = rec.gets.length;
          await page.waitForTimeout(6500);
          assert(rec.gets.length === n, 'still refreshing with nothing open: ' + JSON.stringify(rec.gets.slice(n)));
          assert(rec.gets.every((g) => g === UP || g === UP + '?request=' + REQ), 'a read of anything else: ' + JSON.stringify(rec.gets));
          await shot(page, shotName + '-updated');
        }
        assert(!errors.length, 'page errors: ' + errors.join('; '));
      } finally { await ctx.close(); }
    });
  }

  console.log('-- links, refusals, who sees it (1280x800) --');
  const DESK = { width: 1280, height: 800 };
  await step('a link with ?scout-update= reads the request back first', async () => {
    const { ctx, page, rec, errors } = await newCtx({ viewport: DESK });
    try {
      await openScout(page, '?scout-update=' + REQ);
      await page.waitForFunction(() => /^Sent to the Scout/.test(document.querySelector('[data-testid="node-scout-update-result"]').textContent), null, { timeout: 15000 });
      assert(rec.gets[0] === UP + '?request=' + REQ, 'reads ' + JSON.stringify(rec.gets));
      assert(!errors.length, 'page errors: ' + errors.join('; '));
    } finally { await ctx.close(); }
  });

  await step('a refusal with a reason says why and puts nothing in the link', async () => {
    const { ctx, page, rec, errors } = await newCtx({ viewport: DESK, refuse: { status: 429, reason: 'update_limit' } });
    try {
      await openScout(page);
      await page.click(BTN);
      await page.click(BTN);
      await page.waitForFunction(() => /^Not requested/.test(document.querySelector('[data-testid="node-scout-update-result"]').textContent), null, { timeout: 10000 });
      assert(await text(page, 'node-scout-update-result') === 'Not requested: the Scout already started an update in the last 6 h.', 'the refusal text');
      assert(!(await page.evaluate(() => location.hash)).includes('scout-update='), 'a refused request in the link');
      assert(rec.posts.length === 1, 'posts ' + JSON.stringify(rec.posts));
      await shot(page, 'node-scout-update-refused');
      assert(!errors.length, 'page errors: ' + errors.join('; '));
    } finally { await ctx.close(); }
  });

  for (const vp of [{ width: 375, height: 560 }, DESK]) {
    await step(vp.width + ': an owner of the node who is no site admin gets no block and no update read', async () => {
      const { ctx, page, rec, errors } = await newCtx({ viewport: vp, owner: true, theme: vp.width < 600 ? 'dark' : 'light' });
      try {
        await page.goto(BASE + '/#/nodes/' + SCOUT, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#node-scout-update', { state: 'attached', timeout: 20000 });
        await page.waitForTimeout(2500);
        assert(await page.$eval('#node-scout-update', (e) => e.hidden && !e.children.length), 'a block for an owner');
        assert(rec.gets.length === 0 && rec.posts.length === 0, 'update reads ' + JSON.stringify(rec.gets));
        assert(!errors.length, 'page errors: ' + errors.join('; '));
      } finally { await ctx.close(); }
    });
  }

  await step('a site admin with updates off: no update read, no block', async () => {
    const { ctx, page, rec, errors } = await newCtx({ viewport: DESK, updates: false });
    try {
      await page.goto(BASE + '/#/nodes/' + SCOUT, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#node-scout-update', { state: 'attached', timeout: 20000 });
      await page.waitForFunction(() => window.MC_GATEWAY_UPDATES === false, null, { timeout: 15000 });
      await page.waitForTimeout(2500);
      assert(await page.$eval('#node-scout-update', (e) => e.hidden && !e.children.length), 'a block with updates off');
      assert(rec.gets.length === 0 && rec.posts.length === 0, 'update reads ' + JSON.stringify(rec.gets));
      assert(!errors.length, 'page errors: ' + errors.join('; '));
    } finally { await ctx.close(); }
  });

  await step('a site admin on a node that is no Scout: one read, no block, no refresh', async () => {
    const { ctx, page, rec, errors } = await newCtx({ viewport: DESK });
    try {
      await page.goto(BASE + '/#/nodes/' + OTHER, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#node-scout-update', { state: 'attached', timeout: 20000 });
      await page.waitForFunction(() => window.__ntRefreshes && window.__ntRefreshes.length > 0, null, { timeout: 15000 });
      await page.waitForTimeout(6500);
      assert(await page.$eval('#node-scout-update', (e) => e.hidden), 'a block on a node that is no Scout');
      assert(rec.gets.length >= 1 && rec.gets.every((g) => g === OTHER.toUpperCase()), 'reads ' + JSON.stringify(rec.gets));
      // One read per render of the page (its own re-render after load may
      // be a second), never a refresh.
      assert(rec.gets.length <= 2, 'refreshing: ' + JSON.stringify(rec.gets));
      assert(!errors.length, 'page errors: ' + errors.join('; '));
    } finally { await ctx.close(); }
  });

  await step('leaving the page stops the refresh', async () => {
    const { ctx, page, rec, errors } = await newCtx({ viewport: DESK });
    try {
      await openScout(page);
      await page.click(BTN);
      await page.click(BTN);
      await page.waitForFunction(() => /^Sent to the Scout/.test(document.querySelector('[data-testid="node-scout-update-result"]').textContent), null, { timeout: 15000 });
      await page.evaluate(() => { location.hash = '#/packets'; });
      await page.waitForFunction(() => !document.getElementById('node-scout-update'), null, { timeout: 10000 });
      const n = rec.gets.length;
      await page.waitForTimeout(6500);
      assert(rec.gets.length === n, 'reads after leaving: ' + JSON.stringify(rec.gets.slice(n)));
      assert(!errors.length, 'page errors: ' + errors.join('; '));
    } finally { await ctx.close(); }
  });

  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
