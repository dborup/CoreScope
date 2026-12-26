#!/usr/bin/env node
/* eslint-env node */
/* #1303 M4 E2E: "Who hears me", the opt-in map panel and the shortcuts.
 *
 * Against a running server (BASE_URL, default http://localhost:13581) with
 * the summary, the observer list and the account stubbed (one pass on the
 * real fixture data at the end), from a cold #/home with real clicks and
 * taps:
 *
 *   1. 1280x800, light and dark: a cold #/home makes no Leaflet map
 *      (L.map is never called) and asks for no tile; "Who hears me" on a
 *      card lists the top direct observers with SNR and the distance from
 *      the /observers GPS positions (a ≈ observer says "position unknown");
 *      the shortcut chips (Copy short URL, Terrain profile, Predicted reach)
 *      are 44 px and Copy short URL copies the #772 link; a click on "Show
 *      map" writes map=1 and draws one line per positioned direct observer
 *      (4), each observer once and my positioned nodes, with tiles but no
 *      new API request; a markup-laden observer name stays text in its
 *      tooltip; axe on the panel and the disclosure; a second click closes
 *      it and removes map=1.
 *   2. A cold #/home?map=1 opens the panel.
 *   3. Leaving Home with the map open leaves no Leaflet or theme listener
 *      behind (the #839 listener check): the same counts as leaving a Home
 *      whose map was never opened.
 *   4. 375x560 (touch), light and dark: closed by default, the toggle and
 *      the disclosure's targets are 44 px, a tap opens the map (260 px),
 *      one finger does not drag it and a swipe that starts on it scrolls
 *      the page (the #1111 pattern); no sideways scroll.
 *   5. Real fixture data, nothing stubbed: the map draws exactly the lines
 *      the real summary and the real /observers give by the GPS-only rule.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1303-m4-map-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
const { AxeBuilder } = require('@axe-core/playwright');
const { RULES_DESKTOP } = require('./test-a11y-axe-1668.js');
const { summaryFor, postedKeys } = require('./tests/e2e-my-mesh-summary.js');

const BASE = process.env.BASE_URL || 'http://localhost:13581';

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ': ' + (e && e.stack || e)); }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
function eq(a, b, m) {
  const x = JSON.stringify(a), y = JSON.stringify(b);
  if (x !== y) throw new Error((m || 'not equal') + ': got ' + x + ', want ' + y);
}
const pathOf = (u) => new URL(u).pathname;
// The window listeners the #839 check tracks (the step's counts are in this order).
const LISTENER_TYPES = ['resize', 'theme-changed', 'cb-preset-changed', 'orientationchange'];

const hex = (n) => n.toString(16).padStart(2, '0');
const K = (i) => hex(0xc0 + i).repeat(32);
const OBS = (i) => hex(0xa0 + i).repeat(32);
const NOW = Date.now();
const iso = (agoMs) => new Date(NOW - agoMs).toISOString();
const XSS_OBS = '<img src=x onerror="window.__xss=1">Mast';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

// An independent haversine for the expected distances (not the module's).
function km(a, b) {
  const r = Math.PI / 180, dLat = (b[0] - a[0]) * r, dLon = (b[1] - a[1]) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
}
const kmText = (d) => (d < 10 ? (Math.round(d * 10) / 10).toFixed(1) : String(Math.round(d))) + ' km';

const P = { K1: [55.68, 12.57], K2: [55.40, 12.20], OA: [55.70, 12.60], OB: [55.60, 12.40], OX: [55.75, 12.50] };
const top = (id, name, snr, count) => ({ id, name, snr, count, lastHeard: iso(60e3) });
function entry(key, name, role, more) {
  return Object.assign({
    key, found: true, name, role, hasPosition: false,
    stats: { totalTransmissions: 5, totalObservations: 9, totalPackets: 5, packetsToday: 5, avgSnr: 4.5, lastHeard: iso(60e3), lastAdvert: iso(60e3), lastAdvertSource: 'window' },
    activity24h: null, days7: null,
    heard: { directCount: 0, relayCount: 0, directReceptions: 0, top: [] },
    advertIntervals: null, clockSkew: null, station: null, battery: null,
  }, more || {});
}
// K1 owned repeater: five direct observers. OA, OB and OX have GPS; OC is
//   only ≈ (postnummer); OD is not in /observers (hidden or gone).
// K2 watched room: OA. K3 watched companion without a position: OB.
const NODES = {
  [K(1)]: entry(K(1), 'Roof', 'repeater', { hasPosition: true, lat: P.K1[0], lon: P.K1[1],
    heard: { directCount: 5, relayCount: 1, directReceptions: 38, top: [
      top(OBS(1), 'North mast', 8.25, 20), top(OBS(2), 'Harbour', -3.5, 9), top(OBS(3), 'Approx town', 2, 4),
      top(OBS(4), XSS_OBS, 1, 3), top(OBS(5), 'Gone', 0.5, 2)] } }),
  [K(2)]: entry(K(2), 'Club', 'room', { hasPosition: true, lat: P.K2[0], lon: P.K2[1],
    heard: { directCount: 1, relayCount: 0, directReceptions: 5, top: [top(OBS(1), 'North mast', 5, 5)] } }),
  [K(3)]: entry(K(3), 'Pocket', 'companion', { heard: { directCount: 1, relayCount: 0, directReceptions: 2, top: [top(OBS(2), 'Harbour', 1, 2)] } }),
};
const KEYS = [K(1), K(2), K(3)];
const OBSERVERS = [
  { id: OBS(1).toUpperCase(), name: 'North mast', hasPosition: true, lat: P.OA[0], lon: P.OA[1], last_seen: iso(60e3) },
  { id: OBS(2).toUpperCase(), name: 'Harbour', hasPosition: true, lat: P.OB[0], lon: P.OB[1], last_seen: iso(60e3) },
  { id: OBS(3).toUpperCase(), name: 'Approx town', hasPosition: false, positionSource: 'postnummer',
    approxPostnummer: { code: '2100', name: 'København Ø' }, approxLat: 55.71, approxLon: 12.58, last_seen: iso(60e3) },
  { id: OBS(4).toUpperCase(), name: XSS_OBS, hasPosition: true, lat: P.OX[0], lon: P.OX[1], last_seen: iso(60e3) },
];
const LINKS = [{ pubkey: K(1), tier: 'verified' }];

async function newCtx(browser, o) {
  const touch = !!o.touch;
  const ctx = await browser.newContext({ viewport: o.viewport || { width: 1280, height: 800 }, hasTouch: touch, isMobile: touch, serviceWorkers: 'block' });
  await ctx.addInitScript(([theme, local, tracked]) => {
    try {
      if (!sessionStorage.getItem('e2e-init')) {
        sessionStorage.setItem('e2e-init', '1');
        if (local) localStorage.setItem('meshcore-my-nodes', JSON.stringify(local.map((k) => ({ pubkey: k, name: '', addedAt: '2026-01-01T00:00:00Z' }))));
        localStorage.setItem('meshcore-theme', theme);
        localStorage.setItem('meshcore-user-level', 'experienced');
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
      }
    } catch (_) {}
    const apply = () => document.documentElement && document.documentElement.setAttribute('data-theme', theme);
    apply();
    document.addEventListener('DOMContentLoaded', apply);
    // Every L.map call is counted: a closed panel must make none.
    window.__lmap = 0;
    let real;
    Object.defineProperty(window, 'L', {
      configurable: true,
      get() { return real; },
      set(v) {
        real = v;
        if (v && typeof v.map === 'function' && !v.map.__counted) {
          const make = v.map;
          v.map = function () { window.__lmap++; return make.apply(this, arguments); };
          v.map.__counted = true;
        }
      },
    });
    // The #839 listener check: the live window listeners of the tracked
    // types, each once (by listener and capture, as the browser keys them)
    // with where it was added, so a failure names it. Removing one that is
    // not there changes nothing, as in the browser (#1462).
    window.__wl = {};
    const add = window.addEventListener, rem = window.removeEventListener;
    const cap = (x) => x === true || !!(x && x.capture);
    const find = (t, f, x) => (window.__wl[t] || []).findIndex((l) => l.f === f && l.cap === cap(x));
    window.addEventListener = function (t, f, x) {
      if (tracked.includes(t) && f && find(t, f, x) < 0) {
        const at = String(new Error().stack).split('\n')[2] || '';
        const where = at.trim().replace(/^at /, '').replace(/https?:\/\/[^/]+\//, '').replace(/\?v=\w+/, '');
        (window.__wl[t] = window.__wl[t] || []).push({ f, cap: cap(x), where: t + ': ' + (f.name || 'anonymous') + ' @ ' + where });
      }
      return add.call(this, t, f, x);
    };
    window.removeEventListener = function (t, f, x) {
      const i = find(t, f, x);
      if (i >= 0) window.__wl[t].splice(i, 1);
      return rem.call(this, t, f, x);
    };
  }, [o.theme || 'light', o.local || null, LISTENER_TYPES]);
  const rec = { api: [], tiles: 0 };
  const json = (r, body) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  // Tiles are answered locally (a 1x1 PNG) and counted.
  await ctx.route((u) => !String(u).startsWith(BASE), (r) => {
    if (r.request().resourceType() === 'image') { rec.tiles++; return r.fulfill({ status: 200, contentType: 'image/png', body: PNG }); }
    return r.continue();
  });
  await ctx.route((u) => String(u).startsWith(BASE) && pathOf(u).startsWith('/api/'), async (r) => {
    const req = r.request();
    const p = pathOf(req.url());
    rec.api.push(p);
    if (p === '/api/config/client') {
      // The chips' gates: the terrain profile and predicted reach are on.
      const res = await r.fetch();
      const body = await res.json();
      body.dhm = Object.assign({}, body.dhm, { enabled: true, profile: true });
      body.coverage = Object.assign({}, body.coverage, { enabled: true });
      return json(r, body);
    }
    if (o.real) {
      if (p.startsWith('/api/account')) return r.fulfill({ status: 404, body: '' });
      return r.continue();
    }
    if (p === '/api/my-mesh/summary') return json(r, summaryFor(postedKeys(req), NODES));
    if (p === '/api/observers') return json(r, { observers: OBSERVERS });
    if (p === '/api/account/config') return json(r, { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200 });
    if (p === '/api/account') {
      return json(r, { identityPrefix: 'c1c1c1c1', identityName: 'Owner', signedInAt: NOW,
        myNodes: KEYS.map((k) => ({ pubkey: k, name: '', addedAt: 1 })), links: LINKS, limits: { maxMyNodes: 200 } });
    }
    return r.continue();
  });
  return { ctx, rec };
}
async function newPage(ctx) {
  const page = await ctx.newPage();
  await page.clock.setFixedTime(new Date(NOW));
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|tile/i.test(m.text())) errors.push(m.text()); });
  return { page, errors };
}
async function openHome(page, hash, real) {
  await page.goto(BASE + '/' + (hash || '#/home'), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#myMeshOverview:not([hidden]) .mm-strip', { timeout: 15000 });
  await page.waitForSelector('#myMeshMap:not([hidden]) .mm-map-toggle', { timeout: 15000 });
  // The account's links have arrived when the owned/watched split shows.
  if (!real) await page.waitForSelector('#myNodesGrid .my-nodes-section[data-section="owned"]', { timeout: 15000 });
}
async function tap(page, loc, touch) {
  await loc.scrollIntoViewIfNeeded();
  if (touch) await loc.tap(); else await loc.click();
}
const hashOf = (page) => page.evaluate(() => location.hash);
const sideways = (page) => page.evaluate(() => document.scrollingElement.scrollWidth - document.scrollingElement.clientWidth);
const card = (page, k) => page.locator(`#myNodesGrid .my-node-card[data-key="${k}"]`);
const mapCounts = (page) => page.evaluate(() => ({
  lines: document.querySelectorAll('#myMeshMap path.mm-map-line').length,
  observers: document.querySelectorAll('#myMeshMap path.mm-map-observer').length,
  nodes: document.querySelectorAll('#myMeshMap path.mm-map-node').length,
}));
const heights = (loc) => loc.evaluateAll((els) => els.filter((e) => e.getClientRects().length).map((e) => Math.round(e.getBoundingClientRect().height)));

async function closedAtStart(page, rec) {
  eq(await page.getAttribute('.mm-map-toggle', 'aria-expanded'), 'false');
  eq((await page.textContent('.mm-map-toggle')).trim(), 'Show map');
  eq(await page.locator('#myMeshMapBox').isVisible(), false, 'the map box is closed');
  eq(await page.evaluate(() => window.__lmap), 0, 'L.map calls on a cold Home');
  eq(await page.locator('.leaflet-container').count(), 0, 'Leaflet containers on a cold Home');
  eq(rec.tiles, 0, 'tile requests on a cold Home');
  assert(!/map=/.test(await hashOf(page)), 'no map= in the hash');
}

async function main() {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  const shots = process.env.SHOT_DIR || '';
  try {
    for (const theme of ['light', 'dark']) {
      await step('1280x800 ' + theme + ': cold Home closed, Who hears me, chips, Show map draws 4 lines with tiles only, close', async () => {
        const { ctx, rec } = await newCtx(browser, { theme });
        await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE });
        const { page, errors } = await newPage(ctx);
        await openHome(page);
        await page.waitForSelector(`#myNodesGrid .my-node-card[data-key="${K(1)}"] .mnc-reach`);
        await closedAtStart(page, rec);

        // ── Who hears me on the owned repeater ──
        const c1 = card(page, K(1));
        const reach = c1.locator('.mnc-reach');
        eq(await reach.evaluate((d) => d.open), false, 'folded by default');
        eq((await reach.locator('summary').textContent()).trim(), 'Who hears me (5) · shortcuts');
        await tap(page, reach.locator('summary'), false);
        eq(await reach.evaluate((d) => d.open), true);
        eq(await page.locator('#homeHealth.visible').count(), 0, 'opening the disclosure does not open the health panel');
        const rows = await reach.locator('.mnc-hear').evaluateAll((ls) => ls.map((l) => [l.querySelector('.mnc-hear-name').textContent, l.querySelector('.mnc-hear-meta').textContent]));
        eq(rows, [
          ['North mast', 'SNR 8.3 dB · ' + kmText(km(P.K1, P.OA)) + ' · 20 receptions'],
          ['Harbour', 'SNR -3.5 dB · ' + kmText(km(P.K1, P.OB)) + ' · 9 receptions'],
          ['Approx town', 'SNR 2.0 dB · position unknown · 4 receptions'],
          [XSS_OBS, 'SNR 1.0 dB · ' + kmText(km(P.K1, P.OX)) + ' · 3 receptions'],
          ['Gone', 'SNR 0.5 dB · position unknown · 2 receptions'],
        ], 'the top observers in server order, with SNR and distance');
        eq(await page.evaluate(() => window.__xss), undefined, 'no script from an observer name');
        eq(await c1.locator('.mnc-reach img').count(), 0, 'no markup from an observer name');
        // The companion without a position says why it has no distances.
        await tap(page, card(page, K(3)).locator('.mnc-reach summary'), false);
        eq((await card(page, K(3)).locator('.mnc-hears-note').allTextContents()), ['This node has no position, so no distances.']);
        // The shortcuts: Copy short URL and the two config-gated chips; 44 px.
        const chips = c1.locator('.mnc-tools .node-action-chip');
        await page.waitForSelector(`#myNodesGrid .my-node-card[data-key="${K(1)}"] .mnc-tools [data-testid="node-predicted-reach"]`, { timeout: 10000 });
        await page.waitForSelector(`#myNodesGrid .my-node-card[data-key="${K(1)}"] .mnc-tools [data-testid="node-terrain-profile"]`, { timeout: 10000 });
        eq(await chips.count(), 3, 'Copy short URL, Terrain profile, Predicted reach');
        eq(await c1.locator('[data-testid="node-predicted-reach"]').getAttribute('href'), '#/map?reach=' + K(1));
        assert((await heights(chips)).every((h) => h >= 44), 'chips 44 px: ' + await heights(chips));
        eq(await card(page, K(3)).locator('.mnc-tools .node-action-chip').count(), 1, 'a node without a position gets Copy short URL only');
        await tap(page, c1.locator('.mnc-short-url'), false);
        await page.waitForFunction((k) => document.querySelector(`.my-node-card[data-key="${k}"] .mnc-short-url-text`).textContent === 'Copied!', K(1));
        eq(await page.evaluate(() => navigator.clipboard.readText()), BASE + '/#/nodes/' + K(1).slice(0, 8));
        eq(await page.locator('#homeHealth.visible').count(), 0, 'a chip does not open the health panel');

        // ── Show map ──
        const before = rec.api.length;
        await tap(page, page.locator('.mm-map-toggle'), false);
        await page.waitForFunction(() => /(\?|&)map=1/.test(location.hash));
        await page.waitForSelector('#myMeshMap path.mm-map-line');
        eq(await page.getAttribute('.mm-map-toggle', 'aria-expanded'), 'true');
        eq((await page.textContent('.mm-map-toggle')).trim(), 'Hide map');
        eq(await page.evaluate(() => window.__lmap), 1, 'one map');
        eq(await mapCounts(page), { lines: 4, observers: 3, nodes: 2 }, 'K1: OA, OB, OX; K2: OA; each observer once');
        eq((await page.textContent('.mm-map-note')).trim(),
          '2 nodes · 3 observers with a GPS position heard them directly. 1 of your nodes has no position and is not drawn.');
        await page.waitForFunction(() => document.querySelectorAll('#myMeshMap img.leaflet-tile').length > 0, null, { timeout: 10000 });
        assert(rec.tiles > 0, 'tiles were asked for');
        await page.waitForTimeout(500);
        // Every /api/ request between the tap and the ready map counts, the
        // render's own paths too (PR #1346 nit 1): a re-fetch of
        // /api/observers, /api/stats or the clock skew on opening fails here.
        eq(rec.api.slice(before), [], 'opening the map asks the API for nothing');
        eq(rec.api.filter((p) => p === '/api/my-mesh/summary').length, 1, 'one summary request');
        eq(rec.api.filter((p) => /^\/api\/nodes\/[^/]+\/health$/.test(p)).length, 0, '/health requests');
        // The markup-laden observer's tooltip is text.
        await page.locator('#myMeshMap path.mm-map-observer').nth(2).hover({ force: true });
        await page.waitForSelector('#myMeshMap .leaflet-tooltip');
        eq((await page.textContent('#myMeshMap .leaflet-tooltip')).trim(), XSS_OBS + 'Observer');
        eq(await page.locator('#myMeshMap .leaflet-tooltip img').count(), 0);
        eq(await page.evaluate(() => window.__xss), undefined);
        const r = await new AxeBuilder({ page }).include('#myMeshMap').include(`.my-node-card[data-key="${K(1)}"] .mnc-reach`)
          .exclude('#myMeshMap .leaflet-pane').withRules(RULES_DESKTOP).analyze();
        eq(r.violations.map((v) => v.id + ' ' + v.nodes.slice(0, 2).map((n) => n.target.join(' ')).join(',')), [], 'axe');
        assert(await sideways(page) <= 0, 'no sideways scroll');
        if (shots) {
          await page.locator('#myMeshMap').scrollIntoViewIfNeeded();
          await page.screenshot({ path: shots + '/m4-map-1280x800-' + theme + '.png', fullPage: false });
          await c1.scrollIntoViewIfNeeded();
          await c1.screenshot({ path: shots + '/m4-card-1280x800-' + theme + '.png' });
        }
        // ── Hide map ──
        await tap(page, page.locator('.mm-map-toggle'), false);
        await page.waitForFunction(() => !/map=/.test(location.hash));
        eq(await page.locator('#myMeshMapBox').isVisible(), false);
        eq(await page.locator('#myMeshMap .leaflet-pane').count(), 0, 'the map is removed when closed');
        eq(errors, [], 'page errors');
        await ctx.close();
      });
    }

    await step('a cold #/home?map=1 opens the panel', async () => {
      const { ctx, rec } = await newCtx(browser, { theme: 'dark' });
      const { page, errors } = await newPage(ctx);
      await openHome(page, '#/home?map=1');
      await page.waitForSelector('#myMeshMap path.mm-map-line');
      eq(await page.getAttribute('.mm-map-toggle', 'aria-expanded'), 'true');
      eq(await mapCounts(page), { lines: 4, observers: 3, nodes: 2 });
      eq(rec.api.filter((p) => p === '/api/my-mesh/summary').length, 1);
      eq(errors, []);
      await ctx.close();
    });

    await step('leaving Home with the map open leaves no Leaflet or theme listener (the #839 check)', async () => {
      const counts = (page) => page.evaluate((t) => t.map((k) => (window.__wl[k] || []).length), LISTENER_TYPES);
      const live = (page) => page.evaluate((t) => t.flatMap((k) => (window.__wl[k] || []).map((l) => l.where)), LISTENER_TYPES);
      const leave = async (open) => {
        const { ctx } = await newCtx(browser, { theme: 'light' });
        const { page, errors } = await newPage(ctx);
        await openHome(page);
        // Both visits leave from a settled boot (#1462): the customizer has
        // run with the server theme, and the listeners that wait for it
        // (skraafoto's customizerReady drops its own one timer tick later)
        // are gone, so neither count catches them halfway.
        await page.waitForFunction(() => window._customizerV2 && window._customizerV2.initDone);
        await page.evaluate(() => new Promise((r) => setTimeout(r, 0)));
        if (open) {
          const base = await counts(page);
          await tap(page, page.locator('.mm-map-toggle'), false);
          await page.waitForSelector('#myMeshMap path.mm-map-line');
          const opened = await counts(page);
          assert(opened[0] > base[0], 'the open map listens to resize: ' + base + ' -> ' + opened);
        }
        await page.evaluate(() => { location.hash = '#/channels'; });
        await page.waitForFunction(() => !document.getElementById('myMeshMap'));
        await page.waitForTimeout(300);
        const left = { counts: await counts(page), live: await live(page) };
        // #1462: a second removal of a listener that is already gone (on a
        // slow boot skraafoto's customizerReady removes its onTheme twice)
        // changes no count.
        await page.evaluate(() => window.removeEventListener('theme-changed', function neverAdded() {}));
        eq(await counts(page), left.counts, 'the counts after removing a listener that was never added');
        eq(errors, []);
        await ctx.close();
        return left;
      };
      const never = await leave(false);
      const opened = await leave(true);
      const only = (a, b) => a.live.filter((w) => !b.live.includes(w));
      eq(opened.counts, never.counts, 'window listeners (' + LISTENER_TYPES.join(', ') + ') after leaving Home; left only after the open map: ' +
        JSON.stringify(only(opened, never)) + ', only after the closed one: ' + JSON.stringify(only(never, opened)));
    });

    for (const theme of ['light', 'dark']) {
      await step('375x560 ' + theme + ' (touch): closed, 44 px targets, a tap opens 260 px, one finger scrolls the page', async () => {
        const { ctx, rec } = await newCtx(browser, { theme, viewport: { width: 375, height: 560 }, touch: true });
        const { page, errors } = await newPage(ctx);
        await openHome(page);
        await closedAtStart(page, rec);
        const toggle = page.locator('.mm-map-toggle');
        assert((await toggle.boundingBox()).height >= 44, 'toggle 44 px');
        const c1 = card(page, K(1));
        await tap(page, c1.locator('.mm-compact-toggle'), true);
        await tap(page, c1.locator('.mnc-reach summary'), true);
        eq(await c1.locator('.mnc-reach').evaluate((d) => d.open), true, 'a tap opens the disclosure');
        eq(await page.locator('#homeHealth.visible').count(), 0, 'and does not open the health panel');
        await page.waitForSelector(`#myNodesGrid .my-node-card[data-key="${K(1)}"] .mnc-tools [data-testid="node-terrain-profile"]`, { timeout: 10000 });
        const targets = await heights(c1.locator('.mnc-reach > summary, .mnc-tools .node-action-chip'));
        eq(targets.length, 4);
        assert(targets.every((h) => h >= 44), 'disclosure and chips 44 px: ' + targets);
        assert(await sideways(page) <= 0, 'no sideways scroll');
        if (shots) { await c1.scrollIntoViewIfNeeded(); await page.screenshot({ path: shots + '/m4-card-375x560-' + theme + '.png' }); }
        await tap(page, toggle, true);
        await page.waitForFunction(() => /(\?|&)map=1/.test(location.hash));
        await page.waitForSelector('#myMeshMap path.mm-map-line');
        eq(await mapCounts(page), { lines: 4, observers: 3, nodes: 2 });
        eq(Math.round((await page.locator('.mm-map-canvas').boundingBox()).height), 260);
        eq(await page.$eval('.mm-map-canvas', (m) => m.classList.contains('leaflet-grab')), false, 'one finger drags the map');
        assert(await sideways(page) <= 0, 'no sideways scroll with the map open');
        await page.waitForTimeout(400);
        if (shots) { await page.locator('#myMeshMap').scrollIntoViewIfNeeded(); await page.screenshot({ path: shots + '/m4-map-375x560-' + theme + '.png' }); }
        // A one-finger swipe that starts on the map scrolls the page; the map does not pan.
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.locator('.mm-map-canvas').evaluate((m) => m.scrollIntoView({ block: 'end' }));
        await page.waitForTimeout(200);
        const box = await page.locator('.mm-map-canvas').boundingBox();
        const centre = () => page.evaluate(() => { const t = document.querySelector('#myMeshMap .leaflet-map-pane'); return t ? t.style.transform : ''; });
        const s0 = await page.evaluate(() => window.scrollY), c0 = await centre();
        const cdp = await ctx.newCDPSession(page);
        const x = box.x + box.width / 2, y0 = Math.min(box.y + box.height * 0.75, 540);
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: y0 }] });
        for (let i = 1; i <= 10; i++) {
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y0 - i * 12 }] });
          await page.waitForTimeout(16);
        }
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await page.waitForTimeout(500);
        const s1 = await page.evaluate(() => window.scrollY);
        assert(s1 > s0 + 20, 'the page did not scroll past the map: ' + s0 + ' → ' + s1);
        eq(await centre(), c0, 'the map panned');
        eq(errors, []);
        await ctx.close();
      });
    }

    await step('768x1024 (touch tablet): the disclosure and the chips are 44 px (PR #1346 nit 3)', async () => {
      const { ctx } = await newCtx(browser, { viewport: { width: 768, height: 1024 }, touch: true });
      const { page, errors } = await newPage(ctx);
      await openHome(page);
      eq(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), true, 'the tablet reports a coarse pointer');
      const c1 = card(page, K(1));
      await tap(page, c1.locator('.mm-compact-toggle'), true);
      await page.waitForSelector(`#myNodesGrid .my-node-card[data-key="${K(1)}"] .mnc-reach > summary`);
      const summary = await heights(c1.locator('.mnc-reach > summary'));
      eq(summary.length, 1);
      assert(summary[0] >= 44, 'disclosure summary 44 px on a touch tablet: ' + summary[0]);
      await tap(page, c1.locator('.mnc-reach summary'), true);
      eq(await c1.locator('.mnc-reach').evaluate((d) => d.open), true, 'a tap opens the disclosure');
      await page.waitForSelector(`#myNodesGrid .my-node-card[data-key="${K(1)}"] .mnc-tools [data-testid="node-terrain-profile"]`, { timeout: 10000 });
      const targets = await heights(c1.locator('.mnc-reach > summary, .mnc-tools .node-action-chip'));
      eq(targets.length, 4);
      assert(targets.every((h) => h >= 44), 'disclosure and chips 44 px: ' + targets);
      assert(await sideways(page) <= 0, 'no sideways scroll');
      eq(errors, []);
      await ctx.close();
    });

    await step('real fixture data: the lines are the real summary\'s GPS-positioned direct observers', async () => {
      // Three real nodes with a position and direct observers.
      const probe = await (await fetch(BASE + '/api/nodes?limit=200')).json();
      const cands = (probe.nodes || []).filter((n) => n.lat && n.lon).map((n) => n.public_key.toLowerCase());
      const sum = await (await fetch(BASE + '/api/my-mesh/summary', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: BASE }, body: JSON.stringify({ keys: cands.slice(0, 200) }) })).json();
      const heardNodes = sum.nodes.filter((n) => n.found && n.hasPosition && n.heard && n.heard.top.length);
      assert(heardNodes.length >= 3, 'the fixture has 3 heard nodes with a position: ' + heardNodes.length);
      const keys = heardNodes.slice(0, 3).map((n) => n.key);
      const real = await (await fetch(BASE + '/api/my-mesh/summary', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: BASE }, body: JSON.stringify({ keys }) })).json();
      const obs = await (await fetch(BASE + '/api/observers')).json();
      const gps = new Map(obs.observers.filter((o) => o.hasPosition === true && Number.isFinite(Number(o.lat)) && Number.isFinite(Number(o.lon)) && !(Number(o.lat) === 0 && Number(o.lon) === 0))
        .map((o) => [String(o.id).toLowerCase(), o]));
      let lines = 0;
      const ids = new Set();
      real.nodes.forEach((n) => n.heard.top.slice(0, 5).forEach((t) => { if (gps.has(t.id.toLowerCase())) { lines++; ids.add(t.id.toLowerCase()); } }));
      real.nodes.forEach((n) => { assert(typeof n.lat === 'number' && typeof n.lon === 'number', 'real summary carries lat/lon: ' + n.key); });
      const { ctx, rec } = await newCtx(browser, { theme: 'light', real: true, local: keys });
      const { page, errors } = await newPage(ctx);
      await openHome(page, '#/home?map=1', true);
      await page.waitForSelector('#myMeshMap path.mm-map-node');
      await page.waitForFunction((n) => document.querySelectorAll('#myMeshMap path.mm-map-node').length === n, 3);
      eq(await mapCounts(page), { lines, observers: ids.size, nodes: 3 }, 'real map counts');
      console.log('     (real fixture: ' + keys.length + ' nodes, ' + lines + ' lines, ' + ids.size + ' GPS observers)');
      eq(rec.api.filter((p) => /^\/api\/nodes\/[^/]+\/health$/.test(p)), [], '/health requests');
      eq(errors, []);
      await ctx.close();
    });
  } finally {
    await browser.close();
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
