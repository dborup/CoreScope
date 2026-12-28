#!/usr/bin/env node
/* #1303 M3 E2E: the My Mesh List view (desktop) and the trend sparklines.
 *
 * Against a running server (BASE_URL, default http://localhost:13581) with
 * the summary, the observer list and the account stubbed. A cold #/home
 * with real clicks and taps:
 *
 *   1. 1280x800, light and dark: the "Overview | List" toggle; a click on
 *      List writes view=list and swaps the cards for the table; one row per
 *      node in attention order; the 24 h, 7 d and SNR sparklines drawn from
 *      the summary (an incomplete day is a gap, an incomplete 24 h window is
 *      "history incomplete"); a click on "Name" writes sort=name and only
 *      moves the rows (no row rebuilt); a click on a row expands it in place
 *      to the full card and writes node=; a reload restores all three; still
 *      one summary request per load and no /health; markup-laden names as
 *      text; no sideways scroll; axe on the toggle and the table; Overview
 *      again by a click.
 *      The row's attention marker names its reasons (owner decision
 *      2026-12-16): its title and label on hover, and a click opens them in
 *      place without expanding the row or changing the URL.
 *   1b. 1024x768 (touch, the narrowest width with the List): a tap on a
 *      marker opens its reasons in place, a second tap (or one on the
 *      words) closes them, a tap on another marker moves them; no row
 *      expands, the URL stays.
 *   1c. 800x600 and 1024x768 (touch, PR #1349 review F1/F2): a tap outside
 *      closes the reasons, which cover none of their own row's name; the
 *      document's pointerdown listener exists only while they are open.
 *      At 1024x768 (review N1): a row rebuilt or removed with its reasons
 *      open leaves no document listener either.
 *   2. 375x560 (touch), light and dark: no toggle, and a cold
 *      #/home?view=list&sort=name shows the Overview; the keys stay in the
 *      URL; no sideways scroll.
 *   3. The width crossing the breakpoint swaps the views live (one
 *      media-query listener, no reload, no request).
 *   4. Perf bound: 200 rows sorted and redrawn in under 100 ms; the step
 *      proves the sort happened (the name-first node is not first by
 *      attention, PR #1336 review 1).
 *   5. Real fixture data, nothing stubbed (review 4): 200 real nodes, the
 *      real /observers and clock-skew answers: 4 requests per render
 *      (summary, observers, clock-skew, stats), and the Score and Last heard
 *      sorts, an expand and a collapse ask nothing.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1303-m3-list-e2e.js
 */
'use strict';
const { chromium } = require('playwright');
const { AxeBuilder } = require('@axe-core/playwright');
const { RULES_DESKTOP } = require('./test-a11y-axe-1668.js');
const { summaryFor, postedKeys } = require('./tests/e2e-my-mesh-summary.js');

const BASE = process.env.BASE_URL || 'http://localhost:13581';
const PERF_BOUND_MS = 100;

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
const K = (i) => hex(0xb0 + i).repeat(32);
const NOW = Date.now();
const iso = (agoMs) => new Date(NOW - agoMs).toISOString();
const XSS_NODE = '<img src=x onerror="window.__xss=1">Roof';

function activity(complete) {
  const end = NOW, start = end - 24 * 3600e3;
  return {
    windowStart: new Date(start).toISOString(), windowEnd: new Date(end).toISOString(), complete: complete !== false,
    buckets: Array.from({ length: 24 }, (_, i) => ({ start: new Date(start + i * 3600e3).toISOString(), end: new Date(start + (i + 1) * 3600e3).toISOString(), count: i === 5 ? 9 : i % 3 })),
    previous: { count: 10, complete: true },
  };
}
// Seven days; incomplete: how many leading days the history does not cover;
// noSnr: the day index with no SNR samples.
function days7(incomplete, noSnr) {
  const end = NOW, start = end - 7 * 86400e3;
  return {
    coverageStart: incomplete ? new Date(start + incomplete * 86400e3).toISOString() : null,
    days: Array.from({ length: 7 }, (_, i) => ({
      start: new Date(start + i * 86400e3).toISOString(), end: new Date(start + (i + 1) * 86400e3).toISOString(),
      count: 10 + i * 3, complete: i >= (incomplete || 0),
      snrMean: i === noSnr ? null : -2 + i, snrN: i === noSnr ? 0 : 4,
    })),
  };
}
function entry(key, name, role, agoMs, more) {
  const at = agoMs == null ? null : iso(agoMs);
  return Object.assign({
    key, found: true, name, role, hasPosition: true,
    stats: { totalTransmissions: 5, totalObservations: 9, totalPackets: 5, packetsToday: 5, avgSnr: 4.5, lastHeard: at, lastAdvert: at, lastAdvertSource: 'window' },
    activity24h: activity(), days7: days7(0, 3),
    heard: { directCount: 1, relayCount: 0, top: [{ id: 'OBS1', name: 'Obs one', snr: 4.5, count: 7, lastHeard: at }] },
    advertIntervals: null, clockSkew: null, station: null, battery: null,
  }, more || {});
}

// Six nodes, 2 owned:
//   K1 owned repeater "<img…>Roof", no position   → low item
//   K2 owned room "Club room", clock critical      → high item; 2 days incomplete
//   K3 watched repeater "Hill", silent 10 days      → high item; no days7
//   K4 watched companion "Pocket"                   ; 24 h window incomplete
//   K5 watched repeater "Anchor"
//   K6 watched, unknown to the server
const SIX = {
  [K(1)]: entry(K(1), XSS_NODE, 'repeater', 60e3, { hasPosition: false }),
  [K(2)]: entry(K(2), 'Club room', 'room', 120e3, { clockSkew: { severity: 'critical', skewSec: 7200, sampleCount: 9 }, days7: days7(2, 5) }),
  [K(3)]: entry(K(3), 'Hill', 'repeater', 10 * 86400e3, { days7: null }),
  [K(4)]: entry(K(4), 'Pocket', 'companion', 30e3, { activity24h: activity(false) }),
  [K(5)]: entry(K(5), 'Anchor', 'repeater', 90e3),
};
const SIX_KEYS = [1, 2, 3, 4, 5, 6].map(K);
const LINKS = [{ pubkey: K(1), tier: 'verified' }, { pubkey: K(2), tier: 'self_reported' }];

async function newCtx(browser, o) {
  const touch = !!o.touch;
  const ctx = await browser.newContext({ viewport: o.viewport || { width: 1280, height: 800 }, hasTouch: touch, isMobile: touch, serviceWorkers: 'block' });
  await ctx.addInitScript(([theme, local]) => {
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
  }, [o.theme || 'light', o.local || null]);
  const rec = { summary: 0, health: 0, observers: 0, skew: 0, stats: 0, approx: 0, other: [], last: new Map(), replay: false, replayed: [] };
  const json = (r, body) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  await ctx.route((u) => pathOf(u).startsWith('/api/'), async (r) => {
    const req = r.request();
    const p = pathOf(req.url());
    if (o.real) {
      // Nothing stubbed: count what reaches the server.
      if (p === '/api/my-mesh/summary') rec.summary++;
      else if (p === '/api/observers') rec.observers++;
      else if (p === '/api/observers/clock-skew') rec.skew++;
      else if (p === '/api/observers/approx-neighbors') rec.approx++;
      else if (p === '/api/stats') rec.stats++;
      else if (/^\/api\/nodes\/[^/]+\/health$/.test(p)) rec.health++;
      else rec.other.push(p + new URL(req.url()).search);
      if (p.startsWith('/api/account')) return r.fulfill({ status: 404, body: '' });
      if (!REPLAYED.has(p)) return r.continue();
      // review F1: the last real answer of each endpoint the List renders
      // from is kept, so a step can replay it (see replayOf).
      const id = p + new URL(req.url()).search;
      if (rec.replay && rec.last.has(id)) {
        const body = replayOf(p, rec.last.get(id), req);
        if (p === '/api/my-mesh/summary') rec.replayed.push(body.nodes.length);
        return json(r, body);
      }
      const resp = await r.fetch();
      const body = await resp.text();
      if (resp.ok()) rec.last.set(id, body);
      return r.fulfill({ response: resp, body });
    }
    if (p === '/api/my-mesh/summary') { rec.summary++; return json(r, summaryFor(postedKeys(req), SIX)); }
    if (o.observersFail && p === '/api/observers') return r.fulfill({ status: 500, body: 'down' });
    // A My nodes remove sends this (account.js sendMyNodes); no requestId,
    // so no account re-read follows.
    if (p === '/api/account/my-nodes' && req.method() === 'POST') { rec.writes = (rec.writes || 0) + 1; return json(r, {}); }
    if (/^\/api\/nodes\/[^/]+\/health$/.test(p)) rec.health++;
    else rec.other.push(p + new URL(req.url()).search);
    if (p === '/api/observers') return json(r, { observers: [] });
    if (o.local && p.startsWith('/api/account')) return r.fulfill({ status: 404, body: '' });
    if (p === '/api/account/config') return json(r, { enabled: true, available: true, sessionDays: 30, loginCodeMinutes: 15, maxMyNodes: 200 });
    if (p === '/api/account') {
      return json(r, { identityPrefix: 'b1b1b1b1', identityName: 'Owner', signedInAt: NOW,
        myNodes: SIX_KEYS.map((k) => ({ pubkey: k, name: '', addedAt: 1 })), links: LINKS, limits: { maxMyNodes: 200 } });
    }
    return r.continue();
  });
  return { ctx, rec };
}
// The real-data endpoints a List render reads (review F1).
const REPLAYED = new Set(['/api/my-mesh/summary', '/api/observers', '/api/observers/clock-skew', '/api/observers/approx-neighbors', '/api/stats']);
// The server-clock fields (MyMeshOverview's CLOCK_KEYS).
const CLOCK_FIELDS = new Set(['windowStart', 'windowEnd', 'start', 'end', 'generatedAt']);
// Moves an ISO time 1 s, within its hour: the List keys a row to the hour
// of its 24 h window, and a new hour honestly rebuilds it.
function nudge(v) {
  const t = Date.parse(v);
  if (!Number.isFinite(t)) return v;
  const h = Math.floor(t / 3600e3);
  return new Date(Math.floor((t + 1000) / 3600e3) === h ? t + 1000 : t - 1000).toISOString();
}
// review F1: a replayed answer. The summary is the last real one for the
// keys posted now, with every server-clock field moved (what a fresh real
// answer always does); everything else is the last real answer as is. Real
// counts that move between two live answers (a packet crossing a bucket
// edge) honestly rebuild their row, so a live second answer cannot pin
// "no row rebuilt" (the flake in the review).
function replayOf(p, text, req) {
  const body = JSON.parse(text);
  if (p !== '/api/my-mesh/summary') return body;
  const want = new Set(postedKeys(req));
  body.nodes = (body.nodes || []).filter((n) => want.has(n.key));
  return JSON.parse(JSON.stringify(body, (k, v) => (CLOCK_FIELDS.has(k) && typeof v === 'string' ? nudge(v) : v)));
}
async function newPage(ctx) {
  const page = await ctx.newPage();
  // A fixed client clock (timers run): a row's "30s ago" must not tick
  // between two reads, or the row is honestly rebuilt (PR #1332 F1 sig).
  await page.clock.setFixedTime(new Date(NOW));
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|tile/i.test(m.text())) errors.push(m.text()); });
  return { page, errors };
}
async function openHome(page, hash) {
  await page.goto(BASE + '/' + (hash || '#/home'), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#myMeshOverview:not([hidden]) .mm-strip', { timeout: 15000 });
  // The account's links have arrived when an owner badge has been drawn.
  // On a phone the Overview badge is inside the initially folded card.
  await page.waitForSelector('.mnc-owner, .mm-att-owner', { state: 'attached', timeout: 15000 });
}
async function tap(page, loc, touch) {
  await loc.scrollIntoViewIfNeeded();
  if (touch) await loc.tap(); else await loc.click();
}
const rowKeys = (page) => page.$$eval('#myMeshList tr.mm-row', (rs) => rs.map((r) => r.getAttribute('data-key')));
const hashOf = (page) => page.evaluate(() => location.hash);
const sideways = (page) => page.evaluate(() => document.scrollingElement.scrollWidth - document.scrollingElement.clientWidth);

async function main() {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  const shots = process.env.SHOT_DIR || '';
  try {
    for (const theme of ['light', 'dark']) {
      await step('1280x800 ' + theme + ': toggle, rows, sparklines, sort, expand, reload, axe', async () => {
        const { ctx, rec } = await newCtx(browser, { theme });
        const { page, errors } = await newPage(ctx);
        await openHome(page);
        const toggle = page.locator('.mm-view-toggle');
        assert(await toggle.isVisible(), 'the toggle shows on a desktop');
        eq(await page.$$eval('.mm-view-btn', (bs) => bs.map((b) => b.textContent + ':' + b.getAttribute('aria-pressed'))), ['Overview:true', 'List:false']);
        assert(await page.locator('#myNodesGrid').isVisible(), 'the Overview shows the cards');
        await tap(page, page.locator('.mm-view-btn[data-view="list"]'), false);
        await page.waitForFunction(() => location.hash.includes('view=list'));
        assert(await page.locator('#myMeshList').isVisible(), 'the List shows');
        assert(!(await page.locator('#myNodesGrid').isVisible()), 'the cards are hidden');
        // Owner decision 2026-12-16: the overview has no attention list in
        // either view; the List's row markers are the only one.
        eq(await page.locator('#myMeshOverview .mm-attention, #myMeshOverview .mm-att-item').count(), 0, 'no attention list beside the List');
        assert(await page.locator('#myMeshOverview .mm-strip').isVisible(), 'the strip stays');
        eq(await page.$$eval('.mm-view-btn', (bs) => bs.map((b) => b.getAttribute('aria-pressed'))), ['false', 'true']);
        // Attention order (owner decision, PR #1336 finding 5): the owned
        // nodes first (K2's high clock item, then K1's low item), then the
        // watched ones (K3's high silent item above K5, K4, K6): a watched
        // high item never sorts above an owned one.
        eq(await rowKeys(page), [K(2), K(1), K(3), K(5), K(4), K(6)], 'attention order: owned first');
        eq(await page.locator('#myMeshList tr.mm-row .mm-att-owner').count(), 2, 'owned rows show the owner badge');
        eq(await page.locator('#myMeshList th.is-sorted').getAttribute('aria-sort'), 'other');
        // Owner decision 2026-12-16: the marker names the reasons.
        const marker = (k) => page.locator(`tr.mm-row[data-key="${k}"] .mm-row-att`);
        const popOf = (k) => page.locator(`tr.mm-row[data-key="${k}"] .mm-row-att-pop`);
        await marker(K(2)).hover();
        eq(await marker(K(2)).getAttribute('title'), 'Clock skewed: clock off by hours or days', 'the hover tooltip names the reason');
        eq(await marker(K(2)).getAttribute('aria-label'), '1 item needs attention, worst high: Clock skewed: clock off by hours or days');
        eq(await marker(K(1)).getAttribute('title'), 'Position missing: no position in its adverts');
        eq(await popOf(K(2)).isVisible(), false, 'the reasons start closed');
        const hashBefore = await hashOf(page);
        await tap(page, marker(K(2)), false);
        await popOf(K(2)).waitFor({ state: 'visible', timeout: 3000 });
        eq(await popOf(K(2)).innerText(), 'Clock skewed: clock off by hours or days');
        eq(await marker(K(2)).getAttribute('aria-expanded'), 'true');
        eq(await hashOf(page), hashBefore, 'a click on the marker leaves the URL');
        eq(await page.locator('#myMeshList tr.mm-row-detail').count(), 0, 'a click on the marker expands no row');
        await page.keyboard.press('Escape');
        await popOf(K(2)).waitFor({ state: 'hidden', timeout: 3000 });
        eq(await page.evaluate(() => document.activeElement && document.activeElement.classList.contains('mm-row-att')), true, 'Escape keeps focus on the marker');
        // Sparklines from the summary.
        const row = (k) => page.locator(`tr.mm-row[data-key="${k}"]`);
        eq(await row(K(5)).locator('.mm-col-h24 rect').count(), 24, '24 hourly bars');
        eq(await row(K(5)).locator('.mm-col-d7 rect').count(), 7, '7 daily bars');
        eq(await row(K(5)).locator('.mm-col-d7 rect.is-gap').count(), 0);
        eq(await row(K(2)).locator('.mm-col-d7 rect.is-gap').count(), 2, 'two incomplete days are gaps, not zeros');
        assert(/2 days incomplete/.test(await row(K(2)).locator('.mm-col-d7 svg').getAttribute('aria-label')), 'the label says so');
        eq(await row(K(5)).locator('.mm-col-snr polyline').count(), 2, 'the day with no SNR samples splits the line');
        eq(await row(K(5)).locator('.mm-col-snr circle').count(), 6);
        eq(await row(K(4)).locator('.mm-col-h24 svg').count(), 0, 'an incomplete 24 h window draws no bars');
        eq(await row(K(4)).locator('.mm-col-h24 .mm-spark-na').getAttribute('aria-label'), '24 h history incomplete');
        eq(await row(K(3)).locator('.mm-col-d7 .mm-spark-na').count(), 1, 'no days7: no 7 d chart');
        eq(await row(K(6)).locator('.mm-col-role').innerText(), '—', 'the unknown node has no role');
        // Names are text.
        eq(await row(K(1)).locator('.mm-row-name-text').innerText(), XSS_NODE);
        eq(await page.locator('#myMeshList img, #myMeshList b').count(), 0, 'no injected element');
        // Sort by name: rows move, none is rebuilt.
        await page.evaluate(() => document.querySelectorAll('#myMeshList tr.mm-row').forEach((r) => { r.__mark = 1; }));
        await tap(page, page.locator('.mm-sort[data-sort="name"]'), false);
        await page.waitForFunction(() => location.hash.includes('sort=name'));
        // K6 is unknown: its name is its key's prefix ("b6b6…").
        eq(await rowKeys(page), [K(1), K(5), K(6), K(2), K(3), K(4)], 'name order (the markup name sorts first)');
        // The Name sort mixes owned (K1, K2) and watched nodes.
        eq(await page.$$eval('#myMeshList tr.mm-row', (rs) => rs.filter((r) => !r.__mark).length), 0, 'a sort only moves rows');
        eq(await page.locator('#myMeshList th.is-sorted').getAttribute('aria-sort'), 'ascending');
        // Expand a row in place.
        await tap(page, row(K(5)).locator('.mm-row-name'), false);
        await page.waitForFunction((k) => location.hash.includes('node=' + k), K(5));
        eq(await row(K(5)).locator('.mm-row-name').getAttribute('aria-expanded'), 'true');
        const detail = page.locator('#myMeshList tr.mm-row-detail');
        eq(await detail.count(), 1);
        eq(await detail.locator('.my-node-card').getAttribute('data-key'), K(5), 'the card of that node');
        eq(await page.evaluate((k) => document.querySelector(`tr.mm-row[data-key="${k}"]`).nextElementSibling.id, K(5)), 'mm-row-detail', 'right below its row');
        eq(await page.locator(`.my-node-card[data-key="${K(5)}"]`).count(), 1, 'the card exists once');
        // axe on the toggle and the table. The expanded card is left out: it
        // is the M2 card unchanged, and its light-theme colour contrast
        // (.mnc-role, .mnc-status-text, the evidence summary) fails in the
        // Overview grid as well; that is reported on the PR, not M3's.
        const r = await new AxeBuilder({ page }).include('#myMeshOverview').include('#myMeshList')
          .exclude('#myMeshList .my-node-card').withRules(RULES_DESKTOP).analyze();
        eq(r.violations.map((v) => v.id + ' ' + v.nodes.slice(0, 2).map((n) => n.target.join(' ')).join(',')), [], 'axe');
        assert(await sideways(page) <= 0, 'no sideways scroll');
        if (shots) await page.screenshot({ path: shots + '/m3-list-1280x800-' + theme + '.png', fullPage: true });
        // A reload restores the view, the sort and the expanded row.
        const before = await hashOf(page);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector(`#myMeshList tr.mm-row-detail .my-node-card[data-key="${K(5)}"]`, { timeout: 15000 });
        eq(await hashOf(page), before, 'the hash survives the reload');
        eq(await rowKeys(page), [K(1), K(5), K(6), K(2), K(3), K(4)], 'name order after the reload');
        // Collapse, then back to the Overview.
        await tap(page, row(K(5)).locator('.mm-row-name'), false);
        await page.waitForFunction(() => !location.hash.includes('node='));
        eq(await page.locator('#myMeshList tr.mm-row-detail').count(), 0, 'collapsed');
        // review 3: the row that WAS expanded controls nothing any more.
        eq(await row(K(5)).locator('.mm-row-name').getAttribute('aria-controls'), null, 'aria-controls removed on collapse');
        eq(await row(K(5)).locator('.mm-row-name').getAttribute('aria-expanded'), 'false');
        await tap(page, page.locator('.mm-view-btn[data-view="overview"]'), false);
        await page.waitForFunction(() => !location.hash.includes('view='));
        assert(await page.locator('#myNodesGrid').isVisible(), 'the cards are back');
        eq(await page.locator('#myNodesGrid .my-node-card').count(), 6, 'every card, K5\'s included');
        eq(await page.locator('#myMeshOverview .mm-attention, #myMeshOverview .mm-att-item, .mm-watched').count(), 0, 'the Overview has no attention list');
        // Requests: one summary per load (two loads), never a health call.
        eq(rec.summary, 2, 'summary requests (one per load)');
        eq(rec.health, 0, '/health requests');
        assert(!rec.other.some((u) => SIX_KEYS.some((k) => u.includes(k))), 'no per-node request: ' + rec.other.join(', '));
        eq(await page.evaluate(() => window.__xss || null), null, 'no handler ran');
        eq(errors, [], 'page errors');
        await ctx.close();
      });
    }

    await step('1024x768 (touch): a tap on a marker opens its reasons in place; no row expands, the URL stays', async () => {
      const { ctx, rec } = await newCtx(browser, { theme: 'light', viewport: { width: 1024, height: 768 }, touch: true });
      const { page, errors } = await newPage(ctx);
      await openHome(page);
      await tap(page, page.locator('.mm-view-btn[data-view="list"]'), true);
      await page.waitForFunction(() => location.hash.includes('view=list'));
      await page.waitForSelector('#myMeshList tr.mm-row .mm-row-att', { timeout: 5000 });
      const marker = (k) => page.locator(`tr.mm-row[data-key="${k}"] .mm-row-att`);
      const popOf = (k) => page.locator(`tr.mm-row[data-key="${k}"] .mm-row-att-pop`);
      const h = await hashOf(page);
      // The marker is a real tap target: its centre is the marker itself.
      const box = await marker(K(2)).boundingBox();
      assert(box.width >= 32 && box.height >= 32, 'marker is ' + box.width + 'x' + box.height);
      await tap(page, marker(K(2)), true);
      await popOf(K(2)).waitFor({ state: 'visible', timeout: 3000 });
      eq(await popOf(K(2)).innerText(), 'Clock skewed: clock off by hours or days');
      // The open reasons are on top: nothing covers their centre.
      eq(await popOf(K(2)).evaluate((p) => { const r = p.getBoundingClientRect(); const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !!at && p.contains(at); }), true, 'the reasons are not covered');
      eq(await hashOf(page), h, 'the tap leaves the URL');
      eq(await page.locator('#myMeshList tr.mm-row-detail').count(), 0, 'the tap expands no row');
      eq(await page.locator(`tr.mm-row[data-key="${K(2)}"] .mm-row-name`).getAttribute('aria-expanded'), 'false');
      // A tap on another marker moves the reasons there.
      await tap(page, marker(K(1)), true);
      await popOf(K(1)).waitFor({ state: 'visible', timeout: 3000 });
      eq(await popOf(K(2)).isVisible(), false, 'one marker open at a time');
      eq(await popOf(K(1)).innerText(), 'Position missing: no position in its adverts');
      // A tap on the open reasons closes them and expands no row.
      await tap(page, popOf(K(1)), true);
      await popOf(K(1)).waitFor({ state: 'hidden', timeout: 3000 });
      eq(await page.locator('#myMeshList tr.mm-row-detail').count(), 0, 'a tap on the reasons expands no row');
      eq(await marker(K(1)).getAttribute('aria-expanded'), 'false');
      // A second tap on the marker closes them too.
      await tap(page, marker(K(1)), true);
      await popOf(K(1)).waitFor({ state: 'visible', timeout: 3000 });
      await tap(page, marker(K(1)), true);
      await popOf(K(1)).waitFor({ state: 'hidden', timeout: 3000 });
      eq(await hashOf(page), h, 'still the same URL');
      assert(await sideways(page) <= 0, 'no sideways scroll');
      if (shots) {
        await tap(page, marker(K(2)), true);
        await page.screenshot({ path: shots + '/m3-marker-1024x768-touch.png', fullPage: false });
      }
      eq(rec.health, 0, '/health requests');
      eq(errors, [], 'page errors');
      await ctx.close();
    });

    // PR #1349 review F1 + F2. The List needs > 768 px, so the narrowest
    // touch width with a marker is 800x600 (a phone shows no List: the
    // 375x560 step below asserts that).
    for (const vp of [{ width: 800, height: 600 }, { width: 1024, height: 768 }]) {
      await step(vp.width + 'x' + vp.height + ' (touch): a tap outside closes the reasons; they cover not their own row\'s name; no document listener is left', async () => {
        const { ctx } = await newCtx(browser, { theme: 'light', viewport: vp, touch: true });
        const { page, errors } = await newPage(ctx);
        await openHome(page);
        await tap(page, page.locator('.mm-view-btn[data-view="list"]'), true);
        await page.waitForFunction(() => location.hash.includes('view=list'));
        await page.waitForSelector('#myMeshList tr.mm-row .mm-row-att', { timeout: 5000 });
        const marker = (k) => page.locator(`tr.mm-row[data-key="${k}"] .mm-row-att`);
        const popOf = (k) => page.locator(`tr.mm-row[data-key="${k}"] .mm-row-att-pop`);
        // The document's own pointerdown listeners, counted through CDP.
        const cdp = await ctx.newCDPSession(page);
        const docListeners = async () => {
          const { result } = await cdp.send('Runtime.evaluate', { expression: 'document' });
          const { listeners } = await cdp.send('DOMDebugger.getEventListeners', { objectId: result.objectId });
          await cdp.send('Runtime.releaseObject', { objectId: result.objectId });
          return listeners.filter((l) => l.type === 'pointerdown').length;
        };
        const base = await docListeners();
        const open = async (k) => {
          await tap(page, marker(k), true);
          await popOf(k).waitFor({ state: 'visible', timeout: 3000 });
        };
        const closed = async (k, why) => {
          await popOf(k).waitFor({ state: 'hidden', timeout: 3000 }).catch(() => {});
          eq(await popOf(k).isVisible(), false, why);
          eq(await marker(k).getAttribute('aria-expanded'), 'false', why + ' (aria-expanded)');
          eq(await docListeners(), base, why + ': no document listener is left');
        };
        // F2: the reasons sit below their own row's name button, also when
        // the name wraps (K1, the long markup-laden name).
        for (const k of [K(1), K(2)]) {
          await open(k);
          const nb = await page.locator(`tr.mm-row[data-key="${k}"] .mm-row-name`).boundingBox();
          const pb = await popOf(k).boundingBox();
          const overlap = Math.max(0, Math.min(nb.x + nb.width, pb.x + pb.width) - Math.max(nb.x, pb.x)) *
            Math.max(0, Math.min(nb.y + nb.height, pb.y + pb.height) - Math.max(nb.y, pb.y));
          eq(overlap, 0, 'the reasons of ' + k.slice(0, 4) + ' cover none of its name button (name ' + Math.round(nb.height) + ' px tall, reasons from y=' + Math.round(pb.y) + ')');
          // F1: a tap on the summary strip closes them.
          await tap(page, page.locator('#myMeshOverview .mm-strip').first(), true);
          await closed(k, 'a tap on the summary strip closes the reasons');
        }
        // F1: a tap in the page corner closes them.
        await open(K(2));
        await page.touchscreen.tap(5, 5);
        await closed(K(2), 'a tap in the page corner closes the reasons');
        // F1: a tap on another row's Role cell closes them and expands that row.
        await open(K(2));
        await tap(page, page.locator(`tr.mm-row[data-key="${K(5)}"] td.mm-col-role`), true);
        await closed(K(2), 'a tap on another row closes the reasons');
        await page.waitForSelector('#myMeshList tr.mm-row-detail', { timeout: 3000 });
        eq(await page.locator(`tr.mm-row[data-key="${K(5)}"] .mm-row-name`).getAttribute('aria-expanded'), 'true', 'that row still expands');
        // Escape, a second tap on the marker and a tap on the words still close them.
        await open(K(2));
        await page.keyboard.press('Escape');
        await closed(K(2), 'Escape closes the reasons');
        await open(K(2));
        await tap(page, marker(K(2)), true);
        await closed(K(2), 'a second tap on the marker closes the reasons');
        await open(K(2));
        await tap(page, popOf(K(2)), true);
        await closed(K(2), 'a tap on the words closes the reasons');
        // Open, then re-sort (rows move) and leave the page: nothing stays bound.
        await open(K(2));
        eq(await docListeners(), base + 1, 'one document listener while the reasons are open');
        await tap(page, page.locator('#myMeshList button.mm-sort[data-sort="name"]'), true);
        await page.waitForFunction(() => document.querySelector('#myMeshList th.mm-col-name.is-sorted'));
        await page.touchscreen.tap(5, 5);
        await closed(K(2), 'after a re-sort a tap outside still closes the reasons');
        await open(K(2));
        await page.evaluate(() => { location.hash = '#/nodes'; });
        await page.waitForFunction(() => !document.querySelector('#myMeshList tr.mm-row'), null, { timeout: 5000 });
        await page.evaluate(() => document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
        eq(await docListeners(), base, 'the first pointerdown after leaving Home unbinds the listener of a List that is gone');
        assert(await sideways(page) <= 0, 'no sideways scroll');
        eq(errors, [], 'page errors');
        await ctx.close();
      });
    }

    // PR #1349 review N1: a row rebuilt (my-mesh-list.js, "A rebuilt row's
    // reasons start closed") or removed while it holds the open marker
    // clears it through setOpenMarker(null), so the document listener goes
    // with it. Both are real paths: a floor change from the customizer
    // (another tab, Reset All) rebuilds the row; a remove from the node page
    // in another tab drops it.
    await step('1024x768 (touch): a row rebuilt or removed with its reasons open leaves no document listener', async () => {
      const { ctx, rec } = await newCtx(browser, { theme: 'light', viewport: { width: 1024, height: 768 }, touch: true });
      const { page, errors } = await newPage(ctx);
      await openHome(page);
      await tap(page, page.locator('.mm-view-btn[data-view="list"]'), true);
      await page.waitForFunction(() => location.hash.includes('view=list'));
      await page.waitForSelector('#myMeshList tr.mm-row .mm-row-att', { timeout: 5000 });
      const row = (k) => page.locator(`#myMeshList tr.mm-row[data-key="${k}"]`);
      const marker = (k) => row(k).locator('.mm-row-att');
      const popOf = (k) => row(k).locator('.mm-row-att-pop');
      const cdp = await ctx.newCDPSession(page);
      const docListeners = async () => {
        const { result } = await cdp.send('Runtime.evaluate', { expression: 'document' });
        const { listeners } = await cdp.send('DOMDebugger.getEventListeners', { objectId: result.objectId });
        await cdp.send('Runtime.releaseObject', { objectId: result.objectId });
        return listeners.filter((l) => l.type === 'pointerdown').length;
      };
      const base = await docListeners();
      const open = async (k) => {
        await tap(page, marker(k), true);
        await popOf(k).waitFor({ state: 'visible', timeout: 3000 });
        eq(await docListeners(), base + 1, 'one document listener while the reasons of ' + k.slice(0, 4) + ' are open');
      };
      // Rebuilt: K2's only item is a critical clock; the "absurd" floor drops
      // it, so K2's row is rebuilt without a marker (no request: the model is
      // rebuilt from the last input, as the customizer's pipeline does).
      await open(K(2));
      const summaries = rec.summary;
      await page.evaluate((k) => {
        document.querySelector(`#myMeshList tr.mm-row[data-key="${k}"]`).__old = 1;
        window.SITE_CONFIG = window.SITE_CONFIG || {};
        window.SITE_CONFIG.myMesh = Object.assign({}, window.SITE_CONFIG.myMesh, { skewFloor: 'absurd' });
        window.dispatchEvent(new Event('theme-refresh'));
      }, K(2));
      await page.waitForFunction((k) => { const r = document.querySelector(`#myMeshList tr.mm-row[data-key="${k}"]`); return r && !r.__old; }, K(2), { timeout: 3000 });
      eq(await marker(K(2)).count(), 0, 'the rebuilt row has no marker under the absurd floor');
      eq(await page.locator('#myMeshList .mm-row-att[aria-expanded="true"]').count(), 0, 'no reasons are open after the rebuild');
      eq(await docListeners(), base, 'the rebuilt row took the document listener with it');
      eq(rec.summary, summaries, 'the rebuild asks nothing');
      // The List still opens and closes another marker cleanly.
      await open(K(1));
      await page.touchscreen.tap(5, 5);
      await popOf(K(1)).waitFor({ state: 'hidden', timeout: 3000 });
      eq(await docListeners(), base, 'a tap outside after the rebuild leaves no listener');
      // Removed: K1 leaves My nodes with its reasons open.
      await open(K(1));
      await page.evaluate((k) => MyNodes.remove(k), K(1));
      await page.waitForFunction((k) => !document.querySelector(`#myMeshList tr.mm-row[data-key="${k}"]`), K(1), { timeout: 5000 });
      assert(await page.locator('#myMeshList tr.mm-row').count() > 0, 'the other rows stay');
      eq(await docListeners(), base, 'the removed row took the document listener with it');
      eq(await page.locator('#myMeshList .mm-row-att[aria-expanded="true"]').count(), 0, 'no reasons are open after the remove');
      eq(rec.writes, 1, 'the remove is one account write');
      eq(errors, [], 'page errors');
      await ctx.close();
    });

    for (const theme of ['light', 'dark']) {
      await step('375x560 ' + theme + ' (touch): no toggle; a cold view=list link shows the Overview and keeps its keys', async () => {
        const { ctx, rec } = await newCtx(browser, { theme, viewport: { width: 375, height: 560 }, touch: true });
        const { page, errors } = await newPage(ctx);
        await openHome(page, '#/home?view=list&sort=name');
        await page.waitForSelector('#myNodesGrid .my-node-card', { timeout: 15000 });
        eq(await page.locator('.mm-view-toggle').isVisible(), false, 'no toggle on a phone');
        eq(await page.locator('#myMeshList').isVisible(), false, 'no List');
        eq(await page.locator('.mm-row-att:visible').count(), 0, 'no List marker on a phone (the List needs > 768 px)');
        eq(await page.locator('#myMeshOverview .mm-attention, #myMeshOverview .mm-att-item, .mm-watched').count(), 0, 'the Overview has no attention list');
        const h = await hashOf(page);
        assert(/view=list/.test(h) && /sort=name/.test(h), 'the keys stay for a desktop: ' + h);
        // A real tap still works on the Overview (a card's evidence).
        const card = page.locator('#myNodesGrid .my-node-card').first();
        await tap(page, card.locator('.mm-compact-toggle'), true);
        const ev = card.locator('.mnc-evidence');
        await tap(page, ev.locator('summary'), true);
        await page.waitForFunction(() => document.querySelector('#myNodesGrid .my-node-card .mnc-evidence').open);
        eq(await hashOf(page), h, 'the taps leave the keys');
        assert(await sideways(page) <= 0, 'no sideways scroll');
        if (shots) await page.screenshot({ path: shots + '/m3-phone-375x560-' + theme + '.png', fullPage: false });
        eq(rec.summary, 1, 'one summary request');
        eq(rec.health, 0, '/health requests');
        eq(errors, [], 'page errors');
        await ctx.close();
      });
    }

    await step('review fixes: node= finds a key stored upper-case; the observer notice shows in the List', async () => {
      const local = [K(1), K(5).toUpperCase(), K(3)];
      const { ctx, rec } = await newCtx(browser, { local, observersFail: true });
      const { page, errors } = await newPage(ctx);
      await page.goto(BASE + '/#/home?view=list&node=' + K(5), { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#myMeshList tr.mm-row', { timeout: 15000 });
      await page.waitForSelector('#myMeshList tr.mm-row-detail .my-node-card', { timeout: 15000 });
      eq(await page.locator('#myMeshList tr.mm-row-detail .my-node-card').getAttribute('data-key'), K(5).toUpperCase(), 'the stored key\'s card');
      eq(await page.locator(`tr.mm-row[data-key="${K(5).toUpperCase()}"] .mm-row-name`).getAttribute('aria-controls'), 'mm-row-detail');
      eq(await page.locator(`tr.mm-row[data-key="${K(1)}"] .mm-row-name`).getAttribute('aria-controls'), null, 'a collapsed row controls nothing');
      assert(await page.locator('#myMeshList .my-nodes-observer-notice').isVisible(), 'the #262 notice in the List');
      assert(new RegExp('node=' + K(5)).test(await hashOf(page)), 'node= kept');
      eq(rec.health, 0, '/health requests');
      eq(errors.filter((e) => !/500/.test(e)), [], 'page errors');
      await ctx.close();
    });

    await step('the width crossing 768 px swaps the views live, with no request', async () => {
      const { ctx, rec } = await newCtx(browser, {});
      const { page, errors } = await newPage(ctx);
      await openHome(page, '#/home?view=list');
      await page.waitForSelector('#myMeshList tr.mm-row', { timeout: 15000 });
      await page.setViewportSize({ width: 768, height: 800 });
      await page.waitForFunction(() => document.getElementById('myMeshList').hidden);
      assert(await page.locator('#myNodesGrid .my-node-card').first().isVisible(), 'the cards at 768 px');
      await page.setViewportSize({ width: 769, height: 800 });
      await page.waitForFunction(() => !document.getElementById('myMeshList').hidden);
      eq((await rowKeys(page)).length, 6, 'the rows at 769 px');
      eq(rec.summary, 1, 'no new summary request');
      eq(errors, [], 'page errors');
      await ctx.close();
    });

    await step('real data, nothing stubbed (review 4): 4 requests per render; Score / Last heard sorts, expand and collapse ask nothing', async () => {
      const res = await fetch(BASE + '/api/nodes?limit=200');
      const keys = (await res.json()).nodes.map((n) => n.public_key);
      const obs = (await (await fetch(BASE + '/api/observers')).json()).observers.map((x) => String(x.id).toLowerCase());
      const observerKeys = keys.filter((k) => obs.includes(k));
      assert(observerKeys.length > 0, 'some fixture nodes are observers');
      // Warm the server: its advert scans (Q7 budget; a pending answer is
      // asked again by design) and, on a freshly started server, its
      // background route backfill, which changes real data. Wait until two
      // answers in a row are equal apart from the clock fields.
      const CLOCK = new Set(['windowStart', 'windowEnd', 'start', 'end', 'generatedAt']);
      let prev = null;
      for (let i = 0; i < 40; i++) {
        const r = await fetch(BASE + '/api/my-mesh/summary', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: BASE }, body: JSON.stringify({ keys }) });
        const body = await r.json();
        const stable = JSON.stringify(body.nodes, (k, v) => (CLOCK.has(k) ? undefined : v));
        if (body.nodes && !body.nodes.some((n) => n.pending) && stable === prev) break;
        prev = stable;
        await new Promise((res) => setTimeout(res, 1000));
      }
      const { ctx, rec } = await newCtx(browser, { local: keys, real: true });
      const { page, errors } = await newPage(ctx);
      await page.goto(BASE + '/#/nodes-none', { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(500);
      Object.assign(rec, { summary: 0, health: 0, observers: 0, skew: 0, stats: 0, approx: 0, other: [] });
      await page.evaluate(() => { window.__mark = _apiPerf.log.length; location.hash = '#/home?view=list'; });
      await page.waitForFunction(() => document.querySelectorAll('#myMeshList tr.mm-row').length === 200, null, { timeout: 20000 });
      await page.waitForFunction(() => Array.from(document.querySelectorAll('#myMeshList tr.mm-row .mm-col-score')).some((c) => /^\d+$/.test(c.textContent)), null, { timeout: 20000 });
      await page.waitForTimeout(500);
      const statsAsked = await page.evaluate(() => _apiPerf.log.slice(window.__mark).filter((e) => e.path === '/stats').length);
      eq({ summary: rec.summary, observers: rec.observers, skew: rec.skew, stats: statsAsked, health: rec.health },
        { summary: 1, observers: 1, skew: 1, stats: 1, health: 0 }, 'requests per render');
      const perNode = rec.other.filter((u) => keys.some((k) => u.includes(k)));
      eq(perNode, [], 'no per-node request');
      // A ≈ observer would add the 5th (approx-neighbors, #1197 M4).
      console.log('    real data: 200 nodes, ' + observerKeys.length + ' observers; requests ' + (rec.summary + rec.observers + rec.skew + statsAsked) + ' (+' + rec.approx + ' approx-neighbors)');
      eq(rec.summary + rec.observers + rec.skew + statsAsked + rec.approx, 4 + rec.approx, 'the budget');
      const before = { ...rec, other: rec.other.length };
      const firstScore = async () => page.locator('#myMeshList tr.mm-row .mm-col-score').first().innerText();
      await tap(page, page.locator('.mm-sort[data-sort="score"]'), false);
      await page.waitForFunction(() => location.hash.includes('sort=score'));
      assert(/^\d+$/.test(await firstScore()), 'the Score sort puts a real score first: ' + await firstScore());
      await tap(page, page.locator('.mm-sort[data-sort="heard"]'), false);
      await page.waitForFunction(() => location.hash.includes('sort=heard'));
      const k0 = await page.locator('#myMeshList tr.mm-row').first().getAttribute('data-key');
      await tap(page, page.locator('#myMeshList tr.mm-row').first().locator('.mm-row-name'), false);
      await page.waitForSelector('#myMeshList tr.mm-row-detail .my-node-card[data-key="' + k0 + '"]');
      await tap(page, page.locator('#myMeshList tr.mm-row').first().locator('.mm-row-name'), false);
      await page.waitForFunction(() => !document.querySelector('#myMeshList tr.mm-row-detail'));
      await page.waitForTimeout(300);
      eq({ ...rec, other: rec.other.length }, before, 'the interactions asked nothing');
      // PR #1332 F1 in the List: a fresh answer after a node is removed,
      // with new window bounds on every node and the same real data (the
      // last real answers replayed, review F1), keeps every other row.
      await page.evaluate(() => document.querySelectorAll('#myMeshList tr.mm-row').forEach((r) => { r.__mark = 1; }));
      const gone = keys[keys.length - 1];
      rec.replay = true;
      await page.evaluate((k) => MyNodes.remove(k), gone);
      await page.waitForFunction(() => document.querySelectorAll('#myMeshList tr.mm-row').length === 199, null, { timeout: 20000 });
      await page.waitForTimeout(500);
      eq(rec.summary, before.summary + 1, 'one fresh summary');
      eq(rec.replayed, [199], 'the fresh summary is the last real one for the 199 kept nodes, with moved clock fields');
      eq(await page.$$eval('#myMeshList tr.mm-row', (rs) => rs.filter((r) => !r.__mark).length), 0, 'no row rebuilt by the new answer');
      eq(errors, [], 'page errors');
      await ctx.close();
    });

    await step('perf: 200 rows sorted and redrawn < ' + PERF_BOUND_MS + ' ms', async () => {
      const { ctx } = await newCtx(browser, {});
      const { page, errors } = await newPage(ctx);
      await openHome(page);
      const keys = Array.from({ length: 200 }, (_, i) => (i + 0x1000).toString(16).padStart(4, '0').repeat(16));
      // review 1: "Node 000" is the most recently heard node, so the
      // attention order does not put it first; only a real name sort does.
      const nodes = keys.map((k, i) => entry(k, 'Node ' + String(i).padStart(3, '0'), i % 2 ? 'repeater' : 'room', 60e3 + i * 7e6,
        { clockSkew: i % 5 ? null : { severity: 'warning' }, days7: days7(i % 3, i % 7) }));
      const out = await page.evaluate(({ keys, nodes }) => {
        const deps = {
          viewState: MyMeshViewState, attention: MyMeshAttention, activity: MyMeshActivity, observers: MyMeshObservers,
          heardBy: HeardBy, recommended: RecommendedAdverts, position: window.ObserverPosition, scoreUI: window.ObserverScoreUI,
          trends: MyMeshTrends, timeAgo: window.timeAgo, truncate: window.truncate,
          // re-review finding 3: count the per-entry signatures.
          parts: Object.assign({}, MyMeshOverview.parts, { stableSig: (x) => { sigs++; return MyMeshOverview.parts.stableSig(x); } }),
        };
        let sigs = 0;
        const build = [], sort = [];
        for (let run = 0; run < 5; run++) {
          const host = document.createElement('div');
          host.style.cssText = 'position:absolute;left:0;top:0;width:1100px';
          const grid = document.createElement('div');
          const ov = document.createElement('section');
          const list = document.createElement('div');
          list.className = 'my-mesh-list';
          host.append(ov, grid, list);
          document.body.appendChild(host);
          const view = MyMeshOverview.create({ grid, overview: ov, list, deps, view: 'list', wide: true, on: {} });
          const input = { myNodes: keys.map((k) => ({ pubkey: k, name: '' })), summary: { nodes }, observerIndex: null, recCfg: null, linkFor: () => null, scores: null };
          let t = performance.now();
          view.render(MyMeshOverview.buildModel(input, deps));
          void host.offsetHeight;
          build.push(performance.now() - t);
          const rows = list.querySelectorAll('tr.mm-row').length;
          const firstBefore = list.querySelector('tr.mm-row .mm-row-name-text').textContent;
          const sigsDrawn = sigs;
          t = performance.now();
          list.querySelector('.mm-sort[data-sort="name"]').click();
          void host.offsetHeight;
          sort.push(performance.now() - t);
          if (sigsDrawn !== 200) return { error: 'signatures on the first draw: ' + sigsDrawn };
          if (sigs !== sigsDrawn) return { error: 'a sort recomputed ' + (sigs - sigsDrawn) + ' summary signatures (re-review finding 3)' };
          sigs = 0;
          const names = Array.from(list.querySelectorAll('tr.mm-row .mm-row-name-text'), (e) => e.textContent);
          host.remove();
          if (rows !== 200) return { error: 'rows ' + rows };
          if (firstBefore === 'Node 000') return { error: 'Node 000 is already first by attention: the step would prove no sort' };
          if (names[0] !== 'Node 000') return { error: 'first after sort ' + names[0] };
          if (names.some((n, j) => j && names[j - 1] > n)) return { error: 'not in name order after the sort' };
        }
        const med = (a) => a.slice().sort((x, y) => x - y)[2];
        return { build: [med(build), Math.max(...build)], sort: [med(sort), Math.max(...sort)] };
      }, { keys, nodes });
      assert(!out.error, out.error);
      console.log('    200 rows, ms (median/max of 5): first draw ' + out.build.map((x) => x.toFixed(1)).join('/') + ', sort + redraw ' + out.sort.map((x) => x.toFixed(1)).join('/'));
      assert(out.sort[0] < PERF_BOUND_MS, 'sort + redraw median ' + out.sort[0].toFixed(1) + ' ms');
      eq(errors, [], 'page errors');
      await ctx.close();
    });
  } finally {
    await browser.close();
  }
  console.log(passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
