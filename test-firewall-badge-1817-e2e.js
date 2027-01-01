#!/usr/bin/env node
/* #1817 — E2E: the Firewall badge on the node
 * page, My Mesh and Tools › Badges with its Firewall filter and area filter.
 *
 * GET /api/analytics/node-badges is answered by a hand-made fixture in the
 * server's shape (page.route) for three real repeaters of the fixture
 * server: A has depends + firewall "only up to hop 3" in Odense, B Main hub
 * in Odense, C firewall "no unscoped flood seen" in Aarhus. Everything else
 * is the real server.
 *
 * Each size from a cold start: 375x560 and 360x640 with real taps (touch),
 * 1280x800 with the mouse:
 *   1. the node page of A: the pill "Firewall" after depends,
 *      its sentence with the numbers (one tap away on a phone), its link to
 *      Odense on the Areas (DAGI) tab; no sideways scroll;
 *   2. My Mesh with C: the line's pill, a tap opens the sentence "no
 *      unscoped flood seen, though neighbours passed on 4,906 near it";
 *   3. Tools › Badges: the Firewall filter (counts all 3 · firewall 2), a
 *      tap shows A and C; the area filter kommune:0461 leaves A; B (one
 *      award) comes before A and C (no award counted); the rule under How a
 *      repeater gets a badge; the state in the address;
 *   4. the same answer without rules.firewall (the pass off): no Firewall
 *      filter, no rule, a #…kind=firewall address falls back to All.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-firewall-badge-1817-e2e.js
 * Screenshots go to $SHOT_DIR when set.
 */
'use strict';
const assert = require('assert');
// The firewall badge's Areas link in the open fold, by the badge's name.
const FW_LINK = '.node-full-card [data-node-badges] .node-badges-item:has(.node-badge-name:text-is("Firewall")) a.node-badge-area';
const path = require('path');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const SHOT_DIR = process.env.SHOT_DIR || '';

const ODENSE = { layer: 'kommune', param: 'kommune', code: '0461', name: 'Odense' };
const AARHUS = { layer: 'kommune', param: 'kommune', code: '0751', name: 'Aarhus' };
const RULES = { linkMinPackets: 100, minCutOff: 3, kommuneMinActive: 3, kommuneMinPassedOn: 50, leadPercent: 10, leadPasses: 2,
  hubMinScore: 0.05, hubLead: 1.5, hubKeepScore: 0.04, hubKeepLead: 1.3 };
const FW_RULES = { maxHop: 4, minOffered: 10, minExpect: 10, minExpectKeep: 8, minNear: 30, minScopedFar: 5, minScoped: 30, days: 7 };
const UP_SENTENCE = 'Passes on messages without a region only from nearby (up to 3 hops). Seen in the last 7 days: 1,760 near ones, and none of 4,906 from further out that neighbours passed on near it. It still passed on 667 messages with a region from that far. Whatever the reason (a setting, the terrain, reception), it is not a prize and not a fault.';
const NONE_SENTENCE = 'No messages without a region seen passed on. In the last 7 days neighbours passed on 4,906 near it, and it passed on 667 messages with a region. Whatever the reason (a setting, the terrain, reception), it is not a prize and not a fault.';

function fixture(keys, fwOn) {
  const [a, b, c] = keys;
  return {
    linksBuiltAt: '2026-12-25T05:00:00Z', trafficBuiltAt: '2026-12-25T05:00:00Z', areasAt: '2026-12-25T05:01:00Z',
    firewallAt: fwOn ? '2026-12-25T05:00:10Z' : undefined,
    rules: fwOn ? Object.assign({}, RULES, { firewall: FW_RULES }) : RULES,
    nodes: [
      { pubkey: a, badges: [{ kind: 'depends', area: ODENSE, cutOff: 4 },
        { kind: 'firewall', area: ODENSE, variant: 'upToHop', hop: 3, offered: 4906, near: 1760, scoped: 667, hours: 168 }] },
      { pubkey: b, badges: [{ kind: 'hub', area: ODENSE, score: 0.2 }] },
      { pubkey: c, badges: [{ kind: 'firewall', area: AARHUS, variant: 'noUnscoped', offered: 4906, scoped: 667, hours: 168 }] },
    ].sort((x, y) => (x.pubkey < y.pubkey ? -1 : 1)),
  };
}

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + '\n     ' + String(e && e.stack || e).split('\n').slice(0, 20).join('\n     ')); }
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  console.log('#1817 Firewall badge E2E against ' + BASE);
  const nodesResp = await (await fetch(BASE + '/api/nodes?role=repeater&limit=50')).json();
  const repeaters = (nodesResp.nodes || nodesResp).filter((n) => n && n.public_key && n.role === 'repeater' && n.name &&
    !/odense|aarhus/i.test(n.name));
  assert.ok(repeaters.length >= 3, 'the fixture has at least 3 named repeaters, got ' + repeaters.length);
  const three = repeaters.slice(0, 3);
  const keys = three.map((n) => n.public_key.toLowerCase());
  const nameOf = {};
  three.forEach((n) => { nameOf[n.public_key.toLowerCase()] = n.name; });
  const [A, B, C] = keys;

  async function newCtx(o) {
    const touch = !!o.touch;
    const ctx = await browser.newContext({ viewport: o.viewport, hasTouch: touch, isMobile: touch, serviceWorkers: 'block' });
    await ctx.addInitScript((args) => {
      try {
        if (!sessionStorage.getItem('e2e-init')) {
          sessionStorage.setItem('e2e-init', '1');
          localStorage.setItem('meshcore-user-level', 'experienced');
          ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
          if (args.myNodes) localStorage.setItem('meshcore-my-nodes', JSON.stringify(args.myNodes));
        }
      } catch (_) {}
    }, { myNodes: o.myNodes || null });
    const page = await ctx.newPage();
    const errors = [], badgeReqs = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|tile/i.test(m.text())) errors.push(m.text()); });
    const body = JSON.stringify(fixture(keys, o.fwOn !== false));
    await page.route((u) => u.pathname === '/api/analytics/node-badges', (route) => {
      badgeReqs.push(Date.now());
      route.fulfill({ status: 200, contentType: 'application/json', body });
    });
    const tap = (sel, opts) => (touch ? tapWhenSettled(page, sel, opts) : page.click(sel));
    return { ctx, page, errors, badgeReqs, tap };
  }
  async function shot(page, name) {
    if (!SHOT_DIR) return;
    const file = path.join(SHOT_DIR, name + '.png');
    await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {})))).catch(() => {});
    await page.screenshot({ path: file, fullPage: false });
    console.log('     screenshot ' + file);
  }
  const noSideways = (page) => page.evaluate(() => document.scrollingElement.scrollWidth <= window.innerWidth + 1);
  const countsOf = (page) => page.$$eval('.badges-filter', (b) => b.map((x) => x.dataset.kind + ' ' + x.querySelector('.badges-filter-count').textContent).join(', '));
  const shownKeys = (page) => page.$$eval('.badges-card:not([hidden])', (c) => c.map((x) => x.dataset.pubkey));

  const sizes = [
    { name: '375x560', viewport: { width: 375, height: 560 }, touch: true },
    { name: '360x640', viewport: { width: 360, height: 640 }, touch: true },
    { name: '1280x800', viewport: { width: 1280, height: 800 } },
  ];
  for (const size of sizes) {
    const tag = size.name + (size.touch ? ' (taps)' : ' (mouse)');

    await step(tag + ': the node page shows Firewall with its numbers and its link to Odense', async () => {
      const { ctx, page, errors, badgeReqs, tap } = await newCtx(size);
      const slot = '.node-full-card [data-node-badges]:not([hidden])';
      try {
        await page.goto(BASE + '/#/nodes/' + A, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector(slot + ' .node-badge[data-kind="firewall"]', { timeout: 15000 });
        assert.deepStrictEqual(await page.$$eval(slot + ' .node-badge', (p) => p.map((x) => x.dataset.kind)), ['depends', 'firewall']);
        assert.strictEqual(await page.$eval(slot + ' .node-badge[data-kind="firewall"] .node-badge-label', (l) => l.textContent), 'Firewall');
        assert.ok(await noSideways(page), 'no sideways scroll');
        await shot(page, 'firewall-node-page-' + size.name);
        if (size.touch) {
          await tap(slot + ' .node-badges-fold > summary', { minHeight: 24 });
          await page.waitForFunction((s) => document.querySelector(s + ' .node-badges-fold').open, slot, { timeout: 5000 });
        }
        const whys = await page.$$eval(slot + ' .node-badge-why', (w) => w.map((x) => x.textContent));
        assert.strictEqual(whys[1], UP_SENTENCE);
        assert.ok(await noSideways(page), 'no sideways scroll with the sentences open');
        if (size.touch) await shot(page, 'firewall-node-page-open-' + size.name);
        if (size.touch) {
          // The firewall badge's Areas link, found by its badge's name.
          await tap(FW_LINK, { minHeight: 24 });
        } else {
          await page.click(slot + ' a.node-badge[data-kind="firewall"]');
        }
        await page.waitForFunction(() => location.hash.startsWith('#/analytics'), null, { timeout: 15000 });
        const hash = await page.evaluate(() => location.hash);
        assert.ok(/tab=dagi-areas/.test(hash) && /kommune=0461/.test(hash), hash);
        assert.strictEqual(badgeReqs.length, 1, 'one badge request');
        assert.deepStrictEqual(errors, []);
      } finally { await ctx.close(); }
    });

    if (size.touch) await step(tag + ': #1954 a redraw of the page keeps the opened badge texts open, so the link can still be tapped', async () => {
      const { ctx, page, errors, tap } = await newCtx(size);
      const slot = '.node-full-card [data-node-badges]:not([hidden])';
      const redraw = () => page.evaluate(() => window.dispatchEvent(new CustomEvent('theme-refresh')));
      const foldOpen = () => page.evaluate(() => { const f = document.querySelector('.node-full-card [data-node-badges] .node-badges-fold'); return !!f && f.open; });
      try {
        await page.goto(BASE + '/#/nodes/' + A, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector(slot + ' .node-badge[data-kind="firewall"]', { timeout: 15000 });
        await tap(slot + ' .node-badges-fold > summary', { minHeight: 24 });
        await page.waitForFunction(() => document.querySelector('.node-full-card [data-node-badges] .node-badges-fold').open, null, { timeout: 5000 });
        await redraw();
        await page.waitForTimeout(300);
        assert.ok(await foldOpen(), 'the fold is open after one redraw');
        await redraw(); await redraw();
        await page.waitForTimeout(300);
        assert.ok(await foldOpen(), 'the fold is open after quick redraws');
        await tap(FW_LINK, { minHeight: 24 });
        await page.waitForFunction(() => location.hash.startsWith('#/analytics'), null, { timeout: 15000 });
        assert.ok(/kommune=0461/.test(await page.evaluate(() => location.hash)));
        assert.deepStrictEqual(errors, []);
      } finally { await ctx.close(); }
    });

    if (size.touch) await step(tag + ': #1954 a redraw before the badges answer, a fold the reader closed, the next node, focus and scroll', async () => {
      const { ctx, page, errors, tap } = await newCtx(size);
      const slot = '.node-full-card [data-node-badges]:not([hidden])';
      const redraw = () => page.evaluate(() => window.dispatchEvent(new CustomEvent('theme-refresh')));
      const foldState = () => page.evaluate(() => { const f = document.querySelector('.node-full-card [data-node-badges] .node-badges-fold'); return f ? (f.open ? 'open' : 'closed') : 'none'; });
      try {
        await page.goto(BASE + '/#/nodes/' + A, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector(slot + ' .node-badge[data-kind="firewall"]', { timeout: 15000 });
        await tap(slot + ' .node-badges-fold > summary', { minHeight: 24 });
        await page.waitForFunction(() => document.querySelector('.node-full-card [data-node-badges] .node-badges-fold').open, null, { timeout: 5000 });
        // Focus on the summary stays; the page is scrolled a little.
        await page.evaluate(() => { document.querySelector('.node-full-card [data-node-badges] .node-badges-fold > summary').focus(); });
        const scrolled = await page.evaluate(() => { const b = document.getElementById('nodeFullBody'); b.scrollTop = 40; return b.scrollTop; });
        await redraw();
        await page.waitForTimeout(300);
        assert.strictEqual(await foldState(), 'open', 'open after a redraw');
        assert.strictEqual(await page.evaluate(() => document.activeElement && document.activeElement.tagName), 'SUMMARY', 'focus stays on the summary');
        assert.strictEqual(await page.evaluate(() => document.getElementById('nodeFullBody').scrollTop), scrolled, 'scroll position stays');
        // A slow route: the answer is old and the next one is held back.
        let release;
        const gate = new Promise((r) => { release = r; });
        const body = JSON.stringify(fixture(keys, true));
        await page.route((u) => u.pathname === '/api/analytics/node-badges', async (route) => { await gate; route.fulfill({ status: 200, contentType: 'application/json', body }); });
        await page.evaluate(() => window.NodeBadges.reset());
        await redraw();
        await page.waitForTimeout(200);
        await redraw(); // a second redraw while the first still waits
        await page.waitForTimeout(200);
        release();
        await page.waitForFunction(() => { const f = document.querySelector('.node-full-card [data-node-badges] .node-badges-fold'); return !!f && f.open; }, null, { timeout: 10000 });
        assert.strictEqual(await foldState(), 'open', 'open after two redraws before the answer');
        assert.strictEqual(await page.evaluate(() => document.getElementById('nodeFullBody').scrollTop), scrolled, 'scroll position stays after the slow answer');
        // Closed by the reader: stays closed.
        await tap(slot + ' .node-badges-fold > summary', { minHeight: 24 });
        await page.waitForFunction(() => !document.querySelector('.node-full-card [data-node-badges] .node-badges-fold').open, null, { timeout: 5000 });
        await redraw();
        await page.waitForTimeout(300);
        assert.strictEqual(await foldState(), 'closed', 'a fold the reader closed stays closed');
        // Open again, then the next node starts closed.
        await tap(slot + ' .node-badges-fold > summary', { minHeight: 24 });
        await page.waitForFunction(() => document.querySelector('.node-full-card [data-node-badges] .node-badges-fold').open, null, { timeout: 5000 });
        await page.evaluate((k) => { location.hash = '#/nodes/' + k; }, B);
        await page.waitForFunction((k) => document.getElementById('nodeFullBody') && document.getElementById('nodeFullBody').getAttribute('data-node') === k, B, { timeout: 15000 });
        await page.waitForSelector('.node-full-card [data-node-badges]:not([hidden]) .node-badges-fold', { timeout: 15000 });
        assert.strictEqual(await foldState(), 'closed', 'the next node starts closed');
        assert.deepStrictEqual(errors, []);
      } finally { await ctx.close(); }
    });

    await step(tag + ': My Mesh shows the badge on the line; a tap opens its sentence', async () => {
      const myNodes = [{ pubkey: C, name: nameOf[C], addedAt: '2026-11-01T00:00:00.000Z' }];
      const { ctx, page, errors, tap } = await newCtx(Object.assign({}, size, { myNodes }));
      const card = '.my-node-card[data-key="' + C + '"]';
      const sum = card + ' .node-badges-line > summary';
      try {
        await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
        if (size.touch) await tapWhenSettled(page, card + ' .mm-compact-toggle');
        await page.waitForSelector(card + ' .mnc-badges:not([hidden]) summary', { timeout: 20000 });
        assert.strictEqual(await page.$eval(sum + ' .node-badge-label', (l) => l.textContent), 'Firewall');
        await tap(sum, { minHeight: 24 });
        await page.waitForFunction((s) => document.querySelector(s).parentElement.open, sum, { timeout: 5000 });
        assert.ok((await page.evaluate(() => location.hash)).startsWith('#/home'), 'the tap opens the line, not the node');
        assert.strictEqual(await page.$eval(card + ' .node-badges-line .node-badge-why', (w) => w.textContent), NONE_SENTENCE);
        assert.ok(await noSideways(page), 'no sideways scroll');
        await page.$eval(card, (el) => el.scrollIntoView({ block: 'center' }));
        await shot(page, 'firewall-my-mesh-' + size.name);
        assert.deepStrictEqual(errors, []);
      } finally { await ctx.close(); }
    });

    await step(tag + ': Tools › Badges: the Firewall filter, its count, the area filter and the order', async () => {
      const { ctx, page, errors, tap } = await newCtx(size);
      try {
        await page.goto(BASE + '/#/tools/badges', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('.badges-card', { timeout: 20000 });
        assert.strictEqual(await countsOf(page), 'all 3, links 0, hub 1, busiest 0, depends 1, firewall 2');
        assert.strictEqual(await page.$eval('.badges-filter[data-kind="firewall"] .badges-filter-name', (n) => n.textContent), 'Firewall');
        // B holds one award; A (depends + firewall) and C (firewall) none.
        const order = await shownKeys(page);
        assert.strictEqual(order[0], B, 'the award first: ' + order.join());
        assert.deepStrictEqual(order.slice(1).sort(), [A, C].sort());
        await tap('.badges-filter[data-kind="firewall"]');
        await page.waitForFunction(() => /kind=firewall/.test(location.hash), null, { timeout: 5000 });
        assert.deepStrictEqual((await shownKeys(page)).sort(), [A, C].sort());
        assert.strictEqual(await page.$eval('.badges-card[data-pubkey="' + C + '"] .badges-row[data-kind="firewall"] .badges-row-num', (n) => n.textContent),
          'No unscoped flood seen; neighbours passed on 4,906');
        assert.strictEqual(await page.$eval('.badges-card[data-pubkey="' + A + '"] .badges-row[data-kind="firewall"] .badges-row-num', (n) => n.textContent),
          'Only up to hop 3');
        const rule = await page.$$eval('.badges-how dt', (d) => d.map((x) => [x.textContent, x.nextElementSibling.textContent]));
        const fw = rule.find((r) => r[0] === 'Firewall');
        assert.ok(fw && /no further than hop 4/.test(fw[1]) && /from as far out, at least 10 of those would be expected \(8 to keep it\)\./.test(fw[1]) && /not a prize and not a fault/.test(fw[1]), JSON.stringify(rule));
        assert.ok(await noSideways(page), 'no sideways scroll');
        await shot(page, 'firewall-badges-page-' + size.name);
        // The area filter, by the address the Areas tab links with.
        await page.evaluate(() => { location.hash = '#/tools/badges?area=kommune:0461&kind=firewall'; });
        await page.waitForFunction((k) => {
          const shown = [...document.querySelectorAll('.badges-card:not([hidden])')].map((c) => c.dataset.pubkey);
          return shown.length === 1 && shown[0] === k;
        }, A, { timeout: 10000 });
        assert.strictEqual(await countsOf(page), 'all 2, links 0, hub 1, busiest 0, depends 1, firewall 1');
        assert.deepStrictEqual(errors, []);
      } finally { await ctx.close(); }
    });
  }

  await step('1280x800: with the pass off (no rules.firewall) there is no Firewall filter and no rule', async () => {
    const { ctx, page, errors } = await newCtx({ viewport: { width: 1280, height: 800 }, fwOn: false });
    try {
      await page.goto(BASE + '/#/tools/badges?kind=firewall', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.badges-card', { timeout: 20000 });
      assert.strictEqual(await countsOf(page), 'all 3, links 0, hub 1, busiest 0, depends 1');
      assert.deepStrictEqual(await page.$$eval('.badges-filter[aria-pressed="true"]', (b) => b.map((x) => x.dataset.kind)), ['all']);
      assert.ok(!/kind=firewall/.test(await page.evaluate(() => location.hash)), 'the address falls back to All');
      assert.ok(!(await page.$$eval('.badges-how dt', (d) => d.map((x) => x.textContent))).includes('Firewall'), 'no rule');
      assert.deepStrictEqual(errors, []);
    } finally { await ctx.close(); }
  });

  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
