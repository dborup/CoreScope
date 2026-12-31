#!/usr/bin/env node
/* #1948 — E2E: Tools › Badges while the server has not counted yet.
 *
 * GET /api/analytics/node-badges is answered by hand-made fixtures in the
 * server's shape (page.route) for five real repeaters of the fixture
 * server, in the states a restart goes through: nothing counted (links and
 * areas set, trafficBuiltAt and firewallAt missing, no node), all but
 * firewall counted (firewallAt missing), all counted with badges, all
 * counted and empty, and the firewall pass off (no rules.firewall). The
 * clock is Playwright's (page.clock), so a minute is one runFor.
 *
 * Covered at 1280x800 (mouse) and 375x560 (touch), light, from a cold start:
 *   1. nothing counted: the issue's sentence instead of "No repeater holds
 *      a badge", no filters; one request, none inside the minute, one at
 *      the minute; the cards come without a reload and the sentence goes;
 *      then no request again (the count is complete);
 *   2. one kind missing: the cards that are ready, a line naming the kind,
 *      its filter says "…" not 0; ?kind=firewall and a kommune with no
 *      badge say "still being counted"; when the count arrives the cards
 *      keep their scroll, the open Why? fold, the focus in the search field
 *      and its text, and the new badge is there;
 *   3. counted and nobody holds a badge: today's line, and no new request;
 *      the firewall pass off: no line, no filter, no new request.
 * Once each (375x560 touch): a hidden tab is not asked until it is visible
 * again; a failed ask keeps the cards and the line and asks again in a
 * minute; a first failure keeps today's error and Try again; leaving the
 * page stops the asking; after ten minutes pending the line promises no
 * minutes; the node page and the area page say nothing about "no badge" in
 * any of the states.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-badges-pending-1948-e2e.js
 */
'use strict';
const assert = require('assert');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const T = '2026-12-30T05:00:00Z';
const area = (layer, param, code, name) => ({ layer, param, code, name });
const SYD = area('region', 'dkregion', '1083', 'Region Syddanmark');
const MID = { code: '1082', name: 'Region Midtjylland' };
const VEJLE = area('kommune', 'kommune', '0630', 'Vejle');
const AABENRAA = area('kommune', 'kommune', '0580', 'Aabenraa');
const AERO = area('kommune', 'kommune', '0492', 'Ærø');
const RULES = { linkMinPackets: 100, minCutOff: 3, kommuneMinActive: 3, kommuneMinPassedOn: 50, leadPercent: 10, leadPasses: 2, hubMinScore: 0.05, hubLead: 1.5, hubKeepScore: 0.04, hubKeepLead: 1.3 };
const FWRULES = Object.assign({}, RULES, { firewall: { maxHop: 4, minOffered: 10, minExpect: 10, minExpectKeep: 8, minNear: 30, minScopedFar: 5, minScoped: 30, days: 7 } });
const FW = { kind: 'firewall', area: AERO, variant: 'upToHop', hop: 3, offered: 12, near: 40, scoped: 9, hours: 168 };

function nodesOf(keys, withFirewall) {
  const [a, b, c, d, e] = keys;
  return [
    { pubkey: a, badges: [{ kind: 'links', area: SYD, other: MID, share: 0.85, packets: 912, hours: 168 }, { kind: 'busiest', area: VEJLE, passedOn: 3838 }] },
    { pubkey: b, badges: [{ kind: 'hub', area: AABENRAA, score: 0.2 }, { kind: 'depends', area: AABENRAA, cutOff: 5 }] },
    { pubkey: c, badges: [{ kind: 'hub', area: AERO, score: 0.3 }, { kind: 'busiest', area: AERO, passedOn: 70 }, { kind: 'depends', area: AERO, cutOff: 4 }] },
    { pubkey: d, badges: [{ kind: 'depends', area: VEJLE, cutOff: 3 }] },
    { pubkey: e, badges: [{ kind: 'busiest', area: AABENRAA, passedOn: 120 }].concat(withFirewall ? [FW] : []) },
  ];
}
const NOTHING = { linksBuiltAt: T, areasAt: T, rules: FWRULES, nodes: [] };
const stamps = { linksBuiltAt: T, trafficBuiltAt: T, areasAt: T };
const ok = (body) => ({ status: 200, body });

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + '\n     ' + String(e && e.stack || e).split('\n').slice(0, 14).join('\n     ')); }
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  console.log('#1948 Badges while counting E2E against ' + BASE);
  const nodesResp = await (await fetch(BASE + '/api/nodes?role=repeater&limit=50')).json();
  const repeaters = (nodesResp.nodes || nodesResp).filter((n) => n && n.public_key && n.role === 'repeater' && n.name &&
    !/vejle|aabenraa|ærø|sydjylland|østjylland/i.test(n.name));
  assert.ok(repeaters.length >= 5, 'the fixture has at least 5 named repeaters, got ' + repeaters.length);
  const keys = repeaters.slice(0, 5).map((n) => n.public_key.toLowerCase());
  const [A, B, C, D, E] = keys;
  const PARTIAL = Object.assign({ rules: FWRULES, nodes: nodesOf(keys, false) }, stamps);
  const COMPLETE = Object.assign({ rules: FWRULES, nodes: nodesOf(keys, true), firewallAt: T }, stamps);
  const EMPTY_DONE = Object.assign({ rules: FWRULES, nodes: [], firewallAt: T }, stamps);
  const FW_OFF = Object.assign({ rules: RULES, nodes: nodesOf(keys, false) }, stamps);
  const FW_OFF_EMPTY = Object.assign({ rules: RULES, nodes: [] }, stamps);

  // replies: the answers in order, the last one again after that.
  async function newCtx(o) {
    const touch = !!o.touch;
    const ctx = await browser.newContext({ viewport: o.viewport, hasTouch: touch, isMobile: touch, serviceWorkers: 'block' });
    await ctx.addInitScript(() => {
      try {
        if (!sessionStorage.getItem('e2e-init')) {
          sessionStorage.setItem('e2e-init', '1');
          localStorage.setItem('meshcore-theme', 'light');
          localStorage.setItem('meshcore-user-level', 'experienced');
          ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
        }
      } catch (_) {}
      document.documentElement && document.documentElement.setAttribute('data-theme', 'light');
      window.__hidden = false;
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.__hidden });
    });
    const page = await ctx.newPage();
    const errors = [], reqs = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|tile/i.test(m.text())) errors.push(m.text()); });
    await page.clock.install();
    // Counts the page's one-minute timers: the next ask is set when an answer
    // has come, in real time, which the installed clock does not wait for.
    await page.addInitScript(() => {
      const set = window.setTimeout;
      window.__armed = 0;
      window.setTimeout = function (fn, ms) { if (ms === 60000) window.__armed++; return set.apply(window, arguments); };
    });
    await page.route((u) => u.pathname === '/api/analytics/node-badges', (route) => {
      const r = o.replies[Math.min(reqs.length, o.replies.length - 1)];
      reqs.push(1);
      route.fulfill({ status: r.status, contentType: 'application/json', body: JSON.stringify(r.body) });
    });
    const tap = (sel) => (touch ? tapWhenSettled(page, sel) : page.click(sel));
    return { ctx, page, errors, reqs, tap };
  }
  // The page has set its nth next ask: only then does running the clock reach it.
  const armed = (page, n) => page.waitForFunction((k) => window.__armed >= k, n, { polling: 20, timeout: 10000 });
  const minute = (page, n) => page.clock.runFor((n || 1) * 60000);
  const noSideways = (page) => page.evaluate(() => document.scrollingElement.scrollWidth <= window.innerWidth + 1);
  const body = (page) => page.locator('.badges-body').innerText();
  const counts = (page) => page.$$eval('.badges-filter', (b) => b.map((x) => x.dataset.kind + ' ' + x.querySelector('.badges-filter-count').textContent).join(', '));
  const shown = (page) => page.$$eval('.badges-card:not([hidden])', (c) => c.map((x) => x.dataset.pubkey));
  const NOTHING_LINE = 'The server has just started and is still counting. The badges come back in a few minutes.';
  const FW_LINE = 'Firewall is still being counted. The badges that are ready are shown.';
  const scrollPos = (page) => page.evaluate(() => Math.max(window.scrollY, document.scrollingElement.scrollTop, (document.getElementById('app') || {}).scrollTop || 0));
  const go = async (page, hash) => { await page.goto(BASE + '/' + hash, { waitUntil: 'domcontentloaded' }); };

  for (const size of [{ name: '1280x800', viewport: { width: 1280, height: 800 } }, { name: '375x560', viewport: { width: 375, height: 560 }, touch: true }]) {
    const tag = size.name;

    await step(tag + ': nothing counted: the issue\'s line, asked once a minute, fills itself in, then stops', async () => {
      const { ctx, page, errors, reqs } = await newCtx({ viewport: size.viewport, touch: size.touch, replies: [ok(NOTHING), ok(COMPLETE)] });
      try {
        await go(page, '#/tools/badges');
        await page.waitForSelector('.badges-message', { timeout: 15000 });
        assert.strictEqual((await page.locator('.badges-message').innerText()).trim(), NOTHING_LINE);
        assert.ok(!/No repeater holds a badge/.test(await body(page)), 'no "nobody holds a badge"');
        assert.strictEqual(await page.locator('.badges-controls').isVisible(), false);
        assert.ok(await noSideways(page));
        await page.evaluate(() => { window.__kept = 'same page'; });
        assert.strictEqual(reqs.length, 1);
        await page.clock.runFor(59000);
        assert.strictEqual(reqs.length, 1, 'no ask inside the minute');
        await page.clock.runFor(1500);
        await page.waitForSelector('.badges-card:not([hidden])', { timeout: 10000 });
        assert.strictEqual(reqs.length, 2);
        assert.strictEqual(await page.evaluate(() => window.__kept), 'same page', 'no reload');
        assert.deepStrictEqual((await shown(page)).length, 5);
        assert.ok(!/still counting|just started|No repeater holds/.test(await body(page)), 'no line left: ' + await body(page));
        assert.strictEqual(await page.locator('.badges-controls').isVisible(), true);
        await minute(page, 6);
        assert.strictEqual(reqs.length, 2, 'the count is complete: no more asks');
        assert.deepStrictEqual(errors, []);
      } finally { await ctx.close(); }
    });

    await step(tag + ': one kind missing: ready cards, the line, "…" on its filter; the count arrives and the reader loses nothing', async () => {
      const { ctx, page, errors, reqs } = await newCtx({ viewport: size.viewport, touch: size.touch, replies: [ok(PARTIAL), ok(PARTIAL), ok(COMPLETE)] });
      try {
        await go(page, '#/tools/badges');
        await page.waitForSelector('.badges-card:not([hidden])', { timeout: 15000 });
        assert.strictEqual((await page.locator('.badges-note').innerText()).trim(), FW_LINE);
        // An answer that changes nothing redraws nothing.
        await page.evaluate(() => { document.querySelector('.badges-card').__mark = 1; });
        await armed(page, 1);
        await page.clock.runFor(61000);
        await armed(page, 2);
        await page.waitForTimeout(300);
        assert.strictEqual(reqs.length, 2);
        assert.strictEqual(await page.evaluate(() => document.querySelector('.badges-card').__mark), 1, 'the same cards: no redraw');
        assert.strictEqual(await page.locator('.badges-note').count(), 1);
        assert.strictEqual(await counts(page), 'all 5, links 1, hub 2, busiest 3, depends 3, firewall …');
        assert.strictEqual((await shown(page)).length, 5);
        const noteBox = await page.locator('.badges-note').boundingBox();
        assert.ok(noteBox.x >= 0 && noteBox.x + noteBox.width <= size.viewport.width + 1, 'the line fits the width');
        assert.ok(await noSideways(page));
        // The reader: scrolled down, a Why? open, typing in the search.
        await page.locator('.badges-card[data-pubkey="' + B + '"] .badges-why > summary').click();
        await page.locator('.badges-card').last().scrollIntoViewIfNeeded();
        await page.fill('#badges-search', 'a');
        const matching = await shown(page);
        await page.focus('#badges-search');
        await page.evaluate(() => { const i = document.getElementById('badges-search'); i.setSelectionRange(1, 1); });
        const before = await scrollPos(page);
        if (size.touch) assert.ok(before > 0, 'the page is scrolled: ' + before);
        await page.clock.runFor(61000);
        await page.waitForSelector('.badges-card[data-pubkey="' + E + '"] .badges-row-firewall', { state: 'attached', timeout: 10000 });
        assert.strictEqual(reqs.length, 3);
        assert.strictEqual(await page.locator('.badges-note').count(), 0, 'the line goes with the count');
        assert.strictEqual(await counts(page), 'all 5, links 1, hub 2, busiest 3, depends 3, firewall 1');
        assert.strictEqual(await page.locator('.badges-card[data-pubkey="' + B + '"] .badges-why').evaluate((d) => d.open), true, 'the open Why? stays open');
        assert.strictEqual(await page.inputValue('#badges-search'), 'a');
        assert.strictEqual(await page.evaluate(() => document.activeElement && document.activeElement.id), 'badges-search', 'focus stays in the search');
        assert.deepStrictEqual(await shown(page), matching, 'the search still filters');
        assert.ok(Math.abs((await scrollPos(page)) - before) <= 3, 'the scroll stays: ' + before + ' -> ' + (await scrollPos(page)));
        await minute(page, 5);
        assert.strictEqual(reqs.length, 3);
        assert.deepStrictEqual(errors, []);
      } finally { await ctx.close(); }
    });

    await step(tag + ': ?kind=firewall and a kommune without a badge say "still being counted", not "nobody"', async () => {
      const { ctx, page } = await newCtx({ viewport: size.viewport, touch: size.touch, replies: [ok(PARTIAL)] });
      try {
        await go(page, '#/tools/badges?kind=firewall');
        await page.waitForSelector('.badges-card', { state: 'attached', timeout: 15000 });
        assert.strictEqual(await page.locator('.badges-filter[data-kind="firewall"]').getAttribute('aria-pressed'), 'true');
        assert.strictEqual((await shown(page)).length, 0);
        const none = (await page.locator('.badges-none').innerText()).trim();
        assert.strictEqual(none, 'Firewall is still being counted. Its badges appear here when it is done.');
        assert.ok(!/No repeater matches/.test(await body(page)));
        await go(page, '#/tools/badges?area=kommune:0999');
        await page.waitForSelector('.badges-area-none', { timeout: 15000 });
        await page.waitForFunction(() => /so far/.test(document.querySelector('.badges-area-none').textContent), null, { timeout: 5000 });
        assert.strictEqual((await page.locator('.badges-area-none p').innerText()).trim(), 'No repeater holds a badge in 0999 so far.');
        assert.strictEqual((await page.locator('.badges-note').innerText()).trim(), FW_LINE);
      } finally { await ctx.close(); }
    });

    await step(tag + ': counted and nobody holds one: today\'s line, no asks; firewall off: no line, no filter, no asks', async () => {
      for (const [reply, line, fwFilter] of [[EMPTY_DONE, 'No repeater holds a badge right now.', null], [FW_OFF_EMPTY, 'No repeater holds a badge right now.', null]]) {
        const { ctx, page, reqs } = await newCtx({ viewport: size.viewport, touch: size.touch, replies: [ok(reply)] });
        try {
          await go(page, '#/tools/badges');
          await page.waitForSelector('.badges-message', { timeout: 15000 });
          assert.strictEqual((await page.locator('.badges-message').innerText()).trim(), line);
          await minute(page, 12);
          assert.strictEqual(reqs.length, 1, 'no asks when the count is complete');
        } finally { await ctx.close(); }
      }
      const { ctx, page, reqs } = await newCtx({ viewport: size.viewport, touch: size.touch, replies: [ok(FW_OFF)] });
      try {
        await go(page, '#/tools/badges');
        await page.waitForSelector('.badges-card:not([hidden])', { timeout: 15000 });
        assert.strictEqual(await page.locator('.badges-note').count(), 0, 'a kind that is off is never "still being counted"');
        assert.strictEqual(await page.locator('.badges-filter[data-kind="firewall"]').count(), 0);
        assert.strictEqual(await counts(page), 'all 5, links 1, hub 2, busiest 3, depends 3');
        await minute(page, 12);
        assert.strictEqual(reqs.length, 1);
      } finally { await ctx.close(); }
    });
  }

  const phone = { viewport: { width: 375, height: 560 }, touch: true };

  await step('375x560: a hidden tab is not asked; it is, once, when it is visible again', async () => {
    const { ctx, page, reqs } = await newCtx(Object.assign({ replies: [ok(PARTIAL), ok(COMPLETE)] }, phone));
    try {
      await go(page, '#/tools/badges');
      await page.waitForSelector('.badges-card:not([hidden])', { timeout: 15000 });
      await page.evaluate(() => { window.__hidden = true; });
      await minute(page, 5);
      assert.strictEqual(reqs.length, 1, 'nothing while hidden');
      await page.evaluate(() => { window.__hidden = false; document.dispatchEvent(new Event('visibilitychange')); });
      await page.waitForSelector('.badges-card[data-pubkey="' + E + '"] .badges-row-firewall', { state: 'attached', timeout: 10000 });
      assert.strictEqual(reqs.length, 2, 'one ask when visible again');
    } finally { await ctx.close(); }
  });

  await step('375x560: a failed ask keeps the cards and the line and asks again in a minute; a first failure keeps today\'s error', async () => {
    const { ctx, page, reqs, errors } = await newCtx(Object.assign({ replies: [ok(PARTIAL), { status: 500, body: {} }, ok(COMPLETE)] }, phone));
    try {
      await go(page, '#/tools/badges');
      await page.waitForSelector('.badges-card:not([hidden])', { timeout: 15000 });
      await armed(page, 1);
      await page.clock.runFor(61000);
      await armed(page, 2);
      assert.strictEqual(reqs.length, 2);
      assert.strictEqual((await shown(page)).length, 5, 'the cards stay');
      assert.strictEqual((await page.locator('.badges-note').innerText()).trim(), FW_LINE, 'the line stays');
      assert.ok(!/could not be loaded/.test(await body(page)), 'no error line over cards that are there');
      await page.clock.runFor(61000);
      await page.waitForSelector('.badges-card[data-pubkey="' + E + '"] .badges-row-firewall', { state: 'attached', timeout: 10000 });
      assert.strictEqual(reqs.length, 3);
      assert.deepStrictEqual(errors.filter((e) => !/500/.test(e)), []);
    } finally { await ctx.close(); }
    const f = await newCtx(Object.assign({ replies: [{ status: 500, body: {} }] }, phone));
    try {
      await go(f.page, '#/tools/badges');
      await f.page.waitForSelector('.badges-message', { timeout: 15000 });
      assert.strictEqual((await f.page.locator('.badges-message').innerText()).trim(), 'The badges could not be loaded.');
      assert.strictEqual(await f.page.locator('.badges-retry').count(), 1);
      await minute(f.page, 5);
      assert.strictEqual(f.reqs.length, 1, 'a failure is not polled: Try again is the way');
    } finally { await f.ctx.close(); }
  });

  await step('375x560: leaving the page stops the asking', async () => {
    const { ctx, page, reqs } = await newCtx(Object.assign({ replies: [ok(NOTHING)] }, phone));
    try {
      await go(page, '#/tools/badges');
      await page.waitForSelector('.badges-message', { timeout: 15000 });
      await page.evaluate(() => { location.hash = '#/home'; });
      await page.waitForFunction(() => location.hash === '#/home');
      await page.clock.runFor(2000);
      const n = reqs.length;
      await minute(page, 10);
      assert.strictEqual(reqs.length, n, 'no ask after the page is left');
    } finally { await ctx.close(); }
  });

  await step('375x560: after ten minutes the line promises no minutes (nothing counted, and one kind)', async () => {
    for (const [reply, first, long] of [
      [NOTHING, NOTHING_LINE, /^The server is still counting\. This is taking longer than usual/],
      [PARTIAL, FW_LINE, /^Firewall is still being counted\. This is taking longer than usual\./]]) {
      const { ctx, page, reqs } = await newCtx(Object.assign({ replies: [ok(reply)] }, phone));
      try {
        await go(page, '#/tools/badges');
        await page.waitForSelector('.badges-message, .badges-note', { timeout: 15000 });
        assert.strictEqual((await page.locator('.badges-message, .badges-note').first().innerText()).trim(), first);
        for (let i = 1; i <= 11; i++) { await armed(page, i); await minute(page); }
        await armed(page, 12);
        await page.waitForFunction((src) => new RegExp(src).test(document.querySelector('.badges-message, .badges-note').textContent), long.source, { timeout: 10000 });
        const t = await page.locator('.badges-message, .badges-note').first().innerText();
        assert.ok(!/few minutes/.test(t), t);
        assert.ok(reqs.length >= 10 && reqs.length <= 13, 'about one ask a minute: ' + reqs.length);
      } finally { await ctx.close(); }
    }
  });

  await step('375x560: the node page and the area page never say or hint "no badge" in any state', async () => {
    for (const [name, reply] of [['nothing', NOTHING], ['all but firewall', Object.assign({}, PARTIAL, { nodes: [] })], ['all counted, empty', EMPTY_DONE]]) {
      const { ctx, page } = await newCtx(Object.assign({ replies: [ok(reply)] }, phone));
      try {
        await go(page, '#/nodes/' + A);
        await page.waitForSelector('.node-detail, .node-full-card, [data-node-badges]', { state: 'attached', timeout: 15000 });
        await page.clock.runFor(2000);
        const slot = page.locator('[data-node-badges]').first();
        assert.strictEqual(await slot.evaluate((e) => e.hidden || e.textContent.trim() === ''), true, name + ': the slot is silent');
        assert.ok(!/no badge|nobody|no repeater holds/i.test(await page.locator('body').innerText()), name + ': node page');
        await go(page, '#/analytics?tab=dagi-areas&kommune=0630');
        await page.waitForSelector('.analytics-dagi-badges-link', { timeout: 20000 });
        assert.strictEqual((await page.locator('.analytics-dagi-badges-link').innerText()).trim(), 'Badges in this area →');
        assert.ok(!/no badge|nobody|no repeater holds/i.test(await page.locator('body').innerText()), name + ': area page');
      } finally { await ctx.close(); }
    }
  });

  await browser.close();
  console.log(`\n#1948: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
