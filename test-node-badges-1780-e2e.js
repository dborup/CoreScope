#!/usr/bin/env node
/* #1780 M1 — E2E: repeater badges on the node page, its side pane and My
 * Mesh (public/node-badges.js).
 *
 * GET /api/analytics/node-badges is answered by a hand-made fixture in the
 * server's shape (page.route) for four real repeaters of the fixture
 * server: A has links + depends, B hub + busiest, C none, D all four (with
 * long landsdel names). Everything else is the real server.
 *
 * Covered, each at 1280x800 (mouse) and 375x560 (touch, real taps), light
 * and dark, from a cold start:
 *   1. the full node page of A: two pills with their sentences (the real
 *      95 % and 36 % shares, "41 repeaters ... A second path would help");
 *      B: Main hub and Busiest; C: no badge block; a tap on a pill opens
 *      the Areas (DAGI) tab with the area's deep link; one badge request
 *      for the whole visit; no sideways scroll; the label text has at
 *      least 4.5:1 contrast on its pill;
 *   2. the side pane (#/nodes?node=D, desktop only: phones open the full
 *      page): all four badges in the order links, hub, busiest, depends;
 *   3. My Mesh with D and C: D's card shows one line with two pills and
 *      "+2"; a tap opens the list (the hash stays on Home), C's card shows
 *      nothing; the line is one line high.
 *
 * Usage: BASE_URL=http://localhost:13581 node test-node-badges-1780-e2e.js
 * Screenshots go to $SHOT_DIR when set.
 */
'use strict';
const assert = require('assert');
const path = require('path');
const { chromium } = require('playwright');
const { tapWhenSettled } = require('./tests/e2e-tap');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const SHOT_DIR = process.env.SHOT_DIR || '';

const area = (layer, param, code, name) => ({ layer, param, code, name });
const NJ = area('region', 'dkregion', '1081', 'Region Nordjylland');
const MJ = { code: '1082', name: 'Region Midtjylland' };
const VSS = area('landsdel', 'landsdel', '218538', 'Landsdel Vest- og Sydsjælland');
const KBH = { code: '218530', name: 'Landsdel Københavns omegn' };
const AAL = area('kommune', 'kommune', '0851', 'Aalborg');

function fixture(keys) {
  const [a, b, , d] = keys;
  const links = (share, l, o, packets) => ({ kind: 'links', area: l, other: o, share, packets });
  return {
    linksBuiltAt: '2026-12-25T05:00:00Z', trafficBuiltAt: '2026-12-25T05:00:00Z', areasAt: '2026-12-25T05:01:00Z',
    rules: { linkMinPackets: 100, minCutOff: 3, kommuneMinActive: 3, kommuneMinRelayed: 50, leadPercent: 10, leadPasses: 2, hubMinScore: 0.05, hubLead: 1.5, hubKeepScore: 0.04, hubKeepLead: 1.3 },
    nodes: [
      { pubkey: a, badges: [links(0.95, NJ, MJ, 1234), { kind: 'depends', area: AAL, cutOff: 41 }] },
      { pubkey: b, badges: [{ kind: 'hub', area: AAL, score: 0.123 }, { kind: 'busiest', area: AAL, relayed: 812 }] },
      { pubkey: d, badges: [links(0.36, VSS, KBH, 400), { kind: 'hub', area: AAL, score: 0.2 }, { kind: 'busiest', area: AAL, relayed: 90 }, { kind: 'depends', area: VSS, cutOff: 3 }] },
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
  console.log('#1780 repeater badges E2E against ' + BASE);
  const nodesResp = await (await fetch(BASE + '/api/nodes?role=repeater&limit=50')).json();
  const repeaters = (nodesResp.nodes || nodesResp).filter((n) => n && n.public_key && n.role === 'repeater');
  assert.ok(repeaters.length >= 4, 'the fixture has at least 4 repeaters, got ' + repeaters.length);
  const four = repeaters.slice(0, 4);
  const keys = four.map((n) => n.public_key.toLowerCase());
  const FIX = fixture(keys);
  const [A, B, C, D] = keys;

  async function newCtx(o) {
    const touch = !!o.touch;
    const ctx = await browser.newContext({ viewport: o.viewport, hasTouch: touch, isMobile: touch, serviceWorkers: 'block' });
    await ctx.addInitScript((args) => {
      try {
        if (!sessionStorage.getItem('e2e-init')) {
          sessionStorage.setItem('e2e-init', '1');
          localStorage.setItem('meshcore-theme', args.theme);
          localStorage.setItem('meshcore-user-level', 'experienced');
          ['row-swipe', 'tab-swipe', 'edge-drawer', 'pull-refresh'].forEach((k) => localStorage.setItem('meshcore-gesture-hints-' + k, 'seen'));
          if (args.myNodes) localStorage.setItem('meshcore-my-nodes', JSON.stringify(args.myNodes));
        }
      } catch (_) {}
      const apply = () => document.documentElement && document.documentElement.setAttribute('data-theme', args.theme);
      apply();
      document.addEventListener('DOMContentLoaded', apply);
    }, { theme: o.theme, myNodes: o.myNodes || null });
    const page = await ctx.newPage();
    const errors = [], badgeReqs = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|tile/i.test(m.text())) errors.push(m.text()); });
    await page.route((u) => u.pathname === '/api/analytics/node-badges', (route) => {
      badgeReqs.push(route.request().url());
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(FIX) });
    });
    return { ctx, page, errors, badgeReqs };
  }
  async function shot(page, name) {
    if (!SHOT_DIR) return;
    const file = path.join(SHOT_DIR, name + '.png');
    // Let the route's fade-in finish, so the picture shows the colours.
    await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {})))).catch(() => {});
    await page.screenshot({ path: file, fullPage: false });
    console.log('     screenshot ' + file);
  }
  const noSideways = (page) => page.evaluate(() => document.scrollingElement.scrollWidth <= window.innerWidth + 1);
  // The contrast of a pill's label against the pill, its translucent
  // background blended over the first opaque ancestor.
  const labelContrast = (page, sel) => page.evaluate((s) => {
    const el = document.querySelector(s);
    const rgba = (c) => { const m = c.match(/[\d.]+/g).map(Number); return { r: m[0], g: m[1], b: m[2], a: m.length > 3 ? m[3] : 1 }; };
    let bg = { r: 255, g: 255, b: 255, a: 1 };
    const stack = [];
    for (let n = el; n; n = n.parentElement) {
      const c = rgba(getComputedStyle(n).backgroundColor);
      stack.push(c);
      if (c.a === 1) break;
    }
    stack.reverse().forEach((c) => { bg = { r: c.r * c.a + bg.r * (1 - c.a), g: c.g * c.a + bg.g * (1 - c.a), b: c.b * c.a + bg.b * (1 - c.a), a: 1 }; });
    const fg = rgba(getComputedStyle(el.querySelector('.node-badge-label')).color);
    const lum = (c) => ['r', 'g', 'b'].map((k) => { const v = c[k] / 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); })
      .reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
    const [l1, l2] = [lum(fg), lum(bg)].sort((x, y) => y - x);
    return (l1 + 0.05) / (l2 + 0.05);
  }, sel);

  for (const size of [{ name: '1280x800', viewport: { width: 1280, height: 800 } }, { name: '375x560', viewport: { width: 375, height: 560 }, touch: true }]) {
    for (const theme of ['light', 'dark']) {
      const tag = size.name + ' ' + theme;
      await step(tag + ': the node page shows each badge with its sentence and links to the Areas tab', async () => {
        const { ctx, page, errors, badgeReqs } = await newCtx({ viewport: size.viewport, touch: size.touch, theme });
        try {
          await page.goto(BASE + '/#/nodes/' + A, { waitUntil: 'domcontentloaded' });
          const block = '.node-full-card [data-node-badges]:not([hidden])';
          await page.waitForSelector(block + ' .node-badges-item', { timeout: 15000 });
          const items = await page.$$eval(block + ' .node-badges-item', (li) => li.map((x) => ({ kind: x.querySelector('.node-badge').dataset.kind, label: x.querySelector('.node-badge-label').textContent, why: x.querySelector('.node-badge-why').textContent })));
          assert.deepStrictEqual(items.map((i) => i.kind), ['links', 'depends']);
          assert.strictEqual(items[0].label, 'Links Region Nordjylland and Region Midtjylland');
          assert.match(items[0].why, /^Carries 95% of the traffic heard between Region Nordjylland and Region Midtjylland \(1,234 packets crossed\)\.$/);
          assert.match(items[1].why, /^41 repeaters have their only known link to the rest of the mesh through this one\. A second path would help\.$/);
          const ratio = await labelContrast(page, block + ' .node-badge');
          assert.ok(ratio >= 4.5, 'label contrast ' + ratio.toFixed(2));
          assert.ok(await noSideways(page), 'no sideways scroll');
          await shot(page, 'node-page-links-depends-' + size.name + '-' + theme);

          // B: hub and busiest, by a hash change (no new badge request).
          await page.evaluate((k) => { location.hash = '#/nodes/' + k; }, B);
          await page.waitForFunction((k) => {
            const host = document.querySelector('[data-node="' + k + '"], [data-node="' + k.toUpperCase() + '"]');
            const s = host && host.querySelector('[data-node-badges]:not([hidden])');
            return s && s.querySelectorAll('.node-badges-item').length === 2;
          }, B, { timeout: 15000 });
          const kinds = await page.$$eval('.node-full-card [data-node-badges]:not([hidden]) .node-badge', (p) => p.map((x) => x.dataset.kind));
          assert.deepStrictEqual(kinds, ['hub', 'busiest']);
          const whyB = await page.$$eval('.node-full-card [data-node-badges]:not([hidden]) .node-badge-why', (p) => p.map((x) => x.textContent));
          assert.match(whyB[0], /shortest routes go through this repeater than through any other in Aalborg \(bridge score 0\.12\)/);
          assert.match(whyB[1], /^Relayed 812 packets in the last 24 hours\./);
          await shot(page, 'node-page-hub-busiest-' + size.name + '-' + theme);

          // C: no badge, no block.
          await page.evaluate((k) => { location.hash = '#/nodes/' + k; }, C);
          await page.waitForFunction((k) => !!document.querySelector('[data-node="' + k + '"] [data-node-badges], [data-node="' + k.toUpperCase() + '"] [data-node-badges]'), C, { timeout: 15000 });
          assert.strictEqual(await page.$$eval('.node-full-card [data-node-badges]:not([hidden])', (s) => s.length), 0, 'no badge block for C');

          // D on a phone: long landsdel names wrap; a tap on the pill opens the Areas tab.
          await page.evaluate((k) => { location.hash = '#/nodes/' + k; }, D);
          await page.waitForFunction(() => document.querySelectorAll('.node-full-card [data-node-badges]:not([hidden]) .node-badges-item').length === 4, null, { timeout: 15000 });
          assert.ok(await noSideways(page), 'long landsdel names wrap, no sideways scroll');
          const pillBox = await page.$eval('.node-full-card [data-node-badges]:not([hidden]) .node-badge', (p) => { const r = p.getBoundingClientRect(); return { right: r.right, w: window.innerWidth }; });
          assert.ok(pillBox.right <= pillBox.w, 'the pill fits the screen: ' + JSON.stringify(pillBox));
          await shot(page, 'node-page-all-four-' + size.name + '-' + theme);
          const pill = '.node-full-card [data-node-badges]:not([hidden]) a.node-badge[data-kind="links"]';
          if (size.touch) await tapWhenSettled(page, pill, { minHeight: 24 });
          else await page.click(pill);
          await page.waitForFunction(() => location.hash.startsWith('#/analytics'), null, { timeout: 15000 });
          const hash = await page.evaluate(() => location.hash);
          assert.ok(/tab=dagi-areas/.test(hash) && /landsdel=218538/.test(hash), hash);
          assert.strictEqual(badgeReqs.length, 1, 'one badge request for the whole visit, got ' + badgeReqs.length);
          assert.deepStrictEqual(errors, []);
        } finally { await ctx.close(); }
      });

      if (!size.touch) {
        await step(tag + ': the side pane shows the badges in their order', async () => {
          const { ctx, page, errors } = await newCtx({ viewport: size.viewport, theme });
          try {
            await page.goto(BASE + '/#/nodes?node=' + D, { waitUntil: 'domcontentloaded' });
            await page.waitForSelector('#nodesRight [data-node-badges]:not([hidden]) .node-badges-item', { timeout: 20000 });
            const kinds = await page.$$eval('#nodesRight [data-node-badges]:not([hidden]) .node-badge', (p) => p.map((x) => x.dataset.kind));
            assert.deepStrictEqual(kinds, ['links', 'hub', 'busiest', 'depends']);
            assert.match(await page.$eval('#nodesRight .node-badge-why', (x) => x.textContent), /^Carries 36% of the traffic heard between/);
            await shot(page, 'side-pane-' + size.name + '-' + theme);
            assert.deepStrictEqual(errors, []);
          } finally { await ctx.close(); }
        });
      }

      await step(tag + ': My Mesh shows one line with two pills and +2; a tap opens it', async () => {
        const myNodes = [D, C].map((k, i) => ({ pubkey: k, name: four[keys.indexOf(k)].name || 'n' + i, addedAt: '2026-11-01T00:00:00.000Z' }));
        const { ctx, page, errors, badgeReqs } = await newCtx({ viewport: size.viewport, touch: size.touch, theme, myNodes });
        try {
          await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
          const card = (k) => '.my-node-card[data-key="' + k + '"]';
          await page.waitForSelector(card(D) + ' .mnc-badges:not([hidden]) summary', { timeout: 20000 });
          await page.waitForSelector(card(C), { timeout: 20000 });
          assert.strictEqual(await page.$$eval(card(C) + ' .mnc-badges:not([hidden])', (s) => s.length), 0, 'no line for C');
          const sum = card(D) + ' .node-badges-line > summary';
          const s = await page.$eval(sum, (x) => ({ pills: x.querySelectorAll('.node-badge').length, text: x.textContent, h: x.getBoundingClientRect().height }));
          assert.strictEqual(s.pills, 2);
          assert.ok(s.text.endsWith('+2'), s.text);
          assert.ok(s.h < 34, 'one line high: ' + s.h);
          assert.ok(await noSideways(page), 'no sideways scroll');
          await page.$eval(card(D), (el) => el.scrollIntoView({ block: 'start' }));
          await shot(page, 'my-mesh-line-' + size.name + '-' + theme);
          if (size.touch) await tapWhenSettled(page, sum, { minHeight: 24 });
          else await page.click(sum);
          await page.waitForFunction((sel) => document.querySelector(sel).parentElement.open, sum, { timeout: 5000 });
          assert.ok((await page.evaluate(() => location.hash)).startsWith('#/home'), 'the tap opens the line, not the node');
          assert.strictEqual(await page.$$eval(card(D) + ' .node-badges-line .node-badge-why', (w) => w.length), 4);
          await page.$eval(card(D), (el) => el.scrollIntoView({ block: 'center' }));
          await shot(page, 'my-mesh-open-' + size.name + '-' + theme);
          assert.strictEqual(badgeReqs.length, 1, 'one badge request for every card');
          assert.deepStrictEqual(errors, []);
        } finally { await ctx.close(); }
      });
    }
  }

  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
