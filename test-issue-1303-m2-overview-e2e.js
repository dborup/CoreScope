#!/usr/bin/env node
/* #1303 M2 E2E: the My Mesh overview — the summary strip, the attention
 * list (owned first, watched in a collapsed group) and the cards — from ONE
 * POST /api/my-mesh/summary.
 *
 * Against a running server (BASE_URL, default http://localhost:13581) with
 * the summary, the observer list and the account stubbed, plus one pass on
 * the real fixture summary. A cold #/home with real clicks and taps:
 *
 *   1. 1280x800 and 375x560 (touch), light and dark: one summary request
 *      and zero /health requests on render; the strip's counts equal the
 *      cards; the owned items in severity order; "Nodes you watch" closed,
 *      opened by a tap (watched=1 written), and its items in order; 44 px
 *      targets; no sideways scroll; markup-laden node and observer names
 *      kept as text; axe (the CI ruleset) on the overview.
 *   2. A cold #/home?watched=1 opens the group; postnr= survives.
 *   3. Attention items lead to their fix: a link to the node's clock
 *      section, and an in-page "advert interval off" that opens the card's
 *      advert settings check.
 *   4. Requests per render: 4 (summary, observers, clock-skew, stats) for
 *      24 and for 200 nodes; "Show more" asks nothing.
 *   5. Keyed re-render: adding a node touches only the new card
 *      (MutationObserver count), with the stub AND with the real server,
 *      whose every answer has new window bounds (PR #1332 review F1).
 *   6. Review fixes: a later observer card gets its own score (F1), an
 *      opened advert check survives the level toggle (F3), and pending
 *      advert intervals are asked for again until filled (F2).
 *   7. PR #1332 review round: 201 local keys send 200 and the 201st card
 *      alone fails (F2a); a key that is not 64 hex fails alone (F2b); a long
 *      attention group pages and "Show all" asks nothing (F4); a focused
 *      attention item keeps focus over a re-render (N2).
 *   8. Perf bound: building and drawing 200 nodes takes < PERF_BOUND_MS,
 *      and 200 nodes cost less than RATIO_BOUND x 24 nodes (both draw one
 *      page of cards, so the extra is the model and the attention list).
 *   9. The real fixture summary draws a card per key with no /health call.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1303-m2-overview-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
const { AxeBuilder } = require('@axe-core/playwright');
const { RULES_DESKTOP, RULES_MOBILE } = require('./test-a11y-axe-1668.js');
const { summaryFor, postedKeys } = require('./tests/e2e-my-mesh-summary.js');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
// review F4: measured (median of 9) 7.7 ms here and 154 ms under a 20x CPU
// throttle, the profile of the slow review VM (374 ms before the fix).
const PERF_BOUND_MS = 250;
// 24 and 200 nodes both draw one page of cards: 1.2-1.4 after the fix,
// 2.2-2.4 when the whole attention list (or every card's sig) is built.
const RATIO_BOUND = 1.8;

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

const hex = (n) => n.toString(16).padStart(2, '0');
const K = (i) => hex(0xa0 + i).repeat(32);
const NOW = Date.now();
const iso = (agoMs) => new Date(NOW - agoMs).toISOString();
const XSS_NODE = '<img src=x onerror="window.__xss=1">Roof';
const XSS_OBS = '<b onmouseover="window.__xss=2">Obs</b>';

function activity() {
  const end = NOW, start = end - 24 * 3600e3;
  return {
    windowStart: new Date(start).toISOString(), windowEnd: new Date(end).toISOString(), complete: true,
    buckets: Array.from({ length: 24 }, (_, i) => ({ start: new Date(start + i * 3600e3).toISOString(), end: new Date(start + (i + 1) * 3600e3).toISOString(), count: i % 3 })),
    previousTotal: 10, previousComplete: true,
  };
}
function entry(key, name, role, agoMs, more) {
  const at = agoMs == null ? null : iso(agoMs);
  return Object.assign({
    key, found: true, name, role, hasPosition: true,
    stats: { totalTransmissions: 5, totalObservations: 9, totalPackets: 5, packetsToday: 5, avgSnr: 4.5, lastHeard: at, lastAdvert: at, lastAdvertSource: 'window' },
    activity24h: activity(), days7: null,
    heard: { directCount: 1, relayCount: 2, top: [{ id: 'OBS1', name: XSS_OBS, snr: 4.5, count: 7, lastHeard: at }] },
    advertIntervals: null, clockSkew: null, station: null, battery: null,
  }, more || {});
}
// The recommended-advert check (on for this suite), and K5's intervals that
// deviate from it: zero-hop 2 h against 4 h, flood 12 h against 47 h.
const REC = { enabled: true, zeroHopIntervalMinutes: 240, floodIntervalHours: 47, minObservations: 3, tolerancePercent: 10, sourceName: 'Example guide', sourceUrl: 'https://example.org/guide' };
const DEVIATING = {
  zero_hop: { status: 'estimated', interval_s: 7200, samples: 6, last_advert: iso(60e3) },
  flood: { status: 'estimated', interval_s: 43200, samples: 4, last_advert: iso(60e3) },
};

// Six nodes: 2 owned (one per tier), 4 watched.
//   K1 owned repeater, no position          → owned, low
//   K2 owned room, clock critical           → owned, high
//   K3 watched repeater, silent 10 days     → watched, high
//   K4 watched companion, an observer, no_clock (muted info, no item)
//   K5 watched repeater, clock warning, adverts off → watched, medium ×2
//   K6 watched, unknown to the server       → "not heard yet"
const SIX = {
  [K(1)]: entry(K(1), XSS_NODE, 'repeater', 60e3, { hasPosition: false }),
  [K(2)]: entry(K(2), 'Club room', 'room', 120e3, { clockSkew: { severity: 'critical', skewSec: 7200, sampleCount: 9 } }),
  [K(3)]: entry(K(3), 'Hill', 'repeater', 10 * 86400e3),
  // PR #1332 F3: no_clock is muted card information, never an item.
  [K(4)]: entry(K(4), 'Pocket', 'companion', 30e3, { clockSkew: { severity: 'no_clock', skewSec: -2e7, sampleCount: 3 } }),
  [K(5)]: entry(K(5), 'Harbour', 'repeater', 90e3, { clockSkew: { severity: 'warning', skewSec: 600, sampleCount: 9 }, advertIntervals: DEVIATING, advertRouteBackfill: { status: 'complete' } }),
};
const SIX_KEYS = [1, 2, 3, 4, 5, 6].map(K);
const LINKS = [{ pubkey: K(1), tier: 'verified' }, { pubkey: K(2), tier: 'self_reported' }];
const OBSERVER = { id: K(4).toUpperCase(), name: 'Pocket obs', last_seen: iso(30e3), first_seen: iso(30 * 86400e3), packet_count: 100, packetsLastHour: 3, lat: 56.1, lon: 10.2, hasPosition: true, nodeRole: 'companion' };

async function newCtx(browser, o) {
  const touch = !!o.touch;
  const ctx = await browser.newContext({ viewport: o.viewport || { width: 1280, height: 800 }, hasTouch: touch, isMobile: touch, serviceWorkers: 'block' });
  await ctx.addInitScript(([theme, local]) => {
    try {
      if (!sessionStorage.getItem('e2e-init')) {
        sessionStorage.setItem('e2e-init', '1');
        localStorage.setItem('meshcore-theme', theme);
        localStorage.setItem('meshcore-user-level', 'experienced');
        ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
        if (local) localStorage.setItem('meshcore-my-nodes', JSON.stringify(local.map((k) => ({ pubkey: k, name: 'Local ' + k.slice(0, 4), addedAt: '2026-01-01T00:00:00Z' }))));
      }
    } catch (_) {}
    const apply = () => document.documentElement && document.documentElement.setAttribute('data-theme', theme);
    apply();
    document.addEventListener('DOMContentLoaded', apply);
  }, [o.theme || 'light', o.local || null]);
  const rec = { summary: [], health: 0, observers: 0, skew: 0, stats: 0, other: [], summaryStatus: [] };
  ctx.on('response', (res) => { if (pathOf(res.url()) === '/api/my-mesh/summary') rec.summaryStatus.push(res.status()); });
  const json = (r, body, status) => r.fulfill({ status: status || 200, contentType: 'application/json', body: JSON.stringify(body) });
  const byKey = o.entries || SIX;
  await ctx.route((u) => pathOf(u).startsWith('/api/'), async (r) => {
    const req = r.request();
    const p = pathOf(req.url());
    if (p === '/api/my-mesh/summary' && !o.realSummary) {
      rec.summary.push(postedKeys(req));
      const body = summaryFor(postedKeys(req), byKey);
      // o.pendingOnce: the first answer has the server's cold-scan budget
      // spent for that key (Q7): no intervals yet, pending.
      if (o.pendingOnce && rec.summary.length === 1) {
        body.nodes = body.nodes.map((n) => (n.key === o.pendingOnce ? Object.assign({}, n, { advertIntervals: null, advertRouteBackfill: undefined, pending: true }) : n));
      }
      return json(r, body);
    }
    if (p === '/api/my-mesh/summary') rec.summary.push(postedKeys(req));
    else if (/^\/api\/nodes\/[^/]+\/health$/.test(p)) rec.health++;
    else if (p === '/api/observers/clock-skew') rec.skew++;
    else if (p === '/api/observers') { rec.observers++; if (!o.realSummary) return json(r, { observers: [OBSERVER] }); }
    else if (p === '/api/stats') rec.stats++;
    else rec.other.push(p + new URL(req.url()).search);
    if (p === '/api/config/client') {
      const res = await r.fetch();
      const body = await res.json();
      body.nodes = Object.assign({}, body.nodes, { recommendedAdverts: REC });
      return r.fulfill({ response: res, body: JSON.stringify(body) });
    }
    if (o.account && p === '/api/account/config') return json(r, { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200 });
    if (o.account && p === '/api/account') {
      return json(r, { identityPrefix: 'a1a1a1a1', identityName: 'Owner', signedInAt: NOW,
        myNodes: SIX_KEYS.map((k) => ({ pubkey: k, name: '', addedAt: 1 })), links: LINKS, limits: { maxMyNodes: 200 } });
    }
    return r.continue();
  });
  return { ctx, rec };
}
async function newPage(ctx, o) {
  const page = await ctx.newPage();
  // A fixed client clock: every "… ago" text stays the same during a step,
  // while timers run (the real server keeps its own clock).
  if (o && o.fixedClock) await page.clock.setFixedTime(new Date());
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|tile/i.test(m.text())) errors.push(m.text()); });
  return { page, errors };
}
async function openHome(page, hash) {
  await page.goto(BASE + '/' + (hash || '#/home'), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.my-node-card', { timeout: 15000 });
  await page.waitForSelector('#myMeshOverview:not([hidden]) .mm-strip', { timeout: 15000 });
}
async function tap(page, loc, touch) {
  await loc.scrollIntoViewIfNeeded();
  if (touch) await loc.tap(); else await loc.click();
}
const itemsOf = (page, group) => page.$$eval('.mm-att-list[data-group="' + group + '"] .mm-att-item',
  (li) => li.map((x) => x.getAttribute('data-rule') + ':' + x.getAttribute('data-key').slice(0, 2)));

async function main() {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const shots = process.env.SHOT_DIR || '';
    for (const vp of [{ name: '1280x800', viewport: { width: 1280, height: 800 }, touch: false, rules: RULES_DESKTOP },
      { name: '375x560', viewport: { width: 375, height: 560 }, touch: true, rules: RULES_MOBILE }]) {
      for (const theme of ['light', 'dark']) {
        await step(vp.name + ' ' + theme + ': strip, attention, watched group, targets, text-only names, axe', async () => {
          const { ctx, rec } = await newCtx(browser, { viewport: vp.viewport, touch: vp.touch, theme, account: true });
          const { page, errors } = await newPage(ctx);
          await openHome(page);
          await page.waitForSelector('.mm-watched', { timeout: 15000 }); // the account's links have arrived
          await page.waitForFunction(() => !document.querySelector('[data-mnc-score-slot][aria-busy]'), null, { timeout: 15000 });
          // Requests: one summary for all six (the re-render after the
          // account arrived is served from the summary cache), no health.
          eq(rec.summary.length, 1, 'summary requests');
          eq(rec.summary[0].slice().sort(), SIX_KEYS.slice().sort(), 'the summary asks for every My nodes key');
          eq(rec.health, 0, '/health requests on render');
          eq(rec.observers, 1, '/observers requests');
          eq(rec.skew, 1, 'clock-skew requests (K4 is an observer)');
          assert(!rec.other.some((u) => SIX_KEYS.some((k) => u.includes(k))), 'no per-node request: ' + rec.other.join(', '));
          // The strip equals the cards.
          eq(await page.locator('.mm-strip-counts').innerText(), '4 of 6 active · 0 degraded · 1 silent · 1 not heard yet', 'strip');
          const byClass = await page.$$eval('.my-node-card', (cs) => ({
            healthy: cs.filter((c) => c.classList.contains('healthy')).length,
            silent: cs.filter((c) => c.classList.contains('silent') && !c.querySelector('.status-warn, .status-muted')).length,
            total: cs.length,
          }));
          eq(byClass, { healthy: 4, silent: 1, total: 6 }, 'cards by status');
          // Owned first, in severity order; watched closed with its count.
          eq(await page.locator('.mm-attention-title').innerText(), 'Your nodes need attention (2)');
          eq(await itemsOf(page, 'owned'), ['clock:' + K(2).slice(0, 2), 'position:' + K(1).slice(0, 2)], 'owned order');
          eq(await page.locator('.mm-att-owner').count(), 2, 'owner badge on each owned item');
          eq(await page.locator('.mm-watched').evaluate((d) => d.open), false, 'watched starts collapsed');
          eq(await page.locator('.mm-watched-summary').innerText(), 'Nodes you watch (3)');
          await tap(page, page.locator('.mm-watched-summary'), vp.touch);
          await page.waitForFunction(() => location.hash.includes('watched=1'));
          eq(await page.locator('.mm-watched').evaluate((d) => d.open), true, 'opened by the tap');
          eq(await itemsOf(page, 'watched'), ['silent:' + K(3).slice(0, 2), 'clock:' + K(5).slice(0, 2), 'adverts:' + K(5).slice(0, 2)], 'watched order');
          // F3: K4's never-set clock is a muted line on its card, not an item.
          const clk = page.locator('.my-node-card[data-key="' + K(4) + '"] .mnc-clock');
          eq(await clk.innerText(), 'Clock: No Clock · clock never set', 'muted clock info on the card');
          eq(await clk.evaluate((e) => getComputedStyle(e).color === getComputedStyle(document.documentElement).getPropertyValue('--text-muted').trim()
            || e.style.color === 'var(--text-muted)'), true, 'the roles.js muted colour');
          // 44 px targets.
          const small = await page.$$eval('.mm-att-link, .mm-watched-summary', (els) => els.map((e) => e.getBoundingClientRect()).filter((r) => r.height < 44 || r.width < 44).length);
          eq(small, 0, 'targets under 44 px');
          // No sideways scroll.
          const over = await page.evaluate(() => document.scrollingElement.scrollWidth - document.scrollingElement.clientWidth);
          assert(over <= 0, 'sideways scroll ' + over + ' px');
          // Markup-laden names are text.
          const names = await page.$$eval('.mm-att-name', (els) => els.map((e) => e.textContent));
          assert(names.includes(XSS_NODE), 'node name as text in the list: ' + names.join(' | '));
          eq(await page.locator('.my-node-card[data-key="' + K(1) + '"] .mnc-name').innerText(), XSS_NODE, 'node name as text on the card');
          eq(await page.locator('.my-node-card[data-key="' + K(1) + '"] .mnc-observer-name').innerText(), XSS_OBS, 'observer name as text');
          eq(await page.locator('#myMeshOverview img, #myMeshOverview b, #myNodesGrid img, #myNodesGrid b').count(), 0, 'no injected element');
          eq(await page.evaluate(() => window.__xss || null), null, 'no handler ran');
          // axe on the new overview.
          const r = await new AxeBuilder({ page }).include('#myMeshOverview').withRules(vp.rules).analyze();
          eq(r.violations.map((v) => v.id + ' ' + v.nodes.slice(0, 2).map((n) => n.target.join(' ')).join(',')), [], 'axe');
          if (shots) {
            await page.locator('#myMeshOverview').scrollIntoViewIfNeeded();
            await page.screenshot({ path: shots + '/m2-' + vp.name + '-' + theme + '.png', fullPage: false });
          }
          eq(errors, [], 'page errors');
          await ctx.close();
        });
      }
    }

    await step('cold #/home?postnr=8000&watched=1 opens "Nodes you watch" and keeps postnr', async () => {
      const { ctx } = await newCtx(browser, { account: true });
      const { page, errors } = await newPage(ctx);
      await openHome(page, '#/home?postnr=8000&watched=1');
      await page.waitForSelector('.mm-watched[open]', { timeout: 15000 });
      await tap(page, page.locator('.mm-watched-summary'), false);
      await page.waitForFunction(() => !location.hash.includes('watched='));
      assert(/postnr=8000/.test(await page.evaluate(() => location.hash)), 'postnr kept');
      eq(errors, [], 'page errors');
      await ctx.close();
    });

    await step('attention items lead to their fix: clock link, in-page advert check (touch)', async () => {
      const { ctx } = await newCtx(browser, { viewport: { width: 375, height: 560 }, touch: true, account: true });
      const { page, errors } = await newPage(ctx);
      await openHome(page, '#/home?watched=1');
      await page.waitForSelector('.mm-watched[open] .mm-att-item[data-rule="adverts"]', { timeout: 15000 });
      const rec = page.locator('.my-node-card[data-key="' + K(5) + '"] .rec-adverts');
      eq(await rec.evaluate((d) => d.open), false, 'the check starts closed');
      await tap(page, page.locator('.mm-att-item[data-rule="adverts"] .mm-att-link'), true);
      await page.waitForFunction((k) => document.querySelector('.my-node-card[data-key="' + k + '"] .rec-adverts').open, K(5));
      const box = await rec.boundingBox();
      assert(box && box.y < 560 && box.y + box.height > 0, 'the check is on screen: ' + JSON.stringify(box));
      eq(await rec.getAttribute('data-status'), 'deviation');
      eq(await page.evaluate(() => location.hash.startsWith('#/home')), true, 'still on Home');
      await tap(page, page.locator('.mm-att-item[data-rule="clock"][data-key="' + K(2) + '"] .mm-att-link'), true);
      await page.waitForFunction((k) => location.hash === '#/nodes/' + k + '?section=node-clock-skew', K(2));
      eq(errors, [], 'page errors');
      await ctx.close();
    });

    for (const n of [24, 200]) {
      await step(n + ' nodes: 4 requests per render (summary, observers, clock-skew, stats); Show more asks nothing', async () => {
        const keys = Array.from({ length: n }, (_, i) => (i.toString(16).padStart(4, '0')).repeat(16));
        const entries = {};
        keys.forEach((k, i) => { entries[k] = entry(k, 'Node ' + i, 'repeater', 60e3 + i * 1000); });
        keys[3] = K(4); entries[K(4)] = SIX[K(4)]; // one observer: the clock-skew request
        const { ctx, rec } = await newCtx(browser, { local: keys, entries });
        const { page, errors } = await newPage(ctx);
        // Count from the Home render on, not the boot requests (nav stats).
        await page.goto(BASE + '/#/nodes-none', { waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(500);
        Object.assign(rec, { summary: [], health: 0, observers: 0, skew: 0, stats: 0, other: [] });
        await page.evaluate(() => { window.__mark = _apiPerf.log.length; location.hash = '#/home'; });
        await page.waitForSelector('.my-node-card', { timeout: 15000 });
        await page.waitForFunction(() => !document.querySelector('[data-mnc-score-slot][aria-busy]'), null, { timeout: 15000 });
        await page.waitForTimeout(500);
        const perNode = rec.other.filter((u) => keys.some((k) => u.includes(k)));
        eq({ summary: rec.summary.length, observers: rec.observers, skew: rec.skew, health: rec.health, perNode: perNode.length },
          { summary: 1, observers: 1, skew: 1, health: 0, perNode: 0 }, 'My Mesh requests');
        // The fourth, Home's /stats, is asked once per render; within the
        // 10 s client TTL the boot-time answer serves it (no network).
        const statsAsked = await page.evaluate(() => _apiPerf.log.slice(window.__mark).filter((e) => e.path === '/stats').length);
        eq(statsAsked, 1, 'Home asks /stats once');
        assert(rec.stats <= 1, 'at most one /stats on the wire');
        const total = rec.summary.length + rec.observers + rec.skew + statsAsked;
        eq(total, 4, 'requests per render');
        console.log('    requests at ' + n + ' nodes: ' + total + ' (summary, observers, clock-skew, stats; /stats on the wire: ' + rec.stats + ')');
        eq(rec.summary[0].length, n, 'one summary for all keys');
        eq(await page.locator('.my-node-card').count(), 24, 'the first page of cards');
        if (n > 24) {
          await page.locator('#myNodesMore').click();
          await page.waitForFunction(() => document.querySelectorAll('.my-node-card').length === 48);
          eq(rec.summary.length + rec.health, 1, 'Show more made no request');
        }
        eq(errors, [], 'page errors');
        await ctx.close();
      });
    }

    for (const real of [false, true]) {
      await step('keyed re-render' + (real ? ' (real server, review F1)' : '') + ': adding a node touches only the new card', async () => {
        let local = [1, 3, 4, 5].map(K), added = K(2), addedName = 'Club room';
        if (real) {
          const res = await fetch(BASE + '/api/nodes?limit=5');
          const keys = (await res.json()).nodes.map((n) => n.public_key);
          local = keys.slice(0, 4); added = keys[4]; addedName = 'Fifth';
        }
        const { ctx, rec } = await newCtx(browser, { local, realSummary: real });
        // A fixed client clock in both runs (review R1): a ticking "… ago" text
        // legitimately rebuilds its card, and that is not what this step tests.
        const { page, errors } = await newPage(ctx, { fixedClock: true });
        await openHome(page);
        await page.waitForFunction((n) => document.querySelectorAll('.my-node-card').length === n, local.length);
        await page.waitForFunction(() => !document.querySelector('[data-mnc-score-slot][aria-busy]'), null, { timeout: 15000 });
        await page.waitForTimeout(300);
        await page.evaluate(() => {
          window.__muts = [];
          const grid = document.getElementById('myNodesGrid');
          window.__before = Array.from(grid.querySelectorAll('.my-node-card'));
          new MutationObserver((ms) => ms.forEach((m) => window.__muts.push(m))).observe(grid, { childList: true, subtree: true, attributes: true, characterData: true });
        });
        await page.evaluate(([k, n]) => MyNodes.add(k, n), [added, addedName]);
        await page.waitForSelector('.my-node-card[data-key="' + added + '"]', { timeout: 15000 });
        await page.waitForTimeout(500);
        const r = await page.evaluate((k) => {
          const grid = document.getElementById('myNodesGrid');
          const now = Array.from(grid.querySelectorAll('.my-node-card'));
          const fresh = now.find((c) => c.dataset.key === k);
          const old = window.__before;
          return {
            sameNodes: old.every((c) => c.isConnected),
            touchedOld: window.__muts.filter((m) => old.some((c) => c.contains(m.target) || c === m.target)).length,
            added: window.__muts.reduce((n, m) => n + Array.from(m.addedNodes).filter((x) => x.nodeType === 1).length, 0),
            removed: window.__muts.reduce((n, m) => n + m.removedNodes.length, 0),
            addedIsFresh: window.__muts.every((m) => Array.from(m.addedNodes).every((x) => x === fresh || fresh.contains(x))),
            order: now.map((c) => c.dataset.key),
          };
        }, added);
        eq({ sameNodes: r.sameNodes, touchedOld: r.touchedOld, removed: r.removed, addedIsFresh: r.addedIsFresh },
          { sameNodes: true, touchedOld: 0, removed: 0, addedIsFresh: true }, 'mutations');
        // The new card, and (real server) its own "Full names" reveal at most.
        assert(r.added >= 1, 'the new card was added');
        eq(r.order, local.concat([added]), 'card order');
        eq(rec.summary.length, 2, 'the changed key set asked once more');
        eq(rec.health, 0);
        eq(errors, [], 'page errors');
        await ctx.close();
      });
    }

    await step('review F2a: 201 local keys send 200 (no 413); only the 201st card fails, and the strip says so', async () => {
      const res = await fetch(BASE + '/api/nodes?limit=200');
      const keys = (await res.json()).nodes.map((n) => n.public_key);
      assert(keys.length === 200, 'the fixture has 200 nodes: ' + keys.length);
      const extra = 'f0'.repeat(32);
      const { ctx, rec } = await newCtx(browser, { local: keys.concat([extra]), realSummary: true });
      const { page, errors } = await newPage(ctx);
      await openHome(page);
      await page.waitForFunction(() => /could not load/.test(document.querySelector('.mm-strip-counts').textContent), null, { timeout: 15000 });
      eq(rec.summary[0].length, 200, 'the first 200 keys are sent');
      assert(!rec.summary[0].includes(extra), 'the 201st key is not sent');
      eq(rec.summaryStatus.filter((st) => st !== 200), [], 'every summary answer is 200');
      const strip = await page.locator('.mm-strip-counts').innerText();
      assert(/ of 201 active/.test(strip) && /· 1 could not load$/.test(strip) && !/not heard yet/.test(strip), 'strip: ' + strip);
      // The first page's cards loaded (each fixture node has a role).
      eq(await page.locator('.my-node-card .mnc-role').count(), 24, 'the first page loaded');
      const card = await page.evaluate((k) => {
        let more;
        while (!document.querySelector('.my-node-card[data-key="' + k + '"]') && (more = document.getElementById('myNodesMore'))) more.click();
        const c = document.querySelector('.my-node-card[data-key="' + k + '"]');
        return c && c.querySelector('.mnc-status-text').textContent;
      }, extra);
      eq(card, 'Could not load data: My nodes holds more than 200 nodes', 'the 201st card');
      eq(errors, [], 'page errors');
      await ctx.close();
    });

    await step('review F2b: a key that is not 64 hex fails alone; the real card loads', async () => {
      const res = await fetch(BASE + '/api/nodes?limit=1');
      const key = (await res.json()).nodes[0].public_key;
      const { ctx, rec } = await newCtx(browser, { local: [key, 'kpabap'], realSummary: true });
      const { page, errors } = await newPage(ctx);
      await openHome(page);
      await page.waitForFunction(() => document.querySelectorAll('.my-node-card').length === 2);
      eq(rec.summary, [[key]], 'only the valid key is sent');
      eq(rec.summaryStatus, [200], 'no 400');
      eq(await page.locator('.my-node-card[data-key="' + key + '"] .mnc-role').count(), 1, 'the real card loaded');
      eq(await page.locator('.my-node-card[data-key="kpabap"] .mnc-status-text').innerText(), 'Could not load data: not a 64-character node public key');
      const strip = await page.locator('.mm-strip-counts').innerText();
      assert(/^\d of 2 active/.test(strip) && /· 1 could not load$/.test(strip), 'strip: ' + strip);
      eq(errors, [], 'page errors');
      await ctx.close();
    });

    await step('review F4/N2: a long attention group pages ("Show all" asks nothing); a focused item keeps focus over a re-render', async () => {
      const keys = Array.from({ length: 60 }, (_, i) => (i.toString(16).padStart(4, '0')).repeat(16));
      const entries = {};
      keys.forEach((k, i) => { entries[k] = entry(k, 'Silent ' + String(i).padStart(2, '0'), 'repeater', 10 * 86400e3 + i * 1000); });
      entries[K(2)] = SIX[K(2)];
      const { ctx, rec } = await newCtx(browser, { local: keys, entries, viewport: { width: 375, height: 560 }, touch: true });
      const { page, errors } = await newPage(ctx);
      await openHome(page);
      const items = () => page.locator('.mm-att-list[data-group="all"] .mm-att-item');
      eq(await items().count(), 24, 'the first 24 items');
      eq(await page.locator('.mm-att-more').innerText(), 'Show all 60 (36 more)');
      const box = await page.locator('.mm-att-more').boundingBox();
      assert(box.height >= 44, 'Show all is a 44 px target: ' + box.height);
      const asked = rec.summary.length;
      await tap(page, page.locator('.mm-att-more'), true);
      await page.waitForFunction(() => document.querySelectorAll('.mm-att-list[data-group="all"] .mm-att-item').length === 60);
      eq(await page.locator('.mm-att-more').isVisible(), false, 'the button is gone');
      eq(await page.evaluate(() => document.activeElement === document.querySelectorAll('.mm-att-list .mm-att-link')[24]), true, 'focus on the first revealed item');
      eq(rec.summary.length, asked, 'Show all made no request');
      // N2: focus the 3rd item, add a node (a full re-render), keep focus.
      await page.locator('.mm-att-link').nth(2).focus();
      await page.evaluate(() => { window.__focused = document.activeElement; });
      await page.evaluate((k) => MyNodes.add(k, 'Club room'), K(2));
      await page.waitForFunction(() => /^Needs attention \(61\)$/.test(document.querySelector('.mm-attention-title').textContent), null, { timeout: 15000 });
      eq(await page.evaluate(() => document.activeElement === window.__focused && window.__focused.isConnected), true, 'the same item keeps focus');
      eq(await items().count(), 61, '"Show all" stays in force for the group');
      // A focused item whose node goes (resolved) hands focus to the item in its place.
      const gone = await page.evaluate(() => window.__focused.closest('.mm-att-item').getAttribute('data-key'));
      await page.evaluate((k) => MyNodes.remove(k), gone);
      await page.waitForFunction(() => /^Needs attention \(60\)$/.test(document.querySelector('.mm-attention-title').textContent), null, { timeout: 15000 });
      eq(await page.evaluate(() => document.activeElement === document.querySelectorAll('.mm-att-list .mm-att-link')[2]), true, 'focus moved to the next item');
      eq(errors, [], 'page errors');
      await ctx.close();
    });

    await step('review F1: an observer added later gets its own score, not the previous render\'s', async () => {
      const { ctx, rec } = await newCtx(browser, { local: [K(1), K(3)] });
      const { page, errors } = await newPage(ctx);
      await openHome(page);
      await page.waitForTimeout(500);
      eq(rec.skew, 0, 'no observer yet: no clock-skew request');
      await page.evaluate((k) => MyNodes.add(k, 'Pocket'), K(4));
      const slot = page.locator('.my-node-card[data-key="' + K(4) + '"] [data-mnc-score-slot]');
      await slot.waitFor({ timeout: 15000 });
      await page.waitForFunction((k) => !document.querySelector('.my-node-card[data-key="' + k + '"] [data-mnc-score-slot][aria-busy]'), K(4), { timeout: 15000 });
      assert(/%/.test(await slot.innerText()), 'the new observer card shows its score: ' + await slot.innerText());
      eq(errors, [], 'page errors');
      await ctx.close();
    });

    await step('review F3: an opened advert check stays open across the level toggle', async () => {
      const { ctx } = await newCtx(browser, { local: [K(5), K(1)] });
      const { page, errors } = await newPage(ctx);
      await openHome(page);
      const rec = () => page.locator('.my-node-card[data-key="' + K(5) + '"] .rec-adverts');
      await rec().waitFor({ timeout: 15000 });
      await rec().locator('summary').click();
      await page.waitForFunction((k) => document.querySelector('.my-node-card[data-key="' + k + '"] .rec-adverts').open, K(5));
      await page.locator('#toggleLevel').click();
      await page.waitForFunction(() => /Hide guides|Show new user tips/.test(document.getElementById('toggleLevel').textContent));
      await page.waitForFunction((k) => { const d = document.querySelector('.my-node-card[data-key="' + k + '"] .rec-adverts'); return d && d.open; }, K(5), { timeout: 15000 });
      eq(errors, [], 'page errors');
      await ctx.close();
    });

    await step('review F2: advert intervals the server left pending are asked for again', async () => {
      const { ctx, rec } = await newCtx(browser, { local: [K(5), K(1)], pendingOnce: K(5) });
      const { page, errors } = await newPage(ctx);
      await openHome(page);
      const cadence = page.locator('.my-node-card[data-key="' + K(5) + '"] .mnc-advert-cadence');
      assert(/loading…/.test(await cadence.innerText()), 'pending reads loading: ' + await cadence.innerText());
      eq(await page.locator('.mm-att-item[data-rule="adverts"]').count(), 0, 'no verdict while pending');
      await page.waitForFunction((k) => /≈/.test(document.querySelector('.my-node-card[data-key="' + k + '"] .mnc-advert-cadence').textContent), K(5), { timeout: 15000 });
      eq(rec.summary.length, 2, 'one more summary request, past the cache');
      await page.locator('.mm-att-item[data-rule="adverts"]').waitFor({ timeout: 5000 });
      await page.waitForTimeout(6000);
      eq(rec.summary.length, 2, 'no further request once nothing is pending');
      eq(errors, [], 'page errors');
      await ctx.close();
    });

    await step('perf: building and drawing 200 nodes < ' + PERF_BOUND_MS + ' ms and < ' + RATIO_BOUND + 'x 24 nodes', async () => {
      const { ctx } = await newCtx(browser, { local: [K(1)] });
      const { page, errors } = await newPage(ctx);
      await openHome(page);
      const keysFor = (n) => Array.from({ length: n }, (_, i) => (i.toString(16).padStart(4, '0')).repeat(16));
      const out = {};
      for (const n of [24, 200]) {
        const keys = keysFor(n);
        const summary = { nodes: keys.map((k, i) => entry(k, 'Node ' + i, i % 2 ? 'repeater' : 'room', 60e3 + i * 7e6, { clockSkew: i % 5 ? null : { severity: 'warning' } })), generatedAt: new Date().toISOString() };
        out[n] = await page.evaluate(({ keys, summary }) => {
          const deps = {
            viewState: MyMeshViewState, attention: MyMeshAttention, activity: MyMeshActivity, observers: MyMeshObservers,
            heardBy: HeardBy, recommended: RecommendedAdverts, position: window.ObserverPosition, scoreUI: window.ObserverScoreUI,
            trends: MyMeshTrends, parts: MyMeshOverview.parts, // #1303 M3
            timeAgo: window.timeAgo, truncate: window.truncate,
          };
          const times = [];
          for (let run = 0; run < 9; run++) {
            const host = document.createElement('div');
            const grid = document.createElement('div');
            grid.className = 'my-nodes-grid';
            const ov = document.createElement('section');
            host.append(ov, grid);
            document.body.appendChild(host);
            const t0 = performance.now();
            const view = MyMeshOverview.create({ grid, overview: ov, deps, on: {} });
            const input = { myNodes: keys.map((k) => ({ pubkey: k, name: '' })), summary, observerIndex: MyMeshObservers.index({ observers: [] }), recCfg: null, linkFor: () => null, scores: null };
            view.render(MyMeshOverview.buildModel(input, deps));
            void grid.offsetHeight; // include layout
            times.push(performance.now() - t0);
            host.remove();
          }
          times.sort((a, b) => a - b);
          return { median: Math.round(times[4] * 10) / 10, max: Math.round(times[8] * 10) / 10 };
        }, { keys, summary });
      }
      const ratio = Math.round((out[200].median / out[24].median) * 100) / 100;
      console.log('    render ms (median/max of 9): 24 nodes ' + out[24].median + '/' + out[24].max + ', 200 nodes ' + out[200].median + '/' + out[200].max + ', ratio ' + ratio);
      assert(out[200].median < PERF_BOUND_MS, '200 nodes took ' + out[200].median + ' ms');
      assert(ratio < RATIO_BOUND, '200 nodes cost ' + ratio + 'x 24 nodes');
      eq(errors, [], 'page errors');
      await ctx.close();
    });

    await step('real fixture summary: one card per key, no /health request', async () => {
      const res = await fetch(BASE + '/api/nodes?limit=6');
      const keys = (await res.json()).nodes.map((n) => n.public_key);
      const { ctx, rec } = await newCtx(browser, { local: keys, realSummary: true });
      const { page, errors } = await newPage(ctx);
      await openHome(page);
      await page.waitForFunction((n) => document.querySelectorAll('.my-node-card').length === n, keys.length);
      eq(rec.summary.length, 1, 'summary requests');
      eq(rec.health, 0, '/health requests');
      const known = await page.$$eval('.my-node-card .mnc-role', (els) => els.length);
      eq(known, keys.length, 'every fixture key is found and drawn with its role');
      const strip = await page.locator('.mm-strip-counts').innerText();
      assert(/^\d+ of 6 active/.test(strip), 'strip: ' + strip);
      eq(errors, [], 'page errors');
      await ctx.close();
    });
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
