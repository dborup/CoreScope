#!/usr/bin/env node
/* #2111 — E2E: Tools › Badges when the server could not count a kind
 * recently.
 *
 * GET /api/analytics/node-badges is answered by hand-made fixtures in the
 * server's shape (page.route) for five real repeaters of the fixture
 * server: the traffic walk expired (no trafficBuiltAt, expired links and
 * busiest, the other kinds' badges kept), every kind expired (no node, no
 * stamp but rules), and the recovered answer. The clock is Playwright's
 * (page.clock), so a minute is one runFor.
 *
 * Covered at 1280x800 (mouse) and 375x560 (touch), light:
 *   1. walk expired: the cards of the other kinds, the line "The server
 *      could not count Links and Key relay recently.", "…" on those two
 *      filters, no old Links or Key relay row; asked again after a minute,
 *      the recovered answer brings the rows back and the line goes, with
 *      no reload; the line fits the width;
 *   2. ?kind=links while expired says so, not "No repeater matches";
 *   3. every kind expired: one line naming them all, not "No repeater
 *      holds a badge" and not "just started".
 *
 * Usage: BASE_URL=http://localhost:13581 node test-badges-expired-2111-e2e.js
 */
'use strict';
const assert = require('assert');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const T = '2026-12-30T05:00:00Z';
const area = (layer, param, code, name) => ({ layer, param, code, name });
const SYD = area('region', 'dkregion', '1083', 'Region Syddanmark');
const MID = { code: '1082', name: 'Region Midtjylland' };
const VEJLE = area('kommune', 'kommune', '0630', 'Vejle');
const AABENRAA = area('kommune', 'kommune', '0580', 'Aabenraa');
const AERO = area('kommune', 'kommune', '0492', 'Ærø');
const RULES = { linkMinPackets: 100, minCutOff: 3, kommuneMinActive: 3, kommuneMinPassedOn: 50, leadPercent: 10, leadPasses: 2, hubMinScore: 0.05, hubLead: 1.5, hubKeepScore: 0.04, hubKeepLead: 1.3,
  firewall: { maxHop: 4, minOffered: 10, minExpect: 10, minExpectKeep: 8, minNear: 30, minScopedFar: 5, minScoped: 30, days: 7 } };
const FW = { kind: 'firewall', area: AERO, variant: 'upToHop', hop: 3, offered: 12, near: 40, scoped: 9, hours: 168 };

// The answer's nodes; walk false: the server's answer once the traffic walk
// expired (no links, no busiest badge).
function nodesOf(keys, walk) {
  const [a, b, c, d, e] = keys;
  const keep = (bs) => bs.filter((x) => walk || (x.kind !== 'links' && x.kind !== 'busiest'));
  return [
    { pubkey: a, badges: keep([{ kind: 'links', area: SYD, other: MID, share: 0.85, packets: 912, hours: 168 }, { kind: 'busiest', area: VEJLE, passedOn: 3838 }]) },
    { pubkey: b, badges: keep([{ kind: 'hub', area: AABENRAA, score: 0.2 }, { kind: 'depends', area: AABENRAA, cutOff: 5 }]) },
    { pubkey: c, badges: keep([{ kind: 'hub', area: AERO, score: 0.3 }, { kind: 'busiest', area: AERO, passedOn: 70 }, { kind: 'depends', area: AERO, cutOff: 4 }]) },
    { pubkey: d, badges: keep([{ kind: 'depends', area: VEJLE, cutOff: 3 }]) },
    { pubkey: e, badges: keep([{ kind: 'busiest', area: AABENRAA, passedOn: 120 }, FW]) },
  ].filter((n) => n.badges.length);
}
const ok = (body) => ({ status: 200, body });

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + '\n     ' + String(e && e.stack || e).split('\n').slice(0, 14).join('\n     ')); }
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  console.log('#2111 Badges when a count is too old E2E against ' + BASE);
  const nodesResp = await (await fetch(BASE + '/api/nodes?role=repeater&limit=50')).json();
  const repeaters = (nodesResp.nodes || nodesResp).filter((n) => n && n.public_key && n.role === 'repeater' && n.name &&
    !/vejle|aabenraa|ærø|sydjylland|østjylland/i.test(n.name));
  assert.ok(repeaters.length >= 5, 'the fixture has at least 5 named repeaters, got ' + repeaters.length);
  const keys = repeaters.slice(0, 5).map((n) => n.public_key.toLowerCase());
  const A = keys[0];
  const WALK_EXPIRED = { linksBuiltAt: T, areasAt: T, firewallAt: T, expired: ['links', 'busiest'], rules: RULES, nodes: nodesOf(keys, false) };
  const ALL_EXPIRED = { expired: ['links', 'hub', 'busiest', 'depends', 'firewall'], rules: RULES, nodes: [] };
  const RECOVERED = { linksBuiltAt: T, trafficBuiltAt: T, areasAt: T, firewallAt: T, rules: RULES, nodes: nodesOf(keys, true) };
  const WALK_LINE = 'The server could not count Links and Key relay recently. The badges that are ready are shown.';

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
    });
    const page = await ctx.newPage();
    const errors = [], reqs = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|tile/i.test(m.text())) errors.push(m.text()); });
    await page.clock.install();
    // Counts the page's one-minute timers (set when an answer has come, in
    // real time, which the installed clock does not wait for).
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
    return { ctx, page, errors, reqs };
  }
  const armed = (page, n) => page.waitForFunction((k) => window.__armed >= k, n, { polling: 20, timeout: 10000 });
  const noSideways = (page) => page.evaluate(() => document.scrollingElement.scrollWidth <= window.innerWidth + 1);
  const body = (page) => page.locator('.badges-body').innerText();
  const counts = (page) => page.$$eval('.badges-filter', (b) => b.map((x) => x.dataset.kind + ' ' + x.querySelector('.badges-filter-count').textContent).join(', '));
  const shown = (page) => page.$$eval('.badges-card:not([hidden])', (c) => c.map((x) => x.dataset.pubkey));
  const go = async (page, hash) => { await page.goto(BASE + '/' + hash, { waitUntil: 'domcontentloaded' }); };

  for (const size of [{ name: '1280x800', viewport: { width: 1280, height: 800 } }, { name: '375x560', viewport: { width: 375, height: 560 }, touch: true }]) {
    const tag = size.name;

    await step(tag + ': walk expired: the other kinds\' cards, the line, "…" on its filters; a good count brings them back', async () => {
      const { ctx, page, errors, reqs } = await newCtx({ viewport: size.viewport, touch: size.touch, replies: [ok(WALK_EXPIRED), ok(RECOVERED)] });
      try {
        await go(page, '#/tools/badges');
        await page.waitForSelector('.badges-card:not([hidden])', { timeout: 15000 });
        assert.strictEqual((await page.locator('.badges-note').innerText()).trim(), WALK_LINE);
        assert.strictEqual(await counts(page), 'all 4, links …, hub 2, busiest …, depends 3, firewall 1');
        assert.strictEqual((await shown(page)).length, 4);
        assert.strictEqual(await page.locator('.badges-row-links, .badges-row-busiest').count(), 0, 'no old Links or Key relay row');
        assert.ok(!/No repeater holds|just started/.test(await body(page)));
        const noteBox = await page.locator('.badges-note').boundingBox();
        assert.ok(noteBox.x >= 0 && noteBox.x + noteBox.width <= size.viewport.width + 1, 'the line fits the width');
        assert.ok(await noSideways(page));
        await page.evaluate(() => { window.__kept = 'same page'; });
        await armed(page, 1);
        await page.clock.runFor(61000);
        await page.waitForSelector('.badges-card[data-pubkey="' + A + '"] .badges-row-links', { state: 'attached', timeout: 10000 });
        assert.strictEqual(reqs.length, 2);
        assert.strictEqual(await page.evaluate(() => window.__kept), 'same page', 'no reload');
        assert.strictEqual(await page.locator('.badges-note').count(), 0, 'the line goes with the count');
        assert.strictEqual(await counts(page), 'all 5, links 1, hub 2, busiest 3, depends 3, firewall 1');
        assert.deepStrictEqual(errors, []);
      } finally { await ctx.close(); }
    });

    await step(tag + ': ?kind=links while expired says the server could not count it, not "No repeater matches"', async () => {
      const { ctx, page, errors } = await newCtx({ viewport: size.viewport, touch: size.touch, replies: [ok(WALK_EXPIRED)] });
      try {
        await go(page, '#/tools/badges?kind=links');
        await page.waitForSelector('.badges-card', { state: 'attached', timeout: 15000 });
        assert.strictEqual(await page.locator('.badges-filter[data-kind="links"]').getAttribute('aria-pressed'), 'true');
        assert.strictEqual((await shown(page)).length, 0);
        assert.strictEqual((await page.locator('.badges-none').innerText()).trim(), 'The server could not count Links recently. Its badges come back when a count succeeds.');
        assert.ok(!/No repeater matches/.test(await body(page)));
        assert.ok(await noSideways(page));
        assert.deepStrictEqual(errors, []);
      } finally { await ctx.close(); }
    });

    await step(tag + ': every kind expired: one line naming them, not "nobody" and not "just started"', async () => {
      const { ctx, page, errors } = await newCtx({ viewport: size.viewport, touch: size.touch, replies: [ok(ALL_EXPIRED)] });
      try {
        await go(page, '#/tools/badges');
        await page.waitForSelector('.badges-message', { timeout: 15000 });
        const line = (await page.locator('.badges-message').innerText()).trim();
        assert.ok(line.startsWith('The server could not count Links, Main hub, Key relay, Depend on it and Firewall recently.'), line);
        assert.ok(!/No repeater holds a badge right now|just started/.test(await body(page)), await body(page));
        assert.ok(await noSideways(page));
        assert.deepStrictEqual(errors, []);
      } finally { await ctx.close(); }
    });
  }

  await browser.close();
  console.log(`\n#2111: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
