/**
 * E2E: background telemetry through another owner's Scout, with two
 * owners, against a running server with the CI fixture.
 *
 * Owner A owns two fixture repeaters (R1 and R2) and a Scout of their own;
 * owner B owns the Scout "Other owner's Scout". The CI server runs with accounts
 * and the gateway off, so Playwright plays the server for both owners'
 * pages from one shared state, in the shapes of cmd/server: /api/account*,
 * /api/gateway/observers, /api/gateway/routes/{pk} (with access own,
 * granted or ask), /api/gateway/telemetry*, /api/gateway/scout-grants* and
 * /api/gateway/scout-settings*, and gatewayTelemetry in
 * /api/config/client. A queued change is pending on the first read back
 * and applied on the second, as the ingestor does on its tick; the pause
 * follows the shared rule (awaiting_approval, not_approved, scout_closed,
 * shared_limit). Nothing is written anywhere.
 *
 * The flow, run twice: A at 375x560 light with real taps and B at 1280x800
 * dark with the mouse, then A at 1280x800 dark and B at 375x560 light:
 *   1. A's repeater R1 runs through A's own Scout; the block offers B's
 *      Scout as "ask its owner", and says before "Ask the Scout's owner"
 *      that it stands still until the Scout's owner answers; A asks: the
 *      post is {target, on, observer}, the note says asked, the pause
 *      line says it waits;
 *   2. B opens #/account?scout=<key>: that Scout's row is open, the closed
 *      row said "1 waiting", the share line and the default; B approves;
 *   3. A's R1 runs through B's Scout: no pause, the route is "approved by
 *      its owner";
 *   4. B stops it: A sees the stop's pause line;
 *   5. A's R2 (off) asks through B's Scout; B declines: A sees the
 *      decline's pause line;
 *   6. B approves both again; A's R1 runs again; B's list shows the use
 *      per repeater over 24 h;
 *   7. B sets the share to 15 (above the default) and to 0, and A sees
 *      the share's pause line at 0; an approval at 0 says it stands
 *      still; then B uses the default again.
 *   8. With sharing off on the site B's section says so, without its
 *      opening, and an approval no current owner gave reads as a former
 *      owner's; with no repeater on the Scout there is no section.
 * While a row stands still A's state line says what is set ("Set to
 * every hour through …"), never "On" or that a first request comes.
 * Then, at 375x560 light and 1280x800 dark: a row on a Scout the account
 * owned before (no request) and an approved row whose Scout has no
 * verified owner now both read the same paused line, and Ask stays on for
 * the route the row is on (off again while the request waits); an owner
 * with no Scout of their own is offered Ask. Another owner's Scout comes
 * without leftMs and cli, as the server answers it.
 * Every page: markup in names stays text, nothing scrolls sideways, no page
 * error; at 375 px every new button is 44 px tall to tap.
 * Then the Scout's own page (a fixture observer): MeshView's airtime over
 * 24 h always, the share with the stretch's length, "unknown" without one,
 * and the section for a Scout with airtime but no repeater listed.
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-scout-sharing-e2e.js
 * Optional: SCREENSHOT_DIR=<dir> writes screenshots.
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet
const path = require('path');
const { tapWhenSettled: tapCentred } = require('./tests/e2e-tap');
const { readerScrolls } = require('./tests/node-page-settled');
const { closeDropsRoutes } = require('./tests/e2e-quiet-close');

async function tapWhenSettled(page, sel, opts) {
  await readerScrolls(page);
  return tapCentred(page, sel, opts);
}

const BASE = process.env.BASE_URL || 'http://localhost:13581';
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname)) throw new Error('local server only');
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';

// Made-up keys: A's own Scout, B's Scout and MeshView's telemetry key.
const OWN_A = '7045D37977F5A6B9EECF5345C8FE42698ABBE5B39D1C44D8E900EA3786CF24AB';
const SCOUT_B = 'C5'.repeat(32);
const SCOUT_NAME = 'Other owner\'s Scout';
const OWN_NAME = 'Owner A\'s Scout';
const TKEY = 'e5'.repeat(32);
const HOSTILE = '<img src=x onerror="window.__xss=1">';
const DAY = 86400;

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }
const nowS = () => Math.floor(Date.now() / 1000);

// The pause the owner's answer carries for a row, by the shared rule.
function pausedOf(w, target) {
  const row = w.rows[target];
  if (!row.on || row.observer !== SCOUT_B) return null;
  if (w.ownerless) return 'observer_not_owned';
  switch (w.pairs[target]) {
    case 'approved': return w.share === 0 ? 'shared_limit' : null;
    case 'requested': return 'awaiting_approval';
    case 'declined': return 'not_approved';
    case 'stopped': return 'scout_closed';
  }
  return 'observer_not_owned';
}

// GET /api/gateway/routes/{pk}?for=telemetry: A's own Scout, then B's with
// its access. Without for (Remote access: Ping and Guest status) only the
// own Scout, with no access, as the server answers it.
function routesOf(w, target, telemetry, noScout) {
  const own = { observer: OWN_A, observerName: OWN_NAME, iata: 'CPH', leftMs: 30000, cli: false, snr: 6.5, hops: [] };
  if (!telemetry) return noScout ? [] : [own];
  const out = noScout ? [] : [Object.assign({ access: 'own' }, own)];
  const p = w.pairs[target];
  // A Scout with no verified owner now is offered to ask, whatever was
  // approved before (the server judges ask as if it had one).
  const access = w.ownerless ? 'ask' : p === 'approved' ? 'granted' : p === 'declined' || p === 'stopped' ? '' : 'ask';
  // Another owner's Scout carries no leftMs and no cli, as the server answers it.
  if (access) out.push({ observer: SCOUT_B, observerName: SCOUT_NAME, iata: '', snr: 9.25, hops: [], access });
  return out;
}

function stateOf(w, target) {
  const row = w.rows[target];
  const paused = pausedOf(w, target);
  const on = row.on;
  const runs = on && !paused;
  const t = nowS();
  return {
    key: TKEY, grant: 'setperm ' + TKEY + ' 1', enabled: on, observer: on ? row.observer : null, enabledAt: on ? t - DAY : null,
    lastTryAt: on ? t - 600 : null, lastOkAt: on ? t - 600 : null, lastFloodAt: null, pathAt: null, lastError: null,
    intervalMinutes: 60, backedOff: false, series: [], public: true, paused: paused,
    via: on ? { id: row.observer, key: row.observer, name: row.observer === SCOUT_B ? SCOUT_NAME : OWN_NAME, hops: [] } : null,
    autoSwitch: false, switchedAt: null, switchedFrom: null,
    schedule: { turnMinutes: 60, sensorsHours: 3, dailyHours: 24, backoffAfter: 3, backoffHours: 6, observerPerHour: 20, spacingSeconds: 3,
      tickSeconds: 30, nextAt: runs ? t + 1800 : null, unanswered: 0, followUps: [] },
  };
}

// B's lists: the Scout's value, and its grants (a request only while a row
// points at it), with the use per repeater over 24 h for an approved one.
function settingsOf(w) {
  return { defaultSharedPerHour: 10, observerPerHour: 20, sharing: w.sharing !== false,
    scouts: [{ observer: SCOUT_B, name: SCOUT_NAME, sharedPerHour: w.share, inForce: w.share == null ? 10 : w.share }] };
}
function grantsOf(w) {
  const grants = Object.keys(w.pairs).filter((t) => w.pairs[t] !== 'requested' || (w.rows[t].on && w.rows[t].observer === SCOUT_B)).map((t) => ({
    target: t, name: w.names[t], state: w.pairs[t], requestedAt: nowS() - 3600, decidedAt: w.pairs[t] === 'requested' ? null : nowS() - 60,
    givenBefore: w.pairs[t] === 'approved' && !!(w.before && w.before[t]),
    use: w.pairs[t] === 'approved' ? { count: 3, airtimeMs: 1250, lastAt: nowS() - 600,
      kinds: [{ kind: 'request', count: 2, airtimeMs: 900 }, { kind: 'path', count: 1, airtimeMs: 350 }] } : null,
  }));
  const before = grants.filter((g) => g.givenBefore).length;
  return { scouts: grants.length ? [{ observer: SCOUT_B, name: SCOUT_NAME, grantsBefore: before, grants }] : [] };
}

function accountBody(who, links) {
  return {
    identityPrefix: who === 'A' ? 'aaaa1111' : 'bbbb2222', identityName: 'Owner ' + who, signedInAt: Date.now(),
    myNodes: links.map((l) => ({ pubkey: l.pubkey, name: l.name, role: 'repeater', addedAt: 1 })),
    limits: { maxMyNodes: 200, maxOwnersPerNode: 5, maxNodesPerCode: 20, maxLinkedNodes: 200, objectionDays: 30 },
    links: links.map((l, i) => ({ pubkey: l.pubkey, name: l.name, role: 'repeater', linkId: String(i + 1).padStart(32, '0'), tier: 'verified',
      method: 'manual', linkedAt: Date.UTC(2026, 10, 1), showPublic: false, showPublicConsent: 0, objectionOpen: false, coOwners: [] })),
    notices: [], unreadNotices: 0,
  };
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== Telemetry through another owner's Scout, two owners, against ${BASE} ===\n`);
  const reps = ((await (await fetch(BASE + '/api/nodes?role=repeater&limit=2')).json()).nodes || []);
  if (reps.length < 2) throw new Error('the fixture has fewer than two repeaters');
  const R1 = reps[0].public_key, R2 = reps[1].public_key;
  // A neutral name in the owners' lists, not the fixture's.
  const R1_NAME = 'First test repeater';
  const REAL_OBS = ((await (await fetch(BASE + '/api/observers')).json()).observers || [])[0];
  if (!REAL_OBS || !REAL_OBS.id) throw new Error('the fixture has no observer');

  function newWorld() {
    const w = { pairs: {}, rows: {}, share: null, queued: {}, n: 0, posts: [], decisions: [], settings: [], names: {}, routeGets: [] };
    w.rows[R1] = { observer: OWN_A, on: true };
    w.rows[R2] = { observer: null, on: false };
    w.names[R1] = R1_NAME;
    w.names[R2] = HOSTILE;
    return w;
  }

  // One owner's browser on the shared world.
  async function ownerCtx(w, who, o) {
    const mobile = o.viewport.width < 600;
    const ctx = closeDropsRoutes(await browser.newContext({ viewport: o.viewport, hasTouch: mobile, isMobile: mobile, locale: 'en-GB', timezoneId: 'UTC' }));
    await ctx.addInitScript((t) => {
      try {
        if (!sessionStorage.getItem('e2e-init')) {
          sessionStorage.setItem('e2e-init', '1');
          localStorage.setItem('meshcore-theme', t);
          localStorage.setItem('meshcore-user-level', 'experienced');
          for (const h of ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh']) localStorage.setItem('meshcore-gesture-hints-' + h, 'seen');
        }
      } catch (_) {}
    }, o.theme);
    await ctx.routeWebSocket(/.*/, () => {});
    const json = (r, status, body) => r.fulfill({ status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    await ctx.route((u) => u.pathname === '/api/config/client', async (r) => {
      const real = await r.fetch();
      const c = await real.json();
      c.gatewayTelemetry = true;
      return r.fulfill({ response: real, body: JSON.stringify(c) });
    });
    for (const pk of [R1, R2]) {
      await ctx.route((u) => u.pathname === '/api/nodes/' + pk + '/health', async (r) => {
        const real = await r.fetch();
        const h = await real.json();
        h.directObservers = [{ observer_id: OWN_A.toLowerCase(), observer_name: OWN_NAME, packetCount: 9, avgSnr: 6.5 },
          { observer_id: SCOUT_B.toLowerCase(), observer_name: SCOUT_NAME, packetCount: 12, avgSnr: 9.25 }];
        return r.fulfill({ response: real, body: JSON.stringify(h) });
      });
    }
    const queue = (r, apply) => {
      const id = String(++w.n).padStart(32, '0');
      w.queued[id] = { polls: 0, apply };
      return id;
    };
    // The request's result on the GET's ?request=: pending once, then applied.
    const result = (id) => {
      const q = w.queued[id];
      if (!q) return { id, status: 'unknown' };
      if (q.polls++ === 0) return { id, status: 'pending' };
      if (!q.done) { q.done = true; q.apply(); }
      return { id, status: 'applied' };
    };
    await ctx.route((u) => u.pathname.startsWith('/api/account') || u.pathname.startsWith('/api/gateway/'), async (r) => {
      const req = r.request();
      const u = new URL(req.url());
      const p = u.pathname;
      const m = req.method();
      if (p === '/api/account/config') return json(r, 200, { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200 });
      if (p === '/api/account' && m === 'GET') {
        return json(r, 200, who === 'A' ? accountBody('A', [{ pubkey: R1, name: R1_NAME }, { pubkey: R2, name: 'Second test repeater' }])
          : accountBody('B', [{ pubkey: SCOUT_B.toLowerCase(), name: SCOUT_NAME }]));
      }
      if (p === '/api/gateway/observers') {
        const at = nowS();
        return json(r, 200, who === 'A'
          ? (o.noScout ? { observers: [], spacing_ms: 200, own_scouts: 0 }
            : { observers: [{ id: OWN_A, name: OWN_NAME, iata: 'CPH', v: 1, state: 'on', budget_ms: 36000, left_ms: 30000, at, usable: true }], spacing_ms: 200 })
          : { observers: [{ id: SCOUT_B, name: SCOUT_NAME, v: 1, state: 'on', budget_ms: 36000, left_ms: 36000, at, usable: true }], spacing_ms: 200 });
      }
      let mm = /^\/api\/gateway\/routes\/([0-9a-f]{64})$/.exec(p);
      if (mm && w.rows[mm[1]]) {
        const mode = u.searchParams.get('for');
        w.routeGets.push(mode || '');
        if (mode && mode !== 'telemetry') return json(r, 400, { error: 'for must be telemetry' });
        return json(r, 200, { target: mm[1], routes: routesOf(w, mm[1], mode === 'telemetry', o.noScout) });
      }
      mm = /^\/api\/gateway\/telemetry\/([0-9a-f]{64})$/.exec(p);
      if (mm && w.rows[mm[1]] && who === 'A') {
        const id = u.searchParams.get('request');
        const res = id ? result(id) : null;
        const body = stateOf(w, mm[1]);
        if (res) body.request = res;
        return json(r, 200, body);
      }
      if (p === '/api/gateway/telemetry' && m === 'POST' && who === 'A') {
        const b = JSON.parse(req.postData());
        w.posts.push(b);
        const t = b.target;
        if (!w.rows[t]) return json(r, 403, { error: 'not the owner', reason: 'not_verified_owner' });
        let entry = 'runs';
        if (b.on && b.observer === SCOUT_B) {
          if (w.ownerless) return json(r, 403, { error: 'no verified owner', reason: 'observer_not_owned' });
          const pair = w.pairs[t];
          if (pair === 'declined') return json(r, 403, { error: 'declined', reason: 'not_approved' });
          if (pair === 'stopped') return json(r, 403, { error: 'stopped', reason: 'scout_closed' });
          if (pair !== 'approved') entry = 'request';
        }
        const id = queue(r, () => {
          if (!b.on) {
            if (w.pairs[t] === 'requested') delete w.pairs[t];
            w.rows[t] = { observer: null, on: false };
            return;
          }
          if (w.pairs[t] === 'requested' && b.observer !== SCOUT_B) delete w.pairs[t];
          if (entry === 'request') w.pairs[t] = 'requested';
          w.rows[t] = { observer: b.observer, on: true };
        });
        return json(r, 202, b.on ? { id, entry } : { id });
      }
      if (p === '/api/gateway/scout-settings' && who === 'B') {
        if (m === 'POST') {
          const b = JSON.parse(req.postData());
          w.settings.push(b);
          return json(r, 202, { id: queue(r, () => { w.share = b.sharedPerHour; }) });
        }
        const body = settingsOf(w);
        const id = u.searchParams.get('request');
        if (id) body.request = result(id);
        return json(r, 200, body);
      }
      if (p === '/api/gateway/scout-grants' && who === 'B') {
        if (m === 'POST') {
          const b = JSON.parse(req.postData());
          w.decisions.push(b);
          const st = w.pairs[b.target];
          const fits = { approve: ['requested', 'declined', 'stopped'], decline: ['requested'], stop: ['approved'] }[b.action] || [];
          if (b.observer !== SCOUT_B || fits.indexOf(st) < 0) return json(r, 409, { error: 'the grant changed', reason: 'grant_changed' });
          return json(r, 202, { id: queue(r, () => { w.pairs[b.target] = { approve: 'approved', decline: 'declined', stop: 'stopped' }[b.action]; }) });
        }
        const body = grantsOf(w);
        const id = u.searchParams.get('request');
        if (id) body.request = result(id);
        return json(r, 200, body);
      }
      return json(r, 404, { error: 'not mocked' });
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e.message)));
    const mouse = !mobile;
    const tap = (sel) => mouse ? page.click(sel) : tapWhenSettled(page, sel);
    return { ctx, page, errors, tap, mobile };
  }

  async function shot(page, name, sel) {
    if (!SHOT_DIR) return;
    const vp = page.viewportSize();
    await page.setViewportSize({ width: vp.width, height: 2400 });
    await page.waitForTimeout(300);
    await page.locator(sel).screenshot({ path: path.join(SHOT_DIR, name + '.png') });
    await page.setViewportSize(vp);
  }
  async function noSideways(page) {
    const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert(over <= 1, 'scrolls sideways by ' + over + ' px');
  }
  // At 375 px every visible button of the section is 44 px tall to tap.
  async function tallEnough(page, scope) {
    const low = await page.$$eval(scope + ' button, ' + scope + ' select', (bs) => bs.filter((b) => {
      const r = b.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.height < 44;
    }).map((b) => (b.getAttribute('data-testid') || b.textContent) + ' ' + Math.round(b.getBoundingClientRect().height)));
    assert(!low.length, 'under 44 px: ' + low.join(', '));
  }
  async function noXss(page) {
    assert(await page.evaluate(() => window.__xss === undefined), 'markup in a name ran');
  }

  const block = '[data-testid="node-telemetry"]';
  // Each visit loads the page afresh (from a blank page), so it reads the
  // shared state as the other owner left it.
  async function openNode(o, pk) {
    await o.page.goto('about:blank');
    await o.page.goto(BASE + '/#/nodes/' + pk + '?section=node-remote', { waitUntil: 'domcontentloaded' });
    await o.page.waitForSelector(block + ' [data-testid="node-telemetry-toggle"]');
  }
  async function blockStatus(page, re) {
    // The block draws its status line again after a post: a moment without
    // one is waited through, not thrown.
    await page.waitForFunction((s) => {
      const e = document.querySelector('[data-testid="node-telemetry-status"]');
      return !!e && new RegExp(s).test(e.textContent);
    }, re.source, { timeout: 15000 });
  }
  // While the rule holds the row still the state line says what is set,
  // not "On", and no first request or no-answer sentence.
  async function pausedStateLine(page) {
    const st = await page.textContent(block + ' [data-testid="node-telemetry-state"]');
    assert(st.startsWith('Set to every hour through ' + SCOUT_NAME + '.') && !/^On|first request|no answer/i.test(st), 'state ' + st);
  }
  async function pausedText(page) {
    const e = await page.$('[data-testid="node-telemetry-paused"]');
    return e ? e.textContent() : '';
  }
  const scoutRow = '[data-testid="account-scout"][data-scout="' + SCOUT_B + '"]';
  async function openAccount(o) {
    await o.page.goto('about:blank');
    await o.page.goto(BASE + '/#/account?scout=' + SCOUT_B, { waitUntil: 'domcontentloaded' });
    await o.page.waitForSelector(scoutRow + '[open]');
  }
  async function repRow(page, target) {
    return scoutRow + ' [data-testid="account-scout-repeater"][data-target="' + target + '"]';
  }
  async function scoutStatus(page, re) {
    await page.waitForFunction(([row, s]) => {
      const e = document.querySelector(row + ' [data-testid="account-scout-status"]');
      return e && new RegExp(s).test(e.textContent);
    }, [scoutRow, re.source], { timeout: 15000 });
  }
  async function decide(o, target, action, re) {
    await o.tap((await repRow(o.page, target)) + ' [data-testid="account-scout-' + action + '"]');
    await scoutStatus(o.page, re);
  }

  for (const combo of [
    { a: { viewport: { width: 375, height: 560 }, theme: 'light' }, b: { viewport: { width: 1280, height: 800 }, theme: 'dark' }, tag: 'a-phone-light' },
    { a: { viewport: { width: 1280, height: 800 }, theme: 'dark' }, b: { viewport: { width: 375, height: 560 }, theme: 'light' }, tag: 'a-desk-dark' },
  ]) {
    const w = newWorld();
    const A = await ownerCtx(w, 'A', combo.a);
    const B = await ownerCtx(w, 'B', combo.b);
    try {
      await step(combo.tag + ': A asks B\u2019s Scout for a repeater that runs: told first that it stands still, then it waits', async () => {
        await openNode(A, R1);
        const route = block + ' [data-testid="node-telemetry-route"]';
        await A.page.waitForSelector(route);
        const opts = await A.page.$$eval(route + ' option', (os) => os.map((x) => [x.value, x.textContent, x.selected]));
        assert(opts.some((x) => x[0].indexOf(SCOUT_B) === 0 && /ask its owner/.test(x[1])), 'B\u2019s Scout is not offered to ask: ' + JSON.stringify(opts));
        assert(opts.find((x) => x[2])[0].indexOf(OWN_A) === 0, 'the route running is not picked: ' + JSON.stringify(opts));
        assert(!(await A.page.$(block + ' [data-testid="node-telemetry-ask-note"]')), 'the ask note before asking is picked');
        // Remote access asks the routes as before, the block in its
        // telemetry mode: only that answer holds B's Scout.
        assert(JSON.stringify(w.routeGets.slice().sort()) === JSON.stringify(['', 'telemetry']), 'routes asked ' + JSON.stringify(w.routeGets));
        const remote = await A.page.$$eval('[data-testid="node-remote-observer"] option', (os) => os.map((x) => x.value + ' ' + x.textContent));
        assert(!remote.some((x) => x.indexOf(SCOUT_B) >= 0 || x.indexOf(SCOUT_NAME) >= 0), 'B’s Scout offered to Ping and Guest status: ' + JSON.stringify(remote));
        await A.page.selectOption(route, SCOUT_B + '|');
        await A.page.waitForSelector(block + ' [data-testid="node-telemetry-ask-note"]');
        const note = await A.page.textContent(block + ' [data-testid="node-telemetry-ask-note"]');
        assert(/stands still until the Scout’s owners answer/.test(note), 'note ' + note);
        const change = block + ' [data-testid="node-telemetry-change"]';
        assert(await A.page.textContent(change) === 'Ask the Scout’s owner', 'the button ' + await A.page.textContent(change));
        const before = await A.page.evaluate(([n, b]) => {
          const x = document.querySelector(n), y = document.querySelector(b);
          return !!(x.compareDocumentPosition(y) & Node.DOCUMENT_POSITION_FOLLOWING);
        }, [block + ' [data-testid="node-telemetry-ask-note"]', change]);
        assert(before, 'the note does not come before Ask');
        if (A.mobile) await tallEnough(A.page, block);
        await shot(A.page, 'scout-share-ask-while-running-' + combo.tag, block);
        await A.tap(change);
        await blockStatus(A.page, /^Asked\./);
        const last = w.posts[w.posts.length - 1];
        assert(last.on === true && last.observer === SCOUT_B && last.target === R1 && !last.hop, 'post ' + JSON.stringify(last));
        await A.page.waitForSelector(block + ' [data-testid="node-telemetry-paused"]');
        assert(/^Waiting:/.test(await pausedText(A.page)), 'pause ' + await pausedText(A.page));
        await pausedStateLine(A.page);
        await noSideways(A.page);
        assert(!A.errors.length, 'page errors ' + A.errors.join('; '));
      });

      await step(combo.tag + ': B opens the deep link to the Scout, sees the request and the share, and approves', async () => {
        await openAccount(B);
        const attn = await B.page.textContent(scoutRow + ' [data-testid="account-scout-attention"]');
        assert(attn === '1 waiting', 'attention ' + attn);
        assert(await B.page.textContent(scoutRow + ' [data-testid="account-scout-share"]') === 'Others’ repeaters may use up to 10 of this Scout’s 20 requests an hour.', 'share');
        assert(/uses the site’s default, 10/.test(await B.page.textContent(scoutRow + ' [data-testid="account-scout-default"]')), 'default');
        const rows = await B.page.$$eval(scoutRow + ' [data-testid="account-scout-waiting"] [data-testid="account-scout-repeater"]', (es) => es.map((e) => e.getAttribute('data-target')));
        assert(rows.length === 1 && rows[0] === R1, 'waiting ' + JSON.stringify(rows));
        const inView = await B.page.$eval(scoutRow, (e) => { const r = e.getBoundingClientRect(); return r.top < window.innerHeight && r.bottom > 0; });
        assert(inView, 'the deep link does not scroll to the Scout');
        if (B.mobile) await tallEnough(B.page, scoutRow);
        await shot(B.page, 'scout-share-request-' + combo.tag, scoutRow);
        await decide(B, R1, 'approve', /^Approved\. MeshView may ask it through this Scout while its owner has this route picked\.$/);
        const st = await B.page.getAttribute(await repRow(B.page, R1), 'data-state');
        assert(st === 'approved', 'state ' + st);
        assert(await B.page.$((await repRow(B.page, R1)) + ' [data-testid="account-scout-stop"]'), 'no Stop');
        await noSideways(B.page);
        assert(!B.errors.length, 'page errors ' + B.errors.join('; '));
      });

      await step(combo.tag + ': A\u2019s repeater runs through B\u2019s Scout', async () => {
        await openNode(A, R1);
        assert(!(await A.page.$(block + ' [data-testid="node-telemetry-paused"]')), 'still paused: ' + await pausedText(A.page));
        const line = await A.page.textContent(block + ' [data-testid="node-telemetry-state"]');
        assert(line.indexOf('through ' + SCOUT_NAME) >= 0, 'state ' + line);
        const opts = await A.page.$$eval(block + ' [data-testid="node-telemetry-route"] option', (os) => os.map((x) => [x.value, x.textContent, x.selected]));
        assert(opts.some((x) => x[0].indexOf(SCOUT_B) === 0 && /approved by its owner/.test(x[1]) && x[2]), 'the granted route ' + JSON.stringify(opts));
        await shot(A.page, 'scout-share-runs-' + combo.tag, block);
      });

      await step(combo.tag + ': B stops it, and A sees why it stands still', async () => {
        await openAccount(B);
        await decide(B, R1, 'stop', /^Stopped\./);
        assert(await B.page.getAttribute(await repRow(B.page, R1), 'data-state') === 'stopped', 'not stopped');
        await openNode(A, R1);
        await A.page.waitForSelector(block + ' [data-testid="node-telemetry-paused"]');
        assert(/stopped telemetry for this repeater/.test(await pausedText(A.page)), 'pause ' + await pausedText(A.page));
        await shot(A.page, 'scout-share-stopped-' + combo.tag, block);
      });

      await step(combo.tag + ': A asks for a repeater that is off; B declines, and A sees why', async () => {
        await openNode(A, R2);
        const route = block + ' [data-testid="node-telemetry-route"]';
        await A.page.selectOption(route, SCOUT_B + '|');
        await A.page.waitForSelector(block + ' [data-testid="node-telemetry-ask-note"]');
        const note = await A.page.textContent(block + ' [data-testid="node-telemetry-ask-note"]');
        assert(/starts once they approve/.test(note), 'note ' + note);
        const toggle = block + ' [data-testid="node-telemetry-toggle"]';
        assert(await A.page.textContent(toggle) === 'Ask the Scout’s owner', 'toggle ' + await A.page.textContent(toggle));
        await A.tap(toggle);
        await blockStatus(A.page, /^Asked\./);
        await openAccount(B);
        await noXss(B.page);
        assert(await B.page.textContent((await repRow(B.page, R2)) + ' .acct-scout-rep-name') === HOSTILE, 'the hostile name is not text');
        await decide(B, R2, 'decline', /^Declined\./);
        assert(await B.page.getAttribute(await repRow(B.page, R2), 'data-state') === 'declined', 'not declined');
        await openNode(A, R2);
        await A.page.waitForSelector(block + ' [data-testid="node-telemetry-paused"]');
        assert(/declined telemetry for this repeater/.test(await pausedText(A.page)), 'pause ' + await pausedText(A.page));
        await noSideways(A.page);
      });

      await step(combo.tag + ': B approves both again; A\u2019s repeater runs again, and B sees the use per repeater', async () => {
        await openAccount(B);
        await decide(B, R2, 'approve', /^Approved\./);
        await decide(B, R1, 'approve', /^Approved\./);
        const use = await B.page.textContent((await repRow(B.page, R1)) + ' [data-testid="account-scout-use"]');
        assert(/^3 requests through this Scout in the last 24 h, 1\.3 s of airtime, the last /.test(use), 'use ' + use);
        const kinds = await B.page.textContent((await repRow(B.page, R1)) + ' [data-testid="account-scout-use-kinds"]');
        assert(kinds === 'status, sensors, firmware or neighbours: 2 (0.9 s) · path: 1 (0.4 s)', 'kinds ' + kinds);
        await shot(B.page, 'scout-share-approved-again-' + combo.tag, scoutRow);
        await openNode(A, R1);
        assert(!(await A.page.$(block + ' [data-testid="node-telemetry-paused"]')), 'R1 paused: ' + await pausedText(A.page));
        assert(!A.errors.length && !B.errors.length, 'page errors ' + A.errors.concat(B.errors).join('; '));
      });

      await step(combo.tag + ': B sets the share above the default and to 0, A sees it stand still at 0, then B uses the default', async () => {
        await openAccount(B);
        const input = scoutRow + ' [data-testid="account-scout-share-input"]';
        await B.page.fill(input, '15');
        await B.tap(scoutRow + ' [data-testid="account-scout-share-save"]');
        await scoutStatus(B.page, /^Saved: others’ repeaters may use up to 15/);
        assert(await B.page.textContent(scoutRow + ' [data-testid="account-scout-share"]') === 'Others’ repeaters may use up to 15 of this Scout’s 20 requests an hour.', 'share 15');
        assert(w.settings[w.settings.length - 1].sharedPerHour === 15, 'posted ' + JSON.stringify(w.settings));
        await B.page.fill(input, '21');
        await B.tap(scoutRow + ' [data-testid="account-scout-share-save"]');
        await scoutStatus(B.page, /^At most 20/);
        assert(w.settings.length === 1, 'over the limit was posted');
        await B.page.fill(input, '0');
        await B.tap(scoutRow + ' [data-testid="account-scout-share-save"]');
        await scoutStatus(B.page, /^Saved: others’ repeaters may use up to 0/);
        await openNode(A, R1);
        await A.page.waitForSelector(block + ' [data-testid="node-telemetry-paused"]');
        assert(/none of its requests/.test(await pausedText(A.page)), 'pause ' + await pausedText(A.page));
        await pausedStateLine(A.page);
        // An approval at 0 says that it stands still.
        await openAccount(B);
        await decide(B, R2, 'stop', /^Stopped\./);
        await decide(B, R2, 'approve', new RegExp('^Approved\\. It stands still while others’ repeaters may use none of this Scout’s requests; once you raise the share ' +
          'above 0, MeshView may ask it through this Scout while its owner has this route picked\\.$'));
        await B.tap(scoutRow + ' [data-testid="account-scout-share-default"]');
        await scoutStatus(B.page, /^Saved: it uses the site’s default/);
        assert(w.settings[w.settings.length - 1].sharedPerHour === null, 'default posted ' + JSON.stringify(w.settings));
        assert(!(await B.page.$(scoutRow + ' [data-testid="account-scout-share-default"]')), 'Use the default still offered');
        await noSideways(B.page);
        await shot(B.page, 'scout-share-default-' + combo.tag, scoutRow);
        assert(!A.errors.length && !B.errors.length, 'page errors ' + A.errors.concat(B.errors).join('; '));
      });

      await step(combo.tag + ': with sharing off on the site B reads it on the section; an approval no current owner gave reads as a former owner’s', async () => {
        w.sharing = false;
        w.before = { [R1]: true };
        await openAccount(B);
        const off = await B.page.textContent('[data-testid="account-scouts-sharing-off"]');
        assert(off === 'Sharing is off on this site, so MeshView does not run other owners’ repeaters through your Scouts, approved ones ' +
          'included. Your answers and the share are kept, and count if the site turns it on.', 'sharing off ' + off);
        const first = await B.page.evaluate(([o, r]) => !!(document.querySelector(o).compareDocumentPosition(document.querySelector(r)) & Node.DOCUMENT_POSITION_FOLLOWING),
          ['[data-testid="account-scouts-sharing-off"]', scoutRow]);
        assert(first, 'the line does not come before the Scouts');
        const rs = await B.page.textContent((await repRow(B.page, R1)) + ' [data-testid="account-scout-repeater-state"]');
        assert(rs === 'Approved by a former owner of this Scout', 'state ' + rs);
        const bl = await B.page.textContent(scoutRow + ' [data-testid="account-scout-before"]');
        assert(bl === '1 approval was given by a former owner of this Scout. It stands until you stop it.', 'before ' + bl);
        const introOff = await B.page.evaluate(() => document.querySelector('[data-testid="account-scouts"]').textContent.indexOf('Other owners can ask') >= 0);
        assert(!introOff, 'the opening ("Other owners can ask …") stays while sharing is off');
        await noSideways(B.page);
        await shot(B.page, 'scout-share-sharing-off-' + combo.tag, '[data-testid="account-scouts"]');
        // With sharing off and no repeater on the Scout there is no section.
        const pairs = w.pairs;
        w.pairs = {};
        await B.page.goto('about:blank');
        await Promise.all([
          B.page.waitForResponse((res) => res.url().includes('/api/gateway/scout-settings')),
          B.page.waitForResponse((res) => res.url().includes('/api/gateway/scout-grants')),
          B.page.goto(BASE + '/#/account', { waitUntil: 'domcontentloaded' }),
        ]);
        await B.page.waitForTimeout(500);
        const none = await B.page.evaluate(() => {
          const s = document.querySelector('[data-testid="account-scouts"]');
          return s ? { hidden: s.hidden, rows: s.querySelectorAll('[data-testid="account-scout"]').length } : null;
        });
        assert(none && none.hidden === true && none.rows === 0, 'sharing off, no repeaters: the section shows ' + JSON.stringify(none));
        w.pairs = pairs;
        w.sharing = true;
        w.before = null;
        await openAccount(B);
        assert(!(await B.page.$('[data-testid="account-scouts-sharing-off"]')), 'the line stays with sharing on');
        const introOn = await B.page.textContent('[data-testid="account-scouts-intro"]');
        assert(/^Other owners can ask for background telemetry/.test(introOn), 'the opening with sharing on: ' + introOn);
        assert(!B.errors.length, 'page errors ' + B.errors.join('; '));
      });
    } finally {
      await A.ctx.close();
      await B.ctx.close();
    }
  }

  // The rule holds a row still with no request to answer: a Scout the
  // account owned before (nobody was asked), and a Scout with no verified
  // owner now (its approval from before counts once someone links it).
  // The paused line is true for both, and Ask stays on for the route the
  // row is on. Then an owner with no Scout of their own is offered Ask.
  const PAUSED_NOT_OWNED = 'Paused: your account does not own this observer, and no approval from a verified owner of it counts for this repeater now, ' +
    'so MeshView does not ask it. It starts again by itself once you link the observer again, or once a verified owner of it approves this ' +
    'repeater; an approval given earlier counts again when someone links the Scout. You can ask its owners only while the Scout has a verified owner.';
  for (const o of [{ viewport: { width: 375, height: 560 }, theme: 'light' }, { viewport: { width: 1280, height: 800 }, theme: 'dark' }]) {
    const tag = (o.viewport.width < 600 ? 'phone-' : 'desk-') + o.theme;
    const w = newWorld();
    const A = await ownerCtx(w, 'A', o);
    try {
      const change = block + ' [data-testid="node-telemetry-change"]';
      const route = block + ' [data-testid="node-telemetry-route"]';
      await step(tag + ': a row on a Scout the account owned before: the paused line, and Ask for the route it is on', async () => {
        w.rows[R2] = { observer: SCOUT_B, on: true }; // no request: nobody was asked
        await openNode(A, R2);
        await A.page.waitForSelector(block + ' [data-testid="node-telemetry-paused"]');
        assert(await pausedText(A.page) === PAUSED_NOT_OWNED, 'pause ' + await pausedText(A.page));
        await pausedStateLine(A.page);
        assert(await A.page.$eval(route, (e) => e.value) === SCOUT_B + '|', 'the route it is on is not picked');
        assert(await A.page.textContent(change) === 'Ask the Scout’s owner' && !(await A.page.$eval(change, (e) => e.disabled)), 'Ask is not on');
        const note = await A.page.textContent(block + ' [data-testid="node-telemetry-ask-note"]');
        assert(/^Telemetry stays on this Scout and stands still until the Scout’s owners answer\./.test(note), 'note ' + note);
        if (A.mobile) await tallEnough(A.page, block);
        await shot(A.page, 'scout-share-reask-' + tag, block);
        await A.tap(change);
        await blockStatus(A.page, /^Asked\./);
        const last = w.posts[w.posts.length - 1];
        assert(last.observer === SCOUT_B && last.on === true && w.pairs[R2] === 'requested', 'post ' + JSON.stringify(last) + ' ' + w.pairs[R2]);
        // Waiting now: nothing more to ask on that route.
        await openNode(A, R2);
        await A.page.waitForSelector(block + ' [data-testid="node-telemetry-paused"]');
        assert(/^Waiting:/.test(await pausedText(A.page)), 'pause ' + await pausedText(A.page));
        assert(await A.page.$eval(change, (e) => e.disabled), 'Ask is still on while the request waits');
        await noSideways(A.page);
      });
      await step(tag + ': an approved row whose Scout has no verified owner now: the same line, and Ask is on', async () => {
        w.pairs[R1] = 'approved';
        w.rows[R1] = { observer: SCOUT_B, on: true };
        w.ownerless = true;
        await openNode(A, R1);
        await A.page.waitForSelector(block + ' [data-testid="node-telemetry-paused"]');
        assert(await pausedText(A.page) === PAUSED_NOT_OWNED, 'pause ' + await pausedText(A.page));
        assert(!(await A.page.$eval(change, (e) => e.disabled)), 'Ask is not on');
        await A.tap(change);
        await blockStatus(A.page, /^MeshView cannot send through that observer for you now\. Pick one of your own observers, or another Scout\.$/);
        w.ownerless = false;
        assert(!A.errors.length, 'page errors ' + A.errors.join('; '));
      });
    } finally {
      await A.ctx.close();
    }
    const w2 = newWorld();
    const C = await ownerCtx(w2, 'A', Object.assign({ noScout: true }, o));
    try {
      await step(tag + ': an owner with no Scout of their own is offered Ask', async () => {
        await openNode(C, R2);
        const toggle = block + ' [data-testid="node-telemetry-toggle"]';
        assert(await C.page.isVisible(block), 'no block');
        const opts = await C.page.$$eval(block + ' [data-testid="node-telemetry-route"] option', (os) => os.map((x) => [x.value, x.textContent]));
        assert(opts.length === 1 && opts[0][0] === SCOUT_B + '|' && /ask its owner/.test(opts[0][1]), 'routes ' + JSON.stringify(opts));
        assert(await C.page.textContent(toggle) === 'Ask the Scout’s owner', 'toggle ' + await C.page.textContent(toggle));
        const note = await C.page.textContent(block + ' [data-testid="node-telemetry-ask-note"]');
        assert(/starts once they approve/.test(note), 'note ' + note);
        if (C.mobile) await tallEnough(C.page, block);
        await shot(C.page, 'scout-share-no-own-scout-' + tag, block);
        await C.tap(toggle);
        await blockStatus(C.page, /^Asked\./);
        assert(w2.posts[0].observer === SCOUT_B && w2.pairs[R2] === 'requested', 'post ' + JSON.stringify(w2.posts));
        assert(!C.errors.length, 'page errors ' + C.errors.join('; '));
      });
    } finally {
      await C.ctx.close();
    }
  }

  // The Scout's own page: MeshView's airtime through it for everyone.
  async function observerCtx(o, answer) {
    const mobile = o.viewport.width < 600;
    const ctx = closeDropsRoutes(await browser.newContext({ viewport: o.viewport, hasTouch: mobile, isMobile: mobile }));
    await ctx.addInitScript((t) => { try { localStorage.setItem('meshcore-theme', t); localStorage.setItem('meshcore-user-level', 'experienced'); } catch (_) {} }, o.theme);
    await ctx.routeWebSocket(/.*/, () => {});
    await ctx.route((u) => u.pathname === '/api/config/client', async (r) => {
      const real = await r.fetch();
      const c = await real.json();
      c.gatewayTelemetry = true;
      return r.fulfill({ response: real, body: JSON.stringify(c) });
    });
    await ctx.route((u) => u.pathname.startsWith('/api/gateway/telemetry/observer/'), (r) => r.fulfill({ status: 200,
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(answer) }));
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e.message)));
    return { ctx, page, errors };
  }
  const SCHEDULE = { turnMinutes: 60, sensorsHours: 3, dailyHours: 24, backoffAfter: 3, backoffHours: 6, observerPerHour: 20, spacingSeconds: 3, tickSeconds: 30 };
  const row = () => ({ pubkey: R1, name: HOSTILE, lastOkAt: nowS() - 600, hops: [], intervalMinutes: 60, backedOff: false, lastTryAt: nowS() - 600, nextAt: nowS() + 3000 });
  for (const o of [{ viewport: { width: 375, height: 560 }, theme: 'light' }, { viewport: { width: 1280, height: 800 }, theme: 'dark' }]) {
    const tag = (o.viewport.width < 600 ? 'phone-' : 'desk-') + o.theme;
    await step(tag + ': the Scout\u2019s page shows MeshView\u2019s airtime over 24 h and its share over the stretch', async () => {
      const to = nowS() - 300;
      const { ctx, page, errors } = await observerCtx(o, { repeaters: [row()], schedule: SCHEDULE, lastHour: 4,
        airtime: { dayMs: 12400, share: { pct: 4.25, from: to - 12000, to, meshviewMs: 5100, scoutMs: 120000 } } });
      try {
        await page.goto(BASE + '/#/observers/' + encodeURIComponent(REAL_OBS.id), { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('[data-testid="observer-telemetry-airtime"]');
        const lines = await page.$$eval('[data-testid="observer-telemetry-airtime"] li', (es) => es.map((e) => e.textContent));
        assert(lines[0] === 'MeshView’s transmissions through this observer: 12 s of airtime in the last 24 h.', 'day ' + lines[0]);
        assert(lines[1] === '4.3 % of the observer’s own airtime over the last 3 h 20 min.', 'share ' + lines[1]);
        await noXss(page);
        await noSideways(page);
        await shot(page, 'scout-airtime-share-' + tag, '[data-testid="observer-telemetry"]');
        assert(!errors.length, 'page errors ' + errors.join('; '));
      } finally { await ctx.close(); }
    });
  }
  await step('the Scout\u2019s page: share unknown without a stretch, and the airtime alone when no repeater is listed', async () => {
    const o = { viewport: { width: 375, height: 560 }, theme: 'dark' };
    const { ctx, page, errors } = await observerCtx(o, { repeaters: [], schedule: SCHEDULE, lastHour: 0, airtime: { dayMs: 800, share: null } });
    try {
      await page.goto(BASE + '/#/observers/' + encodeURIComponent(REAL_OBS.id), { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-testid="observer-telemetry-airtime"]');
      const lines = await page.$$eval('[data-testid="observer-telemetry-airtime"] li', (es) => es.map((e) => e.textContent));
      assert(lines.length === 2 && lines[0] === 'MeshView’s transmissions through this observer: 0.8 s of airtime in the last 24 h.' &&
        lines[1] === 'Share of the observer’s own airtime: unknown.', 'lines ' + JSON.stringify(lines));
      assert(!(await page.$('[data-testid="observer-telemetry-row"]')), 'a row shown');
      await shot(page, 'scout-airtime-unknown-phone-dark', '[data-testid="observer-telemetry"]');
      assert(!errors.length, 'page errors ' + errors.join('; '));
    } finally { await ctx.close(); }
  });

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
