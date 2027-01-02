/**
 * E2E (gateway background telemetry): a repeater's public
 * "Telemetry" section (its five tiles, for everyone), the owner's
 * "Background telemetry" block at the end of Remote access, and the admin's
 * "Hide the graphs" checkbox in Tools → Node owners → Telemetry, in a real
 * browser against a running server with the CI fixture.
 *
 * The CI server runs with accounts and the gateway off, so Playwright
 * answers /api/account*, /api/gateway/observers, /api/gateway/routes/{pk}
 * (404 unless a step gives routes: a server from before routes),
 * /api/gateway/telemetry*,
 * /api/admin/gateway/telemetry* and (empty) /api/admin/account-links in the
 * shapes of cmd/server/gateway.go
 * and gateway_telemetry.go (a verified link to a fixture repeater), adds
 * gatewayTelemetry: true to /api/config/client, and plays the ingestor: a
 * queued change is pending on the first poll and applied (or refused) on
 * the next. Nothing is written anywhere and nothing goes on air.
 *
 * Asserts, at 375x560 in light and dark (real taps) and at 1280x800:
 *   1. not opted in: MeshView's setperm grant and that the readings will be
 *      public, and stay public after turning off, are shown (at 375x560 the
 *      whole note is on screen above Turn on before its first tap), Turn on
 *      posts {target, observer picked above,
 *      on: true}, polls ?request=<id> until the ingestor applied it and then
 *      shows the state ("On, … through <observer>") and the Telemetry
 *      section ("No readings yet."); Turn off posts on: false with no
 *      observer and the section goes away;
 *   2. opted in with readings: a tile per reading the repeater has in the
 *      Telemetry section, none for one it lacks (the clock and a second
 *      probe are none), its latest value, the 24 h lowest to highest and a
 *      curve, each a link to its topic in the view, and an "All graphs →"
 *      link to the view; the curve's last 24 h in --nt-line-1, labels in
 *      the muted text colour (light and dark);
 *   3. a signed-out reader sees the same section (from the public answer),
 *      no owner block, and ?section=node-telemetry scrolls to it;
 *   4. the admin: the Telemetry tab lists the collected and hidden
 *      repeaters, ticking "Hide the graphs" posts {hidden: true} with
 *      X-API-Key and waits for the ingestor; with hiding off only a hidden
 *      repeater can be changed, and a refusal with a reason keeps the key;
 *      Refresh reads the list again; a list that fails after the admin
 *      switched tabs says nothing; a link opens the tab even while the
 *      client config says telemetry is off;
 *   5. refusals: a 429 says when to try again; an ingestor refusal
 *      (same_hash) says why; a last_error, an observer name and a node name
 *      with markup show as text;
 *   6. no section and no block when telemetry is off (404), and no request
 *      at all while the client config says it is off; no Telemetry section
 *      for a repeater never collected or not public (the owner sees theirs
 *      with a note that the public does not), and no Telemetry button for
 *      the reader then; the owner's page has the button once their readings
 *      draw (mountPublic's onShown, as this
 *      server's node detail has no telemetry field), after Reach, again
 *      after the page re-renders, opening the Telemetry view; Turn on is off with no key
 *      yet to grant; the block still shows where the browser's crypto fails;
 *   7. 44 px controls (the tiles and the "All graphs" link too), nothing
 *      scrolls sideways, and the tiles reflow at a new width with no
 *      request and nothing drawn again;
 *   8. leaving the node page while it polls stops the polling; back on the
 *      page, the section asks again; a late public answer does not undo
 *      the owner's change, and a section that shows late still scrolls to
 *      its ?section=;
 *   9. a repeater that stopped answering is asked less often (backedOff),
 *      and the owner's block and the section say so; the owner's block
 *      names firmware before 1.14, and a version read as older gets a
 *      warning under the firmware line;
 *  10. the Scout named: the section's first line says
 *      "Last reading … · asked every hour through <name>, at its owner’s
 *      request." from the answer's via, the name a link to #/observers/{id}
 *      with the id as the answer spells it; a lower-case id opens the
 *      observer's page, whose mocked GET /api/observers/{id} answers only
 *      that exact spelling; with no id the label is text and there is no
 *      link, with no name it is the key's first 8 characters, and while
 *      via is null no observer is named. 375x560 (real taps from a cold
 *      start) and 1280x800, light and dark;
 *  11. the node page's tiles, with the view's
 *      mocks (tests/node-telemetry-e2e-mock.js): all five from the answer
 *      the section already gets, and no request of their own when the node
 *      opens (counted with page.on('request')); the status's three and the
 *      sensors' two, the airtime's meter and the uptime since its restart,
 *      light and dark; a tile opens the view at its topic; all five still
 *      with graphs hidden in Customize, and a tile whose topic is
 *      hidden opens the view at its top, with no error and no request but
 *      the view's own two. 375x560 (real taps from a cold start) and
 *      1280x800;
 *  12. the route picker: the block asks GET
 *      /api/gateway/routes/{pk}?for=telemetry once (Remote access its own
 *      call once) and offers its routes, the direct one
 *      through the observer picked above first, with a line saying who
 *      hears whom; a route through a repeater in between posts its hop
 *      ({target, on, observer, hop}), and then the state, the section's
 *      first line ("… through Hill observer via <M>, …", M a link that
 *      opens its node page) say so; Turn off posts no route, and the
 *      picker keeps the route picked. By default the direct route through
 *      the observer picked above, and the route shown is the one that goes
 *      when the observer above changes. No route at all: Turn on is off and
 *      says why; hop_invalid says why; a failed routes call turns on
 *      through the observer picked above; a closed account asks no routes.
 *      375x560 light and dark (real taps from a cold start) and 1280x800.
 *  13. the automatic switch of route: the box under the
 *      picker is off by default and goes with Turn on ({…, autoSwitch});
 *      while on it changes alone ({target, autoSwitch}) and asks no routes
 *      again; after a switch the block says from which route and when, and
 *      Go back posts that route ({target, on, observer, hop, autoSwitch}),
 *      after which the note is gone; a closed account shows neither.
 *      From the owner's own route the note says "your own
 *      route" and Go back adds own: true.
 *      375x560 (real taps from a cold start) and 1280x800.
 *  14. a site admin on a repeater it owns: another account's Scout
 *      (marked siteAdmin) is offered for Ping, never by telemetry, which
 *      turns on through its own; with only others' Scouts, no Turn on.
 *      375x560 light, and dark (real taps).
 *  15. paused, or with no Scout of its own: no switch of route, and no
 *      Go back without one; the Scout named by the owner's answer when the
 *      list no longer has it. Turn on refused observer_not_owned reads the
 *      observers again, offers the rest and keeps the refusal. 375x560.
 *
 * Usage:
 *   BASE_URL=http://localhost:13581 node test-node-telemetry-e2e.js
 * Optional: SCREENSHOT_DIR=<dir> writes screenshots.
 */
'use strict';
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub(); // map tiles never come from the internet (#1575)
const path = require('path');
const { tapWhenSettled: tapCentred } = require('./tests/e2e-tap');
const { recordReRenders, settled, readerScrolls } = require('./tests/node-page-settled');
const { closeDropsRoutes } = require('./tests/e2e-quiet-close');
const viewMock = require('./tests/node-telemetry-e2e-mock');
// Every coordinate tap comes after the reader's own scroll to the control
// (readerScrolls in tests/node-page-settled.js).
async function tapWhenSettled(page, sel, opts) {
  await readerScrolls(page);
  return tapCentred(page, sel, opts);
}

const BASE = process.env.BASE_URL || 'http://localhost:13581';
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname)) throw new Error('local server only');
const SHOT_DIR = process.env.SCREENSHOT_DIR || '';

// Made-up keys: two observers and MeshView's telemetry key.
const OBS_NEAR = '7045D37977F5A6B9EECF5345C8FE42698ABBE5B39D1C44D8E900EA3786CF24AB';
const OBS_ODD = 'D3'.repeat(32);
const ODD_NAME = '<img src=x onerror="window.__xss=1">';
const TKEY = 'e5'.repeat(32);
const ADMIN_KEY = 'e2e-admin-key-not-a-real-one';
const OTHER = 'ab'.repeat(32);
// Another account's Scout, offered to a site admin only as such.
const OBS_FOREIGN = 'F0'.repeat(32);
// The observers' names, as GET /api/gateway/observers gives them; the
// telemetry answers name the Scout the same (via).
const OBS_NAMES = { [OBS_NEAR]: 'Hill observer', [OBS_ODD]: ODD_NAME };
const DIRECT = [
  { observer_id: OBS_ODD.toLowerCase(), observer_name: 'odd', packetCount: 3, avgSnr: 2 },
  { observer_id: OBS_NEAR.toLowerCase(), observer_name: 'Hill', packetCount: 9, avgSnr: 7.5 },
];

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

function gwObservers() {
  const at = Math.floor(Date.now() / 1000);
  return {
    observers: [
      { id: OBS_NEAR, name: 'Hill observer', iata: 'CPH', v: 1, state: 'on', budget_ms: 36000, left_ms: 30000, at: at, usable: true },
      { id: OBS_ODD, name: ODD_NAME, v: 1, state: 'on', budget_ms: 36000, left_ms: 36000, at: at, usable: true },
    ],
    spacing_ms: 200,
  };
}

function accountBody(target, tier) {
  return {
    identityPrefix: 'a1b2c3d4', identityName: 'E2E owner', signedInAt: Date.now(),
    myNodes: [{ pubkey: target, name: 'Repeater', role: 'repeater', addedAt: 1 }],
    limits: { maxMyNodes: 200, maxOwnersPerNode: 5, maxNodesPerCode: 20, maxLinkedNodes: 200, objectionDays: 30 },
    links: [{
      pubkey: target, name: 'Repeater', role: 'repeater', linkId: '0'.repeat(31) + '1', tier: tier, method: 'manual',
      linkedAt: Date.UTC(2026, 10, 1), showPublic: false, showPublicConsent: 0, objectionOpen: false, coOwners: [],
    }],
    notices: [], unreadNotices: 0,
  };
}

// A week of hourly readings: voltage drifting down, temperature with a day
// cycle, a second temperature probe, and the clock (not graphed).
function weekSeries() {
  const now = Math.floor(Date.now() / 1000);
  const hours = Array.from({ length: 168 }, (_, i) => now - (167 - i) * 3600 - 120);
  return [
    { name: 'temperature', channel: 1, points: hours.map((t, i) => [t, Math.round((18 + 4 * Math.sin(i / 24 * 2 * Math.PI)) * 10) / 10]) },
    { name: 'time', channel: 1, points: hours.map((t) => [t, t]) },
    { name: 'voltage', channel: 1, points: hours.map((t, i) => [t, Math.round((4.2 - i * 0.0008) * 100) / 100]) },
    { name: 'temperature', channel: 2, points: hours.slice(-24).map((t, i) => [t, 9 + i * 0.1]) },
  ];
}

// The repeater's status along with weekSeries: every value and
// rate an hour, the radio's error flags, and the uptime, with a restart
// 30 h ago between two answers (no rates in the answer after it, as the
// ingestor stores none).
function statusSeries() {
  const now = Math.floor(Date.now() / 1000);
  const hours = Array.from({ length: 168 }, (_, i) => now - (167 - i) * 3600 - 120);
  const restartAt = hours[137] + 1800;
  const ch0 = (name, f, skipRestart) => ({ name, channel: 0,
    points: hours.map((t, i) => [t, f(i)]).filter((p, i) => !(skipRestart && i === 138)) });
  return {
    restartAt, hours,
    series: weekSeries().concat([
      ch0('sent_per_hour', (i) => 30 + (i % 4), true),
      ch0('uptime_secs', (i) => hours[i] < restartAt ? hours[i] - (now - 40 * 86400) : hours[i] - restartAt),
      ch0('noise_floor_dbm', (i) => -112 + (i % 5)),
      ch0('tx_air_pct', (i) => Math.round((0.8 + (i % 7) * 0.01) * 1000) / 1000, true),
      ch0('rx_air_pct', (i) => 9 + (i % 3), true),
      ch0('recv_per_hour', (i) => 118 + (i % 6), true),
      ch0('last_rssi_dbm', (i) => -80 - (i % 9)),
      ch0('last_snr_db', (i) => 5.25 - (i % 4)),
      ch0('tx_queue', (i) => i % 3),
      ch0('recv_flood_per_hour', (i) => 90 + (i % 5), true),
      ch0('recv_direct_per_hour', (i) => 28 + (i % 3), true),
      ch0('sent_flood_per_hour', (i) => 20 + (i % 2), true),
      ch0('sent_direct_per_hour', (i) => 10 + (i % 2), true),
      ch0('flood_dups_per_hour', (i) => 60 + (i % 7), true),
      ch0('direct_dups_per_hour', (i) => 3, true),
      ch0('recv_errors_per_hour', (i) => i % 2, true),
      ch0('radio_error_flags', (i) => i < 150 ? 0 : 2),
    ]),
  };
}

// The daily answers, 3 h old: the firmware version, and 3 of
// the 14 repeaters it hears directly: a known node, one whose name is
// markup, and a prefix the site cannot name. And the clock: 2 d 8 h
// ahead, with forwarding off.
function daily() {
  const at = Math.floor(Date.now() / 1000) - 3 * 3600;
  return {
    firmware: { version: 'v1.19.0', at: at },
    neighbours: { at: at, total: 14, list: [
      { prefix: OBS_NEAR.slice(0, 12).toLowerCase(), pubkey: OBS_NEAR.toLowerCase(), name: 'Hill', heardAt: at - 30, snr: 10.25 },
      { prefix: OBS_ODD.slice(0, 12).toLowerCase(), pubkey: OBS_ODD.toLowerCase(), name: ODD_NAME, heardAt: at - 7200, snr: 4.5 },
      { prefix: 'cccccccccccc', pubkey: null, name: null, heardAt: at - 86400, snr: -3.75 },
    ] },
    clock: { offsetSeconds: 201330, forwardingOff: true, at: at },
  };
}

// via, the Scout as the server names it: the observer's
// id as its observers row spells it, the stored key (upper case) and its
// name, and the repeaters in between (a list: o.chain,
// else o.hop, the fixture's one hop, null when direct). o.via replaces it.
function viaOf(o, observer) {
  if (o.via !== undefined) return o.via;
  const key = observer.toUpperCase();
  return { id: observer, key: key, name: OBS_NAMES[key] || '', hops: o.chain || (o.hop ? [o.hop] : []) };
}

function state(o) {
  const on = !!o.on;
  const observer = on ? (o.observer || OBS_NEAR) : null;
  return Object.assign({
    key: o.noKey ? '' : TKEY, grant: o.noKey ? '' : 'setperm ' + TKEY + ' 1', enabled: on,
    observer: observer, enabledAt: on ? 1796000000 : null,
    lastTryAt: on && o.tried ? Math.floor(Date.now() / 1000) - 600 : null,
    lastOkAt: on && o.answered ? Math.floor(Date.now() / 1000) - (o.answered === 'long ago' ? 3 * 3600 : 600) : null,
    lastFloodAt: null, pathAt: null, lastError: on ? (o.lastError || null) : null,
    intervalMinutes: 60, backedOff: false, series: o.series || [], public: o.public !== false,
    via: on ? viaOf(o, observer) : null,
    // The automatic switch: the owner's choice, the last
    // switch, and the route switched from (shaped as via).
    autoSwitch: on && o.autoSwitch === true, switchedAt: on ? (o.switchedAt || null) : null, switchedFrom: on ? (o.switchedFrom || null) : null,
  }, o.extra || {});
}

// The settings and the next turn of an owner's schedule: all the public
// answer carries of it.
const SETTINGS = ['turnMinutes', 'sensorsHours', 'dailyHours', 'backoffAfter', 'backoffHours', 'observerPerHour', 'spacingSeconds', 'tickSeconds', 'nextAt'];
function settingsOf(s) {
  const o = {};
  SETTINGS.forEach((k) => { o[k] = s[k]; });
  return o;
}

// What the server answers someone who is not a verified owner: the readings,
// the Scout and the site's settings only, and nothing at all when they are
// not public.
function publicView(st) {
  if (st.public === false) {
    return { enabled: false, intervalMinutes: 60, backedOff: false, lastOkAt: null, series: [], firmware: null, neighbours: null, clock: null, via: null };
  }
  return { enabled: st.enabled, intervalMinutes: st.intervalMinutes, backedOff: st.backedOff, schedule: st.schedule ? settingsOf(st.schedule) : undefined,
    lastOkAt: st.lastOkAt, series: st.series, firmware: st.firmware || null, neighbours: st.neighbours || null, clock: st.clock || null, via: st.via || null };
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  console.log(`\n=== Gateway background telemetry against ${BASE} ===\n`);

  const res = await fetch(BASE + '/api/nodes?role=repeater&limit=2');
  const reps = (await res.json()).nodes || [];
  const fixture = reps[0];
  if (!fixture || !/^[0-9a-f]{64}$/.test(fixture.public_key)) throw new Error('the fixture has no repeater');
  const FIX = fixture.public_key;
  // The repeater in between: a second fixture repeater, so its
  // link opens a real node page.
  const MID = reps[1] && reps[1].public_key;
  if (!/^[0-9a-f]{64}$/.test(MID || '') || MID === FIX) throw new Error('the fixture has no second repeater');
  const MID_NAME = reps[1].name || MID.slice(0, 8);
  const MID_HOP = { prefix: MID.slice(0, 4), pubkey: MID, name: MID_NAME };
  // GET /api/gateway/routes/{pk} as the server answers it:
  // direct first, then through the one in between, by a neighbour list,
  // and through one the site knows no one repeater by, by the graph.
  function routesOf() {
    const at = Math.floor(Date.now() / 1000);
    return [
      { observer: OBS_NEAR, observerName: 'Hill observer', iata: 'CPH', leftMs: 30000, cli: false, snr: 7.5, hops: [] },
      { observer: OBS_NEAR, observerName: 'Hill observer', iata: 'CPH', leftMs: 30000, cli: false, snr: 9.25,
        hops: [Object.assign({ evidence: 'neighbour_list', snr: 11.5, evidenceAt: at - 3 * 3600 }, MID_HOP)] },
      { observer: OBS_ODD, observerName: ODD_NAME, iata: '', leftMs: 36000, cli: false, snr: 2,
        hops: [{ prefix: 'e5e5', pubkey: '', name: '', evidence: 'neighbour_graph', snr: -4, evidenceAt: at - 86400 }] },
    ];
  }
  // A fixture observer: the Scout's mocked observer page borrows its answers.
  const REAL_OBS = ((await (await fetch(BASE + '/api/observers')).json()).observers || [])[0];
  if (!REAL_OBS || !REAL_OBS.id) throw new Error('the fixture has no observer');

  // o: { theme, viewport, tier, telemetry: state options | { status, body },
  // routes (GET /api/gateway/routes/{pk}: a list, or { status, body };
  // none: 404), hops (prefix → the hop as via names it once applied),
  // post: { status, body, headers }, refuse: reason (the ingestor's),
  // brokenCrypto, direct (the node's directly-heard observers), signedOut,
  // telemetryOff (the client config says so), canHide (the admin's option),
  // holdPublic (the first plain GET answers only at rec.release(), with the
  // state from when it came in), gatewayClosed (gateway.allowCompanions
  // leaves this account out: the observers answer 404, the account says so) }
  async function newCtx(o) {
    const mobile = o.viewport.width < 600;
    // A pass-on route still reading when a step closes ctx is dropped quietly.
    const ctx = closeDropsRoutes(await browser.newContext({ viewport: o.viewport, hasTouch: mobile, isMobile: mobile }));
    if (o.brokenCrypto) {
      await ctx.addInitScript(() => { crypto.subtle.deriveBits = () => Promise.reject(new Error('no X25519 here')); });
    }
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
    // The page's own re-render after it loads, for settled() and waitOn's
    // report (tests/node-page-settled.js).
    await recordReRenders(ctx);
    await ctx.routeWebSocket(/.*/, () => {});
    const rec = {
      posts: [], gets: [], routeGets: [], hopsGets: [], obsReads: 0, st: state(o.telemetry || {}), adminGets: [], adminPosts: [], adminKeys: [],
      adminNodes: [
        { pubkey: FIX, name: 'Hill <img src=x onerror="window.__xss=2">', enabled: true, lastOkAt: Math.floor(Date.now() / 1000) - 600, hidden: false },
        { pubkey: OTHER, name: 'Valley', enabled: false, lastOkAt: null, hidden: true },
      ],
    };
    const json = (r, status, body, headers) => r.fulfill({ status: status, headers: Object.assign({ 'content-type': 'application/json' }, headers || {}), body: JSON.stringify(body) });
    await ctx.route((u) => u.pathname === '/api/config/client', async (r) => {
      const real = await r.fetch();
      const c = await real.json();
      if (o.telemetryOff) delete c.gatewayTelemetry;
      else c.gatewayTelemetry = true;
      return r.fulfill({ response: real, body: JSON.stringify(c) });
    });
    await ctx.route((u) => u.pathname === '/api/nodes/' + FIX + '/health', async (r) => {
      const real = await r.fetch();
      const h = await real.json();
      h.directObservers = o.direct || DIRECT;
      return r.fulfill({ response: real, body: JSON.stringify(h) });
    });
    const queued = {};
    const adminQueued = {};
    // The owners page's default view (the fixture server would answer 403,
    // and the page would ask for the key again).
    await ctx.route((u) => u.pathname === '/api/admin/account-links', (r) => json(r, 200, { links: [], next: null }));
    await ctx.route((u) => u.pathname.startsWith('/api/admin/gateway/'), async (r) => {
      const req = r.request();
      const u = new URL(req.url());
      const key = req.headers()['x-api-key'] || '';
      rec.adminKeys.push(key);
      if (key !== ADMIN_KEY) return json(r, 401, { error: 'unauthorized' });
      const canHide = o.canHide !== false;
      if (u.pathname === '/api/admin/gateway/telemetry' && req.method() === 'GET') {
        rec.adminGets.push(u.search);
        const body = { canHide: canHide, nodes: rec.adminNodes.map((n) => Object.assign({}, n)) };
        const id = u.searchParams.get('request');
        if (id) {
          const q = adminQueued[id];
          if (!q) body.request = { id: id, status: 'unknown' };
          else if (q.polls++ === 0) body.request = { id: id, status: 'pending' };
          else {
            if (!q.applied) {
              q.applied = true;
              rec.adminNodes.forEach((n) => { if (n.pubkey === q.pubkey) n.hidden = q.hidden; });
            }
            body.nodes = rec.adminNodes.map((n) => Object.assign({}, n));
            body.request = { id: id, status: 'applied' };
          }
        }
        return json(r, 200, body);
      }
      const m = /^\/api\/admin\/gateway\/telemetry\/([0-9a-f]{64})\/visibility$/.exec(u.pathname);
      if (m && req.method() === 'POST') {
        const b = JSON.parse(req.postData());
        rec.adminPosts.push([m[1], b]);
        if (b.hidden && !canHide) return json(r, 403, { error: 'hiding graphs is off on this server', reason: 'hiding_off' });
        const id = 'a' + String(rec.adminPosts.length).padStart(31, '0');
        adminQueued[id] = { polls: 0, pubkey: m[1], hidden: b.hidden };
        return json(r, 202, { id: id });
      }
      return json(r, 404, { error: 'not mocked' });
    });
    await ctx.route((u) => u.pathname.startsWith('/api/account') || u.pathname.startsWith('/api/gateway/'), async (r) => {
      const req = r.request();
      const u = new URL(req.url());
      const p = u.pathname;
      if (p === '/api/account/config') return json(r, 200, { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200 });
      if (p === '/api/account' && req.method() === 'GET') {
        if (o.signedOut) return json(r, 401, { error: 'not signed in' });
        return json(r, 200, Object.assign(accountBody(FIX, o.tier || 'verified'), o.gatewayClosed ? { gatewayClosed: true } : {},
          o.foreignScout ? { gatewaySiteAdmin: true } : {}));
      }
      // The gateway lists only the account's own Scouts: none of its own
      // is an empty list.
      if (p === '/api/gateway/observers') rec.obsReads++;
      if (p === '/api/gateway/observers' && o.noOwnScout) return json(r, 200, { observers: [], spacing_ms: 3000 });
      // A site admin is offered others' Scouts too, marked siteAdmin:
      // 'also' next to its own, 'only' with none of its own.
      if (p === '/api/gateway/observers' && o.foreignScout) {
        const list = o.foreignScout === 'only' ? { observers: [], spacing_ms: 200, own_scouts: 0 } : gwObservers();
        list.observers.unshift({ id: OBS_FOREIGN, name: 'Foreign Scout', v: 1, state: 'on', budget_ms: 36000, left_ms: 36000,
          at: Math.floor(Date.now() / 1000), usable: true, siteAdmin: true });
        return json(r, 200, list);
      }
      if (p === '/api/gateway/observers' && rec.lost) {
        // lostOnPost: the link to the observer posted ended meanwhile.
        const list = gwObservers();
        list.observers = list.observers.filter((x) => x.id !== rec.lost);
        return json(r, 200, list);
      }
      if (p === '/api/gateway/observers') return o.gatewayClosed ? json(r, 404, { error: 'not found' }) : json(r, 200, gwObservers());
      if (p.startsWith('/api/gateway/routes/')) {
        // Remote access's call, and the telemetry block's ?for=telemetry.
        rec.routeGets.push(p + u.search);
        const rt = o.routes;
        if (!rt || p !== '/api/gateway/routes/' + FIX) return json(r, 404, { error: 'not found' });
        if (rt.status) return json(r, rt.status, rt.body || { error: 'x' });
        return json(r, 200, { target: FIX, routes: rt });
      }
      if (p.startsWith('/api/gateway/hops/')) {
        // GET /api/gateway/hops/{pk}, for the own-route picker.
        rec.hopsGets.push(p);
        const h = o.ownHops;
        if (!h || p !== '/api/gateway/hops/' + FIX) return json(r, 404, { error: 'not found' });
        if (h.status) return json(r, h.status, h.body || { error: 'x' });
        return json(r, 200, h);
      }
      if (p === '/api/gateway/telemetry/' + FIX) {
        rec.gets.push(u.search);
        if (o.holdPublic && rec.gets.length === 1 && u.search === '') {
          const then = o.signedOut ? publicView(rec.st) : Object.assign({}, rec.st);
          await new Promise((res) => { rec.release = res; });
          return json(r, 200, then);
        }
        const t = o.telemetry || {};
        if (t.status) return json(r, t.status, t.body || { error: 'x' });
        if (o.signedOut) return json(r, 200, publicView(rec.st));
        const body = Object.assign({}, rec.st);
        const id = u.searchParams.get('request');
        if (id) {
          const q = queued[id];
          if (!q) body.request = { id: id, status: 'unknown' };
          else if (q.polls++ === 0) body.request = { id: id, status: 'pending' };
          else if (o.refuse) body.request = { id: id, status: 'refused', reason: o.refuse };
          else {
            if (!q.applied) {
              q.applied = true;
              // The chain posted, each hop as o.hops names it, else by its prefix alone.
              const chain = (q.hop ? q.hop.match(/.{1,4}/g) : []).map((h) => (o.hops || {})[h] || { prefix: h, pubkey: '', name: '' });
              // The choice alone keeps the route; an on picks one, so the
              // route switched from goes and the time stays.
              if (q.choice) rec.st = Object.assign({}, rec.st, { autoSwitch: q.autoSwitch === true });
              else rec.st = q.on ? state(Object.assign({}, t, { on: true, observer: q.observer, hop: null, chain: chain, autoSwitch: q.autoSwitch === true,
                switchedAt: rec.st.switchedAt, switchedFrom: null })) : state(Object.assign({}, t, { on: false }));
            }
            Object.assign(body, rec.st);
            body.request = { id: id, status: 'applied' };
          }
        }
        return json(r, 200, body);
      }
      if (p === '/api/gateway/telemetry' && req.method() === 'POST') {
        const b = JSON.parse(req.postData());
        rec.posts.push(b);
        if (o.post) return json(r, o.post.status, o.post.body, o.post.headers);
        if (o.lostOnPost && !rec.lost) {
          rec.lost = b.observer;
          return json(r, 403, { error: 'background telemetry goes only through an observer whose node you own', reason: 'observer_not_owned' });
        }
        const id = String(rec.posts.length).padStart(32, '0');
        queued[id] = { polls: 0, on: b.on, observer: b.observer, hop: b.hop, autoSwitch: b.autoSwitch, choice: !('on' in b) };
        return json(r, 202, { id: id });
      }
      return json(r, 404, { error: 'not mocked' });
    });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e.message)));
    return { ctx, page, rec, errors };
  }

  async function shot(page, name, sel) {
    if (!SHOT_DIR) return;
    // A tall viewport of the same width (no redraw), so no sticky bar or
    // inner scroller crosses the block.
    const vp = page.viewportSize();
    await page.setViewportSize({ width: vp.width, height: 2400 });
    await page.waitForTimeout(300);
    await page.locator(sel || block).screenshot({ path: path.join(SHOT_DIR, name + '.png') });
    await page.setViewportSize(vp);
  }
  async function openNode(page) {
    await page.goto(BASE + '/#/nodes/' + FIX + '?section=node-remote', { waitUntil: 'domcontentloaded' });
  }
  const block = '[data-testid="node-telemetry"]';
  const pub = '#node-telemetry[data-testid="node-telemetry-public"]';
  // Each measure finds its element in the same step (see notCut).
  const shown = (page, sel) => page.evaluate((s) => {
    const e = document.querySelector(s);
    if (!e) throw new Error('no ' + s);
    return !e.hidden && e.getBoundingClientRect().height > 0;
  }, sel);
  async function waitBlock(page) {
    await page.waitForSelector(block + ' [data-testid="node-telemetry-toggle"]', { timeout: 15000 });
  }
  async function status(page) {
    return page.$eval('[data-testid="node-telemetry-status"]', (e) => [e.textContent, e.getAttribute('data-kind')]);
  }
  // waitOn: the status says On. A timeout says what the page showed and what
  // was posted, so a tap that did not land explains itself (a rare local
  // miss at 375x560, not reproduced).
  async function waitOn(page, rec) {
    try {
      await page.waitForFunction(() => /^On\./.test(document.querySelector('[data-testid="node-telemetry-status"]').textContent), null, { timeout: 10000 });
    } catch (e) {
      const seen = await page.evaluate(() => {
        const q = (id) => document.querySelector('[data-testid="' + id + '"]');
        const t = q('node-telemetry-toggle'), st = q('node-telemetry-status'), a = document.activeElement;
        const b = t && t.getBoundingClientRect();
        const at = b && document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
        return {
          status: st && st.textContent, toggle: t && [t.textContent, t.disabled, Math.round(b.top), Math.round(b.height)],
          atToggle: at && (at === t || t.contains(at) ? 'toggle' : at.tagName.toLowerCase() + '.' + at.className),
          active: a && a.tagName.toLowerCase() + (a.getAttribute('data-testid') ? '[' + a.getAttribute('data-testid') + ']' : ''),
          scrollY: Math.round(window.scrollY),
          pressed: window.__ntPressed ? { at: window.__ntPressedAt, same: window.__ntPressed === t, inPage: window.__ntPressed.isConnected } : null,
          refreshes: window.__ntRefreshes.map(Math.round), sections: window.__ntSections.map(Math.round), now: Math.round(performance.now()),
        };
      }).catch((x) => ({ evaluate: x.message }));
      throw new Error('never On: ' + JSON.stringify(seen) + ' posts ' + JSON.stringify(rec.posts));
    }
  }
  // tap: tapWhenSettled once the page has settled. For pages from newCtx
  // (the shared mock's pages wait with viewSettled instead).
  async function tap(page, sel, opts) {
    await settled(page);
    return tapWhenSettled(page, sel, opts);
  }
  async function press(page, sel, mobile) {
    // The control pressed, for waitOn's report.
    await settled(page);
    await page.evaluate((s) => { window.__ntPressed = document.querySelector(s); window.__ntPressedAt = Math.round(performance.now()); }, sel);
    if (mobile) await tapWhenSettled(page, sel);
    else await page.click(sel);
  }
  // noteBeforeTap: the public note as the owner sees it when tapping Turn on. The button is
  // centred as tapWhenSettled centres it; the note must then be on screen from its first line
  // to its last, end above the button, and be what a finger at its top, middle and bottom
  // would touch. Retried while the page still moves.
  async function noteBeforeTap(page) {
    // Its centring is the reader's scroll to the button (readerScrolls).
    await readerScrolls(page);
    const sel = { toggle: block + ' [data-testid="node-telemetry-toggle"]', note: block + ' [data-testid="node-telemetry-public-note"]' };
    const measure = (s) => {
      const t = document.querySelector(s.toggle), n = document.querySelector(s.note);
      if (!t || !n) return { ok: false, why: 'missing' };
      t.scrollIntoView({ block: 'center', inline: 'nearest' });
      const tb = t.getBoundingClientRect(), nb = n.getBoundingClientRect();
      const x = nb.left + nb.width / 2;
      const hits = [nb.top + 1, nb.top + nb.height / 2, nb.bottom - 1].map((y) => {
        const h = document.elementFromPoint(x, y);
        return !!h && (h === n || n.contains(h));
      });
      const ok = nb.height > 0 && nb.top >= 0 && nb.bottom <= window.innerHeight && nb.bottom <= tb.top && hits.every(Boolean);
      return { ok, note: [nb.top, nb.bottom], button: [tb.top, tb.bottom], vh: window.innerHeight, hits };
    };
    let at = null;
    for (const end = Date.now() + 5000; Date.now() < end;) {
      at = await page.evaluate(measure, sel);
      if (at.ok) return;
      await page.waitForTimeout(100);
    }
    assert(false, 'the public note before the first tap: ' + JSON.stringify(at));
  }
  async function noSideways(page) {
    const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert(over <= 1, 'the page scrolls sideways by ' + over + ' px');
  }
  // Nothing in the section reaches past it: what is wider (the table)
  // scrolls in its own box.
  async function notCut(page, sel) {
    // Found and measured in one go: a node page refresh moves the section
    // into a new element (adopt), and $eval finds and measures in two steps.
    const cut = await page.evaluate((s) => {
      const b = document.querySelector(s);
      if (!b) return ['the block is gone'];
      const br = b.getBoundingClientRect();
      const host = b.parentNode.getBoundingClientRect();
      const out = br.right > host.right + 1 ? ['the block itself'] : [];
      for (const e of b.querySelectorAll('*')) {
        const inner = e.parentNode.closest && e.parentNode.closest('.nt-table-scroll');
        const r = e.getBoundingClientRect();
        if (!inner && r.width && r.right > br.right + 1) out.push(e.tagName + '.' + e.getAttribute('class') + ' ' + Math.round(r.right - br.right) + ' px');
      }
      const sc = b.querySelector('.nt-table-scroll');
      if (sc && sc.scrollWidth > sc.clientWidth && getComputedStyle(sc).overflowX !== 'auto') out.push('the table is clipped');
      return out;
    }, sel);
    assert(!cut.length, 'cut off: ' + cut.join(', '));
  }
  async function bigEnough(page, sel) {
    sel = sel || block;
    const small = await page.$$eval(sel + ' button, ' + sel + ' summary, ' + sel + ' label', (els) => els.filter((e) => {
      const r = e.getBoundingClientRect();
      return r.width && (r.height < 44 || r.width < 44);
    }).map((e) => e.textContent + ' ' + Math.round(e.getBoundingClientRect().height)));
    assert(!small.length, 'controls under 44 px: ' + small.join(', '));
  }

  // The tiles in sel, as the reader sees them.
  const tilesIn = (page, sel) => page.$$eval(sel + ' [data-testid="node-telemetry-tile"]', (els) => els.map((a) => ({
    id: a.getAttribute('data-tile'), label: a.querySelector('.nt-tile-label').textContent, value: a.querySelector('.nt-tile-value').textContent,
    sub: a.querySelector('.nt-tile-sub').textContent, href: a.getAttribute('href'), curve: !!a.querySelector('.nt-spark path'),
    meter: a.querySelector('.nt-meter') ? a.querySelector('.nt-meter i').style.width : null,
  })));
  // A tile's colours and the theme's, resolved the same way.
  const tileColors = (page, sel) => page.evaluate((s) => {
    const probe = document.createElement('span');
    document.body.appendChild(probe);
    const resolve = (v) => { probe.style.color = 'var(' + v + ')'; return getComputedStyle(probe).color; };
    const t = document.querySelector(s + ' [data-testid="node-telemetry-tile"]');
    const all = document.querySelector(s + ' [data-testid="node-telemetry-all"]');
    const out = {
      line1: resolve('--nt-line-1'), muted: resolve('--text-muted'), text: resolve('--text'), borderVar: resolve('--border'), linkVar: resolve('--link-color'),
      day: getComputedStyle(t.querySelector('.nt-spark-day')).stroke, week: getComputedStyle(t.querySelector('.nt-spark-week')).stroke,
      label: getComputedStyle(t.querySelector('.nt-tile-label')).color, value: getComputedStyle(t.querySelector('.nt-tile-value')).color,
      border: getComputedStyle(t).borderTopColor, link: all ? getComputedStyle(all).color : null,
    };
    probe.remove();
    return out;
  }, sel);
  // The tiles and the All graphs link are 44 px to tap.
  async function tapSized(page, sel) {
    const small = await page.$$eval(sel + ' [data-testid="node-telemetry-tile"], ' + sel + ' [data-testid="node-telemetry-all"]', (els) => els.filter((e) => {
      const r = e.getBoundingClientRect();
      return r.width && (r.height < 44 || r.width < 44);
    }).map((e) => e.getAttribute('data-testid') + ' ' + Math.round(e.getBoundingClientRect().height)));
    assert(!small.length, 'under 44 px: ' + small.join(', '));
  }

  const LAYOUTS = [
    { name: '375x560 light', viewport: { width: 375, height: 560 }, theme: 'light' },
    { name: '375x560 dark', viewport: { width: 375, height: 560 }, theme: 'dark' },
    { name: '1280x800', viewport: { width: 1280, height: 800 }, theme: 'light' },
  ];

  for (const L of LAYOUTS) {
    const mobile = L.viewport.width < 600;
    console.log('-- ' + L.name + ' --');

    await step(L.name + ': turning on and off', async () => {
      const { ctx, page, rec, errors } = await newCtx({ viewport: L.viewport, theme: L.theme });
      try {
        await openNode(page);
        await waitBlock(page);
        const grant = await page.textContent('[data-testid="node-telemetry-grant"]');
        assert(grant === 'setperm ' + TKEY + ' 1', 'grant ' + grant);
        assert(!(await page.$('[data-testid="node-telemetry-tile"]')), 'tiles with no readings');
        // Turning on is consent to public readings: it says so first.
        const note = await page.textContent('[data-testid="node-telemetry-public-note"]');
        // Readings are kept for years, so the note also says
        // they stay public after a later opt-out.
        assert(note === 'The readings are public: anyone can see them in the Telemetry section of this page. They stay public after you turn this off, for as long as this site keeps readings.', 'public note ' + note);
        assert(!(await shown(page, pub)), 'a Telemetry section before anything was collected');
        // Pick the second observer: turning on must follow the picker, not the best one.
        const first = await page.$eval('[data-testid="node-remote-observer"]', (s) => s.value);
        await page.selectOption('[data-testid="node-remote-observer"]', { index: 1 });
        const picked = await page.$eval('[data-testid="node-remote-observer"]', (s) => s.value);
        assert(picked && picked !== first, 'picked ' + picked + ' / ' + first);
        assert((await page.textContent(block)).includes('through the observer picked above'), 'intro does not name the picker');
        await shot(page, 'telemetry-off-' + L.name.replace(/\W+/g, '-'));
        // The consent is read before the first tap on Turn on: with the button
        // centred where the tap centres it, the whole note is on screen, above the button, and
        // nothing (top bar, bottom nav) covers it.
        if (mobile) {
          await noteBeforeTap(page);
          // That scroll ends the page's ?section= hold: once the page has
          // done its own re-render, the button is still on screen and stays
          // put for longer than two of the hold's 250 ms corrections.
          await settled(page);
          const at = () => page.$eval('[data-testid="node-telemetry-toggle"]', (e) => {
            const r = e.getBoundingClientRect();
            return [Math.round(r.top), Math.round(r.bottom), window.innerHeight];
          });
          const before = await at();
          await page.waitForTimeout(600);
          const after = await at();
          assert(after[0] === before[0] && after[0] >= 0 && after[1] <= after[2],
            'the button moved from ' + before + ' to ' + after + ' (top, bottom, window) with nobody touching the page');
        }
        await press(page, '[data-testid="node-telemetry-toggle"]', mobile);
        await waitOn(page, rec);
        assert(rec.posts.length === 1, 'posts ' + rec.posts.length);
        const b = rec.posts[0];
        assert(b.target === FIX && b.on === true && b.observer === picked && b.autoSwitch === false && Object.keys(b).length === 4, 'body ' + JSON.stringify(b));
        assert(rec.gets.filter((s) => s.startsWith('?request=')).length === 2, 'polls ' + JSON.stringify(rec.gets));
        const [, kind] = await status(page);
        assert(kind === 'success', 'kind ' + kind);
        const st = await page.textContent('[data-testid="node-telemetry-state"]');
        assert(/^On, every hour, through /.test(st) && /first request goes out within a minute/.test(st), 'state ' + st);
        assert(await page.textContent('[data-testid="node-telemetry-toggle"]') === 'Turn off', 'the button turns it off now');
        // The Telemetry section follows the owner's change, with no request of its own.
        assert(await shown(page, pub), 'no Telemetry section once on');
        const pubText = await page.textContent(pub);
        // The section names the observer it was turned on through.
        const intro = await page.textContent('[data-testid="node-telemetry-public-intro"]');
        assert(intro === 'Asked every hour through ' + OBS_NAMES[picked.toUpperCase()] + ', at its owner’s request.' && pubText.includes('No readings yet.'),
          'section ' + pubText);
        // No readings: no tiles, and no link to a view that would be empty.
        assert(!(await page.$(pub + ' [data-testid="node-telemetry-tile"]')) && !(await page.$(pub + ' [data-testid="node-telemetry-all"]')),
          'tiles or All graphs with no readings');
        assert(rec.gets.filter((g) => g === '').length === 2, 'plain GETs ' + JSON.stringify(rec.gets));
        await press(page, '[data-testid="node-telemetry-toggle"]', mobile);
        await page.waitForFunction(() => document.querySelector('[data-testid="node-telemetry-status"]').textContent === 'Off.', null, { timeout: 10000 });
        const off = rec.posts[1];
        assert(off.target === FIX && off.on === false && !('observer' in off), 'off body ' + JSON.stringify(off));
        assert(!(await shown(page, pub)), 'the section stays after turning off with no readings');
        await bigEnough(page);
        await noSideways(page);
        assert(!errors.length, 'page errors: ' + errors.join('; '));
      } finally { await ctx.close(); }
    });

    await step(L.name + ': a tile per reading it has, each a link to its topic, and All graphs', async () => {
      const { ctx, page, errors } = await newCtx({ viewport: L.viewport, theme: L.theme,
        telemetry: { on: true, tried: true, answered: true, series: weekSeries(), observer: OBS_ODD, lastError: '<b>odd</b>' } });
      try {
        await openNode(page);
        await page.waitForSelector(pub + ' [data-testid="node-telemetry-tile"]', { timeout: 15000 });
        const series = weekSeries();
        // The sensors' voltage and temperature on channel 1: Battery and
        // Temperature, each a link to the Power topic. None for the status
        // it does not report, the clock, or the second probe (channel 2).
        const tiles = await tilesIn(page, pub);
        const topic = '#/nodes/' + FIX + '/telemetry?topic=';
        const want = [['battery', 'Battery', series[2].points[167][1] + ' V', topic + 'power', true],
          ['temperature', 'Temperature', series[0].points[167][1] + ' °C', topic + 'power', true]];
        assert(JSON.stringify(tiles.map((t) => [t.id, t.label, t.value, t.href, t.curve])) === JSON.stringify(want), 'tiles ' + JSON.stringify(tiles));
        // The lowest to highest of the last 24 h (the readings 144 to 167), not of the week.
        const range = (pts, u) => { const v = pts.slice(144).map((p) => p[1]); return Math.min(...v) + ' to ' + Math.max(...v) + u + ' in 24 h'; };
        assert(JSON.stringify(tiles.map((t) => t.sub)) === JSON.stringify([range(series[2].points, ' V'), range(series[0].points, ' °C')]),
          'the 24 h ranges ' + JSON.stringify(tiles.map((t) => t.sub)));
        // "All graphs →", to the right of the heading, opens the view.
        const all = await page.$eval(pub + ' [data-testid="node-telemetry-all"]', (a) => {
          const h = a.parentNode.querySelector('h4');
          return { href: a.getAttribute('href'), text: a.textContent, inHead: a.parentNode.classList.contains('nt-head'), heading: h && h.textContent,
            right: a.getBoundingClientRect().left >= h.getBoundingClientRect().right, kids: Array.from(a.children, (c) => c.getAttribute('aria-hidden')) };
        });
        assert(JSON.stringify(all) === JSON.stringify({ href: '#/nodes/' + FIX + '/telemetry', text: 'All graphs →', inHead: true, heading: 'Telemetry', right: true, kids: ['true'] }),
          'All graphs ' + JSON.stringify(all));
        // As on the node page: the heading, the first line, then the tiles.
        assert(await page.$(pub + ' > .nt-head:first-child + [data-testid="node-telemetry-public-intro"] + [data-testid="node-telemetry-tiles"]'), 'heading, first line, tiles');
        const st = await page.textContent('[data-testid="node-telemetry-state"]');
        assert(st === 'On, every hour, through ' + ODD_NAME + '. Last answer 10m ago. The last try did not go out: <b>odd</b>.', 'state ' + st);
        assert(await page.evaluate(() => window.__xss === undefined && !document.querySelector('[data-testid="node-telemetry"] img, [data-testid="node-telemetry"] b, #node-telemetry img, #node-telemetry b')), 'markup ran');
        // The tiles are in the public section, above Remote access; the owner's block has none.
        assert(await page.$$eval('[data-testid="node-telemetry-tile"]', (e) => e.length) === 2 && !(await page.$(block + ' [data-testid="node-telemetry-tile"]')),
          'tiles outside the Telemetry section');
        assert(await page.$eval(pub, (s) => !!(s.compareDocumentPosition(document.getElementById('node-remote')) & Node.DOCUMENT_POSITION_FOLLOWING)), 'Telemetry is not above Remote access');
        const intro = await page.textContent('[data-testid="node-telemetry-public-intro"]');
        assert(intro === 'Last reading 10m ago · asked every hour through ' + ODD_NAME + ', at its owner’s request.', 'intro ' + intro);
        // The Scout's name with markup is the link's text, nothing else.
        const odd = await page.$eval('[data-testid="node-telemetry-via"]', (a) => [a.tagName, a.getAttribute('href'), a.textContent, a.children.length]);
        assert(JSON.stringify(odd) === JSON.stringify(['A', '#/observers/' + OBS_ODD, ODD_NAME, 0]), 'the Scout ' + JSON.stringify(odd));
        assert(!(await page.$('[data-testid="node-telemetry-owner-only"]')), 'an owner-only note while public');
        // Theme colours: the curve's last 24 h in line 1, the week and the labels muted.
        const colors = await tileColors(page, pub);
        assert(colors.day === colors.line1 && colors.week === colors.muted && colors.label === colors.muted && colors.value === colors.text &&
          colors.border === colors.borderVar && colors.link === colors.linkVar, 'colours ' + JSON.stringify(colors));
        // A customized line 1 (Theme > Telemetry graphs sets the variable) recolours the curve.
        const custom = await page.evaluate((sel) => {
          document.documentElement.style.setProperty('--nt-line-1', '#c0392b');
          const c = getComputedStyle(document.querySelector(sel + ' .nt-spark-day')).stroke;
          document.documentElement.style.removeProperty('--nt-line-1');
          return c;
        }, pub);
        assert(custom === 'rgb(192, 57, 43)', 'customized line 1 ' + custom);
        // The curve fills its tile.
        const fit = await page.$$eval(pub + ' [data-testid="node-telemetry-tile"] .nt-spark', (els) => els.map((s) => {
          const t = s.parentNode;
          const cs = getComputedStyle(t);
          return [Math.round(s.getBoundingClientRect().width), Math.round(t.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight))];
        }));
        assert(fit.length === 2 && fit.every((f) => f[0] > 0 && Math.abs(f[0] - f[1]) <= 1), 'curve widths ' + JSON.stringify(fit));
        await shot(page, 'telemetry-on-' + L.name.replace(/\W+/g, '-'));
        await shot(page, 'telemetry-public-owner-' + L.name.replace(/\W+/g, '-'), pub);
        await notCut(page, pub);
        await notCut(page, block);
        await noSideways(page);
        await bigEnough(page);
        await bigEnough(page, pub);
        await tapSized(page, pub);
        assert(!errors.length, 'page errors: ' + errors.join('; '));
      } finally { await ctx.close(); }
    });

    await step(L.name + ': a signed-out reader sees the readings, the firmware and the repeaters it hears', async () => {
      const { ctx, page, rec, errors } = await newCtx({ viewport: L.viewport, theme: L.theme, signedOut: true,
        telemetry: { on: true, tried: true, answered: true, series: weekSeries(), extra: daily() } });
      try {
        await page.goto(BASE + '/#/nodes/' + FIX + '?section=node-telemetry', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector(pub + ' [data-testid="node-telemetry-tile"]', { timeout: 15000 });
        assert(JSON.stringify((await tilesIn(page, pub)).map((t) => t.id)) === '["battery","temperature"]', 'tiles');
        const intro = await page.textContent('[data-testid="node-telemetry-public-intro"]');
        assert(intro === 'Last reading 10m ago · asked every hour through Hill observer, at its owner’s request.', 'intro ' + intro);
        assert(!(await page.$('[data-testid="node-telemetry-toggle"]')) && !(await page.$('[data-testid="node-telemetry-owner-only"]')), 'owner parts shown');
        const fw = await page.textContent(pub + ' [data-testid="node-telemetry-firmware"]');
        assert(fw === 'Firmware v1.19.0, as it reported 3h ago.', 'firmware ' + fw);
        // The clock and forwarding warnings follow the firmware line, as text,
        // in the theme's warning colour.
        const warns = await page.$$eval(pub + ' [data-testid="node-telemetry-firmware"] ~ .nt-warn', (ps) => {
          const probe = document.createElement('span');
          probe.style.color = 'var(--warning)';
          document.body.appendChild(probe);
          const warning = getComputedStyle(probe).color;
          probe.remove();
          return ps.map((p) => ({ id: p.getAttribute('data-testid'), text: p.textContent, inWarning: getComputedStyle(p).color === warning }));
        });
        assert(warns.map((w) => w.id + ' ' + w.text).join(' | ') ===
          'node-telemetry-clock Its clock is 2 d 8 h ahead, as it reported 3h ago. | ' +
          'node-telemetry-forwarding Forwarding is turned off: it does not relay other nodes’ packets, as it reported 3h ago.',
        'clock warnings ' + JSON.stringify(warns));
        assert(warns.every((w) => w.inWarning), 'clock warnings in --warning');
        // The neighbours after the readings, strongest first; names as text.
        const nb = pub + ' [data-testid="node-telemetry-neighbours"]';
        assert(await page.$eval(pub, (s) => s.lastElementChild.getAttribute('data-testid')) === 'node-telemetry-neighbours', 'the neighbours are not last');
        assert(await page.textContent(nb + ' h5') === 'Hears directly (measured by the repeater itself)', 'neighbours heading');
        const nbIntro = await page.textContent(nb + ' [data-testid="node-telemetry-neighbours-intro"]');
        assert(nbIntro === '3 of the 14 repeaters it hears directly, strongest first, as it reported 3h ago. This site cannot name the ones shown by their key prefix.',
          'neighbours intro ' + nbIntro);
        const nbRows = await page.$$eval(nb + ' [data-testid="node-telemetry-neighbours-table"] tbody tr', (trs) => trs.map((tr) => {
          const a = tr.querySelector('th a');
          return [tr.querySelector('th').textContent, a ? a.getAttribute('href') : null, tr.children[1].textContent, tr.children[2].textContent];
        }));
        const want = [['Hill', '#/nodes/' + OBS_NEAR.toLowerCase(), '10.3 dB', '3h ago'], [ODD_NAME, '#/nodes/' + OBS_ODD.toLowerCase(), '4.5 dB', '5h ago'],
          ['cccccccccccc…', null, '-3.75 dB', '1d ago']];
        assert(JSON.stringify(nbRows) === JSON.stringify(want), 'neighbour rows ' + JSON.stringify(nbRows));
        assert(!(await page.evaluate(() => window.__xss)) && !(await page.$(nb + ' img')), 'a name ran as markup');
        // Every column in view without scrolling the table, on a phone too.
        const fits = await page.$eval(nb + ' .nt-table-scroll', (e) => e.scrollWidth <= e.clientWidth + 1);
        assert(fits, 'the neighbours table scrolls sideways');
        assert(await page.$eval('#node-remote', (e) => e.hidden), 'Remote access shown signed out');
        assert(rec.gets.length === 1 && rec.gets[0] === '', 'one GET of the public readings: ' + JSON.stringify(rec.gets));
        // ?section=node-telemetry: it scrolls into view once it shows.
        await page.waitForFunction((sel) => {
          const r = document.querySelector(sel).getBoundingClientRect();
          return r.top >= 0 && r.top < window.innerHeight / 2;
        }, pub, { timeout: 5000 });
        await shot(page, 'telemetry-public-' + L.name.replace(/\W+/g, '-'), pub);
        await noSideways(page);
        await notCut(page, pub);
        await bigEnough(page, pub);
        assert(!errors.length, 'page errors: ' + errors.join('; '));
      } finally { await ctx.close(); }
    });

    await step(L.name + ': the admin hides a repeater’s graphs', async () => {
      const { ctx, page, rec, errors } = await newCtx({ viewport: L.viewport, theme: L.theme, signedOut: true });
      try {
        await page.goto(BASE + '/#/tools/node-owners?view=telemetry', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('[data-testid="owners-admin-key"]', { timeout: 15000 });
        await page.fill('[data-testid="owners-admin-key"]', ADMIN_KEY);
        await page.keyboard.press('Enter');
        const rows = '[data-testid="telemetry-admin-row"]';
        await page.waitForSelector(rows, { timeout: 10000 });
        assert(await page.$eval('[data-testid="owners-admin-telemetry-tab"]', (b) => b.getAttribute('aria-pressed')) === 'true', 'the Telemetry tab is not pressed');
        const list = await page.$$eval(rows, (els) => els.map((e) => [e.getAttribute('data-pubkey'), e.querySelector('.ac-item-name').textContent,
          e.querySelector('.ac-item-meta').textContent, e.querySelector('input').checked, e.querySelector('input').disabled]));
        assert(list.length === 2 && list[0][0] === FIX && list[0][1].startsWith('Hill <img') && /^Collected · last reading /.test(list[0][2]) &&
          !list[0][3] && !list[0][4] && list[1][0] === OTHER && list[1][2] === 'Not collected now' && list[1][3] && !list[1][4], 'rows ' + JSON.stringify(list));
        assert(await page.$eval(rows + ' a.ac-item-name', (a) => a.getAttribute('href')) === '#/nodes/' + FIX, 'the node link');
        assert(await page.evaluate(() => window.__xss === undefined && !document.querySelector('[data-testid="owners-admin-telemetry"] img')), 'markup ran');
        assert(!(await page.$('[data-testid="telemetry-admin-hiding-off"]')), 'says hiding is off');
        await shot(page, 'telemetry-admin-' + L.name.replace(/\W+/g, '-'), '[data-testid="owners-admin"]');
        const first = rows + '[data-pubkey="' + FIX + '"] [data-testid="telemetry-admin-hide"]';
        if (mobile) await tap(page, rows + '[data-pubkey="' + FIX + '"] .telemetry-admin-hide');
        else await page.click(first);
        await page.waitForFunction(() => /^Hidden/.test(document.getElementById('ownersAdminStatus').textContent), null, { timeout: 15000 });
        assert(JSON.stringify(rec.adminPosts) === JSON.stringify([[FIX, { hidden: true }]]), 'posts ' + JSON.stringify(rec.adminPosts));
        assert(rec.adminKeys.length > 0 && rec.adminKeys.every((k) => k === ADMIN_KEY), 'sent without the key');
        const polls = rec.adminGets.filter((g) => g.startsWith('?request='));
        assert(polls.length === 2, 'polls ' + JSON.stringify(rec.adminGets));
        assert(await page.$eval(first, (c) => c.checked && !c.disabled), 'the box is not ticked and usable after');
        const k = await page.evaluate((key) => location.href.includes(key) || JSON.stringify(localStorage).includes(key) ||
          JSON.stringify(sessionStorage).includes(key) || document.cookie.includes(key), ADMIN_KEY);
        assert(!k, 'the key is in the URL, storage or a cookie');
        await bigEnough(page, '[data-testid="owners-admin-telemetry"]');
        await noSideways(page);
        assert(!errors.length, 'page errors: ' + errors.join('; '));
      } finally { await ctx.close(); }
    });
  }

  console.log('-- refusals and edges (1280x800) --');
  const DESK = { width: 1280, height: 800 };

  await step('a 429 says when to try again', async () => {
    const { ctx, page, rec } = await newCtx({ viewport: DESK, post: { status: 429, body: { error: 'too many', reason: 'rate_limited' }, headers: { 'Retry-After': '120' } } });
    try {
      await openNode(page);
      await waitBlock(page);
      await page.click('[data-testid="node-telemetry-toggle"]');
      await page.waitForFunction(() => /Too many/.test(document.querySelector('[data-testid="node-telemetry-status"]').textContent));
      const [text, kind] = await status(page);
      assert(text === 'Too many changes. Try again in 120 s.' && kind === 'error', text + ' ' + kind);
      assert(rec.gets.every((s) => !s.startsWith('?request=')), 'polled after a refusal');
      assert(!(await page.$eval('[data-testid="node-telemetry-toggle"]', (b) => b.disabled)), 'the button stays usable');
    } finally { await ctx.close(); }
  });

  await step('the ingestor’s refusal (same_hash) says why', async () => {
    const { ctx, page } = await newCtx({ viewport: DESK, refuse: 'same_hash' });
    try {
      await openNode(page);
      await waitBlock(page);
      await page.click('[data-testid="node-telemetry-toggle"]');
      await page.waitForFunction(() => /hash/.test(document.querySelector('[data-testid="node-telemetry-status"]').textContent), null, { timeout: 10000 });
      const [, kind] = await status(page);
      assert(kind === 'error', 'kind ' + kind);
      assert(await page.textContent('[data-testid="node-telemetry-toggle"]') === 'Turn on', 'still off');
    } finally { await ctx.close(); }
  });

  await step('no section and no block when telemetry is off', async () => {
    // 404 from the server; then the client config says off, so the page
    // asks nothing: not the public readings, not the owner block's state.
    for (const o of [{ telemetry: { status: 404 } }, { telemetry: { status: 404 }, telemetryOff: true }]) {
      const { ctx, page, rec } = await newCtx(Object.assign({ viewport: DESK }, o));
      try {
        await openNode(page);
        await page.waitForSelector('[data-testid="node-remote-ping"]', { timeout: 15000 });
        await page.waitForFunction(() => document.querySelector('[data-testid="node-telemetry"]'), null, { timeout: 5000 });
        await page.waitForTimeout(500);
        const want = o.telemetryOff ? 0 : 2;
        assert(rec.gets.length === want, 'gets ' + rec.gets.length + ', want ' + want);
        assert(await page.$eval('[data-testid="node-telemetry"]', (e) => e.hidden), 'the owner block shown');
        assert(await page.$eval('#node-telemetry', (e) => e.hidden), 'the Telemetry section shown');
      } finally { await ctx.close(); }
    }
  });

  // gateway.allowCompanions: a verified owner the list
  // leaves out gets no Remote access and no Turn on, and still sees the
  // public readings. With telemetry already on, a paused block keeps Turn off
  // (with it off, there
  // is no section at all.
  const PAUSED = 'Paused: this site no longer lets your account use remote access, so MeshView does not ask this repeater for now. ' +
    'It starts again by itself if your account gets access back. Turn it off to stop it for good.';
  await step('an owner the gateway is closed to, telemetry on: the readings, and a paused block with only Turn off', async () => {
    const { ctx, page, rec, errors } = await newCtx({ viewport: { width: 375, height: 560 }, gatewayClosed: true,
      telemetry: { on: true, tried: true, answered: true, series: weekSeries(), extra: daily() } });
    try {
      await openNode(page);
      await page.waitForSelector(pub + ' [data-testid="node-telemetry-tile"]', { timeout: 15000 });
      assert(JSON.stringify((await tilesIn(page, pub)).map((t) => t.id)) === '["battery","temperature"]', 'tiles');
      await page.waitForSelector('[data-testid="node-telemetry-paused"]', { timeout: 10000 });
      assert(!(await page.$eval('#node-remote', (e) => e.hidden)), 'the section is hidden');
      assert(await page.textContent('#node-remote h4') === 'Remote access', 'heading');
      const paused = await page.textContent('[data-testid="node-telemetry-paused"]');
      assert(paused === PAUSED, 'paused ' + paused);
      assert(await page.textContent('[data-testid="node-telemetry-toggle"]') === 'Turn off', 'not Turn off');
      for (const id of ['node-remote-ping', 'node-remote-observer', 'node-console', 'node-telemetry-grant', 'node-telemetry-state']) {
        assert(!(await page.$('[data-testid="' + id + '"]')), id + ' shown');
      }
      await shot(page, 'telemetry-paused-phone', '#node-remote');
      await noSideways(page);
      await notCut(page, '#node-remote');
      await press(page, '[data-testid="node-telemetry-toggle"]', true);
      await page.waitForFunction(() => document.querySelector('[data-testid="node-telemetry-status"]').textContent === 'Off.', null, { timeout: 10000 });
      const last = rec.posts[rec.posts.length - 1];
      assert(rec.posts.length === 1 && last.on === false && !('observer' in last) && last.target === FIX.toLowerCase(), 'posts ' + JSON.stringify(rec.posts));
      assert(!(await page.$('[data-testid="node-telemetry-toggle"]')), 'Turn on offered after turning off');
      assert(!(await page.$('[data-testid="node-telemetry-paused"]')), 'still says paused');
      assert(!errors.length, 'page errors: ' + errors.join('; '));
    } finally { await ctx.close(); }
  });

  // The account no longer owns the Scout the repeater is asked through: the
  // owner's block says paused, why and what to do, right under the state,
  // lists no next requests, and still offers Turn off; the public line says
  // how often and no next request (the server sends none while paused).
  const PAUSED_OBSERVER = 'Paused: your account does not own this observer, and no approval from a verified owner of it counts for this repeater now, ' +
    'so MeshView does not ask it. It starts again by itself once you link the observer again, or once a verified owner of it approves this ' +
    'repeater; an approval given earlier counts again when someone links the Scout. You can ask its owners only while the Scout has a verified owner.';
  await step('an owner who no longer owns the Scout, telemetry on: paused and why, no next requests, and Turn off', async () => {
    const nowS = Math.floor(Date.now() / 1000);
    const sched = { turnMinutes: 60, sensorsHours: 3, dailyHours: 24, backoffAfter: 3, backoffHours: 6, observerPerHour: 20, spacingSeconds: 3, tickSeconds: 30,
      nextAt: null, unanswered: 0, followUps: [
        { kind: 'sensors', everyHours: 3, lastAt: nowS - 3600, nextAt: null },
        { kind: 'firmware', everyHours: 24, lastAt: nowS - 20 * 3600, nextAt: null },
        { kind: 'neighbours', everyHours: 24, lastAt: nowS - 20 * 3600, nextAt: null },
        { kind: 'clock', everyHours: 24, lastAt: nowS - 20 * 3600, nextAt: null },
      ] };
    const { ctx, page, rec, errors } = await newCtx({ viewport: { width: 375, height: 560 },
      telemetry: { on: true, tried: true, answered: true, series: weekSeries(), extra: Object.assign(daily(), { paused: 'observer_not_owned', schedule: sched }) } });
    try {
      await openNode(page);
      await page.waitForSelector('[data-testid="node-telemetry-paused"]', { timeout: 15000 });
      const paused = await page.textContent('[data-testid="node-telemetry-paused"]');
      assert(paused === PAUSED_OBSERVER, 'paused ' + paused);
      // Paused, it sends nothing: the state line says what is set, not "On".
      const st = await page.textContent('[data-testid="node-telemetry-state"]');
      assert(/^Set to every hour through [^.]+\./.test(st) && !/^On|first request|no answer/i.test(st), 'state ' + st);
      assert(await page.$('[data-testid="node-telemetry-state"] + [data-testid="node-telemetry-paused"]'), 'not right under the state line');
      assert(!(await page.$('[data-testid="node-telemetry-next"]')), 'next requests listed while paused');
      // A paused row sends nothing, so it offers no switch of route.
      assert(!(await page.$('[data-testid="node-telemetry-auto"]')), 'Switch route by itself offered while paused');
      const toggle = '[data-testid="node-telemetry-toggle"]';
      assert(await page.textContent(toggle) === 'Turn off' && !(await page.$eval(toggle, (b) => b.disabled)), 'no Turn off to press');
      const how = await page.textContent(pub + ' [data-testid="node-telemetry-how-often"]');
      assert(/^MeshView asks it for its status every hour/.test(how) && !/next request/i.test(how), 'public line ' + how);
      await shot(page, 'telemetry-paused-observer-phone', '#node-remote');
      await noSideways(page);
      await notCut(page, '#node-remote');
      await press(page, toggle, true);
      await page.waitForFunction(() => document.querySelector('[data-testid="node-telemetry-status"]').textContent === 'Off.', null, { timeout: 10000 });
      const last = rec.posts[rec.posts.length - 1];
      assert(rec.posts.length === 1 && last.on === false && !('observer' in last) && last.target === FIX.toLowerCase(), 'posts ' + JSON.stringify(rec.posts));
      assert(!(await page.$('[data-testid="node-telemetry-paused"]')), 'still says paused');
      assert(!errors.length, 'page errors: ' + errors.join('; '));
    } finally { await ctx.close(); }
  });

  // No Scout of its own at all (the gateway's list is empty): Remote access
  // is one line, and the block keeps the paused telemetry and its Turn off,
  // with no Turn on after it.
  await step('an owner with no Scout of their own, telemetry on: the one line, paused, Turn off, and then no Turn on', async () => {
    for (const theme of ['light', 'dark']) {
      const from = { id: OBS_ODD, key: OBS_ODD, name: ODD_NAME, hops: [] };
      const { ctx, page, rec, errors } = await newCtx({ viewport: { width: 375, height: 560 }, theme: theme, noOwnScout: true,
        telemetry: { on: true, tried: true, answered: true, series: weekSeries(), autoSwitch: true, switchedAt: Math.floor(Date.now() / 1000) - 3600,
          switchedFrom: from, extra: Object.assign(daily(), { paused: 'observer_not_owned' }) } });
      try {
        await openNode(page);
        await page.waitForSelector('[data-testid="node-remote-no-own"]', { timeout: 15000 });
        await page.waitForSelector('[data-testid="node-telemetry-paused"]', { timeout: 10000 });
        assert(await page.textContent('[data-testid="node-telemetry-paused"]') === PAUSED_OBSERVER, 'paused');
        const toggle = '[data-testid="node-telemetry-toggle"]';
        assert(await page.textContent(toggle) === 'Turn off' && !(await page.$eval(toggle, (b) => b.disabled)), 'no Turn off to press');
        // Gone from the gateway's list, the Scout is still named, by the
        // owner's answer (via.name); nothing offers a route it cannot use.
        const line = await page.textContent('[data-testid="node-telemetry-state"]');
        assert(line.indexOf('through Hill observer.') >= 0, 'state ' + line);
        assert(await page.$('[data-testid="node-telemetry-switched"]'), 'the switch note is gone');
        for (const id of ['node-remote-ping', 'node-remote-observer', 'node-telemetry-grant', 'node-telemetry-route', 'node-telemetry-no-observer',
          'node-telemetry-go-back', 'node-telemetry-auto']) {
          assert(!(await page.$('[data-testid="' + id + '"]')), id + ' shown');
        }
        await shot(page, 'telemetry-no-own-scout-phone-' + theme, '#node-remote');
        await noSideways(page);
        await notCut(page, '#node-remote');
        await press(page, toggle, true);
        await page.waitForFunction(() => document.querySelector('[data-testid="node-telemetry-status"]').textContent === 'Off.', null, { timeout: 10000 });
        const last = rec.posts[rec.posts.length - 1];
        assert(rec.posts.length === 1 && last.on === false && !('observer' in last), 'posts ' + JSON.stringify(rec.posts));
        assert(!(await page.$(toggle)), 'Turn on offered with no Scout of their own');
        assert(!errors.length, 'page errors: ' + errors.join('; '));
      } finally { await ctx.close(); }
    }
  });

  // The link to the observer ended while the page was open: Turn on is
  // refused, and the page reads the observers again and offers the rest.
  await step('Turn on refused observer_not_owned: the observers are read again, that route is gone, and the refusal stays', async () => {
    const { ctx, page, rec, errors } = await newCtx({ viewport: { width: 375, height: 560 }, theme: 'light', lostOnPost: true });
    try {
      await openNode(page);
      await waitBlock(page);
      const route = '[data-testid="node-telemetry-route"]';
      const before = (await page.$$(route)).length ? await page.$$eval(route + ' option', (os) => os.map((x) => x.value)) : [];
      await noteBeforeTap(page);
      const oldBlock = await page.$(block);
      await press(page, '[data-testid="node-telemetry-toggle"]', true);
      // The refusal is said in the old block and handed to the new one, which is
      // empty until its state is read (that moment failed master on 25 December):
      // wait for the new block's status and read it in the same go.
      const said = await page.waitForFunction(([old, sel]) => {
        const now = document.querySelector(sel);
        const e = now && now !== old && now.querySelector('[data-testid="node-telemetry-status"]');
        return e && now.querySelector('[data-testid="node-telemetry-toggle"]') && document.querySelectorAll('[data-testid="node-telemetry-toggle"]').length === 1 && [e.textContent, e.getAttribute('data-kind')];
      }, [oldBlock, block], { timeout: 10000 });
      const [text, kind] = await said.jsonValue();
      assert(text === 'MeshView cannot send through that observer for you now. Pick one of your own observers, or another Scout.' && kind === 'error', text + ' / ' + kind);
      assert(rec.obsReads === 2 && rec.posts.length === 1, rec.obsReads + ' observers reads, ' + rec.posts.length + ' posts');
      const remote = await page.$$eval('[data-testid="node-remote-observer"] option', (os) => os.map((x) => x.value.toUpperCase()));
      assert(!remote.some((v) => v.indexOf(rec.lost) === 0), 'the lost Scout is still offered above: ' + JSON.stringify(remote));
      const after = (await page.$$(route)).length ? await page.$$eval(route + ' option', (os) => os.map((x) => x.value.toUpperCase())) : [];
      assert(!after.some((v) => v.indexOf(rec.lost) === 0), 'the lost Scout is still offered: ' + JSON.stringify([before, after]));
      await noSideways(page);
      await shot(page, 'telemetry-observer-lost-phone', '#node-remote');
      assert(!errors.length, 'page errors: ' + errors.join('; '));
    } finally { await ctx.close(); }
  });

  // A site admin on a repeater it owns: Ping and Guest status may go through
  // another account's Scout (marked siteAdmin), background telemetry never.
  const FOREIGN_DIRECT = [{ observer_id: OBS_FOREIGN.toLowerCase(), observer_name: 'Foreign', packetCount: 20, avgSnr: 12 }].concat(DIRECT);
  const foreignRoute = () => ({ observer: OBS_FOREIGN, observerName: 'Foreign Scout', iata: '', leftMs: 36000, cli: false, snr: 12, hops: [], siteAdmin: true });
  await step('a site admin\u2019s own repeater, another account\u2019s Scout heard best: Ping may pick it, telemetry neither offers nor turns on through it', async () => {
    const { ctx, page, rec, errors } = await newCtx({ viewport: { width: 375, height: 560 }, theme: 'light', foreignScout: 'also',
      direct: FOREIGN_DIRECT, routes: [foreignRoute()].concat(routesOf()), hops: { [MID_HOP.prefix]: MID_HOP } });
    try {
      await openNode(page);
      await waitBlock(page);
      await page.waitForSelector('[data-testid="node-telemetry-route"]', { timeout: 10000 });
      const remote = await page.$$eval('[data-testid="node-remote-observer"] option', (os) => os.map((x) => x.value));
      assert(remote.some((v) => v.toUpperCase().indexOf(OBS_FOREIGN) === 0), 'Ping does not offer the other Scout: ' + JSON.stringify(remote));
      const opts = await page.$$eval('[data-testid="node-telemetry-route"] option', (os) => os.map((x) => [x.value, x.selected]));
      assert(opts.length && opts.every((x) => x[0].toUpperCase().indexOf(OBS_FOREIGN) !== 0), 'telemetry offers the other Scout: ' + JSON.stringify(opts));
      assert(opts[0][0] === OBS_NEAR + '|' && opts[0][1], 'telemetry default ' + JSON.stringify(opts));
      await noteBeforeTap(page);
      await press(page, '[data-testid="node-telemetry-toggle"]', true);
      await waitOn(page, rec);
      assert(rec.posts.length === 1 && rec.posts[0].observer === OBS_NEAR && rec.posts[0].on === true, 'body ' + JSON.stringify(rec.posts));
      await noSideways(page);
      await shot(page, 'telemetry-site-admin-own-repeater-phone', '#node-remote');
      assert(!errors.length, 'page errors: ' + errors.join('; '));
    } finally { await ctx.close(); }
  });
  await step('a site admin\u2019s own repeater with only others\u2019 Scouts, telemetry off: Ping and Guest status, and no Turn on', async () => {
    const { ctx, page, rec, errors } = await newCtx({ viewport: { width: 375, height: 560 }, theme: 'dark', foreignScout: 'only',
      direct: FOREIGN_DIRECT, routes: [foreignRoute()] });
    try {
      await openNode(page);
      await page.waitForSelector('[data-testid="node-remote-ping"]', { timeout: 15000 });
      await page.waitForTimeout(800);
      for (const id of ['node-telemetry-toggle', 'node-telemetry-route', 'node-remote-no-own']) {
        assert(!(await page.$('[data-testid="' + id + '"]')), id + ' shown');
      }
      assert(rec.posts.length === 0, 'posts ' + JSON.stringify(rec.posts));
      await noSideways(page);
      await shot(page, 'telemetry-site-admin-only-others-phone-dark', '#node-remote');
      assert(!errors.length, 'page errors: ' + errors.join('; '));
    } finally { await ctx.close(); }
  });

  await step('an owner the gateway is closed to, telemetry off: no Remote access at all', async () => {
    const { ctx, page, rec, errors } = await newCtx({ viewport: DESK, gatewayClosed: true });
    try {
      await openNode(page);
      await page.waitForFunction(() => document.querySelector('[data-testid="node-telemetry"]'), null, { timeout: 15000 });
      await page.waitForTimeout(800);
      assert(await page.$eval('#node-remote', (e) => e.hidden), 'Remote access shown');
      assert(await page.$eval('[data-testid="node-telemetry"]', (e) => e.hidden), 'the telemetry block shown');
      assert(!(await page.$('[data-testid="node-telemetry-toggle"]')) && !(await page.$('[data-testid="node-remote-ping"]')), 'a button shown');
      assert(rec.posts.length === 0 && rec.gets.every((q) => !/request=/.test(q)), 'requests ' + JSON.stringify([rec.posts, rec.gets]));
      assert(!errors.length, 'page errors: ' + errors.join('; '));
    } finally { await ctx.close(); }
  });

  await step('no Telemetry section for a repeater never collected, or not public', async () => {
    // Signed out: never collected, then readings the admin hid (the server
    // answers both as never collected).
    for (const t of [{}, { on: true, answered: true, series: weekSeries(), public: false }]) {
      const { ctx, page, rec } = await newCtx({ viewport: DESK, signedOut: true, telemetry: t });
      try {
        await openNode(page);
        await page.waitForSelector('.node-full-card', { timeout: 15000 });
        for (let i = 0; i < 50 && !rec.gets.length; i++) await page.waitForTimeout(100);
        await page.waitForTimeout(300);
        assert(rec.gets.length === 1, 'gets ' + rec.gets.length);
        assert(await page.$eval('#node-telemetry', (e) => e.hidden), 'shown for ' + JSON.stringify(Object.keys(t)));
        // Nor the Telemetry button.
        assert(await page.isVisible('.node-full-actions a[href$="/reach"]') && !(await page.$('[data-testid="node-telemetry-btn"]')),
          'a Telemetry button for ' + JSON.stringify(Object.keys(t)));
      } finally { await ctx.close(); }
    }
    // The owner still sees their readings, with a note, in both places.
    const { ctx, page, errors } = await newCtx({ viewport: DESK, telemetry: { on: true, answered: true, series: weekSeries(), public: false } });
    try {
      await openNode(page);
      await page.waitForSelector(pub + ' [data-testid="node-telemetry-tile"]', { timeout: 15000 });
      const only = await page.textContent('[data-testid="node-telemetry-owner-only"]');
      assert(only === 'This site does not show these readings to the public: only you, a verified owner, see them.', 'owner-only ' + only);
      await waitBlock(page);
      const note = await page.textContent('[data-testid="node-telemetry-public-note"]');
      assert(/does not show this repeater’s readings to the public: only you see them/.test(note), 'public note ' + note);
      // The Telemetry button: node detail says nothing (telemetry is
      // off on this server), so the drawn readings put it there, after Reach.
      const BTN = '.node-full-actions [data-testid="node-telemetry-btn"]';
      const btn = () => page.$eval('.node-full-actions', (row) => {
        const b = row.querySelectorAll('[data-testid="node-telemetry-btn"]');
        const prev = b[0] && b[0].previousElementSibling;
        return { n: b.length, href: b[0] && b[0].getAttribute('href'), afterReach: !!prev && /\/reach$/.test(prev.getAttribute('href') || '') };
      });
      await page.waitForSelector(BTN, { timeout: 5000 });
      assert(JSON.stringify(await btn()) === JSON.stringify({ n: 1, href: '#/nodes/' + FIX + '/telemetry', afterReach: true }), 'button ' + JSON.stringify(await btn()));
      // A re-render of the page (theme-refresh) builds a new row: the
      // section is adopted, not drawn again, and the button comes back.
      await page.$eval('.node-full-actions', (row) => { row.__old = true; });
      await page.evaluate(() => window.dispatchEvent(new Event('theme-refresh')));
      await page.waitForFunction(() => {
        const row = document.querySelector('.node-full-actions');
        return row && !row.__old && row.querySelector('[data-testid="node-telemetry-btn"]');
      }, null, { timeout: 10000 });
      assert(JSON.stringify(await btn()) === JSON.stringify({ n: 1, href: '#/nodes/' + FIX + '/telemetry', afterReach: true }), 'after a re-render ' + JSON.stringify(await btn()));
      await page.click(BTN);
      await page.waitForFunction((pk) => location.hash === '#/nodes/' + pk + '/telemetry', FIX, { timeout: 10000 });
      await page.waitForSelector('[data-testid="node-telemetry-view"]', { timeout: 10000 });
      assert(!errors.length, 'page errors: ' + errors.join('; '));
    } finally { await ctx.close(); }
  });

  await step('the admin: with hiding off only a hidden repeater can change, a refusal keeps the key, Refresh reads the list again', async () => {
    const { ctx, page, rec } = await newCtx({ viewport: DESK, signedOut: true, canHide: false });
    try {
      await page.goto(BASE + '/#/tools/node-owners?view=telemetry', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-testid="owners-admin-key"]', { timeout: 15000 });
      await page.fill('[data-testid="owners-admin-key"]', ADMIN_KEY);
      await page.keyboard.press('Enter');
      await page.waitForSelector('[data-testid="telemetry-admin-row"]', { timeout: 10000 });
      assert(await page.$('[data-testid="telemetry-admin-hiding-off"]'), 'no "hiding is off" note');
      const boxes = await page.$$eval('[data-testid="telemetry-admin-hide"]', (els) => els.map((c) => [c.checked, c.disabled]));
      assert(JSON.stringify(boxes) === JSON.stringify([[false, true], [true, false]]), 'boxes ' + JSON.stringify(boxes));
      // Showing the hidden one again is allowed.
      await page.click('[data-testid="telemetry-admin-row"][data-pubkey="' + OTHER + '"] [data-testid="telemetry-admin-hide"]');
      await page.waitForFunction(() => /^Shown again/.test(document.getElementById('ownersAdminStatus').textContent), null, { timeout: 15000 });
      assert(JSON.stringify(rec.adminPosts) === JSON.stringify([[OTHER, { hidden: false }]]), 'posts ' + JSON.stringify(rec.adminPosts));
      // Both are shown now, and neither can be hidden.
      const after = await page.$$eval('[data-testid="telemetry-admin-hide"]', (els) => els.map((c) => [c.checked, c.disabled]));
      assert(JSON.stringify(after) === JSON.stringify([[false, true], [false, true]]), 'after ' + JSON.stringify(after));
      // A server that refuses with a reason (the option was switched off
      // after the list loaded): the key stays, the row says why.
      await page.evaluate(() => {
        const c = document.querySelector('[data-testid="telemetry-admin-hide"]');
        c.disabled = false;
        c.click();
      });
      await page.waitForFunction(() => /Not applied: hiding graphs is off/.test(document.querySelector('[data-testid="telemetry-admin-row"]').textContent), null, { timeout: 10000 });
      assert(!(await page.$('[data-testid="owners-admin-key"]')), 'asked for the key again');
      assert(await page.$eval('[data-testid="telemetry-admin-hide"]', (c) => !c.checked && c.disabled), 'the box is back as it was');
      // Refresh reads the list again: meanwhile the other one was hidden.
      rec.adminNodes.forEach((n) => { if (n.pubkey === OTHER) n.hidden = true; });
      const before = rec.adminGets.length;
      await page.getByRole('button', { name: 'Refresh', exact: true }).click();
      await page.waitForFunction((pk) => {
        const c = document.querySelector('[data-testid="telemetry-admin-row"][data-pubkey="' + pk + '"] [data-testid="telemetry-admin-hide"]');
        return !!(c && c.checked);
      }, OTHER, { timeout: 10000 });
      assert(JSON.stringify(rec.adminGets.slice(before)) === '[""]', 'refresh gets ' + JSON.stringify(rec.adminGets.slice(before)));
    } finally { await ctx.close(); }
  });

  await step('the admin: the Telemetry list failing after the admin switched tabs says nothing', async () => {
    const { ctx, page } = await newCtx({ viewport: DESK, signedOut: true });
    try {
      let release = null;
      await page.route((u) => u.pathname === '/api/admin/gateway/telemetry' && !u.search, (r) => {
        release = () => r.fulfill({ status: 500, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ error: 'the telemetry list failed' }) });
      });
      await page.goto(BASE + '/#/tools/node-owners?view=telemetry', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-testid="owners-admin-key"]', { timeout: 15000 });
      await page.fill('[data-testid="owners-admin-key"]', ADMIN_KEY);
      await page.keyboard.press('Enter');
      for (let i = 0; i < 100 && !release; i++) await page.waitForTimeout(100);
      assert(release, 'the list was never asked for');
      await page.click('.ac-toolbar [data-filter]');
      await page.waitForSelector('[data-testid="owners-admin-list"]', { timeout: 10000 });
      await release();
      await page.waitForTimeout(500);
      const st = await page.evaluate(() => document.getElementById('ownersAdminStatus').textContent);
      assert(!/telemetry list failed/.test(st), 'status ' + st);
      assert(await page.$('[data-testid="owners-admin-list"]') && !(await page.$('[data-testid="owners-admin-key"]')), 'the links view went away');
    } finally { await ctx.close(); }
  });

  await step('the admin: no Telemetry tab while the client config says telemetry is off, unless a link opens it', async () => {
    const { ctx, page } = await newCtx({ viewport: DESK, signedOut: true, telemetryOff: true });
    try {
      await page.goto(BASE + '/#/tools/node-owners', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-testid="owners-admin-key"]', { timeout: 15000 });
      await page.fill('[data-testid="owners-admin-key"]', ADMIN_KEY);
      await page.keyboard.press('Enter');
      await page.waitForSelector('[data-testid="owners-admin-summary-tab"]', { timeout: 10000 });
      assert(!(await page.$('[data-testid="owners-admin-telemetry-tab"]')), 'a Telemetry tab');
    } finally { await ctx.close(); }
    // A link to the Telemetry view still shows its tab, pressed.
    const second = await newCtx({ viewport: DESK, signedOut: true, telemetryOff: true });
    try {
      await second.page.goto(BASE + '/#/tools/node-owners?view=telemetry', { waitUntil: 'domcontentloaded' });
      await second.page.waitForSelector('[data-testid="owners-admin-key"]', { timeout: 15000 });
      await second.page.fill('[data-testid="owners-admin-key"]', ADMIN_KEY);
      await second.page.keyboard.press('Enter');
      await second.page.waitForSelector('[data-testid="owners-admin-summary-tab"]', { timeout: 10000 });
      const pressed = await second.page.evaluate(() => {
        const b = document.querySelector('[data-testid="owners-admin-telemetry-tab"]');
        return b ? b.getAttribute('aria-pressed') : 'no tab';
      });
      assert(pressed === 'true', 'the linked Telemetry tab: ' + pressed);
    } finally { await second.ctx.close(); }
  });

  await step('no key to grant yet: Turn on is off', async () => {
    const { ctx, page } = await newCtx({ viewport: DESK, telemetry: { noKey: true } });
    try {
      await openNode(page);
      await waitBlock(page);
      assert(await page.$eval('[data-testid="node-telemetry-toggle"]', (b) => b.disabled), 'enabled with no key');
      assert(/no telemetry key yet/.test(await page.textContent(block)), 'no note');
    } finally { await ctx.close(); }
  });

  // On a phone the key wraps: no text runs past the line's right edge.
  for (const vp of [DESK, { width: 375, height: 560 }]) {
    await step('a repeater that stopped answering: check the grant (' + vp.width + 'x' + vp.height + ')', async () => {
      const { ctx, page } = await newCtx({ viewport: vp, telemetry: { on: true, tried: true, answered: 'long ago' } });
      try {
        await openNode(page);
        await waitBlock(page);
        const st = await page.textContent('[data-testid="node-telemetry-state"]');
        assert(st === 'On, every hour, through Hill observer (CPH). Last answer 3h ago. The requests since got no answer: check that the repeater still gives MeshView’s key read access (setperm ' + TKEY + ' 1).', 'state ' + st);
        const fit = await page.$eval('[data-testid="node-telemetry-state"]', (p) => {
          const r = document.createRange();
          r.selectNodeContents(p);
          return [p.scrollWidth - p.clientWidth, Math.round(r.getBoundingClientRect().right - p.getBoundingClientRect().right)];
        });
        assert(fit[0] <= 0 && fit[1] <= 0, 'the state line runs past its edge ' + JSON.stringify(fit));
      } finally { await ctx.close(); }
    });
  }

  // Its firmware was read as 1.13.0, which drops every packet MeshView sends
  // (path length 0x40): a warning under the firmware line, in both views
  //.
  // The owner sees when each request goes next, everyone how often it is asked.
  await step('a repeater that stopped answering is asked less often, and both views say so, with its firmware before 1.14; the owner sees the next requests, everyone how often', async () => {
    const nowS = Math.floor(Date.now() / 1000);
    const due = nowS - 600 + 6 * 3600; // the turn after the one 10 min ago, backed off
    const sched = { turnMinutes: 60, sensorsHours: 3, dailyHours: 24, backoffAfter: 3, backoffHours: 6, observerPerHour: 20, spacingSeconds: 3, tickSeconds: 30,
      nextAt: due, unanswered: 3, followUps: [
        { kind: 'sensors', everyHours: 3, lastAt: nowS - 3 * 3600 - 600, nextAt: due },
        { kind: 'firmware', everyHours: 24, lastAt: null, nextAt: due },
        { kind: 'neighbours', everyHours: 24, lastAt: nowS - 20 * 3600, nextAt: due },
        { kind: 'clock', everyHours: 24, lastAt: nowS - 20 * 3600, nextAt: due },
      ] };
    const t = { on: true, tried: true, answered: 'long ago', series: weekSeries(), extra: { intervalMinutes: 360, backedOff: true,
      firmware: { version: 'v1.13.0-e2571ac', at: Math.floor(Date.now() / 1000) - 3 * 3600 }, schedule: sched } };
    const HOW_OFTEN = 'MeshView asks it for its status every hour, its sensors every 3 hours, and its firmware version, the repeaters it hears directly and its clock every 24 hours, each in the minutes after an answer. After 3 requests in a row without an answer it asks only every 6 hours until it answers again.';
    const howOften = (page) => page.textContent(pub + ' [data-testid="node-telemetry-tiles"] + [data-testid="node-telemetry-how-often"]');
    // The next turn as the page's clock reads it.
    const nextClock = (page) => page.evaluate((s) => {
      const d = new Date(s * 1000);
      return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    }, due);
    const OLD_FW = 'This firmware is older than 1.14, so the repeater cannot answer anything this site sends. Update it to 1.14 or later.';
    // The warning follows the firmware line, as text, in the theme's warning colour.
    const oldFirmware = (page) => page.$eval(pub + ' [data-testid="node-telemetry-firmware"] + [data-testid="node-telemetry-firmware-old"]', (p) => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--warning)';
      document.body.appendChild(probe);
      const warning = getComputedStyle(probe).color;
      probe.remove();
      return [p.textContent, getComputedStyle(p).color === warning];
    });
    const { ctx, page } = await newCtx({ viewport: DESK, telemetry: t });
    try {
      await openNode(page);
      await waitBlock(page);
      const st = await page.textContent('[data-testid="node-telemetry-state"]');
      assert(st === 'On, every 6 hours, through Hill observer (CPH). Its last requests got no answer, so MeshView asks only every 6 hours until it answers again. ' +
        'Last answer 3h ago. The requests since got no answer: check that the repeater still gives MeshView’s key read access (setperm ' + TKEY + ' 1).', 'state ' + st);
      // Right under the state, a line a request: the turn, then the follow-ups.
      const next = await page.$$eval('[data-testid="node-telemetry-state"] + [data-testid="node-telemetry-next"] > li', (li) => li.map((x) => x.textContent));
      assert(JSON.stringify(next) === JSON.stringify(['Status every 6 hours: last asked 10m ago, next in 5h.', 'Sensors every 3 hours: last asked 3h ago, next in 5h.',
        'Firmware version every 24 hours: not asked yet, next in 5h.', 'Repeaters it hears directly every 24 hours: last asked 20h ago, next in 5h.',
        'Clock every 24 hours: last asked 20h ago, next in 5h.']), 'next ' + JSON.stringify(next));
      await page.waitForSelector(pub + ' [data-testid="node-telemetry-tile"]', { timeout: 15000 });
      assert(await howOften(page) === HOW_OFTEN + ' The next request goes out about ' + await nextClock(page) + '.', 'how often ' + await howOften(page));
      await shot(page, 'telemetry-next-owner');
      await shot(page, 'telemetry-how-often-owner', pub);
      const intro = await page.textContent('[data-testid="node-telemetry-public-intro"]');
      assert(intro === 'Last reading 3h ago · asked through Hill observer, at its owner’s request. It has not answered lately, so it is asked only every 6 hours for now.', 'intro ' + intro);
      const fw = await oldFirmware(page);
      assert(fw[0] === OLD_FW && fw[1], 'firmware warning ' + JSON.stringify(fw));
    } finally { await ctx.close(); }
    // A signed-out reader gets the same from the public answer.
    const out = await newCtx({ viewport: DESK, telemetry: t, signedOut: true });
    try {
      await openNode(out.page);
      await out.page.waitForSelector(pub + ' [data-testid="node-telemetry-tile"]', { timeout: 15000 });
      const intro = await out.page.textContent('[data-testid="node-telemetry-public-intro"]');
      assert(/It has not answered lately, so it is asked only every 6 hours for now\./.test(intro), 'signed out: ' + intro);
      assert(await howOften(out.page) === HOW_OFTEN + ' The next request goes out about ' + await nextClock(out.page) + '.' && !(await out.page.$('[data-testid="node-telemetry-next"]')),
        'signed out: how often and about when next, and not the owner’s list');
      const fw = await oldFirmware(out.page);
      assert(fw[0] === OLD_FW && fw[1], 'signed out, firmware warning ' + JSON.stringify(fw));
    } finally { await out.ctx.close(); }
  });

  await step('where the crypto fails it turns on through the best observer', async () => {
    const { ctx, page, rec } = await newCtx({ viewport: DESK, brokenCrypto: true });
    try {
      await openNode(page);
      await waitBlock(page);
      const intro = await page.textContent('[data-testid="node-telemetry"] .nr-hint');
      assert(intro.includes('through Hill observer (CPH), the observer that hears it best,'), 'intro ' + intro);
      await page.click('[data-testid="node-telemetry-toggle"]');
      await waitOn(page, rec);
      assert(rec.posts[0].observer === OBS_NEAR, 'observer ' + rec.posts[0].observer);
    } finally { await ctx.close(); }
  });

  await step('no observer hears it directly: it cannot be turned on, and says why', async () => {
    const { ctx, page, rec } = await newCtx({ viewport: DESK, direct: [] });
    try {
      await openNode(page);
      await waitBlock(page);
      assert(await page.$('[data-testid="node-remote-none"]'), 'no "no observer" note above');
      assert(await page.$eval('[data-testid="node-telemetry-toggle"]', (b) => b.disabled), 'Turn on offered');
      assert(await page.$('[data-testid="node-telemetry-no-observer"]'), 'no reason given');
      const intro = await page.textContent('[data-testid="node-telemetry"] .nr-hint');
      assert(intro.includes('through an observer that hears it directly,'), 'intro ' + intro);
      assert(!rec.posts.length, 'posted');
    } finally { await ctx.close(); }
  });

  await step('the block shows where the browser’s crypto fails', async () => {
    const { ctx, page } = await newCtx({ viewport: DESK, brokenCrypto: true, telemetry: { on: true, series: weekSeries() } });
    try {
      await openNode(page);
      await waitBlock(page);
      await page.waitForSelector('[data-testid="node-telemetry-tile"]', { timeout: 15000 });
      assert(/cannot do the encryption/.test(await page.textContent('#node-remote')), 'no crypto note');
      assert(!(await page.$('[data-testid="node-remote-ping"]')), 'commands offered');
      assert(!(await page.$eval('[data-testid="node-telemetry-toggle"]', (b) => b.disabled)), 'turning off is offered');
    } finally { await ctx.close(); }
  });

  await step('the tiles reflow at a new width, with no request and nothing drawn again', async () => {
    const { ctx, page, rec } = await newCtx({ viewport: DESK, signedOut: true, telemetry: { on: true, series: statusSeries().series } });
    try {
      await openNode(page);
      await page.waitForSelector(pub + ' [data-testid="node-telemetry-tile"]', { timeout: 15000 });
      const rowsOf = () => page.$$eval(pub + ' [data-testid="node-telemetry-tile"]',
        (els) => new Set(els.map((e) => Math.round(e.getBoundingClientRect().top))).size);
      const wide = await rowsOf();
      await page.$eval(pub + ' [data-testid="node-telemetry-tiles"]', (b) => { b.__e2e = 1; });
      const gets = rec.gets.length;
      await page.setViewportSize({ width: 375, height: 700 });
      await page.waitForFunction(([sel, n]) => {
        const els = document.querySelectorAll(sel + ' [data-testid="node-telemetry-tile"]');
        return new Set(Array.from(els, (e) => Math.round(e.getBoundingClientRect().top))).size > n;
      }, [pub, wide], { timeout: 5000 });
      // Past where a redraw on resize would have come.
      await page.waitForTimeout(400);
      const same = await page.$eval(pub + ' [data-testid="node-telemetry-tiles"]', (b) => b.__e2e === 1);
      assert(same && rec.gets.length === gets, 'drawn again or asked again: ' + JSON.stringify({ same, gets: rec.gets.slice(gets) }));
      const fit = await page.$$eval(pub + ' [data-testid="node-telemetry-tile"]', (els) => {
        const box = els[0].parentNode.getBoundingClientRect();
        return els.every((e) => { const r = e.getBoundingClientRect(); return r.left >= box.left - 0.5 && r.right <= box.right + 0.5; });
      });
      assert(fit, 'a tile past its section');
      await noSideways(page);
    } finally { await ctx.close(); }
  });

  for (const theme of ['light', 'dark']) {
    await step(theme + ': with the status, all five tiles, the airtime’s meter and the uptime since its restart', async () => {
      const S = statusSeries();
      const { ctx, page, errors } = await newCtx({ viewport: DESK, theme, signedOut: true,
        telemetry: { on: true, tried: true, answered: true, series: S.series } });
      try {
        await openNode(page);
        await page.waitForSelector(pub + ' [data-testid="node-telemetry-tile"]', { timeout: 15000 });
        const own = (name) => S.series.find((x) => x.name === name && x.channel === (name === 'voltage' || name === 'temperature' ? 1 : 0));
        const last = (name) => own(name).points.slice(-1)[0][1];
        const topic = '#/nodes/' + FIX + '/telemetry?topic=';
        const tiles = await tilesIn(page, pub);
        const want = [
          ['battery', 'Battery', last('voltage') + ' V', topic + 'power', true, null],
          ['temperature', 'Temperature', last('temperature') + ' °C', topic + 'power', true, null],
          ['noise', 'Noise floor', last('noise_floor_dbm') + ' dBm', topic + 'radio', true, null],
          ['airtime', 'Transmit airtime', last('tx_air_pct') + ' %', topic + 'load', false, '8.6%'],
          // Up 29.5 h at its latest reading: shown to the hour.
          ['uptime', 'Uptime', '1 d 6 h', topic + 'load', false, null],
        ];
        assert(JSON.stringify(tiles.map((t) => [t.id, t.label, t.value, t.href, t.curve, t.meter])) === JSON.stringify(want), 'tiles ' + JSON.stringify(tiles));
        assert(tiles[2].sub === '-112 to -108 dBm in 24 h' && tiles[3].sub === 'of 10 % allowed', 'subs ' + JSON.stringify(tiles.map((t) => t.sub)));
        // Since the restart, in the page's local time.
        const since = await page.evaluate((t) => {
          const d = new Date(t * 1000);
          const p2 = (n) => (n < 10 ? '0' : '') + n;
          return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes());
        }, S.restartAt);
        assert(tiles[4].sub === 'No restart since ' + since, 'uptime ' + tiles[4].sub + ', want ' + since);
        // The charts, their table, the status's group and the restart lines
        // are gone from the node page: the view has them (All graphs).
        const gone = ['.nt-svg', '[data-testid="node-telemetry-table"]', '[data-testid="node-telemetry-more"]', '[data-testid="node-telemetry-restart"]',
          '[data-testid="node-telemetry-restarts"]', '[data-testid="node-telemetry-radio-errors"]'].map((x) => pub + ' ' + x).join(', ');
        assert(!(await page.$(gone)), 'a chart, table or restart line on the node page');
        // Theme colours: the meter and the curves' last 24 h in line 1,
        // labels muted, borders the theme's.
        const colors = await tileColors(page, pub);
        const meter = await page.$eval(pub + ' [data-tile="airtime"] .nt-meter i', (i) => getComputedStyle(i).backgroundColor);
        assert(colors.day === colors.line1 && meter === colors.line1 && colors.week === colors.muted && colors.label === colors.muted &&
          colors.value === colors.text && colors.border === colors.borderVar && colors.link === colors.linkVar,
        theme + ' colours ' + JSON.stringify(colors) + ' meter ' + meter);
        await shot(page, 'tiles-' + theme, pub);
        await noSideways(page);
        await tapSized(page, pub);
        assert(!errors.length, 'page errors ' + errors.join('; '));
      } finally { await ctx.close(); }
    });
  }

  await step('the status only: its three tiles, none for the sensors it does not report', async () => {
    const series = statusSeries().series.filter((x) => x.channel === 0);
    const { ctx, page } = await newCtx({ viewport: DESK, signedOut: true, telemetry: { on: true, answered: true, series } });
    try {
      await openNode(page);
      await page.waitForSelector(pub + ' [data-testid="node-telemetry-tile"]', { timeout: 15000 });
      const ids = (await tilesIn(page, pub)).map((t) => t.id);
      assert(JSON.stringify(ids) === '["noise","airtime","uptime"]', 'tiles ' + JSON.stringify(ids));
    } finally { await ctx.close(); }
  });

  await step('a late answer to the Telemetry section does not undo the owner’s change', async () => {
    const { ctx, page, rec, errors } = await newCtx({ viewport: DESK, holdPublic: true });
    try {
      await openNode(page);
      await waitBlock(page);
      // The section's GET (the first, it needs no account) is still out; the
      // owner's block got its own.
      assert(typeof rec.release === 'function' && rec.gets.length === 2, 'gets ' + JSON.stringify(rec.gets));
      await press(page, '[data-testid="node-telemetry-toggle"]', false);
      await waitOn(page, rec);
      assert(await shown(page, pub), 'no Telemetry section once on');
      // Now it answers, with the state from before the change.
      const answered = page.waitForResponse((r) => {
        const u = new URL(r.url());
        return u.pathname === '/api/gateway/telemetry/' + FIX && u.search === '';
      });
      rec.release();
      await answered;
      const hid = await page.waitForFunction((s) => { const e = document.querySelector(s); return !e || e.hidden; }, pub, { timeout: 1500 }).then(() => true, () => false);
      assert(!hid, 'the late answer hid the section');
      const intro = await page.textContent('[data-testid="node-telemetry-public-intro"]');
      assert(intro.startsWith('Asked every hour through '), 'intro ' + intro);
      assert(!errors.length, 'page errors: ' + errors.join('; '));
    } finally { await ctx.close(); }
  });

  await step('?section=node-telemetry: a section that shows late scrolls itself into view', async () => {
    const { ctx, page, rec, errors } = await newCtx({ viewport: { width: 375, height: 560 }, signedOut: true, holdPublic: true,
      telemetry: { on: true, tried: true, answered: true, series: weekSeries() } });
    try {
      await page.goto(BASE + '/#/nodes/' + FIX + '?section=node-telemetry', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#node-remote', { state: 'attached', timeout: 15000 });
      // Past the page's own deep-link scroll (300 ms), which found it hidden.
      await page.waitForTimeout(1500);
      assert(typeof rec.release === 'function' && !(await shown(page, pub)), 'the section showed before its answer');
      rec.release();
      await page.waitForSelector(pub + ' [data-testid="node-telemetry-tile"]', { timeout: 15000 });
      await page.waitForFunction((sel) => {
        const r = document.querySelector(sel).getBoundingClientRect();
        return r.top >= 0 && r.top < window.innerHeight / 2;
      }, pub, { timeout: 5000 });
      assert(!errors.length, 'page errors: ' + errors.join('; '));
    } finally { await ctx.close(); }
  });

  await step('back on the node page after leaving it, the Telemetry section asks again', async () => {
    const { ctx, page, rec } = await newCtx({ viewport: DESK, signedOut: true, telemetry: { on: true, answered: true, series: weekSeries() } });
    try {
      await openNode(page);
      await page.waitForSelector(pub + ' [data-testid="node-telemetry-tile"]', { timeout: 15000 });
      assert(rec.gets.length === 1, 'gets ' + rec.gets.length);
      // New readings while the reader is elsewhere.
      const now = Math.floor(Date.now() / 1000);
      rec.st = Object.assign({}, rec.st, { series: [{ name: 'temperature', channel: 1, points: [[now - 3720, 30.1], [now - 120, 30.5]] }] });
      await page.evaluate(() => { location.hash = '#/packets'; });
      await page.waitForFunction(() => !document.querySelector('#node-telemetry'), null, { timeout: 10000 });
      await page.evaluate((fix) => { location.hash = '#/nodes/' + fix; }, FIX);
      await page.waitForFunction((s) => /30\.5/.test((document.querySelector(s) || {}).textContent || ''), pub, { timeout: 10000 });
      assert(rec.gets.length === 2, 'gets ' + rec.gets.length);
    } finally { await ctx.close(); }
  });

  await step('signed out while it polls: it stops and says so', async () => {
    const { ctx, page, rec } = await newCtx({ viewport: DESK, refuse: null });
    try {
      await page.route((u) => u.pathname === '/api/gateway/telemetry/' + FIX && u.search.startsWith('?request='), (r) => {
        rec.gets.push('?request=401');
        return r.fulfill({ status: 401, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ error: 'not signed in' }) });
      });
      await openNode(page);
      await waitBlock(page);
      await page.click('[data-testid="node-telemetry-toggle"]');
      await page.waitForFunction(() => /signed out/.test(document.querySelector('[data-testid="node-telemetry-status"]').textContent), null, { timeout: 10000 });
      const [text, kind] = await status(page);
      assert(text === 'You are signed out. Sign in again.' && kind === 'error', text + ' ' + kind);
      const polls = rec.gets.filter((s) => s === '?request=401').length;
      await page.waitForTimeout(2500);
      assert(polls === 1 && rec.gets.filter((s) => s === '?request=401').length === 1, 'polled on after a 401: ' + JSON.stringify(rec.gets));
      assert(!(await page.$eval('[data-testid="node-telemetry-toggle"]', (b) => b.disabled)), 'the button is usable again');
    } finally { await ctx.close(); }
  });

  await step('leaving the node page while it polls stops the polling', async () => {
    const { ctx, page, rec } = await newCtx({ viewport: DESK, refuse: null });
    try {
      // The ingestor never gets to it: every poll is pending.
      await page.route((u) => u.pathname === '/api/gateway/telemetry/' + FIX && u.search.startsWith('?request='), (r) => {
        rec.gets.push('?request=pending');
        return r.fulfill({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(Object.assign(state({}), { request: { id: 'x', status: 'pending' } })) });
      });
      await openNode(page);
      await waitBlock(page);
      await page.click('[data-testid="node-telemetry-toggle"]');
      await page.waitForFunction(() => /Turning on/.test(document.querySelector('[data-testid="node-telemetry-status"]').textContent));
      await page.waitForTimeout(1300);
      await page.evaluate(() => { location.hash = '#/packets'; });
      await page.waitForTimeout(200);
      const polls = rec.gets.length;
      await page.waitForTimeout(2500);
      assert(rec.gets.length === polls, 'polled after leaving: ' + polls + ' → ' + rec.gets.length);
    } finally { await ctx.close(); }
  });

  // ── the Scout named on the node page ──────────────
  console.log('-- the Scout named --');
  const SCOUT_LOW = OBS_NEAR.toLowerCase();
  // The observer page's requests for the Scout. GET /api/observers/{id}
  // matches the id exactly on the server, so the mock answers that exact
  // spelling only, from a fixture observer renamed; any other spelling of
  // the same key is 404, as the server's would be. Returns what was asked.
  async function scoutPage(ctx, id, name) {
    const asked = [];
    const prefix = '/api/observers/';
    await ctx.route((u) => u.pathname.toLowerCase().startsWith(prefix + id.toLowerCase()), async (r) => {
      const u = new URL(r.request().url());
      const rest = decodeURIComponent(u.pathname.slice(prefix.length)).split('/');
      asked.push(rest.join('/'));
      const json = (status, body) => r.fulfill({ status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      if (rest[0] !== id) return json(404, { error: 'Observer not found' });
      const sub = rest.slice(1).join('/');
      const real = await r.fetch({ url: BASE + prefix + encodeURIComponent(REAL_OBS.id) + (sub ? '/' + sub : '') + u.search });
      if (sub) return r.fulfill({ response: real });
      return r.fulfill({ response: real, body: JSON.stringify(Object.assign(await real.json(), { id: id, name: name })) });
    });
    return asked;
  }
  const linkColor = (page) => page.evaluate(() => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--link-color)';
    document.body.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    return c;
  });
  const scoutSel = pub + ' [data-testid="node-telemetry-via"]';
  const SCOUT_LAYOUTS = [
    { name: '375x560 light', viewport: { width: 375, height: 560 }, theme: 'light' },
    { name: '375x560 dark', viewport: { width: 375, height: 560 }, theme: 'dark' },
    { name: '1280x800 light', viewport: DESK, theme: 'light' },
    { name: '1280x800 dark', viewport: DESK, theme: 'dark' },
  ];
  for (const L of SCOUT_LAYOUTS) {
    const mobile = L.viewport.width < 600;
    await step(L.name + ': the first line names the Scout, and its link opens the Scout’s page', async () => {
      // The observers row spells the Scout's id in lower case; the key is stored in upper case.
      const { ctx, page, rec, errors } = await newCtx({ viewport: L.viewport, theme: L.theme, signedOut: true,
        telemetry: { on: true, tried: true, answered: true, series: weekSeries(), via: { id: SCOUT_LOW, key: OBS_NEAR, name: 'Hill observer' } } });
      try {
        const asked = await scoutPage(ctx, SCOUT_LOW, 'Hill observer');
        // A cold start: a new browser opens the node page.
        await page.goto(BASE + '/#/nodes/' + FIX, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector(scoutSel, { timeout: 15000 });
        const intro = await page.textContent('[data-testid="node-telemetry-public-intro"]');
        assert(intro === 'Last reading 10m ago · asked every hour through Hill observer, at its owner’s request.', 'intro ' + intro);
        const link = await page.$eval(scoutSel, (a) => ({ tag: a.tagName, href: a.getAttribute('href'), text: a.textContent, kids: a.children.length,
          color: getComputedStyle(a).color }));
        assert(link.tag === 'A' && link.href === '#/observers/' + SCOUT_LOW && link.text === 'Hill observer' && link.kids === 0, 'link ' + JSON.stringify(link));
        const want = await linkColor(page);
        assert(link.color === want, 'the link is ' + link.color + ', not the theme’s link colour ' + want);
        assert(rec.gets.length === 1 && rec.gets[0] === '' && asked.length === 0, 'requests before the tap ' + JSON.stringify([rec.gets, asked]));
        await noSideways(page);
        if (SHOT_DIR) {
          await page.$eval('[data-testid="node-telemetry-public-intro"]', (e) => e.scrollIntoView({ block: 'center' }));
          await page.waitForTimeout(300);
          await page.screenshot({ path: path.join(SHOT_DIR, 'scout-list-' + L.name.replace(/\W+/g, '-') + '.png') });
        }
        // The name moves to the next line whole: one box, whose middle is the
        // link, so a finger there lands on it. Split in two, the box's middle
        // is between the halves, on the sentence; another platform's wider
        // glyphs split "Hill observer" so at 375 px. Here the sentence is
        // narrowed step by step, so the name meets the line's end at some.
        const split = await page.$eval(scoutSel, (a) => {
          const p = a.parentElement, bad = [];
          for (let w = 120; w <= 340; w += 2) {
            p.style.width = w + 'px';
            a.scrollIntoView({ block: 'center' });
            const b = a.getBoundingClientRect(), at = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
            if (a.getClientRects().length !== 1 || !(at === a || a.contains(at))) bad.push(w);
          }
          p.style.width = '';
          return bad;
        });
        assert(!split.length, 'the Scout’s name split under a finger in a sentence ' + split.join(', ') + ' px wide');
        // A finger on the name (an inline link in a sentence, so the line's height, not 44 px).
        if (mobile) await tap(page, scoutSel, { minHeight: 14 });
        else await page.click(scoutSel);
        await page.waitForFunction((id) => location.hash === '#/observers/' + id, SCOUT_LOW, { timeout: 10000 });
        await page.waitForFunction(() => {
          const t = document.getElementById('obsTitle');
          return !!t && t.textContent === 'Hill observer';
        }, null, { timeout: 15000 });
        assert(asked.length > 0 && asked.every((a) => a.split('/')[0] === SCOUT_LOW), 'the observer page asked ' + JSON.stringify(asked));
        const detail = await page.textContent('#obsDetailContent');
        assert(!/Error:|not found/i.test(detail), 'the observer page failed: ' + detail.slice(0, 200));
        assert(!errors.length, 'page errors: ' + errors.join('; '));
      } finally { await ctx.close(); }
    });
  }

  await step('the Scout with no observers row is its label without a link, by its key with no name; no Scout is named without via', async () => {
    const cases = [
      [{ on: true, answered: true, series: weekSeries(), via: { id: '', key: OBS_NEAR, name: 'Hill observer' } },
        'Last reading 10m ago · asked every hour through Hill observer, at its owner’s request.', 'Hill observer'],
      [{ on: true, answered: true, series: weekSeries(), via: { id: '', key: OBS_NEAR, name: '' } },
        'Last reading 10m ago · asked every hour through ' + OBS_NEAR.slice(0, 8) + ', at its owner’s request.', OBS_NEAR.slice(0, 8)],
      // An answer without via while on: no observer at all, and no "through an observer".
      [{ on: true, answered: true, series: weekSeries(), via: null }, 'Last reading 10m ago · asked every hour, at its owner’s request.', null],
      // Opted out, its readings kept: via null, no observer named.
      [{ on: false, series: weekSeries() }, 'MeshView no longer asks this repeater for its readings, at its owner’s request. These are the readings of the last 7 days.', null],
    ];
    for (const [t, text, label] of cases) {
      const { ctx, page, errors } = await newCtx({ viewport: DESK, signedOut: true, telemetry: t });
      try {
        await page.goto(BASE + '/#/nodes/' + FIX, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector(pub + ' [data-testid="node-telemetry-tile"]', { timeout: 15000 });
        const intro = await page.textContent('[data-testid="node-telemetry-public-intro"]');
        assert(intro === text, 'intro ' + intro);
        const who = await page.$$eval(pub + ' [data-testid="node-telemetry-via"]', (els) => els.map((e) => [e.tagName, e.hasAttribute('href'), e.textContent]));
        assert(JSON.stringify(who) === JSON.stringify(label ? [['SPAN', false, label]] : []), 'the Scout ' + JSON.stringify(who));
        assert(!(await page.$('[data-testid="node-telemetry-public-intro"] a')), 'a link in the first line');
        assert(!errors.length, 'page errors: ' + errors.join('; '));
      } finally { await ctx.close(); }
    }
  });

  // ── 11. The node page's tiles ──────────
  // With the view's mocks: today's answer has the 17 readings and the
  // uptime, so all five tiles show; the view's period answer is there for
  // a tile's link.
  const tileCtx = viewMock.contextMaker(browser, FIX, REAL_OBS);
  const FIVE = ['battery', 'temperature', 'noise', 'airtime', 'uptime'];
  const TOPIC_OF = { battery: 'power', temperature: 'power', noise: 'radio', airtime: 'load', uptime: 'load' };
  // A cold start on the node page, until its tiles are drawn and a moment
  // for any request that should not come.
  async function openTiles(page) {
    await page.goto(BASE + '/#/nodes/' + FIX, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(pub + ' [data-testid="node-telemetry-tile"]', { timeout: 15000 });
    await page.waitForTimeout(500);
  }
  // Every API request the page made about telemetry (page.on('request'))
  // from the from-th on, as path and query: the scripts are not requests
  // for readings.
  const telemetryAsked = (rec, from) => rec.requests.slice(from || 0).map((u) => new URL(u))
    .filter((u) => u.pathname.startsWith('/api/') && /telemetry/i.test(u.pathname + u.search)).map((u) => u.pathname + u.search);
  const viewSettled = async (page) => {
    await page.waitForFunction(() => window.__ntv && window.__ntv.drawn >= 1, null, { timeout: 20000 });
    await page.waitForTimeout(400);
  };
  for (const L of SCOUT_LAYOUTS) {
    const mobile = L.viewport.width < 600;
    await step(L.name + ': five tiles from the answer the section has, no request of their own, and a tile opens its topic', async () => {
      const { ctx, page, rec, errors } = await tileCtx({ viewport: L.viewport, theme: L.theme });
      try {
        await openTiles(page);
        const tiles = await tilesIn(page, pub);
        assert(JSON.stringify(tiles.map((t) => t.id)) === JSON.stringify(FIVE), 'tiles ' + JSON.stringify(tiles.map((t) => t.id)));
        assert(tiles.every((t) => t.href === '#/nodes/' + FIX + '/telemetry?topic=' + TOPIC_OF[t.id]), 'links ' + JSON.stringify(tiles.map((t) => t.href)));
        assert(JSON.stringify(tiles.map((t) => [t.curve, t.meter != null])) === JSON.stringify([[true, false], [true, false], [true, false], [false, true], [false, false]]),
          'curves and meter ' + JSON.stringify(tiles));
        assert(/^[\d.]+ to [\d.]+ V in 24 h$/.test(tiles[0].sub) && /^-[\d.]+ to -[\d.]+ dBm in 24 h$/.test(tiles[2].sub) && tiles[3].sub === 'of 10 % allowed' &&
          /^No restart since \d{4}-\d\d-\d\d \d\d:\d\d$/.test(tiles[4].sub), 'subs ' + JSON.stringify(tiles.map((t) => t.sub)));
        // No request of their own: the section's one GET is all that was
        // asked about telemetry when the node opened.
        assert(JSON.stringify(telemetryAsked(rec)) === JSON.stringify(['/api/gateway/telemetry/' + FIX]), 'asked ' + JSON.stringify(telemetryAsked(rec)));
        const colors = await tileColors(page, pub);
        assert(colors.day === colors.line1 && colors.week === colors.muted && colors.label === colors.muted && colors.value === colors.text &&
          colors.border === colors.borderVar && colors.link === colors.linkVar, L.name + ' colours ' + JSON.stringify(colors));
        await notCut(page, pub);
        await noSideways(page);
        await tapSized(page, pub);
        await shot(page, 'm4-tiles-' + L.name.replace(/\W+/g, '-'), pub);
        // A finger on the Noise floor tile: the view, at the Radio environment.
        const tile = pub + ' [data-testid="node-telemetry-tile"][data-tile="noise"]';
        if (mobile) await tapWhenSettled(page, tile);
        else await page.click(tile);
        await page.waitForFunction((fix) => location.hash === '#/nodes/' + fix + '/telemetry?topic=radio', FIX, { timeout: 10000 });
        await viewSettled(page);
        const top = await page.$eval('[data-topic="radio"]', (e) => e.getBoundingClientRect().top);
        assert(top >= 0 && top <= 140, 'radio at ' + top);
        const msg = await page.$eval('[data-testid="node-telemetry-view-msg"]', (m) => (m.hidden ? '' : m.textContent)).catch(() => '');
        assert(!msg, 'the view says ' + msg);
        assert(!errors.length, 'page errors: ' + errors.join('; '));
      } finally { await ctx.close(); }
    });
  }

  for (const L of [SCOUT_LAYOUTS[0], SCOUT_LAYOUTS[3]]) {
    const mobile = L.viewport.width < 600;
    await step(L.name + ': all five tiles with graphs hidden in Customize; a tile whose topic is hidden opens the view at its top', async () => {
      const { ctx, page, rec, errors } = await tileCtx({ viewport: L.viewport, theme: L.theme });
      try {
        // A viewer who hid the Power topic's two graphs and three others.
        await ctx.addInitScript(() => {
          if (sessionStorage.getItem('e2e-hidden')) return;
          sessionStorage.setItem('e2e-hidden', '1');
          localStorage.setItem('cs-theme-overrides', JSON.stringify({ nodeTelemetry: { hiddenGraphs: ['battery', 'temperature', 'airtime', 'queue', 'noise'] } }));
        });
        await openTiles(page);
        const ids = (await tilesIn(page, pub)).map((t) => t.id);
        assert(JSON.stringify(ids) === JSON.stringify(FIVE), 'tiles ' + JSON.stringify(ids));
        const hidden = await page.evaluate(() => window._customizerV2.nodeTelemetrySettings().hiddenGraphs);
        assert(JSON.stringify(hidden) === '["battery","temperature","airtime","queue","noise"]', 'the setting ' + JSON.stringify(hidden));
        assert(JSON.stringify(telemetryAsked(rec)) === JSON.stringify(['/api/gateway/telemetry/' + FIX]), 'asked ' + JSON.stringify(telemetryAsked(rec)));
        const before = rec.requests.length;
        // The Battery tile still links to its topic, hidden or not.
        const tile = pub + ' [data-testid="node-telemetry-tile"][data-tile="battery"]';
        assert(await page.getAttribute(tile, 'href') === '#/nodes/' + FIX + '/telemetry?topic=power', 'battery link');
        if (mobile) await tapWhenSettled(page, tile);
        else await page.click(tile);
        await page.waitForFunction((fix) => location.hash === '#/nodes/' + fix + '/telemetry?topic=power', FIX, { timeout: 10000 });
        await viewSettled(page);
        const at = await page.evaluate(() => ({ y: scrollY, power: (document.querySelector('[data-topic="power"]') || {}).hidden }));
        assert(at.y === 0 && at.power === true, 'the view ' + JSON.stringify(at));
        const msg = await page.$eval('[data-testid="node-telemetry-view-msg"]', (m) => (m.hidden ? '' : m.textContent)).catch(() => '');
        assert(!msg, 'the view says ' + msg);
        // The view's own two (today's answer and its range), nothing for the hidden topic.
        const asked = telemetryAsked(rec, before).sort();
        assert(JSON.stringify(asked) === JSON.stringify(['/api/gateway/telemetry/' + FIX, '/api/gateway/telemetry/' + FIX + '/series?range=7d']), 'the view asked ' + JSON.stringify(asked));
        assert(!errors.length, 'page errors: ' + errors.join('; '));
      } finally { await ctx.close(); }
    });
  }

  // ── 12. The route picker ─────────────────────────────────
  const route = '[data-testid="node-telemetry-route"]';
  const routeDetail = '[data-testid="node-telemetry-route-detail"]';
  const optionsOf = (page) => page.$$eval(route + ' option', (os) => os.map((x) => [x.value, x.textContent, x.selected]));
  const HOP_KEY = OBS_NEAR + '|' + MID_HOP.prefix;
  const ROUTE_LAYOUTS = [
    { name: '375x560 light', viewport: { width: 375, height: 560 }, theme: 'light' },
    { name: '375x560 dark', viewport: { width: 375, height: 560 }, theme: 'dark' },
    { name: '1280x800', viewport: DESK, theme: 'light' },
  ];
  for (const L of ROUTE_LAYOUTS) {
    const mobile = L.viewport.width < 600;
    await step(L.name + ': a route through a repeater in between, named once on, and its link opens its page', async () => {
      const { ctx, page, rec, errors } = await newCtx({ viewport: L.viewport, theme: L.theme, routes: routesOf(), hops: { [MID_HOP.prefix]: MID_HOP } });
      try {
        await openNode(page);
        await waitBlock(page);
        await page.waitForSelector(route, { timeout: 10000 });
        assert(JSON.stringify(rec.routeGets.slice().sort()) === JSON.stringify(['/api/gateway/routes/' + FIX, '/api/gateway/routes/' + FIX + '?for=telemetry']),
          'routes asked (once by Remote access, once in the telemetry mode) ' + JSON.stringify(rec.routeGets));
        const opts = await optionsOf(page);
        assert(JSON.stringify(opts) === JSON.stringify([
          [OBS_NEAR + '|', 'Hill observer (CPH) · directly', true],
          [HOP_KEY, 'Hill observer (CPH) · via ' + MID_NAME + ' (' + MID_HOP.prefix + ')', false],
          [OBS_ODD + '|e5e5', ODD_NAME + ' · via e5e5', false],
          ['own', 'Own route…', false],
        ]), 'options ' + JSON.stringify(opts));
        assert(await page.textContent(routeDetail) === 'Hill observer (CPH) hears this repeater directly at SNR 7.5 dB.', 'detail ' + await page.textContent(routeDetail));
        assert((await page.textContent(block)).includes('through the route picked below'), 'intro does not name the route picker');
        // The consent note stays just above Turn on, under the picker.
        const order = await page.$$eval(block + ' [data-testid]', (els) => els.map((e) => e.getAttribute('data-testid')));
        const at = (id) => order.indexOf(id);
        assert(at('node-telemetry-route') < at('node-telemetry-public-note') && at('node-telemetry-public-note') < at('node-telemetry-toggle'), 'order ' + order.join(','));
        await page.selectOption(route, HOP_KEY);
        const detail = await page.textContent(routeDetail);
        assert(detail === 'Hill observer (CPH) hears ' + MID_NAME + ' at SNR 9.3 dB. A neighbour list has ' + MID_NAME + ' and this repeater hearing each other at SNR 11.5 dB, 3h ago.',
          'hop detail ' + detail);
        await bigEnough(page);
        await noSideways(page);
        await shot(page, 'telemetry-route-' + L.name.replace(/\W+/g, '-'));
        if (mobile) await noteBeforeTap(page);
        await press(page, '[data-testid="node-telemetry-toggle"]', mobile);
        await waitOn(page, rec);
        const b = rec.posts[0];
        assert(rec.posts.length === 1 && b.target === FIX && b.on === true && b.observer === OBS_NEAR && b.hop === MID_HOP.prefix && b.autoSwitch === false && Object.keys(b).length === 5,
          'body ' + JSON.stringify(rec.posts));
        const st = await page.textContent('[data-testid="node-telemetry-state"]');
        // The observer as the remote card names it, with its IATA.
        assert(st.startsWith('On, every hour, through Hill observer (CPH) via ' + MID_NAME + '.'), 'state ' + st);
        assert(!(await page.$(route)), 'the picker shows while on');
        const intro = await page.textContent('[data-testid="node-telemetry-public-intro"]');
        assert(intro === 'Asked every hour through Hill observer via ' + MID_NAME + ', at its owner’s request.', 'section ' + intro);
        const hopLink = pub + ' [data-testid="node-telemetry-hop"]';
        assert(await page.getAttribute(hopLink, 'href') === '#/nodes/' + MID, 'hop link ' + await page.getAttribute(hopLink, 'href'));
        await shot(page, 'telemetry-route-on-' + L.name.replace(/\W+/g, '-'), pub);
        await press(page, '[data-testid="node-telemetry-toggle"]', mobile);
        await page.waitForFunction(() => document.querySelector('[data-testid="node-telemetry-status"]').textContent === 'Off.', null, { timeout: 10000 });
        const off = rec.posts[1];
        assert(off.on === false && Object.keys(off).length === 2, 'off body ' + JSON.stringify(off));
        // Back off: the picker again, the route picked still picked, with no new routes call.
        const again = await optionsOf(page);
        assert(again.filter((o) => o[2]).map((o) => o[0]).join() === HOP_KEY && rec.routeGets.length === 2, 'after off ' + JSON.stringify(again) + ' ' + rec.routeGets.length);
        // On again through it, then the hop's link opens its node page.
        await press(page, '[data-testid="node-telemetry-toggle"]', mobile);
        await waitOn(page, rec);
        assert(rec.posts[2].hop === MID_HOP.prefix, 'on again ' + JSON.stringify(rec.posts[2]));
        // One box, on one line or moved whole to the next (inline-block), tapped as the Scout's link is.
        const hb = await page.$eval(hopLink, (a) => [getComputedStyle(a).display, a.getClientRects().length]);
        assert(hb[0] === 'inline-block' && hb[1] === 1, 'the hop link ' + JSON.stringify(hb));
        if (mobile) await tap(page, hopLink, { minHeight: 14 });
        else await page.click(hopLink);
        await page.waitForFunction((mid) => location.hash === '#/nodes/' + mid, MID, { timeout: 10000 });
        assert(!errors.length, 'page errors: ' + errors.join('; '));
      } finally { await ctx.close(); }
    });
  }

  await step('the default route is the direct one through the observer picked above, and what it shows is what goes', async () => {
    const [odd, near, mid] = [routesOf()[2], routesOf()[0], routesOf()[1]];
    const oddDirect = Object.assign({}, odd, { hops: [] });
    const { ctx, page, rec } = await newCtx({ viewport: DESK, routes: [oddDirect, near, mid] });
    try {
      await openNode(page);
      await waitBlock(page);
      await page.waitForSelector(route, { timeout: 10000 });
      assert(await page.$eval('[data-testid="node-remote-observer"]', (x) => x.value) === OBS_NEAR, 'the remote card does not pick Hill observer');
      const sel = (await optionsOf(page)).filter((o) => o[2]).map((o) => o[0]);
      assert(sel.join() === OBS_NEAR + '|', 'picked by default ' + JSON.stringify(sel));
      // The observer above changes; the route shown does not, and it is the one that goes.
      await page.selectOption('[data-testid="node-remote-observer"]', OBS_ODD);
      await page.click('[data-testid="node-telemetry-toggle"]');
      await waitOn(page, rec);
      const b = rec.posts[0];
      assert(b.observer === OBS_NEAR && !('hop' in b) && b.autoSwitch === false && Object.keys(b).length === 4, 'body ' + JSON.stringify(b));
    } finally { await ctx.close(); }
  });

  await step('no route at all: Turn on is off, and says why', async () => {
    const { ctx, page, rec } = await newCtx({ viewport: DESK, routes: [] });
    try {
      await openNode(page);
      await waitBlock(page);
      await page.waitForSelector('[data-testid="node-telemetry-no-observer"]', { timeout: 10000 });
      const why = await page.textContent('[data-testid="node-telemetry-no-observer"]');
      assert(why === 'No observer that offers remote access has heard this repeater, or a repeater next to it, lately, so it cannot be turned on now.', 'why ' + why);
      const intro = await page.textContent('[data-testid="node-telemetry"] .nr-hint');
      assert(intro.includes('through an observer that hears it, or a repeater next to it,'), 'intro ' + intro);
      assert(await page.$eval('[data-testid="node-telemetry-toggle"]', (x) => x.disabled), 'Turn on offered');
      // Only the own route can be picked, and it is not opened by itself.
      const opts = await optionsOf(page);
      assert(JSON.stringify(opts) === JSON.stringify([['', 'No route offered', true], ['own', 'Own route…', false]]), 'options ' + JSON.stringify(opts));
      assert(!(await page.$('[data-testid="own-route"]')) && !rec.hopsGets.length, 'the own-route picker opened by itself');
      // Nothing to turn on, so no automatic switch to choose.
      assert(!(await page.$('[data-testid="node-telemetry-auto"]')), 'the switch with no route');
      assert(!rec.posts.length, 'posted');
    } finally { await ctx.close(); }
  });

  await step('a route no longer offered (hop_invalid) says why, and it stays off', async () => {
    const { ctx, page, rec } = await newCtx({ viewport: DESK, routes: routesOf(), post: { status: 422, body: { error: 'route not offered', reason: 'hop_invalid' } } });
    try {
      await openNode(page);
      await waitBlock(page);
      await page.waitForSelector(route, { timeout: 10000 });
      await page.selectOption(route, HOP_KEY);
      await page.click('[data-testid="node-telemetry-toggle"]');
      await page.waitForFunction(() => document.querySelector('[data-testid="node-telemetry-status"]').getAttribute('data-kind') === 'error', null, { timeout: 10000 });
      const [text] = await status(page);
      assert(text === 'That route through a repeater in between is not offered for this repeater now. Pick another, or reload the page.', 'status ' + text);
      assert(rec.posts.length === 1 && rec.posts[0].hop === MID_HOP.prefix, 'posts ' + JSON.stringify(rec.posts));
      assert(await page.textContent('[data-testid="node-telemetry-toggle"]') === 'Turn on', 'not off');
      assert((await optionsOf(page)).filter((o) => o[2]).map((o) => o[0]).join() === HOP_KEY, 'the route picked was lost');
    } finally { await ctx.close(); }
  });

  await step('the routes call fails: it turns on through the observer picked above', async () => {
    const { ctx, page, rec } = await newCtx({ viewport: DESK, routes: { status: 500 } });
    try {
      await openNode(page);
      await waitBlock(page);
      assert(rec.routeGets.length === 2 && !(await page.$(route)), 'picker ' + rec.routeGets.length);
      assert((await page.textContent(block)).includes('through the observer picked above'), 'intro');
      await page.click('[data-testid="node-telemetry-toggle"]');
      await waitOn(page, rec);
      const b = rec.posts[0];
      assert(Object.keys(b).length === 4 && b.observer && !('hop' in b) && b.autoSwitch === false, 'body ' + JSON.stringify(b));
    } finally { await ctx.close(); }
  });

  await step('a closed account asks no routes', async () => {
    const { ctx, page, rec } = await newCtx({ viewport: DESK, gatewayClosed: true, routes: routesOf(),
      telemetry: { on: true, tried: true, answered: true, series: weekSeries() } });
    try {
      await openNode(page);
      await page.waitForSelector('[data-testid="node-telemetry-paused"]', { timeout: 15000 });
      await page.waitForTimeout(500);
      assert(!rec.routeGets.length && !(await page.$(route)), 'routes asked ' + JSON.stringify(rec.routeGets));
    } finally { await ctx.close(); }
  });

  // ── 13. The automatic switch of route ──────────────────
  const auto = '[data-testid="node-telemetry-auto"]';
  const autoLabel = block + ' label.nt-auto';
  const switched = '[data-testid="node-telemetry-switched"]';
  const goBack = '[data-testid="node-telemetry-go-back"]';
  const statusIs = (page, text) => page.waitForFunction((t) => document.querySelector('[data-testid="node-telemetry-status"]').textContent === t, text, { timeout: 10000 });
  for (const L of [ROUTE_LAYOUTS[0], ROUTE_LAYOUTS[2]]) {
    const mobile = L.viewport.width < 600;
    const hit = (page, sel) => (mobile ? tap(page, sel) : page.click(sel));
    await step(L.name + ': the automatic switch goes with Turn on, and changes alone while on', async () => {
      const { ctx, page, rec, errors } = await newCtx({ viewport: L.viewport, theme: L.theme, routes: routesOf(), hops: { [MID_HOP.prefix]: MID_HOP } });
      try {
        await openNode(page);
        await waitBlock(page);
        await page.waitForSelector(auto, { timeout: 10000 });
        assert(!(await page.$eval(auto, (x) => x.checked)), 'on by default');
        // Under the picker, above the consent note.
        const order = await page.$$eval(block + ' [data-testid]', (els) => els.map((e) => e.getAttribute('data-testid')));
        const at = (id) => order.indexOf(id);
        assert(at('node-telemetry-route') < at('node-telemetry-auto') && at('node-telemetry-auto') < at('node-telemetry-public-note'), 'order ' + order.join(','));
        await bigEnough(page);
        await noSideways(page);
        // The checkbox sits level with the first line, also when the text wraps.
        const off = await page.$eval(autoLabel, (l) => Math.abs(l.querySelector('input').getBoundingClientRect().top - l.querySelector('span').getBoundingClientRect().top));
        assert(off <= 2, 'the checkbox is ' + off + 'px off the first line');
        await hit(page, autoLabel);
        assert(await page.$eval(auto, (x) => x.checked), 'the label does not tick it');
        await shot(page, 'telemetry-auto-off-' + L.name.replace(/\W+/g, '-'));
        await press(page, '[data-testid="node-telemetry-toggle"]', mobile);
        await waitOn(page, rec);
        const b = rec.posts[0];
        assert(b.target === FIX && b.on === true && b.observer === OBS_NEAR && b.autoSwitch === true && Object.keys(b).length === 4, 'body ' + JSON.stringify(b));
        assert(await page.$eval(auto, (x) => x.checked), 'not ticked while on');
        // While on it changes alone: no route, no new routes call.
        await hit(page, autoLabel);
        await statusIs(page, 'It keeps this route now.');
        assert(JSON.stringify(rec.posts[1]) === JSON.stringify({ target: FIX, autoSwitch: false }), 'off alone ' + JSON.stringify(rec.posts[1]));
        assert(!(await page.$eval(auto, (x) => x.checked)), 'still ticked');
        await hit(page, autoLabel);
        await statusIs(page, 'It switches route by itself now.');
        assert(JSON.stringify(rec.posts[2]) === JSON.stringify({ target: FIX, autoSwitch: true }), 'on alone ' + JSON.stringify(rec.posts[2]));
        assert(await page.$eval(auto, (x) => x.checked) && rec.routeGets.length === 2, 'after ' + rec.routeGets.length);
        await bigEnough(page);
        await shot(page, 'telemetry-auto-on-' + L.name.replace(/\W+/g, '-'));
        assert(!errors.length, 'page errors: ' + errors.join('; '));
      } finally { await ctx.close(); }
    });

    await step(L.name + ': after an automatic switch, from which route and when, and Go back', async () => {
      const from = { id: OBS_NEAR, key: OBS_NEAR, name: 'Hill observer', hops: [MID_HOP] };
      const { ctx, page, rec, errors } = await newCtx({ viewport: L.viewport, theme: L.theme, routes: routesOf(), hops: { [MID_HOP.prefix]: MID_HOP },
        telemetry: { on: true, observer: OBS_NEAR, tried: true, autoSwitch: true, switchedAt: Math.floor(Date.now() / 1000) - 3600, switchedFrom: from } });
      try {
        await openNode(page);
        await waitBlock(page);
        await page.waitForSelector(switched, { timeout: 10000 });
        const text = await page.textContent(switched);
        assert(text === 'MeshView switched to this route by itself 1h ago, from Hill observer (CPH) via ' + MID_NAME + ', which had stopped answering.', 'note ' + text);
        assert(await page.$eval(auto, (x) => x.checked), 'the switch shows off');
        await bigEnough(page);
        await noSideways(page);
        await shot(page, 'telemetry-switched-' + L.name.replace(/\W+/g, '-'));
        await press(page, goBack, mobile);
        await waitOn(page, rec);
        const b = rec.posts[0];
        assert(JSON.stringify(b) === JSON.stringify({ target: FIX, on: true, observer: OBS_NEAR, autoSwitch: true, hop: MID_HOP.prefix }), 'body ' + JSON.stringify(b));
        assert(!(await page.$(switched)) && !(await page.$(goBack)), 'the note stays after picking the route');
        const st = await page.textContent('[data-testid="node-telemetry-state"]');
        assert(st.startsWith('On, every hour, through Hill observer (CPH) via ' + MID_NAME + '.'), 'state ' + st);
        assert(!errors.length, 'page errors: ' + errors.join('; '));
      } finally { await ctx.close(); }
    });
  }

  // ── 13b. A chain (the API's hops list) ─────────────────
  // Switched from an own route through two hops: the note says it was the
  // owner's own and names both hops in order; Go back posts
  // the chain as an own route, and the lines name each hop, a link to its
  // node page or its prefix as text, an arrow between.
  for (const L of ROUTE_LAYOUTS) {
    const mobile = L.viewport.width < 600;
    await step(L.name + ': a switch from the own chain of two says so, names both hops in order, and Go back posts it as own', async () => {
      const ODD_HOP = { prefix: 'e5e5', pubkey: '', name: '' };
      const from = { id: OBS_NEAR, key: OBS_NEAR, name: 'Hill observer', hops: [MID_HOP, ODD_HOP], own: true };
      const { ctx, page, rec, errors } = await newCtx({ viewport: L.viewport, theme: L.theme, routes: routesOf(), hops: { [MID_HOP.prefix]: MID_HOP },
        telemetry: { on: true, observer: OBS_NEAR, tried: true, autoSwitch: true, switchedAt: Math.floor(Date.now() / 1000) - 3600, switchedFrom: from } });
      try {
        await openNode(page);
        await waitBlock(page);
        await page.waitForSelector(switched, { timeout: 10000 });
        const text = await page.textContent(switched);
        assert(text === 'MeshView switched to this route by itself 1h ago, from your own route (Hill observer (CPH) via ' + MID_NAME + ' → e5e5), which had stopped answering.', 'note ' + text);
        await press(page, goBack, mobile);
        await waitOn(page, rec);
        const b = rec.posts[0];
        assert(JSON.stringify(b) === JSON.stringify({ target: FIX, on: true, observer: OBS_NEAR, autoSwitch: true, hop: MID_HOP.prefix + 'e5e5', own: true }), 'body ' + JSON.stringify(b));
        const st = await page.textContent('[data-testid="node-telemetry-state"]');
        assert(st.startsWith('On, every hour, through Hill observer (CPH) via ' + MID_NAME + ' → e5e5.'), 'state ' + st);
        const intro = await page.textContent('[data-testid="node-telemetry-public-intro"]');
        assert(intro === 'Asked every hour through Hill observer via ' + MID_NAME + ' → e5e5, at its owner’s request.', 'intro ' + intro);
        const hopLink = pub + ' [data-testid="node-telemetry-hop"]';
        const hops = await page.$$eval(hopLink, (els) => els.map((e) => [e.tagName, e.getAttribute('href'), e.textContent, getComputedStyle(e).display, e.getClientRects().length]));
        assert(JSON.stringify(hops) === JSON.stringify([['A', '#/nodes/' + MID, MID_NAME, 'inline-block', 1], ['SPAN', null, 'e5e5', 'inline-block', 1]]),
          'the hops ' + JSON.stringify(hops));
        await bigEnough(page);
        await noSideways(page);
        await shot(page, 'telemetry-chain-' + L.name.replace(/\W+/g, '-'), pub);
        if (mobile) await tap(page, hopLink, { minHeight: 14 });
        else await page.click(hopLink);
        await page.waitForFunction((mid) => location.hash === '#/nodes/' + mid, MID, { timeout: 10000 });
        assert(!errors.length, 'page errors: ' + errors.join('; '));
      } finally { await ctx.close(); }
    });
  }

  // ── 13c. An own route ────────────────────────────────
  // "Own route…" opens the picker on one hops call: the observer's own
  // hearing first, a search by name and by a typed prefix, a mark on a
  // link without evidence, a hop taken away again; Turn on posts the chain
  // with own. A prefix the answer does not have (unknown or hidden alike)
  // says MeshView cannot send through it, with no name.
  const FAR = { prefix: 'e5e5', pubkey: 'e5e5' + '0'.repeat(60), name: 'Far one' };
  function ownHopsOf() {
    const fill = [];
    for (let i = 0; i < 14; i++) {
      const prefix = 'a0' + (16 + i).toString(16);
      fill.push({ prefix: prefix, pubkey: prefix + '0'.repeat(60), name: 'Filler ' + String(i).padStart(2, '0'), lat: null, lon: null, hearsTarget: null });
    }
    return {
      target: FIX, maxHops: 2, needsEvidence: false,
      observers: [
        { observer: OBS_NEAR, observerName: 'Hill observer', iata: 'CPH', leftMs: 30000, cli: false, heardTarget: true, snr: 7.5,
          hears: [{ prefix: MID_HOP.prefix, snr: 8.5 }] },
        { observer: OBS_ODD, observerName: ODD_NAME, iata: '', leftMs: 36000, cli: false, heardTarget: false, snr: null, hears: [] },
      ],
      repeaters: [{ prefix: MID_HOP.prefix, pubkey: MID, name: MID_NAME, lat: null, lon: null, hearsTarget: null },
        Object.assign({ lat: null, lon: null, hearsTarget: { evidence: 'neighbour_list', snr: 6, evidenceAt: null } }, FAR)].concat(fill),
      links: [{ a: MID_HOP.prefix, b: FAR.prefix, evidence: 'neighbour_graph', snr: 4, evidenceAt: null }],
    };
  }
  const own = '[data-testid="own-route"]';
  const ownSearch = '[data-testid="own-route-search"]';
  const choiceOf = (prefix) => '[data-testid="own-route-choice"][data-prefix="' + prefix + '"]';
  const stepsOf = (page) => page.$$eval('[data-testid="own-route-steps"] li', (els) => els.map((e) => e.textContent));
  const choicesOf = (page) => page.$$eval('[data-testid="own-route-choice"]', (els) => els.map((e) => e.getAttribute('data-prefix')));
  for (const L of ROUTE_LAYOUTS) {
    const mobile = L.viewport.width < 600;
    await step(L.name + ': an own route through two repeaters, by the list, the search and a typed prefix; Turn on posts it with own', async () => {
      const { ctx, page, rec, errors } = await newCtx({ viewport: L.viewport, theme: L.theme, routes: routesOf(), ownHops: ownHopsOf(),
        hops: { [MID_HOP.prefix]: MID_HOP, [FAR.prefix]: FAR } });
      try {
        await openNode(page);
        await waitBlock(page);
        await page.waitForSelector(route, { timeout: 10000 });
        assert(!rec.hopsGets.length, 'the hops call before "Own route…" was picked');
        await page.selectOption(route, 'own');
        await page.waitForSelector(ownSearch, { timeout: 10000 });
        assert(JSON.stringify(rec.hopsGets) === JSON.stringify(['/api/gateway/hops/' + FIX]), 'hops asked ' + JSON.stringify(rec.hopsGets));
        assert(await page.textContent(routeDetail) === 'Pick the observer and the repeaters in between below, in order from the observer. MeshView asks along that route until you change it.',
          'detail ' + await page.textContent(routeDetail));
        let steps = await stepsOf(page);
        assert(JSON.stringify(steps) === JSON.stringify(['Hill observer (CPH)', 'This repeaterheard directly by Hill observer (CPH), SNR 7.5 dB']), 'steps ' + JSON.stringify(steps));
        // The observer's own hearing first, then the rest by name, 12 at a time.
        const first = await choicesOf(page);
        assert(first.length === 12 && first[0] === MID_HOP.prefix && first[1] === FAR.prefix, 'choices ' + JSON.stringify(first));
        assert(await page.textContent('[data-testid="own-route-more"]') === '4 more. Type a name or prefix to narrow the list.', 'more');
        // Through the one the observer heard: the last link has no evidence, so a mark.
        await press(page, choiceOf(MID_HOP.prefix), mobile);
        await page.waitForSelector('[data-testid="own-route-unproven"]', { timeout: 10000 });
        steps = await stepsOf(page);
        assert(JSON.stringify(steps) === JSON.stringify(['Hill observer (CPH)', MID_NAME + ' (' + MID_HOP.prefix + ')heard directly by Hill observer (CPH), SNR 8.5 dB',
          'This repeaterno evidence they hear each other']), 'steps ' + JSON.stringify(steps));
        assert(await page.textContent('[data-testid="own-route-state"]') === 'MeshView has no evidence for one link of this route. It can still send along it, but the packets may not get through.', 'state line');
        // A typed prefix the answer does not have: no name, no choice.
        await page.fill(ownSearch, 'ABCD');
        await page.waitForFunction(() => document.querySelector('[data-testid="own-route-typed"]').textContent !== '', null, { timeout: 10000 });
        assert(await page.textContent('[data-testid="own-route-typed"]') === 'MeshView cannot send through a repeater with the prefix abcd.', 'typed');
        assert(!(await choicesOf(page)).length, 'a choice for an unknown prefix');
        // By name, then taken: the route is full at maxHops 2, every link proven.
        await page.fill(ownSearch, 'far');
        await page.waitForSelector(choiceOf(FAR.prefix), { timeout: 10000 });
        assert(JSON.stringify(await choicesOf(page)) === JSON.stringify([FAR.prefix]), 'by name');
        assert((await page.textContent(choiceOf(FAR.prefix))) === 'Far one (e5e5)in the neighbour graph, SNR 4.0 dB · hears this repeater', 'the choice');
        await press(page, choiceOf(FAR.prefix), mobile);
        await page.waitForSelector('[data-testid="own-route-full"]', { timeout: 10000 });
        assert(!(await page.$('[data-testid="own-route-unproven"]')), 'a mark on a proven route');
        // Taken away, then back by its typed prefix.
        await press(page, '[data-testid="own-route-remove"]', mobile);
        await page.waitForSelector(ownSearch, { timeout: 10000 });
        await page.fill(ownSearch, 'e5e5');
        await page.waitForSelector(choiceOf(FAR.prefix), { timeout: 10000 });
        await bigEnough(page);
        await noSideways(page);
        await shot(page, 'telemetry-own-route-' + L.name.replace(/\W+/g, '-'), own);
        await press(page, choiceOf(FAR.prefix), mobile);
        await page.waitForSelector('[data-testid="own-route-full"]', { timeout: 10000 });
        steps = await stepsOf(page);
        assert(steps.length === 4 && steps[2] === 'Far one (e5e5)in the neighbour graph, SNR 4.0 dB' && steps[3] === 'This repeaterin a neighbour list, SNR 6.0 dB', 'steps ' + JSON.stringify(steps));
        await press(page, '[data-testid="node-telemetry-toggle"]', mobile);
        await waitOn(page, rec);
        const b = rec.posts[0];
        assert(JSON.stringify(b) === JSON.stringify({ target: FIX, on: true, observer: OBS_NEAR, hop: MID_HOP.prefix + FAR.prefix, own: true, autoSwitch: false }),
          'body ' + JSON.stringify(b));
        const st = await page.textContent('[data-testid="node-telemetry-state"]');
        assert(st.startsWith('On, every hour, through Hill observer (CPH) via ' + MID_NAME + ' → Far one.'), 'state ' + st);
        assert(rec.hopsGets.length === 1, 'hops asked again ' + rec.hopsGets.length);
        assert(!errors.length, 'page errors: ' + errors.join('; '));
      } finally { await ctx.close(); }
    });
  }

  // ── 13d. The map in the own route's picker ───────────
  // The same answer with positions: the repeater the observer heard and
  // Far one close to the node, the fillers out of the first view. A tap on
  // a marker beside its middle picks it, as its button would; the marker
  // takes a tap 20 px from its middle (a 44 px tap area); Turn on posts
  // the chain with own. The map asks nothing of the server.
  const FIX_AT = (() => {
    const la = Number(fixture.lat), lo = Number(fixture.lon);
    return isFinite(la) && isFinite(lo) && !(la === 0 && lo === 0) && fixture.lat != null && fixture.lon != null ? [la, lo] : null;
  })();
  function mapHopsOf() {
    const h = ownHopsOf();
    const [la, lo] = FIX_AT || [55.68, 12.57];
    const at = { [MID_HOP.prefix]: [la + 0.01, lo + 0.01], [FAR.prefix]: [la + 0.006, lo + 0.004] };
    h.repeaters = h.repeaters.map((r, i) => Object.assign({}, r, at[r.prefix]
      ? { lat: at[r.prefix][0], lon: at[r.prefix][1] }
      : { lat: la + 0.08 * Math.cos(i), lon: lo + 0.15 * Math.sin(i) }));
    return h;
  }
  const marker = (prefix) => '[data-testid="own-route-map"] path.or-map-' + prefix;
  // A marker's middle, with the map in the middle of the screen. The node
  // page holds a deep-linked section in place for a while, so the map is
  // centred again until the marker's middle is on screen and holds still
  // between two reads (as tapWhenSettled does for a control).
  async function markerAt(page, prefix) {
    await settled(page);
    const h = page.viewportSize().height;
    let prev = null;
    for (let i = 0; i < 100; i++) {
      const c = await page.$eval(marker(prefix), (e) => {
        document.querySelector('[data-testid="own-route-map"]').scrollIntoView({ block: 'center' });
        const r = e.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      });
      if (c.y > 0 && c.y < h && prev && prev.x === c.x && prev.y === c.y) return c;
      prev = c;
      await page.waitForTimeout(100);
    }
    throw new Error('the marker ' + prefix + ' never held still on screen: ' + JSON.stringify(prev));
  }
  for (const L of ROUTE_LAYOUTS) {
    const mobile = L.viewport.width < 600;
    await step(L.name + ': the own route picked by taps on the map, 44 px around each repeater; Turn on posts it with own', async () => {
      const { ctx, page, rec, errors } = await newCtx({ viewport: L.viewport, theme: L.theme, routes: routesOf(), ownHops: mapHopsOf(),
        hops: { [MID_HOP.prefix]: MID_HOP, [FAR.prefix]: FAR } });
      try {
        await openNode(page);
        await waitBlock(page);
        await page.waitForSelector(route, { timeout: 10000 });
        await page.selectOption(route, 'own');
        await page.waitForSelector(marker(FAR.prefix), { timeout: 10000 });
        const states = await page.$$eval('[data-testid="own-route-map"] path.or-map-choice', (els) => els.map((e) => [e.getAttribute('data-prefix'), e.getAttribute('data-state')]));
        assert(states.length === 16, 'a marker for each repeater with a position: ' + states.length);
        assert(JSON.stringify(states.filter((x) => x[1] !== 'unproven')) === JSON.stringify([[MID_HOP.prefix, 'heard']]), 'states ' + JSON.stringify(states));
        assert(await page.$$eval('[data-testid="own-route-map"] path.or-map-target', (els) => els.length) === (FIX_AT ? 1 : 0), 'the node on the map when it has a position');
        assert(await page.textContent('[data-testid="own-route-map-legend"]') === 'On the map: a solid dot was heard by the step before, a faded one has no evidence, ' +
          'a grey one cannot be picked here. A solid line has evidence, a dashed one has none.', 'legend');
        const colours = await page.evaluate((sel) => {
          const probe = document.createElement('span');
          document.body.appendChild(probe);
          const resolve = (v) => { probe.style.color = 'var(' + v + ')'; return getComputedStyle(probe).color; };
          const fill = (st) => { probe.style.color = document.querySelector(sel + '[data-state="' + st + '"]').getAttribute('fill'); return getComputedStyle(probe).color; };
          const out = { heard: fill('heard'), unproven: fill('unproven'), accent: resolve('--accent'), muted: resolve('--text-muted') };
          probe.remove();
          return out;
        }, '[data-testid="own-route-map"] path.or-map-choice');
        assert(colours.heard === colours.accent && colours.unproven === colours.muted, 'colours ' + JSON.stringify(colours));
        // 20 px from the middle in each direction is still the marker.
        let c = await markerAt(page, MID_HOP.prefix);
        const hits = await page.evaluate((a) => {
          const m = document.querySelector(a.sel);
          const name = (t) => !t ? 'nothing' : t === m ? 'it' : t.tagName.toLowerCase() + '.' + String(t.getAttribute('class') || '').trim().split(/\s+/).join('.');
          const box = (e) => { if (!e) return null; const r = e.getBoundingClientRect(); return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]; };
          const map = document.querySelector('[data-testid="own-route-map"]');
          return { at: [[0, 0], [20, 0], [-20, 0], [0, 20], [0, -20]].map(([dx, dy]) => name(document.elementFromPoint(a.c.x + dx, a.c.y + dy))),
            edge: [m.getAttribute('stroke'), m.getAttribute('stroke-width'), m.getAttribute('stroke-opacity'), getComputedStyle(m).pointerEvents],
            map: box(map), marker: box(m), view: [innerWidth, innerHeight, Math.round(scrollY)] };
        }, { c, sel: marker(MID_HOP.prefix) });
        assert(hits.at.every((x) => x === 'it'), 'the marker at its middle and 20 px from it ' + JSON.stringify(hits));
        // Where the node sits in the map, to see that the taps do not move the view.
        const nodeInMap = () => page.evaluate(() => {
          const t = document.querySelector('[data-testid="own-route-map"] path.or-map-target');
          if (!t) return null;
          const a = t.getBoundingClientRect(), m = document.querySelector('[data-testid="own-route-map"]').getBoundingClientRect();
          return [Math.round(a.x - m.x), Math.round(a.y - m.y)];
        });
        const before = await nodeInMap();
        // A tap beside the middle, as a finger lands.
        if (mobile) await page.touchscreen.tap(c.x + 15, c.y); else await page.mouse.click(c.x + 15, c.y);
        await page.waitForSelector('[data-testid="own-route-map"] path.or-map-chain', { timeout: 10000 });
        let steps = await stepsOf(page);
        assert(steps.length === 3 && steps[1].startsWith(MID_NAME + ' (' + MID_HOP.prefix + ')'), 'steps ' + JSON.stringify(steps));
        assert(!(await page.$(marker(MID_HOP.prefix) + '.or-map-choice')), 'a repeater in the route is no longer a choice on the map');
        assert(await page.$eval(marker(FAR.prefix), (e) => e.getAttribute('data-state')) === 'heard', 'Far one now heard by the step before');
        const links = () => page.$$eval('[data-testid="own-route-map"] path.or-map-link', (els) => els.map((e) => e.classList.contains('or-map-unproven')));
        assert(JSON.stringify(await links()) === JSON.stringify(FIX_AT ? [true] : []), 'a dashed line to the node, no evidence: ' + JSON.stringify(await links()));
        c = await markerAt(page, FAR.prefix);
        if (mobile) await page.touchscreen.tap(c.x, c.y - 15); else await page.mouse.click(c.x, c.y - 15);
        await page.waitForSelector('[data-testid="own-route-full"]', { timeout: 10000 });
        steps = await stepsOf(page);
        assert(steps.length === 4 && steps[2] === 'Far one (e5e5)in the neighbour graph, SNR 4.0 dB', 'steps ' + JSON.stringify(steps));
        assert(await page.$$eval('[data-testid="own-route-map"] path.or-map-chain', (els) => els.length) === 2, 'two steps on the map');
        const after = await nodeInMap();
        assert(JSON.stringify(after) === JSON.stringify(before), 'the view did not move: the node at ' + JSON.stringify(before) + ', then ' + JSON.stringify(after));
        assert(!(await page.$('[data-testid="own-route-map"] path.or-map-choice')), 'nothing to tap at maxHops');
        assert(JSON.stringify(await links()) === JSON.stringify(FIX_AT ? [false, false] : [false]), 'solid lines, every link proven: ' + JSON.stringify(await links()));
        await bigEnough(page, own);
        await noSideways(page);
        await shot(page, 'telemetry-own-route-map-' + L.name.replace(/\W+/g, '-'), own);
        await press(page, '[data-testid="node-telemetry-toggle"]', mobile);
        await waitOn(page, rec);
        const b = rec.posts[0];
        assert(JSON.stringify(b) === JSON.stringify({ target: FIX, on: true, observer: OBS_NEAR, hop: MID_HOP.prefix + FAR.prefix, own: true, autoSwitch: false }),
          'body ' + JSON.stringify(b));
        assert(rec.hopsGets.length === 1, 'hops asked again ' + rec.hopsGets.length);
        assert(!errors.length, 'page errors: ' + errors.join('; '));
      } finally { await ctx.close(); }
    });
  }

  // gateway.ownRouteNeedsEvidence: Turn on stays off for a route with a
  // link without evidence, and a step without evidence cannot be picked.
  await step('an own route the site does not take without evidence keeps Turn on off', async () => {
    const { ctx, page, rec, errors } = await newCtx({ viewport: DESK, routes: routesOf(), ownHops: Object.assign(ownHopsOf(), { needsEvidence: true }) });
    try {
      await openNode(page);
      await waitBlock(page);
      await page.waitForSelector(route, { timeout: 10000 });
      await page.selectOption(route, 'own');
      await page.waitForSelector(choiceOf(MID_HOP.prefix), { timeout: 10000 });
      const toggle = '[data-testid="node-telemetry-toggle"]';
      assert(!(await page.$eval(toggle, (x) => x.disabled)), 'direct and heard: Turn on is offered');
      assert(await page.$eval(choiceOf('a010'), (x) => x.disabled), 'a step without evidence can be picked');
      await page.click(choiceOf(MID_HOP.prefix));
      await page.waitForFunction(() => document.querySelector('[data-testid="own-route-state"]').getAttribute('data-ok') === 'false', null, { timeout: 10000 });
      assert(await page.$eval(toggle, (x) => x.disabled), 'Turn on offered for a route the site does not take');
      assert(await page.textContent('[data-testid="own-route-state"]') === 'This site takes an own route only when every link has evidence. Pick repeaters with evidence.', 'state line');
      await page.click(choiceOf(FAR.prefix));
      await page.waitForFunction(() => !document.querySelector('[data-testid="node-telemetry-toggle"]').disabled, null, { timeout: 10000 });
      await page.click(toggle);
      await waitOn(page, rec);
      assert(rec.posts[0].own === true && rec.posts[0].hop === MID_HOP.prefix + FAR.prefix, 'body ' + JSON.stringify(rec.posts[0]));
      assert(!errors.length, 'page errors: ' + errors.join('; '));
    } finally { await ctx.close(); }
  });

  // The page keeps the owner's choice from the state, as it opened and as
  // changed while on, so turning off and on again does not drop it.
  for (const changed of [false, true]) {
    await step('the choice stays on the page after Turn off' + (changed ? ', also one changed while on' : '') + ', and goes with the next Turn on', async () => {
      const { ctx, page, rec, errors } = await newCtx({ viewport: DESK, routes: routesOf(),
        telemetry: { on: true, observer: OBS_NEAR, tried: true, answered: true, autoSwitch: !changed } });
      try {
        await openNode(page);
        await waitBlock(page);
        await page.waitForSelector(auto, { timeout: 10000 });
        assert((await page.$eval(auto, (x) => x.checked)) === !changed, 'the box while on');
        if (changed) {
          await page.click(autoLabel);
          await statusIs(page, 'It switches route by itself now.');
        }
        const n = rec.posts.length;
        await page.click('[data-testid="node-telemetry-toggle"]');
        await statusIs(page, 'Off.');
        const off = rec.posts[n];
        assert(off.on === false && Object.keys(off).length === 2, 'off ' + JSON.stringify(off));
        await page.waitForSelector(route, { timeout: 10000 });
        assert(await page.$eval(auto, (x) => x.checked), 'the choice was lost with Turn off');
        await page.click('[data-testid="node-telemetry-toggle"]');
        await waitOn(page, rec);
        assert(rec.posts[n + 1].on === true && rec.posts[n + 1].autoSwitch === true, 'on ' + JSON.stringify(rec.posts[n + 1]));
        assert(!errors.length, 'page errors: ' + errors.join('; '));
      } finally { await ctx.close(); }
    });
  }

  await step('after a switch from a direct route, the note says directly; a closed account shows neither', async () => {
    const from = { id: OBS_NEAR, key: OBS_NEAR, name: 'Hill observer', hops: [] };
    const t = { on: true, observer: OBS_NEAR, hop: MID_HOP, tried: true, autoSwitch: true, switchedAt: Math.floor(Date.now() / 1000) - 7200, switchedFrom: from };
    let c = await newCtx({ viewport: DESK, routes: routesOf(), telemetry: t });
    try {
      await openNode(c.page);
      await waitBlock(c.page);
      await c.page.waitForSelector(switched, { timeout: 10000 });
      const text = await c.page.textContent(switched);
      assert(text === 'MeshView switched to this route by itself 2h ago, from Hill observer (CPH) directly, which had stopped answering.', 'note ' + text);
      await c.page.click(goBack);
      await waitOn(c.page, c.rec);
      const b = c.rec.posts[0];
      assert(JSON.stringify(b) === JSON.stringify({ target: FIX, on: true, observer: OBS_NEAR, autoSwitch: true }), 'body ' + JSON.stringify(b));
    } finally { await c.ctx.close(); }
    c = await newCtx({ viewport: DESK, gatewayClosed: true, routes: routesOf(), telemetry: t });
    try {
      await openNode(c.page);
      await c.page.waitForSelector('[data-testid="node-telemetry-paused"]', { timeout: 15000 });
      await c.page.waitForTimeout(500);
      assert(!(await c.page.$(auto)) && !(await c.page.$(switched)) && !(await c.page.$(goBack)), 'shown on a closed account');
    } finally { await c.ctx.close(); }
  });

  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
