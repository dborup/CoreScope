#!/usr/bin/env node
/**
 * E2E (#1960): what the reader opened stays open over a redraw, what was
 * closed stays closed, and another node starts closed.
 *
 *   1. The badge fold in the tablet slide-over (800x900 and 700x900, touch):
 *      open it with a tap, redraw (theme-refresh) once and fast: still open;
 *      closed by the reader: stays closed; the next node's sheet starts closed.
 *   2. The clock-skew "Evidence" details on the full node page (375x560
 *      touch, 1280x800 mouse) and in the side pane (1280x800): the same.
 *   3. The side pane keeps a node's fold open over a redraw but another node
 *      selected in the same pane starts closed (the leftover of #1954: a
 *      redraw that reads the fold of the node it replaces must not hand it
 *      to the next node).
 *
 * The node-badges and clock-skew answers are routed (a fixed fixture);
 * /api/nodes is the server's own (the E2E fixture DB's repeaters).
 *
 * Usage: BASE_URL=http://localhost:13581 node test-issue-1960-open-parts-stay-open-e2e.js
 */
'use strict';
const assert = require('assert');
const { chromium } = require('playwright');
require('./tests/e2e-offsite-stub').installOffsiteStub();
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const ODENSE = { layer: 'kommune', param: 'kommune', code: '0461', name: 'Odense' };
const RULES = { linkMinPackets: 100, minCutOff: 3, kommuneMinActive: 3, kommuneMinPassedOn: 50, leadPercent: 10, leadPasses: 2,
  hubMinScore: 0.05, hubLead: 1.5, hubKeepScore: 0.04, hubKeepLead: 1.3 };

function badgesFixture(keys) {
  return {
    linksBuiltAt: '2026-12-25T05:00:00Z', trafficBuiltAt: '2026-12-25T05:00:00Z', areasAt: '2026-12-25T05:01:00Z',
    rules: RULES,
    nodes: keys.map((pubkey) => ({ pubkey, badges: [{ kind: 'depends', area: ODENSE, cutOff: 4 }, { kind: 'hub', area: ODENSE, score: 0.2 }] }))
      .sort((x, y) => (x.pubkey < y.pubkey ? -1 : 1)),
  };
}
const SKEW = {
  severity: 'ok', medianSkewSec: 2, recentMedianSkewSec: 2, calibrated: true, driftPerDaySec: 0,
  samples: [{ ts: 1767000000, skew: 2 }, { ts: 1767003600, skew: 3 }],
  recentHashEvidence: [{ hash: 'abcdef0123456789', medianCorrectedSkewSec: 2,
    observers: [{ observerID: 'o1', observerName: 'Obs One', rawSkewSec: 2, correctedSkewSec: 2, observerOffsetSec: 0 }] }],
  calibrationSummary: { totalSamples: 2, calibratedSamples: 2, uncalibratedSamples: 0 },
};

let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✅ ' + name); }
  catch (e) { failed++; console.log('  ❌ ' + name + '\n     ' + String(e && e.stack || e).split('\n').slice(0, 14).join('\n     ')); }
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox', '--disable-gpu'] });
  console.log('#1960 open parts stay open E2E against ' + BASE);
  const nodesResp = await (await fetch(BASE + '/api/nodes?role=repeater&limit=50')).json();
  const repeaters = (nodesResp.nodes || nodesResp).filter((n) => n && n.public_key && n.role === 'repeater' && n.name);
  assert.ok(repeaters.length >= 2, 'the fixture has at least 2 named repeaters');
  const [A, B] = repeaters.slice(0, 2).map((n) => n.public_key.toLowerCase());

  async function newCtx(o) {
    const touch = !!o.touch;
    const ctx = await browser.newContext({ viewport: o.viewport, hasTouch: touch, isMobile: touch, serviceWorkers: 'block' });
    await ctx.addInitScript(() => {
      try {
        if (!sessionStorage.getItem('e2e-init')) {
          sessionStorage.setItem('e2e-init', '1');
          localStorage.setItem('meshcore-user-level', 'experienced');
          ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
        }
      } catch (_) {}
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(20000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    const badges = JSON.stringify(badgesFixture([A, B]));
    await page.route((u) => u.pathname === '/api/analytics/node-badges', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: badges }));
    await page.route((u) => /^\/api\/nodes\/[0-9a-f]+\/clock-skew$/.test(u.pathname), (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(SKEW) }));
    const tap = (sel, opts) => (touch ? tapWhenSettled(page, sel, opts) : page.click(sel));
    const redraw = async () => { await page.evaluate(() => window.dispatchEvent(new CustomEvent('theme-refresh'))); await page.waitForTimeout(400); };
    return { ctx, page, errors, tap, redraw };
  }
  const state = (page, scope, sel) => page.evaluate(([sc, s]) => {
    const f = document.querySelector(sc + ' ' + s);
    return f ? (f.open ? 'open' : 'closed') : 'none';
  }, [scope, sel]);

  // ── 1. The slide-over's badge fold ──
  const SO = '.slide-over-content';
  const FOLD = '[data-node-badges] .node-badges-fold';
  for (const size of [{ name: '800x900', viewport: { width: 800, height: 900 } }, { name: '700x900', viewport: { width: 700, height: 900 } }]) {
    await step(size.name + ' (taps): the slide-over keeps an open badge fold over redraws, a closed one closed, the next node closed', async () => {
      const { ctx, page, errors, tap, redraw } = await newCtx(Object.assign({ touch: true }, size));
      try {
        await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('tr[data-key="' + A + '"]');
        await tap('tr[data-key="' + A + '"]');
        await page.waitForSelector(SO + ' ' + FOLD + ' > summary');
        assert.strictEqual(await state(page, SO, FOLD), 'closed', 'starts closed');
        await tap(SO + ' ' + FOLD + ' > summary', { minHeight: 24 });
        await page.waitForFunction(([s, f]) => document.querySelector(s + ' ' + f).open, [SO, FOLD]);
        await redraw();
        assert.strictEqual(await state(page, SO, FOLD), 'open', 'open after one redraw');
        await redraw(); await redraw();
        assert.strictEqual(await state(page, SO, FOLD), 'open', 'open after quick redraws');
        await tap(SO + ' ' + FOLD + ' > summary', { minHeight: 24 });
        await page.waitForFunction(([s, f]) => !document.querySelector(s + ' ' + f).open, [SO, FOLD]);
        await redraw();
        assert.strictEqual(await state(page, SO, FOLD), 'closed', 'a fold the reader closed stays closed');
        await tap(SO + ' ' + FOLD + ' > summary', { minHeight: 24 });
        await page.waitForFunction(([s, f]) => document.querySelector(s + ' ' + f).open, [SO, FOLD]);
        // The next node: its sheet starts closed.
        await page.evaluate((k) => { document.querySelector('tr[data-key="' + k + '"]').click(); }, B);
        await page.waitForFunction(([s, f, k]) => {
          const sheets = document.querySelectorAll(s);
          const last = sheets[sheets.length - 1];
          return last && last.textContent.includes(k) && last.querySelector(f);
        }, [SO, FOLD, B]);
        assert.ok(!(await page.evaluate(([s, f]) => { const sheets = document.querySelectorAll(s); return sheets[sheets.length - 1].querySelector(f).open; }, [SO, FOLD])), 'the next node starts closed');
        assert.deepStrictEqual(errors, []);
      } finally { await ctx.close(); }
    });
  }

  // ── 2. The Evidence details of the clock-skew card ──
  const EV = '#node-clock-skew details';
  const sizes = [
    { name: '375x560', viewport: { width: 375, height: 560 }, touch: true },
    { name: '1280x800', viewport: { width: 1280, height: 800 } },
  ];
  for (const size of sizes) {
    await step(size.name + ': the full page keeps an open Evidence over a redraw, a closed one closed, the next node closed', async () => {
      const { ctx, page, errors, tap, redraw } = await newCtx(size);
      try {
        await page.goto(BASE + '/#/nodes/' + A, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#nodeFullBody ' + EV + ' > summary');
        assert.strictEqual(await state(page, '#nodeFullBody', EV), 'closed', 'starts closed');
        await tap('#nodeFullBody ' + EV + ' > summary', { minHeight: 12 });
        await page.waitForFunction((e) => document.querySelector('#nodeFullBody ' + e).open, EV);
        await redraw();
        assert.strictEqual(await state(page, '#nodeFullBody', EV), 'open', 'open after one redraw');
        await redraw(); await redraw();
        assert.strictEqual(await state(page, '#nodeFullBody', EV), 'open', 'open after quick redraws');
        await tap('#nodeFullBody ' + EV + ' > summary', { minHeight: 12 });
        await page.waitForFunction((e) => !document.querySelector('#nodeFullBody ' + e).open, EV);
        await redraw();
        assert.strictEqual(await state(page, '#nodeFullBody', EV), 'closed', 'closed stays closed');
        await tap('#nodeFullBody ' + EV + ' > summary', { minHeight: 12 });
        await page.waitForFunction((e) => document.querySelector('#nodeFullBody ' + e).open, EV);
        await page.evaluate((k) => { location.hash = '#/nodes/' + k; }, B);
        await page.waitForFunction((k) => document.getElementById('nodeFullBody') && document.getElementById('nodeFullBody').getAttribute('data-node') === k, B);
        await page.waitForSelector('#nodeFullBody ' + EV + ' > summary');
        assert.strictEqual(await state(page, '#nodeFullBody', EV), 'closed', 'the next node starts closed');
        assert.deepStrictEqual(errors, []);
      } finally { await ctx.close(); }
    });
  }

  // ── 3. The side pane (1280x800): Evidence and the badge fold ──
  await step('1280x800: the side pane keeps an open Evidence and badge fold over a redraw; the next node in the pane starts closed', async () => {
    const { ctx, page, errors, tap, redraw } = await newCtx({ viewport: { width: 1280, height: 800 } });
    const PANE = '#nodesRight';
    try {
      await page.goto(BASE + '/#/nodes', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('tr[data-key="' + A + '"]');
      await tap('tr[data-key="' + A + '"]');
      await page.waitForSelector(PANE + ' ' + FOLD + ' > summary');
      await page.waitForSelector(PANE + ' ' + EV + ' > summary');
      await tap(PANE + ' ' + FOLD + ' > summary', { minHeight: 12 });
      await tap(PANE + ' ' + EV + ' > summary', { minHeight: 12 });
      await page.waitForFunction(([p, f, e]) => document.querySelector(p + ' ' + f).open && document.querySelector(p + ' ' + e).open, [PANE, FOLD, EV]);
      await redraw(); await redraw();
      assert.strictEqual(await state(page, PANE, FOLD), 'open', 'badge fold open after redraws');
      assert.strictEqual(await state(page, PANE, EV), 'open', 'Evidence open after redraws');
      await tap('tr[data-key="' + B + '"]');
      await page.waitForFunction(([p, k]) => document.querySelector(p).getAttribute('data-node') === k, [PANE, B]);
      await page.waitForSelector(PANE + ' ' + FOLD + ' > summary');
      await page.waitForSelector(PANE + ' ' + EV + ' > summary');
      assert.strictEqual(await state(page, PANE, FOLD), 'closed', 'the next node\'s badge fold starts closed');
      assert.strictEqual(await state(page, PANE, EV), 'closed', 'the next node\'s Evidence starts closed');
      assert.deepStrictEqual(errors, []);
    } finally { await ctx.close(); }
  });

  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
